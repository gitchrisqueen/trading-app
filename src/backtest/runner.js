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
        const tfMs = minutes * MINUTE_MS;
        const offsetMs = ((venue.barOffsetsMinutes && venue.barOffsetsMinutes[minutes]) || 0) * MINUTE_MS;
        const from = replayFrom - days[role] * DAY_MS;
        start = Math.min(start, Math.floor((from - offsetMs) / tfMs) * tfMs + offsetMs);
    }
    return start;
}

/** sha256 of a value's JSON text. */
function hashJson(value) {
    // An array is hashed element by element (the same bytes): a multi-year ledger is too long for one string
    if (Array.isArray(value)) {
        return hashJsonArray(value);
    }
    return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function defaultEngineFactory(connector, params, onDecision, fundingRows, metaLabelTrades) {
    // Required here, not at the top, so a test can run the loop without loading the engine.
    const TradingLogic = require('../tradinglogic');
    // backtest: true lets the engine run the legacy rule sets (`contextRules`, `zoneDetection`) for A/B comparison
    return new TradingLogic(connector, false, Object.assign({clock: connector.clock, backtest: true, params: params,
        onDecision: onDecision}, fundingRows ? {fundingRows: fundingRows} : {},
    metaLabelTrades ? {metaLabelTrades: metaLabelTrades} : {}));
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
 *          requests: Array, decisions: Array, account: Object}>}  `decisions`: one record each time the engine
 *          added a bracket to its queue, with the facts it had then (TradingLogic `onDecision`,
 *          docs/backtest-metrics.md)
 */
async function runBacktest({connector, timeframes, replayTo = Infinity, engineFactory, params, onBar,
    fundingRows} = {}) {
    const decisions = [];
    const onDecision = (decision) => decisions.push(decision);
    // The instrument and the timeframes reach the engine through its own parameters (src/engine/params.js), the same
    // ones a live run reads. The caller's `params` win, so a test can still pass its own.
    const engineParams = Object.assign({instrument: connector.instrument, timeframePreset: timeframes}, params);
    const engine = engineFactory ? engineFactory(connector, {onDecision: onDecision}) :
        defaultEngineFactory(connector, engineParams, onDecision, fundingRows,
            engineParams.metaLabel === 'on' ? closedTradesSource(connector, decisions) : null);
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
        requests: connector.requests.slice(),
        decisions: decisions,
        account: connector.broker.getAccount(),
    };
}

module.exports = {runBacktest, resolveTimeframes, warmupStart, hashJson, closedTradesSource, ENGINE_WARMUP_DAYS,
    PRESETS};
