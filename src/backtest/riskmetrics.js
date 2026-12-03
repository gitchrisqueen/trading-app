/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Risk-based metrics that need no stop: daily equity returns and what follows from them (annualised return,
 * volatility, Sharpe ratio with its standard error, maximum drawdown, return over maximum drawdown, turnover, fees,
 * funding, exposure, results by year). They compare any strategy, with or without an R multiple, on the same terms.
 * Definitions: docs/backtest-metrics.md, "Risk-based metrics". Reporting only; deterministic.
 *
 * Equity is in the settlement currency (BTC for BTC-PERPETUAL): realised equity from the ledger plus the open
 * position's unrealised P&L at the last 1-minute close before each daily point.
 */

const MINUTE_MS = 60000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const YEAR_DAYS = 365;
const EPS = 1e-12;

const undef = (reason, extra) => Object.assign({value: null, reason: reason}, extra);
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const mean = (xs) => sum(xs) / xs.length;

function stdev(xs) {
    if (xs.length < 2) {
        return null;
    }
    const m = mean(xs);
    return Math.sqrt(sum(xs.map(x => (x - m) ** 2)) / (xs.length - 1));
}

/**
 * Daily points in `[from, to]`: `from`, every daily boundary strictly inside, and `to`. Days start at `offsetMs`
 * after midnight UTC (Deribit: 08:00).
 */
function dailyPoints(from, to, offsetMs = 0) {
    const points = [from];
    let b = Math.floor((from - offsetMs) / DAY_MS) * DAY_MS + offsetMs + DAY_MS;
    for (; b < to; b += DAY_MS) {
        points.push(b);
    }
    points.push(to);
    return points;
}

/** Index of the last 1-minute bar that closed at or before `t` (bar time + 1 minute <= t), or -1. */
function lastClosedBar(times, t) {
    let lo = 0;
    let hi = times.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (times[mid] + MINUTE_MS <= t) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo - 1;
}

function unrealised(spec, size, avg, mark) {
    if (size === 0 || !(avg > 0) || !(mark > 0)) {
        return 0;
    }
    return spec.inverse ? size * (1 / avg - 1 / mark) : size * (mark - avg);
}

/** Notional of `amount` order units at `price`, in the settlement currency. */
function notional(spec, amount, price) {
    return spec.inverse ? Math.abs(amount) / price : Math.abs(amount) * price;
}

/**
 * Equity at each daily point, with the position, its average entry and the mark used.
 * @param {Object} input
 * @param {Array} input.ledger
 * @param {{time: Array<number>, close: Array<number>}} input.bars  1-minute columns covering the window
 * @param {{inverse: boolean, settlementCurrency: string}} input.spec
 * @param {{from_ms: number, to_ms: number}} input.window
 * @param {number} [input.dayOffsetMs]
 * @returns {Array<{time: number, equity: number, position: number, mark: (number|null)}>}
 */
function equityPoints({ledger, bars, spec, window, dayOffsetMs = 0}) {
    const rows = ledger.filter(e => !e.currency || e.currency === spec.settlementCurrency);
    const out = [];
    let i = 0;
    let realised = 0;
    let size = 0;
    let avg = 0;
    for (const t of dailyPoints(window.from_ms, window.to_ms, dayOffsetMs)) {
        while (i < rows.length && (rows[i].time === null || rows[i].time < t)) {
            const e = rows[i++];
            realised = e.equity;
            if (e.type !== 'fill') {
                continue;
            }
            const before = size;
            const after = e.position;
            if (Math.abs(after) < EPS) {
                avg = 0;
            } else if (Math.abs(before) < EPS || Math.sign(before) !== Math.sign(after)) {
                avg = e.price;
            } else if (Math.abs(after) > Math.abs(before)) {
                const add = Math.abs(after) - Math.abs(before);
                avg = spec.inverse ? Math.abs(after) / (Math.abs(before) / avg + add / e.price) :
                    (Math.abs(before) * avg + add * e.price) / Math.abs(after);
            }
            size = Math.abs(after) < EPS ? 0 : after;
        }
        const k = lastClosedBar(bars.time, t);
        const mark = k >= 0 ? bars.close[k] : null;
        out.push({time: t, equity: realised + unrealised(spec, size, avg, mark), position: size, mark: mark});
    }
    return out;
}

/** Skewness and (non-excess) kurtosis from population moments. The caller checks the variance is above 0. */
function moments(xs) {
    const m = mean(xs);
    const m2 = mean(xs.map(x => (x - m) ** 2));
    return {skew: mean(xs.map(x => (x - m) ** 3)) / m2 ** 1.5, kurtosis: mean(xs.map(x => (x - m) ** 4)) / m2 ** 2};
}

function maxDrawdown(equities) {
    let peak = -Infinity;
    let worst = 0;
    for (const e of equities) {
        peak = Math.max(peak, e);
        if (peak > 0) {
            worst = Math.max(worst, 1 - e / peak);
        }
    }
    return worst;
}

/**
 * Return metrics of an equity series (any unit, the series only has to be positive at its start).
 * @param {Array<{time: number, equity: number}>} points  oldest first
 */
function seriesMetrics(points) {
    const returns = [];
    for (let k = 1; k < points.length; k++) {
        const prev = points[k - 1].equity;
        returns.push({time: points[k].time, r: prev > 0 ? Math.max(points[k].equity / prev - 1, -1) : -1});
    }
    const n = returns.length;
    const rs = returns.map(x => x.r);
    const start = points[0].equity;
    const end = points[points.length - 1].equity;
    const days = (points[points.length - 1].time - points[0].time) / DAY_MS;
    const out = {sample: {daily_returns: n, days: days, start_equity: start, end_equity: end}};
    out.total_return = {value: start > 0 ? Math.max(end, 0) / start - 1 : null, n: n};
    out.annualised_return = days > 0 && start > 0 ?
        {value: (Math.max(end, 0) / start) ** (YEAR_DAYS / days) - 1, n: n,
            days_per_year: YEAR_DAYS} :
        undef('the window is empty or starts without equity', {n: n});
    const sd = stdev(rs);
    out.annualised_volatility = sd === null ? undef('fewer than 2 daily returns', {n: n}) :
        {value: sd * Math.sqrt(YEAR_DAYS), n: n};
    if (sd === null || sd === 0 || n < 3) {
        out.sharpe = undef(n < 3 ? 'fewer than 3 daily returns' : 'daily returns have no variance', {n: n});
    } else {
        const daily = mean(rs) / sd;
        const {skew, kurtosis} = moments(rs);
        const variance = (1 + daily * daily / 2 - skew * daily + (kurtosis - 3) / 4 * daily * daily) / n;
        const se = Math.sqrt(Math.max(variance, 0)) * Math.sqrt(YEAR_DAYS);
        out.sharpe = {value: daily * Math.sqrt(YEAR_DAYS), standard_error: se, n: n, skew: skew,
            kurtosis: kurtosis, risk_free_rate: 0};
    }
    const dd = maxDrawdown(points.map(p => p.equity));
    out.max_drawdown = {value: dd, n: points.length};
    out.return_over_max_drawdown = dd > 0 && out.annualised_return.value !== null ?
        {value: out.annualised_return.value / dd, n: n} :
        undef(dd > 0 ? 'annualised return undefined' : 'no drawdown', {n: n});

    const years = new Map();
    for (const x of returns) {
        const y = new Date(x.time - 1).getUTCFullYear();
        if (!years.has(y)) {
            years.set(y, []);
        }
        years.get(y).push(x.r);
    }
    out.by_year = [...years.keys()].sort((a, b) => a - b).map(y => {
        const ys = years.get(y);
        const s = stdev(ys);
        return {year: y, n: ys.length, return: ys.reduce((a, r) => a * (1 + r), 1) - 1,
            annualised_volatility: s === null ? null : s * Math.sqrt(YEAR_DAYS),
            sharpe: s === null || s === 0 ? null : mean(ys) / s * Math.sqrt(YEAR_DAYS)};
    });
    return out;
}

/**
 * Every risk-based metric of a run.
 * @param {Object} input  as for equityPoints
 */
function computeRiskMetrics(input) {
    const {ledger, spec, window} = input;
    const points = equityPoints(input);
    const out = seriesMetrics(points);
    const rows = ledger.filter(e => !e.currency || e.currency === spec.settlementCurrency);
    const fills = rows.filter(e => e.type === 'fill' && e.time !== null && e.time >= window.from_ms &&
        e.time < window.to_ms);
    const meanEquity = mean(points.map(p => p.equity));
    const traded = sum(fills.map(f => notional(spec, f.amount, f.price)));
    const days = out.sample.days;
    out.turnover = meanEquity > 0 && days > 0 ?
        {value: traded / meanEquity * YEAR_DAYS / days, total: traded / meanEquity, traded: traded,
            n: fills.length} : undef('no equity or an empty window', {n: fills.length});
    const fees = sum(fills.map(f => f.fee || 0));
    const fundingRows = rows.filter(e => e.type === 'funding');
    const funding = sum(fundingRows.map(e => e.amount));
    const start = out.sample.start_equity;
    out.fees = {value: fees, share_of_start_equity: start > 0 ? fees / start : null, n: fills.length};
    out.funding = {value: funding, share_of_start_equity: start > 0 ? funding / start : null,
        n: fundingRows.length};

    // Exposure: share of the window with a position, the position changing at each fill's bar time
    let inPosition = 0;
    let size = 0;
    let since = window.from_ms;
    for (const e of rows) {
        if (e.type !== 'fill' || e.time === null) {
            continue;
        }
        const t = Math.min(Math.max(e.time, window.from_ms), window.to_ms);
        if (Math.abs(size) > EPS) {
            inPosition += t - since;
        }
        since = t;
        size = e.position;
    }
    if (Math.abs(size) > EPS) {
        inPosition += window.to_ms - since;
    }
    const span = window.to_ms - window.from_ms;
    out.exposure = {value: span > 0 ? inPosition / span : null, n: fills.length};
    const gross = points.slice(1).filter(p => p.equity > 0 && p.mark > 0)
        .map(p => notional(spec, p.position, p.mark) / p.equity);
    out.average_gross_leverage = gross.length ? {value: mean(gross), n: gross.length} :
        undef('no daily point with equity and a mark', {n: 0});
    out.definitions = 'docs/backtest-metrics.md, "Risk-based metrics"';
    return out;
}

module.exports = {computeRiskMetrics, seriesMetrics, equityPoints, dailyPoints, maxDrawdown, lastClosedBar,
    YEAR_DAYS, DAY_MS};
