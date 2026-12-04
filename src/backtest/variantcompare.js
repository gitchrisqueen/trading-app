/*
 * Variant comparison report (issue #106, docs/variant-comparison.md). Pure: it takes the trial rows of a pinned
 * ledger snapshot, the leaderboard built from the same snapshot, the committed halt records and the engine epochs of
 * each commit, and returns the generated part of the report as Markdown. No clock, no file, no git, no market data.
 */
'use strict';

const {tCritical} = require('./metrics');
const {escapeMd, cmp} = require('./leaderboard');

/**
 * The two ranges the report compares. A trial on any other range is counted, not compared. A full-range trial may
 * start later, up to `latestFrom`, when its market's history is too short for the warm-up (the ETH legs start
 * 2019-06-17); the start is then shown with the market.
 */
const RANGES = Object.freeze([
    {key: 'one_year', title: 'One year, 2024-12-01 to 2025-12-01', from: '2024-12-01T00:00:00.000Z',
        latestFrom: '2024-12-01T00:00:00.000Z', to: '2025-12-01T00:00:00.000Z'},
    {key: 'full', title: 'Full research range, 2019-05-01 to 2025-12-01', from: '2019-05-01T00:00:00.000Z',
        latestFrom: '2019-07-01T00:00:00.000Z', to: '2025-12-01T00:00:00.000Z'},
]);

/** Merged PRs that change which trades the zone engine takes. Trials on either side of one are not comparable. */
const BOUNDARIES = Object.freeze([
    {pr: 149, commit: 'f4dbc78dd00e6b52d54e3801d1ccf6d5e0aeab97', what: 'T21 odds-enhancer scoring'},
    {pr: 145, commit: '318069666f8496ed37395d8d287dbaaf57dd6cae', what: 'T24 risk limits run in every backtest'},
    {pr: 184, commit: '426a942acb242565b821b8854a90a7118cce9df5', what: '#179 no entry sent once price is in the zone'},
    {pr: 207, commit: '24e1f158ceb4fa34a4bbfb013abded67364d807d', what: '#193 one bracket per zone pair'},
]);

const BASELINE_FAMILY = 'zone-baseline';
const Z_80_POWER = 0.8416;
const fmt = (x, d = 3) => (x === null || x === undefined || !Number.isFinite(x) ? 'n/a' : x.toFixed(d));
const day = iso => String(iso).slice(0, 10);
const SMALL = 30;
/** An identifier the ledger restricts to letters, digits and . _ - goes in code quotes; anything else is escaped. */
const code = x => (/^[A-Za-z0-9._-]+$/.test(String(x)) ? `\`${x}\`` : escapeMd(x));
const conditions = e => e.promotion.failed.map(f => f.condition).join(', ');

/** Epoch of a commit from its {pr: true|false} map: the boundaries it contains and lacks, in merge order. */
function epochLabel(contains) {
    const has = BOUNDARIES.filter(b => contains[b.pr] === true).map(b => `#${b.pr}`);
    const lacks = BOUNDARIES.filter(b => contains[b.pr] !== true).map(b => `#${b.pr}`);
    if (!has.length) return `before ${lacks.join(', ')}`;
    return lacks.length ? `with ${has.join(', ')}; without ${lacks.join(', ')}` : `with ${has.join(', ')}`;
}

/** Plain 95% t interval and the smallest edge the count can tell from zero (80% power), from n, mean and sd. */
function interval(n, mean, sd) {
    if (!(n >= 2) || mean === null || !(sd > 0)) return {low: null, high: null, mde: null};
    const se = sd / Math.sqrt(n);
    const t = tCritical(n - 1);
    return {low: mean - t * se, high: mean + t * se, mde: (t + Z_80_POWER) * se};
}

/** Largest fall of cumulative R between weekly closes (R units, the start counts as a peak of 0). */
function weeklyDrawdownR(weekly) {
    if (!weekly || !Array.isArray(weekly.values)) return null;
    let cum = 0;
    let peak = 0;
    let worst = 0;
    for (const v of weekly.values) {
        cum += v;
        peak = Math.max(peak, cum);
        worst = Math.max(worst, peak - cum);
    }
    return worst;
}

function rangeOf(row) {
    return RANGES.find(r => row.to === r.to && typeof row.from === 'string' && row.from >= r.from &&
        row.from <= r.latestFrom) || null;
}

/**
 * Check the halt records against the ledger rows: every record names a finished trial with that run id, and a halt
 * date lies inside the trial's range. Returns a list of problems (empty when all hold).
 */
function validateHalts(halts, rows) {
    const byId = new Map(rows.map(r => [r.trial_id, r]));
    const problems = [];
    for (const id of Object.keys(halts.trials || {}).sort()) {
        const h = halts.trials[id];
        const r = byId.get(id);
        if (!r || r.status !== 'finished') {
            problems.push(`${id}: not a finished trial of the ledger`);
        } else if (h.run_id !== r.run_id) {
            problems.push(`${id}: run id ${h.run_id} is not the ledger's ${r.run_id}`);
        } else if (h.halt && !(h.halt.date >= day(r.from) && h.halt.date < day(r.to))) {
            problems.push(`${id}: halt date ${h.halt.date} is outside the trial's range`);
        } else if (typeof h.source !== 'string' || !h.source) {
            problems.push(`${id}: no source`);
        }
    }
    return problems;
}

/**
 * The halt of a trial, in the shape of a halts.json entry. A finished record that holds a halt (issue #245) is
 * the source; halts.json is the fallback for the older records that lack one. Display only: the halt changes no
 * figure the report or the leaderboard computes.
 */
function haltFor(row, halts) {
    const h = row.halt;
    if (!h) return halts[row.trial_id];
    return {halt: {limit: h.limit, date: day(h.at), drawdown_pct: h.drawdown_pct,
        note: h.last_fill_at ? `last fill ${h.last_fill_at}` : 'no fill before the halt'}};
}

function haltText(h) {
    if (!h) return 'not recorded';
    if (!h.halt) return h.note ? `none (${escapeMd(h.note)})` : 'none';
    const pct = h.halt.drawdown_pct === null ? '' : ` ${fmt(h.halt.drawdown_pct, 2)}%`;
    return `${escapeMd(h.halt.limit)}${pct}, ${h.halt.date}${h.halt.note ? ` (${escapeMd(h.halt.note)})` : ''}`;
}

/** Letters for each distinct list of failed promotion conditions, in order of first use. */
function reasonCodes(entries) {
    const codes = new Map();
    for (const e of entries) {
        if (!e.promotion.promoted && !codes.has(conditions(e))) {
            codes.set(conditions(e), String.fromCharCode(65 + codes.size));
        }
    }
    return codes;
}

function promotionText(entry, codes) {
    if (!entry) return 'not on the leaderboard';
    if (entry.promotion.promoted) return 'yes';
    return `no (${codes.get(conditions(entry))})`;
}

/**
 * The baseline a variant row is read against: the one `zone-baseline` trial on the same commit, market and range;
 * else, when every baseline of the same epoch, market and range has one R series, the first of them by trial id.
 */
function pairedBaseline(row, rows, epochs) {
    if (row.family === BASELINE_FAMILY) return 'is a baseline';
    const like = rows.filter(b => b.family === BASELINE_FAMILY && b.status === 'finished' &&
        b.instrument === row.instrument && b.timeframe_preset === row.timeframe_preset && b.from === row.from &&
        b.to === row.to);
    const same = like.filter(b => b.commit === row.commit);
    const label = b => `${code(b.trial_id)}${b.r_sha256 === row.r_sha256 && b.n_trades === row.n_trades ?
        ', identical R series' : ''}`;
    if (same.length === 1) return label(same[0]);
    if (same.length > 1) return `${same.length} baselines on this commit`;
    const key = epochLabel(epochs[row.commit]);
    const epoch = like.filter(b => epochs[b.commit] && epochLabel(epochs[b.commit]) === key)
        .sort((a, b) => cmp(a.trial_id, b.trial_id));
    if (!epoch.length) return 'none in this epoch';
    if (new Set(epoch.map(b => b.r_sha256)).size > 1) return `${epoch.length} baselines in this epoch differ`;
    return `${label(epoch[0])} (another commit, same epoch; ${epoch.length} with this R series)`;
}

function tableFor(rows, all, ctx) {
    const lines = ['| Trial | Family | Run | Commit | Market | Trades | Mean R net [95% t interval on per-trade R, ' +
        'no adjustment for dependence] | Smallest detectable edge (R, same standard error) | ' +
        'Weekly-close drawdown (R) | Halt | Paired baseline (same commit) | Promoted |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|'];
    for (const r of rows) {
        const iv = interval(r.n_trades, r.mean_r, r.sd_r);
        const noR = r.mean_r === null;
        const small = !noR && r.n_trades < SMALL ? ' (small)' : '';
        const mean = noR ? 'n/a (no R trades)' : `${fmt(r.mean_r)} [${fmt(iv.low)} to ${fmt(iv.high)}]${small}`;
        lines.push(`| ${code(r.trial_id)} | ${code(r.family)} | ${code(r.run_id)} | ${r.commit.slice(0, 7)} | ` +
            `${code(r.instrument)} ${code(r.timeframe_preset)}${r.from === rangeOf(r).from ? '' :
                ` from ${day(r.from)}`} | ${r.n_trades} | ${mean} | ${fmt(iv.mde)}${small} | ` +
            `${noR ? 'n/a' : fmt(weeklyDrawdownR(r.weekly_r))} | ${haltText(haltFor(r, ctx.halts))} | ` +
            `${pairedBaseline(r, all, ctx.epochs)} | ${promotionText(ctx.entries.get(r.trial_id), ctx.codes)} |`);
    }
    return lines;
}

const isBase = r => (r.family === BASELINE_FAMILY ? 0 : 1);
const rowOrder = (a, b) => cmp(a.instrument, b.instrument) || cmp(a.timeframe_preset, b.timeframe_preset) ||
    cmp(a.commit, b.commit) || isBase(a) - isBase(b) || cmp(a.run_id, b.run_id) || cmp(a.trial_id, b.trial_id);

/**
 * Build the generated part of the report.
 * @param {Object} input {rows: trials.summaryTable rows, board: leaderboard, halts: {trials}, epochs: {commit:
 *   {pr: bool}}, snapshot: the pinned inputs (printed back as a comment), date: 'YYYY-MM-DD'}
 * @returns {string} Markdown, ending in a newline
 */
function renderReport({rows, board, halts, epochs, snapshot, date}) {
    const entries = new Map(board.entries.map(e => [e.id, e]));
    const inRange = rows.filter(r => !r.amended && rangeOf(r));
    const codes = reasonCodes(inRange.map(r => entries.get(r.trial_id)).filter(Boolean));
    const ctx = {entries, codes, halts: halts.trials || {}, epochs};
    for (const r of inRange) {
        if (!epochs[r.commit]) throw new Error(`No engine epoch for commit ${r.commit} (trial ${r.trial_id})`);
    }
    const out = [];
    out.push(`<!-- snapshot ${JSON.stringify(snapshot)} -->`, '');
    out.push('How to read this report, and what it cannot tell you: [docs/variant-comparison.md]' +
        '(../variant-comparison.md).', '');
    out.push(`Snapshot: ${Object.keys(snapshot.ledger).length} ledger files, ` +
        `${Object.values(snapshot.ledger).reduce((s, f) => s + f.records, 0)} records (pinned above); ` +
        `${Object.keys(snapshot.cards).length} score cards. Leaderboard N = ${board.trials.n}.`, '');
    const promoted = board.entries.filter(e => e.promotion.promoted);
    out.push(`**Promoted: ${promoted.length} of ${board.entries.length} leaderboard entries.** ` + (promoted.length ?
        `Promoted: ${promoted.map(e => e.id).join(', ')}.` : 'As of this report, no entry is promoted.') +
        ' Every figure here is from the research period, before the holdout start ' +
        `(${day(board.inputs.holdout_start)}); nothing here reads the holdout. The go/no-go run decides.`, '');
    const fullZone = inRange.filter(r => rangeOf(r).key === 'full' && r.status === 'finished' &&
        r.strategy === 'zones');
    const halted = fullZone.map(r => haltFor(r, ctx.halts)).filter(h => h && h.halt && h.halt.limit === 'drawdown')
        .map(h => h.halt.date).sort(cmp);
    const in2019 = halted.filter(d => d < '2020-01-01').length;
    out.push(fullZone.length === 0 ? '**Full range:** no zone configuration has a finished full-range trial in this ' +
        'snapshot.' : `**Full range:** ${halted.length} of ${fullZone.length} finished full-range zone trials halted ` +
        `on the drawdown limit${halted.length === fullZone.length ? ' (every one in this snapshot)' : ''}` +
        (halted.length ? `: ${in2019} during 2019, the latest on ${halted[halted.length - 1]}.` : '.'), '');
    for (const range of RANGES) {
        out.push(`## ${range.title}`, '');
        const here = inRange.filter(r => rangeOf(r) === range);
        const done = here.filter(r => r.status === 'finished');
        const held = c => BOUNDARIES.filter(b => epochs[c][b.pr] === true).length;
        const keys = [...new Map(done.map(r => [epochLabel(epochs[r.commit]), held(r.commit)]))]
            .sort((a, b) => a[1] - b[1] || cmp(a[0], b[0])).map(k => k[0]);
        if (!done.length) out.push('No finished trial in this snapshot.', '');
        const withR = done.map(r => ({r, iv: interval(r.n_trades, r.mean_r, r.sd_r)}))
            .filter(x => x.iv.low !== null);
        if (withR.length) {
            // A count of trials, so one R series run on several commits counts each time: say how many are distinct
            const side = xs => `${xs.length} (${new Set(xs.map(x => x.r.r_sha256)).size} distinct R series, ` +
                `${xs.filter(x => x.r.n_trades < SMALL).length} with fewer than ${SMALL} trades)`;
            out.push(`Of ${withR.length} finished trials with an interval, the 95% t interval lies wholly above zero ` +
                `for ${side(withR.filter(x => x.iv.low > 0))} and wholly below zero for ` +
                `${side(withR.filter(x => x.iv.high < 0))}; every epoch below, a count, not a comparison. Most of ` +
                'these runs end at a drawdown halt, which biases their mean R downward ' +
                '(docs/variant-comparison.md).', '');
        }
        for (const key of keys) {
            out.push(`### Engine ${key}`, '');
            const group = done.filter(r => epochLabel(epochs[r.commit]) === key).sort(rowOrder);
            out.push(...tableFor(group, rows, ctx), '');
            for (const r of group.filter(x => entries.get(x.trial_id) && entries.get(x.trial_id).note)) {
                out.push(`- ${code(r.trial_id)}: ${escapeMd(entries.get(r.trial_id).note)}`);
            }
            if (group.some(x => entries.get(x.trial_id) && entries.get(x.trial_id).note)) out.push('');
        }
        const other = here.filter(r => r.status !== 'finished').sort(rowOrder);
        if (other.length) {
            out.push('Started on this range without a result (counted in N, no metrics):', '');
            out.push('| Trial | Family | Run | Commit | Status |', '|---|---|---|---|---|');
            for (const r of other) {
                out.push(`| ${code(r.trial_id)} | ${code(r.family)} | ${code(r.run_id)} | ${r.commit.slice(0, 7)} | ` +
                    `${r.status} |`);
            }
            out.push('');
        }
    }
    const elsewhere = rows.filter(r => r.amended || !rangeOf(r));
    const byFamily = new Map();
    for (const r of elsewhere) byFamily.set(r.family, (byFamily.get(r.family) || 0) + 1);
    out.push('## Not compared here', '', `${elsewhere.length} trials ran on other ranges or were amended (no range): ` +
        [...byFamily].sort((a, b) => cmp(a[0], b[0])).map(([f, n]) => `${code(f)} ${n}`)
            .join(', ') + '.', '');
    out.push('## Why not promoted', '', '| Code | Failed promotion conditions |', '|---|---|');
    for (const [list, letter] of codes) out.push(`| ${letter} | ${list.split(', ').map(code).join(', ')} |`);
    out.push('', '## Engine epochs', '', '| PR | Merge commit | What it changes |', '|---|---|---|');
    for (const b of BOUNDARIES) out.push(`| #${b.pr} | ${b.commit.slice(0, 7)} | ${b.what} |`);
    out.push('', `Generated for ${date}.`);
    return `${out.join('\n')}\n`;
}

module.exports = {renderReport, validateHalts, haltFor, haltText, interval, weeklyDrawdownR, epochLabel, rangeOf,
    RANGES, BOUNDARIES, BASELINE_FAMILY};
