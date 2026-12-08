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
 *
 * Instruments: pass specs from src/backtest/instruments.js (`loadInstrumentSpec`). Inverse contracts (position
 * in USD) and linear contracts (position in base units) are both supported; each settlement currency has its
 * own account and nothing is netted across currencies. A legacy `{name, tickSize, contractSize}` config is
 * still accepted for BTC-PERPETUAL only (an inverse contract settled in BTC, default fees). Every other name,
 * ETH-PERPETUAL included, is refused: build it from a full spec (`loadInstrumentSpec`).
 */

const iDataConnector = require('../interfaces/iDataConnector');
const {validateOrderArgs} = require('../interfaces/orderargs');
const {validateSpec} = require('./instruments');

const EIGHT_HOURS_MS = 8 * 60 * 60 * 1000;
const EPS = 1e-9;

const DEFAULT_INSTRUMENT = Object.freeze({
    name: 'BTC-PERPETUAL',
    tickSize: 0.5,      // USD
    contractSize: 10,   // USD per contract (inverse: P&L is paid in BTC)
    leverage: 50,       // reported in getPosition().leverage
});

// A legacy `{name, tickSize, contractSize}` config is an inverse perpetual settled in BTC, with the default
// fees. Only BTC-PERPETUAL qualifies; every other instrument must use a full spec, so it can never silently
// take the default fees, tick size or contract type.
const LEGACY_NAME = 'BTC-PERPETUAL';
const LEGACY_FORBIDDEN_KEYS = ['kind', 'baseCurrency', 'quoteCurrency', 'makerFee', 'takerFee'];

const DEFAULT_MAKER_FEE = 0.00015;
const DEFAULT_TAKER_FEE = 0.00035;

/**
 * Normalise one entry of `options.instruments`. A legacy config (neither `inverse` nor `settlementCurrency`)
 * is an inverse BTC-PERPETUAL contract settled in BTC, with the default fees or the broker's fee options.
 * Anything else is a full spec and goes
 * through the strict validation of instruments.js, so a half-filled spec fails instead of defaulting.
 */
function normaliseInstrument(cfg) {
    if (cfg && typeof cfg === 'object' && cfg.inverse === undefined && cfg.settlementCurrency === undefined) {
        const merged = Object.assign({leverage: DEFAULT_INSTRUMENT.leverage}, cfg);
        const specKeys = LEGACY_FORBIDDEN_KEYS.filter(k => cfg[k] !== undefined);
        if (specKeys.length) {
            throw new Error(`SimBroker: legacy instrument config for ${cfg.name} carries spec keys ` +
                `${specKeys.join(', ')}; give a full spec (instruments.js) with inverse and settlementCurrency`);
        }
        if (typeof merged.name !== 'string' || !merged.name ||
            !(Number.isFinite(merged.tickSize) && merged.tickSize > 0) ||
            !(Number.isFinite(merged.contractSize) && merged.contractSize > 0)) {
            throw new Error('SimBroker: instrument config needs name, tickSize > 0 and contractSize > 0');
        }
        if (merged.name !== LEGACY_NAME) {
            throw new Error(`SimBroker: ${merged.name} needs a full spec (loadInstrumentSpec); the legacy ` +
                '{name, tickSize, contractSize} config is only for BTC-PERPETUAL');
        }
        return Object.freeze(Object.assign(merged, {
            kind: 'future', inverse: true, baseCurrency: 'BTC', quoteCurrency: 'USD',
            settlementCurrency: 'BTC', legacy: true
        }));
    }
    const spec = validateSpec(cfg, 'SimBroker instruments');
    return Object.freeze(Object.assign({}, spec, {leverage: cfg.leverage === undefined ? null : cfg.leverage}));
}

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
    // Tolerance grows with value/step (float error is relative), but stays far below half a step
    return Math.abs(n - Math.round(n)) < Math.max(EPS, 8 * Number.EPSILON * Math.abs(n));
}

function splitLabel(label) {
    const parts = String(label).split('|');
    const role = parts.pop();
    return {uid: parts.join('|'), role: role};
}

class SimBroker extends iDataConnector {

    /**
     * @param {Object} [options]
     * @param {Array<Object>} [options.instruments]  Specs from `loadInstrumentSpec`, or legacy configs
     *        `{name, tickSize, contractSize, leverage}` (BTC-PERPETUAL only: inverse, settled in BTC; any other
     *        name is refused and needs a full spec). The first is the default
     *        instrument. Default: BTC-PERPETUAL, tick 0.5, contract 10 USD.
     * @param {string} [options.fillRule]        'trade_through' (default) | 'penetrate_n' | 'touch'
     * @param {number} [options.penetrateTicks]  N for 'penetrate_n' (default 2)
     * @param {number} [options.slippageTicks]   Ticks of slippage on stop and market fills (default 2)
     * @param {string} [options.sameBarMode]     'pessimistic' (default) | 'ohlc_path'
     * @param {string} [options.restingGapFill]  Price for a resting limit when a later bar opens beyond it:
     *        'limit' (default, the order's own price) | 'open'
     * @param {number|Object} [options.makerFee]  Fraction of notional that overrides the instrument's own maker
     *        commission (a spec's, else 0.00015 for a legacy config). An object keyed by instrument name; a bare
     *        number is accepted only with one instrument. Unlisted instruments keep their own commission
     *        The `broker.makerFee` property only echoes a bare-number option, or the legacy default 0.00015 when
     *        every instrument is a legacy config; it is `undefined` otherwise and is never the rate charged, which
     *        is decided per instrument
     * @param {number|Object} [options.takerFee]  Same for the taker fee (legacy default 0.00035, same read-out rule)
     * @param {Array<{time_ms: number, rate: number}>|Object} [options.fundingSeries]  8-hour funding rates; each
     *        rate applies from its time_ms until the next entry. An object keyed by instrument name; a bare array
     *        is accepted only with one instrument
     * @param {number|Object} [options.fundingRate8h]  Constant 8-hour funding rate used when no series entry
     *        applies (default 0). Same keying rule as fundingSeries
     * @param {number} [options.barMs]           Bar length in ms (default 60000)
     * @param {number} [options.depositBTC]      Starting deposit in BTC (default 1 when a BTC-settled
     *        instrument exists, else none)
     * @param {Object} [options.deposits]        Starting deposits by settlement currency, e.g. `{ETH: 10}`
     * @param {number} [options.maxDeliveries]   Guard against an update loop in flushUpdates (default 10000)
     */
    constructor(options = {}) {
        super();
        const instruments = options.instruments || [DEFAULT_INSTRUMENT];
        if (!Array.isArray(instruments) || instruments.length === 0) {
            throw new Error('SimBroker: instruments must be a non-empty array');
        }
        this._instruments = new Map();
        for (const raw of instruments) {
            const cfg = normaliseInstrument(raw);
            if (this._instruments.has(cfg.name)) {
                throw new Error(`SimBroker: instrument ${cfg.name} is configured twice`);
            }
            this._instruments.set(cfg.name, cfg);
        }
        this._defaultInstrument = this._instruments.keys().next().value;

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
        // An explicit fee option overrides only the instrument it names; otherwise a spec's own commission is
        // used and the defaults apply only to legacy configs, which carry none.
        this._feeOverride = {
            maker: this._keyedOption(options.makerFee, 'makerFee'),
            taker: this._keyedOption(options.takerFee, 'takerFee'),
        };
        for (const group of Object.values(this._feeOverride)) {
            for (const [name, rate] of Object.entries(group)) {
                if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate >= 1) {
                    throw new Error(`SimBroker: fee for ${name} must be a fraction in [0, 1), got ${rate}`);
                }
            }
        }
        // Legacy read-out of the rate a legacy config is charged: a bare-number option, else the default when
        // every instrument is a legacy config, else undefined (specs carry their own commissions). The fee
        // actually charged is decided per instrument by `_fee`.
        const allLegacy = Array.from(this._instruments.values()).every(c => c.legacy);
        this.makerFee = typeof options.makerFee === 'number' ? options.makerFee :
            (allLegacy ? DEFAULT_MAKER_FEE : undefined);
        this.takerFee = typeof options.takerFee === 'number' ? options.takerFee :
            (allLegacy ? DEFAULT_TAKER_FEE : undefined);
        this._setupFunding(options);
        this.barMs = options.barMs !== undefined ? options.barMs : 60000;
        this.maxDeliveries = options.maxDeliveries !== undefined ? options.maxDeliveries : 10000;

        this._orders = new Map();          // order_id -> order (open and closed)
        // order_id -> order, open or untriggered only, in placement order (issue #514). An order leaves it when it
        // fills or is cancelled and never comes back, so a loop over the active orders reads this, not every order
        // ever placed, and meets them in the same order.
        this._active = new Map();
        this._orderSeq = 0;
        this._positions = new Map();       // instrument -> {size (signed: USD inverse, base units linear), avgPrice}
        this._marks = new Map();           // instrument -> last bar close
        this._lastBar = new Map();         // instrument -> last processed bar
        this._entryFills = new Map();      // instrument -> Map(uid -> {pos}) for non reduce-only fills this bar
        this._openedThisBar = new Set();   // instruments whose position was opened or increased this bar
        this._orderCallbacks = new Map();  // instrument -> callback
        this._queue = [];                  // pending order updates: {instrument, orders: Array}
        this._positionInstrument = this._defaultInstrument;
        this._clock = 0;                   // time of the last processed bar, ms

        this._accounts = new Map();        // settlement currency -> {deposits, realized, fees, funding}
        for (const cfg of this._instruments.values()) {
            if (!this._accounts.has(cfg.settlementCurrency)) {
                this._accounts.set(cfg.settlementCurrency, {deposits: 0, realized: 0, fees: 0, funding: 0});
            }
        }
        this._ledger = [];
        this._setupDeposits(options);
    }

    /**
     * Per-instrument option as a plain object keyed by instrument name. A bare value (number or array) is
     * accepted only with a single instrument, so one instrument's setting can never silently apply to another.
     */
    _keyedOption(value, what) {
        const names = Array.from(this._instruments.keys());
        const isMap = value !== undefined && value !== null && typeof value === 'object' && !Array.isArray(value);
        if (isMap) {
            for (const k of Object.keys(value)) {
                if (!this._instruments.has(k)) {
                    throw new Error(`SimBroker: ${what} names unknown instrument ${k}`);
                }
            }
            return value;
        }
        if (value === undefined) {
            return {};
        }
        if (names.length > 1) {
            throw new Error(`SimBroker: ${what} must be an object keyed by instrument name when more than ` +
                'one instrument is configured');
        }
        return {[names[0]]: value};
    }

    /** Funding inputs, per instrument. */
    _setupFunding(options) {
        const names = Array.from(this._instruments.keys());
        const series = this._keyedOption(options.fundingSeries, 'fundingSeries');
        const rates = this._keyedOption(options.fundingRate8h, 'fundingRate8h');
        this._funding = new Map();
        this._fundingUsed = new Set();
        for (const name of names) {
            this._funding.set(name, {
                rate8h: rates[name] !== undefined ? rates[name] : 0,
                series: (series[name] || []).slice().sort((a, b) => a.time_ms - b.time_ms),
            });
        }
        // Single-instrument views, as before
        const first = this._funding.get(names[0]);
        this.fundingRate8h = first.rate8h;
        this.fundingSeries = first.series;
    }

    _setupDeposits(options) {
        const deposits = Object.assign({}, options.deposits);
        if (options.depositBTC !== undefined && deposits.BTC !== undefined) {
            throw new Error('SimBroker: give the BTC deposit as depositBTC or deposits.BTC, not both');
        }
        if (options.depositBTC !== undefined) {
            deposits.BTC = options.depositBTC;
        } else if (deposits.BTC === undefined && this._accounts.has('BTC')) {
            deposits.BTC = 1;
        }
        const currencies = Object.keys(deposits).sort().sort((a, b) => (b === 'BTC') - (a === 'BTC'));
        for (const currency of currencies) {
            if (deposits[currency]) {
                this.deposit(deposits[currency], null, currency);
            }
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
                volume: 0, open_interest: 0, tick_size: cfg.tickSize, contract_size: cfg.contractSize,
                settlement_currency: cfg.settlementCurrency, inverse: cfg.inverse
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

    /** BTC equity including unrealised P&L at the last bar close. Other currencies are not included. */
    getAccountTotalBTC() {
        return this._accounts.has('BTC') ? this.getAccountTotal('BTC') : 0;
    }

    /**
     * Position on the instrument set up in setupPositionSubscriptions (the default instrument otherwise).
     * Same fields as the Deribit position object that the logic reads, plus average_price and direction.
     */
    getPosition() {
        return this.getPositionFor(this._positionInstrument);
    }

    /**
     * The instrument facts the engine sizes from (optional connector method, read by TradingLogic.getSizingSpec):
     * the spec, the taker fee that applies to this instrument and the stop slippage this broker simulates.
     */
    getInstrumentSpec(instrument) {
        const cfg = this._instrument(instrument);
        const override = this._feeOverride.taker[cfg.name];
        return {
            name: cfg.name, inverse: cfg.inverse, tickSize: cfg.tickSize, contractSize: cfg.contractSize,
            settlementCurrency: cfg.settlementCurrency,
            takerFee: override !== undefined ? override :
                (cfg.takerFee !== undefined ? cfg.takerFee : DEFAULT_TAKER_FEE),
            slippageTicks: this.slippageTicks
        };
    }

    getPositionFor(instrument) {
        const cfg = this._instrument(instrument);
        const p = this._position(instrument);
        return {
            instrument_name: instrument,
            size: p.size,
            average_price: p.size === 0 ? 0 : p.avgPrice,
            direction: p.size > 0 ? 'buy' : (p.size < 0 ? 'sell' : 'zero'),
            floating_profit_loss: this.getUnrealizedPnl(instrument),
            leverage: cfg.leverage,
            settlement_currency: cfg.settlementCurrency,
            inverse: cfg.inverse,
        };
    }

    // ---------------------------------------------------------------- interface: orders

    async getOpenOrders(instrument) {
        const result = [];
        for (const o of this._active.values()) {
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
        // `orderSizeUSD` is USD for an inverse contract and base units for a linear one (the name is the
        // connector interface's); it must be a positive multiple of the instrument's contract size.
        const cfg = this._instrument(instrument);
        const kind = this._parseOrderType(orderType);
        // Same checks, same messages as Deribit.placeOrder (issue #258)
        validateOrderArgs('SimBroker', orderType, orderSizeUSD, price, label);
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
            _legEntry: null,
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
        this._active.set(o.order_id, o);

        if (ro && kind.type === 'limit') {
            // A reduce-only limit can never exceed the open position (Deribit clamps it, or cancels it when
            // there is nothing to reduce). The one update carries the clamped amount or the cancel.
            this._clampReduceOnly(o, []);
        }
        this._queue.push({instrument: instrument, orders: [this._snapshot(o)]});
    }

    /** Cancel every resting order with the label. Resolves true, also when nothing matched. */
    async cancelByLabel(label) {
        for (const o of this._active.values()) {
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
     * Resolves true when the edit took, false when the order is not a resting stop or the size or price is off the
     * grid (the live connector resolves false when the exchange refuses the edit).
     */
    async editStopOrder(orderId, orderSizeUSD, stopPrice) {
        // `orderSizeUSD`: USD for an inverse contract, base units for a linear one (see placeOrder).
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
        // Only an active order's same-bar leg is ever read (_runSameBarLegs), so only active orders are reset
        for (const o of this._active.values()) {
            if (o.instrument_name === instrument) {
                // A same-bar leg check not run by flushUpdates before this bar is dropped, never run late
                o._sameBarLeg = null;
            }
        }

        this._applyFunding(bar, instrument);

        const candidates = [];
        for (const o of this._active.values()) {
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

    /** Deposits + realised P&L - fees + funding, in BTC (0 when no instrument settles in BTC). */
    getEquityBTC() {
        return this._accounts.has('BTC') ? this.getEquity('BTC') : 0;
    }

    /** Deposits + realised P&L - fees + funding of one settlement currency's account. */
    getEquity(currency) {
        const a = this._account(currency);
        return a.deposits + a.realized - a.fees + a.funding;
    }

    /** Equity plus the unrealised P&L of every instrument settled in the currency, at the last bar close. */
    getAccountTotal(currency) {
        let unrealized = 0;
        for (const cfg of this._instruments.values()) {
            if (cfg.settlementCurrency === currency) {
                unrealized += this.getUnrealizedPnl(cfg.name);
            }
        }
        return this.getEquity(currency) + unrealized;
    }

    /**
     * Unrealised P&L of the instrument's position at the last bar close, in the instrument's settlement
     * currency (getPositionFor().settlement_currency). Reported separately and not included in equity.
     */
    getUnrealizedPnl(instrument = this._defaultInstrument) {
        const cfg = this._instrument(instrument);
        const p = this._position(instrument);
        const mark = this._marks.get(instrument);
        if (p.size === 0 || !mark) {
            return 0;
        }
        return this._pnl(cfg, p.size, p.avgPrice, mark);
    }

    /**
     * Unrealised P&L in BTC. Throws for an instrument that does not settle in BTC, so a figure in another
     * currency is never read as BTC; use getUnrealizedPnl for those.
     */
    getUnrealizedPnlBTC(instrument = this._defaultInstrument) {
        const cfg = this._instrument(instrument);
        if (cfg.settlementCurrency !== 'BTC') {
            throw new Error(`SimBroker: ${instrument} settles in ${cfg.settlementCurrency}, not BTC; ` +
                'use getUnrealizedPnl');
        }
        return this.getUnrealizedPnl(instrument);
    }

    /**
     * Equity and total in USD at supplied USD prices per settlement currency, e.g. `{BTC: 60000, ETH: 3000,
     * USDC: 1}`. Every currency with an account needs a finite price > 0: nothing is assumed, not even USDC.
     * @returns {{equity_usd: number, total_usd: number, prices: Object}}
     */
    getUsdView(prices) {
        let equity = 0;
        let total = 0;
        for (const currency of this._accounts.keys()) {
            const price = prices && prices[currency];
            if (typeof price !== 'number' || !Number.isFinite(price) || !(price > 0)) {
                throw new Error(`SimBroker: getUsdView needs a USD price > 0 for ${currency}`);
            }
            equity += this.getEquity(currency) * price;
            total += this.getAccountTotal(currency) * price;
        }
        return {equity_usd: equity, total_usd: total, prices: Object.assign({}, prices)};
    }

    /**
     * The `*_btc` fields describe the BTC account (zero when there is none) and keep their old meaning.
     * `accounts` has one entry per settlement currency.
     */
    getAccount() {
        const accounts = {};
        for (const [currency, a] of this._accounts.entries()) {
            accounts[currency] = {
                deposits: a.deposits, realized_pnl: a.realized, fees: a.fees, funding: a.funding,
                equity: this.getEquity(currency), total: this.getAccountTotal(currency),
            };
        }
        const btc = this._accounts.get('BTC') || {deposits: 0, realized: 0, fees: 0, funding: 0};
        const modelled = {};
        for (const name of this._instruments.keys()) {
            modelled[name] = this._fundingUsed.has(name) || this._funding.get(name).rate8h !== 0;
        }
        return {
            deposits_btc: btc.deposits,
            realized_pnl_btc: btc.realized,
            fees_btc: btc.fees,
            funding_btc: btc.funding,
            // false when no funding series entry ever applied and the constant rate is 0: funding not modelled.
            // With several instruments this is true only when every one of them has funding modelled.
            funding_modelled: Object.keys(modelled).every(k => modelled[k]),
            funding_modelled_by_instrument: modelled,
            equity_btc: this.getEquityBTC(),
            total_btc: this.getAccountTotalBTC(),
            accounts: accounts,
        };
    }

    /** Copy of the ledger: every deposit, fill, fee and funding payment, oldest first. */
    getLedger() {
        return this._ledger.map(e => Object.assign({}, e));
    }

    /** Add (or, negative, remove) funds in a settlement currency that at least one instrument uses. */
    deposit(amount, time = this._clock, currency = 'BTC') {
        if (typeof amount !== 'number' || !Number.isFinite(amount)) {
            throw new Error(`SimBroker: deposit amount must be a finite number, got ${amount}`);
        }
        const account = this._account(currency);
        account.deposits += amount;
        const home = Array.from(this._instruments.values()).find(c => c.settlementCurrency === currency);
        this._record({type: 'deposit', time: time, label: null, price: null, amount: amount, fee: 0},
            home.name, currency);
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
        // `ref` is the market price at the fill, without slippage: where a leg placed for this fill starts (#197)
        const ev = (p, price, liquidity, ref = price) => ({
            order: o, pos: p, price: price, liquidity: liquidity, rank: this._rank(o), seq: o._seq, ref: ref
        });

        if (o.order_type === 'market') {
            if (legPass || pos > 0) {
                return null;
            }
            return ev(0, buy ? bar.open + slip : bar.open - slip, 'taker', bar.open);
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
                    return ev(0, buy ? Math.min(L, bar.open + slip) : Math.max(L, bar.open - slip), 'taker', bar.open);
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
            return ev(0, buy ? worse + slip : worse - slip, 'taker', worse);
        }
        const leg = legPass ? o._legEntry : null;
        if (leg && (buy ? leg.ref >= S : leg.ref <= S)) {
            // A protective stop placed for an entry that filled on this bar, already at or through the price that
            // entry filled at (issue #197): it triggers at once and fills at the worse of the stop and that price,
            // never at the stop price beyond the market, which would book the gap as profit
            const worse = buy ? Math.max(S, leg.ref) : Math.min(S, leg.ref);
            return ev(Math.max(leg.pos, pos), buy ? worse + slip : worse - slip, 'taker', worse);
        }
        const reach = this._reach(path, bar, S, buy ? 'up' : 'down', pos);
        if (reach === null) {
            return null;
        }
        return ev(reach, buy ? S + slip : S - slip, 'taker', S);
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
        const cfg = this._instrument(instrument);
        const account = this._account(cfg.settlementCurrency);
        const fee = this._fee(cfg, ev.liquidity, amount, ev.price);
        account.realized += realized;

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
        }, instrument, cfg.settlementCurrency);
        account.fees += fee;
        this._record({
            type: 'fee', time: bar.time, label: o.label, order_id: o.order_id, price: ev.price, amount: amount,
            liquidity: ev.liquidity, fee: fee
        }, instrument, cfg.settlementCurrency);
        fill.equity = this.getEquity(cfg.settlementCurrency);
        fill.currency = cfg.settlementCurrency;

        if (!o.reduce_only) {
            this._entryFills.get(instrument).set(splitLabel(o.label).uid, {pos: ev.pos, ref: ev.ref});
        }

        // Resting reduce-only limits shrink with the position, and are cancelled when it is gone
        for (const other of this._active.values()) {
            if (other !== o && other.instrument_name === instrument && other.reduce_only &&
                other.order_type === 'limit' && this._isActive(other)) {
                this._clampReduceOnly(other, updates);
            }
        }
        this._queue.push({instrument: instrument, orders: [this._snapshot(o)].concat(updates)});
        return fill;
    }

    /**
     * Amount (USD for inverse, base units for linear) this reduce-only order may trade without increasing or
     * flipping the position.
     */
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
     * P&L of a signed position `size` (positive long) from `entry` to `exit`, in the settlement currency.
     * Inverse: size_usd * (1/entry - 1/exit). Linear: size_base * (exit - entry).
     */
    _pnl(cfg, size, entry, exit) {
        return cfg.inverse ? size * (1 / entry - 1 / exit) : size * (exit - entry);
    }

    /**
     * Trading fee in the settlement currency. Inverse: rate * amount_usd / price (a fraction of the underlying).
     * Linear: rate * amount_base * price (a fraction of the notional in the quote currency).
     */
    _fee(cfg, liquidity, amount, price) {
        const own = this._feeOverride;
        const maker = own.maker[cfg.name] !== undefined ? own.maker[cfg.name] :
            (cfg.makerFee !== undefined ? cfg.makerFee : DEFAULT_MAKER_FEE);
        const taker = own.taker[cfg.name] !== undefined ? own.taker[cfg.name] :
            (cfg.takerFee !== undefined ? cfg.takerFee : DEFAULT_TAKER_FEE);
        const rate = liquidity === 'maker' ? maker : taker;
        return cfg.inverse ? rate * amount / price : rate * amount * price;
    }

    /**
     * Apply a fill to the net position. Average entry for an inverse contract is the harmonic mean of the
     * fill prices weighted by USD amount; for a linear contract it is the arithmetic mean weighted by base
     * amount. Returns the realised P&L in the instrument's settlement currency.
     */
    _applyToPosition(instrument, direction, amount, price) {
        const cfg = this._instrument(instrument);
        const p = this._position(instrument);
        const q = direction === 'buy' ? amount : -amount;
        if (p.size === 0 || Math.sign(p.size) === Math.sign(q)) {
            const abs = Math.abs(p.size);
            if (abs === 0) {
                p.avgPrice = price;
            } else if (cfg.inverse) {
                p.avgPrice = (abs + amount) / (abs / p.avgPrice + amount / price);
            } else {
                p.avgPrice = (abs * p.avgPrice + amount * price) / (abs + amount);
            }
            p.size += q;
            return 0;
        }
        const closing = Math.min(amount, Math.abs(p.size));
        const realized = this._pnl(cfg, Math.sign(p.size) * closing, p.avgPrice, price);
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
            for (const o of this._active.values()) {
                if (o.instrument_name === instrument && o._sameBarLeg && this._isActive(o)) {
                    legs.push(o);
                }
            }
            if (legs.length === 0) {
                continue;
            }
            const start = Math.min(...legs.map(o => o._sameBarLeg.pos));
            for (const o of legs) {
                // The entry fill the leg was placed for, read by the leg's own check in this pass only
                o._legEntry = o._sameBarLeg;
                o._sameBarLeg = null;
            }
            fills.push(...this._runPass(bar, instrument, legs, start, true));
            for (const o of legs) {
                o._legEntry = null;
            }
        }
        return fills;
    }

    /** Rate of the instrument's last series entry at or before `time` (binary search), else its constant rate. */
    _fundingRateAt(time, instrument = this._defaultInstrument) {
        const f = this._funding.get(instrument);
        const s = f.series;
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
            this._fundingUsed.add(instrument);
            return s[found].rate;
        }
        return f.rate8h;
    }

    /**
     * Funding over this bar on the position held at its open, valued at the open, in the settlement currency.
     * Inverse: received = -sign(size) * rate_8h * (|size_usd| / open) * (barMs / 8h).
     * Linear:  received = -sign(size) * rate_8h * (|size_base| * open) * (barMs / 8h).
     * A positive rate means longs pay shorts.
     */
    _applyFunding(bar, instrument) {
        const cfg = this._instrument(instrument);
        const rate = this._fundingRateAt(bar.time, instrument);
        const p = this._position(instrument);
        if (p.size === 0 || rate === 0) {
            return;
        }
        const value = cfg.inverse ? Math.abs(p.size) / bar.open : Math.abs(p.size) * bar.open;
        const payment = -Math.sign(p.size) * rate * value * (this.barMs / EIGHT_HOURS_MS);
        this._account(cfg.settlementCurrency).funding += payment;
        this._record({
            type: 'funding', time: bar.time, label: null, price: bar.open, amount: payment, fee: 0, rate_8h: rate
        }, instrument, cfg.settlementCurrency);
    }

    // ---------------------------------------------------------------- internals: helpers

    /** `entry.equity` is the equity of `currency`'s account after the entry; `entry.currency` names it. */
    _record(entry, instrument, currency) {
        const p = this._position(instrument);
        entry.instrument = instrument;
        entry.currency = currency;
        entry.position = p.size;
        entry.equity = this.getEquity(currency);
        this._ledger.push(entry);
    }

    _account(currency) {
        const a = this._accounts.get(currency);
        if (!a) {
            throw new Error(`SimBroker: no instrument settles in ${currency}`);
        }
        return a;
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
        if (!this._isActive(o)) {
            this._active.delete(o.order_id);
        }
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
// The fees charged on an instrument that carries none (a legacy config); the V13 cost filter's run params read them
SimBroker.DEFAULT_FEES = Object.freeze({makerFee: DEFAULT_MAKER_FEE, takerFee: DEFAULT_TAKER_FEE});
// The grid check the broker refuses prices with; the run's refusal counts use the same one (issue #495)
SimBroker.isOnGrid = isOnGrid;

module.exports = SimBroker;
