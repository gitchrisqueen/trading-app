/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// TradeManager: the order side of the engine. It owns the order queue, bracket placement and the bracket state
// machine merged in PR #77 (entry first, reduce_only protective legs after the fill, one bracket per instrument,
// reconcile on every poll), missed entries, trail stops and the clean-up of broken brackets.
//
// The code was moved here from `src/tradinglogic.js` (task T17) without rewriting it. It talks to the exchange
// only through a Broker (`src/interfaces/iBroker.js`): the order, position and account methods of the connector.
//
// Strategy values it needs (current price, instrument, sizing, the bracket uid and label helpers, the clock,
// the log) come from its host, the TradingLogic that owns it, and are read on every call, so a test that
// replaces one of the host's methods or timeframes still sees the change. Parameters are the host's `params`.

const tlUtils = require('../utils');
const zones = require('./zones');
const candles = require('./candles');
const exits = require('./exits');
const zoneBreak = require('./zonebreak');
const tradePlan = require('./tradeplan');
const freshness = require('./freshness');
const oddsEnhancers = require('./oddsenhancers');
const otaScore = require('./otascore');

/**
 * What a TradeManager reads from its host (TradingLogic implements all of it).
 * @typedef {Object} TradeManagerHost
 * @property {Object} params                     the engine parameters (src/engine/params.js)
 * @property {{now: function(): number}} clock
 * @property {*} LTF                             the trading timeframe
 * @property {function(*): string} getInstrumentByTimeFrame
 * @property {function(*): number} getCurrentPrice
 * @property {function(*): (Array|false)} getFreshDemandTimeFrame
 * @property {function(*): (Array|false)} getFreshSupplyTimeFrame
 * @property {function(Object): {size: number, reason: (string|null)}} getBracketTradeSize
 * @property {function(Object): number} getBORisk
 * @property {function(Object): number} getBOReward
 * @property {function(Object): number} getBORRratio
 * @property {function(Object): number} getBracketOrderOddsEnhancerScore
 * @property {function(Object, number, number): string} getBOUID
 * @property {function(string): Object} getBracketOrderLabelAsArray
 * @property {function(string, *=): void} log
 * @property {function(): number} [getTickSize]             tick size of the order instrument (spec exit rules)
 * @property {function(*): Array<Object>} [getClosedBars]   closed bars of a timeframe, oldest first (trail)
 * @property {function(*, number): Array<Object>} [getBars] bars of a timeframe from a time to now (variant V03)
 * @property {function(*): Object} [getZoneMapFor]          zone maps of a timeframe (trail)
 * @property {function(*): Array<Object>} [getInvalidatedZones] zones removed by invalidation, when the zone
 *                                                          detection keeps them (trail)
 * @property {Object} riskLimits                 the risk limits (src/engine/risklimits.js, T24); without them no
 *                                               entry is placed
 * @property {function(): number} [getRiskEquity] equity for the risk limits (realised plus unrealised), or NaN
 * @property {function(): number} [getRiskShare]  the share of equity one trade risks at most (sizing)
 * @property {function(*, number): ({visits: number, inVisit: boolean}|null)} [getZoneFreshness] the visits to a zone
 *                                               now, by timeframe and the zone's first bar time, or null when the
 *                                               engine no longer holds the zone (issue #193)
 */

// Issue #252 (docs/risk-limits.md, "Failed stop edits"): a trail or breakeven stop edit that keeps failing is retried
// on every poll. Its alert prints on failures 1 and 3 and on every STOP_EDIT_ESCALATE_AT-th; at STOP_EDIT_ESCALATE_AT
// in a row the engine halts new entries through the risk limits.
const STOP_EDIT_ESCALATE_AT = 10;
// Issue #252: after a refused stop cut (fitStopToPosition) the cut is tried once more, on a poll at least this long
// after the refusal, before the rest is closed at market
const STOP_FIT_RETRY_MS = 1000;
// The longest exchange error message put on an alert line
const ALERT_REASON_MAX = 200;

/** An error message on one line: whitespace runs made one space, at most ALERT_REASON_MAX characters. */
function alertReason(text) {
    return String(text).replace(/\s+/g, ' ').trim().slice(0, ALERT_REASON_MAX);
}

/**
 * Why a stop edit that resolved false failed: 'refused', plus the error the connector kept when it is for this order
 * (`lastStopEditError`, issue #252: the Deribit connector keeps one, the simulated broker does not).
 * @param {{orderId: *, code: *, message: *}|null|undefined} kept - the broker's lastStopEditError
 * @param orderId - the order just edited
 * @returns {string}
 */
function stopEditRefusal(kept, orderId) {
    if (!kept || kept.orderId !== orderId) {
        return 'refused';
    }
    let code = [null, undefined].includes(kept.code) ? '' : ` ${kept.code}`;
    return `refused, ${code ? 'exchange ' : ''}error${code} ${alertReason(kept.message)}`;
}

class TradeManager {

    /**
     * @param {iBroker} broker - order, position and account methods (the data connector)
     * @param {TradeManagerHost} host
     */
    constructor(broker, host) {
        this.broker = broker;
        this.host = host;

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
        // Uids of brackets this process has finished (oldest first, at most params.finishedUidsLimit).
        // A finished uid is never placed again, and a late or replayed update for it never arms legs (issue #121).
        // Under `exitRules: 'legacy'` it is never queued again either, so one zone pair at one stop, entry and target
        // is traded at most once per process lifetime. Under the spec rules (issue #193) whether a zone pair trades
        // again is decided by its score with the freshness of then; a new trade whose uid equals a finished one gets
        // a repeat marker in its label (`unusedLabel`).
        this._finishedUids = new Set();
        // Finished uids whose repeat signal has already been logged (one line per uid, not one per bar)
        this._repeatRefusalLogged = new Set();
        // False while the last open-orders fetch failed: the book is unknown, so no new bracket may open
        this._ordersKnown = true;
        // Issue #277: true from start-up until this process opens its first bracket. Meanwhile a resting entry that
        // no bracket owns (left by a previous process) is cancelled by cancelUnownedEntries.
        this._startupSweep = true;
        // Spec exit rules (T23): the best price seen per filled bracket uid, for the breakeven trigger. Kept in
        // memory only: after a restart it starts again from the current price, so a breakeven level reached before
        // the restart and given back is not applied (the stop stays where it is, the safe side).
        this._bestPrice = new Map();
        // Spec exit rules (T23): when each bracket uid's entry first filled (or, after a restart, when this process
        // first saw its legs). The technical trail counts only zone violations after it. Memory only.
        this._filledAt = new Map();
        // Risk limits (T24): loss at the stop of each placed bracket, as a share of equity, until it is released
        this._openRisk = new Map();
        // Risk limits (T24): equity when each bracket's legs were first armed, for its result (the loss streak)
        this._tradeEquity = new Map();
        // Risk limits (T24): true once the open position was closed for the current halt (flattenOnHalt)
        this._haltFlattened = false;
        this._riskRefusalLogged = null;
        // Partial target (V08b): per bracket uid whose partial leg has filled, {entryFilled, filled, complete}: the
        // entry amount the legs were armed for, the partial leg's cumulative fill, and whether it filled completely
        this._partial = new Map();
        // Partial target (V08b): the stop size last sent per uid when the stop was cut to the position
        this._stopFitSent = new Map();
        // Issue #151: failed trail or breakeven stop edits in a row, per uid (moveStop), for the alert line
        this._stopEditFailures = new Map();
        // Issue #252: per uid whose stop cut was refused once, the time from which the one retry may run
        this._stopFitRetry = new Map();
        // Variant V03 (zoneTradeMode 'break_retest'): the setup of each queued break bracket, by uid, until its retest
        // window ends (expireBreakRetests). Always empty under the reversal rules.
        this.breakRetests = new Map();
        // Zone pairs (issue #193, spec rules only): what each bracket's score was built on, by uid, from the decision
        // that queued it until it leaves the queue or the exchange: {enhancers, timeframe, zoneKey, visits}. A
        // bracket queued without it (a direct call) is not re-scored.
        this._scored = new Map();
        // Counts for a backtest report (issue #193): brackets dropped because their score no longer met the minimum
        // (queued, or an entry resting on the exchange), queued brackets replaced by a newer decision for their zone
        // pair, and decisions not queued because their zone pair already had a bracket on the exchange
        this.zonePairCounts = {staleQueuedDropped: 0, staleEntriesCancelled: 0, queuedReplaced: 0, pairBusySkipped: 0};
    }

    /**
     * The partial target leg's label for a uid (V08b), or false when partial targets are off, so every cancel call
     * of a run without them is unchanged.
     * @param uid
     * @returns {string|false}
     */
    partialLabel(uid) {
        return exits.partialTarget(this.params) === null ? false : uid + '|ptgt';
    }

    /** Size step of the order instrument (contract size): the host's sizing spec, else `contractMultiple`. */
    sizeStep() {
        let spec = null;
        try {
            spec = typeof this.host.getSizingSpec === 'function' ? this.host.getSizingSpec() : null;
        } catch (e) {
            spec = null;
        }
        return spec && spec.sizeStep > 0 ? spec.sizeStep : this.params.contractMultiple;
    }

    /**
     * Risk limits (T24): feed the host's current equity to the limits. Never throws.
     */
    observeRiskEquity() {
        let risk = this.host.riskLimits;
        if (!risk) {
            return;
        }
        let equity = NaN;
        try {
            equity = typeof this.host.getRiskEquity === 'function' ? this.host.getRiskEquity() : NaN;
        } catch (e) {
            equity = NaN;
        }
        risk.observeEquity(equity);
    }

    /**
     * Risk limits (T24): ask the broker for a fresh account summary when its equity is older than half of
     * `maxEquityAgeMs` (only brokers that offer `refreshAccountIfOlderThan`, the exchange connector). Never throws.
     * @returns {Promise<void>}
     */
    async refreshRiskEquity() {
        if (typeof this.broker.refreshAccountIfOlderThan !== 'function') {
            return;
        }
        try {
            await this.broker.refreshAccountIfOlderThan(this.params.maxEquityAgeMs / 2);
        } catch (e) {
            this.log(`Risk limits: account refresh failed`, e);
        }
    }

    /**
     * Risk limits (T24): open positions for the limit: 1 when a bracket is active or the position is not flat
     * (an unknown position counts as open), else 0. The engine holds one bracket per instrument.
     * @returns {number}
     */
    openPositionCount() {
        if (this.activeBracket) {
            return 1;
        }
        return this.readPositionSize() === 0 ? 0 : 1;
    }

    /**
     * Risk limits (T24): the loss at the stop of the open trades, as a share of equity. A bracket adopted after a
     * restart has no recorded figure and counts as the most one trade may risk.
     * @returns {number}
     */
    openRiskFraction() {
        let total = 0;
        for (const fraction of this._openRisk.values()) {
            total += fraction;
        }
        if (this.activeBracket && !this._openRisk.has(this.activeBracket.uid)) {
            total += this.defaultRiskShare();
        }
        return total;
    }

    /** The most one trade may risk, as a share of equity (the sizing budget). */
    defaultRiskShare() {
        let share = typeof this.host.getRiskShare === 'function' ? this.host.getRiskShare() : NaN;
        return Number.isFinite(share) && share > 0 ? share : 0.02;
    }

    /**
     * Risk limits (T24): the one choke point every entry passes before it is placed. Returns why this entry may not
     * be placed, or null when it may. Without risk limits no entry is placed (fail closed).
     * @param {number} [newRisk] - this entry's loss at the stop as a share of equity (default: the sizing budget)
     * @returns {string|null}
     */
    entryRiskRefusal(newRisk) {
        let risk = this.host.riskLimits;
        if (!risk) {
            return 'no risk limits configured';
        }
        this.observeRiskEquity();
        let fraction = Number.isFinite(newRisk) && newRisk >= 0 ? newRisk : this.defaultRiskShare();
        return risk.entryRefusal({openPositions: this.openPositionCount(), openRisk: this.openRiskFraction(),
            newRisk: fraction});
    }

    /**
     * Log a refused entry; print it with console.warn once per distinct reason in a row (not once per bar).
     * @param {string} uid
     * @param {string} reason
     */
    logRiskRefusal(uid, reason) {
        this.log(`Order UID: ${uid} | Not placed: ${reason}`);
        if (this._riskRefusalLogged !== reason) {
            this._riskRefusalLogged = reason;
            console.warn(`[TradingLogic.js] Entry refused by the risk limits: ${reason}`);
        }
    }

    /**
     * Risk limits (T24), run on every poll once the open orders are known. While a pause or a halt is in force:
     * the queue is emptied and every resting entry is cancelled (a partial fill keeps its legs). On a halt with
     * `flattenOnHalt`, the open position is also closed at market, once per halt (a failed close is retried by the
     * 'unprotected' poll, with backoff). Protective orders are never cancelled here.
     * @returns {Promise<void>}
     */
    async enforceRiskLimits() {
        let risk = this.host.riskLimits;
        if (!risk) {
            return;
        }
        let trip = risk.activeTrip();
        if (!trip) {
            this._haltFlattened = false;
            return;
        }
        if (this.ordersQueue.size > 0) {
            this.log(`Risk limits: ${trip}. Removing ${this.ordersQueue.size} queued brackets.`);
            this.ordersQueue.clear();
        }
        for (const uid of this.orders.keys()) {
            if (!this.orders.get(uid).has('entry') || this._arming.has(uid)) {
                continue;
            }
            if (!risk.closeRetryAllowed()) {
                this.log(`Risk limits: entry cancel for ${uid} waits (backoff after failed cancels)`);
                break;
            }
            this.log(`Bracket UID: ${uid} | Risk limits: ${trip}. Cancelling the resting entry.`);
            await this.closeBracket(false, false, uid + '|entry');
        }
        if (risk.isHalted() && this.params.flattenOnHalt && !this._haltFlattened) {
            let size = this.readPositionSize();
            if (size === null || size === 0) {
                return;
            }
            this._haltFlattened = true;
            let ab = this.activeBracket;
            let uid = ab ? ab.uid : 'halt-' + this.host.clock.now();
            this.alert(`Halt with flattenOnHalt: closing position ${size} at market (bracket ${uid}).`);
            if (!ab) {
                this.activeBracket = {uid: uid, direction: size > 0 ? 'buy' : 'sell', tradeSize: Math.abs(size),
                    state: 'unprotected', idleSince: null};
                this._bracketSeq++;
            }
            await this.serializeForUid(uid, () => this.flattenBracket(uid));
        }
    }

    /** The host's parameters object (one object, shared). */
    get params() {
        return this.host.params;
    }

    /**
     * Log through the host, so the lines keep their `[TradingLogic.js]` prefix and debug switch.
     */
    log() {
        return this.host.log.apply(this.host, arguments);
    }

    /**
     * Call getOpenOrdersAsBracketOrdersMap() to map open orders placed on the market and mapped as brackets
     * (Set, Entry, Target)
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
     * Add a bracket to the queue. Under the spec rules (issue #193) a zone pair has at most one bracket in the queue
     * or on the exchange: a decision for a pair whose bracket is on the exchange is not queued (a resting limit is
     * set-and-forget), and a newer decision replaces the pair's queued bracket. A pair that traded before may trade
     * again: the decision was scored with the freshness of now, which counts the earlier trade's visit. Under
     * `exitRules: 'legacy'` a finished uid is refused (#121) and every uid is queued on its own, as before.
     * @param {Object} bracketOrder
     * @param {number} targetZoneTimeStampMilli
     * @param {number} entryZoneTimeStampMilli
     * @param {{timeframe: *, zoneKey: number, visits: number}} [scored] - the entry zone the score was built on and
     *        its visits then, for the re-score while the bracket waits or rests (spec rules)
     * @returns {string|null} the uid when this call put a bracket in the queue, else null
     */
    queueOrder(bracketOrder, targetZoneTimeStampMilli, entryZoneTimeStampMilli, scored) {

        //TODO: Make these go into and pull from a database

        let uid = this.host.getBOUID(bracketOrder, targetZoneTimeStampMilli, entryZoneTimeStampMilli);
        if (this.params.exitRules === 'legacy') {
            return this.legacyQueueOrder(uid, bracketOrder);
        }

        let pair = tradePlan.getZonePairKey(uid);
        if (pair !== null && this.zonePairOnExchange(pair)) {
            this.zonePairCounts.pairBusySkipped++;
            this.log(`Order UID: ${uid} | Not queued: zone pair ${pair} has a bracket on the exchange`);
            return null;
        }
        uid = this.unusedLabel(uid);
        if (uid === null) {
            return null;
        }

        // Risk limits (T24): no new bracket is queued during a pause or a halt
        let risk = this.host.riskLimits;
        let trip = risk ? risk.activeTrip() : 'no risk limits configured';
        if (trip) {
            this.logRiskRefusal(uid, trip);
            return null;
        }

        if (this.ordersQueue.has(uid)) {
            // The same bracket, prices included, is already queued: it keeps its place and its score
            return null;
        }
        let queued = pair === null ? undefined : [...this.ordersQueue.keys()]
            .find((other) => tradePlan.getZonePairKey(other) === pair);
        if (queued !== undefined) {
            this.zonePairCounts.queuedReplaced++;
            this.log(`Order UID: ${queued} | Replaced in the queue by ${uid} (same zone pair, newer decision)`);
            this.ordersQueue.delete(queued);
            this._scored.delete(queued);
        }
        this.ordersQueue.set(uid, bracketOrder);
        if (scored && bracketOrder.oddsEnhancer) {
            this._scored.set(uid, Object.assign({enhancers: Object.assign({}, bracketOrder.oddsEnhancer)}, scored));
        }
        return uid;
    }

    /** LEGACY (`exitRules: 'legacy'`, backtest only): the queue before issue #193, keyed by the uid alone. */
    legacyQueueOrder(uid, bracketOrder) {
        if (this.refuseRepeat(uid)) {
            return null;
        }

        // Risk limits (T24): no new bracket is queued during a pause or a halt
        let risk = this.host.riskLimits;
        let trip = risk ? risk.activeTrip() : 'no risk limits configured';
        if (trip) {
            this.logRiskRefusal(uid, trip);
            return null;
        }

        // see if order already queued
        if (!this.ordersQueue.has(uid)) {
            this.ordersQueue.set(uid, bracketOrder);
            return uid;
        }
        return null;
    }

    /**
     * Spec rules (issue #193): true when a bracket of the zone pair is on the exchange or held by this process: the
     * active bracket (placing, resting, armed, closing or being cleaned up) or any open order of the last fetch.
     * @param {string} pair - `tradePlan.getZonePairKey`
     * @returns {boolean}
     */
    zonePairOnExchange(pair) {
        if (this.activeBracket && tradePlan.getZonePairKey(this.activeBracket.uid) === pair) {
            return true;
        }
        for (const uid of (this.orders || new Map()).keys()) {
            if (tradePlan.getZonePairKey(uid) === pair) {
                return true;
            }
        }
        return false;
    }

    /**
     * Spec rules (issue #193): the label for a new bracket. A finished uid is never sent again as the same order
     * (#121): when the uid of a new decision equals a finished one, prices included, the new trade gets a repeat
     * marker (`tradePlan.getRepeatUid`). Null when that label would be longer than the exchange allows.
     * @param {string} uid
     * @returns {string|null}
     */
    unusedLabel(uid) {
        let label = uid;
        for (let n = 2; this._finishedUids.has(label); n++) {
            label = tradePlan.getRepeatUid(uid, n);
        }
        if (label !== uid && label.length + this.params.uidSuffixReserve > this.params.uidMaxLength) {
            this.log(`Order UID: ${uid} | Not queued: the repeat label ${label} is longer than` +
                ` ${this.params.uidMaxLength - this.params.uidSuffixReserve} characters`);
            return null;
        }
        return label;
    }

    /**
     * Spec rules (issue #193): the bracket's odds-enhancer score with the freshness of now. The score was built when
     * the bracket was queued (kept in `_scored`); strength and time are fixed on the zone when it is detected, and the
     * profit zone by the bracket's own entry, stop and target, so only the freshness is read again. With `resting` (an
     * entry on the exchange) a visit in progress that started after the bracket was queued is left out: the visit
     * that fills a limit entry is the retracement being traded (spec section 5).
     * @param {string} uid
     * @param {boolean} resting
     * @returns {{score: number, visits: number}|null} null when there is nothing to re-score (no record, or not
     *          the spec freshness and scoring)
     */
    rescore(uid, resting) {
        let scored = this._scored.get(uid);
        if (!scored || this.params.freshnessRules !== 'spec' || this.params.scoringRules !== 'spec') {
            return null;
        }
        let now = typeof this.host.getZoneFreshness === 'function' ?
            this.host.getZoneFreshness(scored.timeframe, scored.zoneKey) : null;
        if (now === null) {
            // The engine no longer holds the zone (it was invalidated, spec section 5.1): it is never traded
            return {score: -Infinity, visits: NaN};
        }
        let visits = now.visits;
        if (resting && now.inVisit && visits > scored.visits) {
            visits--;
        }
        let enhancers = scored.enhancers;
        if (this.params.scoreMode === 'ota') {
            // Rule 1.4: the retracements point counts the visits before the traded one, so a visit in progress is out
            visits = otaScore.completedVisits({inVisit: now.inVisit}, now.visits);
            let otaTotal = oddsEnhancers.getTotalScore(enhancers) - enhancers.retracements +
                otaScore.retracementPoints(visits);
            return {score: otaTotal, visits: visits};
        }
        let score = oddsEnhancers.getTotalScore(enhancers) - enhancers.freshness + freshness.scoreVisits(visits,
            this.params);
        return {score: score, visits: visits};
    }

    /**
     * Spec rules (issue #193): why a limit bracket's score no longer holds, or null while it does. It holds while
     * the score with the freshness of now still takes a limit entry (`oddsEnhancers.decide`).
     * @param {string} uid
     * @param {boolean} resting
     * @returns {string|null}
     */
    staleScoreReason(uid, resting) {
        let now = this.rescore(uid, resting);
        if (now === null) {
            return null;
        }
        let decision = oddsEnhancers.decide(now.score, this.params);
        if (decision.accepted && decision.entryMode === 'limit') {
            return null;
        }
        return Number.isFinite(now.visits) ?
            `score ${now.score} with ${now.visits} visits to the entry zone no longer takes a limit entry` :
            'the entry zone is no longer held';
    }

    /**
     * Forget the score records of brackets that are neither queued nor on the exchange, so the map stays as small as
     * the queue.
     */
    pruneScored() {
        for (const uid of this._scored.keys()) {
            if (!this.ordersQueue.has(uid) && !(this.orders && this.orders.has(uid)) &&
                !(this.activeBracket && this.activeBracket.uid === uid)) {
                this._scored.delete(uid);
            }
        }
    }

    getQueuedOrders() {
        return this.ordersQueue;
    }

    /**
     * Issue #121: a bracket uid this process has finished is not placed again (and, under `exitRules: 'legacy'`, not
     * queued again). Removes the uid from the queue (it may have been queued again while its bracket was still open)
     * and prints one line per uid the first time a repeat is refused.
     * @param uid
     * @returns {boolean} true when the uid is finished and the repeat was refused
     */
    refuseRepeat(uid) {
        if (!this._finishedUids.has(uid)) {
            return false;
        }
        this.ordersQueue.delete(uid);
        if (!this._repeatRefusalLogged.has(uid)) {
            this._repeatRefusalLogged.add(uid);
            console.warn(`[TradingLogic.js] Bracket UID: ${uid} | Finished earlier in this process. ` +
                (this.params.exitRules === 'legacy' ? `Repeat signal refused (one trade per zone pair per process).` :
                    `Repeat signal refused (a finished order label is never sent again).`));
        }
        return true;
    }

    /**
     * Variant V03: remember a queued break bracket's setup (zonebreak.buildBreakOrder) so its retest window can end it.
     * @param uid
     * @param {Object} setup
     */
    trackBreakRetest(uid, setup) {
        this.breakRetests.set(uid, setup);
    }

    /**
     * Variant V03 (docs/variant-zone-break.md): end each tracked break setup whose retest window is over
     * (zonebreak.retestStatus on the closed LTF bars after its break bar). A bracket still in the queue leaves it; an
     * entry resting unfilled on the book is cancelled. Only the entry is cancelled: legs that exist protect a partial
     * fill and stay, as with a missed entry, and a filled bracket is managed like any other. Runs on each LTF update
     * before the queue is placed. With the book unknown (a failed fetch) nothing is cancelled and the next update
     * tries again. Does nothing when no setup is tracked (always under the reversal rules).
     * @returns {Promise<void>}
     */
    async expireBreakRetests() {
        if (this.breakRetests.size === 0) {
            return;
        }
        let now = this.host.clock.now();
        let length = tlUtils.getTimeFrameInMinutes(this.host.LTF) * 60 * 1000;
        let book;
        for (const [uid, setup] of this.breakRetests) {
            let closed = this.host.getBars(this.host.LTF, setup.breakTime + 1)
                .filter((bar) => bar.time + length <= now).sort((a, b) => a.time - b.time);
            let reason = zoneBreak.retestStatus(setup, closed);
            if (reason === null) {
                continue;
            }
            if (this.ordersQueue.delete(uid)) {
                this.log(`Bracket UID: ${uid} | Break setup ended (${reason}). Removed from the queue.`);
                this.breakRetests.delete(uid);
                continue;
            }
            book = book === undefined ? await this.getOpenOrdersAsBracketOrdersMap() : book;
            if (book === null) {
                return;
            }
            if (book.has(uid) && book.get(uid).has('entry')) {
                if (this.host.riskLimits && !this.host.riskLimits.closeRetryAllowed()) {
                    // Risk limits (T24): a failed cancel is retried after a backoff, not on every update
                    continue;
                }
                this.log(`Bracket UID: ${uid} | Break setup ended (${reason}) before the entry filled. ` +
                    `Cancelling the entry.`);
                await this.closeBracket(false, false, uid + '|entry');
            }
            this.breakRetests.delete(uid);
        }
    }

    async placeQueuedBracketOrders() {
        //TODO: Make these pull from a database

        this.log(`Queued Bracket Orders: ${this.ordersQueue.size}`);
        if (this.ordersQueue.size > 0) {
            // Risk limits (T24): a fresh equity before any entry is weighed
            await this.refreshRiskEquity();
        }

        for (let [uid, bracketOrder] of this.ordersQueue) {
            if (this.refuseRepeat(uid)) {
                continue;
            }
            if (this.isMarketEntry(bracketOrder)) {
                // A confirmation entry (T23) is a market order and single-shot: it goes out on this pass only if the
                // instrument is free, the confirming bar is still the latest (or the one before the bar now
                // closing), and price is still near the planned entry, clear of the stop and short of the
                // missed-entry line. Placed or not, it leaves the queue: it is never sent later at a worse price.
                let reason = this.marketEntryRefusal(bracketOrder, this.host.getCurrentPrice(this.host.LTF));
                if (reason === null) {
                    await this.placeBracketOrder(uid, bracketOrder);
                } else {
                    this.log(`Order UID: ${uid} | Confirmation signal expired (${reason}). Not placed.`);
                }
                this.ordersQueue.delete(uid);
                continue;
            }
            let legacyEntries = this.params.exitRules === 'legacy';
            let currentPrice = this.host.getCurrentPrice(this.host.LTF);
            // Spec rule (issue #179, spec section 10): a limit entry goes before price reaches the proximal line. Once
            // price is at the entry or past it toward the stop, the limit entry is missed: nothing is sent and the
            // bracket leaves the queue, whether or not the instrument is free. Kept queued, it would be placed after
            // this visit with the freshness score it was queued with. It is not a finished trade: a later signal for
            // the same zones, scored again, may be queued.
            if (!legacyEntries && exits.isLimitEntryMissed(bracketOrder.direction, bracketOrder.entry.price,
                currentPrice)) {
                this.log(`Order UID: ${uid} | Limit entry missed: price ${currentPrice}` +
                    ` is at or past the entry ${bracketOrder.entry.price}. Not placed, removed from the queue.`);
                this.ordersQueue.delete(uid);
                continue;
            }
            // Spec rule (issue #193, spec section 5): the score must still hold when the entry would be placed. A
            // bracket whose entry zone was visited or traded since it was queued, so that the score with the
            // freshness of now no longer takes a limit entry, leaves the queue, whether or not the instrument is free.
            let stale = legacyEntries ? null : this.staleScoreReason(uid, false);
            if (stale !== null) {
                this.zonePairCounts.staleQueuedDropped++;
                this.log(`Order UID: ${uid} | Stale score: ${stale}. Not placed, removed from the queue.`);
                this.ordersQueue.delete(uid);
                continue;
            }
            // One bracket per instrument: wait until the current bracket is finished and the position is flat
            if (!this.canOpenNewBracket()) {
                this.log(`Bracket already active or position open. Queued orders wait.`);
                continue;
            }
            let reward = this.host.getBOReward(bracketOrder);
            let priceDelta = Math.abs(bracketOrder.entry.price - currentPrice);
            let orderReady = false;

            // A minimum stop distance or fee filter is not a rule of the spec: the cost-aware variant is issue #180

            // LEGACY (exitRules 'legacy', backtest comparison only): if price is between stop and entry, change the
            // entry to a stop-market order and place it. Under the spec rules this branch is never taken: a price
            // between stop and entry is at or past the entry, and that bracket left the queue above (#179)
            if (tlUtils.btw(currentPrice, bracketOrder.stop.price, bracketOrder.entry.price, false)) {
                this.log(`Order ${bracketOrder.entry.orderType}| UID: ${uid} | Entry Changed to Stop Market Entry` +
                    ` | Current Price: ${currentPrice}`);
                if (bracketOrder.entry.orderType.includes("buy")) {
                    bracketOrder.entry.orderType = this.broker.getOrderTypes().buystopmarket;
                } else {
                    bracketOrder.entry.orderType = this.broker.getOrderTypes().sellstopmarket;
                }
                orderReady = true;

                // If price is between entry and less than 50% toward target place order
            } else if (priceDelta <= (reward * this.params.queuedEntryReadyFraction)) {
                this.log(`Order ${bracketOrder.entry.orderType}| UID: ${uid} | Entry Changed to Limit Entry` +
                    ` | Current Price: ${currentPrice}`);
                // Change to proper order type in case it was changed before
                if (bracketOrder.entry.orderType.includes("buy")) {
                    bracketOrder.entry.orderType = this.broker.getOrderTypes().buylimit;
                } else {
                    bracketOrder.entry.orderType = this.broker.getOrderTypes().selllimit;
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
        this.pruneScored();
    }

    /**
     * True when the bracket's entry is a market order (a confirmation entry, T23).
     * @param {Object} bracketOrder
     * @returns {boolean}
     */
    isMarketEntry(bracketOrder) {
        let types = this.broker.getOrderTypes();
        let type = bracketOrder.entry.orderType;
        return !!type && (type === types.buymarket || type === types.sellmarket);
    }

    /**
     * A market entry may go out while price is on the right side of the stop by at least `minStopDistanceTicks` (so
     * the stop can be placed after the fill) and has not passed the missed-entry line toward the target.
     * @param {Object} bracketOrder
     * @param {number} price
     * @returns {boolean}
     */
    marketEntryStillValid(bracketOrder, price) {
        let buy = bracketOrder.direction === 'buy';
        let minGap = this.params.minStopDistanceTicks * this.tickSize();
        let gap = buy ? price - bracketOrder.stop.price : bracketOrder.stop.price - price;
        if (!(gap > 0) || gap < minGap) {
            return false;
        }
        // The fill must stay near the planned entry: the size, stop and target were set from it
        let risk = Math.abs(bracketOrder.entry.price - bracketOrder.stop.price);
        let worse = buy ? price - bracketOrder.entry.price : bracketOrder.entry.price - price;
        if (worse > this.params.confirmationMaxSlipR * risk + 1e-9) {
            return false;
        }
        return !exits.isMissedEntry(bracketOrder.direction, bracketOrder.entry.price, bracketOrder.target.price,
            price, this.params);
    }

    /**
     * Why a queued market (confirmation) entry may not be sent now, or null when it may: the instrument is busy,
     * the signal is stale (a closed LTF bar later than the one after the confirming bar exists), or the price
     * checks of `marketEntryStillValid` fail.
     * @param {Object} bracketOrder
     * @param {number} price
     * @returns {string|null}
     */
    marketEntryRefusal(bracketOrder, price) {
        if (!this.canOpenNewBracket()) {
            return 'another bracket is active or a position is open';
        }
        if (isFinite(bracketOrder.confirmedBarTime) && typeof this.host.getClosedBars === 'function') {
            let closed = this.host.getClosedBars(this.host.LTF);
            let latest = closed.length ? closed[closed.length - 1].time : -Infinity;
            let length = tlUtils.getTimeFrameInMinutes(this.host.LTF) * 60 * 1000;
            if (latest > bracketOrder.confirmedBarTime + length) {
                return 'a later bar has closed';
            }
        }
        if (!this.marketEntryStillValid(bracketOrder, price)) {
            return `price ${price} is too close to the stop, too far from the entry or past the missed-entry line`;
        }
        return null;
    }

    /** Tick size from the host, else the `minTickSize` parameter. */
    tickSize() {
        let tick = typeof this.host.getTickSize === 'function' ? this.host.getTickSize() : NaN;
        return tick > 0 ? tick : this.params.minTickSize;
    }

    async placeBracketOrder(uid, bracketOrder) {
        if (this.refuseRepeat(uid)) {
            return false;
        }
        let rewardRisk = this.host.getBORRratio(bracketOrder);
        let oeScore = this.host.getBracketOrderOddsEnhancerScore(bracketOrder);

        // The size comes from the stop distance and the risk budget (T18); a size of 0 skips the trade
        let sized = this.host.getBracketTradeSize(bracketOrder);
        bracketOrder.tradeSize = sized.size;

        if (bracketOrder.tradeSize == 0 || !isFinite(bracketOrder.tradeSize)) {
            this.log(`Will not place order with 0 or infinity +/- value.` +
                ` | Determined Trade Size: ${bracketOrder.tradeSize} | Reason: ${sized.reason}`);
            return false;
        }

        if (!this.canOpenNewBracket()) {
            this.log(`Order UID: ${uid} | Not placed. Another bracket is active or a position is open.`);
            return false;
        }

        // Risk limits (T24): the choke point. Every entry (queued limit or stop entry, confirmation market entry, a
        // direct call) passes here before the instrument is reserved and the order goes out.
        let refusal = this.entryRiskRefusal(sized.riskFraction);
        if (refusal) {
            this.logRiskRefusal(uid, refusal);
            return false;
        }
        this._riskRefusalLogged = null;

        this.log(`Placing Order. R:R (${Number(rewardRisk).toFixed(2)})| OE: ${oeScore} | UID: ${uid}` +
            ` | Order Size: ${bracketOrder.tradeSize}`);

        // Reserve the instrument for this bracket before the entry goes out
        this._bracketSeq++;
        this._startupSweep = false;
        this.activeBracket = {
            uid: uid,
            direction: bracketOrder.direction,
            tradeSize: bracketOrder.tradeSize,
            state: 'placing',
            idleSince: null
        };
        this._openRisk.set(uid, Number.isFinite(sized.riskFraction) && sized.riskFraction >= 0 ?
            sized.riskFraction : this.defaultRiskShare());

        // Only the entry is placed now. The stop and target are placed (reduce_only) after the entry fills.
        try {
            await this.getOrderPromise(bracketOrder.entry, uid, 'entry', bracketOrder.tradeSize);
        } catch (e) {
            this.log(`Order UID: ${uid} | Entry failed to place. | Error: `, e);
            // The exchange may have accepted the entry despite the error. Cancel it so nothing is left behind.
            // A failed cancel keeps the instrument held ('cleanup'); the poll retries it (issue #153)
            let cancelled = await this.closeBracket(false, false, uid + '|entry');
            if (!this._arming.has(uid) && !(this._armedAmounts.get(uid) > 0)) {
                this.releaseOrHold(uid, cancelled);
            }
            return false;
        }

        if (this.activeBracket && this.activeBracket.uid === uid && this.activeBracket.state === 'placing') {
            this.activeBracket.state = 'working';
        }
        this._bracketSeq++;
        this.log(`Bracket Entry Placed. R:R (${Number(rewardRisk).toFixed(2)})| OE: ${oeScore} | UID: ${uid}` +
            ` | Order Size: ${bracketOrder.tradeSize}`);
        return true;
    }

    getOrderPromise(order, uid, index, orderSizeUSD, reduceOnly = false) {
        // Risk limits (T24): the only call to broker.placeOrder in the engine. An order that can open a position
        // (not reduce_only) is refused here too while a pause or halt is in force, so no path that skips
        // placeBracketOrder's check can send one. Protective (reduce_only) orders always go out.
        if (!reduceOnly) {
            let risk = this.host.riskLimits;
            this.observeRiskEquity();
            let blocked = risk ? risk.blockReason() : 'no risk limits configured';
            if (blocked) {
                this.logRiskRefusal(uid, blocked);
                return Promise.reject(`Order ${uid}|${index} | Refused by the risk limits: ${blocked}`);
            }
        }
        return new Promise(async (resolve, reject) => {
            await this.broker.placeOrder(this.host.getInstrumentByTimeFrame(this.host.LTF), order.orderType,
                orderSizeUSD,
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
        let position = this.broker.getPosition();
        if (!position || position['size'] === undefined || position['size'] === null || position['size'] === '') {
            return null;
        }
        let size = parseFloat(position['size'] + '');
        return isFinite(size) ? size : null;
    }

    /**
     * Issue #169: the position age limit, `maxPositionAgeMs`. A missing key is the default (so recorded parameters and
     * their hashes do not change); anything else must be a number of milliseconds from 1 s to 1 h.
     * @param {Object} params
     * @returns {number}
     */
    static maxPositionAgeMs(params) {
        let value = params.maxPositionAgeMs;
        if (value === undefined) {
            return TradeManager.DEFAULT_MAX_POSITION_AGE_MS;
        }
        if (!(typeof value === 'number' && value >= 1000 && value <= 3600000)) {
            throw new Error(`maxPositionAgeMs must be a number from 1000 to 3600000; got ${JSON.stringify(value)}`);
        }
        return value;
    }

    /**
     * Issue #169: ask the broker to re-read the position when it is unknown or its cache is older than
     * `maxPositionAgeMs`, so a lost update or a failed subscription is not trusted for long. Called each poll, only
     * for brokers that offer `refreshPositionIfOlderThan` (the exchange connector); SimBroker's position is always
     * current. Never throws.
     * @returns {Promise<void>}
     */
    async refreshStalePosition() {
        try {
            await this.broker.refreshPositionIfOlderThan(this.host.getInstrumentByTimeFrame(this.host.LTF),
                TradeManager.maxPositionAgeMs(this.params));
        } catch (e) {
            this.log(`Could not refresh the position by age`, e);
        }
    }

    /**
     * Ask the connector for a fresh position, when it can (used after a market close)
     * @returns {Promise<void>}
     */
    async refreshPosition() {
        if (typeof this.broker.getInitialPosition === 'function') {
            await Promise.resolve(this.broker.getInitialPosition(this.host.getInstrumentByTimeFrame(this.host.LTF)))
                .catch((error) => {
                    this.log(`Could not refresh position`, error);
                });
        }
    }

    /**
     * Always printed, whatever the debug setting: a position may be open without protection.
     * @param message
     * @param {string} [tag] - 'BRACKET ESCALATION' for a failure that halted entries (issue #252)
     */
    alert(message, tag = 'BRACKET ALERT') {
        let instrument = '';
        try {
            instrument = this.host.getInstrumentByTimeFrame(this.host.LTF);
        } catch (e) {
            instrument = 'unknown';
        }
        console.error(`[TradingLogic.js] ${tag} | ${instrument} | ${message}`);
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
        const riskFraction = this._openRisk.get(uid);
        this._openRisk.delete(uid);
        this.recordTradeResult(uid, riskFraction);
    }

    /**
     * Risk limits (T24): a bracket whose legs were armed is finished; its result (the equity change since its
     * legs were armed, fees included) feeds the loss streak. Unknown equity records nothing. With the share of equity
     * the trade risked, the result also goes to the host's V09 sizing (recordSizingTrade), which ignores it unless
     * params.riskSizing is set.
     * @param uid
     * @param {number} [riskFraction] - the trade's loss at the stop as a share of equity, as recorded at its entry
     */
    recordTradeResult(uid, riskFraction) {
        if (!this._tradeEquity.has(uid)) {
            return;
        }
        let start = this._tradeEquity.get(uid);
        this._tradeEquity.delete(uid);
        let risk = this.host.riskLimits;
        this.observeRiskEquity();
        if (Number.isFinite(risk.equity) && Number.isFinite(start)) {
            risk.recordTradeResult(risk.equity - start);
            if (typeof this.host.recordSizingTrade === 'function') {
                this.host.recordSizingTrade({pnl: risk.equity - start, startEquity: start, riskFraction: riskFraction});
            }
        }
    }

    /**
     * Remember that a bracket is finished, so a late or replayed update for it never re-arms legs and its label is
     * never sent again (issue #121; under `exitRules: 'legacy'` its signal is never queued again either).
     *
     * The set is bounded: it keeps the params.finishedUidsLimit most recently finished uids and forgets the
     * oldest one past the limit, printing one line. A forgotten uid may be traded again. The set is not pruned
     * by zone, because zone lifetime belongs to the zone tasks (T19, T20).
     * @param uid
     */
    markBracketFinished(uid) {
        this._bestPrice.delete(uid);
        this._filledAt.delete(uid);
        this._partial.delete(uid);
        this._stopFitSent.delete(uid);
        this._stopEditFailures.delete(uid);
        this._stopFitRetry.delete(uid);
        this._finishedUids.delete(uid);
        this._finishedUids.add(uid);
        while (this._finishedUids.size > this.params.finishedUidsLimit) {
            let oldest = this._finishedUids.values().next().value;
            this._finishedUids.delete(oldest);
            this._repeatRefusalLogged.delete(oldest);
            console.warn(`[TradingLogic.js] Bracket UID: ${oldest} | Forgotten as finished ` +
                `(limit ${this.params.finishedUidsLimit} finished uids). Its signal may be traded again.`);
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
            labelInfo = this.host.getBracketOrderLabelAsArray(uid + '|entry');
        } catch (e) {
            return false;
        }
        let stopPrice = parseFloat(labelInfo.stopPrice);
        let targetPrice = parseFloat(labelInfo.targetPrice);
        if (!isFinite(stopPrice) || !isFinite(targetPrice)) {
            return false;
        }
        let orderTypes = this.broker.getOrderTypes();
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
     * The partial target leg for a filled amount (exits.partialLeg, V08b), or null: partial targets off, a label
     * that cannot be read, or an amount or price that leaves no room for a partial (logged).
     * @param uid
     * @param legs - getProtectiveLegs' result (the final target's price)
     * @param filledAmount
     * @returns {{price: number, amount: number, rest: number}|null}
     */
    partialLegFor(uid, legs, filledAmount) {
        if (exits.partialTarget(this.params) === null) {
            return null;
        }
        let label = this.host.getBracketOrderLabelAsArray(uid + '|entry');
        let entry = parseFloat(label.entryPrice);
        let stop = parseFloat(label.stopPrice);
        let leg = exits.partialLeg({direction: stop < entry ? 'buy' : 'sell', entry: entry, stop: stop,
            target: legs.target.price, filled: filledAmount}, this.params, this.tickSize(), this.sizeStep());
        if (leg === null) {
            this.log(`Bracket UID: ${uid} | No partial target leg for ${filledAmount}: the amount cannot be split` +
                ` into whole size steps, or the final target is not beyond the partial price`);
        }
        return leg;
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

    // Invariant (issue #121): an entry fill for this process ends in one of two states, protective legs placed
    // for the filled amount or the position closed at market (flattenBracket). Every return below is one of:
    // legs placed now or already placed for this amount; the position flattened; nothing open to protect
    // (position flat); the fill belongs to another bracket's position, which that bracket's poll protects; or the
    // position is still unknown after a refresh, which is never guessed: the poll that follows handles it (#152).
    async _armProtectiveLegs(uid, entryDirection, filledAmount) {
        let readsSize = !this.activeBracket || this._finishedUids.has(uid);
        if (readsSize && typeof this.broker.getInitialPosition === 'function') {
            // Issue #152: an untracked or finished bracket's fill acts on the position size, and the connector's
            // cached position may not yet include this fill. Read it fresh first. A broker without the method
            // (SimBroker) keeps its position current, so nothing changes there.
            await this.refreshPosition();
        }
        if (this._finishedUids.has(uid)) {
            return await this.closeFinishedFill(uid, filledAmount);
        }
        if (this.activeBracket && this.activeBracket.uid !== uid) {
            // Never arm legs for another bracket's uid: they would act on the active bracket's position.
            // A real extra fill shows up as a position above the active bracket's protected amount, and the poll
            // that follows every order update arms or resizes the active bracket's legs to it.
            this.alert(`Fill update for UID ${uid} ignored: bracket ${this.activeBracket.uid} is active`);
            return false;
        }
        if (this.activeBracket && ['unprotected', 'cleanup'].includes(this.activeBracket.state)) {
            // The bracket is being flattened or cleaned up: a fill now is never protected, it is closed
            this.alert(`UID ${uid} | Entry fill ${filledAmount} while the bracket is ${this.activeBracket.state}.` +
                ` Closing position.`);
            await this.flattenBracket(uid);
            return false;
        }
        let armed = this._armedAmounts.get(uid) || 0;
        if (this._partial.has(uid)) {
            // V08b: the partial target has filled and the stop was cut to what is left. The entry remainder was
            // cancelled then, so a larger entry fill now is not added to the legs: the position is closed instead
            if (!(filledAmount > this._partial.get(uid).entryFilled)) {
                return true;
            }
            this.alert(`UID ${uid} | Entry fill ${filledAmount} after the partial target filled. Closing position.`);
            await this.flattenBracket(uid);
            return false;
        }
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
            if (size === null) {
                // No adoption and no close without a known size: the next poll reads it again and adopts or closes
                this.alert(`UID ${uid} | Fill ${filledAmount} for an untracked bracket with the position unknown.` +
                    ` Not adopted; the next poll handles the position.`);
                return false;
            }
            if (size === 0) {
                // Nothing is open, so there is nothing to protect
                this.log(`Bracket UID: ${uid} | Fill for an untracked bracket not adopted (position: ${size})`);
                return false;
            }
            if (!matches) {
                // Open against the entry: no bracket can own it, so close it now
                this.alert(`UID ${uid} | Fill for an untracked bracket with position ${size} that it cannot own.` +
                    ` Closing position.`);
                await this.flattenBracket(uid);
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
            let cancelled = await this.closeBracket(uid + '|stop', uid + '|target', false, this.partialLabel(uid));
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

        // V08b: with a partial target, a second reduce_only limit takes `partial.amount` off at the earlier price and
        // the final target is cut to the rest, so the two target legs together are the filled amount, never more.
        // The partial leg is sent before the final target, so on a bar that reaches both it fills first.
        let partial = this.partialLegFor(uid, legs, filledAmount);
        let orders = [this.getOrderPromise(legs.stop, uid, 'stop', filledAmount, true)];
        if (partial) {
            orders.push(this.getOrderPromise({price: partial.price, orderType: legs.target.orderType}, uid, 'ptgt',
                partial.amount, true));
        }
        orders.push(this.getOrderPromise(legs.target, uid, 'target', partial ? partial.rest : filledAmount, true));
        let results = await Promise.allSettled(orders);
        let partialResult = partial ? results.splice(1, 1)[0] : null;

        if (results.some((r) => r.status === 'rejected')) {
            this.alert(`UID ${uid} | Protective leg failed to place (filled: ${filledAmount}).` +
                ` Cancelling bracket and closing position.`);
            await this.flattenBracket(uid);
            return false;
        }
        if (partialResult && partialResult.status === 'rejected') {
            // The stop protects the whole position and the final target rests for the rest. If the final target
            // fills, the amount the partial leg would have taken is closed at market (handleBracketOrderUpdate)
            this.alert(`UID ${uid} | Partial target leg rejected (amount ${partial.amount}). The trade carries on` +
                ` with its stop for ${filledAmount} and the final target for ${partial.rest}.`);
        }

        this._armedAmounts.set(uid, filledAmount);
        if (!this._filledAt.has(uid)) {
            this._filledAt.set(uid, this.host.clock.now());
        }
        if (!this._tradeEquity.has(uid) && this.host.riskLimits) {
            // Equity before this trade's result: the start of its loss-streak entry
            this.observeRiskEquity();
            this._tradeEquity.set(uid, this.host.riskLimits.equity);
        }
        this._bracketSeq++;
        if (this.activeBracket && this.activeBracket.uid === uid) {
            this.activeBracket.state = 'armed';
            this.activeBracket.idleSince = null;
        }
        return true;
    }

    /**
     * An entry fill for a bracket this process has already finished (a late or replayed update, or an entry
     * remainder that filled after the bracket ended). Its legs are gone and are never placed again, so:
     * another active bracket owns the position (its poll protects it); a flat position needs nothing; an unknown
     * position is left to the next poll (#152); any other position is closed at market now.
     * @param uid
     * @param filledAmount
     * @returns {Promise<boolean>} true when nothing had to be closed
     */
    async closeFinishedFill(uid, filledAmount) {
        if (this.activeBracket && this.activeBracket.uid !== uid) {
            this.log(`Bracket UID: ${uid} | Fill update for a finished bracket ignored:` +
                ` bracket ${this.activeBracket.uid} is active`);
            return true;
        }
        let size = this.readPositionSize();
        if (size === null) {
            this.alert(`UID ${uid} | Entry fill ${filledAmount} for a finished bracket with the position unknown.` +
                ` Not closed on a guess; the next poll handles the position.`);
            return false;
        }
        if (size === 0) {
            this.log(`Bracket UID: ${uid} | Fill update for a finished bracket ignored: position flat`);
            return true;
        }
        this.alert(`UID ${uid} | Entry fill ${filledAmount} for a finished bracket with position ${size}.` +
            ` Legs are never re-armed for a finished bracket. Closing position.`);
        await this.flattenBracket(uid);
        return false;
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
        let cancelled = await this.closeBracket(uid + '|stop', uid + '|target', uid + '|entry', this.partialLabel(uid));
        let closed = false;
        try {
            closed = await this.broker.closeOpenPosition(this.host.getInstrumentByTimeFrame(this.host.LTF));
        } catch (error) {
            this.log(`Bracket UID: ${uid} | Close position threw`, error);
            closed = false;
        }
        if (this.host.riskLimits) {
            this.host.riskLimits.recordCloseResult(closed !== false, `market close of bracket ${uid}`, 'close');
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
        if (this.host.riskLimits && !this.host.riskLimits.closeRetryAllowed()) {
            // Risk limits (T24): after a failed close or cancel the next try waits (backoff), so a failing exchange
            // is not retried on every poll. The instrument stays held.
            this.log(`UID ${ab.uid} | ${ab.state}: retry waits (backoff after failed closes or cancels)`);
            return;
        }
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
        let cancelled = await this.closeBracket(ab.uid + '|stop', ab.uid + '|target', ab.uid + '|entry',
            this.partialLabel(ab.uid));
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
        let uid = uids.length === 1 ? uids[0] : 'orphan-' + this.host.clock.now();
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
        if (!['entry', 'stop', 'target', 'ptgt'].includes(orderType)) {
            return;
        }
        let orderState = order['order_state'] + '';
        let filledAmount = parseFloat(order['filled_amount'] + '');
        filledAmount = isFinite(filledAmount) ? filledAmount : 0;

        if (this._finishedUids.has(uid) && !(orderType === 'entry' && filledAmount > 0)) {
            // An entry fill for a finished bracket still goes through the fill path below, which closes any
            // position it left open (closeFinishedFill). Every other update for a finished bracket is ignored.
            this.log(`Bracket UID: ${uid} | ${orderType} ${orderState} update for a finished bracket ignored`);
            return;
        }

        if (orderType === 'ptgt') {
            // V08b: the partial target leg. A fill (whole or in part) cuts the stop to what is left; the leg gone
            // without a fill leaves the stop and the final target as they are
            if (filledAmount > 0) {
                await this.serializeForUid(uid, () => this.onPartialTargetFill(uid, filledAmount,
                    orderState === 'filled'));
            } else if (['cancelled', 'rejected'].includes(orderState)) {
                this.log(`Bracket UID: ${uid} | Partial target leg ${orderState} without a fill. The stop and the` +
                    ` final target stay; if the final target fills, the rest is closed at market.`);
            }
            return;
        }

        if (orderType === 'entry') {
            if (filledAmount > 0) {
                await this.armProtectiveLegs(uid, order['direction'], filledAmount);
                // If arming stopped without legs or a close (for example it threw), close the position now
                await this.flattenIfNotArmed(uid);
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
                let partial = this.partialLabel(uid);
                let cancelled = await this.closeBracket(uid + '|stop', uid + '|target', uid + '|entry', partial);
                if (partial && orderType === 'target' && await this.positionStillOpen()) {
                    // V08b: the final target is sized to the position less the partial leg. When the partial leg
                    // never filled (rejected, or cancelled by the exchange), that amount is still open and its stop
                    // was just cancelled: close it at market now
                    this.alert(`UID ${uid} | Final target filled with position ${this.readPositionSize()} left` +
                        ` (the partial target did not fill). Closing the rest at market.`);
                    await this.flattenBracket(uid);
                    return;
                }
                this.releaseOrHold(uid, cancelled);
            });
        }
    }

    /**
     * True when a fresh read of the position shows it open (V08b). Unknown counts as not open: the orphan-position
     * poll closes anything left with no bracket.
     * @returns {Promise<boolean>}
     */
    async positionStillOpen() {
        await this.refreshPosition();
        let size = this.readPositionSize();
        return size !== null && size !== 0;
    }

    /**
     * The partial target leg filled, whole or in part (V08b; runs serialized for the uid). Records the fill and cuts
     * the stop to the open position (fitStopToPosition), moving it to breakeven when the setting says so and the leg
     * has filled completely. A repeated update with no new fill changes nothing.
     * @param uid
     * @param {number} filledAmount - the leg's cumulative fill
     * @param {boolean} complete - the leg filled completely
     * @returns {Promise<boolean>} true when the stop fits the position (or the trade ended flat and was released)
     */
    async onPartialTargetFill(uid, filledAmount, complete) {
        let ab = this.activeBracket;
        if (this._finishedUids.has(uid) || !ab || ab.uid !== uid) {
            this.log(`Bracket UID: ${uid} | Partial target fill ignored: not the active bracket`);
            return false;
        }
        let state = this._partial.get(uid);
        if (!state) {
            state = {entryFilled: this._armedAmounts.get(uid) || 0, filled: 0, complete: false};
            this._partial.set(uid, state);
        } else if (!(filledAmount > state.filled) && (state.complete || !complete)) {
            return true;
        }
        state.filled = Math.max(state.filled, filledAmount);
        state.complete = state.complete || complete;
        this.log(`Bracket UID: ${uid} | Partial target filled ${filledAmount}${complete ? '' : ' (in part)'}.`);
        return await this.fitStopToPosition(uid);
    }

    /**
     * Cut the active bracket's stop to the open position after a partial exit (V08b), so it is never larger than the
     * position, and move it to breakeven when `partialTarget.breakeven` is on, the partial leg filled completely and
     * exits.stopAfterPartial allows it. One editStopOrder changes size and price together. An entry remainder still
     * resting is cancelled: nothing is added to a trade after a partial exit.
     *
     * - Position flat: the trade is over. Every leg is cancelled and the instrument freed (as on a stop or target
     *   fill).
     * - Position unknown, or the open orders unknown: nothing is changed; the next poll checks again.
     * - Position open against the bracket, or no stop resting: the rest is closed at market.
     * - The edit refused or thrown (issue #252): the old stop stays resting. It is reduce_only, so it still closes the
     *   whole rest at its old price. The cut is tried once more, on a poll at least STOP_FIT_RETRY_MS later
     *   (refitStopIfLarger); refused again, the rest is closed at market.
     * @param uid
     * @returns {Promise<boolean>} true when the stop fits the position (or the trade ended flat and was released)
     */
    async fitStopToPosition(uid) {
        await this.refreshPosition();
        let size = this.readPositionSize();
        if (size === null) {
            this.log(`Bracket UID: ${uid} | Position unknown after the partial target; the next poll fits the stop`);
            return false;
        }
        if (size === 0) {
            this.log(`Bracket UID: ${uid} | Flat after the partial target. Cancelling the other legs.`);
            this.markBracketFinished(uid);
            let cancelled = await this.closeBracket(uid + '|stop', uid + '|target', uid + '|entry', uid + '|ptgt');
            this.releaseOrHold(uid, cancelled);
            return cancelled;
        }
        let buy = (this.activeBracket.direction + '').toLowerCase().indexOf('buy') !== -1;
        let open = await this.getOpenOrdersAsBracketOrdersMap();
        if (open === null) {
            this.log(`Bracket UID: ${uid} | Open orders unknown after the partial target; the next poll` +
                ` fits the stop`);
            return false;
        }
        let legs = open.get(uid) || new Map();
        let stopOrder = legs.get('stop');
        if ((size > 0) !== buy || !stopOrder) {
            this.alert(`UID ${uid} | After the partial target: position ${size}, ` +
                `${stopOrder ? 'open against the bracket' : 'no stop resting'}. Closing the rest at market.`);
            await this.flattenBracket(uid);
            return false;
        }
        if (legs.has('entry')) {
            await this.closeBracket(false, false, uid + '|entry');
        }
        let amount = Math.abs(size);
        let currentStop = parseFloat(stopOrder['stop_price']);
        let state = this._partial.get(uid);
        let next = {stop: currentStop, reason: 'size only'};
        if (state && state.complete) {
            let label = this.host.getBracketOrderLabelAsArray(uid + '|entry');
            next = exits.stopAfterPartial({direction: buy ? 'buy' : 'sell', entry: parseFloat(label.entryPrice),
                currentStop: currentStop, price: this.host.getCurrentPrice(this.host.LTF)}, this.params,
            this.tickSize());
        }
        this._armedAmounts.set(uid, amount);
        if (Math.abs(parseFloat(stopOrder['amount']) - amount) < 1e-9 && next.stop === currentStop) {
            this._stopFitRetry.delete(uid);
            return true;
        }
        this.log(`Bracket UID: ${uid} | Fitting the stop to the position: ${stopOrder['amount']} at ${currentStop}` +
            ` -> ${amount} at ${next.stop} (${next.reason})`);
        let edited;
        let reason;
        try {
            edited = await this.broker.editStopOrder(stopOrder['order_id'], amount, next.stop);
            reason = stopEditRefusal(this.broker.lastStopEditError, stopOrder['order_id']);
        } catch (error) {
            this.log(`Bracket UID: ${uid} | Stop edit threw`, error);
            edited = false;
            reason = alertReason((error && error.message) || String(error));
        }
        if (edited === false) {
            let failure = `UID ${uid} | Could not cut the stop to the position ${amount} after the partial target:` +
                ` ${reason}`;
            if (!this._stopFitRetry.has(uid)) {
                this._stopFitRetry.set(uid, this.host.clock.now() + STOP_FIT_RETRY_MS);
                this.alert(`${failure}. The old stop (reduce_only) stays; the cut is tried once more on a poll at` +
                    ` least ${STOP_FIT_RETRY_MS} ms from now, then the rest is closed at market.`);
                return false;
            }
            this.alert(`${failure}, again. Closing the rest at market.`);
            await this.flattenBracket(uid);
            return false;
        }
        this._stopFitRetry.delete(uid);
        this._stopFitSent.set(uid, amount);
        return true;
    }

    /**
     * Polling check (V08b): the active bracket's resting stop is larger than the open position (a partial target
     * fill whose update was missed or whose stop edit did not take, or a restart after one). Cuts it with
     * fitStopToPosition. When an edit to this very size was already sent and the stop is still larger (an exchange
     * adapter that drops a failed edit silently), the rest is closed at market instead, so the stop is never left
     * larger than the position for more than one poll.
     * A cut that was refused once (issue #252) waits for its retry time (false, nothing done), then is tried again,
     * whether the stop is still larger or only its breakeven move is missing.
     * @param uid
     * @param stopOrder - the resting stop from the open orders
     * @returns {Promise<boolean|null>} null when the stop already fits (nothing done)
     */
    async refitStopIfLarger(uid, stopOrder) {
        let ab = this.activeBracket;
        if (!ab || ab.uid !== uid || ab.state !== 'armed') {
            return null;
        }
        if (this._stopFitRetry.has(uid)) {
            return this.host.clock.now() < this._stopFitRetry.get(uid) ? false : await this.fitStopToPosition(uid);
        }
        let size = this.readPositionSize();
        if (!size || !(parseFloat(stopOrder['amount']) > Math.abs(size) + 1e-9)) {
            return null;
        }
        if (this._stopFitSent.get(uid) === Math.abs(size)) {
            this.alert(`UID ${uid} | Stop ${stopOrder['amount']} still larger than position ${size} after an edit` +
                ` to fit it. Closing the rest at market.`);
            await this.flattenBracket(uid);
            return false;
        }
        this.alert(`UID ${uid} | Stop ${stopOrder['amount']} larger than position ${size}.` +
            ` Cutting it to the position.`);
        return await this.fitStopToPosition(uid);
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
        if (ab.state === 'closing') {
            await this.settleTimeStop(ab);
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
                if (this._finishedUids.has(ab.uid) || this._partial.has(ab.uid)) {
                    // A finished bracket, or (V08b) one whose partial target has filled: nothing more is protected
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
                let cancelled = await this.closeBracket(ab.uid + '|stop', ab.uid + '|target', false,
                    this.partialLabel(ab.uid));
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
                ab.idleSince = this.host.clock.now();
            }
            let graceOver = this.host.clock.now() - ab.idleSince >= this.params.bracketReleaseGraceMs;
            if (graceOver && this.activeBracket === ab) {
                let cancelled = true;
                if (hasLegs) {
                    cancelled = await this.closeBracket(ab.uid + '|stop', ab.uid + '|target', false,
                        this.partialLabel(ab.uid));
                }
                this.markBracketFinished(ab.uid);
                this.releaseOrHold(ab.uid, cancelled);
            }
        }
    }

    async getOpenOrdersAsBracketOrdersMap() {
        // Rebuild bracket orders
        return await this.broker.getOpenOrders(this.host.getInstrumentByTimeFrame(this.host.LTF))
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
        if (typeof this.broker.refreshPositionIfOlderThan === 'function') {
            // Issue #169: the broker re-reads a position that is unknown or older than the age limit
            await this.refreshStalePosition();
        } else if (this.readPositionSize() === null) {
            await this.refreshPosition();
        }

        // Risk limits (T24): a pause or halt empties the queue and cancels resting entries before anything else
        await this.refreshRiskEquity();
        this.observeRiskEquity();
        await this.enforceRiskLimits()
            .catch((error) => {
                this.log(`Error Enforcing Risk Limits While Handling Open Orders`, error);
            });

        await this.reconcileActiveBracket(this.orders, bracketSeq)
            .catch((error) => {
                this.log(`Error Reconciling Active Bracket While Handling Open Orders`, error);
            });

        await this.cancelUnownedEntries(this.orders, bracketSeq)
            .catch((error) => {
                this.log(`Error Cancelling Unowned Entries While Handling Open Orders`, error);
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
            if (this.params.exitRules !== 'legacy') {
                await this.cancelStaleRestingEntries(this.orders)
                    .catch((error) => {
                        this.log(`Error Cancelling Stale Entries While Handling Open Orders`, error);
                    });
            }
            await this.updateTrailStops(this.orders)
                .catch((error) => {
                    this.log(`Error Updating Trail Stops While Handling Open Orders`, error);
                });
            this.log(`Finished Handling Open Bracket Orders`);
        }

    }

    /**
     * Issue #153: cancel each resting entry whose bracket is finished, or, while a bracket is active, whose uid is not
     * the active bracket's. Issue #277: during start-up reconciliation (from start-up until this process opens its
     * first bracket), with no bracket active and the position read flat, also cancel each resting entry that no bracket
     * owns (one a previous process left), and print one alert line naming every such entry cancelled by label. Such an
     * entry has no managed stop: if it filled, the position would be unprotected. With the position open,
     * reconcileOrphanPosition decides instead (adopt or close), and with it unknown the sweep waits.
     * Only the entry label is cancelled, never a stop or target leg, and never for a uid whose legs are being armed.
     * The active bracket's own entry is left to reconcileActiveBracket and the paths that hold it ('cleanup',
     * 'unprotected', 'closing'), which cancel it themselves. Nothing is done while the bracket state differs from the
     * snapshot (`seqAtFetch`), so an entry reconcileOrphanPosition adopted in this poll is never cancelled, and nothing
     * during a risk trip, when enforceRiskLimits has already cancelled every resting entry. A failed cancel is
     * alerted; the entry stays in the open orders, so canOpenNewBracket keeps the instrument held, and the next poll
     * the risk-limit backoff allows retries it. After this process has opened a bracket, a resting entry of a uid
     * that is neither finished nor beside an active bracket is not touched here.
     * @param bracketOrderMap
     * @param seqAtFetch - `_bracketSeq` when the open orders were fetched
     * @returns {Promise<void>}
     */
    async cancelUnownedEntries(bracketOrderMap, seqAtFetch) {
        let risk = this.host.riskLimits;
        if (risk && risk.activeTrip()) {
            return;
        }
        let orphans = {cancelled: [], failed: []};
        for (const uid of bracketOrderMap.keys()) {
            let ab = this.activeBracket;
            let finished = this._finishedUids.has(uid);
            let orphan = !finished && !ab;
            if (!bracketOrderMap.get(uid).has('entry') || this._arming.has(uid) || (ab && ab.uid === uid) ||
                (orphan && !(this._startupSweep && this.readPositionSize() === 0))) {
                continue;
            }
            if (seqAtFetch !== this._bracketSeq) {
                // The active bracket changed after the open orders were fetched; the next poll decides
                break;
            }
            if (risk && !risk.closeRetryAllowed()) {
                this.log(`Bracket UID: ${uid} | Entry cancel waits (backoff after failed cancels)`);
                break;
            }
            let whose = orphan ? 'a uid no bracket owns (start-up)' :
                finished ? 'a finished bracket' : `a bracket other than the active ${ab.uid}`;
            this.log(`Bracket UID: ${uid} | Resting entry of ${whose}. Cancelling the entry.`);
            let ok = await this.closeBracket(false, false, uid + '|entry');
            if (orphan) {
                orphans[ok ? 'cancelled' : 'failed'].push(uid + '|entry');
            } else if (!ok) {
                this.alert(`UID ${uid} | Cancel of the resting entry of ${whose} failed.` +
                    ` The instrument stays held; the next poll retries.`);
            }
        }
        if (orphans.cancelled.length > 0) {
            this.alert(`Start-up: cancelled resting entry orders with no owning bracket:` +
                ` ${orphans.cancelled.join(', ')}`);
        }
        if (orphans.failed.length > 0) {
            this.alert(`Start-up: cancel failed for resting entry orders with no owning bracket:` +
                ` ${orphans.failed.join(', ')}. The instrument stays held; the next poll retries.`);
        }
    }

    /**
     * Cancel open entries that price ran away from: `legacyHandleMissedEntries` under `exitRules: 'legacy'`,
     * `specHandleMissedEntries` otherwise.
     * @param bracketOrderMap
     * @returns {Promise<void>}
     */
    async handleMissedEntries(bracketOrderMap) {
        if (this.params.exitRules === 'legacy') {
            return await this.legacyHandleMissedEntries(bracketOrderMap);
        }
        return await this.specHandleMissedEntries(bracketOrderMap);
    }

    /**
     * Spec rule (item 25, T23): an open entry is cancelled once price has moved more than `missedEntryFraction` of
     * the reward from the entry toward the target. A move toward the stop is not a missed entry. Only the entry is
     * cancelled: legs that exist protect a partial fill and stay.
     * @param bracketOrderMap
     * @returns {Promise<void>}
     */
    async specHandleMissedEntries(bracketOrderMap) {
        let currentPrice = this.host.getCurrentPrice(this.host.LTF);
        for (const uid of bracketOrderMap.keys()) {
            if (!bracketOrderMap.get(uid).has('entry')) {
                continue;
            }
            let labelInfo = this.host.getBracketOrderLabelAsArray(uid + '|entry');
            let entryPrice = parseFloat(labelInfo.entryPrice);
            let stopPrice = parseFloat(labelInfo.stopPrice);
            let targetPrice = parseFloat(labelInfo.targetPrice);
            if (!isFinite(entryPrice) || !isFinite(targetPrice) || !isFinite(stopPrice) || entryPrice === stopPrice) {
                continue;
            }
            let direction = stopPrice < entryPrice ? 'buy' : 'sell';
            if (exits.isMissedEntry(direction, entryPrice, targetPrice, currentPrice, this.params)) {
                if (this.host.riskLimits && !this.host.riskLimits.closeRetryAllowed()) {
                    // Risk limits (T24): a failed cancel is retried after a backoff, not on every poll
                    continue;
                }
                this.log(`Bracket UID: ${uid} | Price ${currentPrice} is past ${this.params.missedEntryFraction}` +
                    ` of the way to the target without filling the entry. Cancelling the entry.`);
                await this.closeBracket(false, false, uid + '|entry');
            }
        }
    }

    /**
     * Spec rule (issue #193, spec section 5): the score of a limit entry must still hold while it rests. An entry with
     * no fill yet whose zone was visited after the bracket was queued, by a visit that ended without filling it, so
     * that the score no longer takes a limit entry, is cancelled. A visit in progress is not counted: it may be the
     * one that fills the entry. Only the entry is cancelled; an entry with legs (a partial fill) is a trade in
     * progress and is left alone. The cancel's own order update finishes the bracket and frees the instrument, as for
     * a missed entry; nothing is placed in its place.
     * @param bracketOrderMap
     * @returns {Promise<void>}
     */
    async cancelStaleRestingEntries(bracketOrderMap) {
        for (const uid of bracketOrderMap.keys()) {
            let legs = bracketOrderMap.get(uid);
            if (!legs.has('entry') || legs.has('stop') || legs.has('target') || this._arming.has(uid) ||
                this._armedAmounts.get(uid) > 0) {
                continue;
            }
            let stale = this.staleScoreReason(uid, true);
            if (stale === null) {
                continue;
            }
            if (this.host.riskLimits && !this.host.riskLimits.closeRetryAllowed()) {
                // Risk limits (T24): a failed cancel is retried after a backoff, not on every poll
                continue;
            }
            this.log(`Bracket UID: ${uid} | Stale score: ${stale}. Cancelling the resting entry.`);
            if (await this.closeBracket(false, false, uid + '|entry')) {
                this.zonePairCounts.staleEntriesCancelled++;
            }
        }
    }

    /**
     * LEGACY (backtest comparison only): the missed-entry rule before T23. Cancels the entry once price is more than
     * `missedEntryCancelFraction` of the reward away from the entry, in either direction.
     * @param bracketOrderMap
     * @returns {Promise<void>}
     */
    async legacyHandleMissedEntries(bracketOrderMap) {
        this.log(`Handling Missed Entries`);
        let currentPrice = this.host.getCurrentPrice(this.host.LTF);
        for (const uid of bracketOrderMap.keys()) {
            let currentBracketOrder = bracketOrderMap.get(uid);
            let stopLabel = (currentBracketOrder.has('stop')) ? uid + '|stop' : false;
            let targetLabel = currentBracketOrder.has('target') ? uid + '|target' : false;
            let entryLabel = currentBracketOrder.has('entry') ? uid + '|entry' : false;

            // Dealing with any bracket whose entry is still open. Stop and target exist only for the filled part.
            if (currentBracketOrder.has('entry')) {
                let labelInfo = this.host.getBracketOrderLabelAsArray(uid + '|entry');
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
                // Price is 2/3 of the way to the reward (missedEntryCancelFraction)
                if (priceDelta > (reward * this.params.missedEntryCancelFraction)) {
                    this.log(`Price has moved (2/3 toward) too close to the target without hitting the entry.` +
                        ` Cancelling the bracket orders.`);
                    // Should be able to cancel the entry and all other get canceled on update from the system
                    //await this.broker.cancelByLabel(entryLabel);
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
            // V08b: a partial target leg resting with no stop is broken too (it exists only next to a stop)
            if (tlUtils.myXOR(currentBracketOrder.has('stop'), currentBracketOrder.has('target')) ||
                (currentBracketOrder.has('ptgt') && !currentBracketOrder.has('stop'))) {
                // Remove lingering trail stops that have no targets and no entries
                this.log(`Found Broken Bracket Order: Removing it Now!`);
                let stopLabel = (currentBracketOrder.has('stop')) ? uid + '|stop' : false;
                let targetLabel = currentBracketOrder.has('target') ? uid + '|target' : false;
                let entryLabel = currentBracketOrder.has('entry') ? uid + '|entry' : false;
                let partialLabel = currentBracketOrder.has('ptgt') ? uid + '|ptgt' : false;
                await this.closeBracket(stopLabel, targetLabel, entryLabel, partialLabel);
            }
        }
        this.log(`Finished Removing Broken Bracket Orders`);
    }

    /**
     * Cancel the bracket orders with these labels (false skips one).
     * @param {string|false} [stop]
     * @param {string|false} [target]
     * @param {string|false} [entry]
     * @param {string|false} [partial] - the partial target leg (V08b, `partialLabel`)
     * @returns {Promise<boolean>} true when every cancel was accepted
     */
    async closeBracket(stop = false, target = false, entry = false, partial = false) {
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
        if (partial) {
            promises.push(this.getClosePromise(partial));
            bracketOrdersClosing.push(partial);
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
        if (promises.length > 0 && this.host.riskLimits) {
            this.host.riskLimits.recordCloseResult(allClosed, `cancel ${bracketOrdersClosing.join(', ')}`, 'cancel');
        }
        return allClosed;
    }

    getClosePromise(label) {
        return new Promise(async (resolve, reject) => {
            await this.broker.cancelByLabel(label)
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

    /**
     * Move the stops of filled brackets: `legacyUpdateTrailStops` under `exitRules: 'legacy'`, `specUpdateStops`
     * otherwise.
     * @param bracketOrderMap
     * @returns {Promise<void>}
     */
    async updateTrailStops(bracketOrderMap) {
        if (this.params.exitRules === 'legacy') {
            return await this.legacyUpdateTrailStops(bracketOrderMap);
        }
        return await this.specUpdateStops(bracketOrderMap);
    }

    /**
     * Spec stop moves (T23, spec sections 11.2 to 11.4) for each bracket whose entry is filled (stop and target
     * resting, no entry left): breakeven at the plan's level and, with `trailMode: 'technical'`, the technical
     * trail, or with `trailMode: 'structure'` the structure trail (V08a). A stop only moves toward profit, never to
     * or past the current price, and never closer to it than `minStopDistanceTicks` (exits.nextStop). R is the
     * label's risk (the stop the trade was planned with).
     * An edit that fails leaves the old stop resting, which still protects the position; moveStop alerts and the next
     * poll retries.
     * With `timeStopBars` above 0 (V08a), a bracket whose stop and target rest (an entry remainder may still rest)
     * is first checked for its time stop (closeAtTimeStop); a due time stop replaces the stop move.
     * @param bracketOrderMap
     * @returns {Promise<void>}
     */
    async specUpdateStops(bracketOrderMap) {
        let currentPrice = this.host.getCurrentPrice(this.host.LTF);
        let tick = this.tickSize();
        let timeStopBars = exits.timeStopBars(this.params);
        let partialOn = exits.partialTarget(this.params) !== null;
        for (const uid of bracketOrderMap.keys()) {
            let legs = bracketOrderMap.get(uid);
            // V08b: a stop larger than the position (after a partial exit) is cut to it before anything else
            if (partialOn && legs.has('stop') && !this._finishedUids.has(uid) && !this._arming.has(uid) &&
                await this.serializeForUid(uid, () => this.refitStopIfLarger(uid, legs.get('stop'))) !== null) {
                continue;
            }
            // The time stop (V08a) comes first: a due time stop closes the trade, and no stop is moved for it
            if (timeStopBars > 0 && legs.has('stop') && legs.has('target') && !this._finishedUids.has(uid) &&
                !this._arming.has(uid) && this.timeStopDue(uid, timeStopBars)) {
                await this.serializeForUid(uid, () => this.closeAtTimeStop(uid));
                continue;
            }
            // Not while legs are being placed or resized for this uid (the edit would hit an order being replaced),
            // and never for a finished bracket
            if (!legs.has('stop') || !legs.has('target') || legs.has('entry') || this._finishedUids.has(uid) ||
                this._arming.has(uid)) {
                continue;
            }
            let label = this.host.getBracketOrderLabelAsArray(uid + '|entry');
            let entry = parseFloat(label.entryPrice);
            let initialStop = parseFloat(label.stopPrice);
            let stopOrder = legs.get('stop');
            let currentStop = parseFloat(stopOrder['stop_price']);
            if (!isFinite(entry) || !isFinite(initialStop) || !isFinite(currentStop) || entry === initialStop) {
                continue;
            }
            let direction = initialStop < entry ? 'buy' : 'sell';
            let best = exits.favourable(direction, this._bestPrice.get(uid), currentPrice);
            this._bestPrice.set(uid, best);
            // The trail counts only zone violations after the fill. A bracket first seen with its legs resting (a
            // restart) counts from now: an earlier violation is not known to have happened after the fill.
            if (!this._filledAt.has(uid)) {
                this._filledAt.set(uid, this.host.clock.now());
            }
            let trailStop = null;
            let trailReason = 'technical trail';
            if (this.params.trailMode === 'technical') {
                trailStop = this.technicalTrailStop(direction, this._filledAt.get(uid), currentPrice, tick);
            } else if (this.params.trailMode === 'structure') {
                trailStop = this.structureTrailStop(direction, this._filledAt.get(uid), tick);
                trailReason = 'structure trail';
            }
            let next = exits.nextStop({
                direction: direction, entry: entry, initialStop: initialStop, currentStop: currentStop,
                price: currentPrice, best: best, trailStop: trailStop, trailReason: trailReason
            }, this.params, tick);
            if (next === null) {
                continue;
            }
            this.log(`Bracket UID: ${uid} | Moving stop ${currentStop} -> ${next.stop} (${next.reason})`);
            await this.moveStop(uid, stopOrder['order_id'], stopOrder['amount'], currentStop, next.stop);
        }
    }

    /**
     * Send one trail or breakeven stop edit (issue #151). A refused edit (`false`) and a throw are handled the same
     * way: an alert naming the uid, the old stop, the wanted stop, the reason (with the exchange error code and
     * message when the connector keeps one, issue #252) and the failures in a row for this uid. The old stop stays
     * resting and still protects the position. There is no cap and no backoff: the next poll computes the stop again
     * and retries. No refusal is classed as transient or permanent: each one counts the same.
     *
     * Issue #252 (docs/risk-limits.md, "Failed stop edits"): the alert prints on failures 1 and 3, then on every
     * STOP_EDIT_ESCALATE_AT-th. At STOP_EDIT_ESCALATE_AT in a row (and again on any later failure while no halt is in
     * force), one BRACKET ESCALATION line prints and the risk limits halt with `failed-stop-edits`: new entries are
     * refused until an operator clears the halt, and the open position keeps its old stop (or is closed at market
     * when `flattenOnHalt` is on). A success after failures prints one line and resets the count.
     * @param uid
     * @param orderId
     * @param amount
     * @param fromStop - the stop resting now
     * @param toStop - the stop wanted
     * @returns {Promise<boolean>} true when the edit was accepted
     */
    async moveStop(uid, orderId, amount, fromStop, toStop) {
        let edited;
        let reason;
        try {
            edited = await this.broker.editStopOrder(orderId, amount, toStop);
            reason = stopEditRefusal(this.broker.lastStopEditError, orderId);
        } catch (error) {
            edited = false;
            reason = alertReason((error && error.message) || String(error));
        }
        let edit = `UID ${uid} | Stop edit ${fromStop} -> ${toStop}`;
        let failures = this._stopEditFailures.get(uid) || 0;
        if (edited !== false) {
            if (failures > 0) {
                this.alert(`${edit} accepted after ${failures} failure${failures === 1 ? '' : 's'} in a row.`);
            }
            this._stopEditFailures.delete(uid);
            return true;
        }
        failures++;
        this._stopEditFailures.set(uid, failures);
        if (failures === 1 || failures === 3 || failures % STOP_EDIT_ESCALATE_AT === 0) {
            this.alert(`${edit} failed: ${reason} (${failures} in a row). The old stop stays; the next poll retries.`);
        }
        let risk = this.host.riskLimits;
        if (failures === STOP_EDIT_ESCALATE_AT || (failures > STOP_EDIT_ESCALATE_AT && risk && !risk.isHalted())) {
            this.alert(`${edit} failed ${failures} times in a row (last: ${reason}). ` + (risk ?
                'Halting new entries (risk limit failed-stop-edits)' : 'There are no risk limits to halt') +
                '; the old stop stays and every poll retries.', 'BRACKET ESCALATION');
            if (risk) {
                risk.halt('failed-stop-edits', `${failures} stop edits failed in a row`, `${STOP_EDIT_ESCALATE_AT}`,
                    `${edit}, last: ${reason}`);
            }
        }
        return false;
    }

    /**
     * The technical trail's stop for a filled trade (exits.technicalTrailStop), or null. Reads the LTF zone list
     * only through the host's `getZoneMapFor`, `zones.getZoneProperties` and, when the zone detection keeps them,
     * `getInvalidatedZones` (a violated zone may already be gone from the map).
     * @param {'buy'|'sell'} direction
     * @param {number} sinceTime - the fill time (`_filledAt`)
     * @param {number} price
     * @param {number} tick
     * @returns {number|null}
     */
    technicalTrailStop(direction, sinceTime, price, tick) {
        if (typeof this.host.getZoneMapFor !== 'function' || typeof this.host.getClosedBars !== 'function') {
            return null;
        }
        let map = this.host.getZoneMapFor(this.host.LTF);
        if (!map) {
            return null;
        }
        let buy = direction === 'buy';
        let opposing = [];
        for (const zone of [...map.supply.values(), ...map.demand.values()]) {
            let props = zones.getZoneProperties(zone, price);
            if (buy ? props.isSupply : props.isDemand) {
                opposing.push({endTime: zone[zone.length - 1].time, distal: props.distal});
            }
        }
        if (typeof this.host.getInvalidatedZones === 'function') {
            // Records of removed zones: {zoneTime, zoneType, distal, ...}. A violated opposing zone is one of them
            for (const record of (this.host.getInvalidatedZones(this.host.LTF) || [])) {
                if (record && record.zoneType === (buy ? 'supply' : 'demand') && isFinite(record.distal) &&
                    isFinite(record.zoneTime)) {
                    opposing.push({endTime: record.zoneTime, distal: record.distal,
                        brokenAt: isFinite(record.invalidatedAt) ? record.invalidatedAt : undefined});
                }
            }
        }
        let candidates = [];
        for (const zone of (buy ? map.freshdemand : map.freshsupply).values()) {
            let props = zones.getZoneProperties(zone, price);
            if (buy ? (props.isDemand && props.distal < price) : (props.isSupply && props.distal > price)) {
                candidates.push({firstTime: zone[0].time, distal: props.distal});
            }
        }
        let bars = this.host.getClosedBars(this.host.LTF);
        let atr = candles.getAtr(bars, this.params.atrPeriod, this.params.atrSmoothing);
        return exits.technicalTrailStop({
            direction: direction, sinceTime: isFinite(sinceTime) ? sinceTime : 0, opposing: opposing,
            candidates: candidates, bars: bars
        }, this.params, tick, atr);
    }

    /**
     * The structure trail's stop for a filled trade (exits.structureTrailStop, V08a), or null. Reads only the
     * host's closed LTF bars (`getClosedBars`), so a bar still forming never counts.
     * @param {'buy'|'sell'} direction
     * @param {number} sinceTime - the fill time (`_filledAt`)
     * @param {number} tick
     * @returns {number|null}
     */
    structureTrailStop(direction, sinceTime, tick) {
        if (typeof this.host.getClosedBars !== 'function' || !isFinite(sinceTime)) {
            return null;
        }
        let bars = this.host.getClosedBars(this.host.LTF);
        let atr = candles.getAtr(bars, this.params.atrPeriod, this.params.atrSmoothing);
        return exits.structureTrailStop({direction: direction, sinceTime: sinceTime, bars: bars}, this.params, tick,
            atr);
    }

    /**
     * Is the bracket's time stop due (exits.timeStopDue on the host's closed LTF bars)? The count starts at the fill
     * (`_filledAt`). A bracket first seen with its legs resting (a restart) counts from that poll, so after a
     * restart the time stop comes late, never early. Without closed bars from the host it is never due.
     * @param uid
     * @param {number} n - timeStopBars
     * @returns {boolean}
     */
    timeStopDue(uid, n) {
        if (!this._filledAt.has(uid)) {
            this._filledAt.set(uid, this.host.clock.now());
        }
        if (typeof this.host.getClosedBars !== 'function') {
            return false;
        }
        return exits.timeStopDue(this._filledAt.get(uid), this.host.getClosedBars(this.host.LTF), n);
    }

    /**
     * The time stop (V08a): close the active bracket's position with a reduce_only market order labelled
     * `<uid>|tstop`, the exit the trade log reports as `time_stop`. It can only reduce the position, never open,
     * add to or reverse it.
     *
     * - Nothing is sent when the position is flat or unknown, or not the active bracket's (the reconcile handles it).
     * - A rejected close changes nothing: the stop and target keep resting and the next poll tries again.
     * - An accepted close finishes the bracket (no stop moves, no re-arming, its signal never traded again) and
     *   cancels an entry remainder. When the position then reads flat, the stop and target are cancelled and the
     *   instrument is freed. Otherwise (a replay fills the close at the next bar's open; live, a partial fill) the
     *   bracket waits in state 'closing' with its reduce_only stop and target still resting, so what is left stays
     *   protected; settleTimeStop finishes it.
     * @param uid
     * @returns {Promise<boolean>} true when the position is flat and the bracket released
     */
    async closeAtTimeStop(uid) {
        let ab = this.activeBracket;
        let size = this.readPositionSize();
        if (this._finishedUids.has(uid) || !ab || ab.uid !== uid || ab.state !== 'armed' || !size) {
            return false;
        }
        let direction = (ab.direction + '').toLowerCase();
        if ((size > 0) !== (direction.indexOf('buy') !== -1)) {
            // Open against the bracket: not this bracket's position to close
            return false;
        }
        let types = this.broker.getOrderTypes();
        let close = {orderType: size > 0 ? types.sellmarket : types.buymarket,
            price: this.host.getCurrentPrice(this.host.LTF)};
        this.log(`Bracket UID: ${uid} | Time stop: ${exits.timeStopBars(this.params)} closed bars since the fill.` +
            ` Closing ${Math.abs(size)} at market (reduce_only).`);
        let amount = Math.abs(size);
        try {
            await this.getOrderPromise(close, uid, 'tstop', amount, true);
        } catch (error) {
            this.log(`Bracket UID: ${uid} | Time-stop close rejected; the stop and target stay and the next poll` +
                ` retries`, error);
            return false;
        }
        this.markBracketFinished(uid);
        let entryCancelled = await this.closeBracket(false, false, uid + '|entry');
        await this.refreshPosition();
        if (entryCancelled && this.readPositionSize() === 0) {
            let cancelled = await this.closeBracket(uid + '|stop', uid + '|target', false, this.partialLabel(uid));
            this._armedAmounts.delete(uid);
            this.releaseOrHold(uid, cancelled);
            return cancelled;
        }
        ab.state = 'closing';
        ab.idleSince = this.host.clock.now();
        this._bracketSeq++;
        return false;
    }

    /**
     * Polling step for a bracket in state 'closing' (a time-stop close was sent). Flat: cancel what is left of the
     * bracket and free the instrument (held in 'cleanup' when a cancel fails). Still open once
     * `bracketReleaseGraceMs` has passed since the close (a partial fill, or a close the exchange dropped): close
     * the rest at market with flattenBracket, which also cancels the legs. Position unknown: wait.
     * @param ab - the active bracket
     * @returns {Promise<void>}
     */
    async settleTimeStop(ab) {
        let size = this.readPositionSize();
        if (size === null) {
            return;
        }
        if (size === 0) {
            let cancelled = await this.closeBracket(ab.uid + '|stop', ab.uid + '|target', ab.uid + '|entry',
                this.partialLabel(ab.uid));
            this._armedAmounts.delete(ab.uid);
            this.releaseOrHold(ab.uid, cancelled);
            return;
        }
        if (this.host.clock.now() - ab.idleSince >= this.params.bracketReleaseGraceMs) {
            this.alert(`UID ${ab.uid} | Time-stop close left position ${size} open. Closing the rest at market.`);
            await this.serializeForUid(ab.uid, () => this.flattenBracket(ab.uid));
        }
    }

    /**
     * LEGACY (backtest comparison only): the stop moves before T23. Steps the stop `trailStepR` risk units past
     * max(stop, entry), or to the freshest opposite-side zone's distal line, once price reaches that level.
     * @param bracketOrderMap
     * @returns {Promise<void>}
     */
    async legacyUpdateTrailStops(bracketOrderMap) {
        this.log(`Updating Trail Stops`);
        let currentPrice = this.host.getCurrentPrice(this.host.LTF);

        // Get all Stop Market Orders where the entry is filled
        for (const uid of bracketOrderMap.keys()) {
            let currentBracketOrder = bracketOrderMap.get(uid);

            // If we have a stop and target but no entry then we want to update trail stops accordingly
            if (currentBracketOrder.has('stop') && currentBracketOrder.has('target') &&
                !currentBracketOrder.has('entry')) {

                // Get the risk delta from the order label
                let entryOrderLabelArray = this.host.getBracketOrderLabelAsArray(uid + '|entry');
                let riskDelta = Math.abs(entryOrderLabelArray.entryPrice - entryOrderLabelArray.stopPrice);
                let entryPrice = entryOrderLabelArray.entryPrice;


                let stopOrder = currentBracketOrder.get('stop');
                let direction = stopOrder['direction'];
                let stopPrice = stopOrder['stop_price'];
                let orderId = stopOrder['order_id'];
                let tradeSize = stopOrder['amount'];
                let zoneProperties;

                if (direction.indexOf('sell') !== -1) {
                    // If sell stop market move the stop price up to the next 1:1 reward point (trailStepR)
                    // or fresh demand distal line. Whichever is higher
                    let nextStop = Math.max(stopPrice, entryPrice) + riskDelta * this.params.trailStepR;

                    // get freshest demand and move stop price to the distal line
                    // (has to be greater than the time entry for the stop
                    let freshDemand = this.host.getFreshDemandTimeFrame(this.host.LTF);
                    if (freshDemand) {
                        zoneProperties = zones.getZoneProperties(freshDemand,
                            this.host.getCurrentPrice(this.host.LTF));
                        nextStop = Math.max(nextStop, zoneProperties['distal']);
                    }

                    if (currentPrice >= nextStop) {
                        this.log(`^^^ Updating Sell Stop Market Order to ${nextStop} ^^^`);
                        await this.moveStop(uid, orderId, tradeSize, stopPrice, nextStop);
                    }


                } else {
                    // If buy stop market move the stop price down to the next 1:1 reward point (trailStepR)
                    // or fresh demand distal line. Whichever is lower
                    let nextStop = Math.min(stopPrice, entryPrice) - riskDelta * this.params.trailStepR;

                    //get freshest supply and move stop price to the distal line
                    // (has to be greater than the time entry for the stop
                    let freshSupply = this.host.getFreshSupplyTimeFrame(this.host.LTF);
                    if (freshSupply) {
                        zoneProperties = zones.getZoneProperties(freshSupply,
                            this.host.getCurrentPrice(this.host.LTF));
                        nextStop = Math.min(nextStop, zoneProperties['distal']);
                    }

                    if (currentPrice <= nextStop) {
                        this.log(`VVV Updating Buy Stop Market Order to ${nextStop} VVV`);
                        await this.moveStop(uid, orderId, tradeSize, stopPrice, nextStop);
                    }
                }
            }
        }
        this.log(`Finished Updating Trail Stops`);
    }
}

/** State fields TradingLogic exposes as its own (they read and write this object). */
TradeManager.STATE_FIELDS = Object.freeze([
    'orders', 'ordersQueue', 'activeBracket', '_bracketSeq', '_arming', '_armedAmounts', '_finishedUids',
    '_ordersKnown'
]);

// Issue #169: 30 s, the same rhythm as the account summary re-read (half of maxEquityAgeMs). The check runs once per
// poll, so however often polls come, a known position is read by age at most once per 30 s.
TradeManager.DEFAULT_MAX_POSITION_AGE_MS = 30000;

module.exports = TradeManager;
