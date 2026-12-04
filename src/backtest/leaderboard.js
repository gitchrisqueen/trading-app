/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The leaderboard and the promotion rule (docs/eval-leaderboard.md, issue #86).
 *
 * The leaderboard is a pure function of committed inputs: the trial ledger (eval/trials/), the score cards
 * (eval/cards/) and the holdout boundary (eval/holdout.json, the date only, never holdout data). Every trial is
 * counted, every entry is scored the same way, and an entry is promoted (eligible for the one go/no-go run) only
 * when it is out-of-sample, passes every floor of the profit score and passes all three overfitting controls.
 *
 * Nothing here reads a run folder, the clock or the holdout. The profit score and its floors are `scoreRun` in
 * score.js and the statistics are `ledgerStatistics` in overfitting.js: this file binds the cards to the ledger,
 * calls those two, applies the promotion rule and renders the result. It adds no second copy of a formula or a
 * threshold.
 *
 * Backtest evaluation only: nothing here places an order or talks to an exchange.
 */
'use strict';

const crypto = require('crypto');
const score = require('./score');
const stats = require('./overfitting');
const wft = require('./walkforward-trials');
const trials = require('./trials');
const costs2x = require('./costs2x');

const LEADERBOARD_VERSION = 1;
const CARD_VERSION = 1;
const CARD_NAME_RE = /^(tr|wf)_[0-9a-f]{16}\.json$/;
const TRIAL_ID_RE = /^tr_[0-9a-f]{16}$/;
const PERIOD_TEXT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const TEXT_MAX = 160;

/**
 * Go/no-go criterion 1 of the plan (section 6): the 95% bootstrap lower bound of expectancy is above 0. The score is
 * that lower bound. The profit score's own floors do not include it (its doubled-cost floor asks for at or above 0
 * at twice the costs), so the promotion rule adds it here, the one place it is written.
 */
const SCORE_MIN_EXCLUSIVE = 0;

/** The floors of the profit score, by name, read from score.js itself so a new floor is required here at once. */
const SCORE_FLOORS = Object.freeze(score.scoreRun({trades: []}).floors.map(f => f.name));

/**
 * The checks a run card's writer must have made on the run folders (the names `npm run eval:score` writes into
 * score.json). The leaderboard cannot redo them, because run folders are not committed: it requires each to be
 * present and passed, and re-derives the rest from the ledger (docs/eval-leaderboard.md, "What is trusted").
 */
const REQUIRED_WRITER_CHECKS = Object.freeze([
    'run_hashes', 'trial_ledger_intact', 'trial_finished', 'holdout_untouched', 'out_of_sample_inside_run',
    'bars_loaded', 'baselines_present', 'baselines_match_run', 'costs2x_run_hashes', 'costs2x_trial_ledger_intact',
    'costs2x_trial_finished', 'costs2x_holdout_untouched', 'costs2x_out_of_sample_inside_run', 'costs2x_bars_loaded',
    'costs_doubled_config', 'trial_family_recorded', 'default_thresholds', 'all_trades_have_r',
]);

/**
 * The checks the writer of a walk-forward card's stitched evidence (the doubled-cost run and the stitched random
 * entry) must have made: the names `npm run eval:stitched-score` writes into score.json. The leaderboard re-derives
 * what the ledger allows (the trade hashes, the doubled configs, the windows, the baselines' folds) and trusts the
 * rest, as for a run card.
 */
const WF_REQUIRED_WRITER_CHECKS = Object.freeze([
    'test_run_hashes', 'test_trial_ledger_intact', 'test_trial_finished', 'test_holdout_untouched',
    'test_out_of_sample_inside_run', 'test_bars_loaded', 'costs2x_run_hashes', 'costs2x_trial_ledger_intact',
    'costs2x_trial_finished', 'costs2x_holdout_untouched', 'costs2x_out_of_sample_inside_run', 'costs2x_bars_loaded',
    'costs2x_walkforward_config', 'stitched_baselines_computed', 'halt_log_read', 'default_thresholds',
    'all_trades_have_r',
]);

/** What promotion means and does not mean. It is printed in both files. */
const PROMOTION_MEANING = 'Promoted means eligible for the one go/no-go run that reads the locked holdout. It is a ' +
    'gate to that single read, not evidence of profit: every figure here is from the research period, and the ' +
    'best of many tries looks good by luck. The go/no-go run decides.';

const OOS_STITCHED = 'stitched_test_windows';
const OOS_DECLARED = 'declared_not_proven';

/** A finite number (Number.isFinite is false for anything that is not a number). */
const finite = Number.isFinite;
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

// ---------------------------------------------------------------------------------------------------------
// Canonical JSON: sorted keys, numbers rounded to 12 significant digits, no undefined
// ---------------------------------------------------------------------------------------------------------

/** A copy of `value` with object keys sorted, undefined members dropped and every other leaf passed to `leaf`. */
function walk(value, leaf) {
    if (Array.isArray(value)) {
        return value.map(v => walk(v, leaf));
    }
    if (value && typeof value === 'object') {
        const out = {};
        for (const k of Object.keys(value).sort().filter(key => value[key] !== undefined)) {
            out[k] = walk(value[k], leaf);
        }
        return out;
    }
    return leaf(value);
}

/** Sorted keys, values unchanged (the form a card is hashed in). */
function sortKeys(value) {
    return walk(value, v => v);
}

/** A number rounded to 12 significant digits; a number that is not finite becomes null. Other values unchanged. */
function roundNumber(value) {
    if (typeof value !== 'number') {
        return value;
    }
    return Number.isFinite(value) ? Number(value.toPrecision(12)) : null;
}

/**
 * Sorted keys and numbers rounded to 12 significant digits, so the output does not depend on the last bit of a
 * floating-point library function on another machine. A number that is not finite becomes null.
 */
function canonical(value) {
    return walk(value, roundNumber);
}

/** The text of a JSON file this module writes. */
function stableStringify(value) {
    return JSON.stringify(canonical(value), null, 2) + '\n';
}

/** The sha256 of a card over every field but `card_sha256`, keys sorted. */
function cardHash(card) {
    const rest = Object.assign({}, card);
    delete rest.card_sha256;
    return sha256(JSON.stringify(sortKeys(rest)));
}

/** The card file name of a walk-forward: one family, one id, one config hash. */
function walkForwardCardId(family, id, config12) {
    return 'wf_' + sha256(`${family}\n${id}\n${config12}`).slice(0, 16);
}

// ---------------------------------------------------------------------------------------------------------
// Markdown escaping
// ---------------------------------------------------------------------------------------------------------

/**
 * Free text (a purpose, a family, a reason) as one safe Markdown table cell: control characters and line breaks
 * become spaces, `& < >` become entities (so no HTML is read), every Markdown punctuation mark is escaped with a
 * backslash (so no link, emphasis, code span or table edge is read), and the text is cut at TEXT_MAX characters.
 */
function escapeMd(value) {
    let text = value === null || value === undefined ? '' : String(value);
    // eslint-disable-next-line no-control-regex
    text = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
    if (text.length > TEXT_MAX) {
        text = text.slice(0, TEXT_MAX - 3) + '...';
    }
    text = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return text.replace(/[\\`*_{}[\]()#+\-.!|~:]/g, (c) => `\\${c}`);
}

/** A finite number with 3 decimals (callers pass finite values only). */
const fix = (x) => x.toFixed(3);

/** Code-point order of two strings (never locale order, which differs between machines). */
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ---------------------------------------------------------------------------------------------------------
// Cards: shape, binding to the ledger
// ---------------------------------------------------------------------------------------------------------

class CardRefused extends Error {}

const need = (ok, message) => {
    if (!ok) {
        throw new CardRefused(message);
    }
};

/** A trade of a card, [entry_ms, exit_ms, r_multiple] with null for a missing value, to a trade-log row. */
function cardTrades(list, label) {
    need(Array.isArray(list), `${label} is not a list of trades`);
    return list.map((t, i) => {
        need(Array.isArray(t) && t.length === 3 && t.every(v => v === null || finite(v)),
            `${label}[${i}] is not [entry_ms, exit_ms, r_multiple]`);
        return {entry_ms: t[0], exit_ms: t[1], r_multiple: t[2]};
    });
}

/** The trades must be the ones the ledger recorded for the trial: the same count and hash of R multiples. */
function bindTrades(trades, row, label) {
    need(HEX64_RE.test(String(row.r_sha256)), `the ledger holds no R hash for trial ${row.trial_id} ` +
        '(its report could not be built), so its trades cannot be checked');
    const window = {from_ms: Date.parse(row.from), to_ms: Date.parse(row.to)};
    const m = trials.summariseReturns(trades, window);
    need(m.r_sha256 === row.r_sha256 && m.n_trades === row.n_trades, `${label} do not match the ledger's ` +
        `record of trial ${row.trial_id} (${m.n_trades} trades with an R multiple, ledger ${row.n_trades}; ` +
        'R hash differs or not)');
}

function parsePeriods(list) {
    need(Array.isArray(list) && list.length > 0, 'out_of_sample is not a non-empty list of periods');
    return list.map((p, i) => {
        need(p && PERIOD_TEXT_RE.test(p.from) && PERIOD_TEXT_RE.test(p.to),
            `out_of_sample[${i}] is not {from, to} in ISO UTC form`);
        return score.parsePeriod(`${p.from}..${p.to}`);
    });
}

const check = (name, ok, detail) => ({name, ok: ok === true, detail: ok === true ? null : detail});

/** Re-derived: the periods lie inside the run's window and the run and periods end before the holdout. */
function windowChecks(row, periods, holdoutStartMs) {
    const from = Date.parse(row.from);
    const to = Date.parse(row.to);
    const outside = periods.filter(p => p.from_ms < from || p.to_ms > to).length;
    const late = (to > holdoutStartMs ? 1 : 0) + periods.filter(p => p.to_ms > holdoutStartMs).length;
    return [
        check('out_of_sample_inside_run', outside === 0, `${outside} period(s) reach outside the run window ` +
            `${row.from} to ${row.to} (re-derived from the ledger)`),
        check('holdout_untouched', late === 0, `the run or ${late} period(s) reach into the holdout (re-derived ` +
            'from the ledger and eval/holdout.json)'),
    ];
}

/** Verify a run card against the ledger and return what scoreRun needs. Throws CardRefused. */
function bindRunCard(card, file, ctx) {
    need(TRIAL_ID_RE.test(card.trial_id) && file === `${card.trial_id}.json`,
        'a run card must be named after its trial id (<trial_id>.json)');
    const trial = ctx.trialsById.get(card.trial_id);
    need(trial, `trial ${card.trial_id} is not in the ledger`);
    need(!ctx.walkForwardTrials.has(card.trial_id), `trial ${card.trial_id} is a walk-forward window: score the ` +
        'walk-forward with a walk-forward card');
    const row = ctx.rowsById.get(card.trial_id);
    need(row.status === 'finished', `trial ${card.trial_id} is ${row.status}, not finished`);
    need(card.run_id === row.run_id && card.family === row.family, `the card's run id or family is not the ` +
        `ledger's for trial ${card.trial_id}`);
    const periods = parsePeriods(card.out_of_sample);
    const tradeRows = cardTrades(card.trades, 'trades');
    bindTrades(tradeRows, row, 'the trades');

    const c2 = card.costs2x;
    need(c2 && TRIAL_ID_RE.test(c2.trial_id), 'costs2x does not name a trial');
    const row2 = ctx.rowsById.get(c2.trial_id);
    need(row2 && row2.status === 'finished' && c2.run_id === row2.run_id,
        `the doubled-cost trial ${c2.trial_id} is not a finished trial of the ledger with that run id`);
    need(c2.trial_id !== card.trial_id, 'the doubled-cost trial is the scored trial itself');
    const trades2 = cardTrades(c2.trades, 'costs2x.trades');
    bindTrades(trades2, row2, 'the doubled-cost trades');

    const b = card.baselines;
    need(b && b.run_id === row.run_id && b.ledger_sha256 === row.ledger_sha256 && HEX64_RE.test(String(b.sha256)),
        'the baselines were not made from this run (run id or trade-ledger hash differ)');
    const weekly = b.weekly_mean_r;
    need(weekly === null || weekly === undefined || (typeof weekly.week_start === 'string' &&
        Array.isArray(weekly.values) && weekly.values.every(finite)), 'baselines.weekly_mean_r is malformed');
    // The random-entry figures count only when the card says the baseline applies (baselines.json's
    // random_entry_applies); a card that says it does not must carry no figures and a reason
    need(typeof b.random_entry_applies === 'boolean', 'baselines.random_entry_applies is not true or false');
    const applies = b.random_entry_applies;
    need(applies ? b.random_entry_reason_code === null && b.random_entry_reason === null :
        typeof b.random_entry_reason_code === 'string' && typeof b.random_entry_reason === 'string' &&
        [b.random_entry_p95, b.random_entry_p95_ci95, b.seeds_count, b.master_seed, weekly].every(
            v => v === null || v === undefined), 'baselines.random_entry_applies does not agree with the ' +
        'random-entry figures and reason on the card');

    need(Array.isArray(card.writer_checks) && card.writer_checks.every(w => w && typeof w.name === 'string' &&
        typeof w.ok === 'boolean'), 'writer_checks is not a list of {name, ok}');

    const checks = [];
    const byName = new Map(card.writer_checks.map(w => [w.name, w.ok]));
    for (const name of REQUIRED_WRITER_CHECKS) {
        checks.push(check(`writer_${name}`, byName.get(name) === true, byName.has(name) ?
            `the writer's check ${name} failed` : `the writer's check ${name} is missing from the card`));
    }
    for (const w of card.writer_checks) {
        if (!REQUIRED_WRITER_CHECKS.includes(w.name)) {
            checks.push(check(`writer_${w.name}`, w.ok, `the writer's check ${w.name} failed`));
        }
    }
    const t1 = ctx.trialsById.get(card.trial_id).started;
    const t2 = ctx.trialsById.get(c2.trial_id).started;
    const doubled = score.costsDoubledCheck(t1.config, t2.config, score.DEFAULT_CONFIG.costMultiplier);
    checks.push(check('costs_doubled_config_rederived', doubled.ok, `${doubled.detail} (re-derived from the ledger)`));
    checks.push(...windowChecks(row, periods, ctx.holdoutStartMs));
    checks.push(...windowChecks(row2, periods, ctx.holdoutStartMs).map(c => Object.assign({}, c,
        {name: `costs2x_${c.name}`})));

    const baselines = {
        random_entry: applies ? {expectancy_r: {distribution: {p95: b.random_entry_p95,
            p95_ci95: b.random_entry_p95_ci95}}, seeds_count: b.seeds_count, master_seed: b.master_seed} : null,
        strategy: {trades: b.strategy_trades, expectancy_r: b.strategy_expectancy_r},
    };
    const randomEntry = applies ? null : {reason_code: b.random_entry_reason_code, reason: b.random_entry_reason};
    return {key: card.trial_id, input: {trades: tradeRows, outOfSample: periods, baselines,
        costs2x: {trades: trades2}, verification: {checks}}, benchmark: weekly || null, periods, randomEntry};
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The doubled-cost trades of a walk-forward card (docs/eval-leaderboard.md, "Walk-forward cards"). One doubled trial
 * per fold that traded, each a finished trial of the walk-forward's doubled-cost family, recorded for that
 * walk-forward, fold and selected candidate, over the test window, with the trades matching its R hash. Whether the
 * trial is the test trial at doubled fees and slippage with unchanged funding, data and code is re-derived from the
 * two ledger configs and returned as a check. Throws CardRefused on any mismatch of the card with the ledger.
 */
function bindWalkForwardCosts2x(c2, wf, tests, ctx) {
    need(isObject(c2) && c2.family === costs2x.costs2xFamily(wf.family) && Array.isArray(c2.folds),
        'costs2x does not name the walk-forward\'s doubled-cost family and a list of folds');
    need(c2.folds.length === tests.length, `costs2x has ${c2.folds.length} fold(s); the ledger has ${tests.length} ` +
        'test trial(s)');
    const seen = new Set();
    const trades = [];
    const problems = [];
    for (const f of c2.folds) {
        const test = tests.find(r => isObject(f) && r.walk_forward.fold === f.fold);
        need(test && !seen.has(f.fold), `costs2x fold ${isObject(f) ? f.fold : f} is not a fold of walk-forward ` +
            `${wf.id} that traded, listed once`);
        seen.add(f.fold);
        const row2 = ctx.rowsById.get(f.trial_id);
        need(row2 && row2.status === 'finished' && row2.run_id === f.run_id && row2.family === c2.family,
            `the doubled-cost trial of fold ${f.fold} is not a finished trial of ${c2.family} with that run id`);
        const p = costs2x.parseCosts2xPurpose(row2.purpose);
        need(p && p.id === wf.id && p.config12 === wf.config12 && p.fold === f.fold && p.folds === wf.folds &&
            p.candidate === test.walk_forward.candidate, `the doubled-cost trial of fold ${f.fold} was not ` +
            'recorded for this walk-forward, fold and selected candidate');
        need(row2.from === test.from && row2.to === test.to, `the doubled-cost trial of fold ${f.fold} does not ` +
            'cover the fold\'s test window');
        const rows = cardTrades(f.trades, `costs2x.folds[${f.fold}].trades`);
        bindTrades(rows, row2, `the doubled-cost trades of fold ${f.fold}`);
        trades.push(...rows);
        const a = ctx.trialsById.get(test.trial_id).started;
        const b = ctx.trialsById.get(f.trial_id).started;
        const config = costs2x.doubledCostsCheck(a.config, b.config);
        if (!config.ok) problems.push(`fold ${f.fold}: ${config.detail}`);
        else if (!costs2x.sameJson(a.data, b.data)) problems.push(`fold ${f.fold}: the data hashes differ`);
        else if (a.git.commit !== b.git.commit) problems.push(`fold ${f.fold}: another code commit`);
    }
    return {trades, check: check('costs2x_config_rederived', problems.length === 0, `${problems.join('; ')} ` +
        '(re-derived from the ledger)')};
}

/**
 * The stitched random-entry baseline of a walk-forward card. It must name every test trial that traded, with the
 * ledger's run id and trade-ledger hash, and for each the count of scored trades it matched, which must be the count
 * the card's own trades give: the baseline is tied to the sample that is scored. Returns what scoreRun needs.
 */
function bindStitchedBaselines(b, tests, scoredByFold) {
    need(isObject(b) && HEX64_RE.test(String(b.sha256)) && Array.isArray(b.folds),
        'baselines is not a stitched random-entry record with a sha256 and a list of folds');
    need(b.folds.length === tests.length, `baselines has ${b.folds.length} fold(s); the ledger has ${tests.length} ` +
        'test trial(s)');
    const seen = new Set();
    for (const f of b.folds) {
        const test = tests.find(r => isObject(f) && r.walk_forward.fold === f.fold);
        need(test && !seen.has(f.fold) && f.trial_id === test.trial_id && f.run_id === test.run_id &&
            HEX64_RE.test(String(test.ledger_sha256)) && f.ledger_sha256 === test.ledger_sha256,
        `baselines fold ${isObject(f) ? f.fold : f} was not made from its test trial (trial id, run id or ` +
            'trade-ledger hash differ)');
        seen.add(f.fold);
        need(f.trades === scoredByFold.get(f.fold), `baselines fold ${f.fold} matched ${f.trades} trade(s); the ` +
            `card's trades for that fold give ${scoredByFold.get(f.fold)}`);
    }
    const numbers = [b.seeds_count, b.master_seed, b.strategy_trades, b.strategy_expectancy_r, b.random_entry_p95,
        b.entry_cost_bound_p95];
    const cis = [b.random_entry_p95_ci95, b.entry_cost_bound_p95_ci95];
    need(numbers.every(v => v === null || finite(v)) && cis.every(v => v === null || (Array.isArray(v) &&
        v.every(finite))), 'baselines holds a figure that is not a number or null');
    const model = (p95, ci95) => ({expectancy_r: {distribution: {p95, p95_ci95: ci95}}, seeds_count: b.seeds_count,
        master_seed: b.master_seed});
    return {
        random_entry: model(b.random_entry_p95, b.random_entry_p95_ci95),
        entry_cost_bound: model(b.entry_cost_bound_p95, b.entry_cost_bound_p95_ci95),
        strategy: {trades: b.strategy_trades, expectancy_r: b.strategy_expectancy_r},
    };
}

/** The writer's checks for a walk-forward card's stitched evidence, as leaderboard checks. */
function writerCheckList(card) {
    // No list at all is not a refusal: every required check is then missing, and each fails
    const written = card.writer_checks === undefined ? [] : card.writer_checks;
    need(Array.isArray(written) && written.every(w => w && typeof w.name === 'string' && typeof w.ok === 'boolean'),
        'writer_checks is not a list of {name, ok}');
    const byName = new Map(written.map(w => [w.name, w.ok]));
    const out = WF_REQUIRED_WRITER_CHECKS.map(name => check(`writer_${name}`, byName.get(name) === true,
        byName.has(name) ? `the writer's check ${name} failed` :
            `the writer's check ${name} is missing from the card`));
    for (const w of written) {
        if (!WF_REQUIRED_WRITER_CHECKS.includes(w.name)) {
            out.push(check(`writer_${w.name}`, w.ok, `the writer's check ${w.name} failed`));
        }
    }
    return out;
}

/** The halts in test windows a card states (from the log its writer read). Any one fails the drawdown floor. */
function bindHalts(h) {
    need(isObject(h) && HEX64_RE.test(String(h.log_sha256)) && Array.isArray(h.test_halts) &&
        h.test_halts.every(x => isObject(x) && Number.isInteger(x.fold) && typeof x.limit === 'string' &&
            x.limit !== 'stuck-handler'), 'halts is not {log_sha256, test_halts: [{fold, limit}]}');
    return h.test_halts;
}

/** Verify a walk-forward card against the ledger and return what scoreRun needs. Throws CardRefused. */
function bindWalkForwardCard(card, file, ctx) {
    const key = walkForwardCardId(card.family, card.walk_forward_id, card.config12);
    need(file === `${key}.json`, 'a walk-forward card must be named after its family, id and config hash ' +
        '(wf_<16 hex>.json, as npm run eval:card writes it)');
    const matches = ctx.walkForwards.filter(w => w.family === card.family && w.id === card.walk_forward_id &&
        w.config12 === card.config12);
    need(matches.length === 1, `walk-forward ${card.walk_forward_id} config ${card.config12} of family ` +
        `${card.family} is not in the ledger`);
    const wf = matches[0];
    need(wf.status === 'complete', `walk-forward ${wf.id} is ${wf.status}: only a complete walk-forward is scored`);
    const windows = wft.testWindows(wf);
    need(windows.status === 'ok', `the test windows of walk-forward ${wf.id} cannot be read (${windows.reason})`);
    const tests = wf.rows.filter(r => r.walk_forward.role === 'test');
    need(Array.isArray(card.folds) && card.folds.length === tests.length, `the card has ` +
        `${Array.isArray(card.folds) ? card.folds.length : 0} fold(s); the ledger has ${tests.length} test trial(s)`);
    const trades = [];
    const seen = new Set();
    const scoredByFold = new Map();
    for (const f of card.folds) {
        const row = tests.find(r => r && f && r.trial_id === f.trial_id);
        need(row && row.walk_forward.fold === f.fold && row.run_id === f.run_id && !seen.has(f.trial_id),
            `fold ${f && f.fold} does not name a test trial of walk-forward ${wf.id} once, with its run id`);
        seen.add(f.trial_id);
        const rows = cardTrades(f.trades, `folds[${f.fold}].trades`);
        bindTrades(rows, row, `the trades of fold ${f.fold}`);
        trades.push(...rows);
        const window = windows.windows.find(w => w.fold === f.fold);
        scoredByFold.set(f.fold, score.splitOutOfSample(rows, [window]).used.filter(t => finite(t.r_multiple)).length);
    }
    const periods = windows.windows.map(w => ({from_ms: w.from_ms, to_ms: w.to_ms}));
    const late = periods.filter(p => p.to_ms > ctx.holdoutStartMs).length;
    const checks = [check('holdout_untouched', late === 0, `${late} test window(s) reach into the holdout ` +
        '(re-derived from the ledger and eval/holdout.json)')];
    const input = {trades, outOfSample: periods, verification: {checks}};
    if (card.costs2x !== undefined) {
        const bound = bindWalkForwardCosts2x(card.costs2x, wf, tests, ctx);
        input.costs2x = {trades: bound.trades};
        checks.push(bound.check);
    }
    if (card.baselines !== undefined) {
        input.baselines = bindStitchedBaselines(card.baselines, tests, scoredByFold);
    }
    if (card.halts !== undefined) {
        input.halts = bindHalts(card.halts);
    }
    if (card.costs2x !== undefined || card.baselines !== undefined || card.halts !== undefined) {
        checks.push(...writerCheckList(card));
    }
    return {key, input, benchmark: null, periods};
}

/**
 * Verify one card file. Returns {ok: true, kind, key, scored, benchmark} or {ok: false, file, reason, names}.
 * `names` is the trial id or walk-forward key the card claims, when it can be read, so the entry it names can say
 * that its card was refused. Pure: `text` is the file content.
 */
function verifyCard(file, text, ctx) {
    let card = null;
    try {
        need(CARD_NAME_RE.test(file), 'not a card file name (tr_<16 hex>.json or wf_<16 hex>.json)');
        try {
            card = JSON.parse(text);
        } catch (error) {
            throw new CardRefused('not valid JSON');
        }
        need(card && typeof card === 'object' && !Array.isArray(card), 'not a JSON object');
        need(card.card_version === CARD_VERSION, `card_version is not ${CARD_VERSION}`);
        need(card.card_sha256 === cardHash(card), 'card_sha256 does not match the card: it was edited by hand');
        let bound;
        if (card.kind === 'run') {
            bound = bindRunCard(card, file, ctx);
        } else if (card.kind === 'walk_forward') {
            bound = bindWalkForwardCard(card, file, ctx);
        } else {
            throw new CardRefused(`unknown kind ${JSON.stringify(card.kind)}`);
        }
        const scored = score.scoreRun(bound.input);
        return {ok: true, file, kind: card.kind, key: bound.key, scored, benchmark: bound.benchmark,
            periods: bound.periods, randomEntry: bound.randomEntry || null};
    } catch (error) {
        if (!(error instanceof CardRefused) && !(error instanceof score.ScoreError)) {
            throw error;
        }
        return {ok: false, file, reason: error.message, names: claimedKey(file)};
    }
}

/** The entry key a card file name claims, whatever its content says. */
function claimedKey(file) {
    return CARD_NAME_RE.test(file) ? file.slice(0, -'.json'.length) : null;
}

// ---------------------------------------------------------------------------------------------------------
// The promotion rule
// ---------------------------------------------------------------------------------------------------------

const fail = (condition, detail) => ({condition, detail});

function statFailure(name, s, passes) {
    if (!s || typeof s !== 'object') {
        return fail(name, 'not computed: missing');
    }
    if (s.status !== 'ok') {
        return fail(name, `cannot compute (${s.reason || 'no reason given'})`);
    }
    if (!finite(s.value)) {
        return fail(name, 'no value');
    }
    return passes(s.value) ? null : fail(name, `value ${fix(s.value)} does not meet the threshold`);
}

/**
 * The promotion rule (docs/eval-leaderboard.md, "The promotion rule"). Pure. Every condition is checked and every
 * failure listed; a missing or uncomputable input fails its condition. There is no override.
 * @param {Object} entry  a leaderboard entry: out_of_sample, walk_forward, card, score, statistics
 * @returns {{promoted: boolean, failed: Array<{condition, detail}>, meaning: string}}
 */
function promotionDecision(entry) {
    const e = entry || {};
    const failed = [];
    if (e.out_of_sample !== OOS_STITCHED) {
        failed.push(fail('out_of_sample', 'only the stitched test windows of a walk-forward are out-of-sample by ' +
            'construction; a single run\'s periods are declared, not proven'));
    }
    const w = e.walk_forward;
    if (!w || w.status !== 'complete') {
        failed.push(fail('walk_forward_complete', `walk-forward status is ${w ? w.status : 'missing'}`));
    } else if (!Array.isArray(w.flat_folds) || !finite(w.folds) || w.flat_folds.includes(w.folds)) {
        failed.push(fail('last_fold_traded', 'the last fold is flat or unknown: the ledger cannot tell it from a ' +
            'run stopped before its last test window'));
    }
    if (!e.card || e.card.status !== 'verified') {
        failed.push(fail('score_card', `no verified score card (${e.card ? e.card.status : 'missing'})`));
    }
    const s = e.score;
    if (!s || !Array.isArray(s.checks_failed) || s.checks_failed.length > 0) {
        failed.push(fail('inputs_verified', s && Array.isArray(s.checks_failed) ?
            `failed checks: ${s.checks_failed.join(', ')}` : 'no verified inputs: missing'));
    }
    if (!s || !finite(s.value) || !(s.value > SCORE_MIN_EXCLUSIVE)) {
        failed.push(fail('score_above_zero', s && finite(s.value) ? `score ${fix(s.value)} R is not above ` +
            `${SCORE_MIN_EXCLUSIVE}` : 'score not defined: missing'));
    }
    const floors = s && Array.isArray(s.floors) ? s.floors : [];
    for (const name of SCORE_FLOORS) {
        const f = floors.find(x => x && x.name === name);
        if (!f || f.pass !== true) {
            failed.push(fail(`floor_${name}`, f ? 'failed' : 'not computed: missing'));
        }
    }
    const st = e.statistics || {};
    const th = stats.THRESHOLDS;
    for (const failure of [
        statFailure('deflated_sharpe', st.dsr, v => v >= th.dsr_min),
        statFailure('backtest_overfitting', st.pbo, v => v <= th.pbo_max),
        statFailure('spa_random_entry', st.spa, v => v <= th.spa_p_max),
    ]) {
        if (failure) {
            failed.push(failure);
        }
    }
    return {promoted: failed.length === 0, failed, meaning: PROMOTION_MEANING};
}

/** The promotion table, written out from the code that applies it (both files print it). */
function promotionTable() {
    const th = stats.THRESHOLDS;
    return [
        {condition: 'out_of_sample', needs: 'the entry is a walk-forward: its stitched test windows'},
        {condition: 'walk_forward_complete', needs: 'every training and test window finished, none run twice'},
        {condition: 'last_fold_traded', needs: 'the last fold has a test trial (not flat)'},
        {condition: 'score_card', needs: 'a score card that verifies against the ledger'},
        {condition: 'inputs_verified', needs: 'every check on the card and its runs passed'},
        {condition: 'score_above_zero', needs: `profit score > ${SCORE_MIN_EXCLUSIVE} R (plan section 6, criterion 1)`},
    ].concat(SCORE_FLOORS.map(n => ({condition: `floor_${n}`, needs: 'the profit score floor passes ' +
        '(docs/eval-profit.md)'})), [
        {condition: 'deflated_sharpe', needs: `deflated Sharpe ratio >= ${th.dsr_min}`},
        {condition: 'backtest_overfitting', needs: `probability of backtest overfitting <= ${th.pbo_max}`},
        {condition: 'spa_random_entry', needs: `SPA consistent p <= ${th.spa_p_max} against random entry`},
    ]);
}

// ---------------------------------------------------------------------------------------------------------
// Building the leaderboard
// ---------------------------------------------------------------------------------------------------------

/** A statistic of ledgerStatistics (always present there) in the leaderboard's form. */
function statSummary(s) {
    const summary = s.status === 'ok' ? {status: 'ok', value: s.value, passes: s.passes === true} :
        {status: 'cannot_compute', reason: s.reason, detail: s.detail, value: null, passes: false};
    if (s.duplicate_records !== undefined) summary.duplicate_records = s.duplicate_records;
    if (s.trials !== undefined) summary.trials = s.trials;
    return summary;
}

function scoreSummary(scored) {
    return {
        value: scored.score, definition: scored.score_definition, expectancy_r: scored.expectancy_r,
        trades: scored.sample.out_of_sample, min_detectable_edge_r: scored.min_detectable_edge_r,
        status: scored.status, eligible: scored.eligible,
        floors: scored.floors.map(f => ({name: f.name, pass: f.pass, value: f.value, threshold: f.threshold,
            threshold_entry_cost_bound: f.threshold_entry_cost_bound, comparison: f.comparison})),
        checks_failed: scored.checks.filter(c => !c.ok).map(c => c.name),
        sample: {trades_in_log: scored.sample.trades_in_log, out_of_sample: scored.sample.out_of_sample,
            in_sample: scored.sample.in_sample, straddling: scored.sample.straddling, no_time: scored.sample.no_time,
            periods: scored.sample.periods},
    };
}

function cardStatus(key, verified, refusedByKey) {
    if (verified.has(key)) {
        return {status: 'verified', file: verified.get(key).file};
    }
    if (refusedByKey.has(key)) {
        return {status: 'refused', file: refusedByKey.get(key).file, reason: refusedByKey.get(key).reason};
    }
    return {status: 'missing', reason: 'no score card is committed for this entry'};
}

/**
 * Build the leaderboard.
 * @param {Object} input
 * @param {Object} input.view       trials.loadLedgers(...) (must verify)
 * @param {Array<{file, text}>} input.cards  the files of eval/cards
 * @param {number} input.holdoutStartMs      the holdout start (eval/holdout.json)
 * @param {string} input.holdoutStart        the same, as written
 * @returns {Object} the leaderboard (leaderboard.json content)
 */
function buildLeaderboard({view, cards, holdoutStartMs, holdoutStart}) {
    if (!view || !view.ok) {
        throw new Error(`The trial ledger does not verify: ${view ? view.error : 'missing'}`);
    }
    const list = trials.buildTrials(view);
    const rows = trials.summaryTable(list);
    const counts = trials.countTrials(list);
    const sets = trials.parameterSets(list);
    const walkForwards = wft.groupWalkForwards(rows);
    const walkForwardTrials = new Set();
    for (const w of walkForwards) for (const r of w.rows) walkForwardTrials.add(r.trial_id);
    const ctx = {trialsById: new Map(list.map(t => [t.trial_id, t])), rowsById: new Map(rows.map(r => [r.trial_id,
        r])), walkForwards, walkForwardTrials, holdoutStartMs};

    const cardFiles = cards.slice().sort((a, b) => cmp(a.file, b.file));
    const verified = new Map();
    const refused = [];
    for (const c of cardFiles) {
        const v = verifyCard(c.file, c.text, ctx);
        if (v.ok) {
            verified.set(v.key, v);
        } else {
            refused.push(v);
        }
    }
    const refusedByKey = new Map(refused.filter(r => r.names).map(r => [r.names, r]));

    const result = stats.ledgerStatistics(rows, counts, {seed: stats.DEFAULTS.seed, benchmarkFor: (row) => {
        const v = verified.get(row.trial_id);
        return v && v.kind === 'run' ? v.benchmark : null;
    }});

    const entries = [];
    for (const family of Object.keys(result.families).sort()) {
        const f = result.families[family];
        for (const w of f.walk_forwards) {
            const key = walkForwardCardId(w.family, w.id, w.config12);
            const v = verified.get(key);
            entries.push({id: key, kind: 'walk_forward', family, out_of_sample: OOS_STITCHED,
                walk_forward: {id: w.id, config12: w.config12, status: w.status, folds: w.folds,
                    candidates: w.candidates, flat_folds: w.flat_folds, train: w.train, test: w.test,
                    not_finished: w.not_finished.length, duplicates: w.duplicates.length},
                card: cardStatus(key, verified, refusedByKey), score: v ? scoreSummary(v.scored) : null,
                statistics: {dsr: statSummary(w.dsr), pbo: statSummary(w.pbo), spa: statSummary(w.spa),
                    applies_to: 'this walk-forward (its stitched out-of-sample series)'},
                note: null});
        }
        const plain = rows.filter(r => r.family === family && r.status === 'finished' && !walkForwardTrials.has(
            r.trial_id));
        for (const r of plain) {
            const v = verified.get(r.trial_id);
            // With no family candidate the family's DSR is itself not computed, and its reason is the one to show
            const isCandidate = !f.candidate || f.candidate.trial_id === r.trial_id;
            entries.push({id: r.trial_id, kind: 'run', family, out_of_sample: OOS_DECLARED, run_id: r.run_id,
                param_hash: r.param_hash, repeat_of: r.repeat_of, purpose: r.purpose, from: r.from, to: r.to,
                ledger_trades: r.n_trades, ...(r.halt ? {halt: r.halt} : {}),
                card: cardStatus(r.trial_id, verified, refusedByKey),
                score: v ? scoreSummary(v.scored) : null,
                statistics: {dsr: isCandidate ? statSummary(f.dsr) : {status: 'cannot_compute',
                    reason: 'not_family_candidate', detail: 'the deflated Sharpe ratio is computed for the ' +
                        'family\'s best weekly Sharpe ratio only', value: null, passes: false},
                pbo: statSummary(f.pbo), spa: statSummary(f.spa),
                applies_to: 'the family\'s plain (not walk-forward) trials'},
                note: runNote(r, v)});
        }
    }
    for (const e of entries) e.promotion = promotionDecision(e);
    entries.sort(compareEntries);
    entries.forEach((e, i) => { e.rank = i + 1; });

    const families = Object.keys(result.families).sort().map(family => {
        const f = result.families[family];
        return {family, counts: counts.families[family], candidate: f.candidate ? f.candidate.trial_id : null,
            statistics: {dsr: statSummary(f.dsr), pbo: statSummary(f.pbo), spa: statSummary(f.spa)},
            walk_forwards: f.walk_forwards.length,
            parameter_sets: sets[family].map(s => ({param_hash: s.param_hash, trials: s.trials,
                finished: s.finished, failed: s.failed, abandoned: s.abandoned, amended: s.amended})),
            amended: list.filter(t => t.family === family && t.amended).map(t => ({trial_id: t.trial_id,
                reason: t.purpose}))};
    });
    const o = counts.overall;
    return {
        leaderboard_version: LEADERBOARD_VERSION,
        generated_by: 'npm run eval:leaderboard (docs/eval-leaderboard.md); do not edit by hand',
        promotion_meaning: PROMOTION_MEANING,
        inputs: {
            ledger_files: view.files.map(f => ({file: f.file, records: f.count, head: f.head}))
                .sort((a, b) => cmp(a.file, b.file)),
            cards: cardFiles.map(c => ({file: c.file, sha256: sha256(c.text)})),
            holdout_start: holdoutStart,
        },
        trials: {
            n: o.distinct_configurations, n_definition: 'family, strategy, parameter hash, plain-run window or ' +
                'walk-forward fold layout, and repeat or result evidence',
            distinct_configurations: o.distinct_configurations, new_trials: o.new_trials,
            duplicate_records: o.duplicate_records,
            started: o.started, finished: o.finished, failed: o.failed, abandoned: o.abandoned,
            amended: o.amended || 0, repeats: o.repeats, param_sets: o.param_sets, variants: o.variants,
            walk_forwards: walkForwards.length,
        },
        statistics: {thresholds: stats.THRESHOLDS, dispersion: result.dispersion,
            effective_trials: {value: result.effective_trials.value, used: false}},
        score_floors: {names: SCORE_FLOORS, thresholds: score.DEFAULT_CONFIG,
            score_min_exclusive: SCORE_MIN_EXCLUSIVE},
        promotion_rule: promotionTable(),
        summary: {entries: entries.length, promoted: entries.filter(e => e.promotion.promoted).length,
            scored: entries.filter(e => e.score).length, refused_cards: refused.length},
        entries,
        families,
        refused_cards: refused.map(r => ({file: r.file, reason: r.reason})),
    };
}

/** The note of a single-run row: no R trades, or a card whose random-entry baseline does not apply. */
function runNote(row, verified) {
    const notes = [];
    if (row.n_trades === 0) {
        notes.push('no trades with an R multiple (a benchmark): the profit score and the statistics cannot cover ' +
            'it until issue #163 gives it a weekly series');
    }
    if (verified && verified.randomEntry) {
        notes.push(`random-entry baseline does not apply (${verified.randomEntry.reason_code}): ` +
            `${verified.randomEntry.reason} The random_entry_baseline floor fails`);
    }
    if (row.halt) {
        // Display only (issue #245): the halt is in the finished record, and no score or promotion rule reads it
        notes.push(`halted by the ${row.halt.limit} limit at ${row.halt.at}` + (row.halt.drawdown_pct === null ? '' :
            `, drawdown ${row.halt.drawdown_pct}%`));
    }
    return notes.length ? notes.join('; ') : null;
}

/** Promoted first, then out-of-sample before declared, then score (high first, none last), then id. */
function compareEntries(a, b) {
    const group = (e) => (e.promotion.promoted ? 0 : 2) + (e.kind === 'walk_forward' ? 0 : 1);
    const scoreOf = (e) => (e.score && finite(e.score.value) ? e.score.value : null);
    const ga = group(a);
    const gb = group(b);
    const sa = scoreOf(a);
    const sb = scoreOf(b);
    if (ga !== gb) {
        return ga - gb;
    }
    if (sa === sb) {
        return cmp(a.id, b.id);
    }
    if (sa === null || sb === null) {
        return sa === null ? 1 : -1;
    }
    return sb - sa;
}

// ---------------------------------------------------------------------------------------------------------
// The human-readable file
// ---------------------------------------------------------------------------------------------------------

function statCell(s) {
    if (s.status !== 'ok') {
        return `n/a (${escapeMd(s.reason)})`;
    }
    return `${fix(s.value)} ${s.passes ? 'pass' : 'FAIL'}`;
}

function scoreCell(e) {
    if (!e.score) {
        return `not scored (card ${escapeMd(e.card.status)})`;
    }
    return e.score.value === null ? 'not defined' : fix(e.score.value);
}

function floorsCell(e) {
    if (!e.score) {
        return 'n/a';
    }
    const failedFloors = e.score.floors.filter(f => !f.pass).map(f => escapeMd(f.name));
    return failedFloors.length ? failedFloors.join(', ') : 'none';
}

function whyCell(e) {
    if (e.promotion.promoted) {
        return 'promoted';
    }
    return e.promotion.failed.map(f => escapeMd(f.condition)).join(', ');
}

/** The leaderboard as Markdown. Every piece of text from a committed file is escaped. */
function renderMarkdown(board) {
    const t = board.trials;
    const lines = [
        '# Leaderboard', '',
        '<!-- Generated by npm run eval:leaderboard from the committed trial ledger and score cards. Do not edit: ' +
        'the check test fails on any difference. -->', '',
        `Generated by \`npm run eval:leaderboard\` from committed inputs only. Do not edit this file or ` +
        '`leaderboard.json` by hand: a unit test regenerates both and fails on any difference. How to read it and ' +
        'how to add a result: [docs/eval-leaderboard.md](../../docs/eval-leaderboard.md).', '',
        `**Promoted: ${board.summary.promoted} of ${board.summary.entries} entries.** ${board.promotion_meaning}`, '',
        '## Trials counted', '',
        `N = ${t.n} (${t.n_definition}).`,
        `${t.new_trials} raw records, ${t.duplicate_records} duplicate records.`, '',
        `Started ${t.started}: finished ${t.finished}, failed ${t.failed}, ` +
        `abandoned ${t.abandoned}, amended ${t.amended}.`,
        `Repeats ${t.repeats}; parameter sets ${t.param_sets}; ` +
        `variants ${t.variants}; walk-forwards ${t.walk_forwards}.`, '',
        '| Ledger file | Records | Head (sha256 of the last line) |', '|---|---|---|',
    ];
    for (const f of board.inputs.ledger_files) {
        lines.push(`| ${escapeMd(f.file)} | ${f.records} | ${escapeMd(f.head)} |`);
    }
    lines.push('', `Score cards read: ${board.inputs.cards.length}; refused: ${board.refused_cards.length}. ` +
        `Holdout start (never read): ${escapeMd(board.inputs.holdout_start)}.`, '');

    const th = board.statistics.thresholds;
    lines.push('## Out-of-sample entries (walk-forwards)', '',
        'Scored on the stitched test windows. The statistics are the walk-forward\'s own: DSR of the stitched ' +
        `series, PBO over the candidates' last-fold training windows, SPA against random entry. Thresholds: DSR >= ` +
        `${th.dsr_min}, PBO <= ${th.pbo_max}, SPA p <= ${th.spa_p_max}.`, '',
        '| Rank | Entry | Family | Walk-forward | Status | Flat folds | Score (R) | Trades | Floors failed | DSR | ' +
        'PBO | SPA p | Promoted | Not promoted because |',
        '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
    const wfs = board.entries.filter(e => e.kind === 'walk_forward');
    for (const e of wfs) {
        const w = e.walk_forward;
        lines.push(`| ${e.rank} | ${escapeMd(e.id)} | ${escapeMd(e.family)} | ${escapeMd(w.id)} config ` +
            `${escapeMd(w.config12)} | ${escapeMd(w.status)} | ${w.flat_folds.length ? w.flat_folds.join(', ') :
                'none'} | ${scoreCell(e)} | ${e.score ? e.score.trades : 'n/a'} | ${floorsCell(e)} | ` +
            `${statCell(e.statistics.dsr)} | ${statCell(e.statistics.pbo)} | ${statCell(e.statistics.spa)} | ` +
            `${e.promotion.promoted ? 'yes' : 'no'} | ${whyCell(e)} |`);
    }
    if (!wfs.length) {
        lines.push('| | none | | | | | | | | | | | | |');
    }

    lines.push('', '## Single runs (out-of-sample declared, not proven: never promoted)', '',
        'A single run\'s out-of-sample periods are the caller\'s word, so these rows rank but are never promoted. ' +
        'PBO and SPA are the family\'s (its plain trials); DSR is computed for the family\'s best weekly Sharpe ' +
        'ratio only.', '',
        '| Rank | Entry | Family | Run | Repeat of | Ledger trades | Score (R) | Floors failed | DSR | PBO | SPA p | ' +
        'Purpose | Note |',
        '|---|---|---|---|---|---|---|---|---|---|---|---|---|');
    const runs = board.entries.filter(e => e.kind === 'run');
    for (const e of runs) {
        lines.push(`| ${e.rank} | ${escapeMd(e.id)} | ${escapeMd(e.family)} | ${escapeMd(e.run_id)} | ` +
            `${e.repeat_of ? escapeMd(e.repeat_of) : ''} | ${e.ledger_trades === null ? 'n/a' : e.ledger_trades} | ` +
            `${scoreCell(e)} | ${floorsCell(e)} | ${statCell(e.statistics.dsr)} | ${statCell(e.statistics.pbo)} | ` +
            `${statCell(e.statistics.spa)} | ${escapeMd(e.purpose)} | ${escapeMd(e.note)} |`);
    }
    if (!runs.length) {
        lines.push('| | none | | | | | | | | | | | |');
    }

    lines.push('', '## Families', '',
        '| Family | Started | Finished | Failed | Abandoned | Amended | Repeats | Raw records | ' +
        'Distinct configurations | Duplicate records | Parameter sets | Walk-forwards | DSR | PBO | SPA p | ' +
        'Duplicate candidate records |',
        '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
    for (const f of board.families) {
        const c = f.counts;
        lines.push(`| ${escapeMd(f.family)} | ${c.started} | ${c.finished} | ${c.failed} | ${c.abandoned} | ` +
            `${c.amended || 0} | ${c.repeats} | ${c.new_trials} | ${c.distinct_configurations} | ` +
            `${c.duplicate_records} | ${c.param_sets} | ${f.walk_forwards} | ${statCell(f.statistics.dsr)} | ` +
            `${statCell(f.statistics.pbo)} | ${statCell(f.statistics.spa)} | ` +
            `${f.statistics.pbo.duplicate_records ?? 'n/a'} |`);
    }
    const amended = [].concat(...board.families.map(f => f.amended.map(a => Object.assign({family: f.family}, a))));
    lines.push('', '## Amended trials (no metrics)', '');
    if (amended.length) {
        lines.push('| Trial | Family | Reason |', '|---|---|---|');
        for (const a of amended) {
            lines.push(`| ${escapeMd(a.trial_id)} | ${escapeMd(a.family)} | ${escapeMd(a.reason)} |`);
        }
    } else {
        lines.push('None.');
    }
    lines.push('', '## Refused score cards', '');
    if (board.refused_cards.length) {
        lines.push('| File | Reason |', '|---|---|');
        for (const r of board.refused_cards) lines.push(`| ${escapeMd(r.file)} | ${escapeMd(r.reason)} |`);
    } else {
        lines.push('None.');
    }
    lines.push('', '## The promotion rule', '', '| Condition | Needs |', '|---|---|');
    for (const p of board.promotion_rule) lines.push(`| ${escapeMd(p.condition)} | ${escapeMd(p.needs)} |`);
    lines.push('', '## What this file cannot tell you', '',
        '- Whether a strategy is profitable. Only the go/no-go run on the locked holdout says that.',
        '- Anything about trials that never reached the committed ledger.',
        '- Whether a card\'s writer checks were honest: run folders are not committed, so those checks are trusted ' +
        '(the trades\' R values are re-checked against the ledger; the random-entry 95th percentile is not ' +
        'recomputed).',
        '- Whether a card\'s trade times are the run\'s: the ledger\'s R hash binds the R values and their exit-time ' +
        'order, not the times, so the weekly blocks and the out-of-sample split rest on the card writer.',
        '- Whether a single run\'s declared out-of-sample periods were really unseen.',
        '- Whether ledger lines or files were removed after they were committed: this file is regenerated from the ' +
        'committed ledger, so it cannot see them. The control is npm run eval:trials -- --against origin/master on ' +
        'every PR that touches eval/.',
        '- Whether PBO and SPA count every comparable try: they are scoped by the family label the writer chooses ' +
        '(and SPA by the same weeks), so splitting families shrinks their model sets. Only the deflated Sharpe ' +
        'ratio uses the ledger-wide N. Issue #191.', '');
    return lines.join('\n');
}

module.exports = {
    buildLeaderboard, renderMarkdown, promotionDecision, promotionTable, verifyCard, compareEntries, escapeMd,
    stableStringify, canonical, sortKeys, cardHash, cmp, walkForwardCardId, CardRefused,
    LEADERBOARD_VERSION, CARD_VERSION, CARD_NAME_RE, SCORE_FLOORS, SCORE_MIN_EXCLUSIVE, REQUIRED_WRITER_CHECKS,
    WF_REQUIRED_WRITER_CHECKS, runNote,
    PROMOTION_MEANING, OOS_STITCHED, OOS_DECLARED,
};
