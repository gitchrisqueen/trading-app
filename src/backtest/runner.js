/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The backtest run loop: replays stored 1-minute bars through the real TradingLogic on a
 * HistoricalDataConnector. See docs/backtest.md for the event order and the lookahead guarantees.
 *
 * Per 1-minute bar t, in this order:
 *   (a) the broker processes bar t, filling orders that were resting before t;
 *   (b) order updates (fills included) are delivered to the engine, then `await engine.drain()`;
 *   (c) the price becomes bar t's close and the clock moves to the end of bar t;
 *   (d) bar callbacks fire for every timeframe whose bar closed at t, highest timeframe first,
 *       then `await engine.drain()`;
 *   (e) updates for orders the engine placed in (d) are delivered, then `await engine.drain()`.
 * Orders placed during bar t are eligible from bar t+1 (SimBroker enforces it).
 */

const crypto = require('crypto');
const HistoricalDataConnector = require('./historicalconnector');
const SimBroker = require('./simbroker');
const {bucketBounds} = require('./aggregator');
const {hashJsonArray} = require('./jsonarray');
const market = require('../engine/market');

const MINUTE_MS = 60000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/**
 * How far back the engine's init() reads each timeframe role, in days, for a custom timeframe set: HTF 3 x 31 days,
 * ITF 31 days, LTF 3 days. A named preset has its own windows: `market.historyDaysFor` (src/engine/market.js) is the
 * one definition, which the engine's `getAPIBars` and `warmupStart` both read. The connector checks the real
 * requests (WarmupError), so a change in the engine fails loudly; this only decides how much data the runner loads
 * before the first replayed bar.
 */
const ENGINE_WARMUP_DAYS = market.HISTORY_DAYS_DEFAULT;

/** Timeframe presets: engine timeframe values per role (src/engine/market.js, the only definition). */
const PRESETS = market.TIMEFRAME_PRESETS;

/**
 * Resolve a timeframe preset name or a {HTF, ITF, LTF} object, through the engine's own rules. A set the backtest
 * cannot supply (weekly and monthly bars) is refused with the reason.
 * @param {string|Object} [timeframes]
 * @param {string} [marketSetup] 'spec' (default) or 'legacy' (Daily is then 1D / 180 / 60)
 * @returns {{HTF: (number|string), ITF: (number|string), LTF: (number|string)}}
 */
function resolveTimeframes(timeframes = 'daily', marketSetup = 'spec') {
    const tf = market.resolveTimeframes({timeframePreset: timeframes, marketSetup: marketSetup, weeklyLtfMinutes: 240});
    market.assertTimeframesSupplied(tf, true);
    return tf;
}

/**
 * The first epoch ms the data must cover so the engine's init() finds every bar it asks for: for each role,
 * the replay start minus the role's window, moved back to the start of that timeframe's bucket.
 */
function warmupStart(replayFrom, timeframes, venue = HistoricalDataConnector.VENUES.deribit) {
    let start = replayFrom;
    const days = market.historyDaysFor(timeframes);
    for (const role of ['HTF', 'ITF', 'LTF']) {
        const minutes = HistoricalDataConnector.timeframeMinutes(timeframes[role]);
        const offsetMinutes = (venue.barOffsetsMinutes && venue.barOffsetsMinutes[minutes]) || 0;
        const from = replayFrom - days[role] * DAY_MS;
        start = Math.min(start, bucketBounds(from, {minutes: minutes, offsetMinutes: offsetMinutes,
            month: HistoricalDataConnector.isCalendarMonth(timeframes[role])}).open);
    }
    return start;
}

/** The words of the simulated broker's refusals (src/backtest/simbroker.js `placeOrder`), by reason. */
const REFUSAL_REASONS = Object.freeze([
    ['off_grid', /price .* must be a positive multiple of tick/],
    ['size', /amount .* must be a positive multiple of/],
]);

/** The reason class of one refusal text: `off_grid`, `size` or `other`. */
function refusalReason(text) {
    const found = REFUSAL_REASONS.find(([, words]) => words.test(String(text)));
    return found ? found[0] : 'other';
}

/**
 * The order refusals of a run, counted by reason (issue #495, docs/backtest.md "Refused orders"):
 *   total, by_reason      every `placeOrder` the broker refused (rejections.json), as `off_grid`, `size` or `other`;
 *   entry_by_reason       the same for entry orders only (the label's last part is `entry`);
 *   off_grid_stop_edits   `editStopOrder` requests whose stop price is off the instrument's tick grid. The broker
 *                         refuses those by returning false, not by an error, so they are not in rejections.json.
 * @param {{rejections: Array<{label: string, reason: string}>, requests: Array<{method: string, args: Array}>,
 *          tickSize: number}} run  the requests hold the prices the broker got
 * @returns {{total: number, by_reason: Object<string, number>, entry_by_reason: Object<string, number>,
 *            off_grid_stop_edits: number}}
 */
function refusalCounts({rejections, requests, tickSize}) {
    const zero = () => ({off_grid: 0, size: 0, other: 0});
    const out = {total: 0, by_reason: zero(), entry_by_reason: zero(), off_grid_stop_edits: 0};
    for (const r of rejections || []) {
        const reason = refusalReason(r.reason);
        out.total++;
        out.by_reason[reason]++;
        if (String(r.label).split('|').pop() === 'entry') out.entry_by_reason[reason]++;
    }
    for (const q of requests || []) {
        const price = q.method === 'editStopOrder' ? Number(q.args[2]) : NaN;
        if (price > 0 && tickSize > 0 && !SimBroker.isOnGrid(price, tickSize)) out.off_grid_stop_edits++;
    }
    return out;
}

/** sha256 of a value's JSON text. */
function hashJson(value) {
    // An array is hashed element by element (the same bytes): a multi-year ledger is too long for one string
    if (Array.isArray(value)) {
        return hashJsonArray(value);
    }
    return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function defaultEngineFactory(connector, params, onDecision, fundingRows, metaLabelTrades, onAlert) {
    // Required here, not at the top, so a test can run the loop without loading the engine.
    const TradingLogic = require('../tradinglogic');
    // backtest: true lets the engine run the legacy rule sets (`contextRules`, `zoneDetection`) for A/B comparison
    return new TradingLogic(connector, false, Object.assign({clock: connector.clock, backtest: true, params: params,
        onDecision: onDecision, onAlert: onAlert}, fundingRows ? {fundingRows: fundingRows} : {},
    metaLabelTrades ? {metaLabelTrades: metaLabelTrades} : {}));
}

/**
 * The halt record's kind (one of trials.HALT_KINDS, docs/eval-trials.md "The halt record") for an engine limit name
 * (src/engine/risklimits.js). The clock checks are one kind; every other halt (kill switch, handler errors, a stuck
 * handler, failed closes, an unreadable state file) is `other`, and the record's `limit` keeps the engine's name.
 */
function haltKind(limit) {
    if (limit === 'drawdown' || limit === 'daily-loss') return limit;
    return limit === 'clock-skew' ? 'clock-check' : 'other';
}

const finiteOrNull = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const textOrNull = (x) => (x === null || x === undefined ? null : String(x));

/**
 * What the engine's risk limits say at the moment they halt: the alert they raise ({limit, measured, threshold,
 * reason, time}) and, read in the same call, the equity they last observed and their high-water mark, which are the
 * numbers that tripped the limit. Taken from the engine itself, not from a log.
 */
function haltSnapshot(alert, risk) {
    return {alert: alert, equity: finiteOrNull(risk.equity), highWater: finiteOrNull(risk.getState().highWater)};
}

/**
 * The halt record of a run (null when the run was not halted). `last_fill_at` is the time of the last fill at or
 * before the halt, null when nothing had filled. A fill carries the open time of its bar and the halt is stamped at
 * the close of the bar it was seen in, so a fill in the halting bar counts as before the halt. `drawdown_pct` is in
 * percent, computed from the equity and the high-water mark (not read from the alert's text).
 */
function haltRecord(snapshot, connector, ledger) {
    if (snapshot === null) return null;
    const {alert, equity, highWater} = snapshot;
    const drawdown = equity !== null && highWater !== null && highWater > 0 ? (highWater - equity) / highWater : null;
    // A loop, not Math.max(...times): a long run has far more fills than an argument list may hold
    const lastFill = ledger.reduce((last, e) => (e.type === 'fill' && e.time <= alert.time && e.time > last ?
        e.time : last), -Infinity);
    return {
        kind: haltKind(alert.limit), limit: alert.limit, at: new Date(alert.time).toISOString(),
        last_fill_at: lastFill === -Infinity ? null : new Date(lastFill).toISOString(),
        equity: equity, high_water: highWater, currency: settlementCurrency(connector),
        drawdown_pct: drawdown === null ? null : Math.round(drawdown * 1e6) / 1e4,
        measured: textOrNull(alert.measured), threshold: textOrNull(alert.threshold), reason: textOrNull(alert.reason),
    };
}

/**
 * The meta-label filter's source of trades (V07, docs/variant-meta-label.md): the run's zone trades so far, as
 * `{exitTime, r, features}`, built with the trade log's own definitions (src/backtest/tradelog.js) from the broker's
 * ledger, the order requests and the decision records as they stand when it is called. The ledger holds only what has
 * happened, so a trade still open has no exit time and the model leaves it out. A trade whose decision carried no zone
 * features has `features: null`. Rebuilt only when the ledger has grown.
 */
function closedTradesSource(connector, decisions) {
    const {buildTradeLog} = require('./tradelog');
    let size = -1;
    let trades = [];
    return () => {
        const ledger = connector.broker.getLedger();
        if (ledger.length !== size) {
            size = ledger.length;
            const spec = connector.broker.getInstrumentSpec(connector.instrument);
            trades = buildTradeLog({ledger: ledger, requests: connector.requests, decisions: decisions, spec: spec})
                .trades.filter((t) => !t.open_at_end).map((t) => ({exitTime: t.exit_ms, r: t.r_multiple,
                    features: t.zf_fvg_present === null ? null : {fvgPresent: t.zf_fvg_present,
                        fvgSizeRatio: t.zf_fvg_size_ratio, orderBlock: t.zf_order_block, sweep: t.zf_sweep,
                        legOutVolumeRatio: t.zf_legout_volume_ratio, baseVolumeRatio: t.zf_base_volume_ratio,
                        nested: t.zf_nested}}));
        }
        return trades;
    };
}

/** The currency the run's equity is in: the settlement currency of its instrument (null when unknown). */
function settlementCurrency(connector) {
    const spec = connector.broker.getInstrumentSpec(connector.instrument);
    return (spec && spec.settlementCurrency) || null;
}

async function settle(connector, engine) {
    await engine.drain();
    if (connector.fatalError) {
        throw connector.fatalError;
    }
}

/**
 * Run one backtest.
 * @param {Object} options
 * @param {HistoricalDataConnector} options.connector
 * @param {{HTF, ITF, LTF}} [options.timeframes] Engine timeframe values per role (omit for a strategy without them)
 * @param {number} [options.replayTo]            Exclusive end of the replay, epoch ms (default: end of data)
 * @param {function(HistoricalDataConnector, {onDecision: function(Object): void}): Object} [options.engineFactory]
 *        Builds the engine. Default: the real TradingLogic, constructed with the connector and its clock, as a
 *        backtest (the only place the engine accepts `contextRules: 'legacy'` or `zoneDetection: 'legacy'`), and
 *        the decision callback that fills `decisions`. A custom factory may ignore the second argument.
 * @param {Object} [options.params]  Rule parameter overrides for the default engine, for example
 *        `{contextRules: 'legacy'}` to compare the pre-T22 rules, `{zoneDetection: 'legacy'}` for the pre-T19 zone
 *        detection, or `{marketSetup: 'legacy'}` for the pre-T25 instrument map. `instrument` (the connector's)
 *        and `timeframePreset` (`timeframes`) are filled in. Ignored when `engineFactory` is given.
 * @param {function(Object): void} [options.onBar]  Called after each replayed bar (progress reporting)
 * @param {Array<{time_ms: number, interest_1h: number}>} [options.fundingRows]  Hourly funding history for the
 *        default engine's funding-decile filter (variant V04; `loadFundingRows`, read through the holdout guard).
 *        Data, not a parameter, so the parameters stay plain values for the trial ledger.
 * @returns {Promise<{engine: Object, barsReplayed: number, ledger: Array, ledgerHash: string,
 *          halt: (Object|null), requests: Array, rejections: Array, decisions: Array, account: Object}>}
 *          `halt`: the risk-limit halt record, or null (`haltRecord`); `decisions`: one record each time the engine
 *          added a bracket to its queue, with the facts it had then (TradingLogic `onDecision`,
 *          docs/backtest-metrics.md)
 */
async function runBacktest({connector, timeframes, replayTo = Infinity, engineFactory, params, onBar,
    fundingRows} = {}) {
    const decisions = [];
    const onDecision = (decision) => decisions.push(decision);
    // The first halt the engine's risk limits report (docs/eval-trials.md, "The halt record"). A pause is not a halt.
    const holder = {engine: null, halt: null};
    const onAlert = (alert) => {
        const risk = holder.engine && holder.engine.riskLimits;
        if (holder.halt === null && risk && String(alert.action).startsWith('halt')) {
            holder.halt = haltSnapshot(alert, risk);
        }
    };
    // The instrument and the timeframes reach the engine through its own parameters (src/engine/params.js), the same
    // ones a live run reads. The caller's `params` win, so a test can still pass its own.
    const engineParams = Object.assign({instrument: connector.instrument, timeframePreset: timeframes}, params);
    const engine = engineFactory ? engineFactory(connector, {onDecision: onDecision, onAlert: onAlert}) :
        defaultEngineFactory(connector, engineParams, onDecision, fundingRows,
            engineParams.metaLabel === 'on' ? closedTradesSource(connector, decisions) : null, onAlert);
    holder.engine = engine;
    // A custom engine gets no parameters from here, so it gets the roles as properties. A strategy with no timeframe
    // roles (the tsmom benchmark, src/strategies/tsmom.js) is run without `timeframes`.
    if (engineFactory && timeframes) {
        engine.HTF = timeframes.HTF;
        engine.ITF = timeframes.ITF;
        engine.LTF = timeframes.LTF;
    }

    await engine.init();
    await settle(connector, engine);
    // Updates for orders placed during init (a restart reconcile) arrive before the first replayed bar
    await connector.deliverOrderUpdates();
    await settle(connector, engine);

    const store = connector.store;
    let barsReplayed = 0;
    for (let i = connector.replayStartIndex; i < store.length && store.time[i] < replayTo; i++) {
        const bar = connector.barAt(i);

        // A gap in the data: bars that closed during it fire at the start of the next bar.
        const gapClosed = connector.skipTo(bar.time);
        if (gapClosed.length) {
            await connector.fireClosedBars(gapClosed);
            await settle(connector, engine);
        }

        connector.processBar(bar);                     // (a)
        await connector.deliverOrderUpdates();         // (b)
        await settle(connector, engine);
        const closed = connector.closeBar(bar);        // (c)
        await connector.fireClosedBars(closed);        // (d)
        await settle(connector, engine);
        await connector.deliverOrderUpdates();         // (e)
        await settle(connector, engine);
        if (typeof connector.getGapSetup === 'function' && typeof engine.onMinuteClose === 'function') {
            // A CME futures run (futuresrun.js): an opening-gap setup is checked when its 08:30 CT bar closes, so
            // its market order fills at the next bar's open (T28a rule 5.6). No other connector offers setups
            const handled = await engine.onMinuteClose(bar.time + MINUTE_MS);  // (f)
            if (handled === false) {
                // The handler threw: a day read as "no gap trade" would be a silent hole in a pre-registered run
                throw new Error(`The opening-gap handler failed at ${new Date(bar.time + MINUTE_MS).toISOString()}` +
                    ' (see the engine log); the run is stopped, not scored with that day missing');
            }
            await settle(connector, engine);
            await connector.deliverOrderUpdates();
            await settle(connector, engine);
        }

        barsReplayed++;
        if (onBar) {
            onBar({index: barsReplayed, time: bar.time});
        }
    }

    const ledger = connector.broker.getLedger();
    return {
        engine: engine,
        barsReplayed: barsReplayed,
        ledger: ledger,
        ledgerHash: hashJson(ledger),
        halt: haltRecord(holder.halt, connector, ledger),
        requests: connector.requests.slice(),
        rejections: (connector.rejections || []).slice(),   // a custom connector may not record them
        decisions: decisions,
        account: connector.broker.getAccount(),
    };
}

module.exports = {runBacktest, resolveTimeframes, haltKind, warmupStart, hashJson, closedTradesSource,
    refusalReason, refusalCounts, ENGINE_WARMUP_DAYS, PRESETS};
