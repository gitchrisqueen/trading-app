/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Replay of Deribit dated BTC futures through the ordinary backtest loop (issue #410). See docs/dated-futures.md
 * ("Running it").
 *
 * The engine sees one continuous instrument, `BTC-DATED`, whose bars are the back-adjusted series of
 * src/backtest/backadjust.js: zones, signals and every decision come from it. The simulated broker sees the held
 * contract's own bars (`raw*`): every order is placed, filled, sized and costed on raw prices. The connector in
 * this file is the one place that translates between the two.
 *
 * Why the offset is cut to the tick grid. The adjusted series is raw + offset, and the offset is a sum of gaps that
 * are not multiples of the 2.5 USD tick. The engine rounds stop buffers and targets to the tick grid, and the broker
 * refuses an order that is off it. Rounding an adjusted price would move a level by up to a tick and change the
 * raw price it maps to; comparing one to the grid is meaningless. So the offset itself is rounded to a whole tick,
 * once per bar and only from the rolls at or before it (no look-ahead): `adjusted = raw + tickOffset`. Every
 * adjusted price is then on the grid when its raw price is, an engine rounding is exact in both spaces, and the
 * raw price of an order is `adjusted - tickOffset`, exact, never rounded. The series differs from backadjust's
 * by at most half a tick (1.25 USD) at any bar.
 *
 * At a roll (the first bar of the new contract) the open position is closed on the old contract and opened on the
 * new one in the same minute, at the roll's reference prices (the closes of the last minute both contracts traded
 * before the roll), as two taker fills that cost what `rollCost` says. Resting orders stay where they are in the
 * engine's space and move to the new contract's raw prices. Funding is never applied: dated futures have none.
 */
'use strict';

const fs = require('fs');
const crypto = require('crypto');
const HistoricalDataConnector = require('./historicalconnector');
const SimBroker = require('./simbroker');
const dateddata = require('./dateddata');
const holdout = require('./holdout');
const {validateSpec} = require('./instruments');
const {BTC_DATED, rollCost} = require('./datedfutures');
const {parseUid, splitLabel} = require('./tradelog');

/** The logical instrument the engine trades: the continuous series of the held dated contracts. */
const INSTRUMENT = 'BTC-DATED';
/** Where the fetcher writes the contracts (`npm run fetch:deribit -- --dated`). */
const DEFAULT_ROOT = 'data/deribit';
const ROLL_CLOSE = 'rollclose';
const ROLL_OPEN = 'rollopen';

class DatedRunError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'DatedRunError';
        this.code = code;
    }
}

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

/** The spec of the continuous instrument: a dated BTC contract's own (tick, size, fees), under the series name. */
function datedRunSpec() {
    return validateSpec({
        name: INSTRUMENT, kind: 'future', inverse: true, tickSize: BTC_DATED.tickSize,
        contractSize: BTC_DATED.contractSize, baseCurrency: 'BTC', quoteCurrency: 'USD', settlementCurrency: 'BTC',
        makerFee: BTC_DATED.makerFee, takerFee: BTC_DATED.takerFee,
    }, 'dated futures run');
}

/**
 * Load the research range and cut the offset to whole ticks (see the header). The only call to `loadDatedSeries`:
 * with `root`, `from` and `to` and nothing else. Its other options (`evalDir`, `loadBarsImpl`) are for tests and
 * must never reach a run: `evalDir` could point at a holdout config that has no holdout.
 */
function loadSeries({root, from, to}) {
    const series = dateddata.loadDatedSeries({root, from, to});
    return alignToTicks(series, BTC_DATED.tickSize);
}

/**
 * The series with `open`..`close` rebuilt as `raw + tickOffset`, where `tickOffset` is the offset rounded to a whole
 * tick. Adds `tickOffset` per bar and `tickGap`, `tickOffsetAfter` on each applied roll. Raw columns are untouched.
 */
function alignToTicks(series, tick) {
    const n = series.length;
    const tickOffset = new Float64Array(n);
    const cols = {open: new Float64Array(n), high: new Float64Array(n), low: new Float64Array(n),
        close: new Float64Array(n)};
    for (let i = 0; i < n; i++) {
        const off = (Math.round(series.offset[i] / tick) * tick) || 0;
        tickOffset[i] = off;
        cols.open[i] = series.rawOpen[i] + off;
        cols.high[i] = series.rawHigh[i] + off;
        cols.low[i] = series.rawLow[i] + off;
        cols.close[i] = series.rawClose[i] + off;
    }
    let before = 0;
    const rolls = series.rolls.map((r) => {
        const after = (Math.round(r.offsetAfter / tick) * tick) || 0;
        const out = Object.assign({}, r, {tickOffsetAfter: after, tickGap: after - before});
        before = after;
        return out;
    });
    return Object.assign({}, series, cols, {tickOffset, rolls, tick});
}

/** A bar store in the shape of barstore.loadBars, from the series' adjusted columns (what the engine reads). */
function adjustedStore(series) {
    return {length: series.length, time: series.time, open: series.open, high: series.high, low: series.low,
        close: series.close, volume: series.volume, meta: {files: [], manifestGaps: 0}};
}

/** The held contract's own 1-minute bars, in the shape of barstore.loadBars (for the report's marks and excursions). */
function rawStore(series) {
    return {length: series.length, time: series.time, open: series.rawOpen, high: series.rawHigh, low: series.rawLow,
        close: series.rawClose, volume: series.volume};
}

/** The held contract's bars of [from, to), as the report reads them. Never forwards the loader's test options. */
function rawBars({root, from, to}) {
    return rawStore(loadSeries({root: root, from: from, to: to}));
}

/** The research-range check of the holdout guard, with the real holdout config (no `evalDir`). */
function assertResearchRange(from, to) {
    holdout.assertRangeAllowed({from: from, to: to, purpose: 'research'});
}

/**
 * The simulated broker of a dated run: a SimBroker that books rolls and tags every ledger row with the contract
 * held when it was booked. Orders, fills and fees are the SimBroker's own.
 */
class DatedBroker extends SimBroker {
    constructor(options) {
        super(options);
        this.heldContract = null;
    }

    _record(entry, instrument, currency) {
        if (this.heldContract) {
            entry.contract = this.heldContract;
        }
        super._record(entry, instrument, currency);
    }

    _takerRate(cfg) {
        const own = this._feeOverride.taker[cfg.name];
        return own !== undefined ? own : cfg.takerFee;
    }

    /**
     * Close the open position on the old contract and open the same size on the new one: two taker fills at
     * `oldPrice` and `newPrice`, each `slippageTicks` ticks against the trader, with the fee of `rollCost`. Nothing
     * to book when flat. Rows are labelled `roll:<from>><to>|rollclose` and `|rollopen`, so the trade log can tell a
     * roll from an exit and an entry.
     * @returns {?{size: number, fee: number, slippage: number, cost: number, gap: number, fills: Array<Object>}}
     */
    bookRoll({time, instrument, oldPrice, newPrice, from, to}) {
        const cfg = this._instrument(instrument);
        const size = this._position(instrument).size;
        if (size === 0) {
            return null;
        }
        const cost = rollCost({size: size, oldPrice: oldPrice, newPrice: newPrice, slippageTicks: this.slippageTicks,
            takerFee: this._takerRate(cfg), tickSize: cfg.tickSize});
        const slip = this.slippageTicks * cfg.tickSize;
        const account = this._account(cfg.settlementCurrency);
        const fills = [];
        for (const leg of cost.legs) {
            const fillPrice = leg.side === 'buy' ? leg.price + slip : leg.price - slip;
            const label = `roll:${from}>${to}|${leg.role === 'close' ? ROLL_CLOSE : ROLL_OPEN}`;
            this.heldContract = leg.role === 'close' ? from : to;
            const realized = this._applyToPosition(instrument, leg.side, leg.amount, fillPrice);
            account.realized += realized;
            this._record({type: 'fill', time: time, label: label, order_id: null, direction: leg.side,
                price: fillPrice, amount: leg.amount, liquidity: 'taker', fee: leg.fee, realized_pnl: realized,
                roll: true}, instrument, cfg.settlementCurrency);
            account.fees += leg.fee;
            this._record({type: 'fee', time: time, label: label, order_id: null, price: fillPrice,
                amount: leg.amount, liquidity: 'taker', fee: leg.fee}, instrument, cfg.settlementCurrency);
            fills.push({label: label, price: fillPrice, amount: leg.amount, fee: leg.fee, realized_pnl: realized});
        }
        this._marks.set(instrument, newPrice);
        return {size: size, fee: cost.fee, slippage: cost.slippage, cost: cost.cost, gap: cost.gap, fills: fills};
    }

    /**
     * Set a new amount on each resting entry order of the instrument that has not filled at all (issue #469): an
     * order whose label ends in `entry`, not reduce-only. `sizeFor(order)` gives the new amount, or null to leave it.
     * @returns {Array<{label: string, from: number, to: number}>} the orders changed
     */
    resizeRestingEntries(instrument, sizeFor) {
        const changed = [];
        for (const o of this._orders.values()) {
            if (o.instrument_name !== instrument || !this._isActive(o) || o.reduce_only || o.filled_amount > 0 ||
                splitLabel(o.label).role !== 'entry') {
                continue;
            }
            const amount = sizeFor(o);
            if (amount !== null && amount !== o.amount) {
                changed.push({label: o.label, from: o.amount, to: amount});
                o.amount = amount;
            }
        }
        return changed;
    }

    /** Move the price of every resting order of the instrument by `delta` (a whole number of ticks). */
    shiftResting(instrument, delta) {
        if (delta === 0) {
            return 0;
        }
        let moved = 0;
        for (const o of this._orders.values()) {
            if (o.instrument_name !== instrument || !this._isActive(o)) {
                continue;
            }
            if (o.price !== undefined) {
                o.price += delta;
                moved++;
            }
            if (o.stop_price !== undefined) {
                o.stop_price += delta;
                moved++;
            }
        }
        return moved;
    }
}

/** First index in the sorted `times` with a value >= t. */
function lowerBound(times, length, t) {
    let lo = 0;
    let hi = length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (times[mid] < t) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

/**
 * A HistoricalDataConnector that shows the engine the adjusted series and the broker the held contract's raw bars.
 *
 * Engine to broker: an order price is `price - tickOffset` (exact on the tick grid); the connector never rounds.
 * Broker to engine: an order's `price`, `stop_price` and `average_price` and the position's `average_price` are
 * `raw + tickOffset`. The request record (`requests`) holds the raw prices the broker got, so it matches the ledger.
 * `toFillPrice` gives the engine the raw price for sizing and for the USD value of the account.
 */
class DatedConnector extends HistoricalDataConnector {
    /**
     * @param {Object} options  as HistoricalDataConnector, without `store` and `data`, plus:
     * @param {Object} options.series  `loadSeries`' result (adjusted, raw and offset columns, contracts, rolls)
     */
    constructor(options = {}) {
        const {series, ...rest} = options;
        if (!series || !series.tickOffset) {
            throw new DatedRunError('DatedConnector needs the series of loadSeries (offsets cut to ticks)',
                'NO_SERIES');
        }
        super({...rest, store: adjustedStore(series)});
        this.series = series;
        const spec = validateSpec(options.instrumentSpec, 'DatedConnector instrumentSpec');
        this.broker = this._createBroker(Object.assign({}, options.broker || {}, {instruments: [spec]}));
        const first = this.replayStartIndex;
        const last = Math.max(first - 1, 0);
        this._cursor = last;
        this._prevContract = series.contract[last];
        this._offset = series.tickOffset[last];
        this._rawPrice = first > 0 ? series.rawClose[first - 1] : 0;
        this._rawBar = null;
        this.offsetAtStart = this._offset;
        this.rollLog = [];
        if (this.series.length > 0) {
            this.broker.heldContract = series.contracts[series.contract[last]];
        }
    }

    /** The simulated broker of the run. The CME futures connector (futuresrun.js) gives its own. */
    _createBroker(options) {
        return new DatedBroker(options);
    }

    /**
     * The time and the two prices of the roll at bar `i`: the reference closes of the last minute both contracts
     * traded before it. The CME futures connector (futuresrun.js) books its rolls at the next open instead.
     */
    _rollPrices(roll) {
        return {time: roll.atMs, oldPrice: roll.fromPrice, newPrice: roll.toPrice};
    }

    barAt(i) {
        this._cursor = i;
        return super.barAt(i);
    }

    /** The series index of the bar the runner hands over (it called `barAt` just before). */
    _indexOf(bar) {
        const s = this.series;
        if (s.time[this._cursor] === bar.time) {
            return this._cursor;
        }
        const i = lowerBound(s.time, s.length, bar.time);
        if (i >= s.length || s.time[i] !== bar.time) {
            throw new DatedRunError(`no bar of the series at ${new Date(bar.time).toISOString()}`, 'BAD_BAR');
        }
        return i;
    }

    processBar(bar) {
        const s = this.series;
        const i = this._indexOf(bar);
        if (s.contract[i] !== this._prevContract) {
            this._roll(i);
        }
        this._prevContract = s.contract[i];
        this._offset = s.tickOffset[i];
        this.broker.heldContract = s.contracts[s.contract[i]];
        this._rawBar = {time: s.time[i], open: s.rawOpen[i], high: s.rawHigh[i], low: s.rawLow[i],
            close: s.rawClose[i], volume: s.volume[i]};
        return super.processBar(this._rawBar);
    }

    closeBar(bar) {
        this._rawPrice = this._rawBar.close;
        return super.closeBar(bar);
    }

    /** The roll at the first bar `i` of a new contract: book it, then move the resting orders to the new prices. */
    _roll(i) {
        const s = this.series;
        const from = s.contracts[this._prevContract];
        const to = s.contracts[s.contract[i]];
        const roll = s.rolls.find((r) => r.from === from && r.to === to);
        if (!roll) {
            throw new DatedRunError(`the series changes from ${from} to ${to} at ` +
                `${new Date(s.time[i]).toISOString()}, which is no roll of its list`, 'NO_ROLL');
        }
        const at = this._rollPrices(roll, i);
        const booked = this.broker.bookRoll({time: at.time, instrument: this.instrument, oldPrice: at.oldPrice,
            newPrice: at.newPrice, from: from, to: to});
        const newOffset = s.tickOffset[i];
        this.broker.shiftResting(this.instrument, this._offset - newOffset);
        const resized = this._resizeEntries(this._offset, newOffset);
        this.rollLog.push({effective_ms: s.time[i], at_ms: roll.atMs, from: from, to: to,
            ref_time_ms: roll.refTimeMs, from_price: at.oldPrice, to_price: at.newPrice, gap: roll.gap,
            tick_gap: roll.tickGap, offset_after: newOffset, booked: booked, entries_resized: resized});
    }

    /**
     * Keep the planned risk of each resting entry at a roll (issue #469). The engine sized the entry from its planned
     * entry and stop (the bracket uid's prices, in its own space) at the old contract's raw prices; on the new
     * contract both raw prices move by the offset change. On an inverse contract the risk in the settlement currency
     * is `amount x |1/entry - 1/stop|`, so it changes with the level: the amount is scaled back to the planned risk,
     * rounded down to the contract size (one contract at least, which can be above the planned risk). It is always
     * scaled from the amount the engine sized, so the rounding never compounds over several rolls. A plan whose risk
     * is not a positive finite number leaves the order alone. On a linear contract the risk is
     * `amount x |entry - stop|`, which a shift does not change: nothing is resized.
     * @returns {Array<{label: string, from: number, to: number}>}
     */
    _resizeEntries(oldOffset, newOffset) {
        const cfg = this.broker.getInstrumentSpec(this.instrument);
        if (!cfg.inverse || oldOffset === newOffset) {
            return [];
        }
        return this.broker.resizeRestingEntries(this.instrument, (o) => {
            const plan = parseUid(splitLabel(o.label).uid);
            if (plan.entry === null || plan.stop === null || plan.entry === plan.stop) {
                return null;
            }
            // Scaled from the amount the engine sized and the offset it sized at, so floors never compound over rolls
            if (o._sizedAmount === undefined) {
                o._sizedAmount = o.amount;
                o._sizedOffset = oldOffset;
            }
            const risk = (offset) => Math.abs(1 / (plan.entry - offset) - 1 / (plan.stop - offset));
            const exact = o._sizedAmount * risk(o._sizedOffset) / risk(newOffset);
            if (!Number.isFinite(exact) || !(exact > 0)) {
                return null;
            }
            return Math.max(cfg.contractSize, Math.floor(exact / cfg.contractSize + 1e-9) * cfg.contractSize);
        });
    }

    /** Each request record also holds the offset the connector converted its prices with (issue #469). */
    _record(method, args) {
        super._record(method, args);
        this.requests[this.requests.length - 1].offset = this._offset;
    }

    // ---------------------------------------------------------------- prices between the two spaces

    /** The raw price of a price in the engine's space (exact: the offset is a whole number of ticks). */
    toFillPrice(price) {
        return price - this._offset;
    }

    _toEngine(rawPrice) {
        return rawPrice + this._offset;
    }

    _orderToEngine(order) {
        const out = Object.assign({}, order);
        for (const key of ['price', 'stop_price', 'average_price']) {
            if (typeof out[key] === 'number' && out[key] > 0) {
                out[key] = this._toEngine(out[key]);
            }
        }
        return out;
    }

    _rawArg(price) {
        const n = Number(price);
        return Number.isFinite(n) && n > 0 ? this.toFillPrice(n) : price;
    }

    // ---------------------------------------------------------------- interface

    async subscribeOrderUpdates(instrument, onCallback) {
        return super.subscribeOrderUpdates(instrument, (orders) => onCallback(
            Array.isArray(orders) ? orders.map((o) => this._orderToEngine(o)) : orders));
    }

    async getOpenOrders(instrument) {
        const open = await super.getOpenOrders(instrument);
        return Object.assign({}, open, {result: open.result.map((o) => this._orderToEngine(o))});
    }

    async placeOrder(instrument, orderType, orderSizeUSD, price, label = 'tradingapp', reduceOnly = false) {
        return super.placeOrder(instrument, orderType, orderSizeUSD, this._rawArg(price), label, reduceOnly);
    }

    async editStopOrder(orderId, orderSizeUSD, stopPrice) {
        return super.editStopOrder(orderId, orderSizeUSD, this._rawArg(stopPrice));
    }

    getPosition() {
        const p = super.getPosition();
        return p.average_price > 0 ? Object.assign({}, p, {average_price: this._toEngine(p.average_price)}) : p;
    }

    /** Unrealised P&L at the held contract's own price: the position's average is a raw price too. */
    _unrealized() {
        const p = this.broker.getPositionFor(this.instrument);
        if (p.size === 0 || !this._rawPrice) {
            return 0;
        }
        return p.size * (1 / p.average_price - 1 / this._rawPrice);
    }
}

/**
 * The contracts a research range reads, the sha256 of each one's manifest and of every file it lists, and one hash
 * over the contract list. The trial ledger keys a repeat on it (`manifest_sha256`) and records the files.
 * @returns {{manifest_sha256: string, files: Object<string, string>, contracts: Object<string, string>}}
 */
function provenance({root, from, to}) {
    const plan = dateddata.datedPlan(from, to);
    const contracts = {};
    const files = {};
    let gaps = 0;
    for (const c of plan.contracts) {
        const file = dateddata.contractManifestPath(root, c.name);
        let text;
        try {
            text = fs.readFileSync(file);
        } catch (error) {
            throw new DatedRunError(`Cannot read the manifest of ${c.name} (${error.code || error.message}): fetch ` +
                `the range first, npm run fetch:deribit -- --dated --from ${new Date(from).toISOString()} --to ` +
                `${new Date(to).toISOString()}`, 'NO_DATA');
        }
        let manifest;
        try {
            manifest = JSON.parse(text.toString('utf8'));
        } catch (error) {
            throw new DatedRunError(`The manifest of ${c.name} is not valid JSON (${error.message}): fetch it again`,
                'BAD_MANIFEST');
        }
        contracts[c.name] = sha256(text);
        for (const name of Object.keys(manifest.files || {})) {
            files[`${c.name}/${name}`] = manifest.files[name].sha256;
        }
        gaps += manifest.summary && Number.isFinite(manifest.summary.gaps) ? manifest.summary.gaps : 0;
    }
    return {manifest_sha256: sha256(JSON.stringify(contracts)), files: files, contracts: contracts,
        manifest_gaps: gaps};
}

/**
 * Build the replay: load the series (through the holdout guard) and the connector over it.
 * @returns {{connector: DatedConnector, series: Object}}
 */
function prepare({root, loadFrom, replayFrom, replayTo, timeframes, broker}) {
    const series = loadSeries({root: root, from: loadFrom, to: replayTo});
    const connector = new DatedConnector({
        instrument: INSTRUMENT, instrumentSpec: datedRunSpec(), venue: HistoricalDataConnector.VENUES.deribit,
        timeframes: timeframes, replayFrom: replayFrom, series: series, broker: broker,
    });
    return {connector, series};
}

/** The manifest's `dated` section: what the roll did and what the engine's space was, for the report. */
function summarise(connector) {
    const rolls = connector.rollLog.map((r) => ({
        effective: new Date(r.effective_ms).toISOString(), effective_ms: r.effective_ms, from: r.from, to: r.to,
        reference_time: new Date(r.ref_time_ms).toISOString(), from_price: r.from_price, to_price: r.to_price,
        gap: r.gap, tick_gap: r.tick_gap, offset_after: r.offset_after, position: r.booked ? r.booked.size : 0,
        fee_btc: r.booked ? r.booked.fee : 0, slippage_btc: r.booked ? r.booked.slippage : 0,
        cost_btc: r.booked ? r.booked.cost : 0, entries_resized: r.entries_resized || [],
    }));
    const sum = (key) => rolls.reduce((a, r) => a + r[key], 0);
    const s = connector.series;
    return {
        instrument: INSTRUMENT, contracts: s.contracts.slice(),
        // The engine's prices are raw + a whole number of ticks (the header of src/backtest/datedrun.js)
        offset_at_replay_start: connector.offsetAtStart, rolls_before_replay: s.rolls.length - rolls.length,
        rolls: rolls, rolls_booked: rolls.filter((r) => r.position !== 0).length,
        roll_fee_btc: sum('fee_btc'), roll_slippage_btc: sum('slippage_btc'), roll_cost_btc: sum('cost_btc'),
        min_adjusted_low: s.minAdjustedLow,
    };
}

/** The offset between the engine's prices and the held contract's at a time, from a manifest's `dated` section. */
function offsetAtFrom(dated) {
    const rolls = (dated.rolls || []).slice().sort((a, b) => a.effective_ms - b.effective_ms);
    return (timeMs) => {
        let offset = dated.offset_at_replay_start;
        for (const r of rolls) {
            if (r.effective_ms < timeMs) offset = r.offset_after;
            else break;
        }
        return offset;
    };
}

module.exports = {INSTRUMENT, DEFAULT_ROOT, ROLL_CLOSE, ROLL_OPEN, DatedRunError, DatedBroker, DatedConnector,
    datedRunSpec, loadSeries, alignToTicks, adjustedStore, rawStore, rawBars, assertResearchRange, provenance,
    prepare, summarise, offsetAtFrom};
