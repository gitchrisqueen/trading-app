/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The evaluation of the carry paper forward test: criteria F1 to F5 and E1 to E4 (section 4.1 of
 * docs/go-no-go/forward-test-carry-testnet.md), the series of section 2 and the verdict row of section 7.
 *
 * Pure: no file, no clock, no network. The caller (scripts/forward/carry-evaluate.js) reads the ledger and the public
 * data, makes the one guarded read and runs C through the backtest; this module only computes. It sends no order and
 * requires no exchange client: the frozen carry functions, the paper-account module and the risk-bar helpers only.
 *
 * Input of `evaluate`:
 *   point0   the ledger's POINT0 line
 *   records  `{decision, paperFill, snapshot, alert, stopped}`, each an array of ledger records, oldest first
 *   data     `{bars, fundingRows}`: the final public data, `{time_ms, open, close}` and `{time_ms, interest_1h}`
 *   c        `{decisions, fills}`: what the backtest run made over the same window (its decision records and its
 *            `fill` ledger events); C's account is then rebuilt from those fills by the same paper-account module
 *   killLine the first line of the kill-switch file, or null
 */
'use strict';

const carry = require('../strategies/carry');
const tsmom = require('../strategies/tsmom');
const pa = require('./paperaccount');
const RB = require('../backtest/riskbar');

const MIN = 60000;
const HOUR = 3600000;
const DAY = 86400000;
const SPEC = Object.freeze({inverse: true, contractSize: 10});
const PARAMS = carry.resolveParams({});
const DECISION_WINDOW_MS = 3 * MIN;
const TAU_FIXED = 0.25;
const TAU_PER_STATE_CHANGE = 0.65;
const F5_LIMIT = 30;
const TOO_FEW_DAYS = 14;
const EQUITY_REL_TOL = 1e-4;
const NUMBER_REL_TOL = 1e-9;
const SIZE_TOL_USD = 10;
const REMOVED = 'removed (paper mode)';
// Section 3.4: the kill-switch lines that name a cause. RL3 is removed and RL6 is folded into the kill switch, so
// `operator:RL3`, `operator:RL6` and any other number are owner lines, as the runner and the ledger treat them.
const STOP_LINE = /^(owner|operator:(RL1|RL2|RL4|RL5|OF[1-6]))$/;
/** Section 3.1: the end point P is the first daily point at least `minDays` after point 0 that follows a round trip. */
const END_RULE = Object.freeze({minDays: 56, capDays: 182});

class EvaluationError extends Error {
    constructor(message) {
        super(message);
        this.name = 'EvaluationError';
    }
}

const need = (ok, message) => {
    if (!ok) {
        throw new EvaluationError(message);
    }
};
const iso = (ms) => new Date(ms).toISOString();
const near = (a, b, rel) => Math.abs(a - b) <= rel * Math.max(1, Math.abs(a), Math.abs(b));
const fmt = (x) => (Math.round(x * 100) / 100).toFixed(2);
const isFlat = (position) => Math.abs(position) < 1e-9;

// ---------------------------------------------------------------- how the attempt ended (sections 3.1 to 3.4)

/**
 * The end point P of section 3.1: the first daily point at least `minDays` after point 0 at which a round trip is
 * complete strictly before it (an entry fill, flat to short, then an exit fill, short to flat, both cause `rebalance`),
 * or point 0 plus `capDays`, whichever comes first. The same rule as the runner's `isEnd`
 * (scripts/forward/carry-paper-loop.js); a test pins the two to the same cases. `rule` is a seam for the unit tests:
 * the command never passes it, so the frozen 56 and 182 days always apply.
 * @param {number} point0Ms
 * @param {Array<{cause: string, side: string, amount: number, positionAfter: number, barMs: number}>} fills the
 *        `paperFill` records, in ledger order
 * @param {{minDays: number, capDays: number}} [rule]
 */
function endPointOf(point0Ms, fills, rule = END_RULE) {
    let entered = false;
    let doneMs = null;
    for (const f of fills) {
        if (f.cause !== 'rebalance') {
            continue;
        }
        const before = f.positionAfter - (f.side === 'buy' ? f.amount : -f.amount);
        if (isFlat(before) && f.positionAfter < 0) {
            entered = true;
        } else if (before < 0 && isFlat(f.positionAfter) && entered) {
            doneMs = f.barMs;
            break;
        }
    }
    const cap = point0Ms + rule.capDays * DAY;
    if (doneMs === null) {
        return cap;
    }
    const firstAfter = point0Ms + (Math.floor((doneMs - point0Ms) / DAY) + 1) * DAY;
    return Math.min(cap, Math.max(point0Ms + rule.minDays * DAY, firstAfter));
}

/** The stop bar of sections 3.2 and 3.4: the trip time rounded up to the next whole minute. */
const stopBarStart = (tripMs) => Math.ceil(tripMs / MIN) * MIN;

/**
 * The trip time of the runner's own stop, from the ledger: the `atMs` of the alert whose code is the stop's cause
 * (`RL1`, `operator:OF3`...). Null for an owner stop, which writes no alert, or a ledger without one.
 */
function tripMsOf(records) {
    const stopped = records.stopped[0];
    const code = stopped ? String(stopped.cause).replace(/^operator:/, '') : '';
    if (!/^(RL|OF)[0-9]+$/.test(code)) {
        return null;
    }
    const alerts = (records.alert || []).filter((a) => a.code === code);
    return alerts.length ? alerts[alerts.length - 1].atMs : null;
}

/** The start of the first bar at or after `ms`, or null (bars are sorted). */
function barAtOrAfter(bars, ms) {
    let lo = 0;
    let hi = bars.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (bars[mid].time_ms < ms) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo < bars.length ? bars[lo].time_ms : null;
}

/** The 08:00 points from point 0 that are strictly before `endMs`: the days that needed a decision. */
function expectedPoints(point0Ms, endMs) {
    const out = [];
    for (let p = point0Ms; p < endMs; p += DAY) {
        out.push(p);
    }
    return out;
}

function missedPoints(decisions, point0Ms, endMs) {
    return expectedPoints(point0Ms, endMs).filter((p) =>
        !decisions.some((d) => d.pointMs === p && d.atMs >= p && d.atMs <= p + DECISION_WINDOW_MS));
}

/**
 * The daily and end snapshots of the ledger, one per point: the LAST one written for each point, in ledger order. A
 * restart between a point's daily snapshot and its decision leaves two `daily` snapshots for that point (#396); the
 * later one is the point's. A restart or stop snapshot is not a point.
 */
function snapshotsByPoint(snapshots) {
    const lastOf = new Map();
    for (const s of snapshots) {
        if (s.reason === 'daily' || s.reason === 'end') {
            lastOf.set(`${s.reason}:${s.pointMs}`, s);
        }
    }
    return [...lastOf.values()];
}

/** The first RL or OF condition that the ledger shows at its last snapshot, or null (section 3.4, last table row). */
function conditionAtLastSnapshot(records, point0Ms, endMs) {
    const snaps = records.snapshot;
    const last = snaps[snaps.length - 1];
    if (last) {
        const over = (s) => -s.positionUsd > 1.1 * s.equityBtc * s.markPrice;
        // RL1 is two daily points in a row (counted once per point): two snapshots of one point, or a restart
        // snapshot, are not two points
        const points = snapshotsByPoint(snaps);
        if (points.length > 1 && over(points[points.length - 1]) && over(points[points.length - 2])) {
            return 'RL1';
        }
        if (last.positionUsd > 0) {
            return 'RL2';
        }
    }
    const perDay = new Map();
    for (const f of records.paperFill.filter((x) => x.cause === 'rebalance')) {
        perDay.set(f.pointMs, (perDay.get(f.pointMs) || 0) + 1);
    }
    if ([...perDay.values()].some((n) => n > 1)) {
        return 'RL4';
    }
    if (last && (last.drawdownUsd > 0.35 || last.drawdownBtc > 0.35)) {
        return 'RL5';
    }
    return missedPoints(records.decision, point0Ms, endMs).length >= 2 ? 'OF1' : null;
}

/**
 * The cause, the end E and the open position that the evaluation must close, from the ledger alone.
 * @returns {{cause: string, endMs: number, closing: ?{side: string, amount: number}, how: string}}
 */
function resolveEnd(point0, records, killLine, endRule = END_RULE) {
    const {paperFill: fills, snapshot: snaps} = records;
    const stopped = records.stopped[0] || null;
    // A restart snapshot has no point (`pointMs` null): it is not "the last snapshot" of sections 3.4 and 7
    const dated = snaps.filter((s) => s.reason !== 'restart' && Number.isFinite(s.pointMs));
    const lastSnap = dated[dated.length - 1] || null;
    const open = fills.length ? fills[fills.length - 1].positionAfter : 0;
    const closeOf = (position) => (isFlat(position) ? null : {side: position < 0 ? 'buy' : 'sell',
        amount: Math.abs(position)});
    if (stopped && stopped.cause === 'end') {
        // Ruling (B): an end stop closes at P, whatever time the record carries (section 3.1)
        const P = endPointOf(point0.point0Ms, fills, endRule);
        if (stopped.closeFillSeq !== null) {
            need(fills.find((x) => x.seq === stopped.closeFillSeq),
                'the stopped record names a closing fill that is not in the ledger');
            return {cause: 'end', endMs: P, closing: null, how: 'closing fill in the ledger'};
        }
        return isFlat(stopped.positionUsd) ? {cause: 'end', endMs: P, closing: null, how: 'flat when stopped'} :
            {cause: 'end', endMs: P, closing: closeOf(stopped.positionUsd),
                how: 'closed by the evaluation at the end point'};
    }
    if (stopped) {
        if (stopped.closeFillSeq !== null) {
            const f = fills.find((x) => x.seq === stopped.closeFillSeq);
            need(f, 'the stopped record names a closing fill that is not in the ledger');
            return {cause: stopped.cause, endMs: f.barMs, closing: null, how: 'closing fill in the ledger'};
        }
        if (!isFlat(stopped.positionUsd)) {
            // The stop bar of the trip (J3); an owner stop has no trip alert, so the record's own time stands
            const trip = tripMsOf(records);
            return {cause: stopped.cause, endMs: stopBarStart(trip === null ? stopped.atMs : trip),
                closing: closeOf(stopped.positionUsd), how: 'closed by the evaluation at the stopped record'};
        }
        const endSnap = snaps.filter((s) => s.reason === 'end').pop() || lastSnap;
        return {cause: stopped.cause, endMs: endSnap ? endSnap.pointMs : point0.point0Ms, closing: null,
            how: 'flat when stopped'};
    }
    const afterLast = lastSnap ? point0.point0Ms + Math.ceil((lastSnap.pointMs + 1 - point0.point0Ms) / DAY) * DAY :
        point0.point0Ms + DAY;
    const condition = conditionAtLastSnapshot(records, point0.point0Ms, afterLast);
    const line = typeof killLine === 'string' ? killLine.trim() : '';
    // A kill-switch line that names a cause is kept as written; a condition found in the ledger replaces only `owner`
    const named = STOP_LINE.test(line) && line !== 'owner' ? line : null;
    const cause = named || condition || 'owner';
    return {cause, endMs: afterLast, closing: closeOf(open), how: 'runner dead: closed by the evaluation'};
}

/** The quantity that tripped a risk limit, as text for the section 7 sentence, read from the ledger's last records. */
function limitValue(cause, records) {
    const limit = cause.replace('operator:', '');
    const snaps = records.snapshot;
    const last = snaps[snaps.length - 1];
    if (limit === 'RL4') {
        const perDay = new Map();
        records.paperFill.filter((f) => f.cause === 'rebalance').forEach((f) => perDay.set(f.pointMs,
            (perDay.get(f.pointMs) || 0) + 1));
        return `${Math.max(0, ...perDay.values())} paper fills in one day`;
    }
    if (!last) {
        return 'no snapshot';
    }
    if (limit === 'RL1') {
        return `${fmt(Math.max(0, -last.positionUsd) / (last.equityBtc * last.markPrice))} times equity short`;
    }
    if (limit === 'RL2') {
        return `${fmt(Math.max(0, last.positionUsd))} USD long`;
    }
    const inBtc = last.drawdownBtc > last.drawdownUsd;
    return `${fmt(100 * (inBtc ? last.drawdownBtc : last.drawdownUsd))}% drawdown in ${inBtc ? 'BTC' : 'USD'}`;
}

// ---------------------------------------------------------------- the accounts

function markBefore(byTime, ms) {
    for (let t = ms - MIN; t >= ms - DAY; t -= MIN) {
        if (byTime.has(t)) {
            return byTime.get(t);
        }
    }
    return null;
}

/** B or C: the rebuilt account, its daily series cut at E and ending with the point after the closing fill. */
function buildAccount({point0, fills, data, byTime, endMs}) {
    const built = pa.rebuild({point0: {point0Ms: point0.point0Ms, startingEquityBtc: point0.startingEquityBtc},
        paperFills: fills, fundingRows: data.fundingRows, bars: data.bars, endMs});
    const series = built.series.slice();
    const last = series[series.length - 1];
    const mark = last.pointMs === endMs ? {close: last.markPrice, time_ms: last.markBarMs} : markBefore(byTime, endMs);
    need(mark, 'no bar to mark the end of the window');
    const snap = pa.snapshotOf(built.account, {markPrice: mark.close, markBarMs: mark.time_ms,
        peaks: {peakEquityUsd: last.peakEquityUsd, peakEquityBtc: last.peakEquityBtc}});
    const end = Object.assign({pointMs: endMs}, snap);
    series[last.pointMs === endMs ? series.length - 1 : series.length] = end;
    return {series, daily: built.series, account: built.account, fills: built.fills};
}

function maxDrawdownPct(values) {
    let peak = -Infinity;
    let worst = 0;
    for (const v of values) {
        peak = Math.max(peak, v);
        worst = peak > 0 ? Math.max(worst, 1 - v / peak) : worst;
    }
    return worst * 100;
}

const returnPct = (values) => (values[values.length - 1] / values[0] - 1) * 100;

function stateChanges(fills) {
    let position = 0;
    let n = 0;
    for (const f of fills) {
        n += isFlat(position) !== isFlat(f.positionAfter) ? 1 : 0;
        position = f.positionAfter;
    }
    return n;
}

/** The income of section 4.1 F4, in USD: funding, fees and slippage, each at its own price. */
function incomeOf(built, data, point0Ms, endMs) {
    let account = Object.assign(pa.newAccount(1), {segments: built.account.segments, fundingThroughMs: point0Ms});
    let fundingUsd = 0;
    let fundingBarsBtc = 0;
    let b = 0;
    let lo = 0;
    for (let h = point0Ms; h + HOUR <= endMs; h += HOUR) {
        while (b < data.bars.length && data.bars[b].time_ms < h) {
            b++;
        }
        const slice = [];
        for (let j = b; j < data.bars.length && data.bars[j].time_ms < h + HOUR; j++) {
            slice.push(data.bars[j]);
        }
        const prior = account;
        account = pa.advance(account, {fundingRows: data.fundingRows, bars: slice, toMs: h + HOUR});
        if (account.fundingBtcCum !== prior.fundingBtcCum) {
            // Each bar's funding is valued at that bar's own open (F4, J10). The rows this hour needs: those from
            // the hour's start to its end stamp, and the first one after, which lets a missing stamp carry its rate.
            while (lo < data.fundingRows.length && data.fundingRows[lo].time_ms < h) {
                lo++;
            }
            let hi = lo;
            while (hi < data.fundingRows.length && data.fundingRows[hi].time_ms <= h + HOUR) {
                hi++;
            }
            const rows = data.fundingRows.slice(lo, hi + 1);
            for (const bar of slice) {
                const one = pa.advance(prior, {fundingRows: rows, bars: [bar], toMs: h + HOUR});
                fundingBarsBtc += one.fundingBtcCum - prior.fundingBtcCum;
                fundingUsd += (one.fundingBtcCum - prior.fundingBtcCum) * bar.open;
            }
        }
    }
    need(near(account.fundingBtcCum, built.account.fundingBtcCum, NUMBER_REL_TOL), 'the funding sums disagree');
    need(near(fundingBarsBtc, account.fundingBtcCum, NUMBER_REL_TOL), 'the per-bar funding does not add up');
    const feesUsd = built.fills.reduce((s, f) => s + f.feeBtc * f.fillPrice, 0);
    const slippageUsd = built.fills.reduce((s, f) => s + f.amount * Math.abs(f.open - f.fillPrice) / f.open, 0);
    return {fundingBtc: account.fundingBtcCum, fundingUsd, feesBtc: built.account.feesBtcCum, feesUsd, slippageUsd,
        netUsd: fundingUsd - feesUsd - slippageUsd};
}

// ---------------------------------------------------------------- F1 to F5

const stateOf = (action, current, target) => ((action === 'trade' ? target : current) < 0 ? 'short' : 'flat');

function rowsEqual(a, b) {
    return a.length === b.length && a.every((r, i) => r.time_ms === b[i].time_ms && r.interest_1h === b[i].interest_1h);
}

function checkF1(records, c, data, point0Ms, endMs) {
    const exceptions = [];
    for (const d of records.decision) {
        const s = carry.signal(d.fundingRows, d.pointMs, PARAMS);
        const skipped = s.reason !== null;
        const dir = skipped ? null : carry.direction(s.annualised, d.positionBefore < 0, PARAMS);
        const bad = (skipped ? d.action !== 'skip' : d.action === 'skip' || d.direction !== dir ||
            d.annualisedFunding !== s.annualised) || d.rowsUsed !== s.rows || d.coverage !== s.coverage;
        if (bad) {
            exceptions.push({pointMs: d.pointMs, seq: d.seq});
        }
    }
    const logged = new Map();
    records.decision.forEach((d) => logged.set(d.pointMs, d));
    const differences = [];
    let loggedState = 'flat';
    for (const cd of c.decisions.filter((x) => x.time >= point0Ms && x.time < endMs)) {
        const d = logged.get(cd.time);
        loggedState = d ? stateOf(d.action, d.positionBefore, d.target) : loggedState;
        if (loggedState === stateOf(cd.action, cd.current_position, cd.target_position)) {
            continue;
        }
        const finalRows = data.fundingRows.filter((r) => r.time_ms > cd.time - 7 * DAY && r.time_ms <= cd.time);
        const cause = !d ? 'missed' : rowsEqual(d.fundingRows, finalRows) ? 'unexplained' : 'rows-differ';
        differences.push(Object.assign({pointMs: cd.time, cause, loggedState,
            cState: stateOf(cd.action, cd.current_position, cd.target_position)},
        cause === 'rows-differ' ? {loggedRows: d.fundingRows, finalRows} : {}));
    }
    const explained = differences.every((x) => x.cause !== 'unexplained');
    const pass = exceptions.length === 0 && differences.length <= 1 && explained;
    return {pass, exceptions, differences, decisionsChecked: records.decision.length};
}

function checkReturns(b, c, bChanges) {
    const tau = TAU_FIXED + TAU_PER_STATE_CHANGE * bChanges;
    const diffUsd = Math.abs(b.returnUsdPct - c.returnUsdPct);
    const diffBtc = Math.abs(b.returnBtcPct - c.returnBtcPct);
    const ddUsdOk = b.maxDrawdownUsdPct <= c.maxDrawdownUsdPct + tau;
    const ddBtcOk = b.maxDrawdownBtcPct <= c.maxDrawdownBtcPct + tau;
    return {
        F2: {pass: diffUsd <= tau && diffBtc <= tau, tau, usd: {diff: diffUsd, B: b.returnUsdPct, C: c.returnUsdPct},
            btc: {diff: diffBtc, B: b.returnBtcPct, C: c.returnBtcPct}},
        F3: {pass: ddUsdOk && ddBtcOk, tau, usd: {B: b.maxDrawdownUsdPct, C: c.maxDrawdownUsdPct},
            btc: {B: b.maxDrawdownBtcPct, C: c.maxDrawdownBtcPct}},
    };
}

/** F4: the income net of every cost is at least 0 USD. */
const checkF4 = (netUsd) => ({pass: netUsd >= 0, netUsd});

/** F5: the whole-account drawdown is at most 30% in USD and in BTC; `marketPath` is true when C's passed 30% too. */
function checkF5(b, c) {
    const failed = [['usd', b.maxDrawdownUsdPct, c.maxDrawdownUsdPct], ['btc', b.maxDrawdownBtcPct,
        c.maxDrawdownBtcPct]].filter((x) => x[1] > F5_LIMIT);
    return {pass: failed.length === 0, usd: b.maxDrawdownUsdPct, btc: b.maxDrawdownBtcPct, limit: F5_LIMIT,
        c: {usd: c.maxDrawdownUsdPct, btc: c.maxDrawdownBtcPct}, marketPath: failed.every((x) => x[2] > F5_LIMIT)};
}

// ---------------------------------------------------------------- E1 to E4

function checkE1(records, point0Ms, endMs) {
    const missed = missedPoints(records.decision, point0Ms, endMs);
    return {pass: missed.length <= 1, missed};
}

function checkE2(records, built, {point0Ms, bars, endRule = END_RULE}) {
    const exceptions = [];
    const decisions = new Map(records.decision.map((d) => [d.seq, d]));
    const endSnap = records.snapshot.filter((s) => s.reason === 'end').pop();
    // J13: an end fill is at the open of the bar starting at P (section 3.1), a stop fill at the first bar at or
    // after the trip time rounded up (sections 3.2 and 3.4). An owner stop has no trip alert: no trip time to compare.
    // A stop with a code (RL or OF) wrote a trip alert; one with a closing fill but no such alert cannot be placed at
    // its stop bar, so its fill is an exception. An owner stop has none: its fill's bar must exist, which the rebuild
    // already requires of every fill.
    const P = endPointOf(point0Ms, records.paperFill, endRule);
    const trip = tripMsOf(records);
    const codedStop = !!records.stopped[0] && /^(operator:)?(RL|OF)[0-9]+$/.test(String(records.stopped[0].cause));
    let position = 0;
    for (const f of records.paperFill) {
        const d = f.decisionSeq === null ? null : decisions.get(f.decisionSeq);
        let ok;
        if (f.cause === 'rebalance') {
            const target = d ? tsmom.targetPosition({direction: d.direction, weight: PARAMS.weight,
                equity: d.equityBtc, price: d.price, spec: SPEC}) : NaN;
            ok = !!d && d.action === 'trade' && d.pointMs === f.pointMs &&
                Math.abs(f.amount - Math.abs(target - d.positionBefore)) <= SIZE_TOL_USD &&
                Math.abs(f.positionAfter - target) <= SIZE_TOL_USD && Math.abs(d.positionBefore - position) <= 10;
        } else {
            const barOk = f.cause === 'end' ? f.barMs === barAtOrAfter(bars, P) && !!endSnap && endSnap.pointMs === P :
                trip === null ? !codedStop : f.barMs === barAtOrAfter(bars, stopBarStart(trip));
            ok = f.side === 'buy' && position < 0 && Math.abs(f.amount + position) < 1e-9 &&
                isFlat(f.positionAfter) && barOk;
        }
        if (!ok) {
            exceptions.push({seq: f.seq, cause: f.cause});
        }
        position = f.positionAfter;
    }
    const filled = new Set(records.paperFill.map((f) => f.decisionSeq));
    const stopped = records.stopped[0];
    for (const d of records.decision.filter((x) => x.action === 'trade' && !filled.has(x.seq))) {
        if (!(stopped && stopped.cause === 'OF6')) {
            exceptions.push({seq: d.seq, cause: 'trade decision without a fill'});
        }
    }
    return {pass: exceptions.length === 0, exceptions, fills: records.paperFill.length};
}

function checkE3(records, built, bFillsInLedgerOrder, missed, byTime) {
    const exceptions = [];
    const points = [];
    const byPoint = new Map(built.daily.map((p) => [p.pointMs, p]));
    // J11: a stop snapshot is taken at the stop bar, after the closing fill: the rebuilt account after that fill,
    // marked at the bar the snapshot names. A restart snapshot has no point and stays out.
    const stopPoint = (s) => {
        const bar = byTime.get(s.markBarMs);
        const lastFill = built.fills[built.fills.length - 1];
        if (!bar || !lastFill || lastFill.barMs !== s.pointMs || lastFill.cause !== 'stop') {
            return null;
        }
        return pa.snapshotOf(built.account, {markPrice: bar.close, markBarMs: bar.time_ms});
    };
    // A restart between a point's daily snapshot and its decision leaves two daily snapshots for that point (#396). The
    // last one is the point's, compared with the rebuild; an earlier one must agree with it: the same position, and
    // the equity within the E3 tolerance.
    const byPointLast = new Map(snapshotsByPoint(records.snapshot).map((x) => [`${x.reason}:${x.pointMs}`, x]));
    for (const s of records.snapshot.filter((x) => x.reason === 'daily' || x.reason === 'end')) {
        const last = byPointLast.get(`${s.reason}:${s.pointMs}`);
        if (s !== last && !(s.positionUsd === last.positionUsd && near(s.equityBtc, last.equityBtc, EQUITY_REL_TOL))) {
            exceptions.push({pointMs: s.pointMs, what: 'two snapshots of one point disagree'});
        }
    }
    const counted = new Set(byPointLast.values());
    for (const s of records.snapshot.filter((x) => counted.has(x) || x.reason === 'stop')) {
        const p = s.reason === 'stop' ? stopPoint(s) : byPoint.get(s.pointMs);
        const rel = p ? Math.abs(s.equityBtc - p.equityBtc) / Math.abs(p.equityBtc) : null;
        points.push({pointMs: s.pointMs, runnerEquityBtc: s.equityBtc, rebuildEquityBtc: p ? p.equityBtc : null,
            relativeDifference: rel});
        const usdOk = p && near(s.equityUsd, p.equityUsd, EQUITY_REL_TOL);
        if (!p || rel > EQUITY_REL_TOL || !usdOk) {
            exceptions.push({pointMs: s.pointMs, what: 'snapshot equity'});
        }
    }
    const have = new Set(records.snapshot.filter((x) => x.reason === 'daily' || x.reason === 'end')
        .map((x) => x.pointMs));
    for (const p of built.daily.filter((x) => x.pointMs < built.series[built.series.length - 1].pointMs ||
        records.stopped[0] === undefined)) {
        if (!have.has(p.pointMs) && !missed.includes(p.pointMs) && p.pointMs !== built.daily[0].pointMs &&
            records.snapshot.length) {
            exceptions.push({pointMs: p.pointMs, what: 'no snapshot'});
        }
    }
    records.paperFill.forEach((f, i) => {
        const r = bFillsInLedgerOrder[i];
        if (!r || !near(f.fillPrice, r.fillPrice, NUMBER_REL_TOL) || !near(f.feeBtc, r.feeBtc, NUMBER_REL_TOL) ||
            !near(f.realizedBtc, r.realizedBtc, NUMBER_REL_TOL)) {
            exceptions.push({seq: f.seq, what: 'fill price, fee or realised profit'});
        }
    });
    return {pass: exceptions.length === 0, exceptions, points};
}

function checkE4(records) {
    const exceptions = [];
    const restarts = records.alert.filter((a) => a.code === 'restart');
    const restartSnaps = records.snapshot.filter((s) => s.reason === 'restart');
    if (restartSnaps.length !== restarts.length) {
        exceptions.push({what: 'restart snapshots and restart alerts differ in number'});
    }
    const within = (expected, recorded) => typeof recorded === 'number' && Number.isFinite(recorded) &&
        Math.abs(recorded - expected) <= SIZE_TOL_USD;
    // The position after the last paperFill recorded before `seq` (0 when none): the whole-ledger position.
    const positionAt = (seq) => {
        const before = records.paperFill.filter((f) => f.seq < seq);
        return before.length ? before[before.length - 1].positionAfter : 0;
    };
    for (const a of restarts) {
        // An alert without an integer seq cannot be placed in the ledger, so nothing can be compared against it
        // (positionAt would read it as 0): it is an exception of its own, and the two comparisons are skipped.
        if (!Number.isInteger(a.seq)) {
            exceptions.push({seq: Number.isFinite(a.seq) ? a.seq : null, what: 'restart alert without an integer seq'});
            continue;
        }
        // The OF3 rule (section 3.3): the position rebuilt from the paperFill records before the last snapshot that
        // precedes the alert (a restart snapshot is skipped), against that snapshot's positionUsd.
        const prior = records.snapshot.filter((s) => s.seq < a.seq && s.reason !== 'restart').pop();
        const of3Position = prior ? positionAt(prior.seq) : 0;
        // Both comparisons fail closed: a value that is not a finite number is an exception.
        if (!within(of3Position, prior ? prior.positionUsd : 0)) {
            exceptions.push({seq: a.seq, what: 'rebuilt position differs from the last snapshot'});
        }
        // Errata 2: the alert stores the position rebuilt from the whole ledger, what the account holds.
        if (!within(positionAt(a.seq), a.positionUsd)) {
            exceptions.push({seq: a.seq, what: 'restart alert position differs from the whole-ledger position'});
        }
    }
    return {pass: exceptions.length === 0, exceptions, restarts: restarts.length};
}

// ---------------------------------------------------------------- the verdict (section 7)

function failedList(crit) {
    const f = [];
    const add = (key, text) => crit[key] && !crit[key].pass && f.push(`${key} ${text}`);
    add('F1', `${crit.F1.exceptions.length} decision exceptions, ${crit.F1.differences.length} state differences`);
    add('F2', `usd ${fmt(crit.F2.usd.B)}% vs ${fmt(crit.F2.usd.C)}%, btc ${fmt(crit.F2.btc.B)}% vs ` +
        `${fmt(crit.F2.btc.C)}%, tau ${fmt(crit.F2.tau)}`);
    add('F3', `usd ${fmt(crit.F3.usd.B)}% vs ${fmt(crit.F3.usd.C)}%, btc ${fmt(crit.F3.btc.B)}% vs ` +
        `${fmt(crit.F3.btc.C)}%, tau ${fmt(crit.F3.tau)}`);
    add('F4', `${fmt(crit.F4.netUsd)} USD`);
    add('F5', `usd ${fmt(crit.F5.usd)}%, btc ${fmt(crit.F5.btc)}%`);
    ['E1', 'E2', 'E3', 'E4'].forEach((k) => add(k, `${(crit[k].exceptions || crit[k].missed).length} exceptions`));
    return f;
}

function verdictOf({cause, crit, facts}) {
    const row = (result, sentence) => ({result, sentence});
    const n = facts.days;
    if (/^(RL[0-9]+|operator:RL[0-9]+)$/.test(cause)) {
        return row('Stopped by a risk limit', `The funding-carry strategy's forward paper test was stopped by a risk ` +
            `limit (${cause.replace('operator:', '')}, ${facts.limitValue}, ${iso(facts.endMs)}). ` +
            'Live trading is not proposed.');
    }
    if (cause !== 'end' || !crit) {
        return row('Incomplete', `The funding-carry strategy's forward paper test did not finish ` +
            `(${crit ? cause : facts.reason}): no verdict.`);
    }
    if (['E1', 'E2', 'E3', 'E4'].some((k) => !crit[k].pass)) {
        const failedE = failedList(crit).filter((x) => x.startsWith('E')).join('; ');
        return row('Fails execution', `The paper carry runner failed its checks (${failedE}). ` +
            'The strategy was not tested; live trading is not proposed.');
    }
    if (!facts.roundTrip && !facts.earlyEntry && crit.F1.pass) {
        return row('Too few to tell', `The funding-carry strategy's forward paper test had too few trades to tell: ` +
            `no completed round trip and no entry at least ${TOO_FEW_DAYS} days before the end (${facts.entries} ` +
            `entries in ${n} days). Live trading is not proposed.`);
    }
    const failed = ['F1', 'F2', 'F3', 'F4', 'F5'].filter((k) => !crit[k].pass);
    if (failed.length === 1 && failed[0] === 'F5' && crit.F5.marketPath) {
        const cur = crit.F5.usd > F5_LIMIT ? 'usd' : 'btc';
        return row('Fails on market path', `The funding-carry strategy's forward paper test failed its drawdown ` +
            `limit on BTC's price path: the account fell ${fmt(crit.F5[cur])}% in ${cur.toUpperCase()}, and the ` +
            `frozen rule replayed on the same data fell ${fmt(crit.F5.c[cur])}%. The runner and the rule behaved ` +
            'as specified. Live trading is not proposed.');
    }
    if (failed.length) {
        return row('Fails', `The funding-carry strategy failed its forward paper test (${failedList(crit)
            .filter((x) => x.startsWith('F')).join('; ')}). Live trading is not proposed.`);
    }
    return row('Passes', `The funding-carry strategy passed its forward paper test on Deribit's main-market public ` +
        `data. Over ${n} days from ${iso(facts.point0Ms).slice(0, 10)} to ${iso(facts.endMs).slice(0, 10)} the ` +
        `runner made every decision of the frozen rule. The paper account, at main-market prices, funding and the ` +
        `frozen fees, returned ${fmt(facts.b.returnUsdPct)}% in USD and ${fmt(facts.b.returnBtcPct)}% in BTC, ` +
        `against ${fmt(facts.c.returnUsdPct)}% and ${fmt(facts.c.returnBtcPct)}% for the backtest over the same ` +
        `days. Its income net of every cost was ${fmt(crit.F4.netUsd)} USD. Its largest drawdown was ` +
        `${fmt(facts.b.maxDrawdownUsdPct)}% in USD and ${fmt(facts.b.maxDrawdownBtcPct)}% in BTC. No order was ` +
        'sent. This shows the runner implemented the rule and, on unseen data, the rule\'s income, as modelled ' +
        `from the published hourly rates, covered its costs. One window of ${facts.entries} entries cannot show ` +
        'an edge, and the agreement with the backtest checks the runner, not carry\'s economics. It is a reason ' +
        'for the owner to decide on a test-network order check and on live trading, not a decision to trade live.');
}

// ---------------------------------------------------------------- evaluate

const summarise = (series) => {
    const usd = series.map((p) => p.equityUsd);
    const btc = series.map((p) => p.equityBtc);
    return {returnUsdPct: returnPct(usd), returnBtcPct: returnPct(btc), maxDrawdownUsdPct: maxDrawdownPct(usd),
        maxDrawdownBtcPct: maxDrawdownPct(btc), endEquityBtc: btc[btc.length - 1], endEquityUsd: usd[usd.length - 1]};
};

const hedged = (series) => {
    const points = series.map((p) => ({time: p.pointMs, equity: p.equityBtc, position: p.positionUsd,
        mark: p.markPrice}));
    const j = RB.judgedReturns(points, null);
    return {shortDays: j.short_days, points: j.returns.map((x) => ({time: iso(x.time), r: x.r}))};
};

const medianOf = (xs) => {
    const s = xs.slice().sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length === 0 ? null : s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** The result of the evaluation as plain, deterministic data. Throws EvaluationError when it cannot compute. */
function evaluate({point0, records, data, c, killLine = null, endRule = END_RULE}) {
    const end = resolveEnd(point0, records, killLine, endRule);
    const endMs = end.endMs;
    const point0Ms = point0.point0Ms;
    const byTime = new Map(data.bars.map((b) => [b.time_ms, b]));
    const toFill = (f) => ({side: f.side, amount: f.amount, barMs: f.barMs, cause: f.cause});
    const closeFill = (closing) => (closing ? [{side: closing.side, amount: closing.amount, barMs: endMs,
        cause: 'stop'}] : []);
    let b;
    let cb;
    try {
        b = buildAccount({point0, fills: records.paperFill.map(toFill).concat(closeFill(end.closing)), data, byTime,
            endMs});
        const cFills = c.fills.filter((f) => f.time < endMs).map((f) => ({side: f.direction, amount: f.amount,
            barMs: f.time, cause: 'rebalance'}));
        const cOpen = c.fills.filter((f) => f.time < endMs).pop();
        const cClosing = cOpen && !isFlat(cOpen.position) ? {side: cOpen.position < 0 ? 'buy' : 'sell',
            amount: Math.abs(cOpen.position)} : null;
        cb = buildAccount({point0, fills: cFills.concat(closeFill(cClosing).map((f) => Object.assign(f,
            {cause: 'end'}))), data, byTime, endMs});
    } catch (error) {
        if (error instanceof EvaluationError) {
            throw error;
        }
        throw new EvaluationError(`the accounts could not be rebuilt: ${error.message}`);
    }
    const bs = summarise(b.series);
    const cs = summarise(cb.series);
    const changes = stateChanges(b.fills);
    const ret = checkReturns(bs, cs, changes);
    const missed = missedPoints(records.decision, point0Ms, endMs);
    const income = incomeOf(b, data, point0Ms, endMs);
    const f1 = checkF1(records, c, data, point0Ms, endMs);
    const order = records.paperFill.map((f, i) => ({f, i})).sort((x, y) => x.f.barMs - y.f.barMs || x.i - y.i)
        .map((x) => x.i);
    const bInLedgerOrder = [];
    order.forEach((ledgerIndex, k) => {
        bInLedgerOrder[ledgerIndex] = b.fills[k];
    });
    const entries = b.fills.filter((f, i) => f.cause === 'rebalance' && f.positionAfter < 0 &&
        (i === 0 || isFlat(b.fills[i - 1].positionAfter)));
    const exits = b.fills.filter((f, i) => f.cause === 'rebalance' && isFlat(f.positionAfter) && i > 0 &&
        b.fills[i - 1].positionAfter < 0 && f.barMs < endMs);
    const facts = {days: (endMs - point0Ms) / DAY, point0Ms, endMs, b: bs, c: cs, entries: entries.length,
        roundTrip: entries.length > 0 && exits.some((x) => x.barMs > entries[0].barMs),
        earlyEntry: entries.some((x) => x.barMs <= endMs - TOO_FEW_DAYS * DAY),
        limitValue: limitValue(end.cause, records)};
    const crit = {F1: f1, F2: ret.F2, F3: ret.F3, F4: checkF4(income.netUsd), F5: checkF5(bs, cs),
        E1: checkE1(records, point0Ms, endMs), E2: checkE2(records, b, {point0Ms, bars: data.bars, endRule}),
        E3: checkE3(records, b, bInLedgerOrder, missed, byTime), E4: checkE4(records)};
    const lags = records.paperFill.map((f) => {
        const d = records.decision.find((x) => x.seq === f.decisionSeq);
        return d ? d.atMs - f.barMs : null;
    }).filter((x) => x !== null);
    const verdict = verdictOf({cause: end.cause, crit, facts});
    return {
        schema: 1,
        verdict,
        attempt: {attemptId: point0.attemptId, point0: point0.point0, end: iso(endMs), days: facts.days,
            cause: end.cause, endedBy: end.how, startingEquityBtc: point0.startingEquityBtc,
            entries: entries.length, roundTripComplete: facts.roundTrip, stateChangeFills: changes},
        criteria: {F1: crit.F1, F2: crit.F2, F3: crit.F3, F4: Object.assign(crit.F4, {income}), F5: crit.F5,
            E1: crit.E1, E2: crit.E2, E3: crit.E3, E4: crit.E4},
        series: {A: REMOVED, B: Object.assign(bs, {daysShort: b.series.filter((p) => p.positionUsd < 0).length,
            daysFlat: b.series.filter((p) => isFlat(p.positionUsd)).length, points: b.series.map((p) => ({
                pointMs: p.pointMs, equityBtc: p.equityBtc, equityUsd: p.equityUsd, positionUsd: p.positionUsd}))}),
        C: Object.assign(cs, {points: cb.series.map((p) => ({pointMs: p.pointMs, equityBtc: p.equityBtc,
            equityUsd: p.equityUsd, positionUsd: p.positionUsd}))}),
        hedged: {B: hedged(b.series), C: hedged(cb.series)}},
        fills: b.fills.map((f) => ({cause: f.cause, barMs: f.barMs, side: f.side, amount: f.amount,
            fillPrice: f.fillPrice, slippageTicks: f.slippageTicks, feeBtc: f.feeBtc})),
        fillLag: {medianMs: medianOf(lags), maxMs: lags.length ? Math.max(...lags) : null},
    };
}

// ---------------------------------------------------------------- the report

const row = (cells) => `| ${cells.join(' | ')} |`;

/** A short markdown report: the sentence, the criteria table, then B, C and the hedged-day series. */
function renderReport(result) {
    const lines = [`# Carry paper forward test: ${result.verdict.result}`, '', result.verdict.sentence, ''];
    if (!result.criteria) {
        return `${lines.join('\n')}\n`;
    }
    const c = result.criteria;
    const mark = (x) => (x.pass ? 'holds' : 'FAILS');
    lines.push(row(['Criterion', 'Result', 'Values']), row(['---', '---', '---']),
        row(['F1', mark(c.F1), `${c.F1.exceptions.length} exceptions, ${c.F1.differences.length} state differences`]),
        row(['F2', mark(c.F2), `usd ${fmt(c.F2.usd.B)} vs ${fmt(c.F2.usd.C)}, btc ${fmt(c.F2.btc.B)} vs ` +
            `${fmt(c.F2.btc.C)}, tau ${fmt(c.F2.tau)} points`]),
        row(['F3', mark(c.F3), `usd ${fmt(c.F3.usd.B)} vs ${fmt(c.F3.usd.C)}, btc ${fmt(c.F3.btc.B)} vs ` +
            `${fmt(c.F3.btc.C)}, tau ${fmt(c.F3.tau)} points`]),
        row(['F4', mark(c.F4), `net ${fmt(c.F4.netUsd)} USD`]),
        row(['F5', mark(c.F5), `usd ${fmt(c.F5.usd)}%, btc ${fmt(c.F5.btc)}%, limit ${c.F5.limit}%`]),
        row(['E1', mark(c.E1), `${c.E1.missed.length} missed`]),
        row(['E2', mark(c.E2), `${c.E2.exceptions.length} exceptions`]),
        row(['E3', mark(c.E3), `${c.E3.exceptions.length} exceptions`]),
        row(['E4', mark(c.E4), `${c.E4.exceptions.length} exceptions`]), '');
    const s = result.series;
    lines.push(row(['Series', 'Return USD %', 'Return BTC %', 'Max drawdown USD %', 'Max drawdown BTC %']),
        row(['---', '---', '---', '---', '---']),
        row(['A', REMOVED, '', '', '']),
        ...['B', 'C'].map((k) => row([k, fmt(s[k].returnUsdPct), fmt(s[k].returnBtcPct),
            fmt(s[k].maxDrawdownUsdPct), fmt(s[k].maxDrawdownBtcPct)])), '',
        `Hedged days: B ${s.hedged.B.shortDays}, C ${s.hedged.C.shortDays}. Fills: ${result.fills.length}.`, '');
    return `${lines.join('\n')}\n`;
}

/** The result when the criteria cannot be computed: section 7 row "Incomplete". */
function incompleteResult(point0, reason) {
    return {schema: 1, verdict: verdictOf({cause: 'incomplete', crit: null, facts: {reason}}),
        attempt: point0 ? {attemptId: point0.attemptId, point0: point0.point0} : null, criteria: null};
}

module.exports = {evaluate, renderReport, resolveEnd, endPointOf, tripMsOf, stopBarStart, END_RULE, incompleteResult,
    EvaluationError, expectedPoints, missedPoints, maxDrawdownPct, stateChanges, limitValue, checkF1, checkReturns,
    checkF4, checkF5, checkE1, verdictOf, REMOVED, DAY, HOUR, MIN};
