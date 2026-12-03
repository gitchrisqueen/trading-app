/*
* Copyright (c) 2020. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
*/

const {AsyncLocalStorage} = require('async_hooks');
const tlUtils = require('./utils');
const chartHelper = require('./charthelper');
const ch = new chartHelper();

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
     * @param {number} [options.maxEventQueueLength] - a warning prints when more events than this are waiting
     * @param {number} [options.maxEventDurationMs] - an error line prints at each multiple of this (real time,
     *        default 60000) while one event handler is still running
     */
    constructor(dataConnector, debug = false, options = {}) {
        this._debug = debug;
        this.testRan = false;

        this.scriptName = '';
        this._DataConnector = dataConnector;

        let clock = (options && options.clock) || WALL_CLOCK;
        if (typeof clock.now !== 'function') {
            throw new TypeError('TradingLogic: options.clock must have a now() method');
        }
        this.clock = clock;

        // Serial event queue: every external event (bar, order update, start-up step) runs one at a time,
        // in arrival order. See enqueueEvent().
        this._eventQueue = [];
        this._eventRunning = false;
        this._eventRunningType = null;
        this._idleWaiters = [];
        this._eventContext = new AsyncLocalStorage();
        this.maxEventQueueLength = (options && options.maxEventQueueLength > 0) ? options.maxEventQueueLength : 100;
        // An error line prints every maxEventDurationMs (real time) while one handler is still running
        this.maxEventDurationMs = (options && options.maxEventDurationMs > 0) ? options.maxEventDurationMs : 60000;
        this._eventQueueWarned = false;

        this.lastAssessmentTime = this.clock.now();

        this.incomeLevels = {
            intraday: "Intra-Day",
            hourly: "Hourly",
            daily: "Daily",
            weekly: "Weekly",
            monthly: "Monthly"
        };

        this.htfReward = 1;
        this.htfRisk = 11;
        this.minRewardRiskRatio = 3;

        this.barMap = new Map();
        this.baseMap = new Map();
        this.zoneMap = new Map();

        this.maxAPIBarInterval = 5000; // TODO: Determine best number of bars to retrieve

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

        this.minRiskMultiplier = 1;
        this.tickValue = 10; // USD
        this.minTickSize = .5; // USD
        this.contractMultiple = 10;
        this.minOddsEnhancerScore = 7; // TODO: Keep stats and pick the lowest score with the highest win %. NOTE: Setting to 5 to see if we only take halfway good trades (Max OEScore is 10)
        this.minLeverage = 0;
        this.maxLeverage = 100;

        this.bracketOrder = this.getBracketOrderBlank();
        this.orders = new Map();
        this.ordersQueue = new Map();

        // Bracket safety (one bracket per instrument):
        // activeBracket is the bracket this process placed and still owns, or null.
        // _bracketSeq changes whenever activeBracket is reserved or its entry placement completes,
        // so a poll that started before the change never clears the lock.
        // _arming holds the per-uid promise chain that places or resizes the protective legs.
        this.activeBracket = null;
        this._bracketSeq = 0;
        this._arming = new Map();
        this._armedAmounts = new Map();
        this.bracketReleaseGraceMs = 15000;
        // Uids of brackets this process has finished. A late or replayed update for one of them is ignored.
        this._finishedUids = new Set();
        this.finishedUidsLimit = 200;
        // False while the last open-orders fetch failed: the book is unknown, so no new bracket may open
        this._ordersKnown = true;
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
        this.incomeLevel = incomeLevel;
        switch (incomeLevel) {
            case this.incomeLevels.intraday:
                //  <---- Intraday Income ---->
                this.HTF = 30; // in minutes
                this.ITF = 5; // in minutes
                this.LTF = 1; // in minutes
                break;
            case this.incomeLevels.hourly:
                //  <---- Hourly Income ---->
                this.HTF = 60; // in minutes
                this.ITF = 15; // in minutes
                this.LTF = 5; // in minutes
                break;
            default:
            case this.incomeLevels.daily:
                //  <---- Daily Income ---->
                this.HTF = '1D'; // in minutes
                this.ITF = 180; // in minutes
                this.LTF = 60; // in minutes
                break;

            /*
            // Cant currently do anything larger than 1 day on _DataConnector
         case this.incomeLevels.weekly:
             //  <---- Weekly Income ---->
             this.HTF = '1W'; // in minutes
             this.ITF = '1D'; // in minutes
             this.LTF = '60'; // in minutes
             break;
         case this.incomeLevels.monthly:
             //  <---- Monthly Income ---->
             this.HTF = '1M'; // in minutes
             this.ITF = '1W'; // in minutes
             this.LTF = '1D'; // in minutes
             break;


             */


        }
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
     * Initiate all the asynchronous methods that need to run for this instance
     * @returns {Promise<void>}
     */
    async init() {
        this.log('Started');
        await this._DataConnector.init();

        // Determine the Dated Contract that is most liquid (highest volume [more important] and open interest)
        let mostLiquidInstrument = this.getMostLiquidInstrument();

        // Put the instruments in to the map for later use. HTF and ITF use perpetual. LTF uses the most liquid instrument
        this.insturmentTimeframeMap = new Map();
        this.insturmentTimeframeMap.set(this.HTF, 'BTC-PERPETUAL');
        this.insturmentTimeframeMap.set(this.ITF, 'BTC-PERPETUAL');
        this.insturmentTimeframeMap.set(this.LTF, mostLiquidInstrument);

        // Setup the subscriptions for the instrument we will be executing trades on
        await this._DataConnector.setupPositionSubscriptions(mostLiquidInstrument);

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
                this.barMap.set(timeframe, new Map());
                await this.getAPIBars(timeframe);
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
            try {
                await this._eventContext.run(true, () => event.handler());
            } catch (error) {
                ok = false;
                this.logError(`Event ${event.type} failed`, error);
            } finally {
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
        let zoneProperties = ch.getZoneProperties(zone, this.getCurrentPrice(timeframe));
        zoneProperties['isFresh'] = this.isFreshZone(zone, timeframe);
        return zoneProperties;
    }

    /**
     * Return an object array with indexes (supply, demand, freshsupply, freshdemand) that each hold a Map of zones with the zone's first bar time as the key
     * @returns {{freshdemand: Map<any, any>, freshsupply: Map<any, any>, supply: Map<any, any>, demand: Map<any, any>}}
     */
    getZoneTypes() {
        return {
            supply: new Map(),
            demand: new Map(),
            freshsupply: new Map(),
            freshdemand: new Map()
        };
    }

    /**
     * Call getOpenOrdersAsBracketOrdersMap() to map open orders placed on the market and mapped as brackets (Set, Entry, Target)
     * @returns {Promise<void>}
     */
    async trackAllOpenOrders() {
        let orders = await this.getOpenOrdersAsBracketOrdersMap();
        this._ordersKnown = orders !== null;
        this.orders = orders !== null ? orders : (this.orders || new Map());
        this.log(`Total Open Bracket Orders: ${this.orders.size}`);
        let totalOrders = 0;
        for (const uid of this.orders.keys()) {
            totalOrders += this.orders.get(uid).size;
        }
        this.log(`Total Open Orders: ${totalOrders}`);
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

        //this.log(`Bases Found: ${bases.length}`);
        // this.log(`ZoneMap:`,this.zoneMap);

        // Discover each zone (Direction doesnt matter because we map on first base time and sort latter when needed
        for (const base of bases) {
            //this.log(`Base:`,base);

            let baseTime = base[0].time;

            // Find fresh zone
            let isFresh = false;

            isFresh = this.isFreshZone(base, timeframe);

            // Remove previous zone mapping
            //this.zoneMap.get(timeframe).supply.delete(baseTime);
            //this.zoneMap.get(timeframe).demand.delete(baseTime);
            //this.zoneMap.get(timeframe).freshdemand.delete(baseTime);
            //this.zoneMap.get(timeframe).freshsupply.delete(baseTime);

            if (ch.isSupply(base, currentPrice) === true) {
                //this.log(`Found Supply`);

                this.zoneMap.get(timeframe).supply.set(baseTime, base);
                //this.zoneMap.get(timeframe).demand.delete(baseTime);
                if (isFresh) {
                    //this.log(`Fresh Supply`);
                    this.zoneMap.get(timeframe).freshsupply.set(baseTime, base);
                } else {
                    //this.zoneMap.get(timeframe).freshsupply.delete(baseTime);
                }
            } else if (ch.isDemand(base, currentPrice) === true) {
                //this.log(`Found Demand`);

                this.zoneMap.get(timeframe).demand.set(baseTime, base);
                //this.zoneMap.get(timeframe).supply.delete(baseTime);
                if (isFresh) {
                    //this.log(`Fresh Demand`);
                    this.zoneMap.get(timeframe).freshdemand.set(baseTime, base);
                } else {
                    //this.zoneMap.get(timeframe).freshdemand.delete(baseTime);
                }
            }
        }
    }

    /**
     *
     * @param timeframe
     */
    updateBaseMap(timeframe) {
        //Dont delete bases. They dont change. Just update since last bar time
        //this.log(`Updating BaseMap for Timeframe: ${timeframe}`);
        let merged;
        if (this.baseMap.has(timeframe)) {

            let currentBaseMap = this.baseMap.get(timeframe);
            // Keys are the first bar time of each base. Compare as numbers, not as strings.
            // An empty map gives undefined, and getBarsMapped then starts from the first bar.
            let lastBaseTime = Array.from(currentBaseMap.keys()).sort((a, b) => a - b).pop();

            // Get bars from the first bar of the newest base to now. Starting there re-finds that base,
            // which is still forming when no exciting bar has closed it yet, and the merge below
            // replaces it under the same key with its latest length.
            let bars = this.getBarsMapped(timeframe, lastBaseTime);
            //this.log(`Bars Count: ${bars.size}`);

            let newBaseMap = ch.discoverBasesFromBars(bars);
            merged = new Map([...currentBaseMap, ...newBaseMap]);
        } else {
            let bars = this.getBarsMapped(timeframe);
            //this.log(`Bars Count: ${bars.size}`);
            merged = ch.discoverBasesFromBars(bars);
        }

        this.baseMap.set(timeframe, merged);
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
        from = Math.min(Math.max(from, this.getFirstBar(timeframe).time), now);
        to = Math.min(Math.min(to, this.getLastBar(timeframe).time), now);

        let bars = this.barMap.get(timeframe);
        //this.log(`barMap(${timeframe}) has (${bars.size}) bars.`);

        return new Map([...bars.entries()].sort().filter(([, v]) => (from <= v.time && v.time <= to)));
    }

    async getAPIBars(timeframe, from = false, to = false) {

        this.log(`Getting API Bars for Timeframe: ${timeframe}`);
        let timeFrameInMinutes = tlUtils.getTimeFrameInMinutes(timeframe); // Minute(s)
        let timeFrameMinuteMultiplier = 1;

        // TODO: Need to adjust for higher timeframes ???
        // Multiply/Divide by the delta of the next level

        //let divisor = 1;
        switch (timeframe) {
            case this.HTF:
                //divisor = this.div_mod(this.getTimeFrameInMinutes(this.HTF),this.getTimeFrameInMinutes(this.ITF))[0];
                timeFrameMinuteMultiplier = (60 * 24 * 31 * 3); // 3 months
                break;
            case this.ITF:
                //divisor = this.div_mod(this.getTimeFrameInMinutes(this.ITF),this.getTimeFrameInMinutes(this.LTF))[0];
                timeFrameMinuteMultiplier = (60 * 24 * 31); // 31 days (1 month)
                break;
            case this.LTF:
                timeFrameMinuteMultiplier = (60 * 24 * 3); // 3 days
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
     * Drop the oldest bar of the timeframe, so one new bar replaces one old bar and the map keeps the
     * size it was loaded with. A bar is kept when a known base still needs it: freshness counts touches
     * on every bar after a base, and updateBaseMap restarts from the first bar of the newest base.
     * Zones never expire, so while one is older than the loaded window the map grows past it.
     * @param timeframe
     * @returns {boolean} true when a bar was removed
     */
    removeFirstBarFromMap(timeframe) {
        let barsMapped = this.barMap.get(timeframe);
        let firstTime = Infinity;
        for (const time of barsMapped.keys()) {
            firstTime = Math.min(firstTime, time);
        }

        let oldestBaseTime = Infinity;
        if (this.baseMap.has(timeframe)) {
            for (const baseTime of this.baseMap.get(timeframe).keys()) {
                oldestBaseTime = Math.min(oldestBaseTime, baseTime);
            }
        }

        if (firstTime >= oldestBaseTime) {
            this.log(`Bar map for timeframe ${timeframe} not trimmed: a known zone starts at its oldest bar. ` +
                `Bars held: ${barsMapped.size}`);
            return false;
        }
        //this.log(`Removing Bar: ${firstTime}`);
        return barsMapped.delete(firstTime);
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
                // If we add a bar then remove a bar
                this.removeFirstBarFromMap(timeframe);
            }
            return newBarAdded;
        }
    }

    getZoneTouchCount(zone, timeframe) {
        let lastZoneBar = zone[zone.length - 1];
        let lastZoneBarTime = lastZoneBar.time;
        let zoneMin = ch.getMinBaseLow(zone);
        let zoneMax = ch.getMaxBaseHigh(zone);
        let searchBars = this.getBarsMapped(timeframe, lastZoneBarTime);

        let inside;
        let currentInside;
        let currentAbove;
        let currentBelow;
        let crosses = 0;
        let processFirstBar = true;

        for (const [, bar] of searchBars) {
            currentAbove = Math.max(bar.open, bar.close, bar.low, bar.high) > zoneMax;
            currentBelow = Math.min(bar.open, bar.close, bar.low, bar.high) < zoneMin;
            currentInside = !currentAbove && !currentBelow;
            if (processFirstBar) {
                inside = currentInside;
                processFirstBar = false;
            }

            if (currentInside !== inside) {
                crosses++;
            }

            inside = currentInside;
        }

        return crosses;
    }

    isFreshZone(zone, timeframe) {
        let crosses = this.getZoneTouchCount(zone, timeframe);
        //this.log(`Crosses: ${crosses}`);

        let isFresh = true;
        if (crosses > 1) {
            isFresh = false;
        }
        return isFresh;
    }

    determineCurve() {

        let freshSupply = this.getFreshSupplyTimeFrame(this.HTF);
        if (!freshSupply) {
            freshSupply = this.getLatestSupplyTimeFrame(this.HTF);
        }

        let freshDemand = this.getFreshDemandTimeFrame(this.HTF);
        if (!freshDemand) {
            freshDemand = this.getLatestDemandTimeFrame(this.HTF);
        }


        if (freshSupply !== false && freshDemand !== false) {
            let freshSupplyZoneProperties = ch.getZoneProperties(freshSupply, this.getCurrentPrice(this.HTF));
            let supplyProximal = freshSupplyZoneProperties['proximal'];
            let supplyDistal = freshSupplyZoneProperties['distal'];
            let freshDemandZoneProperties = ch.getZoneProperties(freshDemand, this.getCurrentPrice(this.HTF));
            let demandProximal = freshDemandZoneProperties['proximal'];
            let demandDistal = freshDemandZoneProperties['distal'];
            this.htfReward = Math.abs(supplyProximal - demandProximal);
            let htfDelta = this.getHTFReward() / 3;
            let equHigh = supplyProximal - htfDelta;
            let equLow = demandProximal + htfDelta;
            //let htfFrom = Math.min(freshSupply[0].time, freshDemand[0].time);
            //let htfTo = Math.max(freshSupply[freshSupply.length - 1].time, freshDemand[freshDemand.length - 1].time);

            // Determine Risk - whatever zone is oldest there diff (proximal-distal) = risk
            if (ch.getZoneTimeStampMilli(freshSupply) < ch.getZoneTimeStampMilli(freshDemand)) {
                this.htfRisk = Math.abs(supplyDistal - supplyProximal);
            } else {
                this.htfRisk = Math.abs(demandDistal - demandProximal);
            }

            let priceArray = [
                {type: 'currentPrice', price: this.getCurrentPrice(this.HTF)},
                {type: 'supplyProx', price: supplyProximal},
                {type: 'equLow', price: equLow},
                {type: 'equHigh', price: equHigh},
                {type: 'demandProx', price: demandProximal}
            ];
            let priceArraySorted = priceArray.sort((a, b) => (a.price < b.price) ? 1 : -1);
            let curvePlacementIndex = priceArraySorted.findIndex(item => item.type == "currentPrice");

            //this.log(`[Chart] Price Array Sorted`);
            //this.log(priceArraySorted);
            //this.log(`[Chart] Placement: ${placement}`);
            //this.log(priceArraySorted);

            switch (curvePlacementIndex) {
                case 1:
                    this.curve = this.curvePlacements.HIGH;
                    break;
                default:
                // Equilibrium is the default if we cant determine a curve
                case 2:
                    this.curve = this.curvePlacements.EQUAL;
                    break;
                case 3:
                    this.curve = this.curvePlacements.LOW;
                    break;
            }
        } else {
            this.log(`Cant determine curve without both supply and demand. Setting to EQUAL`);
            this.curve = this.curvePlacements.EQUAL;
        }
    }

    // noinspection DuplicatedCode
    getLatestSupplyTimeFrame(timeframe) {
        // Note: This is correctly sorting from newest to oldest
        if (!this.zoneMap.has(timeframe)) {
            return false;
        }
        let mapDesc = new Map([...this.zoneMap.get(timeframe).supply.entries()].sort());
        let supplyDesc = Array.from(mapDesc.values());
        let supply = supplyDesc.pop();
        return (supply) ? supply : false;
    }

    // noinspection DuplicatedCode
    getFreshSupplyTimeFrame(timeframe) {
        if (!this.zoneMap.has(timeframe)) {
            return false;
        }
        // Note: This is correctly sorting from newest to oldest
        let mapDesc = new Map([...this.zoneMap.get(timeframe).freshsupply.entries()].sort());
        let supplyDesc = Array.from(mapDesc.values());
        let freshSupply = supplyDesc.pop();
        return (freshSupply) ? freshSupply : false;
    }

    // noinspection DuplicatedCode
    getLatestDemandTimeFrame(timeframe) {
        if (!this.zoneMap.has(timeframe)) {
            return false;
        }
        // Note: This is correctly sorting from newest to oldest
        let mapDesc = new Map([...this.zoneMap.get(timeframe).demand.entries()].sort());
        let demandDesc = Array.from(mapDesc.values());
        let demand = demandDesc.pop();
        return (demand) ? demand : false;
    }

    // noinspection DuplicatedCode
    getFreshDemandTimeFrame(timeframe) {
        if (!this.zoneMap.has(timeframe)) {
            return false;
        }
        // Note: This is correctly sorting from newest to oldest
        let mapDesc = new Map([...this.zoneMap.get(timeframe).freshdemand.entries()].sort());
        let demandDesc = Array.from(mapDesc.values());
        let freshDemand = demandDesc.pop();
        return (freshDemand) ? freshDemand : false;

    }

    getOpposingZone(timeframe, zone) {
        if (ch.isDemand(zone, this.getCurrentPrice(timeframe))) {
            return this.getOpposingSupplyZone(timeframe, zone);
        } else {
            return this.getOpposingDemandZone(timeframe, zone);
        }
    }

    // noinspection DuplicatedCode
    getOpposingDemandZone(timeframe, supplyZone) {
        let zoneFirstTime = supplyZone[0].time;
        if (!this.zoneMap.has(timeframe)) {
            return false;
        }
        let mapDesc = new Map([...this.zoneMap.get(timeframe).demand.entries()].sort());
        let demandDesc = Array.from(mapDesc.values());
        let demand = false;
        if (demandDesc.length > 0) {
            do {
                demand = demandDesc.pop();
            } while (demandDesc.length > 0 && demand[0].time >= zoneFirstTime);
            //this.log(`Opposing Demand: ${zoneFirstTime}`, demand);
        }
        return demand;
    }

    // noinspection DuplicatedCode
    getOpposingSupplyZone(timeframe, demandZone) {
        let zoneFirstTime = demandZone[0].time;
        if (!this.zoneMap.has(timeframe)) {
            return false;
        }
        let mapDesc = new Map([...this.zoneMap.get(timeframe).supply.entries()].sort());
        let supplyDesc = Array.from(mapDesc.values());
        let supply = false;
        if (supplyDesc.length > 0) {
            do {
                supply = supplyDesc.pop();
            } while (supplyDesc.length > 0 && supply[0].time >= zoneFirstTime);
            //this.log(`Opposing Supply: ${zoneFirstTime}`, supply);
        }
        return supply;

    }

    getInstrumentByTimeFrame(timeframe) {
        return (this.insturmentTimeframeMap.has(timeframe)) ? this.insturmentTimeframeMap.get(timeframe) : 'BTC-PERPETUAL';
    }

    determineTrend() {
        let pivotSize = (tlUtils.getTimeFrameInMinutes(this.HTF) / tlUtils.getTimeFrameInMinutes(this.ITF)) - 1;
        //this.log(`Pivot Size: ${pivotSize}`);
        // Find 2 pivot highs and 2 pivot lows
        let pivotHighs = [];
        let pivotLows = [];
        let barRange = [];
        let barRangeMaxLength = (pivotSize * 2) + 1;
        let barMidRangeIndex = pivotSize;

        let allBars = this.getBars(this.ITF);

        for (let i = 0; i < allBars.length; i++) {
            let rBar = allBars[allBars.length - 1 - i];
            //this.log(`RBar :`,rBar);
            barRange.unshift(rBar);
            if (barRange.length > barRangeMaxLength) {
                barRange.pop();
            }

            if (barRange.length === barRangeMaxLength) {

                //this.log(`Bar Range Length: ${barRange.length}`);
                //this.log(`Bar Mid Range Index: ${barMidRangeIndex}`);
                //this.log(`Bar Range :`);
                //this.log(barRange);

                // Is Pivot High
                let barRangeHigh = ch.getMaxBaseHigh(barRange);
                if (barRangeHigh === barRange[barMidRangeIndex].high && pivotHighs.length < 2) {
                    //this.log('Found Pivot High');
                    pivotHighs.unshift(barRange[barMidRangeIndex]);
                }
                // Is Pivot Low
                let barRangeLow = ch.getMinBaseLow(barRange);
                if (barRangeLow === barRange[barMidRangeIndex].low && pivotLows.length < 2) {
                    //this.log('Found Pivot Low');
                    pivotLows.unshift(barRange[barMidRangeIndex]);
                }
            }

            if (pivotHighs.length >= 2 && pivotLows.length >= 2) {
                break;
            }
        }

        // If we have 2 pivot highs and 2 pivot lows access the trend
        if (pivotHighs.length >= 2 && pivotLows.length >= 2) {
            let HL = pivotLows[0].low < pivotLows[1].low;
            let HH = pivotHighs[0].high < pivotHighs[1].high;
            let LL = pivotLows[0].low > pivotLows[1].low;
            let LH = pivotHighs[0].high > pivotHighs[1].high;
            this.log(`HL = ${HL} | HH = ${HH} | LL = ${LL} | LH = ${LH}`);

            this.trend = this.trends.SIDEWAYS;
            if (HL) {
                if (HH) {
                    this.trend = this.trends.STRONGUP;
                } else {
                    this.trend = this.trends.UP;
                }
                if (LH) {
                    this.trend = this.trends.SIDEWAYS;
                }
            }
            if (LH) {
                if (LL) {
                    this.trend = this.trends.STRONGDOWN;
                } else {
                    this.trend = this.trends.DOWN;
                }
                if (HL) {
                    this.trend = this.trends.SIDEWAYS;
                }
            }
        }
    }

    getTradeOrder(zone, timeframe) {
        let tradeOrder = false;
        let zoneProperties = ch.getZoneProperties(zone, this.getCurrentPrice((timeframe)));
        let entryZoneTimeStampMilli = ch.getZoneTimeStampMilli(zone);
        let stop = zoneProperties['distal'];
        let entry = zoneProperties['proximal'];
        let risk = Math.abs(entry - stop);
        if (risk !== 0) {
            let opposingZone = this.getOpposingZone(timeframe, zone);
            if (opposingZone) {
                let opposingZoneProperties = ch.getZoneProperties(opposingZone, this.getCurrentPrice((timeframe)));
                let target = opposingZoneProperties['proximal'];
                let targetZoneTimeStampMilli = ch.getZoneTimeStampMilli(opposingZone);
                let calculatedOddEnhancers = this.getOddEnhancers(opposingZone, timeframe); // TODO: Should this be on the opposing zone or the target entry zone
                tradeOrder = {
                    'entryZoneTimeStampMilli': entryZoneTimeStampMilli,
                    'targetZoneTimeStampMilli': targetZoneTimeStampMilli
                };
                // Determine if buy or sell entry order
                if(stop<target){
                    tradeOrder['bracketOrder']=this.createCompleteBracketOrder(this.getBracketOrderBlank().BUY, stop, entry, target, calculatedOddEnhancers);
                }else{
                    tradeOrder['bracketOrder']=this.createCompleteBracketOrder(this.getBracketOrderBlank().SELL, stop, entry, target, calculatedOddEnhancers);
                }


            }
        }
        return tradeOrder;
    }

    determineTrades() {
        this.log(`Determining Trades`);

        if (this.curve == this.curvePlacements.UNKOWN) {
            throw new Error("Curve is not known");
        }

        if (this.trend == this.trends.UNKOWN) {
            throw new Error("Trend is not known");
        }

        let tradeOrders = [], tmpTradeOrder = false;

        // Get Fresh Supply
        let supplyLTF = this.getLatestSupplyTimeFrame(this.LTF);
        let supplyITF = this.getLatestSupplyTimeFrame(this.ITF);
        //this.log(`Latest LTF Supply: `, supplyLTF);
        //this.log(`Latest ITF Supply: `, supplyITF);

        // Get Fresh Demands
        let demandLTF = this.getLatestDemandTimeFrame(this.LTF);
        let demandITF = this.getLatestDemandTimeFrame(this.ITF);
        //this.log(`Latest LTF Demand: `, demandLTF)
        // //this.log(`Latest ITF Demand: `, demandITF);

        // Look at curve, then trend, then what type of order based on supply or demand zones
        switch (this.curve) {
            case this.curvePlacements.HIGH:
                // "High On Curve" - Sell in big picture supply or wait for pullback to smaller timeframe supply zone

                // noinspection DuplicatedCode
                switch (this.trend) {
                    case this.trends.UP:
                    case this.trends.STRONGUP:
                        // Sell in big picture supply
                        if (supplyITF && (tmpTradeOrder = this.getTradeOrder(supplyITF, this.ITF)) !== false) {
                            tradeOrders.push(tmpTradeOrder);
                        }
                        break;
                    case this.trends.SIDEWAYS:
                    case this.trends.DOWN:
                    case this.trends.STRONGDOWN:
                        //wait for pullback to smaller timeframe supply zone to sell
                        if (supplyLTF && (tmpTradeOrder = this.getTradeOrder(supplyLTF, this.LTF)) !== false) {
                            tradeOrders.push(tmpTradeOrder);
                        }
                        break;
                }
                break;
            case this.curvePlacements.EQUAL:
                // "Equilibrium" - Wait for pull back to smaller timeframe demand to buy or supply to sell
                // noinspection DuplicatedCode,DuplicatedCode,DuplicatedCode,DuplicatedCode
                switch (this.trend) {
                    case this.trends.UP:
                    case this.trends.STRONGUP:
                        // Wait for pull back to smaller timeframe  demand to buy
                        if (demandLTF && (tmpTradeOrder = this.getTradeOrder(demandLTF, this.LTF)) !== false) {
                            tradeOrders.push(tmpTradeOrder);
                        }
                        break;
                    case this.trends.SIDEWAYS:
                        // Sell in a LTF Supply or Buy in a LTF Demand
                        if (demandLTF && (tmpTradeOrder = this.getTradeOrder(demandLTF, this.LTF)) !== false) {
                            tradeOrders.push(tmpTradeOrder);
                        }
                        if (supplyLTF && (tmpTradeOrder = this.getTradeOrder(supplyLTF, this.LTF)) !== false) {
                            tradeOrders.push(tmpTradeOrder);
                        }
                        break;
                    case this.trends.DOWN:
                    case this.trends.STRONGDOWN:
                        //Wait for pull back to smaller timeframe supply to sell
                        if (supplyLTF && (tmpTradeOrder = this.getTradeOrder(supplyLTF, this.LTF)) !== false) {
                            tradeOrders.push(tmpTradeOrder);
                        }
                }
                break;
            case this.curvePlacements.LOW:
                // "Low On Curve" - Buy in big picture demand or wait for pullback to smaller timeframe demand zone to buy
                // noinspection DuplicatedCode
                switch (this.trend) {
                    case this.trends.UP:
                    case this.trends.STRONGUP:
                    case this.trends.SIDEWAYS:
                        //Wait for pullback to smaller timeframe demand zone to buy
                        if (demandLTF && (tmpTradeOrder = this.getTradeOrder(demandLTF, this.LTF)) !== false) {
                            tradeOrders.push(tmpTradeOrder);
                        }
                        break;
                    case this.trends.DOWN:
                    case this.trends.STRONGDOWN:
                        //Buy in big picture demand
                        if (demandITF && (tmpTradeOrder = this.getTradeOrder(demandITF, this.ITF)) !== false) {
                            tradeOrders.push(tmpTradeOrder);
                        }
                        break;
                }
                break;
            default:
                // do nothing
                break;
        }

        for (let tOrder of tradeOrders) {

            let targetZoneTimeStampMilli = tOrder['targetZoneTimeStampMilli'];
            let entryZoneTimeStampMilli = tOrder['entryZoneTimeStampMilli'];
            let bracketOrder = tOrder['bracketOrder'];

            // Order target must have at least 3:1 Reward to Risk ratio
            let rr = this.getBORRratio(bracketOrder);
            // Determine if the order has acceptable oddEnhancerScore
            let oeScoreTotal = this.getBracketOrderOddsEnhancerScore(bracketOrder);

            if (rr >= this.minRewardRiskRatio) {

                if (oeScoreTotal >= this.minOddsEnhancerScore) {

                    this.queueOrder(bracketOrder, targetZoneTimeStampMilli, entryZoneTimeStampMilli);

                } else {
                    this.log(`Didnt place order. R:R (${rr})| oeScore: ${oeScoreTotal}| OE: ${JSON.stringify(bracketOrder.oddsEnhancer)} | Score was too low`);
                }
            } else {
                this.log(`Didnt place order. R:R (${rr})| oeScore: ${oeScoreTotal}| OE: ${JSON.stringify(bracketOrder.oddsEnhancer)} | RR was too low`);
            }
        }

    }

    getOddEnhancers(zoneLTF, timeframe) {
        //this.log(`[TradingLocig.js] zoneLTF: `, zoneLTF);

        // Calculate Freshness
        let freshnessCount = this.getZoneTouchCount(zoneLTF, timeframe);
        let freshnessLTF = (freshnessCount <= 1) ? 3 : ((freshnessCount == 2) ? 1.5 : 0);

        // calculate Strength
        let legs = this.getLegsOut(zoneLTF, timeframe);
        let strengthLTF = 0;
        if (legs) {

            //this.log(`[TradingLocig.js] legs: `, legs);
            let legStart = legs[0];
            let legEnd = legs[legs.length - 1];
            let strengthHeight = Math.max(legStart.high, legEnd.low) - Math.min(legStart.low, legEnd.low);
            let strengthAngle = Math.abs(Math.atan(strengthHeight / (legEnd.time - legStart.time)) * 180 / Math.PI);
            strengthLTF = !isNaN(strengthAngle) ? ((strengthAngle >= 60) ? 2 : ((strengthAngle >= 45) ? 1 : 0)) : 0;
        }

        // Calculate Time
        let zoneCandles = zoneLTF.length;
        let zoneTimeLTF = (zoneCandles <= 3) ? 2 : ((zoneCandles <= 6) ? 1 : 0);

        // Calculate Profit Zone
        let htfRR = this.getHTFReward() / this.getHTFRisk();
        let zoneProfitHTF = (htfRR >= 3) ? 3 : ((htfRR >= 2) ? 1.5 : 0);

        return {
            freshness: freshnessLTF,
            strength: strengthLTF,
            time: zoneTimeLTF,
            profitZone: zoneProfitHTF
        };
    }

    getLegsOut(zone, timeframe) {
        let lastZoneBar = zone[zone.length - 1];
        let lastZoneBarTime = lastZoneBar.time;
        let allBars = this.getBars(timeframe, lastZoneBarTime);
        //this.log(`getLegsOut| Timeframe: ${timeframe} | allBars ${allBars.length}`);

        let legs = [];
        for (let bar of allBars) {
            if (ch.isExcitingBar(bar)) {
                legs.push(bar);
            } else if (legs.length > 0) {
                break;
            }
        }
        return (legs.length > 0) ? legs : false;
    }

    getBracketOrderBlank() {
        return {
            BUY: {
                target: {
                    price: 0,
                    orderType: this._DataConnector.getOrderTypes().selllimit,
                    chartText: 'ST',

                },
                entry: {
                    price: 0,
                    orderType: this._DataConnector.getOrderTypes().buylimit,
                    chartText: 'BE',


                },
                stop: {
                    price: 0,
                    orderType: this._DataConnector.getOrderTypes().sellstopmarket,
                    chartText: 'SS',


                },
                text: "Buy Order Entry",
                status: {
                    pending: 'pending',
                    open: 'open',
                    closed: 'closed'
                },
                direction: "buy",
                entryPrice: 0,
                exitPrice: 0,
                tradeSize: this.contractMultiple,
                oddsEnhancer: {
                    freshness: 0,
                    strength: 0,
                    time: 0,
                    profitZone: 0
                }
            },
            SELL: {
                target: {
                    price: 0,
                    orderType: this._DataConnector.getOrderTypes().buylimit,
                    chartText: 'BT',
                },
                entry: {
                    price: 0,
                    orderType: this._DataConnector.getOrderTypes().selllimit,
                    chartText: 'SE',
                },
                stop: {
                    price: 0,
                    orderType: this._DataConnector.getOrderTypes().buystopmarket,
                    chartText: 'BS',
                },
                text: "Sell Order Entry",
                status: {
                    pending: 'pending',
                    open: 'open',
                    closed: 'closed'
                },
                direction: "sell",
                entryPrice: 0,
                exitPrice: 0,
                tradeSize: this.contractMultiple,
                oddsEnhancer: {
                    freshness: 0,
                    strength: 0,
                    time: 0,
                    profitZone: 0
                }
            }
        };
    }

    getBracketOrderOddsEnhancerScore(brackerOrder) {
        let score = 0;
        let oeScores = brackerOrder.oddsEnhancer;
        for (let index in oeScores) {
            let sc = oeScores[index];
            score += sc;
        }
        return score;
    }

    getBOUID(bracketOrder, targetZoneTimeStampMilli, entryZoneTimeStampMilli) {
        let sp = bracketOrder.stop.price;
        let ep = bracketOrder.entry.price;
        let tp = bracketOrder.target.price;

        // Take off the milliseconds of the timestamps
        let targetZoneTimeStamp = targetZoneTimeStampMilli / 1000;
        let entryZoneTimeStamp = entryZoneTimeStampMilli / 1000;

        //this.log(`Risk: ${risk}`);
        // Set the trade size
        let uid = `S:${sp}|E:${ep}|T:${tp}|${targetZoneTimeStamp}|${entryZoneTimeStamp}`;
        if (uid.length + 7 > 64) { // Add 7 for the '|' + index concat
            this.log(`!!! WARNING !!! UID char length (${uid.length}) is greater than 64`)
        }
        //let uid = `${targetZoneTimeStamp}|${entryZoneTimeStamp}`;
        //let uid = `${sp}${ep}${tp}${targetZoneTimeStamp}${entryZoneTimeStamp}`;

        return uid;
    }

    queueOrder(bracketOrder, targetZoneTimeStampMilli, entryZoneTimeStampMilli) {

        //TODO: Make these go into and pull from a database

        let uid = this.getBOUID(bracketOrder, targetZoneTimeStampMilli, entryZoneTimeStampMilli);

        // see if order already queued
        if (!this.ordersQueue.has(uid)) {
            this.ordersQueue.set(uid, bracketOrder);
        } else {
            //this.log(`Bracket Order (${uid}) Already Queue'd`);
        }
    }

    getQueuedOrders(){
        return this.ordersQueue;
    }

    async placeQueuedBracketOrders() {
        //TODO: Make these pull from a database

        this.log(`Queued Bracket Orders: ${this.ordersQueue.size}`);

        for (let [uid, bracketOrder] of this.ordersQueue) {
            // One bracket per instrument: wait until the current bracket is finished and the position is flat
            if (!this.canOpenNewBracket()) {
                this.log(`Bracket already active or position open. Queued orders wait.`);
                break;
            }
            let currentPrice = this.getCurrentPrice(this.LTF);
            let reward = this.getBOReward(bracketOrder);
            let priceDelta = Math.abs(bracketOrder.entry.price - currentPrice);
            let orderReady = false;

            //TODO: Determine if the potential profit is not wiped out by the fees and if so remove the queued order

            // If price is between stop and entry than change entry to "stop_market type" and place order
            if (tlUtils.btw(currentPrice, bracketOrder.stop.price, bracketOrder.entry.price, false)) {
                this.log(`Order ${bracketOrder.entry.orderType}| UID: ${uid} | Entry Changed to Stop Market Entry | Current Price: ${currentPrice}`);
                if (bracketOrder.entry.orderType.includes("buy")) {
                    bracketOrder.entry.orderType = this._DataConnector.getOrderTypes().buystopmarket;
                } else {
                    bracketOrder.entry.orderType = this._DataConnector.getOrderTypes().sellstopmarket;
                }
                orderReady = true;

                // If price is between entry and less than 50% toward target place order
            } else if (priceDelta <= (reward * (1 / 3))) {
                this.log(`Order ${bracketOrder.entry.orderType}| UID: ${uid} | Entry Changed to Limit Entry | Current Price: ${currentPrice}`);
                // Change to proper order type in case it was changed before
                if (bracketOrder.entry.orderType.includes("buy")) {
                    bracketOrder.entry.orderType = this._DataConnector.getOrderTypes().buylimit;
                } else {
                    bracketOrder.entry.orderType = this._DataConnector.getOrderTypes().selllimit;
                }
                orderReady = true;
            }
            if (orderReady) {
                let placed = await this.placeBracketOrder(uid, bracketOrder);
                if (placed) {
                    this.log(`Order UID: ${uid} | Removed from Queue`);
                    this.ordersQueue.delete(uid);
                }
            } else {
                this.log(`Order UID: ${uid} | Not ready to be placed`);
            }
        }
    }


    async placeBracketOrder(uid, bracketOrder) {
        let risk = this.getBORisk(bracketOrder);
        let rewardRisk = this.getBORRratio(bracketOrder);
        let oeScore = this.getBracketOrderOddsEnhancerScore(bracketOrder);

        // TODO: Determine if using a variable leveraged multiplier makes since of if causing more loss than gain.
        bracketOrder.tradeSize = this.getTradeSize(this.getRiskInTicks(risk)) * this.getRiskMultiplier(oeScore, this.minLeverage, this.maxLeverage);//Using leveraged multiplier
        //bracketOrder.tradeSize = this.getTradeSize(this.getRiskInTicks(risk)); // Not using leveraged multiplier

        if (bracketOrder.tradeSize == 0 || !isFinite(bracketOrder.tradeSize)) {
            this.log(`Will not place order with 0 or infinity +/- value. | Determined Trade Size: ${bracketOrder.tradeSize}`);
            return false;
        }

        if (!this.canOpenNewBracket()) {
            this.log(`Order UID: ${uid} | Not placed. Another bracket is active or a position is open.`);
            return false;
        }

        this.log(`Placing Order. R:R (${rewardRisk})| OE: ${oeScore} | UID: ${uid} | Order Size: ${bracketOrder.tradeSize}`);

        // Reserve the instrument for this bracket before the entry goes out
        this._bracketSeq++;
        this.activeBracket = {
            uid: uid,
            direction: bracketOrder.direction,
            tradeSize: bracketOrder.tradeSize,
            state: 'placing',
            idleSince: null
        };

        // Only the entry is placed now. The stop and target are placed (reduce_only) after the entry fills.
        try {
            await this.getOrderPromise(bracketOrder.entry, uid, 'entry', bracketOrder.tradeSize);
        } catch (e) {
            this.log(`Order UID: ${uid} | Entry failed to place. | Error: `, e);
            // The exchange may have accepted the entry despite the error. Cancel it so nothing is left behind.
            await this.closeBracket(false, false, uid + '|entry');
            if (!this._arming.has(uid) && !(this._armedAmounts.get(uid) > 0)) {
                this.releaseBracket(uid);
            }
            return false;
        }

        if (this.activeBracket && this.activeBracket.uid === uid && this.activeBracket.state === 'placing') {
            this.activeBracket.state = 'working';
        }
        this._bracketSeq++;
        this.log(`Bracket Entry Placed. R:R (${rewardRisk})| OE: ${oeScore} | UID: ${uid}` +
            ` | Order Size: ${bracketOrder.tradeSize}`);
        return true;
    }

    getOrderPromise(order, uid, index, orderSizeUSD, reduceOnly = false) {
        return new Promise(async (resolve, reject) => {
            await this._DataConnector.placeOrder(this.getInstrumentByTimeFrame(this.LTF), order.orderType, orderSizeUSD,
                order.price, uid + '|' + index, reduceOnly)
                .then((result) => {
                    resolve(`Order ${uid}|${index} | Promised Resolved | ${result}`);
                })
                .catch((error) => {
                    this.log(error.message);
                    reject('Order ' + uid + '|' + index + ' | Promised Rejected');
                });
        });
    }

    /**
     * Absolute size of the current position on the trading instrument (0 when flat or unknown)
     * @returns {number}
     */
    getPositionSize() {
        let size = this.readPositionSize();
        return size === null ? 0 : Math.abs(size);
    }

    /**
     * Signed size of the current position on the trading instrument, or null when it is unknown
     * (no position object, or a missing or non-numeric size).
     * @returns {number|null}
     */
    readPositionSize() {
        let position = this._DataConnector.getPosition();
        if (!position || position['size'] === undefined || position['size'] === null || position['size'] === '') {
            return null;
        }
        let size = parseFloat(position['size'] + '');
        return isFinite(size) ? size : null;
    }

    /**
     * Ask the connector for a fresh position, when it can (used after a market close)
     * @returns {Promise<void>}
     */
    async refreshPosition() {
        if (typeof this._DataConnector.getInitialPosition === 'function') {
            await Promise.resolve(this._DataConnector.getInitialPosition(this.getInstrumentByTimeFrame(this.LTF)))
                .catch((error) => {
                    this.log(`Could not refresh position`, error);
                });
        }
    }

    /**
     * Always printed, whatever the debug setting: a position may be open without protection.
     * @param message
     */
    alert(message) {
        let instrument = '';
        try {
            instrument = this.getInstrumentByTimeFrame(this.LTF);
        } catch (e) {
            instrument = 'unknown';
        }
        console.error(`[TradingLogic.js] BRACKET ALERT | ${instrument} | ${message}`);
    }

    /**
     * One bracket per instrument: a new bracket may open only when no bracket is active,
     * no bracket orders are open on the exchange, and the position is flat.
     * @returns {boolean}
     */
    canOpenNewBracket() {
        if (this.activeBracket) {
            return false;
        }
        if (!this._ordersKnown || (this.orders && this.orders.size > 0)) {
            return false;
        }
        // An unknown position counts as open
        return this.readPositionSize() === 0;
    }

    releaseBracket(uid) {
        if (this.activeBracket && this.activeBracket.uid === uid) {
            this.log(`Bracket UID: ${uid} | Released`);
            this.activeBracket = null;
            this._bracketSeq++;
        }
        this._armedAmounts.delete(uid);
    }

    /**
     * Remember that a bracket is finished, so a late or replayed update for it never re-arms legs.
     * @param uid
     */
    markBracketFinished(uid) {
        this._finishedUids.delete(uid);
        this._finishedUids.add(uid);
        while (this._finishedUids.size > this.finishedUidsLimit) {
            this._finishedUids.delete(this._finishedUids.values().next().value);
        }
    }

    /**
     * Run fn after every earlier call queued for the same uid, so arming, resizing,
     * OCO and cancel handling for one bracket never interleave.
     * @param uid
     * @param fn
     * @returns {Promise<*>}
     */
    async serializeForUid(uid, fn) {
        let previous = this._arming.get(uid) || Promise.resolve(true);
        let next = previous
            .then(() => fn())
            .catch((error) => {
                this.log(`Bracket UID: ${uid} | Error handling bracket update`, error);
                return false;
            });
        this._arming.set(uid, next);
        let result = await next;
        if (this._arming.get(uid) === next) {
            this._arming.delete(uid);
        }
        return result;
    }

    /**
     * Build the stop and target legs for a filled entry from the bracket label.
     * @param uid
     * @param entryDirection - 'buy' or 'sell' (direction of the entry order)
     * @returns {{stop: {price: number, orderType: string}, target: {price: number, orderType: string}}|false}
     */
    getProtectiveLegs(uid, entryDirection) {
        let labelInfo;
        try {
            labelInfo = this.getBracketOrderLabelAsArray(uid + '|entry');
        } catch (e) {
            return false;
        }
        let stopPrice = parseFloat(labelInfo.stopPrice);
        let targetPrice = parseFloat(labelInfo.targetPrice);
        if (!isFinite(stopPrice) || !isFinite(targetPrice)) {
            return false;
        }
        let orderTypes = this._DataConnector.getOrderTypes();
        let direction = (entryDirection + '').toLowerCase();
        if (direction.indexOf('buy') !== -1) {
            return {
                stop: {price: stopPrice, orderType: orderTypes.sellstopmarket},
                target: {price: targetPrice, orderType: orderTypes.selllimit}
            };
        }
        if (direction.indexOf('sell') !== -1) {
            return {
                stop: {price: stopPrice, orderType: orderTypes.buystopmarket},
                target: {price: targetPrice, orderType: orderTypes.buylimit}
            };
        }
        return false;
    }

    /**
     * Place (or resize) the reduce_only stop and target for the filled part of an entry.
     * Calls for the same uid run one after another.
     * @param uid
     * @param entryDirection
     * @param filledAmount - cumulative filled amount of the entry
     * @returns {Promise<boolean>}
     */
    async armProtectiveLegs(uid, entryDirection, filledAmount) {
        return await this.serializeForUid(uid, () => this._armProtectiveLegs(uid, entryDirection, filledAmount));
    }

    async _armProtectiveLegs(uid, entryDirection, filledAmount) {
        if (this._finishedUids.has(uid)) {
            // A late or replayed update for a bracket that is already finished (OCO, flatten, release)
            this.log(`Bracket UID: ${uid} | Update for a finished bracket ignored`);
            return true;
        }
        if (this.activeBracket && this.activeBracket.uid !== uid) {
            // Never arm legs for another bracket's uid: they would act on the active bracket's position
            this.alert(`Fill update for UID ${uid} ignored: bracket ${this.activeBracket.uid} is active`);
            return false;
        }
        if (this.activeBracket && ['unprotected', 'cleanup'].includes(this.activeBracket.state)) {
            // The bracket is being flattened or cleaned up; the poll retries
            return false;
        }
        let armed = this._armedAmounts.get(uid) || 0;
        if (!(filledAmount > armed)) {
            return true;
        }

        if (!this.activeBracket) {
            // A fill for a bracket we do not track (restart). Adopt it only when the position is open
            // in the entry's direction; otherwise the orphan-position poll handles the position.
            let size = this.readPositionSize();
            let direction = (entryDirection + '').toLowerCase();
            let matches = size !== null && ((size > 0 && direction.indexOf('buy') !== -1) ||
                (size < 0 && direction.indexOf('sell') !== -1));
            if (!matches) {
                this.log(`Bracket UID: ${uid} | Fill for an untracked bracket not adopted (position: ${size})`);
                return false;
            }
            this.activeBracket = {
                uid: uid, direction: entryDirection, tradeSize: filledAmount, state: 'working', idleSince: null
            };
            this._bracketSeq++;
        }
        let direction = entryDirection || this.activeBracket.direction;
        let legs = this.getProtectiveLegs(uid, direction);
        if (!legs) {
            this.alert(`UID ${uid} | Cannot build protective legs (direction: ${direction}, filled: ${filledAmount}).` +
                ` Closing position.`);
            await this.flattenBracket(uid);
            return false;
        }

        if (armed > 0) {
            // Resize: cancel the legs sized to the earlier fill, then place legs for the full filled amount
            this.log(`Bracket UID: ${uid} | Resizing protective legs from ${armed} to ${filledAmount}`);
            let cancelled = await this.closeBracket(uid + '|stop', uid + '|target', false);
            if (!cancelled) {
                // The old legs may still rest: placing new ones would stack them. Close the position instead.
                this.alert(`UID ${uid} | Could not cancel the old legs to resize from ${armed} to ${filledAmount}.` +
                    ` Closing position.`);
                await this.flattenBracket(uid);
                return false;
            }
        } else {
            this.log(`Bracket UID: ${uid} | Entry filled ${filledAmount}. Placing reduce_only stop and target.`);
        }

        let results = await Promise.allSettled([
            this.getOrderPromise(legs.stop, uid, 'stop', filledAmount, true),
            this.getOrderPromise(legs.target, uid, 'target', filledAmount, true)
        ]);

        if (results.some((r) => r.status === 'rejected')) {
            this.alert(`UID ${uid} | Protective leg failed to place (filled: ${filledAmount}).` +
                ` Cancelling bracket and closing position.`);
            await this.flattenBracket(uid);
            return false;
        }

        this._armedAmounts.set(uid, filledAmount);
        this._bracketSeq++;
        if (this.activeBracket && this.activeBracket.uid === uid) {
            this.activeBracket.state = 'armed';
            this.activeBracket.idleSince = null;
        }
        return true;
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
    async flattenBracket(uid) {
        this.markBracketFinished(uid);
        let cancelled = await this.closeBracket(uid + '|stop', uid + '|target', uid + '|entry');
        let closed = false;
        try {
            closed = await this._DataConnector.closeOpenPosition(this.getInstrumentByTimeFrame(this.LTF));
        } catch (error) {
            this.log(`Bracket UID: ${uid} | Close position threw`, error);
            closed = false;
        }
        await this.refreshPosition();
        let size = this.readPositionSize();
        if (cancelled && closed !== false && size === 0) {
            this._armedAmounts.delete(uid);
            this.releaseBracket(uid);
            return true;
        }
        this.alert(`UID ${uid} | POSITION UNPROTECTED: market close ${closed === false ? 'failed' : 'sent'},` +
            ` position size ${size}, order cancels ${cancelled ? 'ok' : 'failed'}. Retrying on the next poll.`);
        if (!this.activeBracket || this.activeBracket.uid === uid) {
            this.activeBracket = Object.assign({}, this.activeBracket || {uid: uid, direction: '', tradeSize: 0}, {
                state: 'unprotected', idleSince: null
            });
            this._bracketSeq++;
        }
        return false;
    }

    /**
     * Polling retry for a held bracket: 'unprotected' (a flatten did not complete) or
     * 'cleanup' (a finished bracket whose order cancels did not all succeed).
     * The instrument is freed only when every cancel succeeds and the position reads flat.
     * @param ab - the active bracket
     * @returns {Promise<void>}
     */
    async retryUnprotected(ab) {
        let size = this.readPositionSize();
        if (size === null) {
            await this.refreshPosition();
            size = this.readPositionSize();
        }
        if (size === null) {
            this.alert(`UID ${ab.uid} | ${ab.state}: position unknown. Holding the instrument.`);
            return;
        }
        if (size !== 0) {
            await this.serializeForUid(ab.uid, () => this.flattenBracket(ab.uid));
            return;
        }
        let cancelled = await this.closeBracket(ab.uid + '|stop', ab.uid + '|target', ab.uid + '|entry');
        if (!cancelled) {
            this.alert(`UID ${ab.uid} | ${ab.state}: order cancels failed again. Holding the instrument.`);
            return;
        }
        this._armedAmounts.delete(ab.uid);
        this.releaseBracket(ab.uid);
    }

    /**
     * Free a finished bracket only when its orders are all cancelled; otherwise hold it in state 'cleanup'
     * (no new bracket can open) and let the poll retry.
     * @param uid
     * @param cancelled - result of the closeBracket call
     */
    releaseOrHold(uid, cancelled) {
        if (cancelled) {
            this.releaseBracket(uid);
            return;
        }
        this.alert(`UID ${uid} | Bracket finished but its order cancels failed. Holding the instrument and retrying.`);
        if (!this.activeBracket || this.activeBracket.uid === uid) {
            this.activeBracket = Object.assign({}, this.activeBracket || {uid: uid, direction: '', tradeSize: 0}, {
                state: 'cleanup', idleSince: null
            });
            this._bracketSeq++;
        }
    }

    /**
     * After an arming attempt, never leave a bracket 'working' with an open position and no legs.
     * @param uid
     * @returns {Promise<void>}
     */
    async flattenIfNotArmed(uid) {
        let ab = this.activeBracket;
        if (ab && ab.uid === uid && !['armed', 'unprotected', 'cleanup'].includes(ab.state) &&
            !(this._armedAmounts.get(uid) > 0)) {
            this.alert(`UID ${uid} | Legs were not armed for an open position. Closing position.`);
            await this.serializeForUid(uid, () => this.flattenBracket(uid));
        }
    }

    /**
     * Polling guard for a position that no active bracket owns (a restart, a fill for a bracket whose
     * update was ignored, or a manual trade). It is adopted and protected from its open bracket orders
     * when that is unambiguous, and closed at market otherwise. It is never left waiting.
     * @param bracketOrderMap
     * @returns {Promise<void>}
     */
    async reconcileOrphanPosition(bracketOrderMap) {
        if (this.activeBracket || this._arming.size > 0) {
            return;
        }
        let size = this.readPositionSize();
        if (size === null || size === 0) {
            return;
        }
        let positionDirection = size > 0 ? 'buy' : 'sell';
        let uids = [...bracketOrderMap.keys()];
        let entryUids = uids.filter((uid) => bracketOrderMap.get(uid).has('entry') &&
            (bracketOrderMap.get(uid).get('entry').direction + '').toLowerCase() === positionDirection);
        let armedUids = uids.filter((uid) => bracketOrderMap.get(uid).has('stop') &&
            bracketOrderMap.get(uid).has('target'));

        if (uids.length === 1 && armedUids.length === 1) {
            // Legs are resting for the position: adopt the bracket as armed
            let uid = armedUids[0];
            this.alert(`Position ${size} adopted by bracket ${uid} (stop and target resting)`);
            this.activeBracket = {
                uid: uid, direction: positionDirection, tradeSize: Math.abs(size), state: 'armed', idleSince: null
            };
            this._armedAmounts.set(uid, Math.abs(size));
            this._bracketSeq++;
            return;
        }
        if (uids.length === 1 && entryUids.length === 1 && !this._finishedUids.has(entryUids[0])) {
            // Its entry fill update was missed: adopt the bracket and protect the position from its label
            let uid = entryUids[0];
            this.alert(`Position ${size} adopted by bracket ${uid} (open entry, no legs). Arming legs.`);
            this.activeBracket = {
                uid: uid, direction: positionDirection, tradeSize: Math.abs(size), state: 'working', idleSince: null
            };
            this._bracketSeq++;
            await this.armProtectiveLegs(uid, positionDirection, Math.abs(size));
            await this.flattenIfNotArmed(uid);
            return;
        }

        // No single bracket owns it: close it at market
        let uid = uids.length === 1 ? uids[0] : 'orphan-' + this.clock.now();
        this.alert(`Position ${size} with no owning bracket (open bracket uids: ${uids.length}). Closing at market.`);
        this.activeBracket = {
            uid: uid, direction: positionDirection, tradeSize: Math.abs(size), state: 'unprotected', idleSince: null
        };
        this._bracketSeq++;
        await this.serializeForUid(uid, () => this.flattenBracket(uid));
    }

    /**
     * React to one order update from the exchange for a bracket order.
     * An entry fill (full or partial) arms the protective legs; a filled stop or target cancels the other leg (OCO).
     * @param order
     * @returns {Promise<void>}
     */
    async handleBracketOrderUpdate(order) {
        if (!order || typeof order['label'] !== 'string') {
            return;
        }
        let labelArray = order['label'].split('|');
        let orderType = labelArray.pop();
        let uid = labelArray.join('|');
        if (!['entry', 'stop', 'target'].includes(orderType)) {
            return;
        }
        let orderState = order['order_state'] + '';
        let filledAmount = parseFloat(order['filled_amount'] + '');
        filledAmount = isFinite(filledAmount) ? filledAmount : 0;

        if (this._finishedUids.has(uid)) {
            this.log(`Bracket UID: ${uid} | ${orderType} ${orderState} update for a finished bracket ignored`);
            return;
        }

        if (orderType === 'entry') {
            if (filledAmount > 0) {
                await this.armProtectiveLegs(uid, order['direction'], filledAmount);
            } else if (['cancelled', 'rejected'].includes(orderState)) {
                // Entry gone without a fill: no protective legs exist, so the instrument is free again
                await this.serializeForUid(uid, async () => {
                    if (this.activeBracket && this.activeBracket.uid === uid && !(this._armedAmounts.get(uid) > 0) &&
                        this.activeBracket.state !== 'unprotected') {
                        this.log(`Bracket UID: ${uid} | Entry ${orderState} without fill`);
                        this.markBracketFinished(uid);
                        this.releaseBracket(uid);
                    }
                });
            }
        } else if (orderState === 'filled') {
            // OCO: one protective leg filled. Cancel the other leg and any unfilled entry remainder.
            // Runs after any resize in progress; the filled leg's label is cancelled too, in case a resize
            // re-placed it.
            await this.serializeForUid(uid, async () => {
                let otherLeg = (orderType === 'stop') ? 'target' : 'stop';
                this.log(`Bracket UID: ${uid} | ${orderType} filled. Cancelling ${otherLeg} and entry remainder.`);
                this.markBracketFinished(uid);
                let cancelled = await this.closeBracket(uid + '|stop', uid + '|target', uid + '|entry');
                this.releaseOrHold(uid, cancelled);
            });
        }
    }

    /**
     * Polling fallback for the active bracket, for when an order update was missed.
     * @param bracketOrderMap
     * @returns {Promise<void>}
     */
    async reconcileActiveBracket(bracketOrderMap, seqAtFetch = this._bracketSeq) {
        let ab = this.activeBracket;
        if (!ab) {
            await this.reconcileOrphanPosition(bracketOrderMap);
            return;
        }
        if (ab.state === 'placing' || this._arming.has(ab.uid)) {
            return;
        }
        if (ab.state === 'unprotected' || ab.state === 'cleanup') {
            await this.retryUnprotected(ab);
            return;
        }
        if (seqAtFetch !== this._bracketSeq) {
            // The bracket changed after the open orders were fetched. The snapshot is stale; wait for the next poll.
            return;
        }
        if (this.readPositionSize() === null) {
            // Position unknown: never cancel legs or free the instrument on a guess
            return;
        }
        let open = bracketOrderMap.get(ab.uid);
        let hasEntry = !!(open && open.has('entry'));
        let hasLegs = !!(open && (open.has('stop') || open.has('target')));
        let positionSize = this.getPositionSize();
        let armed = this._armedAmounts.get(ab.uid) || 0;

        if (hasEntry || (hasLegs && positionSize !== 0)) {
            ab.idleSince = null;
            // A fill update can be missed while the entry still rests (a websocket gap). If the position in the
            // bracket's direction is larger than the protected amount, arm or resize the legs to the position now.
            let signed = this.readPositionSize();
            let direction = (ab.direction + '').toLowerCase();
            let sameDirection = (signed > 0 && direction.indexOf('buy') !== -1) ||
                (signed < 0 && direction.indexOf('sell') !== -1);
            if (sameDirection && positionSize > armed) {
                this.alert(`UID ${ab.uid} | Position ${positionSize} exceeds protected amount ${armed}` +
                    ` with no fill update. Arming legs from the position.`);
                if (this._finishedUids.has(ab.uid)) {
                    await this.serializeForUid(ab.uid, () => this.flattenBracket(ab.uid));
                    return;
                }
                await this.armProtectiveLegs(ab.uid, ab.direction, positionSize);
                await this.flattenIfNotArmed(ab.uid);
            }
            return;
        }

        if (!hasLegs && positionSize !== 0 && ab.direction) {
            // Entry filled but its update was missed, or the legs disappeared: protect the position now
            this.log(`Bracket UID: ${ab.uid} | Entry gone and position open without legs. Arming from position size.`);
            if (armed > 0) {
                let cancelled = await this.closeBracket(ab.uid + '|stop', ab.uid + '|target', false);
                if (!cancelled) {
                    // Old legs may still rest: do not stack new ones on top
                    this.alert(`UID ${ab.uid} | Could not cancel missing legs before re-arming. Closing position.`);
                    await this.serializeForUid(ab.uid, () => this.flattenBracket(ab.uid));
                    return;
                }
                this._armedAmounts.delete(ab.uid);
            }
            if (this._finishedUids.has(ab.uid)) {
                await this.serializeForUid(ab.uid, () => this.flattenBracket(ab.uid));
                return;
            }
            await this.armProtectiveLegs(ab.uid, ab.direction, positionSize);
            await this.flattenIfNotArmed(ab.uid);
            return;
        }

        if (positionSize === 0) {
            // Flat and no entry: the bracket is finished (entry missed or cancelled, or a leg closed the trade).
            // Wait for the grace period so a late fill or position update can still arrive.
            if (!ab.idleSince) {
                ab.idleSince = this.clock.now();
            }
            let graceOver = this.clock.now() - ab.idleSince >= this.bracketReleaseGraceMs;
            if (graceOver && this.activeBracket === ab) {
                let cancelled = true;
                if (hasLegs) {
                    cancelled = await this.closeBracket(ab.uid + '|stop', ab.uid + '|target', false);
                }
                this.markBracketFinished(ab.uid);
                this.releaseOrHold(ab.uid, cancelled);
            }
        }
    }

    getMaxAccountRiskUSD(percent = .02) {
        return Math.max(this.getAccountTotalUSD() * percent, 0);
    }

    getAccountTotalUSD() {
        let total = 0;
        if (this._DataConnector.isLoggedIn()) {
            let totalBTC = this._DataConnector.getAccountTotalBTC();
            // Convert to USD
            let price = this.getCurrentPrice(this.LTF);
            price = isFinite(price) ? price : 0;
            total = totalBTC * price;
        }
        return total;
    }

    getBracketOrderLabelAsArray(orderLabel) {

        let [sp, ep, tp, targetZoneTimeStamp, entryZoneTimeStamp, ordertype] = orderLabel.split('|');
        sp = sp.slice(2);
        ep = ep.slice(2);
        tp = tp.slice(2);

        return {
            stopPrice: sp,
            entryPrice: ep,
            targetPrice: tp,
            targetZoneTimeStampMilli: targetZoneTimeStamp * 1000,
            entryZoneTimeStampMili: entryZoneTimeStamp * 1000,
            targetZoneTimeStamp: targetZoneTimeStamp,
            entryZoneTimeStamp: entryZoneTimeStamp,
            orderType: ordertype
        };
    }

    async getOpenOrdersAsBracketOrdersMap() {
        // Rebuild bracket orders
        return await this._DataConnector.getOpenOrders(this.getInstrumentByTimeFrame(this.LTF))
            .then(openData => {
                if (!openData || !Array.isArray(openData['result'])) {
                    // A failed fetch is not an empty book
                    return null;
                }
                let bracketOrderMap = new Map();
                let openOrders = openData['result'];
                for (let order of openOrders) {
                    let orderLabel = order['label'];
                    let orderLabelArray = orderLabel.split('|');
                    let orderType = orderLabelArray.pop();
                    let uid = orderLabelArray.join('|');
                    if (!bracketOrderMap.has(uid)) {
                        bracketOrderMap.set(uid, new Map());
                    }
                    let orderDetails = {
                        'price': order['price'],
                        'direction': order['direction'],
                        'stop_price': order['stop_price'],
                        'order_id': order['order_id'],
                        'amount': order['amount'],
                        'label': orderLabel
                    };
                    bracketOrderMap.get(uid).set(orderType, orderDetails);
                }

                return bracketOrderMap;
            })
            .catch((error) => {
                this.log(`Error Getting Open Orders As BracketOrderMap:`, error);
                return null;
            });

    }

    async handleOpenOrders() {
        let bracketSeq = this._bracketSeq;
        let orders = await this.getOpenOrdersAsBracketOrdersMap();
        if (orders === null) {
            // The open-orders fetch failed. Do not treat it as an empty book: skip this poll entirely.
            this._ordersKnown = false;
            this.log(`Open orders unknown (fetch failed). Skipping this poll.`);
            return;
        }
        this._ordersKnown = true;
        this.orders = orders;
        if (this.readPositionSize() === null) {
            await this.refreshPosition();
        }

        await this.reconcileActiveBracket(this.orders, bracketSeq)
            .catch((error) => {
                this.log(`Error Reconciling Active Bracket While Handling Open Orders`, error);
            });

        if (this.orders.size == 0 && (this.activeBracket || this._arming.size > 0)) {
            // A bracket is being placed, armed or released. Do not close its position here.
            this.log(`No Open Orders. Bracket in progress.`);
        } else if (this.orders.size == 0) {
            // A position with no orders and no bracket is closed by reconcileOrphanPosition above,
            // whatever its profit or loss: it is never left open waiting for a positive profit.
            this.log(`No Open Orders. Position size: ${this.readPositionSize()}`);
        } else {
            this.log(`Handling Open Bracket Orders = ${this.orders.size}`);
            await this.removeBrokenBracketOrders(this.orders)
                .catch((error) => {
                    this.log(`Error Removing Broken Bracket Orders While Handling Open Orders`, error);
                });

            await this.handleMissedEntries(this.orders)
                .catch((error) => {
                    this.log(`Error Handling Missed Entries While Handling Open Orders`, error);
                });
            await this.updateTrailStops(this.orders)
                .catch((error) => {
                    this.log(`Error Updating Trail Stops While Handling Open Orders`, error);
                });
            this.log(`Finished Handling Open Bracket Orders`);
        }

    }

    async handleMissedEntries(bracketOrderMap) {
        this.log(`Handling Missed Entries`);
        let currentPrice = this.getCurrentPrice(this.LTF);
        for (const uid of bracketOrderMap.keys()) {
            let currentBracketOrder = bracketOrderMap.get(uid);
            let stopLabel = (currentBracketOrder.has('stop')) ? uid + '|stop' : false;
            let targetLabel = currentBracketOrder.has('target') ? uid + '|target' : false;
            let entryLabel = currentBracketOrder.has('entry') ? uid + '|entry' : false;

            // Dealing with any bracket whose entry is still open. Stop and target exist only for the filled part.
            if (currentBracketOrder.has('entry')) {
                let labelInfo = this.getBracketOrderLabelAsArray(uid + '|entry');
                let entryPrice = parseFloat(labelInfo.entryPrice);
                //let stopPrice = currentBracketOrder.get('stop')['stop_price'];
                let targetPrice = parseFloat(labelInfo.targetPrice);
                if (!isFinite(entryPrice) || !isFinite(targetPrice)) {
                    continue;
                }

                //let risk = Math.abs(entryPrice - stopPrice);
                let reward = Math.abs(entryPrice - targetPrice);
                //let rr = Math.floor(reward / risk);
                let priceDelta = Math.abs(entryPrice - currentPrice);

                // Remove bracket order where the reward to risk has now fallen do to moving the trail stops
                // OR
                // Remove bracket orders where the price is closer to the target than the entry
                //if (rr < this.minRewardRiskRatio || priceDelta > (reward / 2)) {
                if (priceDelta > (reward * (2 / 3))) { // Price is 75% the way to the reward
                    this.log(`Price has moved (2/3 toward) too close to the target without hitting the entry. Cancelling the bracket orders.`);
                    // Should be able to cancel the entry and all other get canceled on update from the system
                    //await this._DataConnector.cancelByLabel(entryLabel);
                    // Cancel only the entry. Stop and target exist only for a partial fill and must keep protecting it.
                    await this.closeBracket(false, false, entryLabel);
                }
            }
        }
        this.log(`Finished Handling Missed Entries`);
    }

    async removeBrokenBracketOrders(bracketOrderMap) {
        this.log(`Removing Broken Bracket Orders`);
        // Broken Criteria:
        // -- A Stop with out a target
        // -- A Target without a stop
        // An entry on its own is not broken: stop and target are placed only after the entry fills.
        // An entry with exactly one leg is caught by the stop/target rule above.

        for (const uid of bracketOrderMap.keys()) {
            if (this._arming.has(uid)) {
                // Legs are being placed or resized right now
                continue;
            }
            let currentBracketOrder = bracketOrderMap.get(uid);
            if (tlUtils.myXOR(currentBracketOrder.has('stop'), currentBracketOrder.has('target'))) {
                // Remove lingering trail stops that have no targets and no entries
                this.log(`Found Broken Bracket Order: Removing it Now!`);
                let stopLabel = (currentBracketOrder.has('stop')) ? uid + '|stop' : false;
                let targetLabel = currentBracketOrder.has('target') ? uid + '|target' : false;
                let entryLabel = currentBracketOrder.has('entry') ? uid + '|entry' : false;
                await this.closeBracket(stopLabel, targetLabel, entryLabel);
            }
        }
        this.log(`Finished Removing Broken Bracket Orders`);
    }

    async closeBracket(stop = false, target = false, entry = false) {
        let promises = [];
        let bracketOrdersClosing = [];
        if (stop) {
            promises.push(this.getClosePromise(stop));
            bracketOrdersClosing.push(stop);
        }
        if (target) {
            promises.push(this.getClosePromise(target));
            bracketOrdersClosing.push(target);
        }
        if (entry) {
            promises.push(this.getClosePromise(entry));
            bracketOrdersClosing.push(entry);
        }

        let allClosed = true;
        await Promise.allSettled(promises)
            .then((results) => {
                results.forEach((result) => this.log(result.status));
                allClosed = results.every((result) => result.status === 'fulfilled');
            })
            .then(() => {
                this.log(`Brackets Orders Closed: ${JSON.stringify(bracketOrdersClosing)}`);
            })
            .catch(async (e) => {
                allClosed = false;
                this.log(`Error Closing Bracket Order. | Error: ${e.message}`)
            });
        return allClosed;
    }

    getClosePromise(label) {
        return new Promise(async (resolve, reject) => {
            await this._DataConnector.cancelByLabel(label)
                .then((result) => {
                    if (result === false) {
                        // The connector reports a failed cancel as false instead of rejecting
                        reject(new Error(`Couldn't close ${label}`));
                        return;
                    }
                    resolve(`Closing Order ${label} | Result: ${JSON.stringify(result)}`);
                })
                .catch((error) => {
                    reject(new Error(`Couldn't close ${label} | Error: ${error.message}`));
                });
        });
    }

    async updateTrailStops(bracketOrderMap) {
        this.log(`Updating Trail Stops`);
        let currentPrice = this.getCurrentPrice(this.LTF);

        // Get all Stop Market Orders where the entry is filled
        for (const uid of bracketOrderMap.keys()) {
            let currentBracketOrder = bracketOrderMap.get(uid);

            // If we have a stop and target but no entry then we want to update trail stops accordingly
            if (currentBracketOrder.has('stop') && currentBracketOrder.has('target') && !currentBracketOrder.has('entry')) {

                // Get the risk delta from the order label
                let entryOrderLabelArray = this.getBracketOrderLabelAsArray(uid + '|entry');
                let riskDelta = Math.abs(entryOrderLabelArray.entryPrice - entryOrderLabelArray.stopPrice);
                let entryPrice = entryOrderLabelArray.entryPrice;


                let stopOrder = currentBracketOrder.get('stop');
                let direction = stopOrder['direction'];
                let stopPrice = stopOrder['stop_price'];
                let orderId = stopOrder['order_id'];
                let tradeSize = stopOrder['amount'];
                let zoneProperties;

                if (direction.indexOf('sell') !== -1) {
                    // If sell stop market move the stop price up to the next 1:1 reward point or fresh demand distal line. Whichever is higher
                    let nextStop = Math.max(stopPrice, entryPrice) + riskDelta;

                    // get freshest demand and move stop price to the distal line (has to be greater than the time entry for the stop
                    let freshDemand = this.getFreshDemandTimeFrame(this.LTF);
                    if (freshDemand) {
                        zoneProperties = ch.getZoneProperties(freshDemand, this.getCurrentPrice(this.LTF));
                        nextStop = Math.max(nextStop, zoneProperties['distal']);
                    }

                    if (currentPrice >= nextStop) {
                        this.log(`^^^ Updating Sell Stop Market Order to ${nextStop} ^^^`);
                        await this._DataConnector.editStopOrder(orderId, tradeSize, nextStop);
                    }


                } else {
                    // If buy stop market move the stop price down to the next 1:1 reward point or fresh demand distal line. Whichever is lower
                    let nextStop = Math.min(stopPrice, entryPrice) - riskDelta;

                    //get freshest supply and move stop price to the distal line (has to be greater than the time entry for the stop
                    let freshSupply = this.getFreshSupplyTimeFrame(this.LTF);
                    if (freshSupply) {
                        zoneProperties = ch.getZoneProperties(freshSupply, this.getCurrentPrice(this.LTF));
                        nextStop = Math.min(nextStop, zoneProperties['distal']);
                    }

                    if (currentPrice <= nextStop) {
                        this.log(`VVV Updating Buy Stop Market Order to ${nextStop} VVV`);
                        await this._DataConnector.editStopOrder(orderId, tradeSize, nextStop);
                    }
                }
            }
        }
        this.log(`Finished Updating Trail Stops`);
    }

    getBORisk(bo) {
        return Math.abs(bo.entry.price - bo.stop.price);
    }

    getBOReward(bo) {
        return Math.abs(bo.entry.price - bo.target.price);
    }

    getBORRratio(bo) {
        return Math.floor(this.getBOReward(bo) / this.getBORisk(bo));
    }

    getLeverage(minDefault = 1, max = 100) {
        let position = this._DataConnector.getPosition();
        this.log(`Position (from API): ${JSON.stringify(position)}`,);
        let leverage = (position['leverage']) ? (position['leverage'] * .75) : 1; //  _DataConnector allows 100x leverage. We are capping at 75% of current leverage allowed
        leverage = Math.max(1, Math.min(minDefault, leverage));
        leverage = Math.min(max, leverage);
        return leverage;
    }

    getRiskMultiplier(oeScore = 5, minLeverage, maxLeverage) {
        let maxOEScore = 10;
        let oeScorePercentage = oeScore / maxOEScore;
        let leverage = this.getLeverage(minLeverage, maxLeverage);
        let finalMaxLeverage = leverage * oeScorePercentage;
        let riskMultiplier = Math.max(this.minRiskMultiplier, Math.floor(finalMaxLeverage));
        this.log(`Risk Multiplier: ${riskMultiplier}| oeScore: ${oeScore} | oeScorePercent: ${oeScorePercentage} | leverage: ${leverage} | maxLeverage: ${finalMaxLeverage}`);
        return riskMultiplier;

    }

    createCompleteBracketOrder(buysell, stop, entry, target, calculatedOddEnhancers) {
        let myOrder = Object.create(buysell);

        myOrder.stop.price = stop;
        myOrder.entry.price = entry;
        myOrder.target.price = target;
        myOrder.status = this.bracketOrder.BUY.status.pending;
        // Add Odds Enhancer Info
        myOrder.oddsEnhancer = calculatedOddEnhancers;
        //myOrder.oddsEnhancer.freshness = calculatedOddEnhancers.freshness;
        //myOrder.oddsEnhancer.strength = calculatedOddEnhancers.strength;
        //myOrder.oddsEnhancer.time = calculatedOddEnhancers.time;
        //myOrder.oddsEnhancer.profitZone = calculatedOddEnhancers.profitZone;

        return myOrder;
    }

    getRiskInTicks(risk) {
        return Math.min(risk, this.minTickSize) / this.tickValue;
    }

    getTradeSize(riskInTicks) {
        // Maximum Account Risk (in dollars) / (Trade Risk (in ticks) x Tick Value) = Trade Size
        let tradeSize = Math.floor(this.getMaxAccountRiskUSD() / (riskInTicks * this.tickValue));
        let draftTS = isFinite(tradeSize) ? tradeSize : this.contractMultiple;
        //this.log(`Tradesize: ${finalTS} | Max Account Risk \$${getMaxAccountRiskUSD()} | Trade Risk in Ticks: ${riskInTicks} | Tick Value: ${tickValue}`);
        return Math.ceil(draftTS / this.contractMultiple) * this.contractMultiple;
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

module.exports = TradingLogic;