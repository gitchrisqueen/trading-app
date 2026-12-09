/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Replay of a CME futures root (ES, NQ or GC) through the ordinary backtest loop (issue #458). See
 * docs/futures-run.md.
 *
 * It joins the merged CME pieces: the bars of every contract are read only through the futures read guard
 * (`loadFuturesBars`; with an approval id only inside the holdout command's open read, see `holdoutGrant`), the roll
 * schedule of cmerolls.js picks the held contract, and
 * cmecontinuous.js builds the back-adjusted series. The connector is the dated-futures one of datedrun.js (#410):
 * the engine reads the adjusted series, the broker the held contract's raw bars. What differs from the BTC dated run:
 *
 *   - Linear contracts settled in USD. The broker's size unit is one dollar per point, so one contract is
 *     `pointValue` units (ES 50, NQ 20, GC 100) and the size step is one contract: sizing rounds down to whole
 *     contracts, and P&L is `units x price change` in USD.
 *   - Fees are USD per contract per side, from the run config (the pre-registered values), on every fill.
 *   - A roll closes the old contract and opens the new one at the next session's open (each contract's first open at
 *     or after the roll), as two fills, each with the fee and the slippage (`rollFills`).
 *   - The daily bar is the trade date's session (the `cme` venue of historicalconnector.js).
 *   - Before any replay the trade dates of the data reconcile with the CME calendar table (`assertReconciled`),
 *     with the closes no CME notice gives taken from the dataset's private calendar overlay (`loadCalendarOverlay`,
 *     sha256 checked; refused with its own code when missing or changed).
 *   - Every 1-minute bar that belongs to no session (no trade date, or a trade date the reconciled calendar has the
 *     root closed all day) is dropped before the schedule, the series and the engine, and counted
 *     (`futures.outside_session_dropped`, issue #593). The same rule for every window, the holdout's included.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const HistoricalDataConnector = require('./historicalconnector');
const {DatedBroker, DatedConnector, alignToTicks, rawStore} = require('./datedrun');
const {loadFuturesBars, loadFuturesSettlements, FUTURES_BOUNDARY_MS, activeFuturesGrant} = require('./futuresguard');
const {continuousSeries, definitionToContract, rollFills} = require('./cmecontinuous');
const {frontMonthSchedule} = require('./cmerolls');
const {PRODUCTS, parseSymbol} = require('./cmecontracts');
const {ctFields, isoDate, sessionBounds, tradeDate, buildSessionBars} = require('./cmesessions');
const {observedSessions, reconcile, assertReconciled, expectedDayTable, expectedDays, reconciledCalendar,
    loadCalendarOverlay} = require('./cmecalendar');
const {hasGapSetups, buildSetups, dailyAtrBefore} = require('./cmesetups');
const {validateSpec} = require('./instruments');
const {ticksToPrice, roundToTick} = require('../engine/exits');

const DAY_MS = 86400000;
// The way each priced order type is rounded to the tick (FuturesConnector._onTick): away from the market for a stop,
// the trader's way for a limit (a buy limit down, a sell limit up). Market orders carry no price.
const ROUND_WAY = Object.freeze({buy_limit: 'down', sell_limit: 'up', buy_stop_market: 'up', sell_stop_market: 'down'});
// What `FuturesConnector.rounded` counts: the orders whose price the connector moved to the tick (issue #528), by the
// part of the bracket they are. A confirmation or gap entry is a market order with no price, so its rounding shows as
// the `stop_edit` of its breakeven stop (the connector cannot tell the two entry kinds apart).
const ROUNDED_KINDS = Object.freeze(['limit', 'stop', 'target', 'stop_edit', 'other']);
const ROOTS = Object.freeze(['ES', 'NQ', 'GC']);
/** The contract months held (docs/go-no-go/preregistration-futures.md section 2). */
const CYCLES = Object.freeze({ES: 'HMUZ', NQ: 'HMUZ', GC: 'GJMQZ'});
/** Fee per contract per side and slippage of the pre-registration, section 5 (not cmecontracts.js FEES). */
const PREREGISTERED_COSTS = Object.freeze({
    ES: Object.freeze({feePerSideUsd: 2.30, slippageTicks: 2}),
    NQ: Object.freeze({feePerSideUsd: 2.30, slippageTicks: 2}),
    GC: Object.freeze({feePerSideUsd: 2.55, slippageTicks: 2}),
});
/** Starting equity per cell, USD (pre-registration section 1). */
const PREREGISTERED_EQUITY_USD = 1000000;
/**
 * Extra warm-up loaded before the engine's own: Globex is shut from Friday 16:00 CT to Sunday 17:00 CT and on
 * holidays, so the first bar can come up to about three days after the warm-up start. Four days covers that.
 */
const WARMUP_MARGIN_MS = 4 * DAY_MS;

class FuturesRunError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'FuturesRunError';
        this.code = code;
    }
}

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const instrumentOf = (root) => `${root}-DATED`;

/** The spec of the continuous instrument: linear, settled in USD, one unit per dollar per point. */
function runSpec(root) {
    const p = PRODUCTS[root];
    if (!p) throw new FuturesRunError(`root must be one of ${ROOTS.join(', ')}, got ${JSON.stringify(root)}`, 'ROOT');
    return validateSpec({name: instrumentOf(root), kind: 'future', inverse: false, tickSize: p.tickSize,
        contractSize: p.pointValue, baseCurrency: root, quoteCurrency: 'USD', settlementCurrency: 'USD',
        makerFee: 0, takerFee: 0}, 'futures run');
}

/** The CT calendar date of an instant, 'YYYY-MM-DD'. */
function ctDate(ms) {
    const f = ctFields(ms);
    return isoDate(Date.UTC(f.year, f.month, f.day));
}

/**
 * Gold's first notice day: the last business day of the month before the contract month (rule-derived; holidays from
 * the unverified table of cmecalendar.js, like the calendar itself).
 */
function firstNoticeDate(expirationMs) {
    const f = ctFields(expirationMs);
    const holidays = new Set(expectedDays(new Date(Date.UTC(f.year, f.month, 0)).getUTCFullYear())
        .filter((e) => e.kind === 'holiday').map((e) => e.date));
    let ms = Date.UTC(f.year, f.month, 0);
    for (;;) {
        const dow = new Date(ms).getUTCDay();
        if (dow !== 0 && dow !== 6 && !holidays.has(isoDate(ms))) return isoDate(ms);
        ms -= DAY_MS;
    }
}

function readText(file, what) {
    try {
        return fs.readFileSync(file);
    } catch (error) {
        throw new FuturesRunError(`Cannot read ${what} (${error.code || error.message}): fetch and convert the CME ` +
            'data first (docs/cme-futures-data.md)', 'NO_DATA');
    }
}

/** The dataset's top-level manifest: its sha256 and the sha256 it lists for each file. */
function readDataset(dataset) {
    const text = readText(path.join(dataset, 'manifest.json'), 'the dataset manifest.json');
    let top;
    try {
        top = JSON.parse(text.toString('utf8'));
    } catch (error) {
        throw new FuturesRunError(`The dataset manifest.json is not valid JSON (${error.message})`, 'BAD_MANIFEST');
    }
    if (!top || typeof top.files !== 'object' || top.files === null || !String(top.format).startsWith('cme-futures')) {
        throw new FuturesRunError('The dataset manifest.json is not a CME futures dataset manifest', 'BAD_MANIFEST');
    }
    return {sha256: sha256(text), files: top.files};
}

/** A file of the dataset, checked against the sha256 the top-level manifest lists for it. */
function checkedFile(dataset, top, rel) {
    const entry = top.files[rel];
    if (!entry) throw new FuturesRunError(`The dataset manifest does not list ${rel}`, 'BAD_MANIFEST');
    const text = readText(path.join(dataset, rel), rel);
    if (sha256(text) !== entry.sha256) {
        throw new FuturesRunError(`sha256 of ${rel} differs from the dataset manifest`, 'SHA_MISMATCH');
    }
    return text;
}

/** The root's contracts in its held cycle, from definitions.csv, with their facts and roll anchors. */
function cycleContracts(dataset, top, root) {
    const lines = checkedFile(dataset, top, 'definitions.csv').toString('utf8').split('\n').filter((l) => l !== '');
    const head = lines[0].split(',');
    const col = (name) => head.indexOf(name);
    const out = [];
    for (const line of lines.slice(1)) {
        const f = line.split(',');
        if (f[col('root')] !== root) continue;
        const symbol = f[col('symbol')];
        if (!CYCLES[root].includes(parseSymbol(symbol).monthCode)) continue;
        const expirationMs = Number(f[col('expiration_ms')]);
        const facts = definitionToContract({symbol, tickSize: f[col('tick_size')], pointValue: f[col('point_value')],
            unitOfMeasure: f[col('unit_of_measure')], currency: f[col('currency')]});
        const anchors = {lastTradeDate: ctDate(expirationMs)};
        if (PRODUCTS[root].rollAnchor === 'firstNoticeDate') anchors.firstNoticeDate = firstNoticeDate(expirationMs);
        out.push({symbol, expirationMs, facts, anchors, rel: `${root}/${symbol}/manifest.json`});
    }
    return out.sort((a, b) => a.expirationMs - b.expirationMs);
}

/**
 * The open holdout read (futuresguard.js `withFuturesHoldoutRead`, issue #441) when it covers [from, to), else null.
 * Only the holdout command opens one; every other run reads the research window only.
 */
function holdoutGrant(from, to) {
    const grant = activeFuturesGrant();
    return grant !== null && from >= grant.fromMs && to <= grant.toMs && to > from ? grant : null;
}

/** The contracts a range [from, to) can read: listed with a bars folder, not expired before `from`. */
function contractsFor({dataset, root, from, to}) {
    if (!(to <= FUTURES_BOUNDARY_MS) && holdoutGrant(from, to) === null) {
        throw new FuturesRunError('The range reaches 2025-12-01T00:00:00Z, the futures holdout: a run reads the ' +
            'research window only (docs/futures-read-guard.md)', 'HOLDOUT');
    }
    const top = readDataset(dataset);
    const contracts = cycleContracts(dataset, top, root).filter((c) => c.expirationMs > from && top.files[c.rel]);
    if (contracts.length === 0) {
        throw new FuturesRunError(`No ${root} contract of the dataset covers the range`, 'NO_DATA');
    }
    return {top, contracts};
}

/**
 * The first 1-minute bar time of the root's held-cycle contracts still trading at `before`, from their manifests
 * (each checked against the dataset manifest; no bars read). The walk-forward checks its warm-up with it.
 * @returns {?number} epoch ms, or null when no such contract lists a bar
 */
function dataStartMs({dataset, root, before}) {
    const {top, contracts} = contractsFor({dataset, root, from: before, to: FUTURES_BOUNDARY_MS});
    let first = null;
    for (const c of contracts) {
        const manifest = JSON.parse(checkedFile(dataset, top, c.rel).toString('utf8'));
        for (const entry of Object.values(manifest.files || {})) {
            if (Number.isFinite(entry.from_ms) && (first === null || entry.from_ms < first)) first = entry.from_ms;
        }
    }
    return first;
}

/**
 * What a range reads: the dataset manifest's sha256 and the sha256 of definitions.csv and of each contract manifest
 * (each checked against the dataset manifest). Reads manifests only, no bars.
 */
function provenance({dataset, root, from, to}) {
    const {top, contracts} = contractsFor({dataset, root, from, to});
    const files = {'definitions.csv': top.files['definitions.csv'].sha256};
    // The roll reference reads the settlements (issue #555); the reader checks this sha256 too
    if (!top.files['settlements.csv']) {
        throw new FuturesRunError('The dataset manifest does not list settlements.csv', 'BAD_MANIFEST');
    }
    files['settlements.csv'] = top.files['settlements.csv'].sha256;
    for (const c of contracts) {
        checkedFile(dataset, top, c.rel);
        files[c.rel] = top.files[c.rel].sha256;
    }
    return {manifest_sha256: top.sha256, files, contracts: contracts.map((c) => c.symbol)};
}

/** The trade dates whose whole session lies in [from, to): a session cut by a range edge is not checked. */
function completeSessions(sessions, from, to) {
    return sessions.filter((s) => {
        const b = sessionBounds(s.tradeDate);
        return b.openMs >= from && b.closeMs <= to;
    });
}

/**
 * Weekdays whose whole session lies in [from, to) with no bars and no calendar-table entry. `reconcile` checks the
 * days between the first and the last trade date with bars; this also covers the days before and after them, so data
 * that starts late or ends early inside the range is refused too.
 */
function missingWeekdays(sessions, table, from, to) {
    const seen = new Set(sessions.map((s) => s.tradeDate));
    const listed = new Set(table.map((e) => e.date));
    const out = [];
    for (let ms = Math.floor(from / DAY_MS) * DAY_MS; ms < to; ms += DAY_MS) {
        const date = isoDate(ms);
        const dow = new Date(ms).getUTCDay();
        if (dow === 0 || dow === 6 || seen.has(date) || listed.has(date)) continue;
        const b = sessionBounds(date);
        if (b.openMs >= from && b.closeMs <= to) out.push(date);
    }
    return out;
}

/**
 * Drop, in place, every 1-minute bar that belongs to no session, and return how many were dropped (issue #593). A bar
 * belongs to no session when it has no trade date (`tradeDate` null: the daily break, the weekend) or when its trade
 * date is one the reconciled calendar has the root closed all day (a holiday full close). It is keyed on the trade
 * date and the calendar, never on a clock time, and no bar is given a trade date it does not have. A minute after an
 * early close keeps its trade date and is not dropped here.
 * @param {Object<string, Array<{time: number}>>} minuteBars the bars of each contract, changed in place
 * @param {Object} calendar the root's `reconciledCalendar`
 * @returns {number}
 */
function dropOutsideSession(minuteBars, calendar) {
    let dropped = 0;
    for (const [symbol, rows] of Object.entries(minuteBars)) {
        const kept = rows.filter((r) => {
            const date = tradeDate(r.time);
            return date !== null && !calendar.isClosed(date);
        });
        dropped += rows.length - kept.length;
        if (kept.length) minuteBars[symbol] = kept;
        else delete minuteBars[symbol];
    }
    return dropped;
}

/**
 * Load the range through the guard, check the calendar, schedule the held contract, build the series and cut its
 * offset to whole ticks. `rollOpens` holds the prices each roll is booked at: the new contract's first open at or
 * after the roll, and the old contract's open in that minute or before it (its reference close when it has none).
 * The opening-gap setups (`gapSetups`, a bar object per 1-minute bar of the range, and a pass over the daily bars)
 * are built only when `setups` is true: a replay that is not `scoreMode: 'ota'` never asks for one, and neither does
 * the report's second load (issue #481). `recordsDir` names the private records store the calendar overlay is checked
 * against (issue #571); without it, the store of an open holdout read, else FUTURES_RECORDS_DIR.
 */
function loadSeries({dataset, root, from, to, setups = false, recordsDir}) {
    const {top, contracts} = contractsFor({dataset, root, from, to});
    // The closes no CME notice gives, from the dataset's private overlay, checked against its salted digest before any
    // bar is read (#571). Inside the holdout read, the store is the one the read was logged to.
    const grant = activeFuturesGrant();
    const overlay = loadCalendarOverlay(dataset, {recordsDir: recordsDir || (grant ? grant.recordsDir : undefined)});
    const minuteBars = {};
    const all = [];
    for (const c of contracts) {
        checkedFile(dataset, top, c.rel);
        // Past the boundary only inside the holdout read (contractsFor checked it), with its approval id
        const read = to > FUTURES_BOUNDARY_MS ? {approvalId: holdoutGrant(from, to).approvalId} : {};
        const store = loadFuturesBars(Object.assign({manifestPath: path.join(dataset, c.rel), from, to}, read));
        const rows = [];
        for (let i = 0; i < store.length; i++) {
            rows.push({time: store.time[i], open: store.open[i], high: store.high[i], low: store.low[i],
                close: store.close[i], volume: store.volume[i], symbol: c.symbol});
        }
        if (rows.length) minuteBars[c.symbol] = rows;
        // One push per row: a spread of a contract's rows would pass more arguments than a call takes
        for (const r of rows) all.push(r);
    }
    const read = observedSessions(all);
    if (read.length === 0) throw new FuturesRunError(`No ${root} bar in the range`, 'NO_DATA');
    const table = expectedDayTable(new Date(from).getUTCFullYear(), new Date(to).getUTCFullYear(), root, overlay);
    assertReconciled(reconcile(completeSessions(read, from, to), table));
    const missing = missingWeekdays(read, table, from, to);
    if (missing.length) {
        throw new FuturesRunError(`CME calendar does not reconcile with the data: no bars and not in the table ` +
            `on ${missing.join(', ')} (before the first or after the last trade date with bars)`, 'CALENDAR');
    }
    // Every bar that belongs to no session is dropped here, before the schedule, the series and the engine, and
    // counted (issue #593): the same rule for every window, the holdout's included
    const outsideSessionDropped = dropOutsideSession(minuteBars, reconciledCalendar(read, root, {from, to, overlay}));
    all.length = 0;
    for (const rows of Object.values(minuteBars)) for (const r of rows) all.push(r);
    const sessions = outsideSessionDropped ? observedSessions(all) : read;
    if (sessions.length === 0) throw new FuturesRunError(`No ${root} bar of a session in the range`, 'NO_DATA');
    const volumes = {};
    for (const b of all) {
        const date = tradeDate(b.time);
        if (!date) continue;
        volumes[date] = volumes[date] || {};
        volumes[date][b.symbol] = (volumes[date][b.symbol] || 0) + b.volume;
    }
    const schedule = frontMonthSchedule({tradeDates: sessions.map((s) => s.tradeDate), volumes,
        contracts: Object.fromEntries(contracts.map((c) => [c.symbol, c.anchors]))});
    // The roll reference is the final settlement spread (issue #555). Settlements are read like the bars: through the
    // guard, up to `to`, with the approval id only inside the holdout command's open read (no new log line there).
    const settleRead = to > FUTURES_BOUNDARY_MS ? {approvalId: holdoutGrant(from, to).approvalId} : {};
    const settlements = loadFuturesSettlements(Object.assign({dataset, from, to}, settleRead));
    const series = continuousSeries({minuteBars, schedule, fromMs: from, toMs: to, settlements, root});
    if (series.length === 0) throw new FuturesRunError(`No ${root} bar of the held contracts in the range`, 'NO_DATA');
    if (series.stoppedBefore) {
        throw new FuturesRunError(`The data of ${series.stoppedBefore.from} ends before its roll into ` +
            `${series.stoppedBefore.to}: fetch the missing bars`, 'SHORT_SERIES');
    }
    const aligned = alignToTicks(series, PRODUCTS[root].tickSize);
    aligned.rollOpens = rollOpens(aligned, minuteBars);
    aligned.schedule = schedule;
    aligned.facts = Object.fromEntries(contracts.map((c) => [c.symbol, c.facts]));
    aligned.outsideSessionDropped = outsideSessionDropped;
    aligned.gapSetups = setups && hasGapSetups(root) ?
        gapSetups(aligned, root, reconciledCalendar(sessions, root, {from, to, overlay})) : new Map();
    return aligned;
}

/**
 * The opening-gap setups of ES and NQ (T28a section 5, `cmesetups.js`), keyed by `orderTime`: the close of the
 * 08:30 CT RTH open bar, when the engine may act on one. They are read from the series the engine sees (the adjusted
 * prices, so a gap never spans two price levels) and from its trade-date daily bars for the ATR(14) known at the prior
 * session's close. A record holds only what is known at its `orderTime` (the first-hour range is gated by
 * `firstHourAt` and not read here). GC has none (P14): an empty map. `calendar` is the root's `reconciledCalendar`
 * (issue #456): the session closes and the completeness of each RTH come from it, not from the caller. The missing
 * minutes an RTH may have and still give a prior close are the root's `PRODUCTS[root].maxMissingMinutes` (issue #513);
 * `options.maxMissingMinutes` replaces it (a test, or a what-if run).
 * @returns {Map<number, Object>}
 */
function gapSetups(series, root, calendar, options = {}) {
    if (!hasGapSetups(root)) return new Map();
    const {maxMissingMinutes = PRODUCTS[root].maxMissingMinutes} = options;
    const bars = [];
    for (let i = 0; i < series.length; i++) {
        bars.push({time: series.time[i], open: series.open[i], high: series.high[i], low: series.low[i],
            close: series.close[i], volume: series.volume[i]});
    }
    const daily = buildSessionBars(bars, {timeframes: [1440]}).bars[1440];
    const setups = buildSetups(bars, {root, calendar, atrBefore: (date) => dailyAtrBefore(daily, date),
        maxMissingMinutes});
    return new Map(setups.map((s) => [s.orderTime, s]));
}

/** First index `k` below `n` with `timeAt(k) >= t` (times ascending), or `n`. */
function firstAtOrAfter(n, timeAt, t) {
    let lo = 0;
    let hi = n;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (timeAt(mid) < t) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

/** The prices each applied roll is booked at (see loadSeries). */
function rollOpens(series, minuteBars) {
    const out = {};
    for (const r of series.rolls) {
        const i = firstAtOrAfter(series.length, (k) => series.time[k], r.atMs);
        const old = minuteBars[r.from] || [];
        const k = firstAtOrAfter(old.length, (j) => old[j].time, r.atMs);
        const own = k < old.length && old[k].time <= series.time[i];
        out[`${r.from}>${r.to}`] = {time: series.time[i], oldPrice: own ? old[k].open : r.fromPrice,
            newPrice: series.rawOpen[i], oldSource: own ? 'open' : 'reference_close'};
    }
    return out;
}

/**
 * The broker of a futures run: the dated-futures broker (rows tagged with the held contract), with fees in USD per
 * contract per side on every fill, and rolls priced by `rollFills` with the config's fee and slippage.
 */
class FuturesBroker extends DatedBroker {
    constructor(options) {
        super(options);
        if (!(typeof options.feePerSideUsd === 'number' && Number.isFinite(options.feePerSideUsd) &&
            options.feePerSideUsd >= 0)) {
            throw new FuturesRunError('FuturesBroker needs feePerSideUsd, USD 0 or more', 'BAD_FEE');
        }
        this.feePerSideUsd = options.feePerSideUsd;
        this.root = options.root;
    }

    _fee(cfg, liquidity, amount) {
        return this.feePerSideUsd * amount / cfg.contractSize;
    }

    /** The spec the engine sizes from: the per-contract fee as a share of the notional at the last raw close. */
    getInstrumentSpec(instrument) {
        const spec = super.getInstrumentSpec(instrument);
        const mark = this._marks.get(instrument);
        return Object.assign(spec, {takerFee: mark > 0 ? this.feePerSideUsd / (spec.contractSize * mark) : 0});
    }

    bookRoll({time, instrument, oldPrice, newPrice, from, to}) {
        const cfg = this._instrument(instrument);
        const size = this._position(instrument).size;
        if (size === 0) return null;
        const p = PRODUCTS[this.root];
        const cost = rollFills({roll: {from, to, fromPrice: oldPrice, toPrice: newPrice},
            side: size > 0 ? 'long' : 'short', qty: Math.round(Math.abs(size) / cfg.contractSize),
            facts: {tickSize: p.tickSize, tickValue: p.tickValue}, slippageTicks: this.slippageTicks,
            feeTable: {[this.root]: {usdPerSide: this.feePerSideUsd}}});
        const account = this._account(cfg.settlementCurrency);
        const fills = [];
        for (const leg of cost.legs) {
            const label = `roll:${from}>${to}|${leg.action === 'close' ? 'rollclose' : 'rollopen'}`;
            const amount = leg.qty * cfg.contractSize;
            this.heldContract = leg.contract;
            const realized = this._applyToPosition(instrument, leg.side, amount, leg.price);
            account.realized += realized;
            this._record({type: 'fill', time, label, order_id: null, direction: leg.side, price: leg.price, amount,
                liquidity: 'taker', fee: leg.feeUsd, realized_pnl: realized, roll: true}, instrument,
            cfg.settlementCurrency);
            account.fees += leg.feeUsd;
            this._record({type: 'fee', time, label, order_id: null, price: leg.price, amount, liquidity: 'taker',
                fee: leg.feeUsd}, instrument, cfg.settlementCurrency);
            fills.push({label, price: leg.price, amount, fee: leg.feeUsd, realized_pnl: realized});
        }
        this._marks.set(instrument, newPrice);
        return {size, fee: cost.feesUsd, slippage: cost.slippageUsd, cost: cost.costUsd, gap: oldPrice - newPrice,
            fills};
    }
}

/**
 * A price within float noise of the tick grid, as the tick decimal (issue #495); any other price unchanged. On GC's
 * 0.1 tick, 99.6 + 2.5 is 102.10000000000001 in floating point: that is 1021 ticks, and is given as 102.1.
 */
function onGrid(price, tick) {
    const units = price / tick;
    const near = Math.round(units);
    return Math.abs(units - near) < 1e-9 ? ticksToPrice(near, tick) : price;
}

/** The dated-futures connector on a CME series: linear marks, its own broker, rolls at the next open. */
class FuturesConnector extends DatedConnector {
    get marksLinear() {
        return true;
    }

    constructor(options) {
        super(options);
        /** The orders whose price was moved to the tick, by part of the bracket (ROUNDED_KINDS), issue #528. */
        this.rounded = Object.fromEntries(ROUNDED_KINDS.map((kind) => [kind, 0]));
    }

    /** The raw price of an engine price, without the float noise of the offset (onGrid). */
    toFillPrice(price) {
        return onGrid(super.toFillPrice(price), this.series.tick);
    }

    _toEngine(rawPrice) {
        return onGrid(super._toEngine(rawPrice), this.series.tick);
    }

    _createBroker(options) {
        return new FuturesBroker(options);
    }

    /**
     * An order price on the root's tick grid, the trader's conservative way (issue #521): a buy limit down, a sell
     * limit up, a buy stop up, a sell stop down (a stop moves away from the market). The engine rounds its stops and
     * targets itself but not a limit entry (`entryOffsetTicks` need not be whole ticks) or the price a stop is
     * moved to (a breakeven stop sits on the planned entry), so every order passes here, the one door to the broker.
     * A price on the grid, a market order and a price that is not a number are returned as they are. The offset
     * between the engine's prices and the broker's is a whole number of ticks, so the engine's grid is the broker's.
     * @param {string} orderType
     * @param {number} price - the engine's price
     * @returns {number}
     */
    _onTick(orderType, price) {
        const way = ROUND_WAY[orderType];
        const n = Number(price);
        return way && Number.isFinite(n) && n > 0 ? roundToTick(n, this.series.tick, way) : price;
    }

    /** Count one order whose price `_onTick` moved: `kind` is one of ROUNDED_KINDS. */
    _countRounded(kind, orderType, price) {
        const rounded = this._onTick(orderType, price);
        if (rounded !== price && Math.abs(rounded - Number(price)) > this.series.tick * 1e-6) {
            this.rounded[kind]++;
        }
        return rounded;
    }

    async placeOrder(instrument, orderType, orderSizeUSD, price, label = 'tradingapp', reduceOnly = false) {
        // The part of the bracket is the last part of the label (`<uid>|entry`, `|stop`, `|target`); a resting
        // limit entry is counted as `limit`, a market order has no price and is never counted
        const part = String(label).split('|').pop();
        const kind = {entry: 'limit', stop: 'stop', target: 'target'}[part] || 'other';
        return super.placeOrder(instrument, orderType, orderSizeUSD, this._countRounded(kind, orderType, price),
            label, reduceOnly);
    }

    async editStopOrder(orderId, orderSizeUSD, stopPrice) {
        const order = this.broker._orders.get(orderId);
        const type = order ? (order.direction === 'buy' ? 'buy_stop_market' : 'sell_stop_market') : null;
        return super.editStopOrder(orderId, orderSizeUSD,
            type ? this._countRounded('stop_edit', type, stopPrice) : stopPrice);
    }

    _rollPrices(roll) {
        return this.series.rollOpens[`${roll.from}>${roll.to}`];
    }

    /**
     * The opening-gap setup the engine may act on at `nowMs` (issue #458, T28a rule 5.6): the one whose RTH open bar
     * has just closed, or null. Once per trade date, never later in the day.
     */
    getGapSetup(nowMs) {
        return (this.series.gapSetups && this.series.gapSetups.get(nowMs)) || null;
    }

    _unrealized() {
        const p = this.broker.getPositionFor(this.instrument);
        if (p.size === 0 || !this._rawPrice) return 0;
        return p.size * (this._rawPrice - p.average_price);
    }
}

/**
 * The first epoch ms the run loads (`loadFrom`) and the one the data must reach back to (`need`, the engine's
 * warm-up start); see WARMUP_MARGIN_MS.
 */
function loadRange(need) {
    return {need, loadFrom: need - WARMUP_MARGIN_MS};
}

/**
 * Build the replay. `broker` holds the config's broker settings; the deposit is `equityUsd`. The gap setups are
 * built only when `scoreMode` is 'ota'.
 * @returns {{connector: FuturesConnector, series: Object}}
 */
function prepare({dataset, root, loadFrom, replayFrom, replayTo, timeframes, broker, feePerSideUsd, equityUsd,
    scoreMode}) {
    const series = loadSeries({dataset, root, from: loadFrom, to: replayTo, setups: scoreMode === 'ota'});
    const connector = new FuturesConnector({instrument: instrumentOf(root), instrumentSpec: runSpec(root),
        venue: HistoricalDataConnector.VENUES.cme, timeframes, replayFrom, series,
        // The store of a holdout read was checked by the futures guard: the BTC guard is not asked about it (#441)
        coveredByFuturesRead: (range) => holdoutGrant(range.from, range.to) !== null,
        broker: Object.assign({}, broker, {depositBTC: undefined, deposits: {USD: equityUsd}, feePerSideUsd,
            root})});
    return {connector, series};
}

/** The held contract's raw bars of [from, to), from a series built over the run's load range (the report's marks). */
function rawBars({dataset, root, loadFrom, from, to}) {
    const s = rawStore(loadSeries({dataset, root, from: loadFrom, to}));
    let a = 0;
    while (a < s.length && s.time[a] < from) a++;
    const cut = (col) => col.slice(a);
    return {length: s.length - a, time: cut(s.time), open: cut(s.open), high: cut(s.high), low: cut(s.low),
        close: cut(s.close), volume: cut(s.volume)};
}

/** The manifest's `futures` section: the rolls with their USD costs and the engine's offset (for the report). */
function summarise(connector) {
    const s = connector.series;
    const rolls = connector.rollLog.map((r) => ({
        effective: new Date(r.effective_ms).toISOString(), effective_ms: r.effective_ms, from: r.from, to: r.to,
        reference_time: new Date(r.ref_time_ms).toISOString(), gap: r.gap, tick_gap: r.tick_gap,
        offset_after: r.offset_after, fill_from_price: r.from_price, fill_to_price: r.to_price,
        fill_from_source: s.rollOpens[`${r.from}>${r.to}`].oldSource, position: r.booked ? r.booked.size : 0,
        fee_usd: r.booked ? r.booked.fee : 0, slippage_usd: r.booked ? r.booked.slippage : 0,
        cost_usd: r.booked ? r.booked.cost : 0,
    }));
    const sum = (key) => rolls.reduce((a, r) => a + r[key], 0);
    return {
        instrument: connector.instrument, root: connector.broker.root, contracts: s.contracts.slice(),
        offset_at_replay_start: connector.offsetAtStart, rolls_before_replay: s.rolls.length - rolls.length,
        rolls, rolls_booked: rolls.filter((r) => r.position !== 0).length, roll_fee_usd: sum('fee_usd'),
        roll_slippage_usd: sum('slippage_usd'), roll_cost_usd: sum('cost_usd'), min_adjusted_low: s.minAdjustedLow,
        schedule_rolls: s.schedule ? s.schedule.rolls.map((r) => Object.assign({}, r)) : [],
        // The roll reference rule and its fallbacks over the whole loaded series (issue #555); dates and counts only
        roll_reference: s.rollReference ? JSON.parse(JSON.stringify(s.rollReference)) : null,
        // The 1-minute bars of this root dropped before the engine because they belong to no session (#593); a count
        outside_session_dropped: s.outsideSessionDropped || 0,
    };
}

module.exports = {ROOTS, CYCLES, PREREGISTERED_COSTS, PREREGISTERED_EQUITY_USD, WARMUP_MARGIN_MS, FuturesRunError,
    FuturesBroker, FuturesConnector, instrumentOf, runSpec, firstNoticeDate, provenance, loadSeries, loadRange,
    prepare, rawBars, summarise, rollOpens, dataStartMs, gapSetups, onGrid};
