/*
 * Copyright (c) 2020. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

//const Connection = require('deribit-v2-ws-gitchrisqueen');
//let bluebird = require('bluebird');
const utils = require('./utils');
const iDataConnector = require('./interfaces/iDataConnector');
const liveGate = require('./engine/livegate');
const {validateOrderArgs} = require('./interfaces/orderargs');
const {OrderLog} = require('./orderlog');
const {barsFromDays, bucketBounds, MONTH_MINUTES} = require('./backtest/aggregator');

const DAY_MS = 24 * 60 * 60 * 1000;
// Daily bars asked for in one chart-data request when a weekly or monthly bar is built (issue #155)
const DAYS_PER_REQUEST = 1000;

/**
 * Issue #155: true when the daily bars start at `first` and follow each other one day apart with none missing.
 * @param {Array<{time: number}>} days
 * @param {number} first
 * @returns {boolean}
 */
function daysContiguous(days, first) {
    let times = [...new Set(days.map((day) => day.time))].sort((a, b) => a - b);
    return times.every((time, i) => time === first + i * DAY_MS);
}

/**
 * Issue #155: Deribit's chart data stops at 1D, so the connector builds one week ('1W') and one calendar month ('1M')
 * from its daily bars, with the venue boundaries the backtest uses (`HistoricalDataConnector.VENUES.deribit`: Deribit's
 * day opens at 08:00 UTC, a week on Monday at 08:00 UTC, a month on the 1st at 08:00 UTC). Null for any other
 * timeframe.
 * @param timeframe
 * @returns {{minutes: number, month: boolean, offsetMinutes: number, dayOffset: number}|null}
 */
function calendarFrame(timeframe) {
    let text = String(timeframe).trim().toUpperCase();
    if (text !== '1W' && text !== '1M') {
        return null;
    }
    let offsets = require('./backtest/historicalconnector').VENUES.deribit.barOffsetsMinutes;
    let minutes = text === '1W' ? 7 * 1440 : MONTH_MINUTES;
    return {minutes: minutes, month: text === '1M', offsetMinutes: offsets[minutes], dayOffset: offsets[1440]};
}

const MAX_REJECTIONS = 1000;

const chalk = import("chalk").then(m => m.default || m);

class Deribit extends iDataConnector {

    /**
     * Utilizes a connection to the deribit API and initialized a few local variables
     * @param {Connection} deribitApi
     * @param {boolean} debug - flag used to decide when to print logging information
     */
    constructor(deribitApi, debug = false, options = {}) {
        super();
        this._debug = debug;
        this._deribitApi = deribitApi;
        // The live gate (T24, src/engine/livegate.js), decided once here from the connection's host and the
        // environment, and checked before every order: no order goes to a host other than Deribit's test network
        // unless ALLOW_LIVE_TRADING and LIVE_TRADING_HOST both allow that exact host. Fixed for the connector's life,
        // so a protective order for a position opened under it is never refused by a later change.
        const env = (options && options.env) || process.env;
        this._liveGate = liveGate.checkLiveGate(deribitApi ? deribitApi.WSdomain : undefined, env);
        // The order-event log (issue #313, src/orderlog.js): inert unless ORDER_LOG_FILE is set; throws on a bad one.
        // The client's key and secret are redacted wherever they appear in a line.
        this._orderLog = (options && options.orderLog) ||
            OrderLog.fromEnv(env, {secrets: deribitApi ? [deribitApi.key, deribitApi.secret] : []});
        this._chalk = null;
        this.loadChalk();
        // Orders the exchange or the connector refused (issue #299), newest last, capped: a long live run must not
        // grow it without bound. Same fields as the backtest's rejections.json, with the wall-clock time.
        this._rejections = [];
        // Settlement currencies other than BTC whose account total is tracked (issue #154), each with its own
        // portfolio, filled by its account summary and its portfolio channel. BTC stays in `this.portfolio`.
        this._accountCurrencies = [...new Set(((options && options.accountCurrencies) || [])
            .map((c) => String(c).toUpperCase()))].filter((c) => c !== 'BTC');
        this._portfolios = new Map();
        // When each of those portfolios was last received (wall clock ms), and the currencies whose portfolio channel
        // is subscribed: only those are re-read by refreshAccountIfOlderThan (issue #284)
        this._portfolioTimes = new Map();
        this._trackedCurrencies = new Set();
        // The error of the last stop edit that failed, {orderId, code, message}, null after an accepted one (issue
        // #252). editStopOrder keeps its Promise<boolean> contract; the engine reads this for its alert line.
        this.lastStopEditError = null;

        if (this._debug) {
            process.on("unhandledRejection", function (reason, promise) {
                /* You might start here by adding code to examine the
                   promise specified by event.promise and the reason in
                   event.reason */

                console.log(this._chalk.red.bold("[PROCESS] Unhandled Promise Rejection"));
                console.log(this._chalk.red.bold("- ".padEnd(30, '- ')));
                console.log(`Reason`);
                console.log(reason);
                console.log(`Promise`);
                console.log(promise);
                console.log(this._chalk.red.bold("- ".padEnd(30, '- ')));

            });
        }

        this.defaultPosition = {
            'leverage': 1,
            'size': 0,
            'floating_profit_loss': 0
        };

        this.instruments = new Map();
        // instrument name -> the facts the engine sizes from, read from the exchange's instrument list
        this.instrumentSpecs = new Map();
        this.currentPriceMap = new Map();

        // The position is unknown (size null) until the exchange reports it
        this.position = {'leverage': 1, 'size': null, 'floating_profit_loss': null};
        // Issue #169: when the position cache was last written (ms), size-carrying subscription messages received,
        // failed reads in a row and when the last one failed, and the read in flight (getInitialPosition)
        this._positionUpdatedAt = 0;
        this._positionMessages = 0;
        this._positionReadFailures = 0;
        this._positionReadFailedAt = 0;
        this._positionRead = null;
        // Issue #305: channel -> the callback its one registered handler calls; channels subscribed without an error
        // (issue #289: the position channel too, so a repeated subscribe never adds a second handler)
        this._channelHandlers = new Map();
        this._subscribedChannels = new Set();
        // Issue #331: channels whose last subscribe failed and that have not delivered since (one recovery line each)
        this._failedChannels = new Set();
        // Issue #155: daily channel -> (timeframe -> listener). 1D, 1W and 1M all read Deribit's daily channel
        this._dayListeners = new Map();

        this.portfolio = {
            "total_pl": 0,
            "session_upl": 0,
            "session_rpl": 0,
            "session_funding": 0,
            "portfolio_margining_enabled": false,
            "options_vega": 0,
            "options_value": 0,
            "options_theta": 0,
            "options_session_upl": 0,
            "options_session_rpl": 0,
            "options_pl": 0,
            "options_gamma": 0,
            "options_delta": 0,
            "margin_balance": 0,
            "maintenance_margin": 0,
            "initial_margin": 0,
            "futures_session_upl": 0,
            "futures_session_rpl": 0,
            "futures_pl": 0,
            "equity": 0,
            "delta_total": 0,
            "currency": "BTC",
            "balance": 0,
            "available_withdrawal_funds": 0,
            "available_funds": 0
        };

        this.orderTypes = {
            buylimit: "buy_limit",
            buystopmarket: "buy_stop_market",
            selllimit: "sell_limit",
            sellstopmarket: "sell_stop_market",
            // Market entries (the confirmation entry mode, T23)
            buymarket: "buy_market",
            sellmarket: "sell_market"
        };
    }

    async loadChalk() {
        this._chalk = await chalk;
    }

    /**
     * Calls on the end method from the _deribitApi variable.
     * @returns {Promise<void>}
     */
    async disconnect() {
        await this._deribitApi.end();
    }

    /**
     * Calls the connect and disable_cancel_on_disconnect functions of _deribitApi. Setup subscriptions
     * @returns {Promise<void>}
     */
    async init() {
        await this._deribitApi.connect()
            .then(() => {
                this.log(`${new Date} | connected`);
            })
            .catch((error) => {
                this.log(`${new Date} | could not connect`, error);
                throw new Error('Could not connect: Error: ' + error.message);
            });

        /*
        // TODO: Determine if this is necessary if you are able to keep the connection open indefinitely
        await this._deribitApi.enable_cancel_on_disconnect()
            .then(() => {
                 dbthis.log(`${new Date} | Enable cancel on disconnect`);
            })
            .catch((error) => {
                 dbthis.log(`${new Date} | Could not enable cancel on disconnect.`, error);
            });
         */

        await this._deribitApi.disable_cancel_on_disconnect()
            .then(() => {
                this.log(`${new Date} | Disable cancel on disconnect`);
            })
            .catch((error) => {
                this.log(`${new Date} | Could not disable cancel on disconnect.`, error);
            });

        // Get available instruments from the API
        await this.retrieveAPIInstruments();

        // Get the account summary so you know amounts to trade
        await this.retrieveAccountSummary();

        // Subscribe to portfolio updates so we have current amounts
        await this.subscribePortfolioUpdates();

        // Other settlement currencies only after BTC is set up, so a slow or failed one cannot delay or break it
        await Promise.all(this._accountCurrencies.map((c) => this.trackAccountCurrency(c)));
    }

    /**
     * Return Object array of valid order types
     * @returns {{sellstopmarket: string, buylimit: string, selllimit: string, buystopmarket: string}}
     */
    getOrderTypes() {
        return this.orderTypes;
    }

    /**
     * Returns the equity property value of the portfolio property
     * @returns {number}
     */
    getPortfolioEquityBTC() {
        return this.portfolio.equity;
    }

    /**
     * Returns the total profit and loss of the portfolio in bitcoin
     * @returns {number}
     */
    getPortfolioTotalPLBTC() {
        return this.portfolio.total_pl;
    }

    /**
     * Returns the account total equity in bitcoin from `portfolio.equity`.
     * Per the Deribit API docs (https://docs.deribit.com/api-reference/account-management/private-get_account_summary),
     * `equity` is `balance + futures_session_upl + futures_session_rpl + options_value`, so it already includes
     * open position P&L (`total_pl` must not be added on top). Position sizing derives realised
     * balance via `sizing.realisedBalance(total, position, currency)`.
     * @returns {number}
     */
    getAccountTotalBTC() {
        return this.getPortfolioEquityBTC();
    }

    /**
     * Account total in one settlement currency: the portfolio's `equity` alone, the same meaning as
     * `getAccountTotalBTC` (Deribit's equity already includes the open P&L). BTC is `getAccountTotalBTC()`. Any other
     * currency is NaN, never 0, until its account summary or portfolio channel has reported a finite equity; only
     * the currencies passed as `options.accountCurrencies` are fetched. Synchronous.
     * @param {string} currency
     * @returns {number}
     */
    getAccountTotal(currency) {
        const code = String(currency).toUpperCase();
        if (code === 'BTC') {
            return this.getAccountTotalBTC();
        }
        const portfolio = this._portfolios.get(code);
        return portfolio && Number.isFinite(portfolio.equity) ? portfolio.equity : NaN;
    }

    /**
     * Fetch one currency's account summary, then subscribe to its portfolio channel (issue #154). The client resolves
     * an exchange error as `{error}` instead of rejecting, so a rejection, an `{error}` reply and a summary without a
     * finite equity count as failures; the subscribe follows `_subscribeChannel`'s one reply rule (issue #331). Each
     * failure prints one `ALERT |` line, even when debug is off, and leaves the currency NaN; this never rejects. The
     * portfolio handler is registered whatever the subscribe result (issue #317); after a failed subscribe the
     * currency stays out of `_trackedCurrencies` until the channel delivers.
     * @param {string} currency  upper case, not BTC
     * @returns {Promise<void>}
     */
    async trackAccountCurrency(currency) {
        const why = (value) => (value && value.message ? value.message : JSON.stringify(value));
        let summaryFailure = null;
        try {
            const data = await this._deribitApi.get_account_summary(currency, true);
            if (data && data['result'] && Number.isFinite(data['result'].equity)) {
                this._storePortfolio(currency, data['result']);
            } else {
                summaryFailure = why(data && data.error ? data.error : data);
            }
        } catch (error) {
            summaryFailure = why(error);
        }
        if (summaryFailure !== null) {
            // Issue #331: the same `ALERT |` prefix as every failed subscribe, so one grep sees every failure
            console.error(`[Deribit.js] ALERT | Could not get ${currency} account summary: ${currency} account total ` +
                `is unknown until it reports: ${summaryFailure}`);
        }
        const channel = 'user.portfolio.' + currency.toLowerCase();
        // Issue #317: the handler is registered whatever the subscribe result, one per channel: the client subscribes a
        // failed channel again after a reconnect. A message that arrives then also proves the channel works, so the
        // currency joins the age refresh at that point.
        const subscribed = await this._subscribeChannel(channel, (data) => {
            this._storePortfolio(currency, data);
            this._trackedCurrencies.add(currency);
        });
        if (!subscribed) {
            // Fail closed, on a first subscribe and on a re-subscribe of a currency that was delivering (issue #331):
            // the total is NaN and the currency leaves _trackedCurrencies, so the #284 age refresh does not re-read
            // it; it is known again only when its channel delivers a portfolio.
            this._portfolios.delete(currency);
            this._portfolioTimes.delete(currency);
            this._trackedCurrencies.delete(currency);
            return;
        }
        this._trackedCurrencies.add(currency);
    }

    /** Keep one non-BTC currency's portfolio with the time it was received (issue #284). */
    _storePortfolio(currency, data) {
        this._portfolios.set(currency, data);
        this._portfolioTimes.set(currency, Date.now());
    }

    /**
     * Re-read one tracked non-BTC currency's account summary (issue #284). A rejection, an `{error}` reply or a
     * summary without a finite equity keeps the old portfolio and its old time, so a stale equity stays stale.
     * Never rejects.
     * @param {string} currency  upper case, not BTC
     * @returns {Promise<void>}
     */
    async refreshAccountCurrency(currency) {
        try {
            const data = await this._deribitApi.get_account_summary(currency, true);
            if (data && data['result'] && Number.isFinite(data['result'].equity)) {
                this._storePortfolio(currency, data['result']);
            } else {
                this.log(`Could not refresh ${currency} account summary:`, data && data.error ? data.error : data);
            }
        } catch (error) {
            this.log(`Could not refresh ${currency} account summary:`, error);
        }
    }

    /**
     * Equity for the risk limits (T24, docs/risk-limits.md): the portfolio's `equity` field alone, which Deribit
     * defines as the cash balance plus futures session UPL and RPL plus the options mark value
     * (https://docs.deribit.com/api-reference/account-management/private-get_account_summary),
     * so it already holds the open P&L. `time` is when the portfolio was last received (wall clock ms), or null
     * before the first one. One currency per call (issue #284): BTC by default, unchanged; any other currency is
     * its own portfolio from `options.accountCurrencies`, with its own time. A currency that is not tracked, or has
     * not reported, gives NaN and a null time, never 0 and never another currency's figure.
     * @param {string} [currency='BTC']
     * @returns {{equity: number, currency: string, time: (number|null)}}
     */
    getEquitySnapshot(currency = 'BTC') {
        const code = String(currency).toUpperCase();
        if (code === 'BTC') {
            return {equity: this.portfolio ? this.portfolio.equity : NaN, currency: 'BTC',
                time: this._portfolioUpdatedAt || null};
        }
        const portfolio = this._portfolios.get(code);
        return {equity: portfolio && Number.isFinite(portfolio.equity) ? portfolio.equity : NaN, currency: code,
            time: this._portfolioTimes.get(code) || null};
    }

    /**
     * Ask the exchange for the account summary when the portfolio is older than `maxAgeMs` (the portfolio channel
     * may only push on a change), so the risk limits keep a fresh equity. BTC as before; then each other currency
     * whose portfolio channel is subscribed, by its own age (issue #284). Never rejects.
     * @param {number} maxAgeMs
     * @returns {Promise<void>}
     */
    async refreshAccountIfOlderThan(maxAgeMs) {
        const old = (time) => Date.now() - (time || 0) > maxAgeMs;
        const work = [];
        if (old(this._portfolioUpdatedAt)) {
            work.push(this.retrieveAccountSummary());
        }
        for (const currency of this._trackedCurrencies) {
            if (old(this._portfolioTimes.get(currency))) {
                work.push(this.refreshAccountCurrency(currency));
            }
        }
        await Promise.all(work);
    }

    /**
     * Return the requested bars for instrument from start to stop in the increments designated by resolution as an array containing properties (high,low,open,close,time)
     * @param instrument
     * @param start
     * @param stop
     * @param resolution
     * @returns {Promise<*|*[]>}
     */
    async getBars(instrument, start, stop, resolution) {
        let frame = calendarFrame(resolution);
        if (frame) {
            return this._getCalendarBars(instrument, start, stop, frame);
        }
        return this._getChartBars(instrument, start, stop, resolution);
    }

    /**
     * Issue #155: weekly or monthly bars with `start <= time <= stop`, built from Deribit's daily bars through the
     * backtest's aggregator (`barsFromDays`). The days are read from the start of the period that holds `start`, so
     * the first bar is whole. The last bar may still be forming, as Deribit's own last daily bar may be. It fails
     * closed with a log line and no bars when a request failed, when a day is missing between the first and the last
     * day read, or when the days are off the 08:00 UTC grid: a week or month built from part of its days would have the
     * wrong open, high or low. No data before the instrument existed is not a failure.
     */
    async _getCalendarBars(instrument, start, stop, frame) {
        let days = [];
        for (let from = bucketBounds(start, frame).open; from <= stop; from += DAYS_PER_REQUEST * DAY_MS) {
            let read = await this._readChartBars(instrument, from,
                Math.min(from + (DAYS_PER_REQUEST - 1) * DAY_MS, stop), '1D');
            if (read === null) {
                this.log(`No ${frame.month ? 'monthly' : 'weekly'} bars: a daily bar request failed.`);
                return [];
            }
            days.push(...read);
        }
        if (!daysContiguous(days, days.length ? Math.min(...days.map((d) => d.time)) : 0)) {
            this.log(`No ${frame.month ? 'monthly' : 'weekly'} bars: a day is missing from the daily bars.`);
            return [];
        }
        let bars;
        try {
            bars = barsFromDays(days, frame);
        } catch (error) {
            this.log(`Error building ${frame.month ? 'monthly' : 'weekly'} bars from daily bars.`, error);
            return [];
        }
        return bars.filter((bar) => bar.time >= start && bar.time <= stop)
            .map((bar) => ({time: bar.time, open: bar.open, high: bar.high, low: bar.low, close: bar.close}));
    }

    async _getChartBars(instrument, start, stop, resolution) {
        let bars = await this._readChartBars(instrument, start, stop, resolution);
        return bars === null ? [] : bars;
    }

    /**
     * Chart bars as `getBars` returns them, or null when the request failed (rejected, no result, or a status other
     * than ok or no_data), so a caller can tell a failure from an empty answer (issue #155). Logs the failure.
     */
    async _readChartBars(instrument, start, stop, resolution) {
        let date = new Date();
        date.setTime(start);
        let startUTC = date.toUTCString();
        date.setTime(stop);
        let stopUTC = date.toUTCString();
        await this.log(`Getting Bars From: ${startUTC} - To: ${stopUTC}`);
        // No await: the response is processed through the .then chain below, and awaiting first made `.then` throw.
        const chart_data = this._deribitApi.get_tradingview_chart_data(instrument, start, stop, resolution)
        // Return the processed chain, not the raw API promise, so callers get the bars array.
        return chart_data.then(response => {

                let bars = [];

                if (!response.result) {
                    this.log(`Error Getting Bars from API No Results. Error: `, response.error);
                    return null;
                }
                const data = response.result;

                //dbthis.log(`Get Bars Response`);
                //dbthis.log(response);

                let nodata = data.status === 'no_data';

                if (data.status !== 'ok' && !nodata) {
                    return null;
                }


                let barsCount = nodata ? 0 : data.ticks.length;
                //dbthis.log(`Get Bars Count: ${barsCount}`);

                //let volumePresent = typeof data.cost != 'undefined';
                let ohlPresent = typeof data.open != 'undefined';

                for (let i = 0; i < barsCount; ++i) {
                    let barValue = {
                        time: data.ticks[i],
                        close: data.close[i]
                    };

                    if (ohlPresent) {
                        barValue.open = data.open[i];
                        barValue.high = data.high[i];
                        barValue.low = data.low[i];
                    } else {
                        barValue.open = barValue.high = barValue.low = barValue.close;
                    }

                    // Note: We dont care about volume. Less data to store
                    //if (volumePresent) {
                    //barValue.volume = data.cost[i];
                    //}

                    bars.push(barValue);

                }
                return bars;
            })
            .catch(async (error) => {
                this.log(`Error Getting Bars from API.`, error);
                return null;
            });
    }

    /**
     * Returns array of open orders for instrument parameter
     * @param instrument
     * @param type
     * @returns {Promise<*|null>} the API response, or null when the request failed (never an empty list on failure)
     */
    async getOpenOrders(instrument, type = "all") {
        return await this._deribitApi.get_open_orders_by_instrument(instrument, type)
            .then((data) => {
                if (!data || data['error'] || !Array.isArray(data['result'])) {
                    this.log(`getOpenOrders Error:`, data && data['error']);
                    return null;
                }
                return data;
            })
            .catch((error) => {
                this.log(`getOpenOrders Error:`, error);
                return null;
            });
    }

    /**
     * Returns array of open orders that are type stop_all for instrument parameter
     *  * @param instrument
     * @returns {Promise<*|null>} the API response, or null when the request failed
     */
    async getOpenStopOrders(instrument) {
        return await this.getOpenOrders(instrument, 'stop_all')
            .catch((error) => {
                this.log(`getOpenStopOrders Error:`, error);
                return null;
            });
    }

    /**
     * Return the position array stored from calling getInitialPosition or any subscripotion call returning the position
     *  @returns {{leverage: number, floating_profit_loss: number, size: number}}
     */
    getPosition() {
        return this.position;
    }

    /**
     * Get the initial position of the account for the given instrument from the _DataConnector API.
     * One read at a time (issue #169): a call while a read is in flight waits for that read instead of sending another.
     * When a subscription message with a size arrives while the read is in flight, the message is kept and the read's
     * answer, or its failure, is dropped: the message is at least as new as the answer, and any later change arrives
     * as its own message or is read by the age refresh. A failed read marks the size unknown, never a stale value.
     * @param instrument
     * @returns {Promise<void>}
     */
    async getInitialPosition(instrument) {
        if (!this._positionRead) {
            this._positionRead = this._readPosition(instrument).finally(() => {
                this._positionRead = null;
            });
        }
        return this._positionRead;
    }

    async _readPosition(instrument) {
        let messagesBefore = this._positionMessages;
        let failed = (message, error) => {
            this.log(message, error);
            this._positionReadFailures++;
            this._positionReadFailedAt = Date.now();
            if (this._positionMessages === messagesBefore) {
                // A failed read is not a flat position: mark the size unknown
                this.setPositionUnknown();
            }
        };
        await this._deribitApi.getPosition(instrument)
            .then((data) => {
                if (!(data && data['result'] && !data['error'])) {
                    failed(`Position read failed. Position unknown.`, data && data['error']);
                } else if (this._positionMessages === messagesBefore) {
                    this.position = data['result'];
                    this._positionUpdatedAt = Date.now();
                    this._positionReadFailures = 0;
                }
            })
            .catch((error) => {
                failed(`Could not Get Initial Position Error:`, error);
            });
    }

    setPositionUnknown() {
        this.position = Object.assign({}, this.position, {'size': null, 'floating_profit_loss': null});
    }

    /**
     * Optional method (issue #169): re-read the position through `getInitialPosition` when its size is unknown, or
     * when the cache was last written (a REST read, or a subscription message that carried a size) more than
     * `maxAgeMs` ago, so a lost update or a failed subscription is not trusted for long. After failed reads it waits
     * 1 s, then 2 s, 4 s and so on up to `maxAgeMs`, before it reads again, so a throttled or failing endpoint is not
     * asked once per poll. A failed read leaves the size unknown, never the old number. Never rejects.
     * @param {string} instrument
     * @param {number} maxAgeMs
     * @returns {Promise<void>}
     */
    async refreshPositionIfOlderThan(instrument, maxAgeMs) {
        let now = Date.now();
        let failures = this._positionReadFailures;
        if (failures > 0 && now - this._positionReadFailedAt < Math.min(1000 * 2 ** (failures - 1), maxAgeMs)) {
            return;
        }
        let size = this.position['size'];
        if (size === null || size === undefined || now - this._positionUpdatedAt > maxAgeMs) {
            await this.getInitialPosition(instrument);
        }
    }

    /**
     * Returns the instruments available from the api as map object. Should have info for property BTC-PERPETUAL at minimum
     * @returns {Map}
     */
    getInstruments() {
        return this.instruments;
    }

    /**
     * Optional method: the instrument facts the engine sizes from (tick size, contract size in USD, inverse or
     * linear, minimum size, taker fee, settlement currency), from the exchange's own instrument list.
     * @param {string} instrument
     * @returns {Object|undefined} undefined until the list is loaded or when the exchange gave an incomplete entry
     */
    getInstrumentSpec(instrument) {
        return this.instrumentSpecs.get(instrument);
    }

    /**
     * Stores the given price for the instrument to the currentPriceMap
     * @param instrument
     * @param price
     */
    setCurrentPriceStored(instrument, price) {
        this.currentPriceMap.set(instrument, price);
    }

    /**
     * Returns the value of the current price for the given instrument stored in a Map object
     * @param instrument
     * @returns {number}
     */
    getCurrentPriceStored(instrument) {
        return parseFloat((this.currentPriceMap.has(instrument)) ? this.currentPriceMap.get(instrument) : 0);
    }

    /**
     * Returns the current price for the given instrument live from the deribit API
     * @param instrument
     * @returns {Promise<*>}
     */
    async getCurrentPriceLive(instrument) {
        return await this._deribitApi.get_ticker(instrument)
            .then((data) => {
                if (data['result']) {
                    return data['result']['mark_price'];
                } else {
                    return 0;
                }

                // dbthis.log(`Close Position(s) Result: ${JSON.stringify(data)}`);
            })
            .catch((error) => {
                this.log(`Could Not Get Current Price for ${instrument}`, error);
            });
    }

    /**
     * Calls methods getInitialPosition(),subscribePositionChanges(), and subscribeTicker() with instrument as parameter to each
     * @param instrument
     * @returns {Promise<void>}
     */
    async setupPositionSubscriptions(instrument) {

        await this.getInitialPosition(instrument);

        await this.log(`My Position: ${JSON.stringify(await this.getPosition())}`);

        // Subscribe to Users Changes (updates related to orders, trades, etc)
        await this.subscribePositionChanges(instrument);

        // Subscribe to ticker for current price updates
        await this.subscribeTicker(instrument);
    }

    async subscribePositionChanges(instrument) {
        let channel = 'user.changes.' + instrument + '.100ms';

        // Issue #289: the handler is registered before the subscribe, whatever its result, and once per channel. The
        // client keeps a failed channel in its list and subscribes it again after a reconnect, so messages can arrive.
        // Issue #331: through _subscribeChannel, so the position channel has the same reply rule, ALERT line (issue
        // #169) and recovery line as the others. Until it delivers, the engine's age refresh keeps the cache current.
        await this._subscribeChannel(channel, (data) => this._onPositionChange(instrument, channel, data));
    }

    async _onPositionChange(instrument, channel, data) {
        await this.log(`Data from channel: ${channel}: ${JSON.stringify(data)}`);
        if (data['positions']) {
            if (data['positions'][0]) {
                let position = data['positions'][0];
                this.position['leverage'] = (position['leverage']) ? position['leverage'] : this.position['leverage'];
                // size and floating_profit_loss can legitimately be 0 (flat), so only skip missing values
                for (const key of ['size', 'floating_profit_loss']) {
                    if (position[key] !== undefined && position[key] !== null) {
                        this.position[key] = position[key];
                    }
                }
                if (position['size'] !== undefined && position['size'] !== null) {
                    this._positionUpdatedAt = Date.now();
                    this._positionMessages++;
                }
                await this.log(`Position Update: ${JSON.stringify(this.position)}`);
            } else {
                await this.log(`No Positions Returned. Getting Directly.`);
                await this.getInitialPosition(instrument);
            }
        } else {
            await this.log(`No Position Change`);
        }
    }

    async subscribePortfolioUpdates() {
        await this._subscribeChannel('user.portfolio.btc', (data) => {
            this.portfolio = data;
            this._portfolioUpdatedAt = Date.now();
            //dbthis.log(`Portfolio Update: `, this.portfolio);
        });
    }

    async subscribeBars(instrument, timeframe, onCallback) {
        let frame = calendarFrame(timeframe);
        if (!frame && timeframe !== '1D') {
            await this._subscribeChannel("chart.trades." + instrument + "." + timeframe, onCallback);
            return;
        }
        // Issue #155: 1D, 1W and 1M share Deribit's daily channel. Its one handler passes each message to the listener
        // of each of them; a later subscribe for the same timeframe replaces that timeframe's listener only.
        let channel = "chart.trades." + instrument + ".1D";
        if (!this._dayListeners.has(channel)) {
            this._dayListeners.set(channel, new Map());
        }
        let listeners = this._dayListeners.get(channel);
        listeners.set(frame ? String(timeframe).trim().toUpperCase() : '1D',
            frame ? await this._calendarListener(instrument, frame, onCallback) : onCallback);
        // Each listener runs on its own: one that throws or rejects is logged and never stops or fails the others
        await this._subscribeChannel(channel, (data) => Promise.all([...listeners].map(([name, listener]) =>
            Promise.resolve().then(() => listener(data))
                .catch((error) => this.log(`The ${name} bar listener failed on a daily update.`, error)))));
    }

    /**
     * Issue #155: a daily-channel listener that turns each daily update into the update of the week or month that
     * holds it, built with `barsFromDays` from the days of that period. A bar is sent only when the days held run from
     * the period's first day to the update with none missing. Otherwise (a failed or empty first read, the first update
     * of a new period that is not its first day, days missed during a reconnect) the days are read again first; if they
     * are still incomplete, no bar is sent and a line is logged, and the next update tries again. An update for an
     * earlier period is ignored.
     * @returns {Promise<function(Object)>}
     */
    async _calendarListener(instrument, frame, onCallback) {
        let name = frame.month ? '1M' : '1W';
        let days = new Map();
        // Days from the period open to `to` that the listener does not hold yet (a live update is never overwritten)
        let read = async (to) => {
            for (const day of (await this._readChartBars(instrument, bucketBounds(to, frame).open, to, '1D')) || []) {
                if (!days.has(day.time)) {
                    days.set(day.time, day);
                }
            }
        };
        await read(Date.now());
        return async (data) => {
            let tick = data ? Number(data.tick) : NaN;
            if (!Number.isFinite(tick)) {
                return undefined;
            }
            let period = bucketBounds(tick, frame).open;
            let current = days.size > 0 ? bucketBounds(Math.max(...days.keys()), frame).open : period;
            if (period < current) {
                return undefined;
            }
            if (period > current) {
                days.clear();
            }
            days.set(tick, {time: tick, open: data.open, high: data.high, low: data.low, close: data.close,
                volume: data.volume});
            if (!daysContiguous([...days.values()], period)) {
                await read(tick);
                if (!daysContiguous([...days.values()], period)) {
                    this.log(`${name} bar not sent: the daily bars from the period open to ${tick} are incomplete.`);
                    return undefined;
                }
            }
            // The days run from the period open one day apart: they are on the daily grid, so barsFromDays accepts
            // them
            let bars = barsFromDays([...days.values()], frame);
            let bar = bars[bars.length - 1];
            return onCallback({tick: bar.time, open: bar.open, high: bar.high, low: bar.low, close: bar.close,
                volume: bar.volume});
        };
    }

    async subscribeTicker(instrument) {
        let channel = 'ticker.' + instrument + '.100ms';
        // Issue #305: guarded by a subscribe that worked, not by a stored price, so a failed first subscribe is retried
        if (!this._subscribedChannels.has(channel)) {
            await this._subscribeChannel(channel, (data) => {
                if (data['mark_price']) {
                    this.setCurrentPriceStored(instrument, data['mark_price']);
                }
            });
        } else {
            await this.log(`Already Subscribed to ${channel}`);
        }

    }

    async subscribeOrderUpdates(instrument, onCallback) {
        // Issue #313: every message is logged before the engine sees it
        await this._subscribeChannel('user.orders.' + instrument + '.100ms', (data) => {
            this._orderLog.recordChannel(data);
            return onCallback(data);
        });
    }

    /**
     * Issue #313: log one order call. `order_sent` before the request; then `order_accepted` with the order the
     * exchange returned, or `order_refused` with the reason. Returns the function that logs the outcome.
     */
    _logCall(fields) {
        const base = Object.assign({source: 'call'}, fields);
        this._orderLog.record('order_sent', base);
        return (data, error) => {
            const order = (data && data.result && data.result.order) || {};
            this._orderLog.record(error ? 'order_refused' : 'order_accepted', Object.assign({}, base, {
                order_id: base.order_id || order.order_id, state: order.order_state,
                filled_amount: order.filled_amount, average_price: order.average_price,
                reason: error || undefined}));
        };
    }

    /**
     * Issue #317: register `onMessage` as the one handler for `channel`; a later call points that handler at the new
     * `onMessage` and never adds a second one to the client.
     * @param {string} channel
     * @param {function} onMessage
     */
    _registerChannelHandler(channel, onMessage) {
        const registered = this._channelHandlers.has(channel);
        this._channelHandlers.set(channel, onMessage);
        if (!registered) {
            this._deribitApi.on(channel, (data) => {
                // Issue #331: the first message after a failed subscribe prints one recovery line, before the handler
                // runs, so a handler that throws cannot hide it
                if (this._failedChannels.delete(channel)) {
                    console.error(`[Deribit.js] ALERT | Recovered ${channel}: its first message arrived after a ` +
                        'failed subscribe.');
                }
                return this._channelHandlers.get(channel)(data);
            });
        }
    }

    /** Issue #317: what a failed subscribe of `channel` costs, for its ALERT line. */
    _subscribeFailureEffect(channel) {
        if (channel.startsWith('user.orders.')) {
            return 'Fills and cancels reach the engine only by polling until the channel comes back.';
        }
        if (channel === 'user.portfolio.btc') {
            return 'The account total is re-read when older than the age limit.';
        }
        if (channel.startsWith('user.portfolio.')) {
            const currency = channel.slice('user.portfolio.'.length).toUpperCase();
            return `The ${currency} account total is unknown and not re-read until the channel delivers.`;
        }
        if (channel.startsWith('user.changes.')) {
            return 'The position is re-read when older than the age limit.';
        }
        if (channel.startsWith('ticker.')) {
            return 'The stored price is not updated until the channel comes back.';
        }
        return 'No new bars arrive until the channel comes back.';
    }

    /**
     * Issue #305: register one handler for `channel`, whatever the subscribe result, then subscribe. The client keeps a
     * failed channel in its list and subscribes it again after a reconnect, so its messages can still arrive. A later
     * call points the handler at its own `onMessage` and never adds a second handler. The subscribe works only when
     * the reply's `result` lists the channel (issue #331, one rule for every channel): a rejection, a resolved
     * JSON-RPC error, and a reply that is empty or omits the channel are failures. Each failure gives one log line and
     * one always-printed ALERT line (issue #317) that name the channel. The first message after it prints one
     * recovery line. Never rejects.
     * @param {string} channel
     * @param {function} onMessage
     * @returns {Promise<boolean>} whether the subscribe worked
     */
    async _subscribeChannel(channel, onMessage) {
        this._registerChannelHandler(channel, onMessage);
        try {
            const data = await this._deribitApi.subscribe('private', channel);
            if (data && data['error']) {
                throw new Error(data['error']['message'] || JSON.stringify(data['error']));
            }
            if (!data || !Array.isArray(data['result']) || !data['result'].includes(channel)) {
                throw new Error('the subscribe reply does not list the channel');
            }
        } catch (error) {
            this._subscribedChannels.delete(channel);
            this._failedChannels.add(channel);
            await this.log(`Could Not Subscribe to Channel: ${channel}`, error);
            // Issue #317: always printed, whatever the debug setting, once per failed call (never per poll), like the
            // position channel (issue #169)
            console.error(`[Deribit.js] ALERT | Could not subscribe to ${channel}: ` +
                `${(error && error.message) || error}. ${this._subscribeFailureEffect(channel)}`);
            return false;
        }
        this._subscribedChannels.add(channel);
        await this.log(`Subscribed To Channel: ${channel}`);
        return true;
    }

    /**
     * Retrieves the account summary data and stores to portfolio property.
     */
    async retrieveAccountSummary() {
        await this._deribitApi.get_account_summary('BTC', true)
            .then((data) => {
                if (data['result']) {
                    this.portfolio = data['result'];
                    this._portfolioUpdatedAt = Date.now();
                }
                this.log(`Account Summary Retrieved: ${JSON.stringify(this.portfolio)}`);
            })
            .catch((error) => {
                this.log(`Could not get Account Summary Error:`, error);
            });
    }

    /**
     * Retrieve the instruments available from the deribit api and store them to the instruments (map) property
     */
    async retrieveAPIInstruments() {
        this.instruments = new Map();
        this.instrumentSpecs = new Map();
        await this._deribitApi.get_instruments('BTC', 'future', false)
            .then(async (data) => {
                //dbthis.log(`Data from _deribitApi.get_instruments(): ${JSON.stringify(data)}`);
                if (data['result']) {
                    for (let i = 0; i < data['result'].length; ++i) {
                        let instrumentName = data['result'][i]['instrument_name'];
                        let spec = Deribit.specFromInstrument(data['result'][i]);
                        if (spec) {
                            this.instrumentSpecs.set(instrumentName, spec);
                        }
                        //dbthis.log(`Instrument Name : ${instrumentName}`);
                        let bookSummaryArray = await this._deribitApi.get_book_summary_by_instrument(instrumentName)
                            .then((bookSummaryData) => {
                                if (bookSummaryData['result']) {
                                    return bookSummaryData['result'][0];
                                }
                            })
                            .catch((error) => {
                                this.log(`Could not get Book Summary Error:`, error.message);
                                return {'volume': 0, 'open_interest': 0};
                            });
                        //dbthis.log(`Instrument (${instrumentName}) Book Summary: ${JSON.stringify(bookSummaryArray)}`);
                        this.instruments.set(instrumentName, bookSummaryArray);
                    }
                    //dbthis.log(`Instruments Retrieved: ${JSON.stringify([...this.instruments.entries()])}`);
                }
            })
            .catch((error) => {
                this.log(`Could not get Instruments Error:`, error.message);
            });
    }

    /**
     * Change size and trigger price of a resting stop order
     * @param orderId
     * @param orderSizeUSD
     * @param stopPrice
     * @returns {Promise<boolean>} true when the exchange accepted the edit, false on error. On false the error is kept
     *     in `lastStopEditError` as {orderId, code, message} (code null when there is none); true clears it.
     */
    async editStopOrder(orderId, orderSizeUSD, stopPrice) {
        const logged = this._logCall({action: 'edit', order_id: orderId, amount: orderSizeUSD, price: stopPrice});
        const failed = (error) => {
            logged(null, error);
            this.log(`Could Not Edit Stop Order: ${orderId}`, error);
            const e = error !== null && typeof error === 'object' ? error : {message: error};
            this.lastStopEditError = {orderId: orderId, code: e.code !== undefined ? e.code : null,
                message: e.message !== undefined ? String(e.message) : JSON.stringify(e)};
            return false;
        };
        return await this._deribitApi.editOrder(orderId, orderSizeUSD, false, stopPrice)
            .then((data) => {
                // The client resolves JSON-RPC errors instead of rejecting them
                if (data && data['error']) {
                    return failed(data['error']);
                }
                this.lastStopEditError = null;
                logged(data);
                return true;
            })
            .catch(failed);
    }

    /**
     * Close the position on the instrument at market
     * @param instrument
     * @returns {Promise<boolean>} true when the exchange accepted the close, false on error
     */
    async closeOpenPosition(instrument) {
        const logged = this._logCall({action: 'close_position', instrument: instrument, type: 'market'});
        return await this._deribitApi.close_position(instrument, 'market')
            .then((data) => {
                //dbthis.log(`Position(s) Closed`);
                this.log(`Close Position(s) Result: ${JSON.stringify(data)}`);
                // The client resolves JSON-RPC errors instead of rejecting them
                logged(data, data && data['error']);
                return !(data && data['error']);
            })
            .catch((error) => {
                logged(null, error);
                this.log(`Could Not Close Open Position`, error);
                return false;
            });
    }

    /**
     * Cancel every open order with the given label
     * @param label
     * @returns {Promise<boolean>} true when the exchange accepted the cancel, false on error
     */
    async cancelByLabel(label) {
        const logged = this._logCall({action: 'cancel_by_label', label: label});
        return await this._deribitApi.cancel_order_by_label(label)
            .then((data) => {
                // The client resolves JSON-RPC errors instead of rejecting them
                logged(data, data && data['error']);
                if (data && data['error']) {
                    this.log(`Could Not Cancel By Label: ${label}`, data['error']);
                    return false;
                }
                return true;
            })
            .catch((error) => {
                logged(null, error);
                this.log(`Could Not Cancel By Label: ${label}`, error);
                return false;
            });
    }

    /** The live gate decided at construction (T24): {allowed, host, testnet, message}. */
    getLiveGate() {
        return Object.assign({}, this._liveGate);
    }

    /** The recorded order rejections, oldest first: {time, uid, label, order_type, reason}. A copy. */
    getRejections() {
        return this._rejections.map((r) => Object.assign({}, r));
    }

    _recordRejection(label, orderType, error) {
        const parts = String(label).split('|');
        parts.pop();
        this._rejections.push({time: Date.now(), uid: parts.join('|'), label: label, order_type: orderType,
            reason: error && error.message ? error.message : String(error)});
        if (this._rejections.length > MAX_REJECTIONS) {
            this._rejections.shift();
        }
    }

    async placeOrder(instrument, orderType, orderSizeUSD, price, label = "tradingapp", reduceOnly = false) {
        // Issue #313: _placeOrder logs `order_sent` once the checks pass; this logs how the call ended
        const call = {logged: null};
        try {
            const response = await this._placeOrder(instrument, orderType, orderSizeUSD, price, label, reduceOnly,
                call);
            call.logged(response);
        } catch (error) {
            this._recordRejection(label, orderType, error);
            if (call.logged) {
                call.logged(null, error);
            } else {
                // Refused before anything was sent (the live gate or the argument checks)
                const [side, type] = String(orderType).split(/_(.*)/);
                this._orderLog.record('order_refused', {source: 'call', action: 'place', instrument: instrument,
                    label: label, side: side, type: type, amount: orderSizeUSD, price: price, reason: error});
            }
            throw error;
        }
    }

    async _placeOrder(instrument, orderType, orderSizeUSD, price, label, reduceOnly, call = {}) {
        if (!this._liveGate.allowed) {
            // Live gate (T24): refuse before anything reaches the exchange
            throw new Error(this._liveGate.message);
        }
        if (!Object.values(this.orderTypes).includes(orderType)) {
            // Reject before anything is sent, as SimBroker does, so the caller never records an order that is not there
            throw new Error(`Deribit: unsupported order type ${orderType}`);
        }
        // Same checks, same messages as SimBroker (issue #258), before any request is built
        validateOrderArgs('Deribit', orderType, orderSizeUSD, price, label);

        let orderLabelArray = label.split('|');
        let orderSETType = orderLabelArray.pop(); // Is this a stop, entry, or target
        let dOrderType = orderType.replace(/buy_|sell_/g, '');
        orderSizeUSD = parseFloat(orderSizeUSD);
        price = parseFloat(price);
        //dbthis.log(`_DataConnector Order Type: ${dOrderType}`);
        let orderOptions = {
            "instrument_name": instrument,
            "amount": orderSizeUSD,
            "type": dOrderType,
            "label": label,
            "price": price
        };

        // NOTE: Dont use reduce. That is what the target and stops are for in the bracket order. If you do and there is another bracket order in between a previous one it will only reduce the the offset and mess up the encompassing bracket order size.
        // UPDATE (issue #47): TradingLogic now allows only one bracket per instrument and places the stop and target
        // only after the entry fills, sized to the filled amount. Brackets no longer overlap, so stop and target are
        // reduce_only: a leg can never open a position in the opposite direction.
        if (reduceOnly || orderSETType === 'stop' || orderSETType === 'target') {
            orderOptions['reduce_only'] = true; // This will cause stop orders to only reduce the position size. That way we wont stop higher than our current position
        }

        const [side, type] = orderType.split(/_(.*)/);
        call.logged = this._logCall({action: 'place', instrument: instrument, label: label, side: side, type: type,
            amount: orderSizeUSD, price: /market$/.test(orderType) && !/stop/.test(orderType) ? undefined : price});
        let placed;
        //dbthis.log(`Order Options: `,orderOptions);
        switch (orderType) {
            case this.orderTypes.buystopmarket:
                orderOptions = utils.removePriceOption(orderOptions);
                //dbthis.log(`Order Options (After Remove Price): `,orderOptions);
                orderOptions['stop_price'] = price;
                orderOptions['trigger'] = "mark_price";
            // falls through
            case this.orderTypes.buymarket:
                if (orderType === this.orderTypes.buymarket) {
                    // A market order carries no price
                    orderOptions = utils.removePriceOption(orderOptions);
                }
            // falls through
            case this.orderTypes.buylimit:
                // Place buy order
                await this.log(this._chalk.rgb(0, 255, 0)(`Placing ${orderType} | Options: ${JSON.stringify(orderOptions)}`));
                await this._deribitApi.buy(orderOptions)
                    .then((response) => {
                        if (response.error) {
                            throw new Error(JSON.stringify(response.error));
                        }
                        placed = response;
                        //dbthis.log('Buy Response: ', response);
                        this.log(this._chalk.rgb(69, 255, 0)(`${orderType} | ${label} | placed.`));
                    })
                    .catch((error) => {
                        this.log(this._chalk.rgb(255, 69, 0)(`placeOrder(${orderType},...) | Options: ${JSON.stringify(orderOptions)} Error: ${error.message}`));
                        throw new Error(error.message);
                    });
                break;
            case this.orderTypes.sellstopmarket:
                orderOptions = utils.removePriceOption(orderOptions);
                //dbthis.log(`Order Options (After Remove Price): `,orderOptions);
                orderOptions['stop_price'] = price;
                orderOptions['trigger'] = "mark_price";
            // falls through
            case this.orderTypes.sellmarket:
                if (orderType === this.orderTypes.sellmarket) {
                    // A market order carries no price
                    orderOptions = utils.removePriceOption(orderOptions);
                }
            // falls through
            case this.orderTypes.selllimit:
                // Place sell order
                await this.log(this._chalk.rgb(255, 0, 0)(`Placing ${orderType} | Options: ${JSON.stringify(orderOptions)}`));
                await this._deribitApi.sell(orderOptions)
                    .then((response) => {
                        if (response.error) {
                            throw new Error(JSON.stringify(response.error));
                        }
                        placed = response;
                        //dbthis.log('Sell Response: ', response);
                        this.log(this._chalk.rgb(255, 0, 0)(`${orderType} | ${label} | placed.`));
                    })
                    .catch((error) => {
                        this.log(this._chalk.rgb(32, 178, 170)(`placeOrder(${orderType},...) | Options: ${JSON.stringify(orderOptions)} Error: ${error.message}`));
                        throw new Error(error.message);
                    });
                break;
            default:
                // Unreachable while the type check above and this switch agree; fails loudly if they drift apart
                throw new Error(`Deribit: unsupported order type ${orderType}`);
        }
        return placed;
    }

    isLoggedIn() {
        return this._deribitApi.authenticated;
    }

    /**
     * Send message to console using utils function
     * @param message
     * @param variable
     */
    async log(message, variable = false) {
        if (this._debug) {
            await utils.log(`[Deribit.js]`, message, variable, '#008000');
        }
    }

    /**
     * The sizing facts of one entry of the exchange's instrument list (`get_instruments`), or null when a field
     * the engine needs is missing or not a positive number. Fields: tick_size, contract_size (USD for an inverse
     * contract), taker_commission (a fraction), settlement_currency, instrument_type ('linear' or 'reversed').
     * @param {Object} entry
     * @returns {Object|null}
     */
    static specFromInstrument(entry) {
        const positive = (x) => typeof x === 'number' && Number.isFinite(x) && x > 0;
        if (!entry || !positive(entry.tick_size) || !positive(entry.contract_size) ||
            !(typeof entry.taker_commission === 'number' && entry.taker_commission >= 0) ||
            typeof entry.settlement_currency !== 'string' || !entry.settlement_currency) {
            return null;
        }
        return {
            name: entry.instrument_name, inverse: entry.instrument_type !== 'linear', tickSize: entry.tick_size,
            contractSize: entry.contract_size, settlementCurrency: entry.settlement_currency.toUpperCase(),
            takerFee: entry.taker_commission,
            minSize: positive(entry.min_trade_amount) ? entry.min_trade_amount : entry.contract_size
        };
    }
}

module.exports = Deribit;
//export default Deribit;