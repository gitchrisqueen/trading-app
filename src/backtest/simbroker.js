/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * SimBroker: a simulated Deribit broker for backtests.
 *
 * It implements the order and account side of the data-connector interface
 * (src/interfaces/iDataConnector.js) and is driven one bar at a time:
 *
 *   const fills = broker.process(bar);   // fill orders that were resting before this bar
 *   ...                                  // the harness fires closed-timeframe bar callbacks
 *   await broker.flushUpdates();         // deliver order updates to subscribeOrderUpdates callbacks
 *
 * No wall-clock calls and no randomness: the same bars, orders and options always give the same ledger.
 * The rules, their defaults and the known biases are documented in docs/backtest-simbroker.md.
 */

const iDataConnector = require('../interfaces/iDataConnector');

const EIGHT_HOURS_MS = 8 * 60 * 60 * 1000;
const EPS = 1e-9;

const DEFAULT_INSTRUMENT = Object.freeze({
    name: 'BTC-PERPETUAL',
    tickSize: 0.5,      // USD
    contractSize: 10,   // USD per contract (inverse: P&L is paid in BTC)
    leverage: 50,       // reported in getPosition().leverage
});

const FILL_RULES = ['trade_through', 'penetrate_n', 'touch'];
const SAME_BAR_MODES = ['pessimistic', 'ohlc_path'];
const RESTING_GAP_FILLS = ['limit', 'open'];

const ORDER_TYPES = Object.freeze({
    buylimit: 'buy_limit',
    selllimit: 'sell_limit',
    buystopmarket: 'buy_stop_market',
    sellstopmarket: 'sell_stop_market',
    buymarket: 'buy_market',
    sellmarket: 'sell_market',
});

// Pessimistic same-bar order: market orders (at the open), then position-opening orders,
// then stop-market exits, then reduce-only limit exits (targets).
const CLASS_RANK = {market: 0, open: 1, stop: 2, limitExit: 3};

function isOnGrid(value, step) {
    const n = value / step;
    return Math.abs(n - Math.round(n)) < EPS;
}

function splitLabel(label) {
    const parts = String(label).split('|');
    const role = parts.pop();
    return {uid: parts.join('|'), role: role};
}

class SimBroker extends iDataConnector {

    /**
     * @param {Object} [options]
     * @param {Array<Object>} [options.instruments]  Instrument configs `{name, tickSize, contractSize, leverage}`.
     *        The first is the default instrument. Default: BTC-PERPETUAL, tick 0.5, contract 10 USD.
     * @param {string} [options.fillRule]        'trade_through' (default) | 'penetrate_n' | 'touch'
     * @param {number} [options.penetrateTicks]  N for 'penetrate_n' (default 2)
     * @param {number} [options.slippageTicks]   Ticks of slippage on stop and market fills (default 2)
     * @param {string} [options.sameBarMode]     'pessimistic' (default) | 'ohlc_path'
     * @param {string} [options.restingGapFill]  Price for a resting limit when a later bar opens beyond it:
     *        'limit' (default, the order's own price) | 'open'
     * @param {number} [options.makerFee]        Fraction of notional (default 0.00015 = 0.015%)
     * @param {number} [options.takerFee]        Fraction of notional (default 0.00035 = 0.035%)
     * @param {Array<{time_ms: number, rate: number}>} [options.fundingSeries]  8-hour funding rates; each rate
     *        applies from its time_ms until the next entry
     * @param {number} [options.fundingRate8h]   Constant 8-hour funding rate used when no series entry applies
     *        (default 0)
     * @param {number} [options.barMs]           Bar length in ms (default 60000)
     * @param {number} [options.depositBTC]      Starting deposit in BTC (default 1)
     * @param {number} [options.maxDeliveries]   Guard against an update loop in flushUpdates (default 10000)
     */
    constructor(options = {}) {
        super();
        const instruments = options.instruments || [DEFAULT_INSTRUMENT];
        if (!Array.isArray(instruments) || instruments.length === 0) {
            throw new Error('SimBroker: instruments must be a non-empty array');
        }
        this._instruments = new Map();
        for (const cfg of instruments) {
            const merged = Object.assign({leverage: DEFAULT_INSTRUMENT.leverage}, cfg);
            if (!merged.name || !(merged.tickSize > 0) || !(merged.contractSize > 0)) {
                throw new Error('SimBroker: instrument config needs name, tickSize > 0 and contractSize > 0');
            }
            this._instruments.set(merged.name, Object.freeze(merged));
        }
        this._defaultInstrument = instruments[0].name;

        this.fillRule = options.fillRule || 'trade_through';
        if (!FILL_RULES.includes(this.fillRule)) {
            throw new Error(`SimBroker: unknown fillRule ${this.fillRule}`);
        }
        this.penetrateTicks = options.penetrateTicks !== undefined ? options.penetrateTicks : 2;
        this.slippageTicks = options.slippageTicks !== undefined ? options.slippageTicks : 2;
        this.sameBarMode = options.sameBarMode || 'pessimistic';
        if (!SAME_BAR_MODES.includes(this.sameBarMode)) {
            throw new Error(`SimBroker: unknown sameBarMode ${this.sameBarMode}`);
        }
        this.restingGapFill = options.restingGapFill || 'limit';
        if (!RESTING_GAP_FILLS.includes(this.restingGapFill)) {
            throw new Error(`SimBroker: unknown restingGapFill ${this.restingGapFill}`);
        }
        this.makerFee = options.makerFee !== undefined ? options.makerFee : 0.00015;
        this.takerFee = options.takerFee !== undefined ? options.takerFee : 0.00035;
        this.fundingRate8h = options.fundingRate8h !== undefined ? options.fundingRate8h : 0;
        this.fundingSeries = (options.fundingSeries || []).slice().sort((a, b) => a.time_ms - b.time_ms);
        this._fundingSeriesUsed = false;
        this.barMs = options.barMs !== undefined ? options.barMs : 60000;
        this.maxDeliveries = options.maxDeliveries !== undefined ? options.maxDeliveries : 10000;

        this._orders = new Map();          // order_id -> order (open and closed)
        this._orderSeq = 0;
        this._positions = new Map();       // instrument -> {size (signed USD), avgPrice}
        this._marks = new Map();           // instrument -> last bar close
        this._lastBar = new Map();         // instrument -> last processed bar
        this._entryFills = new Map();      // instrument -> Map(uid -> {pos}) for non reduce-only fills this bar
        this._openedThisBar = new Set();   // instruments whose position was opened or increased this bar
        this._orderCallbacks = new Map();  // instrument -> callback
        this._queue = [];                  // pending order updates: {instrument, orders: Array}
        this._positionInstrument = this._defaultInstrument;
        this._clock = 0;                   // time of the last processed bar, ms

        this._deposits = 0;
        this._realized = 0;
        this._fees = 0;
        this._funding = 0;
        this._ledger = [];
        const deposit = options.depositBTC !== undefined ? options.depositBTC : 1;
        if (deposit) {
            this.deposit(deposit, null);
        }
    }

    // ---------------------------------------------------------------- interface: session and metadata

    async init() {
    }

    isLoggedIn() {
        return true;
    }

    getInstruments() {
        const map = new Map();
        for (const cfg of this._instruments.values()) {
            map.set(cfg.name, {
                volume: 0, open_interest: 0, tick_size: cfg.tickSize, contract_size: cfg.contractSize
            });
        }
        return map;
    }

    getOrderTypes() {
        return ORDER_TYPES;
    }

    async setupPositionSubscriptions(instrument) {
        this._instrument(instrument);
        this._positionInstrument = instrument;
    }

    async subscribeOrderUpdates(instrument, onCallback) {
        this._instrument(instrument);
        this._orderCallbacks.set(instrument, onCallback);
    }

    /** Last bar close for the instrument, 0 before the first bar. */
    getCurrentPriceStored(instrument) {
        return this._marks.has(instrument) ? this._marks.get(instrument) : 0;
    }

    // ---------------------------------------------------------------- interface: account

    /** Equity including unrealised P&L at the last bar close, in BTC. */
    getAccountTotalBTC() {
        let unrealized = 0;
        for (const name of this._instruments.keys()) {
            unrealized += this.getUnrealizedPnlBTC(name);
        }
        return this.getEquityBTC() + unrealized;
    }

    /**
     * Position on the instrument set up in setupPositionSubscriptions (the default instrument otherwise).
     * Same fields as the Deribit position object that the logic reads, plus average_price and direction.
     */
    getPosition() {
        return this.getPositionFor(this._positionInstrument);
    }

    getPositionFor(instrument) {
        const cfg = this._instrument(instrument);
        const p = this._position(instrument);
        return {
            instrument_name: instrument,
            size: p.size,
            average_price: p.size === 0 ? 0 : p.avgPrice,
            direction: p.size > 0 ? 'buy' : (p.size < 0 ? 'sell' : 'zero'),
            floating_profit_loss: this.getUnrealizedPnlBTC(instrument),
            leverage: cfg.leverage,
        };
    }

    // ---------------------------------------------------------------- interface: orders

    async getOpenOrders(instrument) {
        const result = [];
        for (const o of this._orders.values()) {
            if (o.instrument_name === instrument && this._isResting(o)) {
                result.push(this._snapshot(o));
            }
        }
        return {result: result};
    }

    /**
     * Place one order. Rejects on an invalid order, like the live connector does on an exchange error.
     * Labels ending in `|stop` or `|target` are sent reduce_only, as `Deribit.placeOrder` does.
     */
    async placeOrder(instrument, orderType, orderSizeUSD, price, label = "tradingapp", reduceOnly = false) {
        const cfg = this._instrument(instrument);
        const kind = this._parseOrderType(orderType);
        const amount = parseFloat(orderSizeUSD);
        if (!(amount > 0) || !isOnGrid(amount, cfg.contractSize)) {
            throw new Error(`SimBroker: amount ${orderSizeUSD} must be a positive multiple of ${cfg.contractSize}`);
        }
        const {uid, role} = splitLabel(label);
        const ro = !!reduceOnly || role === 'stop' || role === 'target';
        const o = {
            order_id: `SIM-${++this._orderSeq}`,
            instrument_name: instrument,
            label: label,
            direction: kind.direction,
            order_type: kind.type,
            amount: amount,
            filled_amount: 0,
            reduce_only: ro,
            order_state: kind.type === 'stop_market' ? 'untriggered' : 'open',
            average_price: 0,
            creation_timestamp: this._clock,
            last_update_timestamp: this._clock,
            _placedAfter: this._lastBar.has(instrument) ? this._lastBar.get(instrument).time : null,
            _barsSeen: 0,
            _sameBarLeg: null,
            _seq: this._orderSeq,
        };
        if (kind.type !== 'market') {
            const px = parseFloat(price);
            if (!(px > 0) || !isOnGrid(px, cfg.tickSize)) {
                throw new Error(`SimBroker: price ${price} must be a positive multiple of tick ${cfg.tickSize}`);
            }
            if (kind.type === 'limit') {
                o.price = px;
                // Marketable on arrival: the last close is at or through the limit
                const last = this._lastBar.get(instrument);
                o._marketable = !!last && (kind.direction === 'buy' ? last.close <= px : last.close >= px);
            } else {
                o.stop_price = px;
            }
        }
        // A protective leg placed in reaction to an entry that filled on the current bar may still be hit
        // on that bar (docs/backtest-simbroker.md, "Same-bar entry and stop").
        const fills = this._entryFills.get(instrument);
        if (ro && fills && fills.has(uid)) {
            o._sameBarLeg = fills.get(uid);
        }
        this._orders.set(o.order_id, o);

        if (ro && kind.type === 'limit') {
            // A reduce-only limit can never exceed the open position (Deribit clamps it, or cancels it when
            // there is nothing to reduce). The one update carries the clamped amount or the cancel.
            this._clampReduceOnly(o, []);
        }
        this._queue.push({instrument: instrument, orders: [this._snapshot(o)]});
    }

    /** Cancel every resting order with the label. Resolves true, also when nothing matched. */
    async cancelByLabel(label) {
        for (const o of this._orders.values()) {
            if (o.label === label && this._isActive(o)) {
                this._setState(o, 'cancelled');
                o.cancel_reason = 'user_request';
                this._queue.push({instrument: o.instrument_name, orders: [this._snapshot(o)]});
            }
        }
        return true;
    }

    /**
     * Change size and trigger price of a resting stop order. Takes effect from the next bar.
     * Resolves false when the order is not a resting stop (the live connector logs and swallows that error).
     */
    async editStopOrder(orderId, orderSizeUSD, stopPrice) {
        const o = this._orders.get(orderId);
        if (!o || o.order_type !== 'stop_market' || !this._isResting(o)) {
            return false;
        }
        const cfg = this._instrument(o.instrument_name);
        const amount = parseFloat(orderSizeUSD);
        const px = parseFloat(stopPrice);
        if (!(amount > 0) || !isOnGrid(amount, cfg.contractSize) || !(px > 0) || !isOnGrid(px, cfg.tickSize)) {
            return false;
        }
        o.amount = amount;
        o.stop_price = px;
        o.last_update_timestamp = this._clock;
        // An edited order counts as newly placed for next-bar eligibility.
        o._placedAfter = this._lastBar.has(o.instrument_name) ? this._lastBar.get(o.instrument_name).time : null;
        this._queue.push({instrument: o.instrument_name, orders: [this._snapshot(o)]});
        return true;
    }

    /** Close the whole position with a reduce-only market order. It fills at the next bar's open. */
    async closeOpenPosition(instrument) {
        const p = this._position(instrument);
        if (p.size === 0) {
            return true;
        }
        await this.placeOrder(instrument, p.size > 0 ? ORDER_TYPES.sellmarket : ORDER_TYPES.buymarket,
            Math.abs(p.size), 0, 'close_position', true);
        return true;
    }

    // ---------------------------------------------------------------- bar driver

    /**
     * Fill orders that were resting before this bar, apply funding, and mark the position at the close.
     * Orders placed after the previous `process` call are eligible on this bar; orders placed after this
     * call are eligible from the next bar. Order updates are queued for `flushUpdates`.
     * @param {{time: number, open: number, high: number, low: number, close: number}} bar  1-minute bar
     * @param {string} [instrument]
     * @returns {Array<Object>} fills, in the order they happened
     */
    process(bar, instrument = this._defaultInstrument) {
        this._instrument(instrument);
        this._validateBar(bar, instrument);
        this._clock = bar.time;
        this._entryFills.set(instrument, new Map());
        this._openedThisBar.delete(instrument);
        for (const o of this._orders.values()) {
            if (o.instrument_name === instrument) {
                // A same-bar leg check not run by flushUpdates before this bar is dropped, never run late
                o._sameBarLeg = null;
            }
        }

        this._applyFunding(bar, instrument);

        const candidates = [];
        for (const o of this._orders.values()) {
            if (o.instrument_name === instrument && this._isActive(o) &&
                (o._placedAfter === null || bar.time > o._placedAfter)) {
                candidates.push(o);
            }
        }
        const fills = this._runPass(bar, instrument, candidates, 0, false);
        for (const o of candidates) {
            o._barsSeen++;
        }

        this._lastBar.set(instrument, bar);
        this._marks.set(instrument, bar.close);
        return fills;
    }

    /**
     * Deliver queued order updates to the subscribeOrderUpdates callbacks, in order, awaiting each one.
     * Protective legs placed during delivery for an entry that filled on the current bar are then checked
     * against that bar (same-bar rule) and their updates delivered too.
     * @returns {Promise<Array<Object>>} fills made by the same-bar leg check
     */
    async flushUpdates() {
        const fills = [];
        let deliveries = 0;
        for (;;) {
            while (this._queue.length) {
                if (++deliveries > this.maxDeliveries) {
                    throw new Error('SimBroker: too many order-update deliveries; the callback keeps placing orders');
                }
                const item = this._queue.shift();
                const cb = this._orderCallbacks.get(item.instrument);
                if (cb) {
                    await cb(item.orders);
                }
            }
            const legFills = this._runSameBarLegs();
            if (legFills.length === 0 && this._queue.length === 0) {
                break;
            }
            fills.push(...legFills);
        }
        return fills;
    }

    // ---------------------------------------------------------------- account read-outs

    /** Deposits + realised P&L - fees + funding, in BTC. */
    getEquityBTC() {
        return this._deposits + this._realized - this._fees + this._funding;
    }

    /** Unrealised P&L of the instrument's position at the last bar close, in BTC. */
    getUnrealizedPnlBTC(instrument = this._defaultInstrument) {
        const p = this._position(instrument);
        const mark = this._marks.get(instrument);
        if (p.size === 0 || !mark) {
            return 0;
        }
        return p.size * (1 / p.avgPrice - 1 / mark);
    }

    getAccount() {
        return {
            deposits_btc: this._deposits,
            realized_pnl_btc: this._realized,
            fees_btc: this._fees,
            funding_btc: this._funding,
            // false when no funding series entry ever applied and the constant rate is 0: funding not modelled
            funding_modelled: this._fundingSeriesUsed || this.fundingRate8h !== 0,
            equity_btc: this.getEquityBTC(),
            total_btc: this.getAccountTotalBTC(),
        };
    }

    /** Copy of the ledger: every deposit, fill, fee and funding payment, oldest first. */
    getLedger() {
        return this._ledger.map(e => Object.assign({}, e));
    }

    deposit(amountBTC, time = this._clock) {
        this._deposits += amountBTC;
        this._record({type: 'deposit', time: time, label: null, price: null, amount: amountBTC, fee: 0},
            this._defaultInstrument);
    }

    // ---------------------------------------------------------------- internals: fills

    _runPass(bar, instrument, candidates, startPos, legPass) {
        const fills = [];
        let pos = startPos;
        const path = this._path(bar);
        for (;;) {
            let best = null;
            for (const o of candidates) {
                if (!this._isActive(o)) {
                    continue;
                }
                const ev = this._evaluate(o, bar, path, pos, legPass);
                if (!ev) {
                    continue;
                }
                if (!best || this._before(ev, best)) {
                    best = ev;
                }
            }
            if (!best) {
                break;
            }
            if (this.sameBarMode === 'ohlc_path') {
                pos = best.pos;
            }
            const fill = this._fill(best, bar, instrument);
            if (fill) {
                fills.push(fill);
            }
        }
        return fills;
    }

    /** Whether event a happens before event b inside the bar. */
    _before(a, b) {
        if (this.sameBarMode === 'ohlc_path' && Math.abs(a.pos - b.pos) > EPS) {
            return a.pos < b.pos;
        }
        if (a.rank !== b.rank) {
            return a.rank < b.rank;
        }
        return a.seq < b.seq;
    }

    _rank(o) {
        if (o.order_type === 'market') {
            return CLASS_RANK.market;
        }
        if (!o.reduce_only) {
            return CLASS_RANK.open;
        }
        return o.order_type === 'stop_market' ? CLASS_RANK.stop : CLASS_RANK.limitExit;
    }

    /**
     * Can the order fill on this bar from path position `pos`, and at what price?
     * @returns {{order, pos, price, liquidity, rank, seq}|null}
     */
    _evaluate(o, bar, path, pos, legPass) {
        const cfg = this._instrument(o.instrument_name);
        const tick = cfg.tickSize;
        const slip = this.slippageTicks * tick;
        const buy = o.direction === 'buy';
        const ev = (p, price, liquidity) => ({
            order: o, pos: p, price: price, liquidity: liquidity, rank: this._rank(o), seq: o._seq
        });

        if (o.order_type === 'market') {
            if (legPass || pos > 0) {
                return null;
            }
            return ev(0, buy ? bar.open + slip : bar.open - slip, 'taker');
        }

        if (o.order_type === 'limit') {
            const L = o.price;
            const ticks = this.fillRule === 'touch' ? 0 : (this.fillRule === 'penetrate_n' ? this.penetrateTicks : 1);
            const level = buy ? L - ticks * tick : L + ticks * tick;
            if (this.sameBarMode === 'pessimistic' && o.reduce_only && this._openedThisBar.has(o.instrument_name)) {
                // Pessimistic: a reduce-only limit (a take-profit) never fills on the bar its position opened
                return null;
            }
            if (!legPass && pos === 0 && (buy ? bar.open <= level : bar.open >= level)) {
                // The bar opens beyond the limit by at least the fill rule's depth
                if (o._barsSeen === 0 && o._marketable) {
                    // Marketable on arrival (the last close was at or through the limit): it takes liquidity at
                    // the open plus slippage, never worse than its limit
                    return ev(0, buy ? Math.min(L, bar.open + slip) : Math.max(L, bar.open - slip), 'taker');
                }
                // A resting order fills at its own price when the market gaps through it
                return ev(0, this.restingGapFill === 'open' ? bar.open : L, 'maker');
            }
            const reach = this._reach(path, bar, level, buy ? 'down' : 'up', pos);
            if (reach === null) {
                return null;
            }
            return ev(reach, L, 'maker');
        }

        // stop_market: triggers when the bar trades at or through the stop
        const S = o.stop_price;
        if (!legPass && pos === 0 && (buy ? bar.open >= S : bar.open <= S)) {
            const worse = buy ? Math.max(S, bar.open) : Math.min(S, bar.open);
            return ev(0, buy ? worse + slip : worse - slip, 'taker');
        }
        const reach = this._reach(path, bar, S, buy ? 'up' : 'down', pos);
        if (reach === null) {
            return null;
        }
        return ev(reach, buy ? S + slip : S - slip, 'taker');
    }

    /** Intra-bar path for 'ohlc_path': open-low-high-close for an up bar, open-high-low-close for a down bar. */
    _path(bar) {
        return bar.close >= bar.open ?
            [bar.open, bar.low, bar.high, bar.close] :
            [bar.open, bar.high, bar.low, bar.close];
    }

    /**
     * First path position at or after `from` where price reaches `level` ('down': price <= level,
     * 'up': price >= level), or null. In pessimistic mode the whole bar range counts and the position is 0.
     */
    _reach(path, bar, level, side, from) {
        const hit = (price) => side === 'down' ? price <= level + EPS : price >= level - EPS;
        if (this.sameBarMode === 'pessimistic') {
            return hit(side === 'down' ? bar.low : bar.high) ? 0 : null;
        }
        const priceAt = (p) => {
            const i = Math.min(Math.floor(p), path.length - 2);
            return path[i] + (path[i + 1] - path[i]) * (p - i);
        };
        if (hit(priceAt(from))) {
            return from;
        }
        for (let i = Math.floor(from); i < path.length - 1; i++) {
            const end = path[i + 1];
            if (hit(end)) {
                const start = path[i];
                const p = i + (start === end ? 0 : (start - level) / (start - end));
                return Math.max(p, from);
            }
        }
        return null;
    }

    /** Execute one fill event, update account, ledger and queue the order updates. */
    _fill(ev, bar, instrument) {
        const o = ev.order;
        const updates = [];
        let amount = o.amount;
        if (o.reduce_only) {
            amount = Math.min(amount, this._reducible(o));
            if (amount <= 0) {
                // Nothing to reduce: a reduce-only order never opens or increases a position
                this._setState(o, 'cancelled');
                o.cancel_reason = 'reduce_only';
                this._queue.push({instrument: instrument, orders: [this._snapshot(o)]});
                return null;
            }
            o.amount = amount;
        }

        const sizeBefore = Math.abs(this._position(instrument).size);
        const realized = this._applyToPosition(instrument, o.direction, amount, ev.price);
        if (Math.abs(this._position(instrument).size) > sizeBefore) {
            this._openedThisBar.add(instrument);
        }
        const rate = ev.liquidity === 'maker' ? this.makerFee : this.takerFee;
        const fee = rate * amount / ev.price;
        this._realized += realized;

        o.filled_amount = amount;
        o.average_price = ev.price;
        this._setState(o, 'filled');
        const pos = this._position(instrument);
        const fill = {
            time: bar.time, order_id: o.order_id, label: o.label, direction: o.direction, order_type: o.order_type,
            price: ev.price, amount: amount, liquidity: ev.liquidity, fee: fee, realized_pnl: realized,
            position: pos.size
        };
        this._record({
            type: 'fill', time: bar.time, label: o.label, order_id: o.order_id, direction: o.direction,
            price: ev.price, amount: amount, liquidity: ev.liquidity, fee: fee, realized_pnl: realized
        }, instrument);
        this._fees += fee;
        this._record({
            type: 'fee', time: bar.time, label: o.label, order_id: o.order_id, price: ev.price, amount: amount,
            liquidity: ev.liquidity, fee: fee
        }, instrument);
        fill.equity = this.getEquityBTC();

        if (!o.reduce_only) {
            this._entryFills.get(instrument).set(splitLabel(o.label).uid, {pos: ev.pos});
        }

        // Resting reduce-only limits shrink with the position, and are cancelled when it is gone
        for (const other of this._orders.values()) {
            if (other !== o && other.instrument_name === instrument && other.reduce_only &&
                other.order_type === 'limit' && this._isActive(other)) {
                this._clampReduceOnly(other, updates);
            }
        }
        this._queue.push({instrument: instrument, orders: [this._snapshot(o)].concat(updates)});
        return fill;
    }

    /** Amount (USD) this reduce-only order may trade without increasing or flipping the position. */
    _reducible(o) {
        const size = this._position(o.instrument_name).size;
        if (o.direction === 'sell') {
            return size > 0 ? size : 0;
        }
        return size < 0 ? -size : 0;
    }

    _clampReduceOnly(o, updates) {
        const reducible = this._reducible(o);
        if (reducible <= 0) {
            this._setState(o, 'cancelled');
            o.cancel_reason = 'reduce_only';
            updates.push(this._snapshot(o));
        } else if (o.amount > reducible) {
            o.amount = reducible;
            o.last_update_timestamp = this._clock;
            updates.push(this._snapshot(o));
        }
    }

    /**
     * Apply a fill to the net position. Average entry for an inverse contract is the harmonic mean of the
     * fill prices weighted by USD amount. Returns the realised P&L in BTC.
     */
    _applyToPosition(instrument, direction, amount, price) {
        const p = this._position(instrument);
        const q = direction === 'buy' ? amount : -amount;
        if (p.size === 0 || Math.sign(p.size) === Math.sign(q)) {
            const abs = Math.abs(p.size);
            p.avgPrice = abs === 0 ? price : (abs + amount) / (abs / p.avgPrice + amount / price);
            p.size += q;
            return 0;
        }
        const closing = Math.min(amount, Math.abs(p.size));
        // Long: amount * (1/entry - 1/exit). Short: the negative.
        const realized = Math.sign(p.size) * closing * (1 / p.avgPrice - 1 / price);
        const rest = amount - closing;
        p.size += q;
        if (Math.abs(p.size) < EPS) {
            p.size = 0;
            p.avgPrice = 0;
        } else if (rest > 0) {
            p.avgPrice = price;
        }
        return realized;
    }

    // ---------------------------------------------------------------- internals: same-bar legs, funding

    _runSameBarLegs() {
        const fills = [];
        for (const [instrument, bar] of this._lastBar.entries()) {
            const legs = [];
            for (const o of this._orders.values()) {
                if (o.instrument_name === instrument && o._sameBarLeg && this._isActive(o)) {
                    legs.push(o);
                }
            }
            if (legs.length === 0) {
                continue;
            }
            const start = Math.min(...legs.map(o => o._sameBarLeg.pos));
            for (const o of legs) {
                o._sameBarLeg = null;
            }
            fills.push(...this._runPass(bar, instrument, legs, start, true));
        }
        return fills;
    }

    /** Rate of the last series entry at or before `time` (binary search), else the constant rate. */
    _fundingRateAt(time) {
        const s = this.fundingSeries;
        let lo = 0;
        let hi = s.length - 1;
        let found = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (s[mid].time_ms <= time) {
                found = mid;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        if (found >= 0) {
            this._fundingSeriesUsed = true;
            return s[found].rate;
        }
        return this.fundingRate8h;
    }

    /**
     * Funding over this bar on the position held at its open, valued at the open:
     * received_btc = -sign(size) * rate_8h * (|size_usd| / open) * (barMs / 8h). A positive rate means
     * longs pay shorts.
     */
    _applyFunding(bar, instrument) {
        const rate = this._fundingRateAt(bar.time);
        const p = this._position(instrument);
        if (p.size === 0 || rate === 0) {
            return;
        }
        const payment = -Math.sign(p.size) * rate * (Math.abs(p.size) / bar.open) * (this.barMs / EIGHT_HOURS_MS);
        this._funding += payment;
        this._record({
            type: 'funding', time: bar.time, label: null, price: bar.open, amount: payment, fee: 0, rate_8h: rate
        }, instrument);
    }

    // ---------------------------------------------------------------- internals: helpers

    _record(entry, instrument) {
        const p = this._position(instrument);
        entry.instrument = instrument;
        entry.position = p.size;
        entry.equity = this.getEquityBTC();
        this._ledger.push(entry);
    }

    _instrument(name) {
        const cfg = this._instruments.get(name);
        if (!cfg) {
            throw new Error(`SimBroker: unknown instrument ${name}`);
        }
        return cfg;
    }

    _position(instrument) {
        if (!this._positions.has(instrument)) {
            this._positions.set(instrument, {size: 0, avgPrice: 0});
        }
        return this._positions.get(instrument);
    }

    _parseOrderType(orderType) {
        const m = /^(buy|sell)_(limit|stop_market|market)$/.exec(String(orderType));
        if (!m) {
            throw new Error(`SimBroker: unsupported order type ${orderType}`);
        }
        return {direction: m[1], type: m[2]};
    }

    _validateBar(bar, instrument) {
        const ok = bar && ['time', 'open', 'high', 'low', 'close'].every(k => Number.isFinite(bar[k])) &&
            bar.high >= Math.max(bar.open, bar.close) && bar.low <= Math.min(bar.open, bar.close);
        if (!ok) {
            throw new Error(`SimBroker: invalid bar ${JSON.stringify(bar)}`);
        }
        const last = this._lastBar.get(instrument);
        if (last && bar.time <= last.time) {
            throw new Error(`SimBroker: bar time ${bar.time} is not after ${last.time}`);
        }
    }

    _isActive(o) {
        return o.order_state === 'open' || o.order_state === 'untriggered';
    }

    /** Resting in the book (or waiting to trigger). Market orders never rest. */
    _isResting(o) {
        return this._isActive(o) && o.order_type !== 'market';
    }

    _setState(o, state) {
        o.order_state = state;
        o.last_update_timestamp = this._clock;
    }

    /** Public copy of an order, without internal fields. */
    _snapshot(o) {
        const copy = {};
        for (const k of Object.keys(o)) {
            if (k[0] !== '_') {
                copy[k] = o[k];
            }
        }
        return copy;
    }
}

SimBroker.DEFAULT_INSTRUMENT = DEFAULT_INSTRUMENT;
SimBroker.ORDER_TYPES = ORDER_TYPES;

module.exports = SimBroker;
