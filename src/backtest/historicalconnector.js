/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * HistoricalDataConnector: looks like the exchange to TradingLogic, but is fed from stored 1-minute
 * history. See docs/backtest.md.
 *
 * - Market data comes from the bar store (src/backtest/barstore.js) through the lookahead-safe
 *   aggregator (src/backtest/aggregator.js). Higher bars use the venue's bucket offsets.
 * - Every data load goes through the holdout guard (src/backtest/holdout.js).
 * - Orders, positions and the account are delegated to the simulated broker (src/backtest/simbroker.js).
 * - The connector owns the simulated clock. The engine is constructed with `connector.clock`.
 *
 * The run loop that moves time lives in src/backtest/runner.js. It calls `processBar`,
 * `deliverOrderUpdates`, `closeBar` and `fireClosedBars` in that order for every 1-minute bar.
 *
 * Deterministic: no wall-clock reads and no randomness.
 */

const iDataConnector = require('../interfaces/iDataConnector');
const SimBroker = require('./simbroker');
const {Aggregator, MONTH_MINUTES} = require('./aggregator');
const {loadBars} = require('./barstore');
const holdout = require('./holdout');
const {validateSpec} = require('./instruments');
const {sessionBucket} = require('./cmesessions');

const MINUTE_MS = 60000;

/**
 * Venue settings the replay must match. `barOffsetsMinutes` shifts the bucket start of a timeframe
 * (minutes) so a higher bar covers the same span as the venue's own candle. Deribit's daily candle
 * opens at 08:00 UTC (docs/backtest-data.md, "Live boundary check"), so 1440 has an offset of 480.
 * Deribit has no weekly or monthly candle (issue #155), so those are built from whole Deribit days: a week opens on
 * Monday at 08:00 UTC (ISO 8601 weeks start on Monday; the epoch was a Thursday, so the offset is 4 days and 8 hours,
 * 6240 minutes), and a calendar month (`1M`, key 43200) opens on the 1st at 08:00 UTC (480 minutes after midnight).
 */
const VENUES = Object.freeze({
    deribit: Object.freeze({
        name: 'deribit',
        barOffsetsMinutes: Object.freeze({1440: 480, 10080: 6240, 43200: 480}),
        instruments: Object.freeze([
            Object.freeze({name: 'BTC-PERPETUAL', tickSize: 0.5, contractSize: 10, leverage: 50}),
        ]),
    }),
    // CME Globex (issue #458, docs/futures-run.md): the daily bar is one trade date's session, 17:00 CT to 16:00 CT
    // (`bucketFns`), and the intraday bars are UTC buckets, whose edges are CT hour edges. It lists no instrument: a
    // futures run gives the continuous series' own spec.
    cme: Object.freeze({
        name: 'cme',
        barOffsetsMinutes: Object.freeze({}),
        bucketFns: Object.freeze({1440: sessionBucket}),
        instruments: Object.freeze([]),
    }),
});

/**
 * A full instrument spec given in place of the venue list (V01c): validated, named like the replayed instrument,
 * and inverse, because `_unrealized` and the account total use the inverse formula.
 */
function checkedSpec(spec, instrument, marksLinear = false) {
    const out = validateSpec(spec, 'HistoricalDataConnector instrumentSpec');
    if (out.name !== instrument) {
        throw new Error(`HistoricalDataConnector: instrumentSpec is for ${out.name}, the run replays ${instrument}`);
    }
    if (!out.inverse && !marksLinear) {
        throw new Error(`HistoricalDataConnector: ${out.name} is a linear contract; the connector marks inverse ` +
            'contracts only');
    }
    return out;
}

/** The data does not reach back far enough for what the engine asked for. */
class WarmupError extends Error {
    constructor(message) {
        super(message);
        this.name = 'WarmupError';
    }
}

/**
 * Minutes in an engine timeframe value: a number of minutes (15, 60) or a string such as '15', '1H', '1D', '1W' or
 * '1M'. '1M' gives 43200, the aggregator's key for a calendar month (`isCalendarMonth`), whose length varies. Only one
 * week or one month: '2W' and '3M' are refused.
 * @param {number|string} timeframe
 * @returns {number}
 */
function timeframeMinutes(timeframe) {
    const text = String(timeframe).trim().toUpperCase();
    const m = /^(\d+)([HDWM]?)$/.exec(text);
    if (!m || Number(m[1]) <= 0 || ((m[2] === 'W' || m[2] === 'M') && m[1] !== '1')) {
        throw new RangeError(`Unsupported timeframe ${timeframe}: use minutes, a number followed by H or D, 1W or 1M`);
    }
    const n = Number(m[1]);
    return {'': n, H: n * 60, D: n * 1440, W: 10080, M: MONTH_MINUTES}[m[2]];
}

/** True when the timeframe value is a calendar month ('1M'). */
function isCalendarMonth(timeframe) {
    return /^1M$/.test(String(timeframe).trim().toUpperCase());
}

/**
 * Load 1-minute bars through the holdout guard. The guard runs before any file is opened.
 * @param {Object} options
 * @param {string} options.manifestPath
 * @param {number} options.from  inclusive, epoch ms
 * @param {number} options.to    exclusive, epoch ms
 * @param {{purpose?: string, approvalId?: string, now?: *}} [options.holdout]  default purpose 'research'
 * @param {string} [options.evalDir]  holdout config folder (tests only)
 */
function loadHistory({manifestPath, from, to, holdout: guard = {}, evalDir}) {
    const purpose = guard.purpose || 'research';
    holdout.assertRangeAllowed(
        {from, to, purpose, approvalId: guard.approvalId},
        {evalDir, now: guard.now}
    );
    return loadBars({manifestPath, from, to});
}

/**
 * True for a CME futures store whose range lies inside the futures holdout read that is open now (issue #441). The
 * check is futuresrun.js's (`options.coveredByFuturesRead`, which asks futuresguard.js for the open grant); a BTC run
 * passes none, so this module does not load the futures guard.
 */
function futuresHoldoutStore(range, options) {
    return options.venue === VENUES.cme && typeof options.coveredByFuturesRead === 'function' &&
        options.coveredByFuturesRead(range) === true;
}

class HistoricalDataConnector extends iDataConnector {

    /**
     * @param {Object} options
     * @param {string} options.instrument     The one instrument replayed and traded
     * @param {Array<number|string>} options.timeframes  Engine timeframe values (for example ['1D', 60, 15])
     * @param {number} options.replayFrom     Epoch ms of the first replayed 1-minute bar. Bars before it are
     *        warm-up: they build the higher bars the engine loads in init(), and are never replayed.
     * @param {Object} [options.venue]        Venue settings (default VENUES.deribit)
     * @param {Object} [options.store]        Columns as returned by loadBars. Guarded as a research read.
     * @param {{manifestPath: string, from: number, to: number}} [options.data]  Load from disk instead
     * @param {Object} [options.holdout]      Passed to the guard with options.data (purpose, approvalId, now)
     * @param {string} [options.evalDir]      Holdout config folder (tests only)
     * @param {Object} [options.instrumentSpec]  Full instrument spec (instruments.js) for an instrument the venue
     *        does not list, such as ETH-PERPETUAL from its fetched instrument.json. Inverse contracts only: the
     *        connector marks the open position with the inverse formula
     * @param {Object} [options.broker]       SimBroker options (fill rules, fees, funding, depositBTC)
     * @param {boolean} [options.trace]       Record every bar and price the engine is given, in `trace`
     */
    constructor(options = {}) {
        super();
        const venue = options.venue || VENUES.deribit;
        // A subclass that marks a linear position itself (the CME futures connector, futuresrun.js) says so with a
        // `marksLinear` getter; this class marks inverse contracts only
        const instrumentCfg = options.instrumentSpec ? checkedSpec(options.instrumentSpec, options.instrument,
            this.marksLinear === true) :
            (venue.instruments || []).find(i => i.name === options.instrument);
        if (!instrumentCfg) {
            throw new Error(`HistoricalDataConnector: instrument ${options.instrument} is not listed for ` +
                `venue ${venue.name}`);
        }
        if (!Array.isArray(options.timeframes) || options.timeframes.length === 0) {
            throw new Error('HistoricalDataConnector: timeframes must be a non-empty array');
        }
        if (!Number.isFinite(options.replayFrom) || options.replayFrom % MINUTE_MS !== 0) {
            throw new Error('HistoricalDataConnector: replayFrom must be epoch ms on a whole minute');
        }
        this.venue = venue;
        this.instrument = options.instrument;
        this.replayFrom = options.replayFrom;

        // Engine timeframe value -> minutes
        this._tfMinutes = new Map();
        for (const tf of options.timeframes) {
            this._tfMinutes.set(tf, timeframeMinutes(tf));
        }
        const minutes = [...new Set(this._tfMinutes.values())];
        const calendarMonth = options.timeframes.some(isCalendarMonth);
        if (calendarMonth && options.timeframes.some(tf => !isCalendarMonth(tf) && this._tfMinutes.get(tf) ===
            MONTH_MINUTES)) {
            throw new Error(`HistoricalDataConnector: 1M and a ${MONTH_MINUTES}-minute timeframe cannot be replayed ` +
                'together (one is a calendar month, the other 30 days)');
        }
        const offsets = {};
        for (const m of minutes) {
            const offset = venue.barOffsetsMinutes && venue.barOffsetsMinutes[m];
            if (offset !== undefined) {
                offsets[m] = offset;
            }
        }
        const bucketFns = {};
        for (const m of minutes) {
            if (venue.bucketFns && venue.bucketFns[m]) bucketFns[m] = venue.bucketFns[m];
        }
        this._aggregator = new Aggregator({timeframes: minutes, offsets: offsets, calendarMonth: calendarMonth,
            bucketFns: bucketFns});

        let store;
        if (options.data) {
            store = loadHistory({
                manifestPath: options.data.manifestPath, from: options.data.from, to: options.data.to,
                holdout: options.holdout, evalDir: options.evalDir,
            });
        } else if (options.store) {
            store = options.store;
            if (options.holdout && options.holdout.purpose && options.holdout.purpose !== 'research') {
                throw new Error('HistoricalDataConnector: a go/no-go read must load through options.data');
            }
            const range = store.length > 0 ? {from: store.time[0], to: store.time[store.length - 1] + MINUTE_MS} : null;
            // A CME futures store loaded inside the futures holdout read was checked by the futures guard when it was
            // loaded (issue #441, futuresrun.js passes the check); the BTC holdout guard covers every other store
            if (range !== null && !futuresHoldoutStore(range, options)) {
                holdout.assertRangeAllowed(Object.assign({purpose: 'research'}, range), {evalDir: options.evalDir});
            }
        } else {
            throw new Error('HistoricalDataConnector: pass options.store or options.data');
        }
        this.store = store;
        this.dataStart = store.length > 0 ? store.time[0] : Infinity;

        this.broker = new SimBroker(Object.assign({}, options.broker || {}, {instruments: [instrumentCfg]}));

        this._now = this.replayFrom;
        this._price = 0;
        this.clock = Object.freeze({now: () => this._now});
        this._barCallbacks = new Map();   // minutes -> [{timeframe, callback}]
        this.requests = [];               // every order call the engine made, with the simulated time
        this.rejections = [];             // every placeOrder the simulated broker refused (issue #299)
        this.trace = options.trace ? [] : null;
        this.fatalError = null;           // first lookahead or warm-up error; the runner stops on it
        this._closePending = false;       // a market close was sent and has not reached a bar yet

        // Warm-up: build the higher bars from every stored bar before replayFrom. The engine reads them in init().
        let i = 0;
        for (; i < store.length && store.time[i] < this.replayFrom; i++) {
            this._push(i);
            this._price = store.close[i];
        }
        this._replayIndex = i;
        this._aggregator.advance(this.replayFrom);
    }

    // ---------------------------------------------------------------- replay driver (called by the runner)

    /** Index of the first replayed bar in the store. */
    get replayStartIndex() {
        return this._replayIndex;
    }

    /** 1-minute bar i of the store, as a plain object. */
    barAt(i) {
        const s = this.store;
        return {time: s.time[i], open: s.open[i], high: s.high[i], low: s.low[i], close: s.close[i],
            volume: s.volume[i]};
    }

    /**
     * Move the clock to `time` when the data has a gap before the next bar, and return the higher bars that
     * closed during the gap. The price stays at the last close.
     */
    skipTo(time) {
        if (time <= this._now) {
            return [];
        }
        this._now = time;
        return this._aggregator.advance(time);
    }

    /** Step (a): the broker fills orders that were resting before this bar. */
    processBar(bar) {
        // The close sent before this bar fills (or is cancelled) at its open, so a new close may be sent again
        this._closePending = false;
        return this.broker.process(bar, this.instrument);
    }

    /** Step (b): deliver queued order updates (fills included) to the engine. */
    deliverOrderUpdates() {
        return this.broker.flushUpdates();
    }

    /** Step (c): the price becomes the bar's close and the clock moves to the bar's end. Returns closed bars. */
    closeBar(bar) {
        const closed = this._aggregator.push(bar);
        this._now = bar.time + MINUTE_MS;
        this._price = bar.close;
        if (this.trace) {
            this.trace.push({type: 'price', now: this._now, price: this._price});
        }
        return closed;
    }

    /**
     * Step (d): fire the bar callbacks for the closed bars, highest timeframe first, awaiting each one.
     * @param {Array<{tf: number, bar: Object}>} closed  as returned by closeBar or skipTo
     */
    async fireClosedBars(closed) {
        const ordered = closed.slice().sort((a, b) => b.tf - a.tf);
        for (const {tf, bar} of ordered) {
            if (this._aggregator.closeTime(tf, bar.time) > this._now) {
                throw new Error(`HistoricalDataConnector: bar ${bar.time} (${tf}m) is not closed at ${this._now}`);
            }
            for (const {timeframe, callback} of this._barCallbacks.get(tf) || []) {
                const update = {tick: bar.time, open: bar.open, high: bar.high, low: bar.low, close: bar.close,
                    volume: bar.volume};
                if (this.trace) {
                    this.trace.push({type: 'bar', now: this._now, timeframe: timeframe, source: 'subscribeBars',
                        bar: {time: bar.time, open: bar.open, high: bar.high, low: bar.low, close: bar.close}});
                }
                await callback(update);
            }
        }
    }

    _push(i) {
        return this._aggregator.push(this.barAt(i));
    }

    _record(method, args) {
        this.requests.push({time: this._now, method: method, args: args});
    }

    _fail(error) {
        if (!this.fatalError) {
            this.fatalError = error;
        }
        throw error;
    }

    _checkInstrument(instrument) {
        if (instrument !== this.instrument) {
            throw new Error(`HistoricalDataConnector: instrument ${instrument} is not replayed ` +
                `(only ${this.instrument})`);
        }
    }

    // ---------------------------------------------------------------- interface: session and market data

    async init() {
    }

    isLoggedIn() {
        return true;
    }

    getInstruments() {
        return new Map([[this.instrument, {volume: 0, open_interest: 0}]]);
    }

    getOrderTypes() {
        return this.broker.getOrderTypes();
    }

    async setupPositionSubscriptions(instrument) {
        this._checkInstrument(instrument);
        await this.broker.setupPositionSubscriptions(instrument);
    }

    async subscribeOrderUpdates(instrument, onCallback) {
        this._checkInstrument(instrument);
        await this.broker.subscribeOrderUpdates(instrument, onCallback);
    }

    /** A bad subscription is kept in `fatalError`: the engine catches and only logs this rejection. */
    async subscribeBars(instrument, timeframe, onCallback) {
        try {
            this._checkInstrument(instrument);
            if (!this._tfMinutes.has(timeframe)) {
                throw new Error(`HistoricalDataConnector: timeframe ${timeframe} is not configured`);
            }
        } catch (error) {
            return this._fail(error);
        }
        const minutes = this._tfMinutes.get(timeframe);
        if (!this._barCallbacks.has(minutes)) {
            this._barCallbacks.set(minutes, []);
        }
        this._barCallbacks.get(minutes).push({timeframe: timeframe, callback: onCallback});
    }

    /**
     * Closed bars of `resolution` with `start <= time <= stop`, oldest first. Only bars closed at the simulated
     * time are returned. A `stop` after the simulated time throws the aggregator's LookaheadError, and a `start`
     * before the first stored bar throws WarmupError. Both are kept in `fatalError` too, so the runner stops even
     * when the caller catches them.
     */
    async getBars(instrument, start, stop, resolution) {
        try {
            this._checkInstrument(instrument);
            if (!this._tfMinutes.has(resolution)) {
                throw new Error(`HistoricalDataConnector: timeframe ${resolution} is not configured`);
            }
            if (start < this.dataStart) {
                throw new WarmupError(`Warm-up data too short for timeframe ${resolution}: the engine asked for ` +
                    `bars from ${new Date(start).toISOString()}, the data starts at ` +
                    `${Number.isFinite(this.dataStart) ? new Date(this.dataStart).toISOString() : 'nowhere'}`);
            }
        } catch (error) {
            return this._fail(error);
        }
        const now = this._now;
        // `stop` is inclusive. stop + 1 is past `now` only when stop >= now; a bar starting at `now` cannot be
        // closed, so to = stop keeps the read inside `now` then. A stop after `now` goes through and throws.
        const to = stop < now ? stop + 1 : stop;
        let bars;
        try {
            bars = this._aggregator.getBars(this._tfMinutes.get(resolution), start, to, now);
        } catch (error) {
            return this._fail(error);
        }
        const out = bars.map(b => ({time: b.time, open: b.open, high: b.high, low: b.low, close: b.close,
            volume: b.volume}));
        if (this.trace) {
            for (const b of out) {
                this.trace.push({type: 'bar', now: now, timeframe: resolution, bar: b, source: 'getBars'});
            }
        }
        return out;
    }

    /** Close of the last completed 1-minute bar; 0 before any bar. */
    getCurrentPriceStored(instrument) {
        return instrument === this.instrument ? this._price : 0;
    }

    // ---------------------------------------------------------------- interface: account and orders

    /** Equity plus unrealised P&L at the connector's price (never a later close), in BTC. */
    getAccountTotalBTC() {
        return this.broker.getEquityBTC() + this._unrealized();
    }

    /**
     * Account total of the replayed instrument's settlement currency, with its unrealised P&L. The one instrument
     * is the only thing that settles, so any other currency is an error from the broker.
     */
    getAccountTotal(currency) {
        return this.broker.getEquity(currency) + this._unrealized();
    }

    /** The instrument facts the engine sizes from (optional connector method). */
    getInstrumentSpec(instrument) {
        return this.broker.getInstrumentSpec(instrument);
    }

    getPosition() {
        const p = this.broker.getPosition();
        return Object.assign({}, p, {floating_profit_loss: this._unrealized()});
    }

    _unrealized() {
        const p = this.broker.getPositionFor(this.instrument);
        if (p.size === 0 || !this._price) {
            return 0;
        }
        return p.size * (1 / p.average_price - 1 / this._price);
    }

    async getOpenOrders(instrument) {
        return this.broker.getOpenOrders(instrument);
    }

    async placeOrder(instrument, orderType, orderSizeUSD, price, label = "tradingapp", reduceOnly = false) {
        this._record('placeOrder', [instrument, orderType, orderSizeUSD, price, label, reduceOnly]);
        try {
            return await this.broker.placeOrder(instrument, orderType, orderSizeUSD, price, label, reduceOnly);
        } catch (error) {
            // One record per refused request, beside requests (which stay as they were): the request's label and
            // simulated time are the key. The error still reaches the engine.
            const parts = String(label).split('|');
            parts.pop();
            this.rejections.push({time: this._now, uid: parts.join('|'), label: label, order_type: orderType,
                reason: error && error.message ? error.message : String(error)});
            throw error;
        }
    }

    async cancelByLabel(label) {
        this._record('cancelByLabel', [label]);
        return this.broker.cancelByLabel(label);
    }

    async editStopOrder(orderId, orderSizeUSD, stopPrice) {
        this._record('editStopOrder', [orderId, orderSizeUSD, stopPrice]);
        return this.broker.editStopOrder(orderId, orderSizeUSD, stopPrice);
    }

    /**
     * Close the position at market. Live, the close fills within milliseconds. In the replay it fills at the next
     * bar's open, so until then the engine still reads the position as open and may ask again on every order
     * update. A second close before the next bar is accepted without a new order: live it would find the
     * position already closed. Without this, each close's own update triggers another close within one bar.
     */
    async closeOpenPosition(instrument) {
        this._checkInstrument(instrument);
        const repeat = this._closePending;
        this._record('closeOpenPosition', repeat ? [instrument, 'already pending'] : [instrument]);
        if (repeat) {
            return true;
        }
        const result = await this.broker.closeOpenPosition(instrument);
        this._closePending = this.broker.getPositionFor(instrument).size !== 0;
        return result;
    }
}

HistoricalDataConnector.VENUES = VENUES;
HistoricalDataConnector.WarmupError = WarmupError;
HistoricalDataConnector.timeframeMinutes = timeframeMinutes;
HistoricalDataConnector.isCalendarMonth = isCalendarMonth;
HistoricalDataConnector.loadHistory = loadHistory;

module.exports = HistoricalDataConnector;
