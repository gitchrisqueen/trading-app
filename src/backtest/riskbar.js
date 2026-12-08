/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The risk-based bar of the go/no-go pre-registration (docs/go-no-go/preregistration.md, sections 4C and 4D;
 * docs/eval-risk.md): the out-of-sample daily return series in BTC (one run's own, or a walk-forward's test runs joined
 * in fold order with a flat fold adding zero returns), criteria C1 to C4 on it, the funding-carry benchmark's judged
 * series, and D1 against the `perpetual_long` series.
 *
 * Pure: no clock, no file access. The readers in src/backtest/riskbar-read.js build the inputs from run folders; the
 * holdout command (issue #196) builds them from its own runs and calls the same functions. The Sharpe ratio, its
 * standard error and the maximum drawdown come from `seriesMetrics` in src/backtest/riskmetrics.js and the daily points
 * from its `dailyPoints`; nothing here computes them a second time.
 *
 * A criterion that cannot be computed is a fail with a named reason (`pass: false`, `value: null`), never NaN and never
 * a pass (section 4: "A criterion that cannot be computed counts as not passing").
 */
'use strict';

const {seriesMetrics, dailyPoints, YEAR_DAYS} = require('./riskmetrics');

// Section 4C and 4D write the multiplier as 1.96, so it is 1.96 here (not the 97.5% normal quantile 1.95996...)
const Z = 1.96;
const C2_MAX_DRAWDOWN = 0.20;
const C3_MAX_YEAR_SHARE = 0.5;
// A position smaller than this is flat (riskmetrics.js uses the same tolerance)
const EPS = 1e-12;
const DEFINITIONS = 'docs/go-no-go/preregistration.md, sections 4C and 4D; docs/eval-risk.md';

class RiskBarError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'RiskBarError';
        this.code = code;
    }
}

const iso = (ms) => new Date(ms).toISOString();

// ---------------------------------------------------------------------------------------------------------
// Series
// ---------------------------------------------------------------------------------------------------------

/**
 * The daily returns of one equity series, `E(k) / E(k-1) - 1`, and -100% after equity reached 0 or below: the rule of
 * `seriesMetrics` (docs/backtest-metrics.md, "Risk-based metrics"). Each return is dated at the point that ends it.
 * @param {Array<{time: number, equity: number}>} points  oldest first, as riskmetrics.equityPoints gives them
 * @returns {Array<{time: number, r: number}>}
 */
function dailyReturns(points) {
    const out = [];
    for (let k = 1; k < points.length; k++) {
        const prev = points[k - 1].equity;
        out.push({time: points[k].time, r: prev > 0 ? Math.max(points[k].equity / prev - 1, -1) : -1});
    }
    return out;
}

/**
 * A flat fold: a zero return for each daily return a run over the same window would have, at the same daily points
 * (riskmetrics.dailyPoints at the venue's daily boundary).
 */
function flatReturns(fromMs, toMs, dayOffsetMs) {
    return dailyPoints(fromMs, toMs, dayOffsetMs).slice(1).map(time => ({time: time, r: 0}));
}

/**
 * The judged series of the funding-carry benchmark (section 4C): for each daily return, the USD return (BTC equity
 * times the mark at each daily point, as riskmetrics.usdView values it: the last 1-minute close, and the first bar's
 * open at a point before any bar has closed) when the position was short at both the point that starts the return and
 * the one that ends it, and 0 otherwise.
 * @param {Array<{time: number, equity: number, position: number, mark: ?number}>} points  riskmetrics.equityPoints
 * @param {?number} firstOpen  the first bar's open
 * @returns {{returns: Array<{time, r}>, short_days: number}}
 * @throws {RiskBarError} when a point has no price to convert at
 */
function judgedReturns(points, firstOpen) {
    const usd = points.map(p => {
        const mark = p.mark !== null && p.mark !== undefined ? p.mark : firstOpen;
        if (!(mark > 0)) {
            throw new RiskBarError(`the daily point ${iso(p.time)} has no price to value the account in USD`,
                'NO_PRICE');
        }
        return p.equity * mark;
    });
    const out = [];
    let shortDays = 0;
    for (let k = 1; k < points.length; k++) {
        const both = points[k - 1].position < -EPS && points[k].position < -EPS;
        if (both) {
            shortDays++;
            out.push({time: points[k].time, r: usd[k - 1] > 0 ? Math.max(usd[k] / usd[k - 1] - 1, -1) : -1});
        } else {
            out.push({time: points[k].time, r: 0});
        }
    }
    return {returns: out, short_days: shortDays};
}

/**
 * The file a carry run's judged series is handed over in (issue #194, read by #163): the series of `judgedReturns`
 * as it is, each return dated (ISO 8601) at the daily point that ends it, bound to its run by id and ledger hash.
 * @param {string} runId
 * @param {string} ledgerSha256  the run's `ledger_sha256` from its manifest
 * @param {Array<{time: number, r: number}>} returns  the judged returns, oldest first
 * @returns {{run_id: string, ledger_sha256: string, points: Array<{time: string, r: number}>}}
 */
function judgedDailyDoc(runId, ledgerSha256, returns) {
    return {run_id: runId, ledger_sha256: ledgerSha256, points: returns.map(x => ({time: iso(x.time), r: x.r}))};
}

/**
 * Join segments into one series, in the order given (fold order). Each segment covers `[from_ms, to_ms]`; consecutive
 * segments must touch (a walk-forward's test windows do), and each segment's returns must lie inside its window, in
 * time order, ending at its end. A segment of a futures run ends at its last trade-date close instead, which can be
 * before its end (the edge is a weekend, a holiday or inside a session): it gives that time as `last_ms`, inside the
 * window, and its last return must end there (futuresdaily.js).
 * @param {Array<{from_ms: number, to_ms: number, returns: Array<{time, r}>}>} segments  extra keys are kept as labels
 * @returns {{from_ms: number, to_ms: number, returns: Array<{time, r}>, segments: Array<Object>}}
 */
function joinSegments(segments) {
    if (!Array.isArray(segments) || segments.length === 0) {
        throw new RiskBarError('there is no segment to join', 'NO_SEGMENTS');
    }
    const returns = [];
    const labels = [];
    segments.forEach((s, i) => {
        if (i > 0 && s.from_ms !== segments[i - 1].to_ms) {
            throw new RiskBarError(`segment ${i + 1} starts at ${iso(s.from_ms)}, not where segment ${i} ends ` +
                `(${iso(segments[i - 1].to_ms)}): the windows do not touch`, 'NOT_CONTIGUOUS');
        }
        let last = s.from_ms;
        for (const x of s.returns) {
            if (!(x.time > last) || x.time > s.to_ms || !Number.isFinite(x.r)) {
                throw new RiskBarError(`segment ${i + 1} has a return at ${iso(x.time)} that is outside its window, ` +
                    'out of order or not a number', 'BAD_SEGMENT');
            }
            last = x.time;
        }
        const end = s.last_ms === undefined ? s.to_ms : s.last_ms;
        if (!(end > s.from_ms && end <= s.to_ms)) {
            throw new RiskBarError(`segment ${i + 1}'s last point (${iso(end)}) is not inside its window`,
                'BAD_SEGMENT');
        }
        if (s.returns.length === 0 || last !== end) {
            throw new RiskBarError(`segment ${i + 1}'s returns do not end at its window's end (${iso(end)})`,
                'BAD_SEGMENT');
        }
        returns.push(...s.returns);
        const label = Object.assign({}, s, {from: iso(s.from_ms), to: iso(s.to_ms), daily_returns: s.returns.length});
        delete label.returns;
        labels.push(label);
    });
    return {from_ms: segments[0].from_ms, to_ms: segments[segments.length - 1].to_ms, returns, segments: labels};
}

/** The equity of a series compounded from 1 at its start: the input of riskmetrics.seriesMetrics. */
function compound(series) {
    const points = [{time: series.from_ms, equity: 1}];
    let e = 1;
    for (const x of series.returns) {
        e *= 1 + x.r;
        points.push({time: x.time, equity: e});
    }
    return points;
}

/**
 * riskmetrics.seriesMetrics of the compounded series. `daysPerYear` is 365 (a coin that trades every day) unless the
 * caller annualises otherwise: the futures scoring passes 252 (futures pre-registration, section 6).
 */
function metricsOf(series, daysPerYear = YEAR_DAYS) {
    return seriesMetrics(compound(series), daysPerYear);
}

// ---------------------------------------------------------------------------------------------------------
// Criteria
// ---------------------------------------------------------------------------------------------------------

const fail = (id, reason, extra) => Object.assign({id: id, value: null, pass: false, reason: reason}, extra);

/**
 * C1: the annualised Sharpe ratio (mean over sample standard deviation of daily returns, times sqrt(365)) minus 1.96
 * times its standard error (the non-normal form of riskmetrics.js), above 0.
 * @param {{from_ms, returns}} series
 * @param {Object} [m]  metricsOf(series), when already computed
 * @param {number} [daysPerYear=365]  the annualisation `m` was made with (recorded in the inputs)
 */
function criterionC1(series, m = metricsOf(series), daysPerYear = YEAR_DAYS) {
    const base = {threshold: 'above 0', inputs: {daily_returns: series.returns.length}};
    if (m.sharpe.value === null) {
        return fail('C1', `not defined: ${m.sharpe.reason}`, base);
    }
    const value = m.sharpe.value - Z * m.sharpe.standard_error;
    return Object.assign({id: 'C1', value: value, pass: value > 0, reason: null}, base, {
        inputs: {daily_returns: m.sharpe.n, sharpe: m.sharpe.value, standard_error: m.sharpe.standard_error,
            skew: m.sharpe.skew, kurtosis: m.sharpe.kurtosis, z: Z, annualisation: `sqrt(${daysPerYear})`},
    });
}

/**
 * C2: the maximum drawdown of the compounded daily equity at most 20%, and no halt (section 1).
 * @param {{from_ms, returns}} series
 * @param {?{applies: boolean, halts: Array<{limit: string, fold: ?number}>, reason: ?string}} halts  `null` or
 *        `{halts: null}` when the halt record could not be read: the criterion then fails
 * @param {Object} [m]
 */
function criterionC2(series, halts, m = metricsOf(series)) {
    const dd = m.max_drawdown.value;
    const base = {threshold: `max drawdown at most ${C2_MAX_DRAWDOWN * 100}% and no halt`,
        inputs: {max_drawdown: dd, daily_points: m.max_drawdown.n, halts: halts && halts.halts ? halts.halts : null}};
    if (!halts || !Array.isArray(halts.halts)) {
        return Object.assign(fail('C2', `not computable: the halt record is missing (${halts && halts.reason ?
            halts.reason : 'no log was read'})`, base), {value: dd});
    }
    if (halts.halts.length > 0) {
        const named = Array.from(new Set(halts.halts.map(h => h.limit))).join(', ');
        return Object.assign(fail('C2', `halted by ${named}`, base), {value: dd});
    }
    const pass = dd <= C2_MAX_DRAWDOWN;
    return Object.assign({id: 'C2', value: dd, pass: pass,
        reason: pass ? null : `max drawdown ${dd} is above ${C2_MAX_DRAWDOWN}`}, base);
}

/**
 * C3: with L_y the sum of ln(1 + r) over the daily returns of UTC year y (a return belongs to the year of the point
 * that ends it, the year rule of riskmetrics.seriesMetrics `by_year`) and L their total: L above 0 and no L_y above
 * 0.5 L.
 */
function criterionC3(series) {
    const years = new Map();
    let ruined = false;
    for (const x of series.returns) {
        if (!(x.r > -1)) {
            ruined = true;
            continue;
        }
        const y = new Date(x.time - 1).getUTCFullYear();
        years.set(y, (years.get(y) || 0) + Math.log(1 + x.r));
    }
    const base = {threshold: `L above 0 and no L_y above ${C3_MAX_YEAR_SHARE} L`};
    if (ruined) {
        return fail('C3', 'not defined: a daily return of -100% makes ln(1 + r) minus infinity', base);
    }
    if (years.size === 0) {
        return fail('C3', 'not defined: there is no daily return', base);
    }
    const byYear = Array.from(years.keys()).sort((a, b) => a - b).map(y => ({year: y, log_return: years.get(y)}));
    const total = byYear.reduce((a, y) => a + y.log_return, 0);
    byYear.forEach(y => { y.share = total > 0 ? y.log_return / total : null; });
    const inputs = {total_log_return: total, by_year: byYear};
    if (!(total > 0)) {
        return Object.assign(fail('C3', `L = ${total} is not above 0`, base), {value: total, inputs});
    }
    const over = byYear.filter(y => y.log_return > C3_MAX_YEAR_SHARE * total);
    const top = byYear.reduce((a, y) => (y.log_return > a.log_return ? y : a));
    return Object.assign({id: 'C3', value: top.share, pass: over.length === 0,
        reason: over.length ? `year ${over.map(y => y.year).join(', ')} holds more than half of L` : null},
    base, {inputs});
}

/**
 * C4: C1's value on the doubled-cost run, at or above 0.
 * @param {?{from_ms, returns}} doubled  the doubled-cost series, or null when it could not be read
 * @param {?string} missingReason  why it is missing
 * @param {number} [daysPerYear=365]
 */
function criterionC4(doubled, missingReason, daysPerYear = YEAR_DAYS) {
    const base = {threshold: 'at or above 0'};
    if (!doubled) {
        return fail('C4', `not computable: ${missingReason || 'no doubled-cost result'}`, base);
    }
    const c1 = criterionC1(doubled, metricsOf(doubled, daysPerYear), daysPerYear);
    if (c1.value === null) {
        return fail('C4', `C1 on the doubled-cost run is ${c1.reason}`, Object.assign(base, {inputs: c1.inputs}));
    }
    return Object.assign({id: 'C4', value: c1.value, pass: c1.value >= 0, reason: null}, base, {inputs: c1.inputs});
}

/** Pearson correlation of two equal-length arrays; null when either has no variance. */
function correlation(xs, ys) {
    const n = xs.length;
    const mx = xs.reduce((a, b) => a + b, 0) / n;
    const my = ys.reduce((a, b) => a + b, 0) / n;
    let sxy = 0;
    let sxx = 0;
    let syy = 0;
    for (let i = 0; i < n; i++) {
        sxy += (xs[i] - mx) * (ys[i] - my);
        sxx += (xs[i] - mx) ** 2;
        syy += (ys[i] - my) ** 2;
    }
    return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : null;
}

/**
 * D1 (section 4D): with SR_s and SR_b the daily Sharpe ratios of the strategy and of the `perpetual_long` series over
 * the same T days and rho their correlation,
 *   (SR_s - SR_b) - 1.96 sqrt((2 - 2 rho + (SR_s^2 + SR_b^2 - 2 SR_s SR_b rho^2) / 2) / T)
 * must be above 0 (Jobson and Korkie 1981 with Memmel's 2003 correction). The daily Sharpe ratios are
 * riskmetrics.seriesMetrics' annualised ones divided by sqrt(365): one Sharpe formula, read on the daily basis.
 * @param {{from_ms, returns}} strategy
 * @param {?{from_ms, returns}} hold  the perpetual_long series at the same daily points, or null
 * @param {?string} [missingReason]
 */
function criterionD1(strategy, hold, missingReason) {
    const base = {threshold: 'above 0'};
    if (!hold) {
        return fail('D1', `not computable: ${missingReason || 'no perpetual_long series'}`, base);
    }
    const T = strategy.returns.length;
    if (hold.from_ms !== strategy.from_ms || hold.returns.length !== T ||
        hold.returns.some((x, i) => x.time !== strategy.returns[i].time)) {
        return fail('D1', 'not computable: the perpetual_long series is not at the strategy\'s daily points', base);
    }
    const ms = metricsOf(strategy);
    const mb = metricsOf(hold);
    if (ms.sharpe.value === null || mb.sharpe.value === null) {
        const which = ms.sharpe.value === null ? `the strategy's (${ms.sharpe.reason})` :
            `the perpetual_long's (${mb.sharpe.reason})`;
        return fail('D1', `not defined: ${which} Sharpe ratio is not defined`, base);
    }
    const srS = ms.sharpe.value / Math.sqrt(YEAR_DAYS);
    const srB = mb.sharpe.value / Math.sqrt(YEAR_DAYS);
    const rho = correlation(strategy.returns.map(x => x.r), hold.returns.map(x => x.r));
    const variance = (2 - 2 * rho + (srS * srS + srB * srB - 2 * srS * srB * rho * rho) / 2) / T;
    const value = (srS - srB) - Z * Math.sqrt(variance);
    return Object.assign({id: 'D1', value: value, pass: value > 0, reason: null}, base, {
        inputs: {T: T, sr_strategy_daily: srS, sr_hold_daily: srB, rho: rho, standard_error: Math.sqrt(variance),
            z: Z, basis: 'daily (not annualised)'},
    });
}

/**
 * C1 to C4 on one series (section 4C), and whether all hold.
 * @param {Object} input
 * @param {{from_ms, returns}} input.series     the judged series: the BTC series, or carry's judged series
 * @param {?{from_ms, returns}} input.doubled   the same series of the doubled-cost run, or null
 * @param {?string} [input.doubledMissing]      why `doubled` is null
 * @param {?Object} input.halts                 see criterionC2
 */
function criteriaC(input) {
    const m = metricsOf(input.series);
    const list = [criterionC1(input.series, m), criterionC2(input.series, input.halts, m),
        criterionC3(input.series), criterionC4(input.doubled, input.doubledMissing)];
    return {criteria: list, passes: list.every(c => c.pass), metrics: m};
}

// ---------------------------------------------------------------------------------------------------------
// Halts in a log (section 1)
// ---------------------------------------------------------------------------------------------------------

const FOLD_LINE = /^\[walkforward\] fold (\d+)\/(\d+) (train|test with|no selectable candidate)/;
const RISK_LINE = /\bRISK LIMIT \| ([^|]+?) \| .*\| action: (\S+)/;

/**
 * The halts a run or walk-forward log records: every `RISK LIMIT` line whose action is a halt (section 1). In a
 * walk-forward log each line belongs to the window named by the nearest `[walkforward] fold k/F train|test` line
 * before it; only halts in test windows count. A halt line before any fold line cannot be placed and counts as a test
 * halt. The log must be this target's: a walk-forward log must hold `Config sha256: <hash>` and the
 * `[walkforward] Wrote ...<id>:` line; a run log the `[backtest] Wrote ...<run id>:` line.
 * @param {string} text
 * @param {{kind: 'run'|'walkforward', id: string, configSha256?: string}} target
 * @returns {{halts: ?Array<{limit, fold, role, line}>, training_halts: Array, reason: ?string}}
 */
function haltsFromLog(text, target) {
    const lines = String(text).split(/\r?\n/);
    const wrote = target.kind === 'walkforward' ? '[walkforward] Wrote ' : '[backtest] Wrote ';
    const own = lines.some(l => l.startsWith(wrote) && (l.slice(wrote.length).split(':')[0].split(/[\\/]/).pop() ===
        target.id));
    if (!own) {
        return {halts: null, training_halts: [], reason: `the log has no "${wrote}...${target.id}:" line: it is not ` +
            'the finished log of this run'};
    }
    if (target.kind === 'walkforward' && !lines.some(l => l.trim() === `Config sha256: ${target.configSha256} ` +
        '(the first 12 characters are in the purpose of every run)')) {
        return {halts: null, training_halts: [], reason: 'the log does not hold this walk-forward\'s config sha256'};
    }
    const halts = [];
    const training = [];
    let fold = null;
    let role = target.kind === 'walkforward' ? null : 'run';
    for (const line of lines) {
        const f = FOLD_LINE.exec(line);
        if (f) {
            fold = Number(f[1]);
            role = f[3] === 'train' ? 'train' : (f[3] === 'test with' ? 'test' : 'flat');
            continue;
        }
        const r = RISK_LINE.exec(line);
        if (!r || !r[2].startsWith('halt')) {
            continue;
        }
        const h = {limit: r[1].trim(), fold: fold, role: role === null ? 'unplaced' : role, line: line.trim()};
        (role === 'train' ? training : halts).push(h);
    }
    return {halts, training_halts: training, reason: null};
}

// ---------------------------------------------------------------------------------------------------------
// The whole bar
// ---------------------------------------------------------------------------------------------------------

const seriesJson = (series) => ({from: iso(series.from_ms), to: iso(series.to_ms), daily_returns: series.returns.length,
    segments: series.segments, values: series.returns.map(x => [iso(x.time), x.r])});

/**
 * Everything the command writes, from inputs already read.
 * @param {Object} input
 * @param {{from_ms, to_ms, returns, segments}} input.btc            the BTC daily series (joined, or the run's own)
 * @param {?Object} input.btcDoubled                                  the same of the doubled-cost run, or null
 * @param {?{judged, judgedDoubled, usd}} input.carry                 for the carry benchmark: its judged series, the
 *        doubled-cost run's judged series (or null) and riskmetrics.usdView of the run
 * @param {?string} input.doubledMissing
 * @param {?Object} input.halts                                       see criterionC2
 * @param {{applies: boolean, reason: string, hold: ?Object, holdInfo: ?Object, missing: ?string}} input.d  required
 */
function riskBar(input) {
    const judgedIsCarry = !!input.carry;
    const judged = judgedIsCarry ? input.carry.judged : input.btc;
    const judgedDoubled = judgedIsCarry ? input.carry.judgedDoubled : input.btcDoubled;
    const c = criteriaC({series: judged, doubled: judgedDoubled, doubledMissing: input.doubledMissing,
        halts: input.halts});
    const btcMetrics = judgedIsCarry ? metricsOf(input.btc) : c.metrics;
    const btcC1 = criterionC1(input.btc, btcMetrics);
    const out = {
        definitions: DEFINITIONS,
        judged_series: judgedIsCarry ? 'carry_judged_usd' : 'btc',
        series: seriesJson(judged),
        criteria: c.criteria,
        passes_c: c.passes,
        btc_c1_for_ranking: {value: btcC1.value, reason: btcC1.reason,
            note: 'section 4, "One currency for ranking and comparison": C1 in BTC on the full BTC daily series'},
        btc: {series: judgedIsCarry ? seriesJson(input.btc) : 'the judged series above', metrics: btcMetrics},
    };
    if (judgedIsCarry) {
        out.carry = {short_days: input.carry.short_days, judged_metrics: c.metrics, usd: input.carry.usd,
            note: 'The judged series decides C1 to C4. The full BTC and USD figures are reported beside it and ' +
                'decide nothing; they are in different currencies and are not comparable with each other or with it.'};
    }
    const d = input.d;
    out.d = {applies: d.applies, reason: d.reason};
    if (d.applies) {
        out.d.perpetual_long = d.hold ? Object.assign({}, d.holdInfo, {series: seriesJson(d.hold),
            metrics: metricsOf(d.hold)}) : null;
        out.d.D1 = criterionD1(input.btc, d.hold, d.missing);
    }
    out.passes = out.passes_c && (!d.applies || out.d.D1.pass);
    return out;
}

// ---------------------------------------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------------------------------------

const num = (x, d = 4) => (x === null || x === undefined || !Number.isFinite(x) ? 'n/a' : x.toFixed(d));

function criterionRows(list) {
    return ['| # | Value | Threshold | Result | Reason |', '|---|---|---|---|---|'].concat(list.map(c =>
        `| ${c.id} | ${num(c.value)} | ${c.threshold} | ${c.pass ? 'pass' : 'FAIL'} | ${c.reason || ''} |`));
}

function metricsLines(title, m) {
    if (!m || !m.sample) {
        return [`${title}: ${typeof m === 'string' ? m : 'not available'}`, ''];
    }
    return [title, '', '| Daily returns | Total return | Sharpe (SE) | Max drawdown |', '|---|---|---|---|',
        `| ${m.sample.daily_returns} | ${num(m.total_return.value)} | ${num(m.sharpe.value, 3)} ` +
        `(${num(m.sharpe.standard_error, 3)}) | ${num(m.max_drawdown.value)} |`, ''];
}

/**
 * The readable form of an evaluation (riskbar-read.evaluate): one table per currency, never two currencies in one.
 * @param {Object} r
 * @param {{id: string, writer: string}} meta
 */
function renderRiskBar(r, meta) {
    const t = r.target || {};
    const lines = [`# Risk-based bar ${meta.id}`, '',
        `Writer \`${meta.writer}\`. Target: ${t.kind} \`${t.path}\`${t.strategy ? `, strategy ${t.strategy}` : ''}. ` +
        `Definitions: ${DEFINITIONS}. Reads existing runs only: nothing is replayed and no trial is written.`, ''];
    if (r.error) {
        lines.push(`**The target could not be read: ${r.error}.** Every criterion fails (section 4).`, '');
    }
    const judged = r.judged_series === 'carry_judged_usd' ?
        'Judged series: the carry benchmark\'s hedged days in USD (section 4C), 0 on every other day' :
        'Judged series: the out-of-sample daily returns in BTC';
    if (r.series) {
        lines.push(`${judged}: ${r.series.daily_returns} daily returns, ${r.series.from} to ${r.series.to}.`, '');
    }
    lines.push(`## C1 to C4: ${r.passes_c ? 'all pass' : 'NOT all pass'}`, '', ...criterionRows(r.criteria), '');
    if (r.btc_c1_for_ranking) {
        lines.push(`C1 in BTC for ranking (section 4): ${num(r.btc_c1_for_ranking.value)}` +
            `${r.btc_c1_for_ranking.reason ? ` (${r.btc_c1_for_ranking.reason})` : ''}.`, '');
    }
    if (r.carry) {
        lines.push('## Beside it, deciding nothing', '', r.carry.note, '',
            ...metricsLines('### Full series in BTC', r.btc.metrics),
            ...metricsLines('### Full series in USD', r.carry.usd));
    }
    lines.push(`## D: ${r.d.applies ? 'applies' : 'does not apply'}`, '', r.d.reason, '');
    if (r.d.applies) {
        lines.push(...criterionRows([r.d.D1]), '',
            ...metricsLines('### perpetual_long, in BTC', r.d.perpetual_long && r.d.perpetual_long.metrics));
    }
    lines.push(`**${r.passes ? 'Passes C' + (r.d.applies ? ' and D' : '') : 'Does not pass'}.**`, '');
    return lines.join('\n');
}

module.exports = {
    renderRiskBar,
    dailyReturns, flatReturns, judgedReturns, judgedDailyDoc, joinSegments, compound, metricsOf, correlation,
    criterionC1, criterionC2, criterionC3, criterionC4, criterionD1, criteriaC, haltsFromLog, riskBar,
    RiskBarError, Z, C2_MAX_DRAWDOWN, C3_MAX_YEAR_SHARE, DEFINITIONS,
};
