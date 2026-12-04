/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The leaderboard and the promotion rule (issue #86, docs/eval-leaderboard.md): cards bound to the ledger, every trial
 * counted, the same scoring for every entry, the promotion rule failing closed on every input, escaping, determinism,
 * and the command that checks determinism and ledger counts.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const trials = require('../src/backtest/trials');
const score = require('../src/backtest/score');
const stats = require('../src/backtest/overfitting');
const lb = require('../src/backtest/leaderboard');
const sc = require('../src/backtest/scorecard');
const cli = require('../scripts/eval/leaderboard');
const fx = require('./fixtures/leaderboard');

const HOLDOUT_MS = Date.parse('2025-12-01T00:00:00.000Z');

let root;
let counter = 0;

beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaderboard-'));
});

afterAll(() => {
    fs.rmSync(root, {recursive: true, force: true});
});

function fresh(options) {
    counter++;
    const dir = path.join(root, `case-${counter}`);
    fs.mkdirSync(dir, {recursive: true});
    const built = fx.buildLedger(dir, options);
    return Object.assign({dir}, built, {rows: fx.rowsByRun(built.trialsDir)});
}

let shared = null;

/** One ledger for the tests that only read it (building one costs time under coverage). */
function sharedLedger() {
    if (!shared) shared = fresh();
    return Object.assign({}, shared);
}

function runCard(f, overrides = {}) {
    const row = f.rows.get('run-a');
    const row2 = f.rows.get('run-a2');
    const baselines = overrides.baselines || fx.baselinesFor(row, f.trades.a);
    const sha = fx.sha256(JSON.stringify(baselines));
    return sc.buildRunCard({scoreDoc: fx.scoreDocFor(row, row2, sha, overrides.checks), row,
        trades: overrides.trades || f.trades.a, row2, trades2: f.trades.a2, baselines, baselinesSha256: sha});
}

function wfCard(f) {
    const view = trials.loadLedgers(f.trialsDir);
    const wf = require('../src/backtest/walkforward-trials').groupWalkForwards(
        trials.summaryTable(trials.buildTrials(view)))[0];
    const tests = wf.rows.filter(r => r.walk_forward.role === 'test');
    return sc.buildWalkForwardCard({wf, folds: tests.map(row => ({fold: row.walk_forward.fold, row,
        trades: row.run_id === 'f01-test-c01' ? f.trades.t1 : f.trades.t2}))});
}

const asFile = (card) => ({file: sc.cardFileName(card), text: JSON.stringify(lb.sortKeys(card), null, 2) + '\n'});

function board(f, cards) {
    return lb.buildLeaderboard({view: trials.loadLedgers(f.trialsDir), cards: cards || [],
        holdoutStartMs: HOLDOUT_MS, holdoutStart: '2025-12-01T00:00:00.000Z'});
}

/** Re-seal an edited card, as a careful forger would. */
function reseal(card) {
    const c = JSON.parse(JSON.stringify(card));
    c.card_sha256 = lb.cardHash(c);
    return c;
}

describe('every trial is counted', () => {
    test('totals, families, failed and walk-forward trials all appear; nothing is scored without a card', () => {
        const f = fresh();
        const b = board(f);
        expect(b.trials).toMatchObject({n: 5, distinct_configurations: 5, new_trials: 8, duplicate_records: 3,
            started: 8, finished: 7, failed: 1, abandoned: 0, amended: 0, repeats: 0, walk_forwards: 1});
        expect(lb.renderMarkdown(b)).toContain('8 raw records, 3 duplicate records');
        expect(b.families.find(x => x.family === 'zone-test').statistics.pbo.duplicate_records).toBe(0);
        expect(b.families.map(x => x.family)).toEqual(['wf-test', 'zone-test']);
        expect(b.families.find(x => x.family === 'zone-test').counts).toMatchObject({started: 4, failed: 1});
        // run-a, run-a2, run-c (no R trades) are single-run entries; the walk-forward is one entry
        expect(b.entries.map(e => e.kind).sort()).toEqual(['run', 'run', 'run', 'walk_forward']);
        expect(b.entries.every(e => e.card.status === 'missing' && e.score === null)).toBe(true);
        expect(b.entries.every(e => !e.promotion.promoted)).toBe(true);
        expect(b.entries.find(e => e.run_id === 'run-c').note).toMatch(/no trades with an R multiple/);
        expect(b.inputs.ledger_files).toEqual([expect.objectContaining({file: 'w1.jsonl', records: 16})]);
        expect(b.summary).toEqual({entries: 4, promoted: 0, scored: 0, refused_cards: 0});
    });

    test('a walk-forward shows its status, flat folds and statistics beside it', () => {
        const b = board(sharedLedger());
        const w = b.entries.find(e => e.kind === 'walk_forward');
        expect(w.out_of_sample).toBe(lb.OOS_STITCHED);
        expect(w.walk_forward).toMatchObject({id: 'wf1', status: 'complete', folds: 2, candidates: 1,
            flat_folds: []});
        expect(w.statistics.dsr.status).toBe('cannot_compute');
        expect(w.statistics.pbo.status).toBe('cannot_compute');
        expect(w.statistics.spa.status).toBe('cannot_compute');
        expect(w.id).toBe(lb.walkForwardCardId('wf-test', 'wf1', 'abcdef012345'));
    });

    test('an amended trial is listed with its reason and counted', () => {
        const f = fresh();
        const amendCli = require('../scripts/eval/amend');
        const entries = path.join(f.dir, 'amend.json');
        fs.writeFileSync(entries, JSON.stringify([{family: 'zone-test', config_hash_unknown: 'lost',
            commit_unknown: 'lost', param_hash_unknown: 'lost', reason: 'run | outside <b>the</b> ledger',
            added_by: 'test', source: 'issue 86'}]));
        amendCli.run(['--file', entries, '--writer', 'amend-x', '--dir', f.trialsDir], () => {});
        const b = board(f);
        expect(b.trials.amended).toBe(1);
        expect(b.trials.n).toBe(6);
        const fam = b.families.find(x => x.family === 'zone-test');
        expect(fam.amended).toEqual([expect.objectContaining({reason: 'run | outside <b>the</b> ledger'})]);
        const md = lb.renderMarkdown(b);
        expect(md).toContain('run \\| outside &lt;b&gt;the&lt;/b&gt; ledger');
    });

    test('a family with no candidate shows the family\'s own reason on its rows', () => {
        const f = fresh();
        fx.writeTrial(f.trialsDir, {i: 40, family: 'v05-bench', key: 'b', runId: 'run-bench', writer: 'w9',
            from: fx.FROM, to: fx.TO, trades: []});
        const e = board(f).entries.find(x => x.run_id === 'run-bench');
        expect(e.statistics.dsr).toMatchObject({status: 'cannot_compute', reason: 'no_r_trades'});
        const other = board(f).entries.find(x => x.run_id === 'run-a2');
        expect(other.statistics.dsr.reason).toBe('not_family_candidate');
    });

    test('a ledger that does not verify stops the build', () => {
        expect(() => lb.buildLeaderboard({view: {ok: false, error: 'broken'}, cards: []})).toThrow(/does not verify/);
        expect(() => lb.buildLeaderboard({view: null, cards: []})).toThrow(/missing/);
    });
});

describe('score cards', () => {
    test('a run card verifies and is scored with the profit score itself', () => {
        const f = sharedLedger();
        const card = runCard(f);
        const b = board(f, [asFile(card)]);
        const e = b.entries.find(x => x.run_id === 'run-a');
        expect(e.card).toEqual({status: 'verified', file: `${card.trial_id}.json`});
        const direct = score.scoreRun({trades: f.trades.a, outOfSample: [{from_ms: Date.parse(fx.FROM),
            to_ms: Date.parse(fx.TO)}]});
        expect(e.score.value).toBe(direct.score);
        expect(e.score.checks_failed).toEqual([]);
        expect(e.score.floors.map(x => x.name)).toEqual(lb.SCORE_FLOORS);
        expect(e.out_of_sample).toBe(lb.OOS_DECLARED);
        expect(e.promotion.promoted).toBe(false);
        expect(e.promotion.failed.map(x => x.condition)).toContain('out_of_sample');
        // The card's random-entry weekly series feeds the family's SPA test (only one of the family's sets has it)
        expect(e.statistics.spa.status).toBe('cannot_compute');
        // The scored run ranks above the unscored ones of its kind
        const runs = b.entries.filter(x => x.kind === 'run');
        expect(runs[0].run_id).toBe('run-a');
    });

    test('a failed writer check, or a missing one, fails the inputs without refusing the card', () => {
        const f = sharedLedger();
        const checks = lb.REQUIRED_WRITER_CHECKS.filter(n => n !== 'bars_loaded').map(name => ({name, ok: true}))
            .concat([{name: 'metrics_readable', ok: false}]);
        const e = board(f, [asFile(runCard(f, {checks}))]).entries.find(x => x.run_id === 'run-a');
        expect(e.card.status).toBe('verified');
        expect(e.score.checks_failed).toEqual(['writer_bars_loaded', 'writer_metrics_readable']);
    });

    test('a walk-forward card verifies; its cost and baseline floors fail until that tooling exists', () => {
        const f = sharedLedger();
        const card = wfCard(f);
        const e = board(f, [asFile(card)]).entries.find(x => x.kind === 'walk_forward');
        expect(e.card.status).toBe('verified');
        expect(e.score.trades).toBe(60);
        const failed = e.score.floors.filter(x => !x.pass).map(x => x.name);
        expect(failed).toEqual(expect.arrayContaining(['costs_doubled', 'random_entry_baseline']));
        expect(e.promotion.promoted).toBe(false);
    });

    const refusals = [
        ['a hand-edited card (hash no longer matches)', (f) => {
            const c = runCard(f);
            c.trades[0][2] = 9;
            return asFile(c);
        }, /edited by hand/],
        ['an edited card re-sealed (trades no longer match the ledger)', (f) => {
            const c = runCard(f);
            c.trades[0][2] = 9;
            return asFile(reseal(c));
        }, /do not match the ledger/],
        ['a dropped trade', (f) => {
            const c = runCard(f);
            c.trades.pop();
            return asFile(reseal(c));
        }, /do not match the ledger/],
        ['a card under another trial\'s name', (f) => {
            const c = runCard(f);
            return {file: `${f.rows.get('run-a2').trial_id}.json`, text: asFile(c).text};
        }, /named after its trial id/],
        ['a card for a trial the ledger does not hold', (f) => {
            const c = runCard(f);
            c.trial_id = 'tr_0000000000000000';
            return asFile(reseal(c));
        }, /not in the ledger/],
        ['a card for a failed trial', (f) => {
            const c = runCard(f);
            c.trial_id = f.rowsAll.find(r => r.status === 'failed').trial_id;
            return asFile(reseal(c));
        }, /not finished/],
        ['a card for a walk-forward window', (f) => {
            const c = runCard(f);
            c.trial_id = f.rows.get('f01-test-c01').trial_id;
            return asFile(reseal(c));
        }, /walk-forward window/],
        ['another run id', (f) => {
            const c = runCard(f);
            c.run_id = 'run-x';
            return asFile(reseal(c));
        }, /run id or family/],
        ['baselines from another run', (f) => {
            const c = runCard(f);
            c.baselines.ledger_sha256 = 'f'.repeat(64);
            return asFile(reseal(c));
        }, /baselines were not made from this run/],
        ['random_entry_applies missing (a card from before issue #175)', (f) => {
            const c = runCard(f);
            delete c.baselines.random_entry_applies;
            return asFile(reseal(c));
        }, /random_entry_applies is not true or false/],
        ['random entry said not to apply, yet figures carried', (f) => {
            const c = runCard(f);
            Object.assign(c.baselines, {random_entry_applies: false, random_entry_reason_code: 'no_r_trades',
                random_entry_reason: 'x', weekly_mean_r: null, random_entry_p95_ci95: null, seeds_count: null,
                master_seed: null});
            return asFile(reseal(c));
        }, /does not agree with the random-entry figures/],
        ['random entry said not to apply, with no reason', (f) => {
            const c = runCard(f);
            Object.assign(c.baselines, {random_entry_applies: false, random_entry_reason_code: null,
                random_entry_reason: null, weekly_mean_r: null, random_entry_p95: null, random_entry_p95_ci95: null,
                seeds_count: null, master_seed: null});
            return asFile(reseal(c));
        }, /does not agree with the random-entry figures/],
        ['random entry said not to apply, with a code but no reason', (f) => {
            const c = runCard(f);
            Object.assign(c.baselines, {random_entry_applies: false, random_entry_reason_code: 'no_r_trades',
                random_entry_reason: null, weekly_mean_r: null, random_entry_p95: null, random_entry_p95_ci95: null,
                seeds_count: null, master_seed: null});
            return asFile(reseal(c));
        }, /does not agree with the random-entry figures/],
        ['random entry said to apply, with a reason it does not', (f) => {
            const c = runCard(f);
            c.baselines.random_entry_reason = 'x';
            return asFile(reseal(c));
        }, /does not agree with the random-entry figures/],
        ['random entry said to apply, with a reason code', (f) => {
            const c = runCard(f);
            c.baselines.random_entry_reason_code = 'no_r_trades';
            return asFile(reseal(c));
        }, /does not agree with the random-entry figures/],
        ['a doubled-cost run that is the run itself', (f) => {
            const c = runCard(f);
            c.costs2x = {trial_id: c.trial_id, run_id: c.run_id, trades: c.trades};
            return asFile(reseal(c));
        }, /is the scored trial itself/],
        ['a doubled-cost trial not in the ledger', (f) => {
            const c = runCard(f);
            c.costs2x.trial_id = 'tr_0000000000000000';
            return asFile(reseal(c));
        }, /not a finished trial/],
        ['a doubled-cost card with no trial', (f) => {
            const c = runCard(f);
            c.costs2x = null;
            return asFile(reseal(c));
        }, /costs2x does not name a trial/],
        ['malformed trades', (f) => {
            const c = runCard(f);
            c.trades[0] = [1, 'x', 2];
            return asFile(reseal(c));
        }, /not \[entry_ms, exit_ms, r_multiple\]/],
        ['trades that are not a list', (f) => {
            const c = runCard(f);
            c.trades = {};
            return asFile(reseal(c));
        }, /not a list of trades/],
        ['no out-of-sample period', (f) => {
            const c = runCard(f);
            c.out_of_sample = [];
            return asFile(reseal(c));
        }, /non-empty list of periods/],
        ['a malformed period', (f) => {
            const c = runCard(f);
            c.out_of_sample = [{from: '2020-01-06', to: fx.TO}];
            return asFile(reseal(c));
        }, /ISO UTC form/],
        ['an inverted period', (f) => {
            const c = runCard(f);
            c.out_of_sample = [{from: fx.TO, to: fx.FROM}];
            return asFile(reseal(c));
        }, /ends before it starts/],
        ['a malformed weekly benchmark', (f) => {
            const c = runCard(f);
            c.baselines.weekly_mean_r = {week_start: '2020-01-06', values: ['x']};
            return asFile(reseal(c));
        }, /weekly_mean_r is malformed/],
        ['malformed writer checks', (f) => {
            const c = runCard(f);
            c.writer_checks = [{name: 1}];
            return asFile(reseal(c));
        }, /writer_checks/],
        ['an unknown kind', (f) => {
            const c = runCard(f);
            c.kind = 'other';
            return asFile(reseal(c));
        }, /unknown kind/],
        ['another card version', (f) => {
            const c = runCard(f);
            c.card_version = 2;
            return asFile(reseal(c));
        }, /card_version/],
        ['not JSON', (f) => ({file: `${f.rows.get('run-a').trial_id}.json`, text: '{'}), /not valid JSON/],
        ['a JSON array', (f) => ({file: `${f.rows.get('run-a').trial_id}.json`, text: '[]'}), /not a JSON object/],
        ['a file name that is not a card name', () => ({file: '../x.json', text: '{}'}), /not a card file name/],
        ['a walk-forward card under another name', (f) => {
            const c = wfCard(f);
            return {file: 'wf_0000000000000000.json', text: asFile(c).text};
        }, /named after its family/],
        ['a walk-forward the ledger does not hold', (f) => {
            const c = wfCard(f);
            c.walk_forward_id = 'wf9';
            const s = reseal(c);
            return {file: `${lb.walkForwardCardId(s.family, 'wf9', s.config12)}.json`, text: asFile(s).text};
        }, /not in the ledger/],
        ['a walk-forward card missing a fold', (f) => {
            const c = wfCard(f);
            c.folds.pop();
            return asFile(reseal(c));
        }, /has 1 fold\(s\); the ledger has 2/],
        ['a walk-forward card that names a fold twice', (f) => {
            const c = wfCard(f);
            c.folds[1] = c.folds[0];
            return asFile(reseal(c));
        }, /does not name a test trial/],
        ['a walk-forward fold with other trades', (f) => {
            const c = wfCard(f);
            c.folds[0].trades[0][2] = 5;
            return asFile(reseal(c));
        }, /trades of fold 1 do not match/],
        ['a walk-forward card with no folds list', (f) => {
            const c = wfCard(f);
            c.folds = null;
            return asFile(reseal(c));
        }, /has 0 fold/],
    ];

    test.each(refusals)('refused: %s, listed with its reason, never dropped', (label, make, reason) => {
        const f = sharedLedger();
        f.rowsAll = trials.summaryTable(trials.buildTrials(trials.loadLedgers(f.trialsDir)));
        const file = make(f);
        const b = board(f, [file]);
        expect(b.refused_cards).toEqual([{file: file.file, reason: expect.stringMatching(reason)}]);
        expect(b.summary.refused_cards).toBe(1);
        expect(b.entries.some(e => e.card.status === 'verified')).toBe(false);
        const named = b.entries.find(e => `${e.id}.json` === file.file);
        if (named) expect(named.card).toMatchObject({status: 'refused', file: file.file});
        expect(b.entries.every(e => !e.promotion.promoted)).toBe(true);
        expect(lb.renderMarkdown(b)).toContain('## Refused score cards');
    });

    test('a card for a trial with no R hash is refused', () => {
        const f = sharedLedger();
        const row = Object.assign({}, f.rows.get('run-a'), {r_sha256: null});
        expect(() => lb.verifyCard('x', '', {})).not.toThrow();
        const ctx = {trialsById: new Map(), rowsById: new Map([[row.trial_id, row]]), walkForwards: [],
            walkForwardTrials: new Set(), holdoutStartMs: HOLDOUT_MS};
        const list = trials.buildTrials(trials.loadLedgers(f.trialsDir));
        for (const t of list) ctx.trialsById.set(t.trial_id, t);
        for (const r of trials.summaryTable(list)) if (!ctx.rowsById.has(r.trial_id)) ctx.rowsById.set(r.trial_id, r);
        const v = lb.verifyCard(asFile(runCard(f)).file, asFile(runCard(f)).text, ctx);
        expect(v).toMatchObject({ok: false, reason: expect.stringMatching(/no R hash/)});
    });

    test('a walk-forward that is not complete is not scored from a card', () => {
        const f = sharedLedger();
        const card = wfCard(f);
        const list = trials.buildTrials(trials.loadLedgers(f.trialsDir));
        const rows = trials.summaryTable(list);
        const wfs = require('../src/backtest/walkforward-trials').groupWalkForwards(rows);
        wfs[0].status = 'incomplete';
        const ctx = {trialsById: new Map(list.map(t => [t.trial_id, t])), rowsById: new Map(rows.map(r =>
            [r.trial_id, r])), walkForwards: wfs, walkForwardTrials: new Set(), holdoutStartMs: HOLDOUT_MS};
        expect(lb.verifyCard(asFile(card).file, asFile(card).text, ctx)).toMatchObject({ok: false,
            reason: expect.stringMatching(/incomplete/)});
        wfs[0].status = 'complete';
        wfs[0].rows = wfs[0].rows.map(r => (r.walk_forward.role === 'train' && r.walk_forward.fold === 1 ?
            Object.assign({}, r, {to: '2021-02-01T08:00:00.000Z'}) : r));
        expect(lb.verifyCard(asFile(card).file, asFile(card).text, ctx)).toMatchObject({ok: false,
            reason: expect.stringMatching(/test windows/)});
    });

    test('the holdout and the run window are re-derived, not taken from the card', () => {
        const f = sharedLedger();
        const e = lb.buildLeaderboard({view: trials.loadLedgers(f.trialsDir), cards: [asFile(runCard(f)),
            asFile(wfCard(f))], holdoutStartMs: Date.parse('2020-06-01T00:00:00.000Z'), holdoutStart: 'x'}).entries;
        expect(e.find(x => x.run_id === 'run-a').score.checks_failed).toEqual(expect.arrayContaining([
            'holdout_untouched', 'costs2x_holdout_untouched']));
        expect(e.find(x => x.kind === 'walk_forward').score.checks_failed).toEqual(['holdout_untouched']);
        const c = runCard(f);
        c.out_of_sample = [{from: '2019-01-07T00:00:00.000Z', to: fx.TO}];
        const e2 = board(f, [asFile(reseal(c))]).entries.find(x => x.run_id === 'run-a');
        expect(e2.score.checks_failed).toEqual(expect.arrayContaining(['out_of_sample_inside_run',
            'costs2x_out_of_sample_inside_run']));
    });

    test('a doubled-cost run that is not the run at twice the costs fails a re-derived check', () => {
        const f = sharedLedger();
        const row = f.rows.get('run-a');
        const card = runCard(f);
        // Point the doubled-cost slot at the no-R-trades run: a finished trial, but another config
        const rowC = f.rows.get('run-c');
        card.costs2x = {trial_id: rowC.trial_id, run_id: rowC.run_id, trades: []};
        const e = board(f, [asFile(reseal(card))]).entries.find(x => x.id === row.trial_id);
        expect(e.score.checks_failed).toContain('costs_doubled_config_rederived');
    });
});

describe('more card cases', () => {
    test('a card without a weekly random-entry series verifies; the family SPA test then names it missing', () => {
        const f = sharedLedger();
        const baselines = fx.baselinesFor(f.rows.get('run-a'), f.trades.a);
        baselines.random_entry.weekly_mean_r = null;
        delete baselines.random_entry.expectancy_r.distribution.p95_ci95;
        const e = board(f, [asFile(runCard(f, {baselines}))]).entries.find(x => x.run_id === 'run-a');
        expect(e.card.status).toBe('verified');
        expect(e.statistics.spa).toMatchObject({status: 'cannot_compute', reason: 'random_entry_series_missing'});
    });

    test('a card from a run with no R trades (baselines.json without a random entry) verifies and fails ' +
        'the random-entry floor with the reason', () => {
        const f = sharedLedger();
        const row = f.rows.get('run-c');
        const row2 = f.rows.get('run-a2');
        const baselines = fx.noRBaselinesFor(row, []);
        expect(baselines.buy_and_hold).toBeUndefined();
        const sha = fx.sha256(JSON.stringify(baselines));
        const scoreDoc = fx.scoreDocFor(row, row2, sha);
        scoreDoc.sample.periods = [{from: row.from, to: row.to}];
        const card = sc.buildRunCard({scoreDoc, row, trades: [], row2, trades2: f.trades.a2, baselines,
            baselinesSha256: sha});
        expect(card.baselines).toMatchObject({random_entry_applies: false, random_entry_reason_code: 'no_trades',
            random_entry_reason: baselines.random_entry_reason, random_entry_p95: null, random_entry_p95_ci95: null,
            seeds_count: null, master_seed: null, weekly_mean_r: null, strategy_expectancy_r: null});
        const b = board(f, [asFile(card)]);
        expect(b.refused_cards).toEqual([]);
        const e = b.entries.find(x => x.run_id === 'run-c');
        expect(e.card.status).toBe('verified');
        expect(e.score.floors.find(x => x.name === 'random_entry_baseline').pass).toBe(false);
        expect(e.note).toMatch(/^no trades with an R multiple .*; random-entry baseline does not apply \(no_trades\)/);
        expect(e.promotion.promoted).toBe(false);
        expect(e.promotion.failed.map(x => x.condition)).toContain('floor_random_entry_baseline');
    });

    test('a run card whose random entry does not apply names it in the row note', () => {
        const f = sharedLedger();
        const base = fx.noRBaselinesFor(f.rows.get('run-a'), f.trades.a);
        const e = board(f, [asFile(runCard(f, {baselines: base}))]).entries.find(x => x.run_id === 'run-a');
        expect(e.card.status).toBe('verified');
        expect(e.note).toMatch(/^random-entry baseline does not apply \(no_r_trades\): The run took no trade/);
        expect(e.score.floors.find(x => x.name === 'random_entry_baseline').pass).toBe(false);
    });

    test('an unexpected error while verifying is not swallowed as a refusal', () => {
        const f = sharedLedger();
        const file = asFile(runCard(f));
        expect(() => lb.verifyCard(file.file, file.text, {})).toThrow(TypeError);
    });

    test('code-point order, never locale order', () => {
        expect(['b', 'B', 'a', 'a'].sort(lb.cmp)).toEqual(['B', 'a', 'a', 'b']);
    });
});

describe('rendering every kind of row', () => {
    test('an empty ledger renders empty tables', () => {
        const dir = path.join(root, 'empty');
        fs.mkdirSync(dir);
        const b = lb.buildLeaderboard({view: trials.loadLedgers(dir), cards: [], holdoutStartMs: HOLDOUT_MS,
            holdoutStart: '2025-12-01T00:00:00.000Z'});
        expect(b.summary).toEqual({entries: 0, promoted: 0, scored: 0, refused_cards: 0});
        const md = lb.renderMarkdown(b);
        expect(md).toContain('| | none | | | | | | | | | | | | |');
        expect(md).toContain('| | none | | | | | | | | | | | |');
        expect(md).toContain('## Amended trials (no metrics)\n\nNone.');
        expect(md).toContain('- Whether a card\'s trade times are the run\'s: the ledger\'s R hash binds the R ' +
            'values and their exit-time order, not the times, so the weekly blocks and the out-of-sample split rest ' +
            'on the card writer.');
        expect(md).toContain('The control is npm run eval:trials -- --against origin/master on every PR');
        expect(md).toContain('Only the deflated Sharpe ratio uses the ledger-wide N. Issue #191.');
    });

    test('a promoted row, a repeat, a run with no metrics and an undefined score each render', () => {
        const f = sharedLedger();
        const b = board(f, [asFile(runCard(f)), asFile(wfCard(f))]);
        const wf = b.entries.find(e => e.kind === 'walk_forward');
        wf.promotion = {promoted: true, failed: []};
        wf.statistics.dsr = {status: 'ok', value: 0.97, passes: true};
        wf.statistics.pbo = {status: 'ok', value: 0.3, passes: false};
        wf.score.floors.forEach((x) => { x.pass = true; });
        const run = b.entries.find(e => e.run_id === 'run-a');
        run.repeat_of = 'tr_00000000000000aa';
        run.score.value = null;
        const other = b.entries.find(e => e.run_id === 'run-a2');
        other.ledger_trades = null;
        const md = lb.renderMarkdown(b);
        expect(md).toMatch(/\| none \| 0\.970 pass \| 0\.300 FAIL \| n\/a \([^)]+\) \| yes \| promoted \|$/m);
        expect(md).toContain('tr\\_00000000000000aa');
        expect(md).toContain('| not defined |');
        expect(md).toMatch(/run\\-a2 \|  \| n\/a \|/);
    });
});

describe('the promotion rule', () => {
    const passing = () => ({
        out_of_sample: lb.OOS_STITCHED,
        walk_forward: {status: 'complete', folds: 3, flat_folds: [1]},
        card: {status: 'verified'},
        score: {value: 0.2, checks_failed: [], floors: lb.SCORE_FLOORS.map(name => ({name, pass: true}))},
        statistics: {dsr: {status: 'ok', value: 0.97}, pbo: {status: 'ok', value: 0.1},
            spa: {status: 'ok', value: 0.01}},
    });

    test('an entry that passes everything is promoted, and the output says what that means', () => {
        const d = lb.promotionDecision(passing());
        expect(d).toEqual({promoted: true, failed: [], meaning: lb.PROMOTION_MEANING});
        expect(d.meaning).toMatch(/not evidence of profit/);
    });

    test('the thresholds are the ones in overfitting.js and score.js, at the boundary', () => {
        const th = stats.THRESHOLDS;
        const at = passing();
        at.statistics = {dsr: {status: 'ok', value: th.dsr_min}, pbo: {status: 'ok', value: th.pbo_max},
            spa: {status: 'ok', value: th.spa_p_max}};
        expect(lb.promotionDecision(at).promoted).toBe(true);
        expect(lb.SCORE_FLOORS).toEqual(score.scoreRun({trades: []}).floors.map(x => x.name));
    });

    const cases = [
        ['out_of_sample', 'a single run', (e) => { e.out_of_sample = lb.OOS_DECLARED; }],
        ['out_of_sample', 'missing', (e) => { delete e.out_of_sample; }],
        ['walk_forward_complete', 'no walk-forward', (e) => { delete e.walk_forward; }],
        ['walk_forward_complete', 'incomplete', (e) => { e.walk_forward.status = 'incomplete'; }],
        ['walk_forward_complete', 'ambiguous', (e) => { e.walk_forward.status = 'ambiguous'; }],
        ['last_fold_traded', 'a flat last fold', (e) => { e.walk_forward.flat_folds = [3]; }],
        ['last_fold_traded', 'no flat-fold list', (e) => { delete e.walk_forward.flat_folds; }],
        ['last_fold_traded', 'no fold count', (e) => { delete e.walk_forward.folds; }],
        ['score_card', 'no card', (e) => { delete e.card; }],
        ['score_card', 'a refused card', (e) => { e.card.status = 'refused'; }],
        ['score_card', 'a missing card', (e) => { e.card.status = 'missing'; }],
        ['inputs_verified', 'a failed check', (e) => { e.score.checks_failed = ['writer_bars_loaded']; }],
        ['inputs_verified', 'no check list', (e) => { delete e.score.checks_failed; }],
        ['inputs_verified', 'no score at all', (e) => { delete e.score; }],
        ['score_above_zero', 'a score of zero', (e) => { e.score.value = 0; }],
        ['score_above_zero', 'a negative score', (e) => { e.score.value = -0.1; }],
        ['score_above_zero', 'no score value', (e) => { e.score.value = null; }],
        ['score_above_zero', 'a score that is not finite', (e) => { e.score.value = Infinity; }],
        ['floor_min_trades', 'no floors list', (e) => { delete e.score.floors; }],
        ['deflated_sharpe', 'missing', (e) => { delete e.statistics.dsr; }],
        ['deflated_sharpe', 'cannot compute', (e) => { e.statistics.dsr = {status: 'cannot_compute',
            reason: 'too_few_weeks'}; }],
        ['deflated_sharpe', 'cannot compute with no reason', (e) => { e.statistics.dsr = {status: 'x'}; }],
        ['deflated_sharpe', 'below 0.95', (e) => { e.statistics.dsr.value = 0.94; }],
        ['deflated_sharpe', 'no value', (e) => { e.statistics.dsr.value = null; }],
        ['backtest_overfitting', 'missing', (e) => { delete e.statistics.pbo; }],
        ['backtest_overfitting', 'cannot compute', (e) => { e.statistics.pbo = {status: 'cannot_compute',
            reason: 'misaligned_weeks'}; }],
        ['backtest_overfitting', 'above 0.25', (e) => { e.statistics.pbo.value = 0.26; }],
        ['spa_random_entry', 'missing', (e) => { delete e.statistics.spa; }],
        ['spa_random_entry', 'cannot compute', (e) => { e.statistics.spa = {status: 'cannot_compute',
            reason: 'random_entry_series_missing'}; }],
        ['spa_random_entry', 'above 0.05', (e) => { e.statistics.spa.value = 0.051; }],
        ['spa_random_entry', 'no statistics at all', (e) => { delete e.statistics; }],
    ];

    test.each(cases)('fails closed on %s: %s', (condition, label, change) => {
        const e = passing();
        change(e);
        const d = lb.promotionDecision(e);
        expect(d.promoted).toBe(false);
        expect(d.failed.map(x => x.condition)).toContain(condition);
    });

    test.each(lb.SCORE_FLOORS)('fails closed on the floor %s, failed or missing', (name) => {
        const failedOne = passing();
        failedOne.score.floors.find(x => x.name === name).pass = false;
        expect(lb.promotionDecision(failedOne).failed).toEqual([{condition: `floor_${name}`, detail: 'failed'}]);
        const missing = passing();
        missing.score.floors = missing.score.floors.filter(x => x.name !== name);
        expect(lb.promotionDecision(missing).failed).toEqual([{condition: `floor_${name}`,
            detail: 'not computed: missing'}]);
    });

    test('no input at all fails every condition', () => {
        for (const e of [undefined, null, {}]) {
            const d = lb.promotionDecision(e);
            expect(d.promoted).toBe(false);
            expect(d.failed.length).toBe(lb.promotionTable().length - 1);   // last_fold_traded is not reached
        }
    });

    test('the promotion table lists every condition the rule checks', () => {
        const names = lb.promotionTable().map(x => x.condition);
        const d = lb.promotionDecision({walk_forward: {status: 'complete', folds: 1, flat_folds: [1]}});
        for (const f of d.failed) expect(names).toContain(f.condition);
        expect(names).toContain('walk_forward_complete');
    });
});

describe('determinism and ordering', () => {
    test('the same inputs give byte-identical files, whatever the order of the card files', () => {
        const f = sharedLedger();
        const cards = [asFile(runCard(f)), asFile(wfCard(f)), {file: 'tr_0000000000000001.json', text: '{}'}];
        const one = board(f, cards);
        const two = board(f, cards.slice().reverse());
        expect(lb.stableStringify(two)).toBe(lb.stableStringify(one));
        expect(lb.renderMarkdown(two)).toBe(lb.renderMarkdown(one));
    });

    test('ranking: promoted first, then out-of-sample, then score, then id', () => {
        const mk = (id, promoted, kind, value) => ({id, kind, promotion: {promoted},
            score: value === undefined ? null : {value}});
        const list = [mk('b', false, 'run', 0.3), mk('a', false, 'run', 0.3), mk('c', false, 'run'),
            mk('d', false, 'walk_forward', -1), mk('e', true, 'walk_forward', 0.1), mk('f', false, 'run', 0.5),
            mk('g', false, 'run', null)];
        expect(list.sort(lb.compareEntries).map(e => e.id)).toEqual(['e', 'd', 'f', 'a', 'b', 'c', 'g']);
    });

    test('canonical JSON sorts keys, rounds to 12 significant digits and drops undefined', () => {
        expect(lb.stableStringify({b: 1 / 3, a: [NaN, -0, 2], c: undefined})).toBe(
            '{\n  "a": [\n    null,\n    0,\n    2\n  ],\n  "b": 0.333333333333\n}\n');
        expect(lb.canonical('x')).toBe('x');
    });
});

describe('escaping free text', () => {
    test('table edges, HTML, links, code spans and line breaks are neutralised', () => {
        const out = lb.escapeMd('a | b\n<script>x</script> [l](http://e) `c` *e* _u_ # h & ~');
        expect(out).not.toMatch(/(^|[^\\])\|/);
        expect(out).not.toMatch(/<|>/);
        expect(out).not.toMatch(/\n/);
        expect(out).toContain('&lt;script&gt;');
        expect(out).toContain('\\[l\\]\\(http\\://e\\)');
        expect(out).toContain('\\`c\\`');
        expect(lb.escapeMd(null)).toBe('');
        expect(lb.escapeMd('x'.repeat(500)).length).toBeLessThan(200);
    });

    test('a hostile purpose cannot add a column or a row to the table', () => {
        const f = fresh({purpose: 'evil | col\n| injected | row |<img src=x onerror=alert(1)>'});
        const md = lb.renderMarkdown(board(f));
        const row = md.split('\n').find(l => l.includes('evil') && l.startsWith('| '));
        const cells = row.replace(/\\\|/g, '').split('|').length;
        const header = md.split('\n').find(l => l.startsWith('| Rank | Entry | Family | Run'));
        expect(cells).toBe(header.split('|').length);
        expect(md).not.toContain('<img');
        expect(md.split('\n').some(l => l.startsWith('| injected'))).toBe(false);
    });
});

describe('the leaderboard command', () => {
    afterEach(() => jest.restoreAllMocks());

    function setup() {
        const f = fresh();
        const dirs = {trialsDir: f.trialsDir, cardsDir: path.join(f.dir, 'cards'), evalDir: path.join(f.dir, 'eval'),
            outDir: path.join(f.dir, 'out')};
        fs.mkdirSync(dirs.evalDir);
        fs.writeFileSync(path.join(dirs.evalDir, 'holdout.json'), JSON.stringify({holdoutStart:
            '2025-12-01T00:00:00.000Z', holdoutEnd: null, frozenAt: '2026-12-02'}));
        fs.mkdirSync(dirs.cardsDir);
        sc.writeCard(dirs.cardsDir, runCard(f));
        return dirs;
    }

    test('a good ledger passes --check without writing files', () => {
        const dirs = setup();
        const message = 'The leaderboard generates deterministically and counts every ledger record.';
        expect(cli.check(dirs)).toEqual({ok: true, problems: [], message});
        const out = jest.fn();
        expect(cli.run(['--check'], out, dirs)).toBe(0);
        expect(out).toHaveBeenCalledWith(message);
        expect(fs.existsSync(dirs.outDir)).toBe(false);
    });

    test('different generated bytes fail --check', () => {
        const dirs = setup();
        const first = cli.generate(dirs);
        jest.spyOn(cli, 'generate').mockReturnValueOnce(first)
            .mockReturnValueOnce({...first, json: first.json + ' ', markdown: first.markdown + ' '});
        const out = jest.fn();
        expect(cli.run(['--check'], out, dirs)).toBe(1);
        expect(out).toHaveBeenCalledWith(expect.stringContaining('leaderboard.json differs'));
        expect(out).toHaveBeenCalledWith(expect.stringContaining('leaderboard.md differs'));
        expect(fs.existsSync(dirs.outDir)).toBe(false);
    });

    test.each(['started', 'per-file'])('an uncounted record fails the %s count check', (count) => {
        const dirs = setup();
        const generated = cli.generate(dirs);
        const {board} = generated;
        if (count === 'started') board.trials.started--;
        else board.inputs.ledger_files[0].records--;
        jest.spyOn(cli, 'generate').mockReturnValue(generated);
        expect(cli.check(dirs)).toMatchObject({ok: false, problems: [
            expect.stringMatching(count === 'started' ? /started records, counted/ : /ledger records, counted/),
        ]});
    });

    test('a generation error fails --check', () => {
        const dirs = setup();
        const out = jest.fn();
        jest.spyOn(cli, 'generate').mockImplementation(() => { throw new Error('invalid ledger'); });
        expect(cli.run(['--check'], out, dirs)).toBe(1);
        expect(out).toHaveBeenCalledWith(expect.stringContaining('invalid ledger'));
    });

    test('--out writes both files to the requested folder', () => {
        const dirs = setup();
        const custom = path.join(dirs.outDir, 'artifact');
        const {json, markdown} = cli.generate(dirs);
        const out = jest.fn();
        expect(cli.run(['--out', custom], out, dirs)).toBe(0);
        expect(fs.readFileSync(path.join(custom, cli.JSON_FILE), 'utf8')).toBe(json);
        expect(fs.readFileSync(path.join(custom, cli.MD_FILE), 'utf8')).toBe(markdown);
        expect(out).toHaveBeenCalledWith(expect.stringContaining(custom));
        expect(fs.readdirSync(dirs.outDir)).toEqual(['artifact']);
    });

    test('a folder or link among the cards is refused, not followed; a missing cards folder is empty', () => {
        const dirs = setup();
        fs.mkdirSync(path.join(dirs.cardsDir, 'tr_00000000000000ff.json'));
        const b = cli.generate(dirs).board;
        expect(b.refused_cards).toEqual([{file: 'tr_00000000000000ff.json', reason: 'not valid JSON'}]);
        expect(cli.readCards(path.join(dirs.cardsDir, 'nope'))).toEqual([]);
        // A path that is a file, not a folder, is an error, not an empty list
        const cardFile = fs.readdirSync(dirs.cardsDir).find(n => fs.statSync(path.join(dirs.cardsDir, n)).isFile());
        expect(() => cli.readCards(path.join(dirs.cardsDir, cardFile))).toThrow(/ENOTDIR/);
    });

    test('bad arguments are refused', () => {
        expect(() => cli.run(['--nope'])).toThrow(/Unexpected argument/);
        expect(() => cli.run(['--out'])).toThrow(/Usage:.*--out <dir>/);
        expect(() => cli.run(['--out', '--check'])).toThrow(/Usage:/);
    });
});
