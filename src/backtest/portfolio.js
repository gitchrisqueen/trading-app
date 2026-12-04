/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Portfolio runs (V01c, docs/backtest-portfolio.md): several legs, each one instrument and one timeframe set, run as
 * separate backtests and read as one pooled result.
 *
 * This module is the pure part: it expands a portfolio config into leg configs in a fixed order with fixed run ids,
 * and pools the legs' trades. Running the legs (and the trial ledger) is the command's job
 * (scripts/backtest/portfolio.js), which runs every leg through the unchanged single-run code.
 *
 * Capital model: every leg is its own account in its own settlement currency (BTC-PERPETUAL settles in BTC,
 * ETH-PERPETUAL in ETH), so there is no shared balance and no combined equity curve. The pooled result pools R
 * multiples, which are unitless, ordered by exit time.
 */

const {PRESETS} = require('./runner');
const {computeMetrics} = require('./metrics');
const {csvCell} = require('./csvcell');

const DAY_MS = 24 * 3600 * 1000;
const WEEK_MS = 7 * DAY_MS;
// Keys of the portfolio config itself; every other top-level key is a run setting shared by every leg
const PORTFOLIO_KEYS = ['family', 'purpose', 'portfolio'];
const ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,79}$/;
// The suffix of the pooled summary's folder, next to the leg folders
const POOLED_SUFFIX = 'pooled';

/**
 * Expand a portfolio config into its legs, in the order the config lists them.
 *
 *   {family, purpose, portfolio: {id, legs: [leg, ...]}, ...shared run settings}
 *
 * Each leg is a run config (docs/backtest.md) without `family` and `purpose`. A leg key replaces the shared key of
 * the same name as a whole (a leg `broker` replaces the shared `broker`, it is not merged).
 * @param {Object} raw
 * @param {{id?: string}} [options]  `id` replaces `portfolio.id` (the command's --run-id)
 * @returns {{id: string, family: *, purpose: *, legs: Array<{index: number, raw: Object}>}}
 */
function planLegs(raw, options = {}) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Portfolio config must be a JSON object');
    }
    const p = raw.portfolio;
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
        throw new Error('Portfolio config needs a portfolio object: {id, legs}');
    }
    for (const key of Object.keys(p)) {
        if (!['id', 'legs'].includes(key)) throw new Error(`Unknown portfolio key ${key}`);
    }
    const id = options.id !== undefined ? options.id : p.id;
    if (typeof id !== 'string' || !ID_RE.test(id)) {
        throw new Error('Portfolio id must be 1 to 80 letters, digits, ".", "_" or "-", not starting with "."');
    }
    if (!Array.isArray(p.legs) || p.legs.length === 0) throw new Error('Portfolio legs must be a non-empty array');
    if (p.legs.length > 99) throw new Error('A portfolio has at most 99 legs');
    const shared = {};
    for (const key of Object.keys(raw)) {
        if (!PORTFOLIO_KEYS.includes(key)) shared[key] = raw[key];
    }
    const legs = p.legs.map((leg, index) => {
        if (!leg || typeof leg !== 'object' || Array.isArray(leg)) {
            throw new Error(`Leg ${index + 1} must be an object`);
        }
        for (const key of PORTFOLIO_KEYS) {
            if (leg[key] !== undefined) throw new Error(`Leg ${index + 1}: ${key} belongs to the portfolio, not a leg`);
        }
        return {index: index, raw: Object.assign({}, shared, leg)};
    });
    return {id: id, family: raw.family, purpose: raw.purpose, legs: legs};
}

/** The preset name of a normalised config's timeframes, `custom`, or the benchmark's name (`tsmom`, `carry`). */
function presetName(config) {
    if (config.strategy !== undefined && config.strategy !== 'zones') return config.strategy;
    const tf = config.timeframes;
    for (const name of Object.keys(PRESETS)) {
        const p = PRESETS[name];
        if (p.HTF === tf.HTF && p.ITF === tf.ITF && p.LTF === tf.LTF) return name;
    }
    return 'custom';
}

/** Run id of a leg: `<portfolio id>-<two-digit leg number>-<instrument>-<preset>`. Fixed for a fixed config. */
function legRunId(id, index, config) {
    return `${id}-${String(index + 1).padStart(2, '0')}-${config.instrument}-${presetName(config)}`;
}

/** Run id of the pooled summary's folder. */
function pooledRunId(id) {
    return `${id}-${POOLED_SUFFIX}`;
}

/** Monday 00:00 UTC of the week holding `ms` (the week convention of the trial ledger's weekly_r). */
function weekStart(ms) {
    const day = Math.floor(ms / DAY_MS) * DAY_MS;
    return day - ((new Date(day).getUTCDay() + 6) % 7) * DAY_MS;
}

const hasR = (t) => Number.isFinite(t.r_multiple) && Number.isFinite(t.exit_ms);

/** Pearson correlation, or null with fewer than 3 points or no variance on either side. */
function correlation(xs, ys) {
    const n = xs.length;
    if (n < 3) return null;
    const mx = xs.reduce((a, b) => a + b, 0) / n;
    const my = ys.reduce((a, b) => a + b, 0) / n;
    let sxy = 0;
    let sxx = 0;
    let syy = 0;
    for (let i = 0; i < n; i++) {
        sxy += (xs[i] - mx) * (ys[i] - my);
        sxx += (xs[i] - mx) * (xs[i] - mx);
        syy += (ys[i] - my) * (ys[i] - my);
    }
    return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : null;
}

/**
 * How the legs' trades fall into the same weeks (exit week, Monday 00:00 UTC). Trades of two legs in one week are
 * the ones most likely to move together (BTC and ETH trend together), so this is where the pooled count overstates
 * independent evidence.
 * @param {Array<{label: string, from: string, to: string, trades: Array}>} legs  finished legs
 * @returns {{weeks: Array, summary: Object, pairs: Array}}
 */
function weeklyOverlap(legs) {
    const byWeek = new Map();
    legs.forEach((leg, i) => {
        for (const t of leg.trades.filter(hasR)) {
            const w = weekStart(t.exit_ms);
            if (!byWeek.has(w)) byWeek.set(w, legs.map(() => ({trades: 0, r: 0})));
            const cell = byWeek.get(w)[i];
            cell.trades += 1;
            cell.r += t.r_multiple;
        }
    });
    const weeks = Array.from(byWeek.keys()).sort((a, b) => a - b).map((w) => {
        const cells = byWeek.get(w);
        return {week_start: new Date(w).toISOString().slice(0, 10), legs: cells,
            trades: cells.reduce((a, c) => a + c.trades, 0), legs_with_trades: cells.filter(c => c.trades > 0).length};
    });
    const shared = weeks.filter(w => w.legs_with_trades >= 2);
    const total = weeks.reduce((a, w) => a + w.trades, 0);
    const inShared = shared.reduce((a, w) => a + w.trades, 0);
    const pairs = [];
    for (let a = 0; a < legs.length; a++) {
        for (let b = a + 1; b < legs.length; b++) {
            // Weekly R of both legs over every week both replayed (weeks with no trade count as 0 R)
            const from = weekStart(Math.max(Date.parse(legs[a].from), Date.parse(legs[b].from)));
            const to = Math.min(Date.parse(legs[a].to), Date.parse(legs[b].to));
            const xs = [];
            const ys = [];
            for (let w = from; w < to; w += WEEK_MS) {
                const cells = byWeek.get(w);
                xs.push(cells ? cells[a].r : 0);
                ys.push(cells ? cells[b].r : 0);
            }
            const both = weeks.filter(w => w.legs[a].trades > 0 && w.legs[b].trades > 0).length;
            const corr = correlation(xs, ys);
            pairs.push({a: legs[a].label, b: legs[b].label, weeks_compared: xs.length, weeks_both_traded: both,
                weekly_r_correlation: corr === null ? null : Math.round(corr * 1e6) / 1e6});
        }
    }
    return {
        weeks: weeks,
        summary: {weeks_with_trades: weeks.length, weeks_with_trades_from_2_or_more_legs: shared.length,
            trades: total, trades_in_shared_weeks: inShared, share_in_shared_weeks: total ? inShared / total : null},
        pairs: pairs,
    };
}

/** The figures a leg or the pool reports, from computeMetrics. */
function headline(m) {
    const e = m.expectancy_r;
    const mde = m.min_detectable_edge_r;
    return {
        trades_with_r: m.sample.trades,
        expectancy_r: e.value === undefined ? null : e.value,
        standard_error: e.standard_error === undefined ? null : e.standard_error,
        bootstrap_ci95: e.bootstrap_ci95 || null,
        ci_reliable: e.ci_reliable === undefined ? null : e.ci_reliable,
        min_detectable_edge_r: mde.value === undefined ? null : mde.value,
        win_rate: m.win_rate.value === undefined ? null : m.win_rate.value,
    };
}

const ASSUMPTIONS = Object.freeze([
    'Independent accounts: each leg has its own simulated broker and its own deposit in its settlement currency. ' +
    'No balance, margin or position limit is shared, and no combined equity curve is claimed.',
    'Pooling R assumes every leg risks the same share of its own equity per trade (the same sizing settings), so one ' +
    'R means the same bet on every leg.',
    'Correlation is not removed: BTC and ETH move together, and one instrument on two timeframe sets trades the same ' +
    'moves. The pooled trade count overstates the independent evidence; the weekly overlap and the weekly R ' +
    'correlation show how much. The block bootstrap resamples whole weeks of the pooled series, which keeps trades ' +
    'of one week together but does not remove dependence across weeks.',
    'The pooled figures exist only when every leg finished. A failed leg is a trial in the ledger, not a hole to ' +
    'pool around.',
]);

/**
 * The pooled summary of a portfolio run.
 * @param {Object} input
 * @param {string} input.id
 * @param {Array<Object>} input.legs  {label, run_id, trial_id, instrument, settlement_currency, timeframes,
 *        timeframe_preset, from, to, status ('finished'|'failed'), error, ledger_sha256, trades (finished legs)}
 * @param {Object} [input.metricsOptions]  passed to computeMetrics (seed, bootstrapReps); tests only
 * @returns {Object}
 */
function summarise({id, legs, metricsOptions = {}}) {
    const perLeg = legs.map((leg) => {
        const base = {label: leg.label, run_id: leg.run_id, trial_id: leg.trial_id || null, instrument: leg.instrument,
            settlement_currency: leg.settlement_currency, timeframes: leg.timeframes,
            timeframe_preset: leg.timeframe_preset, from: leg.from, to: leg.to, status: leg.status,
            error: leg.error || null, ledger_sha256: leg.ledger_sha256 || null};
        if (leg.status !== 'finished' || !Array.isArray(leg.trades)) {
            return Object.assign(base, {trades_in_log: null});
        }
        const window = {from_ms: Date.parse(leg.from), to_ms: Date.parse(leg.to)};
        return Object.assign(base, {trades_in_log: leg.trades.length},
            headline(computeMetrics(leg.trades, Object.assign({window}, metricsOptions))));
    });
    const missing = legs.filter(l => l.status !== 'finished' || !Array.isArray(l.trades));
    let pooled;
    let overlap = null;
    if (missing.length) {
        pooled = {complete: false, reason: `${missing.map(l => l.label).join(', ')} did not finish with a trade log: ` +
            'the pooled result needs every leg'};
    } else {
        // Every leg's trades with an R multiple, by exit time; ties keep the leg order, then the entry time
        const tagged = [];
        legs.forEach((leg, i) => leg.trades.filter(hasR).forEach(t => tagged.push({t, i})));
        tagged.sort((x, y) => x.t.exit_ms - y.t.exit_ms || x.i - y.i || (x.t.entry_ms || 0) - (y.t.entry_ms || 0));
        const trades = tagged.map(x => x.t);
        const window = {from_ms: Math.min(...legs.map(l => Date.parse(l.from))),
            to_ms: Math.max(...legs.map(l => Date.parse(l.to)))};
        pooled = Object.assign({complete: true, from: new Date(window.from_ms).toISOString(),
            to: new Date(window.to_ms).toISOString()},
        headline(computeMetrics(trades, Object.assign({window}, metricsOptions))));
        overlap = weeklyOverlap(legs);
    }
    return {portfolio_id: id, legs: perLeg, pooled: pooled, overlap: overlap, assumptions: ASSUMPTIONS.slice()};
}

const fmt = (x, d = 3) => (x === null || x === undefined || !Number.isFinite(x) ? 'n/a' : x.toFixed(d));
const ci = (c) => (c ? `${fmt(c[0])} to ${fmt(c[1])}` : 'n/a');

/**
 * Text written into summary.md (a table cell, or the line that says why the pool was not computed). A backslash, a pipe
 * or a line break would otherwise end the cell or the row (issue #308); a bracket, an ampersand or a less-than sign
 * would let a label or an error text become a link, an image or HTML. The backslash goes first, so a text that ends in
 * one cannot escape what follows. Underscores and asterisks are left alone, so an ordinary label is written as it is.
 */
const md = (v) => String(v).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/[[\]]/g, '\\$&')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\r\n|\r|\n/g, '<br>');

/** summary.md text. */
function renderSummary(s) {
    const lines = [`# Portfolio ${s.portfolio_id}`, '',
        'Independent accounts per leg; the pooled row pools R multiples by exit time (docs/backtest-portfolio.md).', '',
        '| Leg | Run | Instrument (settles in) | Timeframes | Range | Status | Trades with R | Mean R | 95% interval ' +
        '| Smallest provable edge (R) |',
        '|---|---|---|---|---|---|---|---|---|---|'];
    for (const l of s.legs) {
        const tf = l.timeframes ? `${l.timeframe_preset} (${l.timeframes.HTF} / ${l.timeframes.ITF} / ` +
            `${l.timeframes.LTF})` : l.timeframe_preset;
        lines.push(`| ${md(l.label)} | ${md(l.run_id)} | ${md(l.instrument)} (${md(l.settlement_currency)}) | ` +
            `${md(tf)} | ${md(l.from)} to ${md(l.to)} | ${md(`${l.status}${l.error ? `: ${l.error}` : ''}`)} | ` +
            `${l.trades_with_r === undefined ? 'n/a' : l.trades_with_r} | ${fmt(l.expectancy_r)} | ` +
            `${ci(l.bootstrap_ci95)} | ${fmt(l.min_detectable_edge_r)} |`);
    }
    const p = s.pooled;
    lines.push('');
    if (!p.complete) {
        lines.push(`Pooled: not computed. ${md(p.reason)}.`, '');
    } else {
        lines.push(`| Pooled | | | | ${md(p.from)} to ${md(p.to)} | | ${p.trades_with_r} | ${fmt(p.expectancy_r)} | ` +
            `${ci(p.bootstrap_ci95)} | ${fmt(p.min_detectable_edge_r)} |`, '');
        const o = s.overlap.summary;
        lines.push('## Weekly overlap', '',
            `Weeks with a trade exit: ${o.weeks_with_trades}. Weeks with exits from two or more legs: ` +
            `${o.weeks_with_trades_from_2_or_more_legs}, holding ${o.trades_in_shared_weeks} of ${o.trades} trades ` +
            `(${o.share_in_shared_weeks === null ? 'n/a' : (o.share_in_shared_weeks * 100).toFixed(1) + '%'}). ` +
            'Per week: weeks.csv.', '',
            '| Leg A | Leg B | Weeks compared | Weeks both traded | Correlation of weekly R |',
            '|---|---|---|---|---|');
        for (const q of s.overlap.pairs) {
            lines.push(`| ${md(q.a)} | ${md(q.b)} | ${q.weeks_compared} | ${q.weeks_both_traded} | ` +
                `${fmt(q.weekly_r_correlation)} |`);
        }
        lines.push('');
    }
    lines.push('## Assumptions', '', ...s.assumptions.map(a => `- ${a}`));
    return lines.join('\n') + '\n';
}

/** weeks.csv text: one row per week with a trade exit, trades and R per leg. */
function weeksCsv(s) {
    const labels = s.legs.map(l => l.label);
    const header = ['week_start'].concat(...labels.map(l => [`${l} trades`, `${l} r`]),
        ['trades', 'legs_with_trades']);
    const rows = [header.map(csvCell).join(',')];        // every cell goes through the formula guard (#301)
    for (const w of (s.overlap ? s.overlap.weeks : [])) {
        rows.push([w.week_start].concat(...w.legs.map(c => [c.trades, Math.round(c.r * 1e6) / 1e6]),
            [w.trades, w.legs_with_trades]).map(csvCell).join(','));
    }
    return rows.join('\n') + '\n';
}

module.exports = {planLegs, presetName, legRunId, pooledRunId, weekStart, weeklyOverlap, correlation, summarise,
    renderSummary, weeksCsv, ASSUMPTIONS, PORTFOLIO_KEYS};
