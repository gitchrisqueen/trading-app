/*
* Copyright (c) 2020. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
*/

const {AsyncLocalStorage} = require('async_hooks');
const tlUtils = require('./utils');
const candles = require('./engine/candles');
const zones = require('./engine/zones');
const otaZones = require('./engine/otazones');
// The opening-gap fade of T28a rule 5.5 (pure; the CME futures run supplies the setups, issue #458)
const {gapCandidate} = require('./backtest/cmesetups');
const freshness = require('./engine/freshness');
const curve = require('./engine/curve');
const trend = require('./engine/trend');
const oddsEnhancers = require('./engine/oddsenhancers');
const otaScore = require('./engine/otascore');
const {otaParam} = require('./engine/params');
const matrix = require('./engine/matrix');
const tradePlan = require('./engine/tradeplan');
const sizing = require('./engine/sizing');
const exits = require('./engine/exits');
const fundingFilter = require('./engine/fundingfilter');
const slowTrend = require('./engine/slowtrend');
const zoneBreak = require('./engine/zonebreak');
const zoneFeatures = require('./engine/zonefeatures');
const minRiskCost = require('./engine/minriskcost');
const metaLabel = require('./engine/metalabel');
const {createParams, assertContextRules, assertZoneDetection, assertFreshnessRules, assertScoringRules} =
    require('./engine/params');
const market = require('./engine/market');
const TradeManager = require('./engine/trademanager');
const StrategyEngine = require('./engine/strategyengine');
const {BarSeries} = require('./engine/barseries');
const riskLimits = require('./engine/risklimits');
// Variant V09 (issue #104): volatility target and capped fractional Kelly, off unless params.riskSizing is set
const riskSizing = require('./engine/risksizing');
const {assertRiskParams} = riskLimits;

/** First index in sorted `times` whose time is >= `t` (binary search). */
function lowerBoundTime(times, t) {
    let lo = 0;
    let hi = times.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (times[mid] < t) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo;
}

/** The default clock: the wall clock. A backtest passes its own `{now()}` to replay history. */
const WALL_CLOCK = Object.freeze({now: () => Date.now()});


// noinspection DuplicatedCode
class TradingLogic {

    /**
     * @param {iDataConnector} dataConnector
     * @param {boolean} debug - flag used to print log information
     * @param {Object} [options]
     * @param {{now: function(): number}} [options.clock] - source of "now" in epoch milliseconds. Defaults to the
     *        wall clock. Every time the engine reads goes through it, so a replay controls "now".
     * @param {function(Object): void} [options.onDecision] - called with the facts of each bracket as it is added to
     *        the queue (uid, time, zone, timeframe, odds enhancers, curve, trend). A bracket already waiting in the
     *        queue is not reported again. Reporting only: it changes no decision.
     * @param {number} [options.maxEventQueueLength] - a warning prints when more events than this are waiting
     * @param {number} [options.maxEventDurationMs] - an error line prints at each multiple of this (real time,
     *        default 60000) while one event handler is still running
     * @param {Object} [options.params] - overrides for the rule parameters (src/engine/params.js)
     * @param {boolean} [options.backtest] - true when this engine replays history. Only a backtest may run with
     *        `contextRules`, `zoneDetection`, `freshnessRules`, `scoringRules`, `sizingMode` or `marketSetup` set
     *        to 'legacy'; the constructor and `init` refuse them otherwise.
     * @param {Object} [options.instrumentSpec] - the instrument facts for sizing (tick size, contract size,
     *        inverse or linear, minimum size, taker fee), see sizing.normalizeSizingSpec. Defaults to the
     *        connector's optional `getInstrumentSpec(instrument)`. With neither, no trade is sized.
     * @param {Array<{time_ms: number, interest_1h: number}>} [options.fundingRows] - hourly funding history for the
     *        funding-decile filter (variant V04, src/engine/fundingfilter.js); a backtest passes it. With
     *        `fundingFilter: 'on'` and no rows the constructor and `init` refuse to start.
     */
    constructor(dataConnector, debug = false, options = {}) {
        // One parameters object. The old public fields (minRewardRiskRatio, tickValue, ...) read and write it.
        this.params = createParams(options && options.params);
        this.isBacktest = !!(options && options.backtest === true);
        this.instrumentSpec = (options && options.instrumentSpec) || null;
        assertContextRules(this.params, this.isBacktest);
        assertZoneDetection(this.params, this.isBacktest);
        exits.assertExitRules(this.params, this.isBacktest);
        assertFreshnessRules(this.params, this.isBacktest);
        assertScoringRules(this.params, this.isBacktest);
        zoneBreak.assertZoneTradeMode(this.params);
        sizing.validateSizingConfig(this.params, this.runMode);
        riskSizing.assertRiskSizing(this.params, this.isBacktest);
        // R multiples of closed trades for the V09 Kelly estimate; filled only when params.riskSizing is set
        this._sizingTradeRs = [];
        // The timeframes come from the preset parameter; setIncomeLevel() can change them before init()
        this._setTimeframes(market.assertMarketSetup(this.params, this.isBacktest));
        // Cost-aware minimum risk (V13): on without its cost figures, the engine refuses to start
        minRiskCost.assertMinRiskCost(this.params);
        slowTrend.assertSlowTrendGate(this.params, {HTF: this.HTF, ITF: this.ITF, LTF: this.LTF});
        // Instrument per timeframe, built by init() and read only under marketSetup 'legacy'
        this.insturmentTimeframeMap = new Map();
        this._debug = debug;
        this.testRan = false;

        this.scriptName = '';

        // The order side: queue, bracket state machine, reconcile, trail stops (src/engine/trademanager.js).
        // Its state (orders, ordersQueue, activeBracket, _bracketSeq, _arming, _armedAmounts, _finishedUids,
        // _ordersKnown) and the connector (_DataConnector, its broker) are readable and writable here under the
        // same names, so each exists once; see the accessors below the class.
        this.tradeManager = new TradeManager(dataConnector, this);

        let clock = (options && options.clock) || WALL_CLOCK;
        if (typeof clock.now !== 'function') {
            throw new TypeError('TradingLogic: options.clock must have a now() method');
        }
        this.clock = clock;
        // Optional decision callback (backtest trade log): called when a bracket is added to the queue
        if (options && options.onDecision !== undefined && typeof options.onDecision !== 'function') {
            throw new TypeError('TradingLogic: options.onDecision must be a function');
        }
        this.onDecision = (options && options.onDecision) || null;
        // Funding history for the funding-decile filter (V04); none live, so the filter on without it is refused
        this.fundingRows = (options && options.fundingRows) || null;
        fundingFilter.assertFundingFilter(this.params, this.fundingRows);
        // The run's closed zone trades for the meta-label filter (V07); only the backtest runner supplies them
        this.metaLabelTrades = (options && options.metaLabelTrades) || null;
        metaLabel.assertMetaLabel(this.params, this.metaLabelTrades, this.onDecision, this.isBacktest);
        // Uids of brackets an entry filter blocked, so each is reported once (reportBlocked)
        this._blockedReported = new Set();

        // Risk limits (T24, src/engine/risklimits.js): checked before every entry the TradeManager places.
        // The state (halt, high-water mark, the day's start equity) lives in options.riskStore, else a file at
        // options.riskStateFile (outside the repository), else in memory (backtests and tests).
        assertRiskParams(this.params);
        TradeManager.maxPositionAgeMs(this.params);
        let persisted = !!(options && (options.riskStore || options.riskStateFile));
        if (!this.isBacktest && !persisted && dataConnector && typeof dataConnector.getLiveGate === 'function' &&
            dataConnector.getLiveGate().testnet !== true) {
            // An exchange connector that is not on the test network: limits kept in memory would reset on a restart
            throw new Error('TradingLogic: a connector that is not on the test network needs riskStateFile' +
                ' (or riskStore), so a restart cannot reset a halt or a limit');
        }
        let riskStore = (options && options.riskStore) ||
            (options && options.riskStateFile ? riskLimits.fileStore(options.riskStateFile, {lock: true}) :
                riskLimits.memoryStore());
        // The clock-jump check (#168) compares `clock` with a monotonic clock: performance.now() by default. A
        // backtest's simulated clock is its own monotonic clock (bars jump hours at a time); anything else may pass
        // options.monotonicClock
        this.riskLimits = new riskLimits.RiskLimits({
            clock: clock, params: this.params, store: riskStore, onAlert: (options && options.onAlert) || null,
            monotonicClock: (options && options.monotonicClock) || (this.isBacktest ? clock : undefined),
            killSwitch: (options && options.killSwitch) || riskLimits.killSwitchCheck({
                env: (options && options.env) || process.env, file: (options && options.killSwitchFile) || null
            })
        });

        // Serial event queue: every external event (bar, order update, start-up step) runs one at a time,
        // in arrival order. See enqueueEvent().
        this._eventQueue = [];
        // What the engine did with each opening-gap setup it was offered (onMinuteClose, issue #481)
        this.gapStats = {offered: 0, no_gap: 0, taken: 0, failed: 0,
            refused: {no_candidate: 0, no_trade_order: 0, score_or_reward_risk: 0, not_queued: 0, market_entry: 0}};
        this._eventRunning = false;
        this._eventRunningType = null;
        this._idleWaiters = [];
        this._eventContext = new AsyncLocalStorage();
        if (options && options.maxEventQueueLength > 0) {
            this.maxEventQueueLength = options.maxEventQueueLength;
        }
        // An error line prints every maxEventDurationMs (real time) while one handler is still running
        if (options && options.maxEventDurationMs > 0) {
            this.maxEventDurationMs = options.maxEventDurationMs;
        }
        this._eventQueueWarned = false;

        this.lastAssessmentTime = this.clock.now();

        this.incomeLevels = {
            intraday: "Intra-Day",
            hourly: "Hourly",
            daily: "Daily",
            weekly: "Weekly",
            monthly: "Monthly"
        };

        this.htfReward = this.params.initialHtfReward;
        this.htfRisk = this.params.initialHtfRisk;

        this.barMap = new Map();
        this.baseMap = new Map();
        this.zoneMap = new Map();
        // Invalidated zones per timeframe, for logging and the trade log only (T19)
        this.invalidatedZones = new Map();
        // Keys of removed zones per timeframe, so a rescan does not find (and report) one again
        this.removedZoneKeys = new Map();
        // The zones the last update of each timeframe removed, with the invalidating bar (variant V03 reads the LTF's)
        this.lastInvalidated = new Map();
        // Visit counters per timeframe and zone (spec freshness, T20): each zone remembers its count and the last
        // bar examined, so a new bar only advances them
        this.freshnessTrackers = new Map();
        // Bounded bar maps (issue #134). The size of each bar map when init loaded it: eviction never goes below it.
        this.barMapFloor = new Map();
        // Time of the newest bar evicted per timeframe, so a reader can tell whether the bars it needs are still held,
        // and of the first (the first bar the timeframe held)
        this.evictedThrough = new Map();
        this.firstEvicted = new Map();
        // Per timeframe: every zone structure found, and the newest scan start used (the bars from it on are held)
        this.zoneRegistries = new Map();
        this.scanCuts = new Map();
        // Confirmation trackers per timeframe and zone (exits.createConfirmationTracker)
        this.confirmationTrackers = new Map();
        // Oldest ITF bar time the spec trend can read on its next call (trend.specRetainFromIndex); until the trend has
        // been named once, every bar
        this.trendRetainFrom = -Infinity;
        // TEST ONLY. True keeps every bar (no eviction), the reference a test compares the bounded maps with. Not a
        // parameter: no configuration can set it
        this.retainAllBars = false;

        this.curvePlacements = {
            HIGH:
                {
                    text: "High"
                },
            EQUAL:
                {
                    text: "Equal"
                },
            LOW:
                {
                    text: "Low"
                },
            UNKOWN: {
                text: "Unknown"
            }
        };

        this.trends = {
            UP:
                {
                    text: "Uptrend"
                },
            STRONGUP:
                {
                    text: "Strong Uptrend"
                },
            DOWN:
                {
                    text: "Downtrend"
                },
            STRONGDOWN:
                {
                    text: "Strong Downtrend"
                },
            SIDEWAYS:
                {
                    text: "Sideways"
                },
            UNKOWN:
                {
                    text: "UNKOWN"
                },
        };

        this.curve = this.curvePlacements.UNKOWN;
        this.trend = this.trends.UNKOWN;

        // minRiskMultiplier, tickValue, minTickSize, contractMultiple, minOddsEnhancerScore, minLeverage and
        // maxLeverage are accessors on this.params (see PARAM_FIELDS below the class).
        // TODO: Keep stats and pick the lowest minOddsEnhancerScore with the highest win % (Max OEScore is 10)

        this.bracketOrder = this.getBracketOrderBlank();
    }

    /**
     *  Returns the income levels as object array with  name and corresponding timeframes to determine trades
     * @returns {{intraday: string, daily: string, monthly: string, hourly: string, weekly: string}}
     */
    getIncomeLevels() {
        return this.incomeLevels;
    }

    /**
     * Returns the income level set for this trading logic instance with corresponding timeframes used to determine treads
     * @returns {*}
     */
    getIncomeLevel() {
        return this.incomeLevel;
    }

    /**
     *  Set the income level to use for trading decisions
     * @param incomeLevel
     */
    setIncomeLevel(incomeLevel) {
        let preset;
        switch (incomeLevel) {
            case this.incomeLevels.intraday:
                //  <---- Intraday Income ----> (30, 5, 1 minutes): not a spec preset, so a custom triple
                preset = market.LEGACY_TIMEFRAME_PRESETS.intraday;
                break;
            case this.incomeLevels.hourly:
                //  <---- Hourly Income ----> (60, 15, 5 minutes)
                preset = 'hourly';
                break;
            case this.incomeLevels.weekly:
                //  <---- Weekly Income ----> (Weekly, Daily, 240 or 60 minutes): refused at start-up for now
                preset = 'weekly';
                break;
            case this.incomeLevels.monthly:
                //  <---- Monthly Income ----> (Monthly, Weekly, Daily): refused at start-up for now
                preset = 'monthly';
                break;
            case undefined:
            case null:
            case '':
            case this.incomeLevels.daily:
                //  <---- Daily Income ----> (Daily, 60, 15 minutes; legacy: Daily, 180, 60)
                preset = 'daily';
                break;
            default:
                throw new Error(`Unknown income level ${JSON.stringify(incomeLevel)}: use one of ` +
                    `${Object.values(this.incomeLevels).join(', ')}`);
        }
        // Refuse a set that cannot be supplied before anything changes
        let timeframes = market.resolveTimeframes(Object.assign({}, this.params, {timeframePreset: preset}));
        market.assertTimeframesSupplied(timeframes, this.isBacktest);
        this.incomeLevel = incomeLevel || this.incomeLevels.daily;
        this.params.timeframePreset = preset;
        this._setTimeframes(timeframes);
    }

    /**
     * @param {{HTF: (number|string), ITF: (number|string), LTF: (number|string)}} timeframes
     * @private
     */
    _setTimeframes(timeframes) {
        this.HTF = timeframes.HTF;
        this.ITF = timeframes.ITF;
        this.LTF = timeframes.LTF;
    }

    /**
     *  Determine which instrument returned from marketplace is most liquid (Highest volume followed by highest open interest)
     * @returns {unknown}
     */
    getMostLiquidInstrument() {
        let instruments = this._DataConnector.getInstruments();

        // TODO: Determine if Perpetual should be removed or not
        // remove the perpetual so it doesnt sort using it
        //instruments.delete('BTC-PERPETUAL');

        //this.log(`_DataConnector Instruments: ${JSON.stringify([...instruments.entries()])}`);
        let instrumentsSorted = new Map([...instruments.entries()].sort(function ([, x], [, y]) {
            return (x['volume'] - y['volume'] || x['open_interest'] - y['open_interest']);
        }));

        //this.log(`Instruments Sorted by Liquidity: ${JSON.stringify([...instrumentsSorted.entries()])}`);
        let iMap = Array.from(instrumentsSorted.keys());
        let mostLiquidInstrument = iMap.pop();

        this.log(`Most Liquid Instrument: ${mostLiquidInstrument}`);

        return mostLiquidInstrument;
    }

    /**
     * Throws unless the zone detection may run here: `spec` always; `legacy` (the pre-T19 detection, kept for A/B
     * comparison) only in a backtest (`options.backtest`). Called first by `init`, before any connection.
     */
    assertZoneDetectionAllowed() {
        assertZoneDetection(this.params, this.isBacktest);
    }

    /**
     * Initiate all the asynchronous methods that need to run for this instance
     * @returns {Promise<void>}
     */
    async init() {
        // The live start-up refuses the pre-T22 rules, also when they were set after construction
        assertContextRules(this.params, this.isBacktest);
        exits.assertExitRules(this.params, this.isBacktest);
        assertFreshnessRules(this.params, this.isBacktest);
        assertScoringRules(this.params, this.isBacktest);
        // Likewise the pre-T25 market setup, a preset whose bars cannot be supplied, and the timeframes in use
        market.assertTimeframesSupplied({HTF: this.HTF, ITF: this.ITF, LTF: this.LTF}, this.isBacktest);
        market.assertMarketSetup(this.params, this.isBacktest);
        minRiskCost.assertMinRiskCost(this.params);
        slowTrend.assertSlowTrendGate(this.params, {HTF: this.HTF, ITF: this.ITF, LTF: this.LTF});
        fundingFilter.assertFundingFilter(this.params, this.fundingRows);
        metaLabel.assertMetaLabel(this.params, this.metaLabelTrades, this.onDecision, this.isBacktest);
        this.log('Started');
        this.assertZoneDetectionAllowed();
        zoneBreak.assertZoneTradeMode(this.params);
        // Parameters can change after construction: check the sizing configuration again before anything runs
        sizing.validateSizingConfig(this.params, this.runMode);
        riskSizing.assertRiskSizing(this.params, this.isBacktest);
        // ... and the risk limits (T24): a limit out of range refuses the start
        assertRiskParams(this.params);
        TradeManager.maxPositionAgeMs(this.params);
        await this._DataConnector.init();

        // The instrument must be one the connector lists
        market.assertInstrumentListed(this._DataConnector.getInstruments(), this.params.instrument);

        // The instrument orders go to: the one instrument, except under the legacy setup (backtest only), where HTF
        // and ITF read the instrument and the LTF reads the most liquid contract (highest volume, then open interest)
        let orderInstrument = this.params.instrument;
        this.insturmentTimeframeMap = new Map();
        if (this.params.marketSetup === 'legacy') {
            orderInstrument = this.getMostLiquidInstrument();
            this.insturmentTimeframeMap.set(this.HTF, this.params.instrument);
            this.insturmentTimeframeMap.set(this.ITF, this.params.instrument);
            this.insturmentTimeframeMap.set(this.LTF, orderInstrument);
        }

        // Setup the subscriptions for the instrument we will be executing trades on
        await this._DataConnector.setupPositionSubscriptions(orderInstrument);

        // Get All Open Orders so they aren't duplicated if system restarts
        await this.trackAllOpenOrders();

        // Every external event goes through the serial event queue (enqueueEvent), so no two handlers overlap.
        // Each callback returns its event's promise, which resolves when the event is handled and never rejects.
        await this._DataConnector.subscribeOrderUpdates(this.getInstrumentByTimeFrame(this.LTF), (orders) => {
            return this.enqueueEvent('orderUpdate', () => this.handleOrderUpdates(orders));
        });

        // Start-up events whose handler failed. They do not stop init (except a bar load), so init names them in one
        // error line at the end.
        let failedStartup = [];

        // Reconcile once at startup, so a position left without protection is handled before the first bar
        if (!(await this.enqueueEvent('startupReconcile', () => this.handleOpenOrders()))) {
            failedStartup.push('startupReconcile');
        }

        for (const timeframe of [this.HTF, this.ITF, this.LTF]) {

            // Get All bars for each time frame. This runs in the queue too, so an order update never sees a half-
            // loaded bar map. A failed load still stops init, as it did before the queue.
            let loaded = await this.enqueueEvent(`startupLoadBars:${timeframe}`, async () => {
                // Setup bar map for each time frame
                // A Map kept in time order, so range reads and touch counts do not copy and sort it (issue #123)
                this.barMap.set(timeframe, new BarSeries());
                await this.getAPIBars(timeframe);
                // The loaded size is the floor of the bar map (issue #134)
                this.barMapFloor.set(timeframe, this.barMap.get(timeframe).size);
            });
            if (!loaded) {
                throw new Error(`Loading bars for timeframe ${timeframe} failed`);
            }

            // Assess information for each timeframe and determine its curve, trend or trades. An error here
            // (for example an unknown trend on the LTF) is logged by the queue and no longer stops init.
            let assessed = await this.enqueueEvent(`startupAssess:${timeframe}`, () => {
                this.assessTimeFrame(timeframe);
                // Determine important information for the timeframe
                this.determineByTimeFrame(timeframe);
            });
            if (!assessed) {
                failedStartup.push(`startupAssess:${timeframe}`);
            }

            // Subscribe to the api for new bar data for each time frame
            await this._DataConnector.subscribeBars(this.getInstrumentByTimeFrame(timeframe), timeframe, (data) => {
                return this.enqueueEvent(`bar:${timeframe}`, () => this.handleBarUpdate(timeframe, data));
            }).catch((error) => {
                this.log(`subscribeBars() Error:`, error);
            });

        }

        if (failedStartup.length > 0) {
            this.logError(`Startup finished with failed events: ${failedStartup.join(', ')}.` +
                ` The engine is running; each failure is logged above`);
        }
    }

    /**
     * Handle one bar subscription update for a timeframe. Runs inside the serial event queue.
     * @param timeframe
     * @param data {{status:string,tick: number,close:number,open:number,high:number,low:number}}
     * @returns {Promise<void>}
     */
    async handleBarUpdate(timeframe, data) {
        // Add new Bar to Bar Map
        let newBarAdded = this.addSubscribedBarToMap(timeframe, data);

        // An error in placing queued orders or in the assessment (for example "Trend is not known") must not skip
        // the open-order management below, which looks after an open position. The first error is re-thrown at the
        // end, so the queue still logs it and the event still reports a failure.
        let firstError = null;

        // Need to place queued orders on every bar movement of LTF
        if (timeframe == this.LTF) {
            //await this.test(); // TODO: Delete or comment out this line

            // Place Queue Orders
            try {
                // Variant V03: a break setup whose retest window ended leaves the queue (and the book) first
                await this.expireBreakRetests();
                await this.placeQueuedBracketOrders();
            } catch (error) {
                firstError = error;
            }
        }

        // Only make new assessments when a new bars is added. Not updated.
        if (newBarAdded) {
            try {
                this.assessTimeFrame(timeframe);
                // Determine important information for the timeframe
                this.determineByTimeFrame(timeframe);
            } catch (error) {
                firstError = firstError || error;
            }
        }

        // Need to update our orders on every bar movement of LTF
        if (timeframe == this.LTF) {
            // Update any trail stops for better profits or lingering trail stops
            // Handle missed or straggling entry orders
            try {
                await this.handleOpenOrders();
            } catch (error) {
                if (!firstError) {
                    throw error;
                }
                // Keep both: the queue logs firstError, so log this one here
                this.logError(`Event bar:${timeframe}: handleOpenOrders also failed`, error);
            }
        }

        if (firstError) {
            throw firstError;
        }
    }

    /**
     * Add an external event to the serial event queue. Events run strictly one at a time, in the order they were
     * enqueued. A handler that throws or rejects is logged (always, even when debug is off) and the queue moves on.
     *
     * The returned promise resolves to true when the handler finished, or false when it failed. It never rejects.
     * Called from inside a running handler, the event is queued behind the current one and the returned promise
     * resolves at once to undefined, because waiting there for the new event would deadlock the queue.
     * @param {string} type - event type, used in log lines
     * @param {function(): (void|Promise<void>)} handler
     * @returns {Promise<boolean|undefined>}
     */
    enqueueEvent(type, handler) {
        let insideHandler = this._eventContext.getStore() === true;
        let done = new Promise((resolve) => {
            this._eventQueue.push({type: type, handler: handler, resolve: resolve});
        });
        let waiting = this._eventQueue.length;
        if (waiting > this.maxEventQueueLength && !this._eventQueueWarned) {
            // Warn once per overflow, so a stuck handler is visible without flooding the log
            this._eventQueueWarned = true;
            console.warn(`[TradingLogic.js] WARNING Event queue has ${waiting} waiting events` +
                ` (limit ${this.maxEventQueueLength}). A handler may be stuck. Running: ${this._eventRunningType}.` +
                ` Newest: ${type}`);
        }
        this.runEventQueue();
        return insideHandler ? Promise.resolve(undefined) : done;
    }

    /**
     * Run queued events until the queue is empty. Only one runner is active at a time; a call while one runs
     * returns at once. Never rejects.
     * @returns {Promise<void>}
     */
    async runEventQueue() {
        if (this._eventRunning) {
            return;
        }
        this._eventRunning = true;
        while (this._eventQueue.length > 0) {
            let event = this._eventQueue.shift();
            if (this._eventQueue.length <= this.maxEventQueueLength) {
                this._eventQueueWarned = false;
            }
            let ok = true;
            this._eventRunningType = event.type;
            // Stall alarm: a handler that runs longer than maxEventDurationMs blocks every later event, including
            // order updates. Say so on every interval while it runs. The handler is never cancelled or skipped.
            // The age counts timer intervals, so it is real elapsed time even when a replay injects its own clock.
            let intervals = 0;
            let stallTimer = setInterval(() => {
                intervals++;
                this.logError(`Event ${event.type} has been running for ${intervals * this.maxEventDurationMs} ms` +
                    ` (limit ${this.maxEventDurationMs} ms). ${this._eventQueue.length} events are waiting behind it`);
            }, this.maxEventDurationMs);
            if (typeof stallTimer.unref === 'function') {
                stallTimer.unref();
            }
            // Risk limits (T24): a handler still running after maxHandlerStuckMs (real time) halts the engine
            let stuckTimer = setTimeout(() => {
                this.riskLimits.recordHandlerStuck(event.type, this.params.maxHandlerStuckMs);
            }, this.params.maxHandlerStuckMs);
            if (typeof stuckTimer.unref === 'function') {
                stuckTimer.unref();
            }
            try {
                // Risk limits (T24): the kill switch and the equity limits are checked at every event
                this.riskTick();
                await this._eventContext.run(true, () => event.handler());
            } catch (error) {
                ok = false;
                this.logError(`Event ${event.type} failed`, error);
                this.riskLimits.recordHandlerError(event.type);
            } finally {
                clearTimeout(stuckTimer);
                clearInterval(stallTimer);
                this._eventRunningType = null;
                event.resolve(ok);
            }
        }
        this._eventRunning = false;
        let waiters = this._idleWaiters;
        this._idleWaiters = [];
        for (const resolve of waiters) {
            resolve();
        }
    }

    /**
     * Resolve when the event queue is idle: no handler running and no event waiting. A replay awaits this after
     * each event it feeds in. Rejects when called from inside an event handler, where waiting would deadlock.
     * @returns {Promise<void>}
     */
    drain() {
        if (this._eventContext.getStore() === true) {
            return Promise.reject(new Error('drain() called from inside an event handler would deadlock'));
        }
        if (!this._eventRunning && this._eventQueue.length === 0) {
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            this._idleWaiters.push(resolve);
        });
    }

    /**
     * Number of events waiting in the queue, not counting the one running.
     * @returns {number}
     */
    getEventQueueLength() {
        return this._eventQueue.length;
    }

    //TODO: Move these test to their own testing file
    /*
    async test() {
        if (!this.testRan) {
            await this.test1();
            await this.test2()
            this.test3();
            this.test4()
            this.test5();
            this.testRan = true;
        } else {
            this.log(`Test Have Run. Exiting Program`);
            process.exit(1);
        }
    }

    async test1() {
        this.log(`Test 1: Create a sell bracket order to be placed where the price is between target and entry`)
        // Create a sell bracket order to be placed where the price is between target and entry
        let calculatedOddEnhancers = {
            freshness: 3,
            strength: 2,
            time: 2,
            profitZone: 3
        };
        let currentPrice = this.getCurrentPrice(this.LTF);
        let entry = currentPrice + 500;
        let stop = currentPrice + 1000
        let target = currentPrice - 1000;
        let bracketOrder = this.createCompleteBracketOrder(this.getBracketOrderBlank().SELL, stop, entry, target, calculatedOddEnhancers);
        let targetZoneTimeStampMili = this.clock.now();
        let entryZoneTimeStampMili = this.clock.now();
        let uid = this.getBOUID(bracketOrder, targetZoneTimeStampMili, entryZoneTimeStampMili);
        await this.placeBracketOrder(uid, bracketOrder);

    }

    async test2() {
        this.log(`Test 2: Create a buy bracket order to be placed where the price is between entry and stop`);
        // Create a buy bracket order to be placed where the price is between entry and stop
        let calculatedOddEnhancers = {
            freshness: 3,
            strength: 2,
            time: 2,
            profitZone: 3
        };
        let currentPrice = this.getCurrentPrice(this.LTF);
        let entry = currentPrice + 500;
        let stop = currentPrice - 500
        let target = currentPrice + 1750;
        let bracketOrder = this.createCompleteBracketOrder(this.getBracketOrderBlank().BUY, stop, entry, target, calculatedOddEnhancers);
        let targetZoneTimeStampMili = this.clock.now();
        let entryZoneTimeStampMili = this.clock.now();
        let uid = this.getBOUID(bracketOrder, targetZoneTimeStampMili, entryZoneTimeStampMili);
        await this.placeBracketOrder(uid, bracketOrder);

    }

    test3() {
        this.log(`Test 3: Queue a sell entry bracket order to be placed where the price is between stop and entry`);
        // Queue a sell bracket order to be placed where the price is between stop and entry
        let calculatedOddEnhancers = {
            freshness: 3,
            strength: 2,
            time: 2,
            profitZone: 3
        };
        let currentPrice = this.getCurrentPrice(this.LTF);
        let entry = currentPrice - 250;
        let stop = currentPrice + 250
        let target = currentPrice - 1750;
        let bracketOrder = this.createCompleteBracketOrder(this.getBracketOrderBlank().SELL, stop, entry, target, calculatedOddEnhancers);
        let targetZoneTimeStampMili = this.clock.now();
        let entryZoneTimeStampMili = this.clock.now();
        this.queueOrder(bracketOrder, targetZoneTimeStampMili, entryZoneTimeStampMili)

    }

    test4() {
        this.log(`Test 4: Queue a buy bracket order to be placed where the price is between target and entry`);
        // Queue a buy bracket order to be placed where the price is between target and entry
        let calculatedOddEnhancers = {
            freshness: 3,
            strength: 2,
            time: 2,
            profitZone: 3
        };
        let currentPrice = this.getCurrentPrice(this.LTF);
        let entry = currentPrice - 500;
        let stop = currentPrice - 1000
        let target = currentPrice + 1000;
        let bracketOrder = this.createCompleteBracketOrder(this.getBracketOrderBlank().BUY, stop, entry, target, calculatedOddEnhancers);
        let targetZoneTimeStampMili = this.clock.now();
        let entryZoneTimeStampMili = this.clock.now();
        this.queueOrder(bracketOrder, targetZoneTimeStampMili, entryZoneTimeStampMili)

    }

    test5() {
        this.log(`Test 5: Queue a buy bracket order to be placed where the price is between target and entry but closer to the target`);
        // Queue a buy bracket order to be placed where the price is between target and entry but closer to the target
        let calculatedOddEnhancers = {
            freshness: 3,
            strength: 2,
            time: 2,
            profitZone: 3
        };
        let currentPrice = this.getCurrentPrice(this.LTF);
        let entry = currentPrice - 1000;
        let stop = currentPrice - 1500
        let target = currentPrice + 500;
        let bracketOrder = this.createCompleteBracketOrder(this.getBracketOrderBlank().BUY, stop, entry, target, calculatedOddEnhancers);
        let targetZoneTimeStampMili = this.clock.now();
        let entryZoneTimeStampMili = this.clock.now();
        this.queueOrder(bracketOrder, targetZoneTimeStampMili, entryZoneTimeStampMili)

    }
     */

    /**
     * For the given timeframe map all bases, and discover supply, demand, and fresh zones
     * @param timeframe
     */
    assessTimeFrame(timeframe) {
        // Map out the bases for the timeframe
        this.log(`Mapping all Bases for Timeframe: ${timeframe}`);
        this.updateBaseMap(timeframe);

        // Need to setup New zoneMap for the timeframe
        this.zoneMap.set(timeframe, this.getZoneTypes());

        // Discover supply, demand, and fresh zones on every new zone
        this.log(`Discovering all Zones for Timeframe: ${timeframe}`);
        this.discoverZones(timeframe);

        // Carry the confirmation trackers forward over the new bars (issue #134)
        this.advanceConfirmationTrackers(timeframe);
    }

    /**
     * Determine either the Curve (HTF), Trend (ITF), or Trade (LTF) for the given timeframe
     * @param timeframe
     */
    determineByTimeFrame(timeframe) {

        switch (timeframe) {
            case this.HTF:
                // Find the freshest supply and demand. Divide it into 3 parts. Draw Highlighted Curve zones. Determine place on curve
                this.determineCurve();
                this.log(`Curve: ${this.getCurve()}`);
                break;
            case this.ITF:
                // Determine Trend
                this.determineTrend();
                this.log(`Trend: ${this.getTrend()}`);
                break;
            case this.LTF:
                // Determine the trades to make
                this.determineTrades();
                //this.forceGC();
                break;
        }
    }

    /**
     * Return the properties (distal, proximal, isFresh, isSupply, isDemand) of the given zone in the given timeframe.
     * @param zone
     * @param timeframe
     * @returns {{distal, proximal: number}|{distal, proximal}}
     */
    getZonePropertiesAdvanced(zone, timeframe) {
        let zoneProperties = zones.getZoneProperties(zone, this.getCurrentPrice(timeframe));
        zoneProperties['isFresh'] = this.isFreshZone(zone, timeframe);
        return zoneProperties;
    }

    /**
     * Return an object array with indexes (supply, demand, freshsupply, freshdemand) that each hold a Map of zones with the zone's first bar time as the key
     * @returns {{freshdemand: Map<any, any>, freshsupply: Map<any, any>, supply: Map<any, any>, demand: Map<any, any>}}
     */
    getZoneTypes() {
        return zones.getZoneTypes();
    }

    /**
     * Call getOpenOrdersAsBracketOrdersMap() to map open orders placed on the market and mapped as brackets (Set, Entry, Target)
     * @returns {Promise<void>}
     */
    trackAllOpenOrders() {
        return this.tradeManager.trackAllOpenOrders();
    }

    /**
     * Return the pre-calculated HTF risk determined when the Curve was calculated
     * @returns {number}
     */
    getHTFRisk() {
        return this.htfRisk;
    }

    /**
     * Return the pre-calculated HTF reward determined when the Curve was calculated
     * @returns {number}
     */
    getHTFReward() {
        return this.htfReward;
    }

    /**
     * Return the assessed Curve (High, Equal, Low, Unknown)
     * @returns {string}
     */
    getCurve() {
        return this.curve.text;
    }

    /**
     * Return the assessed Trend (Uptrend, Strong Uptrend, Sideways, Downtrend, Strong Downtrend, Unknown)
     * @returns {string}
     */
    getTrend() {
        return this.trend.text;
    }

    /**
     * Key of a curve placement or trend object in its table, by identity (as the old switch compared them), or
     * undefined when the object is not in the table.
     * @param {Object} value - this.curve or this.trend
     * @param {Object} table - this.curvePlacements or this.trends
     * @returns {string|undefined}
     */
    getPlacementKey(value, table) {
        return Object.keys(table).find((key) => table[key] === value);
    }

    /**
     *  Return the current price for the timeFrame from the market
     *  TODO: Change this so its just current price. Timeframe shouldn't matter
     * @param timeframe
     * @returns {number}
     */
    getCurrentPrice(timeframe) {
        //let currentPrice =  this.getLastBar(timeframe).close;
        //let currentPrice = this._DataConnector.getCurrentPriceStored(this.getInstrumentByTimeFrame(timeframe));
        //this.log(`Current Price: ${currentPrice}`);
        //return currentPrice;
        return this._DataConnector.getCurrentPriceStored(this.getInstrumentByTimeFrame(timeframe));
    }

    /**
     * Return the last bar (open, close, high, low, time) for the given timeframe
     * @param timeframe
     * @returns {unknown}
     */
    getLastBar(timeframe) {
        let mapDesc = new Map([...this.barMap.get(timeframe).entries()].sort());
        let barsDesc = Array.from(mapDesc.values());
        //this.log(`Last bar time: ${lastBar.time}`);
        return barsDesc.pop();
    }

    /**
     * Return the first bar (open, close, high, low, time) for the given timeframe
     * @param timeframe
     * @returns {unknown}
     */
    getFirstBar(timeframe) {
        let mapDesc = new Map([...this.barMap.get(timeframe).entries()].sort());
        let barsDesc = Array.from(mapDesc.values());
        //this.log(`First bar: ${firstBar.time}`);
        return barsDesc.shift();
    }

    /**
     * Discover and map zones (supply, demand, freshSupply, freshDemand ) for the given timeframe
     * TODO: Determine if going from latest zone to oldets and keeping only a small subset is better than traversing all zones each time
     * @param timeframe
     */
    discoverZones(timeframe) {

        let currentPrice = this.getCurrentPrice(timeframe);
        let bases = this.getBasesTimeFrame(timeframe);

        // Discover each zone (Direction doesnt matter because we map on first base time and sort latter when needed
        zones.classifyZones(bases, currentPrice, (base) => this.isFreshZone(base, timeframe),
            this.zoneMap.get(timeframe));
        // Forget the visit counters of zones that are gone
        let trackers = this.freshnessTrackers.get(timeframe);
        if (trackers) {
            let known = this.baseMap.get(timeframe);
            for (const key of trackers.keys()) {
                if (!known || !known.has(key)) {
                    trackers.delete(key);
                }
            }
        }
    }

    /**
     * Update the zones (bases) of the timeframe. Under `zoneDetection: 'spec'` (the default) the zones are found
     * per spec section 4 and invalidated per section 5.1; see `updateSpecZoneMap`. Under `'legacy'` (backtest
     * comparison only) every run of `baseMinSize` boring bars is a base, as before T19.
     * @param timeframe
     */
    updateBaseMap(timeframe) {
        if (this.params.zoneDetection === zones.DETECTION.LEGACY) {
            return this.legacyUpdateBaseMap(timeframe);
        }
        if (this.params.zoneDetection !== zones.DETECTION.SPEC) {
            throw new Error(`Unknown zoneDetection ${JSON.stringify(this.params.zoneDetection)}: use spec or legacy`);
        }
        return this.updateSpecZoneMap(timeframe);
    }

    /**
     * Spec zone update: rescan from the first leg-in bar of the newest zone (so a zone still forming is found
     * again with its latest leg-out), keep older zones, drop the invalidated ones and record each in the
     * invalidated-zone history (logged, never traded).
     * @param timeframe
     */
    updateSpecZoneMap(timeframe) {
        let previous = this.baseMap.has(timeframe) ? this.baseMap.get(timeframe) : new Map();
        if (!this.removedZoneKeys.has(timeframe)) {
            this.removedZoneKeys.set(timeframe, new Set());
        }
        let removedKeys = this.removedZoneKeys.get(timeframe);
        let scanStart = zones.getScanStartTime(previous);
        if (this.usesBoundedBars()) {
            return this.updateSpecZoneMapBounded(timeframe, previous, removedKeys, scanStart);
        }
        let bars = this.getBarsMapped(timeframe, scanStart === undefined ? 0 : scanStart);
        let updated = zones.updateZoneMap(previous, bars, scanStart, this.params, removedKeys);
        this.baseMap.set(timeframe, updated.zones);
        this.measureNewZones(timeframe, updated.zones, previous);
        for (const removed of updated.invalidated) {
            removedKeys.add(removed.key);
            this.recordInvalidatedZone(timeframe, removed);
        }
        this.lastInvalidated.set(timeframe, updated.invalidated);
        // A removed zone can only be found again by a scan that starts at or before its key, from bars still held:
        // forget the keys before the next scan start or before the oldest bar
        let nextScanStart = zones.getScanStartTime(updated.zones);
        let oldestBar = this.getOldestBarTime(timeframe);
        let forgetBefore = Math.max(nextScanStart === undefined ? -Infinity : nextScanStart, oldestBar);
        for (const key of removedKeys) {
            if (key < forgetBefore) {
                removedKeys.delete(key);
            }
        }
    }

    /**
     * `updateSpecZoneMap` with bounded bar maps (issue #134). The scan cannot start below the timeframe's scan cut (the
     * newest scan start used so far; the bars from it on are held): when the zone that starts the scan is older, the
     * zone registry supplies the part below the cut (`zones.updateZoneMapBounded`), with the same result as a scan of
     * every bar from the scan start.
     * @private
     */
    updateSpecZoneMapBounded(timeframe, previous, removedKeys, scanStart) {
        if (!this.zoneRegistries.has(timeframe)) {
            this.zoneRegistries.set(timeframe, new zones.ZoneRegistry());
        }
        let cut = this.scanCuts.has(timeframe) ? this.scanCuts.get(timeframe) : -Infinity;
        let from = Math.max(scanStart === undefined ? -Infinity : scanStart, cut);
        let bars = this.getBarsMapped(timeframe, from === -Infinity ? 0 : from);
        let updated = zones.updateZoneMapBounded(previous, bars, scanStart, cut, this.zoneRegistries.get(timeframe),
            this.params, removedKeys);
        this.baseMap.set(timeframe, updated.zones);
        this.measureNewZones(timeframe, updated.zones, previous);
        // Measure the structures found but not kept too, while their bars are held: the registry may give one back
        // after its bars are evicted (a removed zone whose key is forgotten and that turns out valid)
        this.measureNewZones(timeframe, updated.found, previous);
        for (const removed of updated.invalidated) {
            removedKeys.add(removed.key);
            this.recordInvalidatedZone(timeframe, removed);
        }
        this.lastInvalidated.set(timeframe, updated.invalidated);
        let nextScanStart = zones.getScanStartTime(updated.zones);
        // The next cut: the next scan start, or with no zone left a structure boundary in the bars just scanned
        let nextCut = nextScanStart !== undefined ? nextScanStart :
            zones.getStructureBoundary(Array.from(bars.values()), this.params);
        if (nextCut !== undefined && nextCut > cut) {
            this.scanCuts.set(timeframe, nextCut);
        }
        // As updateSpecZoneMap, with every bar counted as held: the keys before the next scan start, or (no zone left)
        // before the first bar the timeframe ever held
        let forgetBefore = nextScanStart !== undefined ? nextScanStart : this.getFirstBarTime(timeframe);
        for (const key of removedKeys) {
            if (key < forgetBefore) {
                removedKeys.delete(key);
            }
        }
    }

    /**
     * Time of the first bar the timeframe ever held: the first one evicted, else the oldest held.
     * @param timeframe
     * @returns {number}
     */
    getFirstBarTime(timeframe) {
        return this.firstEvicted.has(timeframe) ? this.firstEvicted.get(timeframe) : this.getOldestBarTime(timeframe);
    }

    /**
     * Measure the zones of the timeframe that have no measure yet (T21): the leg-out range, the ATR at the last base
     * bar and the base candles are stored on each zone when it is detected, so scoring it later reads no old bars.
     * Nothing is measured under `scoringRules: 'legacy'`.
     * @param timeframe
     * @param {Map<number, Array<Object>>} zoneMap - the zones after this update
     * @param {Map<number, Array<Object>>|undefined} previous - the zones before it
     */
    measureNewZones(timeframe, zoneMap, previous) {
        oddsEnhancers.measureZones(zoneMap, previous, this.getBarSource(timeframe), this.params);
        if (this.onDecision) {
            // V10: zone features for the decision record (docs/zone-features.md); nothing reads them, so a run
            // without a decision callback skips them
            zoneFeatures.featureZones(zoneMap, this.getBarSource(timeframe),
                tlUtils.getTimeFrameInMinutes(timeframe) * 60 * 1000, this.clock.now());
        }
    }

    /**
     * Where the odds enhancers read bars for a timeframe: those at or after a time up to now, and the last few at or
     * before a time (`oddsEnhancers.measureZone`).
     * @param timeframe
     * @returns {{from: function(number): Array<Object>, tail: function(number, number): Array<Object>}}
     */
    getBarSource(timeframe) {
        return StrategyEngine.barSource(this.barMap.get(timeframe), this.clock.now());
    }

    /**
     * Keep a removed zone in the timeframe's invalidated-zone history (at most `invalidatedZoneHistory` entries,
     * oldest dropped first) and log it.
     * @param timeframe
     * @param {{key: number, zone: Array<Object>, time: number, close: number, reason: string}} removed
     */
    recordInvalidatedZone(timeframe, removed) {
        if (!this.invalidatedZones.has(timeframe)) {
            this.invalidatedZones.set(timeframe, []);
        }
        let history = this.invalidatedZones.get(timeframe);
        let entry = {
            zoneTime: removed.key, zoneType: removed.zone.zoneType, pattern: removed.zone.pattern,
            proximal: removed.zone.proximal, distal: removed.zone.distal,
            invalidatedAt: removed.time, close: removed.close, reason: removed.reason
        };
        history.push(entry);
        while (history.length > this.params.invalidatedZoneHistory) {
            history.shift();
        }
        this.log(`Zone invalidated on timeframe ${timeframe}: ${entry.zoneType} ${entry.pattern} ` +
            `proximal ${entry.proximal} distal ${entry.distal}, ${entry.reason} (close ${entry.close})`);
    }

    /**
     * Invalidated zones of the timeframe, oldest first. For logging and the trade log only, never for trading.
     * @param timeframe
     * @returns {Array<Object>}
     */
    getInvalidatedZones(timeframe) {
        return this.invalidatedZones.has(timeframe) ? this.invalidatedZones.get(timeframe).slice() : [];
    }

    /**
     * LEGACY zone update (backtest comparison only): the pre-T19 base search.
     * @param timeframe
     */
    legacyUpdateBaseMap(timeframe) {
        //Dont delete bases. They dont change. Just update since last bar time
        //this.log(`Updating BaseMap for Timeframe: ${timeframe}`);
        let merged;
        if (this.baseMap.has(timeframe)) {

            let currentBaseMap = this.baseMap.get(timeframe);
            // Keys are the first bar time of each base. Compare as numbers, not as strings.
            // An empty map gives undefined, and getBarsMapped then starts from the first bar.
            let lastBaseTime = zones.getNewestBaseTime(currentBaseMap);

            // Get bars from the first bar of the newest base to now. Starting there re-finds that base,
            // which is still forming when no exciting bar has closed it yet, and the merge below
            // replaces it under the same key with its latest length.
            let bars = this.getBarsMapped(timeframe, lastBaseTime);
            //this.log(`Bars Count: ${bars.size}`);

            let newBaseMap = zones.legacyDiscoverBasesFromBars(bars, this.params.baseMinSize,
                this.params.excitingBodyFraction);
            merged = new Map([...currentBaseMap, ...newBaseMap]);
        } else {
            let bars = this.getBarsMapped(timeframe);
            //this.log(`Bars Count: ${bars.size}`);
            merged = zones.legacyDiscoverBasesFromBars(bars, this.params.baseMinSize,
                this.params.excitingBodyFraction);
        }

        let previousBases = this.baseMap.get(timeframe);
        this.baseMap.set(timeframe, merged);
        this.measureNewZones(timeframe, merged, previousBases);
        //this.log(`Bases Found: ${merged.length}`);

    }

    getBasesTimeFrame(timeframe) {
        let bases = [];
        if (this.baseMap.has(timeframe)) {
            bases = Array.from(this.baseMap.get(timeframe).values());
        }
        return bases
    }

    getBars(timeframe, from = 0, to = this.clock.now()) {
        let barsMapped = this.getBarsMapped(timeframe, from, to);
        return Array.from([...barsMapped.values()]);
    }

    getBarsMapped(timeframe, from = 0, to = this.clock.now()) {
        let now = this.clock.now();
        return StrategyEngine.getBarsMapped(this.barMap.get(timeframe), from, to, now);
    }

    async getAPIBars(timeframe, from = false, to = false) {

        this.log(`Getting API Bars for Timeframe: ${timeframe}`);
        let timeFrameInMinutes = tlUtils.getTimeFrameInMinutes(timeframe); // Minute(s)
        let timeFrameMinuteMultiplier = 1;

        // TODO: Need to adjust for higher timeframes ???
        // Multiply/Divide by the delta of the next level

        //let divisor = 1;
        // The window of a named preset follows the preset (market.historyDaysFor); a custom set and the legacy setup
        // use params.historyMinutes
        let historyMinutes = this.params.historyMinutes;
        if (this.params.marketSetup !== 'legacy') {
            let days = market.historyDaysFor({HTF: this.HTF, ITF: this.ITF, LTF: this.LTF}, {
                HTF: historyMinutes.HTF / 1440, ITF: historyMinutes.ITF / 1440, LTF: historyMinutes.LTF / 1440});
            historyMinutes = {HTF: days.HTF * 1440, ITF: days.ITF * 1440, LTF: days.LTF * 1440,
                other: historyMinutes.other};
        }
        timeFrameMinuteMultiplier = historyMinutes.other;
        switch (timeframe) {
            case this.HTF:
                timeFrameMinuteMultiplier = historyMinutes.HTF;
                break;
            case this.ITF:
                timeFrameMinuteMultiplier = historyMinutes.ITF;
                break;
            case this.LTF:
                timeFrameMinuteMultiplier = historyMinutes.LTF;
                break;
        }


        let now = this.clock.now();
        from = (from) ? from : new Date(now - (1000 * 60 * timeFrameMinuteMultiplier)).getTime();
        to = (to) ? Math.min(to, now) : now;

        /*
        let date = new Date();
        date.setTime(from);
        let fromUTC = date.toUTCString();
        date.setTime(to);
        let toUTC = date.toUTCString();
        this.log(`Requesting Bars From: ${fromUTC} - To: ${toUTC}`);

         */

        //Break this down into max Interval of bars and loop through
        let timeFrameInMilliseconds = timeFrameInMinutes * 60 * 1000;
        let delta = timeFrameInMilliseconds * this.maxAPIBarInterval; // Looping 1000 bars at a time
        let instrument = this.getInstrumentByTimeFrame(timeframe);
        for (let i = from; i < to; i += delta) {

            let nextTo = Math.min(i + delta - timeFrameInMilliseconds, to);

            await this._DataConnector.getBars(instrument, i, nextTo, timeframe)
                .then(bars => {
                    //this.log(`getAllBars Found Count:`,bars.length);
                    for (const bar of bars) {
                        //bar['status'] = 'data';
                        this.addBarToMap(timeframe, bar);
                    }
                });
        }

        this.log(`Finished Getting API Bars for Timeframe: ${timeframe}`);
    }

    addBarToMap(timeframe, bar) {
        //this.log(`Adding Bar`);
        let map = this.barMap.get(timeframe);
        let newBarAdded = false;
        if (!map.has(bar.time)) {
            newBarAdded = true;
        }

        // Update or add the new bar
        map.set(bar.time, bar);
        return newBarAdded;
    }

    /**
     * Smallest bar time held for the timeframe (Infinity when none). A regular BarSeries keeps its keys in time
     * order, so its first key is the smallest (issue #123); any other map is scanned.
     * @param timeframe
     * @returns {number}
     */
    getOldestBarTime(timeframe) {
        let barsMapped = this.barMap.get(timeframe);
        if (barsMapped instanceof BarSeries && barsMapped.isRegular()) {
            return barsMapped.firstKey();
        }
        let oldest = Infinity;
        for (const time of barsMapped.keys()) {
            oldest = Math.min(oldest, time);
        }
        return oldest;
    }

    /**
     * Drop the oldest bar of the timeframe, so one new bar replaces one old bar and the map keeps the
     * size it was loaded with. A bar is kept when a known zone still needs it (`zones.getOldestRetainedTime`:
     * from a spec zone's first leg-in bar, or a legacy base's first bar): freshness counts touches on every bar
     * after a zone, and updateBaseMap rescans from the newest zone. Under spec detection an invalidated zone is
     * removed from the map, so its bars may be evicted: invalidation is the zone expiry rule. A zone that is
     * never invalidated is never evicted, so while one is older than the loaded window the map grows past it.
     * @param timeframe
     * @returns {boolean} true when a bar was removed
     */
    removeFirstBarFromMap(timeframe) {
        let barsMapped = this.barMap.get(timeframe);
        let firstTime = this.getOldestBarTime(timeframe);

        if (firstTime >= this.getRetainedFromTime(timeframe)) {
            this.log(`Bar map for timeframe ${timeframe} not trimmed: a reader still needs its oldest bar. ` +
                `Bars held: ${barsMapped.size}`);
            return false;
        }
        //this.log(`Removing Bar: ${firstTime}`);
        return this.evictBar(timeframe, firstTime);
    }

    /** Delete one bar and remember the newest time evicted. @private */
    evictBar(timeframe, time) {
        let evicted = this.evictedThrough.has(timeframe) ? this.evictedThrough.get(timeframe) : -Infinity;
        this.evictedThrough.set(timeframe, Math.max(evicted, time));
        if (!this.firstEvicted.has(timeframe)) {
            this.firstEvicted.set(timeframe, time);
        }
        return this.barMap.get(timeframe).delete(time);
    }

    /**
     * After a new bar: drop the oldest bar (one in, one out, so the map keeps the size it was loaded with), then, with
     * bounded bar maps, any further old bar no reader needs while the map is above its loaded size, so a map that grew
     * while a reader needed old bars shrinks back (issue #134).
     * @param timeframe
     */
    trimBarMap(timeframe) {
        this.removeFirstBarFromMap(timeframe);
        if (!this.barMapFloor.has(timeframe) || !this.usesBoundedBars()) {
            return;
        }
        let series = this.barMap.get(timeframe);
        let floor = this.barMapFloor.get(timeframe);
        if (series.size <= floor) {
            return;
        }
        let retainFrom = this.getRetainedFromTime(timeframe);
        while (series.size > floor) {
            let firstTime = this.getOldestBarTime(timeframe);
            if (!(firstTime < retainFrom)) {
                break;
            }
            this.evictBar(timeframe, firstTime);
        }
    }

    /**
     * Bar-retention rule: the time of the oldest bar a reader may still read; bars before it may be evicted.
     *
     * With bounded bar maps (`usesBoundedBars`, issue #134) it is the oldest of what each reader of old bars needs,
     * none of which grows with the length of the run:
     * - the zone rescan: from the newest zone's first leg-in bar (`zones.getScanStartTime`), plus the `atrPeriod` + 1
     *   bars before it, which the ATR of a zone found by the next scan reads (oddsenhancers.computeMeasures);
     * - spec freshness: each zone's visit counter, from its last bar (`freshness.oldestTimeNeeded`);
     * - the ATR of the exits and the trend: the newest `atrPeriod` + 2 bars (one may still be open);
     * - the ITF trend: from the left bars of the third newest pivot of each side (`trend.specRetainFromIndex`);
     * - the technical trail (LTF): the bars since the fill of each open position. A zone still in the map has no
     *   closed bar beyond its distal line among the bars evicted (the zone update would have invalidated it), and an
     *   invalidated zone counts only if its first such bar came after the fill;
     * - confirmation entries (LTF, ITF, while entries may be confirmed): each zone's confirmation tracker, from its
     *   last bar.
     * The curve reads no bar (see determineCurve) and the zone scores are measured when a zone is found (T21).
     * Before the first update of the timeframe, or while it has no zone, no zone constrains it, as before.
     *
     * Under a legacy rule set it is the first bar of the oldest known zone (`zones.getOldestRetainedTime`), as before
     * #134. `retainAllBars` (tests only) keeps every bar.
     * @param timeframe
     * @returns {number} a bar time, Infinity when nothing needs a bar, -Infinity when every bar is needed
     */
    getRetainedFromTime(timeframe) {
        if (this.retainAllBars) {
            return -Infinity;
        }
        let baseMap = this.baseMap.get(timeframe);
        if (!this.usesBoundedBars()) {
            return baseMap ? zones.getOldestRetainedTime(baseMap) : Infinity;
        }
        let times = this.getSortedBarTimes(timeframe);
        if (times.length === 0) {
            return Infinity;
        }
        let atrBars = Math.floor(this.params.atrPeriod) + 1;
        // The zone scan: from the scan cut, which stays at the newest scan start used so far (below it the zone
        // registry answers, see updateSpecZoneMapBounded); every bar until a first zone is found
        if (!this.scanCuts.has(timeframe)) {
            return -Infinity;
        }
        let scanFrom = times[Math.max(0, lowerBoundTime(times, this.scanCuts.get(timeframe)) - atrBars)];
        // The ATR of the exits and the trend
        let atrFrom = times[Math.max(0, times.length - (atrBars + 1))];
        return Math.min(scanFrom, atrFrom, this.retainedForZones(timeframe, baseMap),
            this.retainedForRegistry(timeframe), this.retainedForTrend(timeframe),
            this.retainedForFills(timeframe, times), this.retainedForBreaks(timeframe, baseMap));
    }

    /**
     * Retention for variant V03 (`zoneTradeMode: 'break_retest'`): when a zone breaks, its visits are counted from
     * scratch on the bars before the break (zoneBreak.freshBeforeBreak, read by determineBreakTrades), which reads the
     * bars from the start of counting (`freshness.countingStart`). So the LTF keeps each held zone's bars from there:
     * under this variant the LTF map is bounded by its oldest zone, as before #134. Nothing under the reversal rules.
     * @private
     */
    retainedForBreaks(timeframe, baseMap) {
        let from = Infinity;
        if (!zoneBreak.isOn(this.params) || timeframe != this.LTF || !baseMap) {
            return from;
        }
        for (const zone of baseMap.values()) {
            from = Math.min(from, freshness.countingStart(zone).after);
        }
        return from;
    }

    /**
     * Retention for the zones held: each zone's visit counter from its last bar and, while entries may be confirmed
     * (LTF, ITF), each zone's confirmation tracker from its last bar. @private
     */
    retainedForZones(timeframe, baseMap) {
        let from = Infinity;
        if (!baseMap) {
            return from;
        }
        let trackers = this.freshnessTrackers.get(timeframe);
        let confirmations = this.confirmationTrackers.get(timeframe);
        let confirming = this.mayConfirmEntries() && (timeframe == this.LTF || timeframe == this.ITF);
        for (const zone of baseMap.values()) {
            from = Math.min(from, freshness.oldestTimeNeeded(zone, this.params, trackers));
            if (confirming) {
                let tracker = confirmations ? confirmations.get(zone[0].time) : undefined;
                from = Math.min(from, tracker ? tracker.lastTime : zone[zone.length - 1].time);
            }
        }
        return from;
    }

    /**
     * Retention for a removed zone whose invalidation rested on a bar that then changed: it is valid again, outside
     * the map, and a later scan can give it back; then its freshness counts from its leg-out and its confirmation
     * from its base. Only a bar still in progress can do this: it does not happen in a replay. @private
     */
    retainedForRegistry(timeframe) {
        let from = Infinity;
        let registry = this.zoneRegistries.get(timeframe);
        let pending = registry ? Array.from(registry.pending) : [];
        for (const key of pending) {
            let entry = registry.get(key);
            if (entry.invalidation === null) {
                from = Math.min(from, freshness.countingStart(entry.zone).after,
                    entry.zone[entry.zone.length - 1].time);
            }
        }
        return from;
    }

    /** Retention for the ITF trend: until the trend has been named once, it reads every bar. @private */
    retainedForTrend(timeframe) {
        let from = Infinity;
        if (timeframe == this.ITF) {
            from = this.trendRetainFrom;
        }
        return from;
    }

    /**
     * Retention for the exits of an open position (LTF): the technical trail and the time stop read the bars since
     * the fill, the structure trail (V08a) the bars from `pivotLen` bars before the first bar after it. @private
     */
    retainedForFills(timeframe, times) {
        let from = Infinity;
        let len = this.params.pivotLen >= 1 ? Math.floor(this.params.pivotLen) : 1;
        let fills = timeframe == this.LTF ? Array.from(this.tradeManager._filledAt.values()) : [];
        for (const filledAt of fills) {
            let index = Number.isFinite(filledAt) ? Math.max(0, lowerBoundTime(times, filledAt) - len) : times.length;
            from = index < times.length ? Math.min(from, times[index], filledAt) : from;
        }
        return from;
    }

    /**
     * Bar times of the timeframe, oldest first. A regular BarSeries has them in order already; any other map is
     * sorted.
     * @param timeframe
     * @returns {Array<number>}
     */
    getSortedBarTimes(timeframe) {
        let series = this.barMap.get(timeframe);
        if (!series) {
            return [];
        }
        if (series instanceof BarSeries && series.isRegular()) {
            return series._keys;
        }
        return Array.from(series.keys()).sort((a, b) => a - b);
    }

    /**
     * Add a bar to the barMap with the passed data
     * @param timeframe
     * @param data {{status:string,tick: number,close:number,open:number,high:number,low:number}}
     * @returns {boolean}
     */
    addSubscribedBarToMap(timeframe, data) {
        let bar;
        if (data.status !== 'no_data') {
            bar = {
                time: data.tick,
                close: data.close,
                open: data.open,
                high: data.high,
                low: data.low,
                //volume: data.cost // We dont care about volume. Less data to store
            };
            let newBarAdded = this.addBarToMap(timeframe, bar);
            if (newBarAdded) {
                // If we add a bar then remove a bar (and, with bounded bar maps, any other one no reader needs)
                this.trimBarMap(timeframe);
            }
            return newBarAdded;
        }
    }

    /**
     * Freshness of a zone under `params.freshnessRules` (src/engine/freshness.js): its count, whether it is fresh and
     * its score. Under the spec rules the zone's visit counter advances from the last bar it examined.
     * @param zone
     * @param timeframe
     * @returns {{count: number, fresh: boolean, score: (number|null)}}
     */
    assessFreshness(zone, timeframe) {
        if (!this.freshnessTrackers.has(timeframe)) {
            this.freshnessTrackers.set(timeframe, new Map());
        }
        return StrategyEngine.assessFreshness(zone, this.barMap.get(timeframe), this.clock.now(), this.params,
            this.freshnessTrackers.get(timeframe));
    }

    /**
     * Visits to the zone after its leg-out (spec rules), or the legacy touch count (`freshnessRules: 'legacy'`).
     * @param zone
     * @param timeframe
     * @returns {number}
     */
    getZoneTouchCount(zone, timeframe) {
        return this.assessFreshness(zone, timeframe).count;
    }

    isFreshZone(zone, timeframe) {
        return this.assessFreshness(zone, timeframe).fresh;
    }

    determineCurve() {
        // 'spec': the nearest fresh supply above and demand below price (src/engine/curve.js). 'legacy': the latest
        // zones, kept for backtest comparison.
        let zoneMaps = this.zoneMap.get(this.HTF);
        let price = zoneMaps ? this.getCurrentPrice(this.HTF) : undefined;
        // 'spec' reads each fresh zone's leg-out from the HTF bars; none loaded means the engine's zone types stand.
        // With bounded bar maps (issue #134) every zone is a spec zone whose type the curve takes as it stands: the
        // type was fixed from the first leg-out bar when the zone was last found, and that bar is the first exciting
        // bar after the base, which is what the bars would give. The newest zone was found again by the update just
        // before this (determineByTimeFrame runs after assessTimeFrame), and an older zone was last found when a newer
        // zone already followed its leg-out, so that leg-out bar was final. The old leg-out bars may be evicted.
        let htfBars = [];
        if (!this.usesBoundedBars() && this.barMap.has(this.HTF) && this.barMap.get(this.HTF).size > 0) {
            let series = this.regularSeries(this.HTF);
            let now = this.clock.now();
            // A sorted series finds each zone's leg-out bar by a search, not a copy of every bar (issue #514)
            htfBars = series === null ? this.getBars(this.HTF) : (after, test) => series.firstAfter(after, now, test);
        }
        let placed = curve.determine(zoneMaps, price, this.params, htfBars);
        if (placed.htfReward !== undefined) {
            this.htfReward = placed.htfReward;
            // Risk - whatever zone is oldest, its |proximal - distal|
            this.htfRisk = placed.htfRisk;
        } else {
            this.log(`Cant determine curve without both supply and demand. Setting to ` +
                `${this.curvePlacements[placed.placement].text}`);
        }
        this.curve = this.curvePlacements[placed.placement];
    }

    // Note: zone maps are ordered newest last by zones.getLatestZone
    getLatestSupplyTimeFrame(timeframe) {
        if (!this.zoneMap.has(timeframe)) {
            return false;
        }
        return zones.getLatestZone(this.zoneMap.get(timeframe).supply);
    }

    getFreshSupplyTimeFrame(timeframe) {
        if (!this.zoneMap.has(timeframe)) {
            return false;
        }
        return zones.getLatestZone(this.zoneMap.get(timeframe).freshsupply);
    }

    getLatestDemandTimeFrame(timeframe) {
        if (!this.zoneMap.has(timeframe)) {
            return false;
        }
        return zones.getLatestZone(this.zoneMap.get(timeframe).demand);
    }

    getFreshDemandTimeFrame(timeframe) {
        if (!this.zoneMap.has(timeframe)) {
            return false;
        }
        return zones.getLatestZone(this.zoneMap.get(timeframe).freshdemand);
    }

    getOpposingZone(timeframe, zone) {
        if (zones.isDemand(zone, this.getCurrentPrice(timeframe))) {
            return this.getOpposingSupplyZone(timeframe, zone);
        } else {
            return this.getOpposingDemandZone(timeframe, zone);
        }
    }

    getOpposingDemandZone(timeframe, supplyZone) {
        let zoneFirstTime = supplyZone[0].time;
        if (!this.zoneMap.has(timeframe)) {
            return false;
        }
        return zones.getOpposingZoneFrom(this.zoneMap.get(timeframe).demand, zoneFirstTime);
    }

    getOpposingSupplyZone(timeframe, demandZone) {
        let zoneFirstTime = demandZone[0].time;
        if (!this.zoneMap.has(timeframe)) {
            return false;
        }
        return zones.getOpposingZoneFrom(this.zoneMap.get(timeframe).supply, zoneFirstTime);
    }

    /**
     * The instrument a timeframe reads. One instrument for every timeframe, and for every order, unless
     * `marketSetup` is 'legacy' (backtest only): then the map built by `init` decides, and `instrument` is the
     * fallback.
     * @param {number|string} timeframe
     * @returns {string}
     */
    getInstrumentByTimeFrame(timeframe) {
        if (this.params.marketSetup === 'legacy' && this.insturmentTimeframeMap.has(timeframe)) {
            return this.insturmentTimeframeMap.get(timeframe);
        }
        return this.params.instrument;
    }

    determineTrend() {
        let pivotSize = trend.getPivotSize(tlUtils.getTimeFrameInMinutes(this.HTF),
            tlUtils.getTimeFrameInMinutes(this.ITF));
        // Find 2 pivot highs and 2 pivot lows
        let series = this.params.contextRules === 'spec' && !this.usesBoundedBars() ? this.regularSeries(this.ITF) :
            null;
        let found;
        if (series !== null) {
            // Unbounded bar maps (`scoreMode: 'ota'`): the same trend from the newest bars only (issue #514)
            let now = this.clock.now();
            found = trend.determineSpecFromTail((count) => series.tail(now, count), this.params);
        } else {
            let allBars = this.getBars(this.ITF);
            found = trend.determine(allBars, this.params, pivotSize);
            if (this.usesBoundedBars() && allBars.length > 0) {
                // The bars the next call can read start here (issue #134)
                this.trendRetainFrom = allBars[trend.specRetainFromIndex(allBars, this.params)].time;
            }
        }

        // If we have 2 pivot highs and 2 pivot lows access the trend ('legacy' keeps the previous trend otherwise;
        // 'spec' names it Unknown)
        if (found.trend !== null) {
            this.log(`HL = ${found.HL} | HH = ${found.HH} | LL = ${found.LL} | LH = ${found.LH}`);
            this.trend = this.trends[found.trend];
        }
    }

    getTradeOrder(zone, timeframe) {
        let tradeOrder = false;
        let entryAndStop = tradePlan.getEntryAndStop(zone, this.getCurrentPrice((timeframe)));
        if (entryAndStop.risk !== 0) {
            let opposingZone = this.getOpposingZone(timeframe, zone);
            if (opposingZone) {
                let currentPrice = this.getCurrentPrice((timeframe));
                // Spec scoring (T21) scores the entry zone, the one being entered. The legacy scoring scored the
                // opposing (target) zone.
                let scoredZone = this.params.scoringRules === 'legacy' ? opposingZone : zone;
                // What the spec entry and stop need from the market (T23), read once for the score and the plan
                let market = this.params.exitRules === 'spec' ? this.getExitMarket(zone, timeframe) : null;
                let calculatedOddEnhancers = this.getOddEnhancers(scoredZone, timeframe, market);
                // Buy when the stop is below the target, else sell
                tradeOrder = tradePlan.buildTradeOrder(entryAndStop, opposingZone, currentPrice,
                    calculatedOddEnhancers, this.getBracketOrderBlank(), this.bracketOrder.BUY.status.pending,
                    (reason) => this.logError(reason));
                if (tradeOrder && this.params.exitRules === 'spec') {
                    // Entry mode, stop buffer and exit plan (T23, src/engine/exits.js)
                    // The entry mode of this setup: the global one, or the score's under `scoreMode: 'seiden'` (T21)
                    let applied = exits.applySpecPlan(tradeOrder.bracketOrder, oddsEnhancers.entryParams(this.params,
                        oddsEnhancers.getTotalScore(tradeOrder.bracketOrder.oddsEnhancer)), market);
                    tradeOrder = applied ? tradeOrder : false;
                }
            }
        }
        return tradeOrder;
    }

    /**
     * What the spec entry and stop need from the market for a zone: the tick size, the ATR of the zone's timeframe
     * (closed bars) and, for a confirmation entry, the closed bars after the zone's first leg-out bar.
     * @param {Array<Object>} zone
     * @param timeframe
     * @returns {{tick: number, atr: number, barsAfterLegOut: Array<Object>, orderTypes: Object}}
     */
    getExitMarket(zone, timeframe) {
        let baseEnd = zone[zone.length - 1].time;
        let now = this.clock.now();
        let afterLegOut;
        let getAfter = (after, at) => this.getClosedBarsAfter(timeframe, after, at);
        // Only the ATR's tail is read here, not every closed bar (issue #514). The bars after the leg-out are read
        // only by a confirmation entry (exits.applySpecPlan), so they are collected when first asked for, once. Every
        // reader asks in the same synchronous call as this one (getTradeOrder), before any bar is added.
        let result = {
            tick: this.getTickSize(),
            atr: this.getClosedAtr(timeframe),
            get barsAfterLegOut() {
                if (afterLegOut === undefined) {
                    afterLegOut = getAfter(baseEnd, now).slice(1);
                }
                return afterLegOut;
            },
            orderTypes: this._DataConnector.getOrderTypes()
        };
        if (this.usesBoundedBars()) {
            // The bars after an old zone's leg-out may be evicted: the zone's confirmation tracker answers instead
            let closed = this.getClosedBars(timeframe);
            result.confirmEntry = (direction, proximal, distal) =>
                this.confirmEntry(zone, timeframe, closed, direction, proximal, distal);
        }
        return result;
    }

    /**
     * True when the rules in force have bounded readers of old bars (issue #134): zone detection, freshness, scoring,
     * context and exit rules all 'spec'. The legacy rule sets (backtest comparison only) read bars back to the oldest
     * zone, so under any of them the bar map keeps every bar from the oldest known zone onward, as before.
     * @returns {boolean}
     */
    usesBoundedBars() {
        let p = this.params;
        // The test-only reference keeps every bar and reads them as before #134
        // The `ota` score reads the bars of a visit in progress (rule 1.6), which a bounded map may have dropped
        return !this.retainAllBars && p.zoneDetection === zones.DETECTION.SPEC && p.freshnessRules === 'spec' &&
            p.scoringRules === 'spec' && p.contextRules === 'spec' && p.exitRules === 'spec' &&
            p.scoreMode !== 'ota';
    }

    /**
     * True when a setup may be entered by confirmation (`entryMode: 'confirmation'`, or `scoreMode: 'seiden'` or
     * `'ota'`, which picks the entry mode by score), so the confirmation trackers must be kept.
     * @returns {boolean}
     */
    mayConfirmEntries() {
        return this.params.entryMode === 'confirmation' || this.params.scoreMode === 'seiden' ||
            this.params.scoreMode === 'ota';
    }

    /**
     * The confirmation tracker of a zone (exits.createConfirmationTracker) for the lines and direction given, or null
     * when it has none for them.
     * @private
     */
    getConfirmationTracker(timeframe, zone, direction, proximal, distal) {
        let trackers = this.confirmationTrackers.get(timeframe);
        let tracker = trackers ? trackers.get(zone[0].time) : undefined;
        if (tracker && tracker.direction === direction && tracker.proximal === proximal &&
            tracker.distal === distal && tracker.baseEnd === zone[zone.length - 1].time) {
            return tracker;
        }
        return null;
    }

    /**
     * A new confirmation tracker for a zone, stored for the timeframe. It needs every closed bar after the zone's base:
     * throws when one of them was evicted (a defect: the trackers are kept for every zone while entries may be
     * confirmed, see advanceConfirmationTrackers).
     * @private
     */
    newConfirmationTracker(timeframe, zone, direction, proximal, distal) {
        let baseEnd = zone[zone.length - 1].time;
        let evicted = this.evictedThrough.has(timeframe) ? this.evictedThrough.get(timeframe) : -Infinity;
        if (evicted > baseEnd) {
            throw new Error(`Confirmation of the zone at ${zone[0].time} on timeframe ${timeframe} needs bars ` +
                `that were evicted (through ${evicted})`);
        }
        if (!this.confirmationTrackers.has(timeframe)) {
            this.confirmationTrackers.set(timeframe, new Map());
        }
        let tracker = exits.createConfirmationTracker(direction, proximal, distal, baseEnd);
        tracker.baseEnd = baseEnd;
        this.confirmationTrackers.get(timeframe).set(zone[0].time, tracker);
        return tracker;
    }

    /**
     * `exits.confirmationEntry` for a zone from its confirmation tracker (issue #134): the same answer as over the
     * closed bars after its first leg-out bar, without reading bars before the tracker's last one.
     * @param {Array<Object>} zone
     * @param timeframe
     * @param {Array<Object>} closed - the closed bars of the timeframe, oldest first
     * @param {'buy'|'sell'} direction
     * @param {number} proximal
     * @param {number} distal
     * @returns {{price: number, time: number}|null}
     */
    confirmEntry(zone, timeframe, closed, direction, proximal, distal) {
        let tracker = this.getConfirmationTracker(timeframe, zone, direction, proximal, distal) ||
            this.newConfirmationTracker(timeframe, zone, direction, proximal, distal);
        return exits.confirmationFromTracker(tracker, closed);
    }

    /**
     * Carry the confirmation trackers of the timeframe forward over the new closed bars, one per zone (its direction
     * and lines are fixed when it is found), and forget those of zones that are gone. Only while entries may be
     * confirmed and the bar maps are bounded. A zone that is traded later finds its tracker up to date, so no old bar
     * is read.
     * @param timeframe
     */
    advanceConfirmationTrackers(timeframe) {
        if (!this.usesBoundedBars() || !this.mayConfirmEntries() || !this.baseMap.has(timeframe)) {
            return;
        }
        let baseMap = this.baseMap.get(timeframe);
        let closed = null;
        for (const zone of baseMap.values()) {
            let direction = zone.zoneType === zones.ZONE_TYPE.DEMAND ? 'buy' : 'sell';
            let tracker = this.getConfirmationTracker(timeframe, zone, direction, zone.proximal, zone.distal) ||
                this.newConfirmationTracker(timeframe, zone, direction, zone.proximal, zone.distal);
            closed = closed || this.getClosedBars(timeframe);
            exits.advanceConfirmationTracker(tracker, closed);
        }
        let trackers = this.confirmationTrackers.get(timeframe);
        if (trackers) {
            for (const key of trackers.keys()) {
                if (!baseMap.has(key)) {
                    trackers.delete(key);
                }
            }
        }
    }

    /**
     * Bars of the timeframe that have closed by now (a bar opened at t closes at t plus the timeframe), oldest
     * first. The bar still forming is left out.
     * @param timeframe
     * @returns {Array<Object>}
     */
    getClosedBars(timeframe) {
        if (!this.barMap.has(timeframe) || this.barMap.get(timeframe).size === 0) {
            return [];
        }
        let now = this.clock.now();
        return this.getBars(timeframe).filter((bar) => tlUtils.getBarCloseTime(timeframe, bar.time) <= now)
            .sort((a, b) => a.time - b.time);
    }

    /**
     * The regular BarSeries of the timeframe with at least one bar, or null (a plain Map, an irregular or empty
     * series). Only such a series answers the closed-bar reads below without a copy of every bar. @private
     */
    regularSeries(timeframe) {
        let series = this.barMap.get(timeframe);
        return series instanceof BarSeries && series.isRegular() && series.size > 0 ? series : null;
    }

    /**
     * `getClosedBars(timeframe).slice(-count)` (issue #514): the newest `count` closed bars, oldest first, read by
     * walking back from now instead of copying every bar held. `count` is a whole number of 1 or more.
     * @param timeframe
     * @param {number} count
     * @returns {Array<Object>}
     */
    getClosedBarsTail(timeframe, count) {
        let series = this.regularSeries(timeframe);
        if (series === null) {
            return this.getClosedBars(timeframe).slice(-count);
        }
        let now = this.clock.now();
        return series.lastWhere(now, count, (bar) => tlUtils.getBarCloseTime(timeframe, bar.time) <= now);
    }

    /**
     * `getClosedBars(timeframe).filter((bar) => bar.time > after)` (issue #514), found by a binary search for
     * `after` instead of copying every bar held.
     * @param timeframe
     * @param {number} after
     * @param {number} [now] - the clock's now, read by the caller (default: read here); a plain Map or an irregular
     *        series reads the clock itself
     * @returns {Array<Object>}
     */
    getClosedBarsAfter(timeframe, after, now = this.clock.now()) {
        let series = this.regularSeries(timeframe);
        if (series === null) {
            return this.getClosedBars(timeframe).filter((bar) => bar.time > after);
        }
        return series.afterWhere(after, now, (bar) => tlUtils.getBarCloseTime(timeframe, bar.time) <= now);
    }

    /**
     * `candles.getAtr(getClosedBars(timeframe), atrPeriod, atrSmoothing)` (issue #514). The ATR reads the newest
     * `atrPeriod` bars and the close before them, so a whole-number period reads only that tail; any other period
     * reads every closed bar, as before.
     * @param timeframe
     * @returns {number}
     */
    getClosedAtr(timeframe) {
        let period = this.params.atrPeriod;
        let bars = Number.isInteger(period) && period >= 1 ? this.getClosedBarsTail(timeframe, period + 1) :
            this.getClosedBars(timeframe);
        return candles.getAtr(bars, period, this.params.atrSmoothing);
    }

    /**
     * Tick size of the instrument orders go to: the sizing spec's tick when there is one, else `minTickSize`.
     * @returns {number}
     */
    getTickSize() {
        let spec = null;
        try {
            spec = this.getSizingSpec();
        } catch (e) {
            spec = null;
        }
        return spec && spec.tickSize > 0 ? spec.tickSize : this.params.minTickSize;
    }

    /**
     * The zone maps of a timeframe (supply, demand, freshsupply, freshdemand), or null before it was assessed.
     * @param timeframe
     * @returns {Object|null}
     */
    getZoneMapFor(timeframe) {
        return this.zoneMap.has(timeframe) ? this.zoneMap.get(timeframe) : null;
    }

    /**
     * Variant V03 (`zoneTradeMode: 'break_retest'`, src/engine/zonebreak.js, docs/variant-zone-break.md), called by
     * determineTrades in place of the reversal rules: for each LTF zone the bar that closed last broke (a close beyond
     * its distal line) and that was fresh before that bar, queue a limit at the broken distal line in the direction
     * of the break. The curve, the trend, the decision table and the odds-enhancer minimum do not gate it; the
     * reward-to-risk filter reads the plan's own R target. StrategyEngine.decideBreakTrades decides the same brackets.
     */
    determineBreakTrades() {
        let length = tlUtils.getTimeFrameInMinutes(this.LTF) * 60 * 1000;
        let hits = zoneBreak.newBreaks(this.lastInvalidated.get(this.LTF), this.clock.now(), length);
        if (hits.length === 0) {
            return;
        }
        let market = {tick: this.getTickSize(),
            atr: candles.getAtr(this.getClosedBars(this.LTF), this.params.atrPeriod, this.params.atrSmoothing)};
        for (const hit of hits) {
            if (!zoneBreak.freshBeforeBreak(hit.zone, this.getBars(this.LTF, hit.zone[0].time, hit.time - 1),
                hit.time, this.params)) {
                this.log(`Break of ${hit.zone.zoneType} zone ${hit.key}: not fresh before the break. No trade.`);
                continue;
            }
            let order = zoneBreak.buildBreakOrder(hit, this.params, market, this.getBracketOrderBlank(),
                this.bracketOrder.BUY.status.pending, (reason) => this.logError(reason));
            if (!order) {
                continue;
            }
            let bo = order.bracketOrder;
            let rrCheck = exits.rewardRiskCheck(bo, this.params);
            if (!rrCheck.pass) {
                this.log(`Didnt place break order. R:R (${Number(rrCheck.rr).toFixed(2)}, needs ` +
                    `${rrCheck.required}) | RR was too low`);
                continue;
            }
            // The queue decides by zone pair (issue #193) and returns the uid it queued the bracket under, or null. A
            // break bracket carries no odds-enhancer score, so it is queued without one and never re-scored
            let queued = this.queueOrder(bo, order.targetZoneTimeStampMilli, order.entryZoneTimeStampMilli);
            if (queued) {
                this.reportDecision(bo, order.targetZoneTimeStampMilli, order.entryZoneTimeStampMilli, {
                    zone: hit.zone.zoneType, role: 'LTF', timeframe: this.LTF,
                    curve: this.getPlacementKey(this.curve, this.curvePlacements),
                    trend: this.getPlacementKey(this.trend, this.trends), rewardRisk: this.getBORRratio(bo),
                    oddsEnhancerScore: null, entryMode: 'limit', zoneTradeMode: 'break_retest',
                    breakRetest: order.setup}, queued);
                this.trackBreakRetest(queued, order.setup);
            }
        }
    }

    /**
     * An opening-gap setup of a CME futures run (T28a rules 5.5 and 5.6, pre-registration P11 to P14 and P22,
     * issue #458). The backtest runner calls this after every 1-minute bar when the connector offers `getGapSetup`;
     * no other connector does, so every other run is unchanged. Under `scoreMode: 'ota'` only.
     * @param {number} nowMs - the close of the 1-minute bar just replayed
     * @returns {Promise<?boolean>} null when there is nothing to do, else the event queue's result (true when the
     *          setup was handled, false when its handler failed). `gapStats` counts every setup offered, taken,
     *          refused (by reason) and failed
     */
    onMinuteClose(nowMs) {
        if (this.params.scoreMode !== 'ota' || typeof this._DataConnector.getGapSetup !== 'function') {
            return Promise.resolve(null);
        }
        let setup = this._DataConnector.getGapSetup(nowMs);
        if (!setup) {
            return Promise.resolve(null);
        }
        this.gapStats.offered++;
        if (!setup.gapDirection) {
            this.gapStats.no_gap++;
            return Promise.resolve(null);
        }
        return this.enqueueEvent('gapSetup', () => this.enterGapSetup(setup)).then((ok) => {
            if (ok === false) {
                this.gapStats.failed++;
            }
            return ok;
        });
    }

    /**
     * Rule 5.5: a gap up whose open lies inside an LTF supply zone is a sell, a gap down into demand a buy, when the
     * trade matrix allows the side and the ITF trend is not against it. Rule 5.6 and P22: the setup must score at
     * least `otaConfirmMinScore` (8) and pass the 3:1 check from the open; it is then a market order placed now,
     * after the open bar, filling at the next bar's open, whatever the score. The stop is rule 6.1's. A bracket of the
     * same zone pair already on the exchange stops it (spec section 12 item 45, through the queue's zone-pair rule).
     * @param {Object} setup - a record of cmesetups.buildSetups, in the engine's prices
     * @returns {Promise<?string>} the uid of the placed bracket, or null
     */
    async enterGapSetup(setup) {
        let tf = this.LTF;
        let curveKey = this.getPlacementKey(this.curve, this.curvePlacements);
        let trendKey = this.getPlacementKey(this.trend, this.trends);
        let cells = matrix.lookupFor(curveKey, trendKey, this.params.contextRules);
        let allowed = {SELL: cells.some((c) => c.zone === 'supply'), BUY: cells.some((c) => c.zone === 'demand')};
        let maps = this.zoneMap.get(tf);
        let found = [];
        for (let type of ['supply', 'demand']) {
            for (let zone of (maps ? maps[type].values() : [])) {
                let props = zones.getZoneProperties(zone, setup.open);
                found.push({zoneType: type, proximal: props.proximal, distal: props.distal, zone: zone});
            }
        }
        let candidate = gapCandidate(setup, {zones: found, trend: trendKey, allowed: allowed});
        if (candidate === null) {
            this.log(`Gap setup ${setup.tradeDate}: no candidate (gap ${setup.gapDirection}, trend ${trendKey})`);
            this.gapStats.refused.no_candidate++;
            return null;
        }
        let tradeOrder = this.getGapTradeOrder(candidate.zone.zone, tf, setup);
        if (tradeOrder === false) {
            this.log(`Gap setup ${setup.tradeDate}: no trade order for the zone`);
            this.gapStats.refused.no_trade_order++;
            return null;
        }
        let bracketOrder = tradeOrder.bracketOrder;
        let score = this.getBracketOrderOddsEnhancerScore(bracketOrder);
        let rrCheck = exits.rewardRiskCheck(bracketOrder, this.params);
        if (!(score >= otaParam(this.params, 'otaConfirmMinScore')) || !rrCheck.pass) {
            this.log(`Gap setup ${setup.tradeDate}: not taken (score ${score}, R:R ${rrCheck.rr})`);
            this.gapStats.refused.score_or_reward_risk++;
            return null;
        }
        let uid = this.queueOrder(bracketOrder, tradeOrder.targetZoneTimeStampMilli,
            tradeOrder.entryZoneTimeStampMilli, this.scoredZone(candidate.zone.zone, tf));
        if (!uid) {
            this.gapStats.refused.not_queued++;
            return null;
        }
        this.reportDecision(bracketOrder, tradeOrder.targetZoneTimeStampMilli, tradeOrder.entryZoneTimeStampMilli,
            {zone: candidate.zone.zoneType, role: 'LTF', timeframe: tf, curve: curveKey, trend: trendKey,
                rewardRisk: rrCheck.rr, oddsEnhancerScore: score, entryMode: 'gap', gap: setup.gapDirection,
                tradeDate: setup.tradeDate}, uid);
        // Sent now, alone: the rest of the queue keeps its usual time (the next LTF bar)
        let manager = this.tradeManager;
        let reason = manager.marketEntryRefusal(bracketOrder, this.getCurrentPrice(tf));
        manager.ordersQueue.delete(uid);
        if (reason !== null) {
            this.log(`Gap setup ${setup.tradeDate}: not placed (${reason})`);
            this.gapStats.refused.market_entry++;
            return null;
        }
        await manager.placeBracketOrder(uid, bracketOrder);
        this.gapStats.taken++;
        return uid;
    }

    /**
     * The bracket of a gap entry on `zone`: the spec plan with a market entry at the RTH open (`setup.open`), so the
     * stop (rule 6.1), the 3:1 check and the target are measured from that open. False when the zone gives no order.
     */
    getGapTradeOrder(zone, timeframe, setup) {
        let entryAndStop = tradePlan.getEntryAndStop(zone, setup.open);
        let opposingZone = this.getOpposingZone(timeframe, zone);
        if (entryAndStop.risk === 0 || !opposingZone) {
            return false;
        }
        let market = Object.assign(this.getExitMarket(zone, timeframe), {
            confirmEntry: () => ({price: setup.open, time: setup.openTime})});
        let enhancers = this.getOddEnhancers(zone, timeframe, market);
        let tradeOrder = tradePlan.buildTradeOrder(entryAndStop, opposingZone, setup.open, enhancers,
            this.getBracketOrderBlank(), this.bracketOrder.BUY.status.pending, (reason) => this.logError(reason));
        if (tradeOrder && !exits.applySpecPlan(tradeOrder.bracketOrder,
            Object.assign({}, this.params, {entryMode: 'confirmation'}), market)) {
            return false;
        }
        return tradeOrder;
    }

    determineTrades() {
        this.log(`Determining Trades`);
        if (zoneBreak.isOn(this.params)) {
            // Variant V03: break-and-retest trades replace the reversal trades; the two are never mixed in one run
            return this.determineBreakTrades();
        }

        // 'legacy' throws on an unknown curve or trend; 'spec' maps them to Wait (src/engine/matrix.js)
        if (this.params.contextRules === 'legacy') {
            if (this.curve == this.curvePlacements.UNKOWN) {
                throw new Error("Curve is not known");
            }

            if (this.trend == this.trends.UNKOWN) {
                throw new Error("Trend is not known");
            }
        }

        let tradeOrders = [], tmpTradeOrder = false;

        // The latest supply and demand on the LTF and the ITF (not only fresh ones)
        let latest = {
            supply: {LTF: this.getLatestSupplyTimeFrame(this.LTF), ITF: this.getLatestSupplyTimeFrame(this.ITF)},
            demand: {LTF: this.getLatestDemandTimeFrame(this.LTF), ITF: this.getLatestDemandTimeFrame(this.ITF)}
        };

        // Look at curve, then trend, then what type of order based on supply or demand zones (src/engine/matrix.js)
        let curveKey = this.getPlacementKey(this.curve, this.curvePlacements);
        let trendKey = this.getPlacementKey(this.trend, this.trends);
        let cells = matrix.lookupFor(curveKey, trendKey, this.params.contextRules);
        let sources = [];
        let entryZones = [];
        for (const cell of cells) {
            let timeframe = this[cell.timeframe];
            let zone = latest[cell.zone][cell.timeframe];
            if (otaZones.isOn(this.params)) {
                // `scoreMode: 'ota'` (T28d): the nearest zone, or the outermost of a stack, not the newest
                zone = this.zoneMap.has(timeframe) ? otaZones.zoneForCell(this.zoneMap.get(timeframe)[cell.zone],
                    cell.zone, this.getCurrentPrice(timeframe), this.params) : false;
            }
            if (zone && (tmpTradeOrder = this.getTradeOrder(zone, timeframe)) !== false) {
                tradeOrders.push(tmpTradeOrder);
                sources.push(cell);
                entryZones.push({zone: zone, timeframe: timeframe});
            }
        }
        for (let [i, tOrder] of tradeOrders.entries()) {

            let targetZoneTimeStampMilli = tOrder['targetZoneTimeStampMilli'];
            let entryZoneTimeStampMilli = tOrder['entryZoneTimeStampMilli'];
            let bracketOrder = tOrder['bracketOrder'];

            // Order target must have at least 3:1 Reward to Risk ratio. Spec exit rules (T23): the room to the
            // opposing zone, with Plan #2 as the explicit exception (src/engine/exits.js rewardRiskCheck)
            let rr = this.getBORRratio(bracketOrder);
            let rrCheck = this.params.exitRules === 'spec' ? exits.rewardRiskCheck(bracketOrder, this.params) :
                {rr: rr, required: this.minRewardRiskRatio, pass: rr >= this.minRewardRiskRatio};
            // Determine if the order has acceptable oddEnhancerScore, and how it is to be entered (T21)
            let oeScoreTotal = this.getBracketOrderOddsEnhancerScore(bracketOrder);
            let decision = oddsEnhancers.decide(oeScoreTotal, this.params);

            if (rrCheck.pass) {

                if (decision.accepted && decision.entryMode === 'confirmation' &&
                    this.params.exitRules !== 'spec') {
                    // `scoreMode: 'seiden'` asks for a confirmation entry at this score. The confirmation order is
                    // part of the spec exit rules (T23): under the legacy exit rules there is none, and a limit
                    // order would be the wrong entry
                    this.log(`Didnt place order. R:R (${Number(rr).toFixed(2)})| oeScore: ${oeScoreTotal}` +
                        ` | OE: ${JSON.stringify(bracketOrder.oddsEnhancer)} | Confirmation needs exitRules spec`);
                } else if (decision.accepted) {

                    let facts = {
                        zone: sources[i].zone, role: sources[i].timeframe, timeframe: this[sources[i].timeframe],
                        curve: curveKey, trend: trendKey, rewardRisk: rr, oddsEnhancerScore: oeScoreTotal,
                        entryMode: decision.entryMode,
                        zoneFeatures: this.zoneFeaturesFor(entryZones[i].zone, entryZones[i].timeframe)};
                    // Entry filters (variants, off by default) see only a bracket that passed every rule. A blocked
                    // bracket is not queued, so it replaces no queued bracket of its zone pair either
                    let filter = this.entryFilter(bracketOrder, facts.zoneFeatures);
                    if (filter !== null && filter.blocked !== null) {
                        this.reportBlocked(bracketOrder, targetZoneTimeStampMilli, entryZoneTimeStampMilli,
                            Object.assign(facts, filter));
                        this.log(`Didnt place order. ${filter.blocked}`);
                        continue;
                    }
                    if (filter !== null) {
                        Object.assign(facts, filter);
                    }
                    if (this.params.exitRules === 'legacy') {
                        this.reportDecision(bracketOrder, targetZoneTimeStampMilli, entryZoneTimeStampMilli, facts);
                        this.queueOrder(bracketOrder, targetZoneTimeStampMilli, entryZoneTimeStampMilli);
                    } else {
                        // Spec rules (issue #193): the queue decides by zone pair and may give the bracket a repeat
                        // label, so the decision is reported under the uid it was queued with, once it is queued
                        let queued = this.queueOrder(bracketOrder, targetZoneTimeStampMilli, entryZoneTimeStampMilli,
                            this.scoredZone(entryZones[i].zone, entryZones[i].timeframe));
                        if (queued) {
                            this.reportDecision(bracketOrder, targetZoneTimeStampMilli, entryZoneTimeStampMilli,
                                facts, queued);
                        }
                    }

                } else {
                    this.log(`Didnt place order. R:R (${Number(rr).toFixed(2)})| oeScore: ${oeScoreTotal}` +
                        ` | OE: ${JSON.stringify(bracketOrder.oddsEnhancer)} | Score was too low`);
                }
            } else {
                this.log(`Didnt place order. R:R (${Number(rrCheck.rr).toFixed(2)}, needs ${rrCheck.required})` +
                        `| oeScore: ${oeScoreTotal} | OE: ${JSON.stringify(bracketOrder.oddsEnhancer)}` +
                        ` | RR was too low`);
            }
        }

    }

    /**
     * The entry filters (variants, each off by default) for a bracket that passed every rule of the strategy: null
     * when none is on, else `{blocked, ...facts}` where `blocked` is the reason it may not be queued, or null. A filter
     * can only stop a bracket from being queued. The filters: the slow-trend gate (V02, src/engine/slowtrend.js) and
     * the funding-decile filter (V04, src/engine/fundingfilter.js) and the cost-aware minimum risk (V13,
     * src/engine/minriskcost.js). With several on, the first that blocks gives the reason (slow trend, then funding,
     * then minimum risk, then the meta-label) and the facts of all are kept. StrategyEngine.entryFilter applies the
     * same, except the meta-label filter (V07, src/engine/metalabel.js), which StrategyEngine refuses: it reads the
     * zone features and the run's closed trades, which only a TradingLogic backtest has.
     * @param {Object} bracketOrder
     * @param {Object|null} [zoneFeatures] - the zone features of the bracket's entry zone (V07 reads them)
     * @returns {{blocked: (string|null)}|null}
     */
    entryFilter(bracketOrder, zoneFeatures) {
        let results = [];
        if (slowTrend.isOn(this.params)) {
            let timeframes = {HTF: this.HTF, ITF: this.ITF, LTF: this.LTF};
            // Throws when no timeframe is the daily bar (the constructor and init refuse such a set already)
            slowTrend.assertSlowTrendGate(this.params, timeframes);
            results.push(slowTrend.check(this.params, bracketOrder.direction,
                this.getClosedBars(this[slowTrend.dailyRole(timeframes)]), this.clock.now()));
        }
        if (fundingFilter.isOn(this.params)) {
            // Throws when the filter was turned on after construction without a funding source
            fundingFilter.assertFundingFilter(this.params, this.fundingRows);
            results.push(fundingFilter.check(bracketOrder.direction, this.fundingRows, this.clock.now()));
        }
        if (minRiskCost.isOn(this.params)) {
            results.push(minRiskCost.filterBracket(bracketOrder, this._DataConnector.getOrderTypes(),
                this.getTickSize(), this.params));
        }
        if (metaLabel.isOn(this.params)) {
            // Throws when the filter was turned on after construction without its backtest sources
            metaLabel.assertMetaLabel(this.params, this.metaLabelTrades, this.onDecision, this.isBacktest);
            results.push(metaLabel.decide(zoneFeatures || null, this.metaLabelTrades(), this.clock.now()));
        }
        return StrategyEngine.combineFilters(results);
    }

    /**
     * The zone features (V10) of a zone for the decision record: those stored when it was detected, plus its nesting
     * in the zones the higher timeframes hold now. Null when the zone has none, and without a decision callback.
     * @returns {Object|null}
     */
    zoneFeaturesFor(zone, timeframe) {
        if (!this.onDecision || !zone.features) {
            return null;
        }
        let minutes = tlUtils.getTimeFrameInMinutes(timeframe);
        let higher = [this.HTF, this.ITF, this.LTF].filter((tf) => tlUtils.getTimeFrameInMinutes(tf) > minutes);
        return Object.assign({}, zone.features, {nested: zoneFeatures.isNested(zone,
            higher.length === 0 ? null : [].concat(...higher.map((tf) => this.getBasesTimeFrame(tf))))});
    }

    /**
     * Tell `options.onDecision` about a bracket an entry filter kept out of the queue, the first time only. The
     * record has `uid: null` (so the trade log never joins it to an order) and the bracket's uid as `blockedUid`.
     * Reporting only, like reportDecision.
     */
    reportBlocked(bracketOrder, targetZoneTimeStampMilli, entryZoneTimeStampMilli, facts) {
        if (!this.onDecision) {
            return;
        }
        let uid = this.getBOUID(bracketOrder, targetZoneTimeStampMilli, entryZoneTimeStampMilli);
        if (this.ordersQueue.has(uid) || this._blockedReported.has(uid)) {
            return;
        }
        this._blockedReported.add(uid);
        try {
            this.onDecision(Object.assign({time: this.clock.now(), uid: null, blockedUid: uid,
                direction: bracketOrder.direction, oddsEnhancer: Object.assign({}, bracketOrder.oddsEnhancer)},
            facts));
        } catch (e) {
            this.log(`onDecision callback failed`, e);
        }
    }

    /**
     * Tell `options.onDecision` (the backtest trade log) about a bracket that is about to be added to the queue
     * (not one already waiting in it). Reads only; the queue, the order and every later decision are the same with
     * or without a callback. A callback that throws is logged and ignored. Under the spec rules (issue #193) it is
     * called after the bracket was queued, with `queuedUid`, the uid the queue gave it.
     */
    reportDecision(bracketOrder, targetZoneTimeStampMilli, entryZoneTimeStampMilli, facts, queuedUid) {
        if (!this.onDecision) {
            return;
        }
        let uid = queuedUid || this.getBOUID(bracketOrder, targetZoneTimeStampMilli, entryZoneTimeStampMilli);
        if (!queuedUid && this.ordersQueue.has(uid)) {
            return;
        }
        try {
            this.onDecision(Object.assign({time: this.clock.now(), uid: uid, direction: bracketOrder.direction,
                oddsEnhancer: Object.assign({}, bracketOrder.oddsEnhancer)}, facts));
        } catch (e) {
            this.log(`onDecision callback failed`, e);
        }
    }

    /**
     * The four odds-enhancer scores of a trade entering `zone`. Under `scoringRules: 'spec'` (T21) strength and time
     * come from the measures stored on the zone when it was detected (a zone with none, such as plain bars passed
     * by a test, is measured now), and the profit zone is the reward of this trade, from the zone's own entry to the
     * nearest fresh opposing zone on the timeframe, in units of the risk, both measured from the planned entry
     * (the limit entry, and under `exitRules: 'spec'` the stop with its buffer, T23). Under `'legacy'` the zone given
     * is scored as before T21 (the caller passes the opposing zone) and the profit zone is the HTF number.
     * @param zoneLTF - the entry zone (spec) or the zone to score (legacy)
     * @param timeframe
     * @param {{tick: number, atr: number}|null} [market] - `getExitMarket(zone, timeframe)`, read by the caller that
     *        also needs it; read here when omitted under `exitRules: 'spec'`
     * @returns {{freshness: number, strength: number, time: number, profitZone: number}}
     */
    getOddEnhancers(zoneLTF, timeframe, market) {
        // Inputs are read in the same order as before T17: touches, legs out, then the HTF reward and risk
        let fresh = this.assessFreshness(zoneLTF, timeframe);
        if (this.params.scoringRules === 'legacy') {
            return oddsEnhancers.legacyGetOddEnhancers({
                touchCount: fresh.count,
                freshnessScore: fresh.score,
                legs: this.getLegsOut(zoneLTF, timeframe),
                zoneLength: zoneLTF.length,
                htfReward: this.getHTFReward(),
                htfRisk: this.getHTFRisk()
            }, this.params);
        }
        let price = this.getCurrentPrice(timeframe);
        let entryAndStop = tradePlan.getEntryAndStop(zoneLTF, price);
        let zoneMaps = this.zoneMap.get(timeframe);
        let buy = zones.isDemand(zoneLTF, price);
        let freshOpposing = zoneMaps ? (buy ? zoneMaps.freshsupply : zoneMaps.freshdemand).values() : [];
        if (market === undefined && this.params.exitRules === 'spec') {
            market = this.getExitMarket(zoneLTF, timeframe);
        }
        let planned = oddsEnhancers.plannedEntryAndStop(entryAndStop, buy, this.params, market);
        if (this.params.scoreMode === 'ota') {
            // The six enhancers of the OTA score (issue #421, src/engine/otascore.js)
            let reward = oddsEnhancers.nearestOpposingReward(planned.entry, buy, freshOpposing,
                (other) => zones.getZoneProperties(other, price).proximal);
            return otaScore.scoreSetup({
                zone: zoneLTF,
                measures: oddsEnhancers.measureZone(zoneLTF, this.getBarSource(timeframe), this.params),
                visits: fresh.count,
                tracker: this.freshnessTrackers.get(timeframe).get(zoneLTF[0].time),
                reward: reward,
                risk: Math.abs(planned.entry - planned.stop),
                buy: buy,
                curve: this.getPlacementKey(this.curve, this.curvePlacements),
                trend: this.getPlacementKey(this.trend, this.trends),
                opposing: zoneMaps ? (buy ? zoneMaps.supply : zoneMaps.demand).values() : [],
                source: this.getBarSource(timeframe)
            }, this.params);
        }
        return oddsEnhancers.scoreEntryZone({
            measures: oddsEnhancers.measureZone(zoneLTF, this.getBarSource(timeframe), this.params),
            touchCount: fresh.count,
            freshnessScore: fresh.score,
            reward: oddsEnhancers.nearestOpposingReward(planned.entry, buy, freshOpposing,
                (other) => zones.getZoneProperties(other, price).proximal),
            risk: Math.abs(planned.entry - planned.stop)
        }, this.params);
    }

    getLegsOut(zone, timeframe) {
        let lastZoneBar = zone[zone.length - 1];
        let lastZoneBarTime = lastZoneBar.time;
        let allBars = this.getBars(timeframe, lastZoneBarTime);
        return oddsEnhancers.getLegsOut(allBars, this.params.excitingBodyFraction);
    }

    getBracketOrderBlank() {
        return tradePlan.getBracketOrderBlank(this._DataConnector.getOrderTypes(), this.contractMultiple);
    }

    getBracketOrderOddsEnhancerScore(brackerOrder) {
        return oddsEnhancers.getTotalScore(brackerOrder.oddsEnhancer);
    }

    getBOUID(bracketOrder, targetZoneTimeStampMilli, entryZoneTimeStampMilli) {
        let uid = tradePlan.getBOUID(bracketOrder, targetZoneTimeStampMilli, entryZoneTimeStampMilli);
        if (uid.length + this.params.uidSuffixReserve > this.params.uidMaxLength) { // '|' + index concat
            this.log(`!!! WARNING !!! UID char length (${uid.length}) is greater than 64`)
        }
        return uid;
    }

    queueOrder(bracketOrder, targetZoneTimeStampMilli, entryZoneTimeStampMilli, scored) {
        return this.tradeManager.queueOrder(bracketOrder, targetZoneTimeStampMilli, entryZoneTimeStampMilli, scored);
    }

    /**
     * What a queued bracket's score was built on (issue #193): the entry zone's timeframe, its first bar time and
     * its visits now. Only under the spec freshness and scoring, where the score's freshness is the entry zone's
     * visit count; otherwise undefined and the bracket is not re-scored.
     * @param {Array<Object>} zone - the entry zone
     * @param timeframe
     * @returns {{timeframe: *, zoneKey: number, visits: number}|undefined}
     */
    scoredZone(zone, timeframe) {
        if (this.params.freshnessRules !== 'spec' || this.params.scoringRules !== 'spec') {
            return undefined;
        }
        return {timeframe: timeframe, zoneKey: zone[0].time, visits: this.assessFreshness(zone, timeframe).count};
    }

    /**
     * Visits to a zone the engine holds now (issue #193), by timeframe and the zone's first bar time: the count and
     * whether a visit is in progress at the newest bar. Null when the engine no longer holds that zone, for example
     * after it was invalidated (spec section 5.1). Spec freshness rules only.
     * @param timeframe
     * @param {number} zoneKey
     * @returns {{visits: number, inVisit: boolean}|null}
     */
    getZoneFreshness(timeframe, zoneKey) {
        let bases = this.baseMap.get(timeframe);
        let zone = bases ? bases.get(zoneKey) : undefined;
        if (!zone) {
            return null;
        }
        let visits = this.assessFreshness(zone, timeframe).count;
        let tracker = this.freshnessTrackers.get(timeframe).get(zone[0].time);
        return {visits: visits, inVisit: !!(tracker && tracker.inVisit)};
    }

    /**
     * Counts of the zone-pair queue rules for a backtest report (issue #193): brackets dropped for a stale score
     * (queued, and entries resting on the exchange), queued brackets replaced by a newer decision for their zone
     * pair, and decisions not queued because their pair had a bracket on the exchange.
     * @returns {{staleQueuedDropped: number, staleEntriesCancelled: number, queuedReplaced: number,
     *          pairBusySkipped: number}}
     */
    getZonePairCounts() {
        return Object.assign({}, this.tradeManager.zonePairCounts);
    }

    getQueuedOrders() {
        return this.tradeManager.getQueuedOrders();
    }

    placeQueuedBracketOrders() {
        return this.tradeManager.placeQueuedBracketOrders();
    }


    placeBracketOrder(uid, bracketOrder) {
        return this.tradeManager.placeBracketOrder(uid, bracketOrder);
    }

    getOrderPromise(order, uid, index, orderSizeUSD, reduceOnly = false) {
        return this.tradeManager.getOrderPromise(order, uid, index, orderSizeUSD, reduceOnly);
    }

    /**
     * Absolute size of the current position on the trading instrument (0 when flat or unknown)
     * @returns {number}
     */
    getPositionSize() {
        return this.tradeManager.getPositionSize();
    }

    /**
     * Signed size of the current position on the trading instrument, or null when it is unknown
     * (no position object, or a missing or non-numeric size).
     * @returns {number|null}
     */
    readPositionSize() {
        return this.tradeManager.readPositionSize();
    }

    /**
     * Ask the connector for a fresh position, when it can (used after a market close)
     * @returns {Promise<void>}
     */
    refreshPosition() {
        return this.tradeManager.refreshPosition();
    }

    /**
     * Re-read the position when the connector's cache is older than maxPositionAgeMs (issue #169)
     * @returns {Promise<void>}
     */
    refreshStalePosition() {
        return this.tradeManager.refreshStalePosition();
    }

    /**
     * Always printed, whatever the debug setting: a position may be open without protection.
     * @param message
     */
    alert(message) {
        return this.tradeManager.alert(message);
    }

    /**
     * One bracket per instrument: a new bracket may open only when no bracket is active,
     * no bracket orders are open on the exchange, and the position is flat.
     * @returns {boolean}
     */
    canOpenNewBracket() {
        return this.tradeManager.canOpenNewBracket();
    }

    releaseBracket(uid) {
        return this.tradeManager.releaseBracket(uid);
    }

    /**
     * Remember that a bracket is finished, so a late or replayed update for it never re-arms legs and its
     * signal is never queued again (interim rule, issue #121).
     * @param uid
     */
    markBracketFinished(uid) {
        return this.tradeManager.markBracketFinished(uid);
    }

    /**
     * Interim rule (issue #121): a finished bracket uid is not queued or placed again.
     * @param uid
     * @returns {boolean} true when the repeat was refused
     */
    refuseRepeat(uid) {
        return this.tradeManager.refuseRepeat(uid);
    }

    // The zone-pair queue rules (issue #193), on the TradeManager

    legacyQueueOrder(uid, bracketOrder) {
        return this.tradeManager.legacyQueueOrder(uid, bracketOrder);
    }

    zonePairOnExchange(pair) {
        return this.tradeManager.zonePairOnExchange(pair);
    }

    unusedLabel(uid) {
        return this.tradeManager.unusedLabel(uid);
    }

    rescore(uid, resting) {
        return this.tradeManager.rescore(uid, resting);
    }

    staleScoreReason(uid, resting) {
        return this.tradeManager.staleScoreReason(uid, resting);
    }

    pruneScored() {
        return this.tradeManager.pruneScored();
    }

    cancelStaleRestingEntries(bracketOrderMap) {
        return this.tradeManager.cancelStaleRestingEntries(bracketOrderMap);
    }

    /**
     * An entry fill for a finished bracket: never re-armed; any position it left open is closed.
     * @param uid
     * @param filledAmount
     * @returns {Promise<boolean>}
     */
    closeFinishedFill(uid, filledAmount) {
        return this.tradeManager.closeFinishedFill(uid, filledAmount);
    }

    /**
     * Run fn after every earlier call queued for the same uid, so arming, resizing,
     * OCO and cancel handling for one bracket never interleave.
     * @param uid
     * @param fn
     * @returns {Promise<*>}
     */
    serializeForUid(uid, fn) {
        return this.tradeManager.serializeForUid(uid, fn);
    }

    /**
     * Build the stop and target legs for a filled entry from the bracket label.
     * @param uid
     * @param entryDirection - 'buy' or 'sell' (direction of the entry order)
     * @returns {{stop: {price: number, orderType: string}, target: {price: number, orderType: string}}|false}
     */
    getProtectiveLegs(uid, entryDirection) {
        return this.tradeManager.getProtectiveLegs(uid, entryDirection);
    }

    /**
     * Place (or resize) the reduce_only stop and target for the filled part of an entry.
     * Calls for the same uid run one after another.
     * @param uid
     * @param entryDirection
     * @param filledAmount - cumulative filled amount of the entry
     * @returns {Promise<boolean>}
     */
    armProtectiveLegs(uid, entryDirection, filledAmount) {
        return this.tradeManager.armProtectiveLegs(uid, entryDirection, filledAmount);
    }

    _armProtectiveLegs(uid, entryDirection, filledAmount) {
        return this.tradeManager._armProtectiveLegs(uid, entryDirection, filledAmount);
    }

    /**
     * Cancel every order of the bracket and close the position at market.
     * Used when a filled entry cannot be protected.
     * The instrument is freed only when the close was accepted and the position then reads flat.
     * Otherwise the bracket stays active in state 'unprotected' (no new bracket can open)
     * and every poll retries the close.
     * @param uid
     * @returns {Promise<boolean>} true when the position is flat and the bracket released
     */
    flattenBracket(uid) {
        return this.tradeManager.flattenBracket(uid);
    }

    /**
     * Polling retry for a held bracket: 'unprotected' (a flatten did not complete) or
     * 'cleanup' (a finished bracket whose order cancels did not all succeed).
     * The instrument is freed only when every cancel succeeds and the position reads flat.
     * @param ab - the active bracket
     * @returns {Promise<void>}
     */
    retryUnprotected(ab) {
        return this.tradeManager.retryUnprotected(ab);
    }

    /**
     * Free a finished bracket only when its orders are all cancelled; otherwise hold it in state 'cleanup'
     * (no new bracket can open) and let the poll retry.
     * @param uid
     * @param cancelled - result of the closeBracket call
     */
    releaseOrHold(uid, cancelled) {
        return this.tradeManager.releaseOrHold(uid, cancelled);
    }

    /**
     * After an arming attempt, never leave a bracket 'working' with an open position and no legs.
     * @param uid
     * @returns {Promise<void>}
     */
    flattenIfNotArmed(uid) {
        return this.tradeManager.flattenIfNotArmed(uid);
    }

    /**
     * Polling guard for a position that no active bracket owns (a restart, a fill for a bracket whose
     * update was ignored, or a manual trade). It is adopted and protected from its open bracket orders
     * when that is unambiguous, and closed at market otherwise. It is never left waiting.
     * @param bracketOrderMap
     * @returns {Promise<void>}
     */
    reconcileOrphanPosition(bracketOrderMap) {
        return this.tradeManager.reconcileOrphanPosition(bracketOrderMap);
    }

    /**
     * React to one order update from the exchange for a bracket order.
     * An entry fill (full or partial) arms the protective legs; a filled stop or target cancels the other leg (OCO).
     * @param order
     * @returns {Promise<void>}
     */
    handleBracketOrderUpdate(order) {
        return this.tradeManager.handleBracketOrderUpdate(order);
    }

    /**
     * Polling fallback for the active bracket, for when an order update was missed.
     * @param bracketOrderMap
     * @returns {Promise<void>}
     */
    reconcileActiveBracket(bracketOrderMap, seqAtFetch = this._bracketSeq) {
        return this.tradeManager.reconcileActiveBracket(bracketOrderMap, seqAtFetch);
    }

    /**
     * Risk budget in USD: the account total times a share. The default share is `riskPct` (capped at 2%), or
     * `maxAccountRiskPercent` in legacy mode.
     */
    getMaxAccountRiskUSD(percent = this.getRiskShare()) {
        return sizing.getMaxAccountRiskUSD(this.getAccountTotalUSD(), percent);
    }

    /** 'backtest' when the engine replays history (the `backtest` constructor option), else 'live'. */
    get runMode() {
        return this.isBacktest ? 'backtest' : 'live';
    }

    /**
     * Risk limits (T24): check the kill switch and feed the current equity to the limits. Run before every event.
     * Never throws.
     */
    riskTick() {
        try {
            this.riskLimits.checkKillSwitch();
            this.tradeManager.observeRiskEquity();
        } catch (e) {
            this.logError('Risk limits check failed', e);
        }
    }

    /**
     * Equity the risk limits measure (T24): the connector's account total in the order instrument's settlement
     * currency, realised plus unrealised P&L (unlike the sizing balance, which leaves the unrealised part out).
     * With no instrument spec it reads the BTC total (spec sizing places nothing without a spec, so this only
     * matters to tests that pin the size). NaN when it is unknown: not logged in, or no total for the currency.
     * @returns {number}
     */
    getRiskEquity() {
        if (!this._DataConnector.isLoggedIn()) {
            return NaN;
        }
        if (typeof this._DataConnector.getEquitySnapshot === 'function') {
            // A connector that says what its equity is and when it last heard it (the exchange connector): an
            // equity older than maxEquityAgeMs is unknown, so every entry is refused until a fresh one arrives.
            // It is asked for the instrument's settlement currency (BTC without a spec, issue #284)
            let snapSpec = null;
            try {
                snapSpec = this.getSizingSpec();
            } catch (e) {
                return NaN;
            }
            const currency = snapSpec ? snapSpec.settlementCurrency : 'BTC';
            let snap = this._DataConnector.getEquitySnapshot(currency);
            let age = snap && Number.isFinite(snap.time) ? this.clock.now() - snap.time : Infinity;
            if (!snap || !(age <= this.params.maxEquityAgeMs) || age < -this.params.maxEquityAgeMs) {
                return NaN;
            }
            if (snap.currency !== currency) {
                // The equity is in another currency than the instrument settles in
                return NaN;
            }
            return Number.isFinite(snap.equity) ? snap.equity : NaN;
        }
        let spec = null;
        try {
            spec = this.getSizingSpec();
        } catch (e) {
            return NaN;
        }
        if (!spec || spec.settlementCurrency === 'BTC') {
            return this._DataConnector.getAccountTotalBTC();
        }
        return typeof this._DataConnector.getAccountTotal === 'function' ?
            this._DataConnector.getAccountTotal(spec.settlementCurrency) : NaN;
    }

    getRiskShare() {
        if (this.params.sizingMode !== 'legacy' && this.params.riskSizing !== undefined) {
            // V09 can size up to the hard cap: an open trade with no recorded risk counts as the most it could be
            return sizing.MAX_RISK_PCT;
        }
        return this.params.sizingMode === 'legacy' ? this.params.maxAccountRiskPercent :
            Math.min(this.params.riskPct, sizing.MAX_RISK_PCT);
    }

    /**
     * V09 (issue #104): the risk share for the next trade from params.riskSizing, read from CLOSED HTF bars and the
     * trades closed so far only. Called only when the key is set.
     * @returns {{riskPct: number, base: number, kelly: (Object|null), vol: (Object|null)}}
     */
    getRiskSizingFraction() {
        const config = riskSizing.resolveRiskSizing(this.params.riskSizing);
        return riskSizing.riskFraction({
            baseRiskPct: Math.min(this.params.riskPct, sizing.MAX_RISK_PCT), config: config,
            closedBars: config.volTarget ? this.getClosedBars(this.HTF) : [], tradeRs: this._sizingTradeRs
        });
    }

    /**
     * V09 (issue #104): remember a closed trade's R multiple for the Kelly estimate. The TradeManager calls it when a
     * bracket whose entry filled is released. Does nothing unless params.riskSizing sets kelly.
     * @param {{pnl: number, startEquity: number, riskFraction: number}} result
     */
    recordSizingTrade(result) {
        if (this.params.riskSizing === undefined || !this.params.riskSizing.kelly) {
            return;
        }
        const r = riskSizing.tradeR(result);
        if (!Number.isFinite(r)) {
            return;
        }
        const keep = riskSizing.resolveRiskSizing(this.params.riskSizing).kelly.lookbackTrades;
        this._sizingTradeRs.push(r);
        if (this._sizingTradeRs.length > keep) {
            this._sizingTradeRs.splice(0, this._sizingTradeRs.length - keep);
        }
    }

    getAccountTotalUSD() {
        let total = 0;
        if (this._DataConnector.isLoggedIn()) {
            let totalBTC = this._DataConnector.getAccountTotalBTC();
            // Convert to USD
            total = sizing.getAccountTotalUSD(totalBTC, this.toFillPrice(this.getCurrentPrice(this.LTF)));
        }
        return total;
    }

    /**
     * A price in the space orders are sized, filled and costed in. The same price unless the connector keeps two
     * (optional `toFillPrice`): the dated-futures replay shows the engine a back-adjusted series for zones and fills
     * on the held contract's own prices, and sizing, the USD value of the account and the cost filters must read the
     * contract's prices (src/backtest/datedrun.js).
     * @param {number} price - a price as the engine sees it
     * @returns {number}
     */
    toFillPrice(price) {
        return typeof this._DataConnector.toFillPrice === 'function' ? this._DataConnector.toFillPrice(price) : price;
    }

    getBracketOrderLabelAsArray(orderLabel) {
        return tradePlan.getBracketOrderLabelAsArray(orderLabel);
    }

    getOpenOrdersAsBracketOrdersMap() {
        return this.tradeManager.getOpenOrdersAsBracketOrdersMap();
    }

    handleOpenOrders() {
        return this.tradeManager.handleOpenOrders();
    }

    handleMissedEntries(bracketOrderMap) {
        return this.tradeManager.handleMissedEntries(bracketOrderMap);
    }

    cancelUnownedEntries(bracketOrderMap, seqAtFetch) {
        return this.tradeManager.cancelUnownedEntries(bracketOrderMap, seqAtFetch);
    }

    removeBrokenBracketOrders(bracketOrderMap) {
        return this.tradeManager.removeBrokenBracketOrders(bracketOrderMap);
    }

    closeBracket(stop = false, target = false, entry = false, partial = false) {
        return this.tradeManager.closeBracket(stop, target, entry, partial);
    }

    getClosePromise(label) {
        return this.tradeManager.getClosePromise(label);
    }

    updateTrailStops(bracketOrderMap) {
        return this.tradeManager.updateTrailStops(bracketOrderMap);
    }

    specUpdateStops(bracketOrderMap) {
        return this.tradeManager.specUpdateStops(bracketOrderMap);
    }

    legacyUpdateTrailStops(bracketOrderMap) {
        return this.tradeManager.legacyUpdateTrailStops(bracketOrderMap);
    }

    moveStop(uid, orderId, amount, fromStop, toStop) {
        return this.tradeManager.moveStop(uid, orderId, amount, fromStop, toStop);
    }

    technicalTrailStop(direction, sinceTime, price, tick) {
        return this.tradeManager.technicalTrailStop(direction, sinceTime, price, tick);
    }

    // Variant V08a (docs/exit-engineering.md): the structure trail and the time stop
    structureTrailStop(direction, sinceTime, tick) {
        return this.tradeManager.structureTrailStop(direction, sinceTime, tick);
    }

    timeStopDue(uid, n) {
        return this.tradeManager.timeStopDue(uid, n);
    }

    closeAtTimeStop(uid) {
        return this.tradeManager.closeAtTimeStop(uid);
    }

    settleTimeStop(ab) {
        return this.tradeManager.settleTimeStop(ab);
    }

    // Variant V08b (docs/exit-engineering.md): the partial target
    partialLabel(uid) {
        return this.tradeManager.partialLabel(uid);
    }

    sizeStep() {
        return this.tradeManager.sizeStep();
    }

    positionStillOpen() {
        return this.tradeManager.positionStillOpen();
    }

    partialLegFor(uid, legs, filledAmount) {
        return this.tradeManager.partialLegFor(uid, legs, filledAmount);
    }

    onPartialTargetFill(uid, filledAmount, complete) {
        return this.tradeManager.onPartialTargetFill(uid, filledAmount, complete);
    }

    fitStopToPosition(uid) {
        return this.tradeManager.fitStopToPosition(uid);
    }

    refitStopIfLarger(uid, stopOrder) {
        return this.tradeManager.refitStopIfLarger(uid, stopOrder);
    }

    specHandleMissedEntries(bracketOrderMap) {
        return this.tradeManager.specHandleMissedEntries(bracketOrderMap);
    }

    trackBreakRetest(uid, setup) {
        return this.tradeManager.trackBreakRetest(uid, setup);
    }

    expireBreakRetests() {
        return this.tradeManager.expireBreakRetests();
    }

    legacyHandleMissedEntries(bracketOrderMap) {
        return this.tradeManager.legacyHandleMissedEntries(bracketOrderMap);
    }

    isMarketEntry(bracketOrder) {
        return this.tradeManager.isMarketEntry(bracketOrder);
    }

    marketEntryStillValid(bracketOrder, price) {
        return this.tradeManager.marketEntryStillValid(bracketOrder, price);
    }

    marketEntryRefusal(bracketOrder, price) {
        return this.tradeManager.marketEntryRefusal(bracketOrder, price);
    }

    tickSize() {
        return this.tradeManager.tickSize();
    }

    // Risk limits (T24): the TradeManager's choke point and enforcement, delegated like the methods above

    observeRiskEquity() {
        return this.tradeManager.observeRiskEquity();
    }

    refreshRiskEquity() {
        return this.tradeManager.refreshRiskEquity();
    }

    openPositionCount() {
        return this.tradeManager.openPositionCount();
    }

    openRiskFraction() {
        return this.tradeManager.openRiskFraction();
    }

    defaultRiskShare() {
        return this.tradeManager.defaultRiskShare();
    }

    entryRiskRefusal(newRisk) {
        return this.tradeManager.entryRiskRefusal(newRisk);
    }

    logRiskRefusal(uid, reason) {
        return this.tradeManager.logRiskRefusal(uid, reason);
    }

    enforceRiskLimits() {
        return this.tradeManager.enforceRiskLimits();
    }

    recordTradeResult(uid) {
        return this.tradeManager.recordTradeResult(uid);
    }

    getBORisk(bo) {
        return tradePlan.getBORisk(bo);
    }

    getBOReward(bo) {
        return tradePlan.getBOReward(bo);
    }

    getBORRratio(bo) {
        return tradePlan.getBORRratio(bo);
    }

    getLeverage(minDefault = this.params.leverageDefaultMin, max = this.params.leverageDefaultMax) {
        let position = this._DataConnector.getPosition();
        this.log(`Position (from API): ${JSON.stringify(position)}`,);
        // _DataConnector allows 100x leverage. We are capping at 75% of current leverage allowed
        return sizing.getLeverage(position, minDefault, max, this.params);
    }

    getRiskMultiplier(oeScore = this.params.riskMultiplierDefaultOeScore, minLeverage, maxLeverage) {
        let leverage = this.getLeverage(minLeverage, maxLeverage);
        let m = sizing.getRiskMultiplier(oeScore, leverage, this.params);
        this.log(`Risk Multiplier: ${m.riskMultiplier}| oeScore: ${oeScore} | oeScorePercent: ${m.oeScorePercentage}` +
            ` | leverage: ${leverage} | maxLeverage: ${m.finalMaxLeverage}`);
        return m.riskMultiplier;
    }

    createCompleteBracketOrder(buysell, stop, entry, target, calculatedOddEnhancers) {
        return tradePlan.createCompleteBracketOrder(buysell, stop, entry, target, calculatedOddEnhancers,
            this.bracketOrder.BUY.status.pending);
    }

    /**
     * Risk in ticks. Spec mode: the stop distance over the tick size, not capped. Legacy mode: the old capped value.
     * (Tick-valued helper over the `minTickSize` and `tickValue` parameters; sizing a bracket uses the instrument
     * spec through `getBracketTradeSize`.)
     */
    getRiskInTicks(risk) {
        if (this.params.sizingMode === 'legacy') {
            return sizing.getRiskInTicks(risk, this.minTickSize, this.tickValue);
        }
        return sizing.getTickRisk(risk, this.minTickSize);
    }

    /**
     * Tick-form size: risk budget / (risk ticks x tick value), rounded down to `contractMultiple` in spec mode,
     * rounded up in legacy mode.
     */
    getTradeSize(riskInTicks) {
        if (this.params.sizingMode === 'legacy') {
            // Maximum Account Risk (in dollars) / (Trade Risk (in ticks) x Tick Value) = Trade Size
            return sizing.getTradeSize(riskInTicks, this.getMaxAccountRiskUSD(), this.tickValue,
                this.contractMultiple);
        }
        return sizing.getTickSize(riskInTicks, this.getMaxAccountRiskUSD(), this.tickValue, this.contractMultiple);
    }

    /**
     * The instrument spec for sizing: the constructor option, else the connector's `getInstrumentSpec`.
     * @param {string} [instrument] - default: the instrument orders go to
     * @returns {Object|null} normalized (sizing.normalizeSizingSpec), or null when there is none
     */
    getSizingSpec(instrument = this.getInstrumentByTimeFrame(this.LTF)) {
        let raw = this.instrumentSpec;
        if (!raw && typeof this._DataConnector.getInstrumentSpec === 'function') {
            raw = this._DataConnector.getInstrumentSpec(instrument);
        }
        return raw ? sizing.normalizeSizingSpec(raw) : null;
    }

    /**
     * Balance the risk is taken from: the connector's account total in the spec's settlement currency, without the
     * unrealised P&L of every open position. NaN when it is unknown (not logged in, or no total for that currency).
     * @returns {{equity: number, equityUsd: number}}
     */
    getSizingEquity(spec, price) {
        let total = NaN;
        if (this._DataConnector.isLoggedIn()) {
            if (spec.settlementCurrency === 'BTC') {
                total = this._DataConnector.getAccountTotalBTC();
            } else if (typeof this._DataConnector.getAccountTotal === 'function') {
                total = this._DataConnector.getAccountTotal(spec.settlementCurrency);
            }
        }
        // Every open position when the connector holds more than one (optional getPositions), else the one position
        const positions = typeof this._DataConnector.getPositions === 'function' ?
            this._DataConnector.getPositions() : this._DataConnector.getPosition();
        const equity = sizing.realisedBalance(total, positions, spec.settlementCurrency);
        return {equity: equity, equityUsd: spec.quoteSettled ? equity : equity * price};
    }

    /**
     * The size of a bracket order. Spec mode: from the stop distance and the risk budget (sizing.positionSize),
     * round down, below the minimum size no trade. Legacy mode: the pre-T18 size (backtest only).
     * @param {Object} bracketOrder
     * @returns {{size: number, reason: (string|null)}} size 0 means do not place; reason says why
     */
    getBracketTradeSize(bracketOrder) {
        const result = this.sizeBracket(bracketOrder);
        if (!(result.size > 0)) {
            this.warnNoTrade(result.reason);
        }
        return result;
    }

    /**
     * Print why no trade was sized, even with debug off, once per distinct reason (numbers ignored; at most 50
     * reasons per engine), so a bot that stops trading says so.
     * @param {string} reason
     */
    warnNoTrade(reason) {
        const key = String(reason).replace(/[-+]?\d[\d.,eE+-]*/g, '#');
        this._noTradeWarned = this._noTradeWarned || new Set();
        if (this._noTradeWarned.has(key) || this._noTradeWarned.size >= 50) {
            return;
        }
        this._noTradeWarned.add(key);
        console.warn(`[TradingLogic.js] WARN no trade sized: ${reason}`);
    }

    sizeBracket(bracketOrder) {
        const p = this.params;
        try {
            sizing.validateSizingMode(p, this.runMode);
        } catch (e) {
            return {size: 0, reason: e.message};
        }
        const risk = this.getBORisk(bracketOrder);
        if (p.sizingMode === 'legacy') {
            const size = sizing.legacyBracketSize({
                risk: risk, maxAccountRiskUSD: this.getMaxAccountRiskUSD(),
                oeScore: this.getBracketOrderOddsEnhancerScore(bracketOrder),
                position: this._DataConnector.getPosition(), params: p
            });
            this.log(`Legacy sizing | Size: ${size}`);
            return {size: size, reason: null};
        }
        let spec;
        try {
            spec = this.getSizingSpec();
        } catch (e) {
            return {size: 0, reason: e.message};
        }
        if (!spec) {
            return {size: 0, reason: 'no instrument spec for sizing'};
        }
        const price = this.toFillPrice(this.getCurrentPrice(this.LTF));
        const {equity, equityUsd} = this.getSizingEquity(spec, price);
        let sizeParams = p;
        if (p.riskSizing !== undefined) {
            // V09: the risk share from the volatility target and the Kelly estimate, never above the hard cap
            const v = this.getRiskSizingFraction();
            sizeParams = Object.assign({}, p, {riskPct: v.riskPct});
            this.log(`Risk sizing | Risk share: ${v.riskPct} | Base: ${v.base}` +
                (v.kelly ? ` | Kelly: ${v.kelly.riskPct} from ${v.kelly.trades} trades` : '') +
                (v.vol ? ` | Vol scale: ${v.vol.scale} (ready: ${v.vol.ready})` : ''));
        }
        const r = sizing.positionSize({
            spec: spec, entry: this.toFillPrice(bracketOrder.entry.price),
            stop: this.toFillPrice(bracketOrder.stop.price), equity: equity,
            equityUsd: equityUsd, params: sizeParams
        });
        this.log(`Sizing | Size: ${r.size} | Risk: ${r.riskAmount} | Loss at stop: ${r.lossAtStop}` +
            ` | Notional USD: ${r.notionalUsd} | Leverage: ${r.leverage} | Capped: ${r.capped}` +
            (r.reason ? ` | Skipped: ${r.reason}` : ''));
        // The loss at the stop as a share of equity, for the open-risk limit (T24). lossAtStop is in the same money
        // as equity (coin, inverse form) or equityUsd (tick form).
        const base = spec.inverse ? equity : equityUsd;
        return {size: r.size, reason: r.reason, riskFraction: r.size > 0 && base > 0 ? r.lossAtStop / base : NaN};
    }

    async handleOrderUpdates(orders) {

        // Bracket legs: entry fills arm the reduce_only stop and target; a filled leg cancels the other (OCO)
        let updates = Array.isArray(orders) ? orders : (orders ? [orders] : []);
        for (const order of updates) {
            await this.handleBracketOrderUpdate(order)
                .catch((error) => {
                    this.log(`Error Handling Bracket Order Update`, error);
                });
        }

        await this.handleOpenOrders();

        //TODO: Do we need to do this (below VVV)

        /*
        for (let index in orders) {
            let order = orders[index];
            let orderLabel = order['label'];
            let orderState = order['order_state'];
            let closedOrderStates = ["filled", "rejected", "cancelled"];
            let orderLabelArray = orderLabel.split('|');
            let orderType = orderLabelArray.pop();
            let uid = orderLabelArray.join('|');
            //let exitTypes = ['stop', 'target'];
            let stop = uid + '|stop';
            let target = uid + '|target';
            let entry = uid + '|entry';

            //this.log(`Order Sub. Label: ${orderLabel} | Type: ${orderType}`, order);

            // Add open Orders to Orders Map for tracking to not duplicate placing orders
            /*
            // Not needed because we handle open orders frequently
            if (!closedOrderStates.includes(orderState)) {
                let bracketOrder;
                if (!this.orders.has(uid)) {
                    this.log(`Found Open Order: ${uid}`);
                    this.orders.set(uid, order); // Just placing an order here so that it tracks something is already placed
                }
            }

             */

        /*

            // TODO: Handle partially filled entries by fixing the stop and target trades size to match


            // If order type is not entry OR order type is not filled then cancel the other tied (bracket) orders that are in closed order states/statuses
            if (orderType && (orderType.indexOf("entry") === -1 || orderState.indexOf('filled') === -1) && closedOrderStates.includes(orderState)) {
                this.log(`${orderType} Order ${orderState} | Canceling Bracket Orders`);
                await this._DataConnector.cancelByLabel(stop);
                await this._DataConnector.cancelByLabel(target);
                await this._DataConnector.cancelByLabel(entry);
            }


            /*

            // If an exit order type gets filled, cancelled or rejected than close the other exits
            if (exitTypes.includes(orderType)) {
                // Cancel all other exits with same label
                if (closedOrderStates.includes(orderState)) {

                    if(orderType !== 'entry' || orderState.indexOf('filled')=== -1){

                    }

                    this.log(`${orderType} Order Closed | Canceling Bracket Orders`);
                    this._DataConnector.cancelByLabel(stop);
                    this._DataConnector.cancelByLabel(target);
                }
            } else if (orderType === 'entry') {
                // If entry gets canclled or rejected then close the other exits
                // this.log(`Canceling Bracket Orders Labeled: ${orderLabel}`);
                closedOrderStates = ["rejected", "cancelled"];
                if (closedOrderStates.includes(orderState)) {
                    this.log(`${orderType} Order Closed | Canceling Bracket Orders`);

                    this._DataConnector.cancelByLabel(stop);
                    this._DataConnector.cancelByLabel(target)
                }
            }


        }

         */
    }

    /**
     * Print an error line whether or not debug is on, with the error's stack (or message) when one is given.
     * Never throws, so the event queue runner cannot die while logging.
     * @param message
     * @param [error]
     */
    logError(message, error) {
        let line = `[TradingLogic.js] ERROR ${message}`;
        if (arguments.length > 1) {
            let detail;
            try {
                detail = (error && (error.stack || error.message)) || String(error);
            } catch (e) {
                detail = '(the error could not be printed)';
            }
            line += `: ${detail}`;
        }
        try {
            console.error(line);
        } catch (e) {
            // Nothing else can report it
        }
    }

    /**
     * Send message to console using utils function prefixed with the income level
     * @param message
     * @param variable
     */
    log(message, variable = false) {
        if(this._debug) {
            let fileName = `[TradingLogic.js]`;
            if (this.getIncomeLevel() !== false) {
                fileName += ` (${this.getIncomeLevel()})`;
            }
            tlUtils.log(fileName, message, variable, '#FFDF00');
        }
    }
}

// Fields that were plain numbers on TradingLogic before task T17. Each now reads and writes the same key of
// `this.params`, so `tl.minTickSize = x` and `tl.params.minTickSize = x` are the same change.
const PARAM_FIELDS = [
    'minRewardRiskRatio', 'minRiskMultiplier', 'tickValue', 'minTickSize', 'contractMultiple', 'minOddsEnhancerScore',
    'minLeverage', 'maxLeverage', 'riskPct', 'sizingMode', 'maxAPIBarInterval', 'bracketReleaseGraceMs',
    'finishedUidsLimit', 'maxEventQueueLength', 'maxEventDurationMs'
];
for (const name of PARAM_FIELDS) {
    Object.defineProperty(TradingLogic.prototype, name, {
        get() {
            return this.params[name];
        },
        set(value) {
            this.params[name] = value;
        },
        enumerable: true,
        configurable: true
    });
}
TradingLogic.PARAM_FIELDS = PARAM_FIELDS;

// Order-side state now lives on the TradeManager. TradingLogic exposes it under the old names, reading and writing
// the TradeManager's fields, so there is one copy of each.
// The connector is the TradeManager's broker: one object, so replacing tl._DataConnector moves the order side
// too, as it did when the order code read this._DataConnector on every call.
Object.defineProperty(TradingLogic.prototype, '_DataConnector', {
    get() {
        return this.tradeManager.broker;
    },
    set(value) {
        this.tradeManager.broker = value;
    },
    enumerable: true,
    configurable: true
});

for (const name of TradeManager.STATE_FIELDS) {
    Object.defineProperty(TradingLogic.prototype, name, {
        get() {
            return this.tradeManager[name];
        },
        set(value) {
            this.tradeManager[name] = value;
        },
        enumerable: true,
        configurable: true
    });
}

module.exports = TradingLogic;