/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Tests for amending the trial ledger and for keeping local paths out of it (issue #147, docs/eval-trials.md).
 * Every ledger here is a temporary folder; the committed ledger is only read.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const trials = require('../src/backtest/trials');
const cli = require('../scripts/eval/trials');
const amendCli = require('../scripts/eval/amend');
const {GENESIS_PREV} = require('../src/backtest/holdout');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const hex = (c) => c.repeat(64);
const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);
const CLEAN = {commit: COMMIT_A, dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const at = (minutes) => new Date(T0 + minutes * 60000);
const FINISH = {ledgerSha256: sha256('ledger'), wallSeconds: 1.5, summary: {bars_replayed: 10}, metrics: null};

let root;
let counter = 0;

beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'trials-amend-'));
});

afterAll(() => {
    fs.rmSync(root, {recursive: true, force: true});
});

const freshDir = () => path.join(root, `ledger-${++counter}`);

function input(extra = {}) {
    const config = Object.assign({instrument: 'BTC-PERPETUAL', contextRules: 'spec', sizingMode: 'spec'},
        extra.config || {});
    const params = {contextRules: config.contextRules, sizingMode: config.sizingMode, riskPct: 0.01};
    return Object.assign({
        family: 'v05-tsmom', purpose: 'unit test', runId: 'run-1', config: config,
        configHash: sha256(JSON.stringify(config)), paramHash: sha256(JSON.stringify(params)), params: params,
        instrument: 'BTC-PERPETUAL', venue: 'deribit', from: '2024-01-01T00:00:00.000Z', to: '2024-02-01T00:00:00.000Z',
        timeframes: {HTF: '1D', ITF: 60, LTF: 15}, timeframePreset: 'daily',
        costs: {broker: {slippageTicks: 2}, instrument_spec: null},
        data: {manifest_sha256: sha256('manifest'), files: {'a.csv': sha256('a')}},
    }, extra, {config: config, params: params});
}

const options = (dir, extra = {}) => Object.assign({trialsDir: dir, writer: 'w1', git: CLEAN, time: at(0)}, extra);
const start = (dir, extra, opts) => trials.startTrial(input(extra), options(dir, opts));

function entry(extra = {}) {
    return Object.assign({family: 'v05-tsmom', config_hash: hex('c'), commit: COMMIT_A, param_hash: hex('d'),
        reason: 'run made before the ledger existed', added_by: 'unit test', source: 'example/repo#1'}, extra);
}

const amend = (dir, entries, opts) => amendCli.amendTrials(entries, Object.assign({trialsDir: dir,
    writer: 'amend-w', time: at(10)}, opts));

const file = (dir, writer) => path.join(dir, `${writer}.jsonl`);
const text = (dir, writer = 'amend-w') => fs.readFileSync(file(dir, writer), 'utf8');
const lines = (dir, writer = 'amend-w') => text(dir, writer).split('\n').filter(l => l !== '');
const view = (dir) => trials.loadLedgers(dir);
const list = (dir) => trials.buildTrials(view(dir));
const counts = (dir) => trials.countTrials(list(dir));

test('an amend with only a parameter hash match adds a configuration', () => {
    const dir = freshDir();
    start(dir);
    amend(dir, [entry({param_hash: input().paramHash})]);
    expect(counts(dir).overall.distinct_configurations).toBe(2);
    amend(dir, [entry({config_hash: input().configHash, param_hash: input().paramHash})], {time: at(11)});
    expect(counts(dir).overall.distinct_configurations).toBe(2);
});

describe('an amend collapses across commits only on a run id match (#272)', () => {
    const real = () => input();

    test('a config hash match on another commit raises N by one', () => {
        const dir = freshDir();
        trials.finishTrial(start(dir), FINISH, {time: at(1)});
        expect(counts(dir).overall.distinct_configurations).toBe(1);
        amend(dir, [entry({config_hash: real().configHash, commit: COMMIT_B, param_hash: real().paramHash})]);
        expect(counts(dir).overall.distinct_configurations).toBe(2);
    });

    test('a config hash match on the same commit adds nothing', () => {
        const dir = freshDir();
        trials.finishTrial(start(dir), FINISH, {time: at(1)});
        amend(dir, [entry({config_hash: real().configHash, commit: COMMIT_A, param_hash: real().paramHash})]);
        expect(counts(dir).overall.distinct_configurations).toBe(1);
    });

    test('a config hash match with an unknown commit cannot prove the same commit, so it adds one', () => {
        const dir = freshDir();
        trials.finishTrial(start(dir), FINISH, {time: at(1)});
        amend(dir, [entry({config_hash: real().configHash, commit: undefined, commit_unknown: 'not noted'})]);
        expect(counts(dir).overall.distinct_configurations).toBe(2);
    });

    test('a run id match on another commit adds nothing', () => {
        const dir = freshDir();
        trials.finishTrial(start(dir), FINISH, {time: at(1)});
        amend(dir, [entry({config_hash: hex('9'), commit: COMMIT_B, run_id: 'other-run'})]);
        const all = list(dir);
        expect(trials.countTrials(all).overall.distinct_configurations).toBe(2);
        // a verified ledger refuses an amend that names a recorded run, so the match is set up on the trials
        all[1].started = Object.assign({}, all[1].started, {run_id: all[0].started.run_id});
        expect(trials.countTrials(all).overall.distinct_configurations).toBe(1);
    });
});

test('unmatched amends count separately, including shared and unknown parameter hashes', () => {
    const dir = freshDir();
    const paramHash = input().paramHash;
    start(dir);
    amend(dir, [
        entry({param_hash: paramHash}),
        entry({run_label: 'unmatched one'}),
        entry({run_label: 'unmatched two'}),
        entry({param_hash: undefined, param_hash_unknown: 'lost', run_label: 'unknown one'}),
        entry({param_hash: undefined, param_hash_unknown: 'lost', run_label: 'unknown two'}),
    ]);
    expect(counts(dir).overall).toMatchObject({new_trials: 6, distinct_configurations: 6, duplicate_records: 0});

    start(dir, {config: {strategy: 'tsmom'}, runId: 'other-strategy'}, {time: at(11)});
    amend(dir, [entry({param_hash: paramHash, run_label: 'another ambiguous amend'})], {time: at(12)});
    expect(counts(dir).overall).toMatchObject({new_trials: 8, distinct_configurations: 8, duplicate_records: 0});
});

function copyDir(from, to) {
    fs.mkdirSync(to, {recursive: true});
    for (const f of fs.readdirSync(from)) fs.copyFileSync(path.join(from, f), path.join(to, f));
}

/** Change the last line of a writer's file and write it back (a last line has nothing after it to re-chain). */
function rewriteLast(dir, change, writer = 'amend-w') {
    const all = lines(dir, writer);
    const rec = JSON.parse(all[all.length - 1]);
    const changed = change(rec) || rec;
    all[all.length - 1] = JSON.stringify(changed);
    fs.writeFileSync(file(dir, writer), all.join('\n') + '\n');
}

describe('the amend record', () => {
    test('is one chained version 2 line with the facts it was given, and the ledger verifies', () => {
        const dir = freshDir();
        const result = amend(dir, [entry({ledger_sha256: hex('e'), run_id: 'old-run', run_label: 'smoke'})]);
        expect(lines(dir)).toHaveLength(1);
        const rec = JSON.parse(lines(dir)[0]);
        expect(Object.keys(rec)).toEqual(trials.AMEND_KEYS);
        expect(rec).toMatchObject({v: 2, seq: 1, writer: 'amend-w', stage: 'amend', time: at(10).toISOString(),
            family: 'v05-tsmom', config_hash: hex('c'), commit: COMMIT_A, param_hash: hex('d'),
            ledger_sha256: hex('e'), run_id: 'old-run', run_label: 'smoke', unknown: {},
            reason: 'run made before the ledger existed', added_by: 'unit test', source: 'example/repo#1',
            prev: GENESIS_PREV});
        expect(rec.trial_id).toMatch(/^tr_[0-9a-f]{16}$/);
        expect(rec.entry_sha256).toBe(trials.amendEntryHash(rec));
        expect(result.records[0]).toEqual(rec);
        expect(view(dir).ok).toBe(true);
    });

    test('several entries are written together, each chained to the line before', () => {
        const dir = freshDir();
        amend(dir, [entry({run_label: 'one'}), entry({run_label: 'two'}), entry({run_label: 'three'})]);
        const all = lines(dir);
        expect(all).toHaveLength(3);
        expect(JSON.parse(all[1]).prev).toBe(sha256(all[0]));
        expect(JSON.parse(all[2]).prev).toBe(sha256(all[1]));
        expect(new Set(all.map(l => JSON.parse(l).trial_id)).size).toBe(3);
        expect(view(dir).ok).toBe(true);
    });

    test('is deterministic for the same writer, line, time and entry', () => {
        const a = freshDir();
        const b = freshDir();
        amend(a, [entry()]);
        amend(b, [entry()]);
        expect(text(b)).toBe(text(a));
    });

    test('goes on the writer\'s own chain after real trials, and version 1 lines are not touched', () => {
        const dir = freshDir();
        trials.finishTrial(start(dir, {}, {writer: 'amend-w', time: at(0)}), FINISH, {time: at(1)});
        const before = text(dir);
        amend(dir, [entry()]);
        expect(text(dir).startsWith(before)).toBe(true);
        const all = lines(dir);
        expect(all).toHaveLength(3);
        expect(JSON.parse(all[2])).toMatchObject({v: 2, seq: 3, stage: 'amend', prev: sha256(all[1])});
        expect(JSON.parse(all[0]).v).toBe(1);
        expect(view(dir).ok).toBe(true);
    });

    test('the time must be passed in, the writer named, and at least one entry given', () => {
        const dir = freshDir();
        expect(() => amend(dir, [entry()], {time: undefined})).toThrow(/time passed in/);
        expect(() => amend(dir, [entry()], {writer: 'bad name'})).toThrow(/Writer name/);
        expect(() => amend(dir, [])).toThrow(/at least one amend entry/);
        expect(() => amend(dir, 'x')).toThrow(/at least one amend entry/);
        expect(fs.existsSync(file(dir, 'amend-w'))).toBe(false);
    });
});

describe('what an amend entry must say', () => {
    test.each([
        ['an entry that is not an object', 'x', /is not an object/],
        ['a field it may not carry', entry({repeat_of: 'tr_0000000000000000'}), /unknown field repeat_of/],
        ['a trial id', entry({trial_id: 'tr_0000000000000000'}), /unknown field trial_id/],
        ['a bad family', entry({family: 'Not A Family'}), /family is missing or malformed/],
        ['a config hash that is not a hash', entry({config_hash: 'abc'}), /config_hash is malformed/],
        ['a commit that is not a commit', entry({commit: hex('a')}), /commit is malformed/],
        ['a bad ledger hash', entry({ledger_sha256: 'x'}), /ledger_sha256 is malformed/],
        ['a bad run id', entry({run_id: 'a b'}), /run_id is malformed/],
        ['no reason', entry({reason: ''}), /reason is missing/],
        ['a reason that is too long', entry({reason: 'x'.repeat(501)}), /reason is missing or too long/],
        ['nobody who added it', entry({added_by: ' '}), /added_by is missing/],
        ['no source', entry({source: undefined}), /source is missing/],
        ['a config hash given and also unknown', entry({config_hash_unknown: 'why'}),
            /config_hash is given and also marked unknown/],
        ['no config hash and no reason', entry({config_hash: undefined}), /give config_hash, or say why/],
        ['no commit and a blank reason', entry({commit: null, commit_unknown: '  '}), /give commit, or say why/],
        ['no parameter hash and no reason', entry({param_hash: undefined}), /give param_hash, or say why/],
    ])('%s is refused, and nothing is written', (name, bad, message) => {
        const dir = freshDir();
        expect(() => amend(dir, [entry({run_label: 'ok'}), bad])).toThrow(message);
        expect(fs.existsSync(file(dir, 'amend-w'))).toBe(false);
    });

    test('a value that is not known can be marked unknown with its reason, and the record says so', () => {
        const dir = freshDir();
        amend(dir, [entry({config_hash: undefined, config_hash_unknown: 'the run was not kept',
            commit: undefined, commit_unknown: 'no commit was noted', param_hash: undefined,
            param_hash_unknown: 'configuration not recorded'})]);
        const rec = JSON.parse(lines(dir)[0]);
        expect(rec).toMatchObject({config_hash: null, commit: null, param_hash: null, unknown: {
            config_hash: 'the run was not kept', commit: 'no commit was noted',
            param_hash: 'configuration not recorded'}});
        expect(view(dir).ok).toBe(true);
        expect(trials.buildTrials(view(dir))[0].status).toBe('amended');
    });
});

describe('amend records that are malformed on disk', () => {
    function valid() {
        const dir = freshDir();
        amend(dir, [entry({run_label: 'x', run_id: 'r-1', ledger_sha256: hex('e')})]);
        return dir;
    }

    test.each([
        ['family', 5, /family is missing or malformed/],
        ['config_hash', 5, /config_hash is malformed/],
        ['commit', 'xyz', /commit is malformed/],
        ['param_hash', 7, /param_hash is malformed/],
        ['ledger_sha256', 5, /ledger_sha256 is malformed/],
        ['run_id', 5, /run_id is malformed/],
        ['run_label', 5, /run_label is malformed/],
        ['run_label', '', /run_label is malformed/],
        ['unknown', 'x', /unknown is malformed/],
        ['unknown', [], /unknown is malformed/],
        ['reason', 5, /reason is missing or too long/],
        ['added_by', 5, /added_by is missing or too long/],
        ['source', 5, /source is missing or too long/],
        ['trial_id', 5, /trial_id is malformed/],
        ['time', 5, /time is not an ISO time/],
        ['prev', 5, /prev is malformed/],
        ['seq', 7, /out of sequence/],
        ['writer', 'other', /writer does not match the file name/],
    ])('%s set to %j is refused', (field, value, message) => {
        const dir = valid();
        rewriteLast(dir, (rec) => {
            rec[field] = value;
        });
        expect(view(dir).error).toMatch(message);
    });

    test.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
        'an inherited name (%s) is not a field that can be unknown', (name) => {
            const dir = valid();
            const all = lines(dir);
            const rec = JSON.parse(all[0]);
            const text = JSON.stringify(rec).replace('"unknown":{}', `"unknown":{${JSON.stringify(name)}:"x"}`);
            fs.writeFileSync(file(dir, 'amend-w'), text + '\n');
            expect(view(dir).error).toMatch(new RegExp(`cannot be unknown: ${name}`));
        });

    test('an inherited name does not stand in for a missing field', () => {
        const dir = valid();
        const rec = JSON.parse(lines(dir)[0]);
        delete rec.run_label;
        rec.__proto__ = {run_label: null};
        fs.writeFileSync(file(dir, 'amend-w'), JSON.stringify(Object.assign(Object.create(null), rec)) + '\n');
        expect(view(dir).error).toMatch(/an amend record needs the field run_label/);
    });
});

describe('counting amended trials', () => {
    test('an amended trial is a trial that was run: it is in started and in new trials, and is marked amended', () => {
        const dir = freshDir();
        trials.finishTrial(start(dir, {}, {writer: 'w1', time: at(0)}), FINISH, {time: at(1)});
        amend(dir, [entry({run_label: 'one'}), entry({run_label: 'two', commit: COMMIT_B})]);
        const c = counts(dir);
        expect(c.overall).toMatchObject({started: 3, finished: 1, failed: 0, abandoned: 0, amended: 2, repeats: 0,
            new_trials: 3});
        expect(c.families['v05-tsmom']).toMatchObject({started: 3, amended: 2, new_trials: 3});
    });

    test('an amended run of a configuration already in the ledger is never a repeat: the count errs high', () => {
        const dir = freshDir();
        const real = input();
        trials.finishTrial(start(dir, {}, {writer: 'w1', time: at(0)}), FINISH, {time: at(1)});
        // the same config hash on the same commit as a finished trial: a real repeat would not raise new_trials
        amend(dir, [entry({config_hash: real.configHash, commit: COMMIT_A, param_hash: real.paramHash})]);
        expect(counts(dir).overall).toMatchObject({started: 2, new_trials: 2, repeats: 0, amended: 1});
        const [first, second] = list(dir);
        expect(second.repeat_of).toBeNull();
        expect(second.amended).toBe(true);
        expect(first.amended).toBe(false);
    });

    test('two amended runs of one configuration both count, and only the label tells them apart', () => {
        const dir = freshDir();
        amend(dir, [entry({run_label: 'first'}), entry({run_label: 'second'})]);
        expect(counts(dir).overall).toMatchObject({started: 2, amended: 2, new_trials: 2, repeats: 0});
        expect(() => amend(dir, [entry({run_label: 'first'})])).toThrow(/already in the ledger as tr_/);
        expect(lines(dir)).toHaveLength(2);
    });

    test('a later real run of the same configuration is a repeat of the real run, never of an amended one', () => {
        const dir = freshDir();
        const real = input();
        amend(dir, [entry({config_hash: real.configHash, commit: COMMIT_A})]);
        trials.finishTrial(start(dir, {}, {writer: 'w1', time: at(20)}), FINISH, {time: at(21)});
        trials.finishTrial(start(dir, {}, {writer: 'w1', time: at(22)}), FINISH, {time: at(23)});
        const all = list(dir);
        expect(all.map(t => t.status)).toEqual(['amended', 'finished', 'finished']);
        expect(all[1].repeat_of).toBeNull();
        expect(all[2].repeat_of).toBe(all[1].trial_id);
        expect(counts(dir).overall).toMatchObject({started: 3, new_trials: 2, repeats: 1, amended: 1});
    });

    test('unknown facts still count: an amend with nothing known is one more trial, never fewer', () => {
        const dir = freshDir();
        amend(dir, [entry({config_hash: undefined, config_hash_unknown: 'not kept', commit: undefined,
            commit_unknown: 'not noted', param_hash: undefined, param_hash_unknown: 'not recorded'})]);
        expect(counts(dir).overall).toMatchObject({started: 1, amended: 1, new_trials: 1, param_sets: 0, variants: 0});
    });

    test('a known parameter set is counted as a parameter set and as a variant on its commit', () => {
        const dir = freshDir();
        trials.finishTrial(start(dir, {}, {writer: 'w1', time: at(0)}), FINISH, {time: at(1)});
        const real = input();
        amend(dir, [entry({param_hash: real.paramHash, commit: COMMIT_A, run_label: 'a'}),
            entry({param_hash: real.paramHash, commit: COMMIT_B, run_label: 'b'}),
            entry({param_hash: hex('9'), commit: COMMIT_B, run_label: 'c'})]);
        expect(counts(dir).overall).toMatchObject({param_sets: 2, variants: 3});
        const sets = trials.parameterSets(list(dir))['v05-tsmom'];
        expect(sets).toHaveLength(1);                           // only a set a real record describes is listed
        expect(sets[0]).toMatchObject({param_hash: real.paramHash, trials: 3, finished: 1, amended: 2});
        expect(sets[0].commits).toEqual([COMMIT_A, COMMIT_B]);
    });

    test('families are counted separately', () => {
        const dir = freshDir();
        amend(dir, [entry({family: 'a-family'}), entry({family: 'b-family'}), entry({family: 'b-family',
            run_label: 'x'})]);
        const c = counts(dir);
        expect(c.families['a-family']).toMatchObject({started: 1, amended: 1});
        expect(c.families['b-family']).toMatchObject({started: 2, amended: 2});
        expect(c.overall.started).toBe(3);
    });
});

describe('two amend records for the same run (#171)', () => {
    test('the later one is marked a likely duplicate of the earlier, and both still count', () => {
        const dir = freshDir();
        amend(dir, [entry({run_id: 'old-run', reason: 'writer one'})], {writer: 'amend-a', time: at(10)});
        amend(dir, [entry({run_id: 'old-run', reason: 'writer two', added_by: 'someone else'})],
            {writer: 'amend-b', time: at(11)});
        const [first, second] = list(dir);
        expect(first.amend_duplicate_of).toBeNull();
        expect(second.amend_duplicate_of).toBe(first.trial_id);
        expect(counts(dir).overall).toMatchObject({started: 2, new_trials: 2, amended: 2});
        const rows = trials.summaryTable([first, second]);
        expect(rows.map(r => r.amend_duplicate_of)).toEqual([null, first.trial_id]);
    });

    test('amends that differ in a run id, label or hash are not marked, and a real trial never is', () => {
        const dir = freshDir();
        trials.finishTrial(start(dir, {}, {writer: 'w1', time: at(0)}), FINISH, {time: at(1)});
        amend(dir, [entry({run_label: 'one'}), entry({run_label: 'two'}), entry({run_label: 'one', commit: COMMIT_B})]);
        const rows = trials.summaryTable(list(dir));
        expect(rows.map(r => r.amend_duplicate_of)).toEqual([null, null, null, null]);
    });
});

describe('the table and the command mark amended trials', () => {
    function populated() {
        const dir = freshDir();
        const metrics = {n_trades: 12, mean_r: 0.25, sd_r: 1.5, skew: -0.5, kurtosis: 3.1, sharpe_per_trade: 0.1667,
            r_sha256: sha256('r'), weekly_r: {week_start: '2024-01-01', values: [1, -1]}};
        trials.finishTrial(start(dir, {}, {writer: 'w1', time: at(0)}), Object.assign({}, FINISH, {metrics}),
            {time: at(1)});
        amend(dir, [entry({ledger_sha256: hex('e'), run_label: 'a, "quoted"'}),
            entry({run_label: 'b', config_hash: undefined, config_hash_unknown: 'not kept'})]);
        return dir;
    }

    const run = (argv, extra) => {
        const out = [];
        const code = cli.run(argv, (l) => out.push(l), extra);
        return {code, out};
    };

    test('every row has an amended flag; an amended row has no metrics and so is left out of the dispersion', () => {
        const rows = trials.summaryTable(list(populated()));
        expect(rows.map(r => [r.status, r.amended])).toEqual([['finished', false], ['amended', true],
            ['amended', true]]);
        expect(rows[0]).toMatchObject({added_by: null, amend_source: null, amend_unknown: null, n_trades: 12});
        expect(rows[1]).toMatchObject({purpose: 'run made before the ledger existed', added_by: 'unit test',
            amend_source: 'example/repo#1', amend_unknown: null, commit: COMMIT_A, config_hash: hex('c'),
            param_hash: hex('d'), ledger_sha256: hex('e'), repeat_of: null, started_at: at(10).toISOString(),
            n_trades: null, mean_r: null, sd_r: null, skew: null, kurtosis: null, sharpe_per_trade: null,
            r_sha256: null, weekly_r: null, ended_at: null, wall_seconds: null, error: null});
        expect(rows[2]).toMatchObject({config_hash: null, amend_unknown: 'config_hash'});
        const dispersion = rows.filter(r => r.sharpe_per_trade !== null);
        expect(dispersion).toHaveLength(1);
    });

    test('--table json and --table csv carry the amended rows, marked', () => {
        const dir = populated();
        const json = JSON.parse(run(['--dir', dir, '--table', 'json']).out[0]);
        expect(json.map(r => r.amended)).toEqual([false, true, true]);
        const csv = run(['--dir', dir, '--table', 'csv']).out[0].split('\n');
        const header = csv[0].split(',');
        expect(header).toEqual(trials.TABLE_COLUMNS);
        expect(csv).toHaveLength(4);
        expect(csv[2]).toContain(',amended,true,');
        expect(csv[2]).toContain('example/repo#1');
        expect(csv[0]).toContain('amended');
        expect(csv[3]).toContain(',amend');                      // the unknown field is named in the last column
    });

    test('the counts line shows how many are amended, only when there are some', () => {
        const dir = populated();
        const text = run(['--dir', dir]).out.join('\n');
        expect(text).toMatch(/trials: +started 3 \(new 3, repeats 0\), finished 1, failed 0, abandoned 0, amended 2; /);
        expect(text).toMatch(/family v05-tsmom: +started 3 .*amended 2/);
        const plain = freshDir();
        trials.finishTrial(start(plain, {}, {writer: 'w1', time: at(0)}), FINISH, {time: at(1)});
        expect(run(['--dir', plain]).out.join('\n')).not.toMatch(/amended/);
    });

    test('--sets shows the amended runs of a parameter set', () => {
        const dir = freshDir();
        trials.finishTrial(start(dir, {}, {writer: 'w1', time: at(0)}), FINISH, {time: at(1)});
        amend(dir, [entry({param_hash: input().paramHash})]);
        expect(run(['--dir', dir, '--sets']).out.join('\n'))
            .toMatch(/trials 2 \(finished 1, failed 0, abandoned 0, amended 1\)/);
    });
});

describe('an amend record cannot be used to drop, alter or shadow an existing record', () => {
    function base() {
        const dir = freshDir();
        const h = start(dir, {}, {writer: 'w1', time: at(0)});
        trials.finishTrial(h, FINISH, {time: at(1)});
        amend(dir, [entry()]);
        return {dir, trialId: h.trialId};
    }

    test.each([['repeat_of'], ['replaces'], ['supersedes'], ['ends'], ['metrics'], ['error'], ['config'],
        ['run_id_of']])('a field that names or changes another trial (%s) fails verification', (field) => {
            const {dir, trialId} = base();
            rewriteLast(dir, (rec) => {
                rec[field] = trialId;
            });
            expect(view(dir).error).toMatch(new RegExp(`amend-w.jsonl: line 1: an amend record may not carry the ` +
                `field ${field}`));
        });

    test('the id of an existing trial cannot be copied onto an amend record', () => {
        const {dir, trialId} = base();
        rewriteLast(dir, (rec) => {
            rec.trial_id = trialId;
        });
        expect(view(dir).error).toMatch(/line 1: trial_id does not match its inputs/);
    });

    test('a changed field is seen: the record carries a hash of its own facts', () => {
        const {dir} = base();
        rewriteLast(dir, (rec) => {
            rec.reason = 'a different reason';
        });
        expect(view(dir).error).toMatch(/entry_sha256 does not match the record/);
    });

    test('a removed field, a version mismatch and an unknown stage are refused', () => {
        const a = base();
        rewriteLast(a.dir, (rec) => {
            delete rec.run_label;
        });
        expect(view(a.dir).error).toMatch(/an amend record needs the field run_label/);
        const b = base();
        rewriteLast(b.dir, (rec) => {
            rec.v = 1;
        });
        expect(view(b.dir).error).toMatch(/line 1: unknown stage/);
        const c = base();
        rewriteLast(c.dir, (rec) => {
            rec.stage = 'started';
        });
        expect(view(c.dir).error).toMatch(/line 1: unknown record version/);
        const d = base();
        rewriteLast(d.dir, (rec) => {
            rec.v = 3;
        });
        expect(view(d.dir).error).toMatch(/line 1: unknown record version/);
    });

    test('an unknown reason without its field, and a known value marked unknown, are refused', () => {
        const a = base();
        rewriteLast(a.dir, (rec) => {
            rec.unknown = {config_hash: 'but it is known'};
            rec.entry_sha256 = trials.amendEntryHash(rec);
        });
        expect(view(a.dir).error).toMatch(/config_hash is known but also marked unknown/);
        const b = base();
        rewriteLast(b.dir, (rec) => {
            rec.commit = null;
            rec.entry_sha256 = trials.amendEntryHash(rec);
        });
        expect(view(b.dir).error).toMatch(/commit is null without a reason/);
        const c = base();
        rewriteLast(c.dir, (rec) => {
            rec.unknown = {ledger_sha256: 'x'};
            rec.entry_sha256 = trials.amendEntryHash(rec);
        });
        expect(view(c.dir).error).toMatch(/cannot be unknown: ledger_sha256/);
        const d = base();
        rewriteLast(d.dir, (rec) => {
            rec.unknown = 'x';
        });
        expect(view(d.dir).error).toMatch(/unknown is malformed/);
    });

    test('an amend record that names a run the ledger already holds is refused when written', () => {
        const {dir} = base();
        expect(() => amend(dir, [entry({run_id: 'run-1', run_label: 'again'})]))
            .toThrow(/already a trial in the ledger/);
        expect(lines(dir)).toHaveLength(1);
    });

    test('and when two branches meet: the merged ledger does not verify, and a new run with that id is refused', () => {
        const a = freshDir();
        const b = freshDir();
        amend(a, [entry({run_id: 'shared-run'})]);
        trials.finishTrial(start(b, {runId: 'shared-run'}, {writer: 'w1', time: at(0)}), FINISH, {time: at(1)});
        expect(view(a).ok).toBe(true);
        expect(view(b).ok).toBe(true);
        const merged = freshDir();
        copyDir(a, merged);
        copyDir(b, merged);
        expect(view(merged).ok).toBe(false);
        expect(view(merged).error)
            .toMatch(/amend-w\.jsonl: line 1: amend record names run shared-run, which the ledger/);
        // and a run that would take that id is refused before it starts
        expect(() => start(a, {runId: 'shared-run'}, {writer: 'w2'})).toThrow(/already named by an amend record/);
        expect(fs.existsSync(file(a, 'w2'))).toBe(false);
    });

    test('amending is append-only: the earlier lines of every file are byte for byte as they were', () => {
        const dir = freshDir();
        trials.finishTrial(start(dir, {}, {writer: 'w1', time: at(0)}), FINISH, {time: at(1)});
        const before = {w1: text(dir, 'w1')};
        amend(dir, [entry()]);
        expect(text(dir, 'w1')).toBe(before.w1);
        const mid = text(dir, 'amend-w');
        amend(dir, [entry({run_label: 'more'})]);
        expect(text(dir, 'amend-w').startsWith(mid)).toBe(true);
    });

    test('a deleted real line is still caught when amend records are present', () => {
        const dir = freshDir();
        trials.finishTrial(start(dir, {}, {writer: 'amend-w', time: at(0)}), FINISH, {time: at(1)});
        amend(dir, [entry()]);
        const all = lines(dir);
        fs.writeFileSync(file(dir, 'amend-w'), [all[0], all[2]].join('\n') + '\n');
        expect(view(dir).error).toMatch(/line 2/);
    });

    test('--against catches amend lines cut off the end, a removed amend file and an edited amend line', () => {
        const dir = freshDir();
        trials.finishTrial(start(dir, {}, {writer: 'w1', time: at(0)}), FINISH, {time: at(1)});
        amend(dir, [entry({run_label: 'a'}), entry({run_label: 'b'})]);
        const reference = {'w1.jsonl': text(dir, 'w1'), 'amend-w.jsonl': text(dir, 'amend-w')};
        expect(trials.checkAgainst(view(dir).texts, reference).ok).toBe(true);
        const all = lines(dir);
        fs.writeFileSync(file(dir, 'amend-w'), all[0] + '\n');                  // still a valid chain ...
        expect(view(dir).ok).toBe(true);
        expect(trials.checkAgainst(view(dir).texts, reference).error).toMatch(/fewer lines than the reference copy/);
        const lost = cli.run(['--dir', dir, '--against', 'origin/master'], () => {}, {readReference: () => reference});
        expect(lost).toBe(1);
        fs.unlinkSync(file(dir, 'amend-w'));
        expect(trials.checkAgainst(view(dir).texts, reference).error).toMatch(/exists in the reference but not here/);
        const edited = freshDir();
        amend(edited, [entry({run_label: 'a'}), entry({run_label: 'b'})]);
        const kept = {'amend-w.jsonl': text(edited, 'amend-w')};
        rewriteLast(edited, (rec) => {
            rec.reason = 'changed';
            rec.entry_sha256 = trials.amendEntryHash(rec);
        });
        // an edited last line is a valid chain (nothing after it points back); only the committed copy shows it
        expect(view(edited).ok).toBe(true);
        expect(trials.checkAgainst({'amend-w.jsonl': text(edited, 'amend-w')}, kept).error)
            .toMatch(/line 2 differs from the reference copy/);
    });

    test('the writer checks the committed copy before it adds anything', () => {
        const dir = freshDir();
        amend(dir, [entry({run_label: 'a'}), entry({run_label: 'b'})]);
        const reference = {'amend-w.jsonl': text(dir, 'amend-w')};
        fs.writeFileSync(file(dir, 'amend-w'), lines(dir)[0] + '\n');
        expect(() => amend(dir, [entry({run_label: 'c'})], {reference})).toThrow(/does not extend the committed copy/);
        expect(lines(dir)).toHaveLength(1);
    });

    test('a ledger that does not verify is not extended by an amend', () => {
        const dir = freshDir();
        amend(dir, [entry({run_label: 'a'}), entry({run_label: 'b'})]);
        fs.writeFileSync(file(dir, 'amend-w'), lines(dir)[1] + '\n');
        expect(() => amend(dir, [entry({run_label: 'c'})])).toThrow(/does not verify/);
    });
});

describe('amend edge cases', () => {
    test('a failure that is not a finding is not hidden: the validator lets it through', () => {
        const boom = new Proxy({}, {ownKeys() {
            throw new RangeError('boom');
        }});
        expect(() => trials.internals.validateAmend(boom)).toThrow(RangeError);
    });

    test('an amend with a known parameter set and an unknown commit counts toward that set', () => {
        const dir = freshDir();
        trials.finishTrial(start(dir, {}, {writer: 'w1', time: at(0)}), FINISH, {time: at(1)});
        amend(dir, [entry({param_hash: input().paramHash, commit: undefined, commit_unknown: 'not noted'})]);
        const sets = trials.parameterSets(list(dir))['v05-tsmom'];
        expect(sets[0]).toMatchObject({trials: 2, amended: 1, commits: [COMMIT_A]});
    });

    test('options are required: no time is an error, and a committed copy that is kept lets the amend through', () => {
        expect(() => amendCli.amendTrials([entry()])).toThrow(/time passed in/);
        const dir = freshDir();
        amend(dir, [entry({run_label: 'a'})]);
        const reference = {'amend-w.jsonl': text(dir, 'amend-w')};
        amend(dir, [entry({run_label: 'b'})], {reference});
        expect(lines(dir)).toHaveLength(2);
    });

    test('a preflight with a git state that has no changed-file list still works', () => {
        const dir = freshDir();
        const noPaths = {commit: COMMIT_A, dirty: false, dirty_count: 0, dirty_sha256: null};
        expect(() => start(dir, {}, {git: noPaths})).not.toThrow();
    });
});

describe('writers and merging', () => {
    function diverge() {
        const baseDir = freshDir();
        trials.finishTrial(start(baseDir, {}, {writer: 'main', time: at(0)}), FINISH, {time: at(1)});
        const a = freshDir();
        const b = freshDir();
        copyDir(baseDir, a);
        copyDir(baseDir, b);
        amend(a, [entry({run_label: 'from-a'})], {writer: 'amend-a', time: at(10)});
        amend(b, [entry({run_label: 'from-b'}), entry({run_label: 'from-b-2'})], {writer: 'amend-b', time: at(5)});
        return {a, b};
    }

    test('two writers\' amend records merge without a conflict and every one is counted', () => {
        const {a, b} = diverge();
        const merged = freshDir();
        copyDir(a, merged);
        copyDir(b, merged);
        expect(view(merged).ok).toBe(true);
        expect(counts(merged).overall).toMatchObject({started: 4, finished: 1, amended: 3, new_trials: 4});
        // the shared history is byte for byte the same on both sides, so git merges it as a no-op
        expect(text(a, 'main')).toBe(text(b, 'main'));
    });

    test('the merged view does not depend on the order the files were merged in', () => {
        const {a, b} = diverge();
        const one = freshDir();
        const two = freshDir();
        copyDir(a, one);
        copyDir(b, one);
        copyDir(b, two);
        copyDir(a, two);
        expect(trials.summaryTable(list(one))).toEqual(trials.summaryTable(list(two)));
    });

    test('the same amended run added by two writers counts twice, and a third writer cannot add it again', () => {
        const a = freshDir();
        const b = freshDir();
        amend(a, [entry()], {writer: 'amend-a'});
        amend(b, [entry()], {writer: 'amend-b'});
        const merged = freshDir();
        copyDir(a, merged);
        copyDir(b, merged);
        expect(view(merged).ok).toBe(true);
        expect(counts(merged).overall).toMatchObject({started: 2, amended: 2, new_trials: 2});
        expect(() => amend(merged, [entry()], {writer: 'amend-c'})).toThrow(/already in the ledger as tr_/);
    });
});

describe('local paths in a record', () => {
    test.each([
        ['a Linux home directory', '/home/someone/data/m.json', 'home-directory'],
        ['a macOS home directory', '/Users/someone/data/m.json', 'home-directory'],
        ['a root home directory', '/root/data/m.json', 'home-directory'],
        ['a /tmp path', '/tmp/run-1/m.json', 'absolute-path'],
        ['another absolute path', '/opt/data/m.json', 'absolute-path'],
        ['a ~ path', '~/data/m.json', 'home-directory'],
        ['a Windows drive path', 'C:\\data\\m.json', 'windows-path'],
        ['a Windows path with a slash', 'D:/data/m.json', 'windows-path'],
        ['a UNC path', '\\\\server\\share\\m.json', 'windows-path'],
        ['a file URL', 'file:///home/someone/m.json', 'file-url'],
    ])('%s in the config is refused before anything is written', (name, bad, kind) => {
        const dir = freshDir();
        let error = null;
        try {
            start(dir, {config: {data: {manifest: bad}}});
        } catch (e) {
            error = e;
        }
        expect(error).toMatchObject({name: 'TrialError', code: 'LOCAL_PATH'});
        expect(error.message).toContain(`input.config.data.manifest (${kind})`);
        expect(error.message).not.toContain('someone');
        expect(fs.existsSync(dir)).toBe(false);
    });

    test.each([
        ['data/deribit/BTC-PERPETUAL/1/manifest.json'],
        ['../data/m.json'],
        ['./m.json'],
        ['1/manifest.json'],
    ])('the relative path %s is accepted', (good) => {
        const dir = freshDir();
        start(dir, {config: {data: {manifest: good}, fundingHistory: 'data/funding.csv'}});
        expect(JSON.parse(lines(dir, 'w1')[0]).config.data.manifest).toBe(good);
        expect(trials.findLocalPathRecords(view(dir))).toEqual([]);
    });

    test('every field that can carry a path is checked: purpose, the changed files, the data hashes, the costs', () => {
        const home = '/home/someone/x';
        const cases = [
            [{purpose: `ran it in ${home}`}, undefined, /input\.purpose/],
            [{data: {manifest_sha256: sha256('m'), files: {[`${home}/a.csv`]: sha256('a')}}}, undefined,
                /input\.data\.files\.<key> \(key\)/],
            [{costs: {note: home}}, undefined, /input\.costs\.note/],
            [{venue: home}, undefined, /input\.venue/],
            [{}, Object.assign({}, CLEAN, {dirty: true, dirty_count: 1, dirty_paths: [`${home}/a.js`],
                dirty_sha256: sha256('d')}), /git_dirty_paths\[0\]/],
        ];
        for (const [extra, gitState, message] of cases) {
            const dir = freshDir();
            expect(() => start(dir, extra, gitState ? {git: gitState, allowDirty: true} : {})).toThrow(message);
            expect(fs.existsSync(dir)).toBe(false);
        }
    });

    test('the error names at most five fields and counts the rest', () => {
        const many = {};
        for (let i = 0; i < 8; i++) many[`k${i}`] = '/home/someone/x';
        expect(() => trials.assertNoLocalPaths(many)).toThrow(/k4 \(home-directory\) and 3 more/);
        expect(() => trials.assertNoLocalPaths({a: 1, b: 'data/x'})).not.toThrow();
    });

    test('a finished record that would carry a path is refused, and the trial stays open', () => {
        const dir = freshDir();
        const h = start(dir);
        const before = text(dir, 'w1');
        expect(() => trials.finishTrial(h, Object.assign({}, FINISH, {summary: {note: '/home/someone/x'}}),
            {time: at(1)})).toThrow(/summary\.note \(home-directory\)/);
        expect(text(dir, 'w1')).toBe(before);
        trials.finishTrial(h, FINISH, {time: at(2)});
        expect(view(dir).ok).toBe(true);
    });

    test('a path in a failure message or a report error is replaced, not refused: the record is written', () => {
        const dir = freshDir();
        trials.failTrial(start(dir, {}, {time: at(0)}),
            {error: new Error('cannot open /home/someone/x.csv and ~/y')}, {time: at(1)});
        trials.finishTrial(start(dir, {config: {sizingMode: 'legacy'}}, {time: at(2)}),
            Object.assign({}, FINISH, {metricsError: 'Error: no file C:\\data\\x.csv'}), {time: at(3)});
        const recs = lines(dir, 'w1').map(l => JSON.parse(l));
        expect(recs[1].error.message).toBe('cannot open <local-path> and <local-path>');
        expect(recs[3].metrics_error).toBe('Error: no file <local-path>');
        expect(trials.findLocalPathRecords(view(dir))).toEqual([]);
    });

    test('the amend entry is checked too: reason, source, label and who added it', () => {
        for (const bad of [{reason: 'copied from /home/someone/notes'}, {source: '~/notes'},
            {run_label: 'C:\\runs\\1'}, {added_by: '/Users/someone'}]) {
            const dir = freshDir();
            expect(() => amend(dir, [entry(bad)])).toThrow(/may not hold a local absolute path/);
            expect(fs.existsSync(file(dir, 'amend-w'))).toBe(false);
        }
    });

    test('records made by older code that hold a path are found, and the command exits 1', () => {
        const dir = freshDir();
        start(dir, {config: {data: {manifest: 'data/m.json'}}});
        fs.writeFileSync(file(dir, 'w1'), text(dir, 'w1').replace('"manifest":"data/m.json"',
            '"manifest":"/home/someone/data/m.json"'));
        expect(view(dir).ok).toBe(true);                                // it is a valid chain: old lines still verify
        const found = trials.findLocalPathRecords(view(dir));
        expect(found).toHaveLength(1);
        expect(found[0]).toMatchObject({writer: 'w1', seq: 1, fields: [{field: 'config.data.manifest',
            kind: 'home-directory'}]});
        const out = [];
        expect(cli.run(['--dir', dir], (l) => out.push(l))).toBe(1);
        expect(out.join('\n')).toMatch(/local paths: +1 record\(s\) hold a local absolute path/);
        expect(out.join('\n')).toMatch(/PROBLEM w1\.jsonl line 1: config\.data\.manifest/);
        expect(out.join('\n')).not.toContain('someone');
    });
});

describe('the amend command', () => {
    const run = (argv, extra) => {
        const out = [];
        const code = amendCli.run(argv, (l) => out.push(l), extra);
        return {code, out};
    };

    function entriesFile(entries) {
        const f = path.join(root, `entries-${++counter}.json`);
        fs.writeFileSync(f, JSON.stringify(entries));
        return f;
    }

    test('writes every entry from the file to the writer\'s chain and says what it did', () => {
        const dir = freshDir();
        const f = entriesFile([entry({run_label: 'a'}), entry({run_label: 'b'})]);
        const {code, out} = run(['--file', f, '--writer', 'amend-w', '--dir', dir], {time: at(10)});
        expect(code).toBe(0);
        expect(out).toHaveLength(3);
        expect(out[0]).toMatch(/^amended trial tr_[0-9a-f]{16} \(amend-w\.jsonl line 1, family v05-tsmom, source /);
        expect(out[2]).toBe('2 amended trial(s) added. Check the counts with: npm run eval:trials');
        expect(counts(dir).overall).toMatchObject({amended: 2});
    });

    test('running the same file twice is refused, so a run is never counted twice by accident', () => {
        const dir = freshDir();
        const f = entriesFile([entry()]);
        run(['--file', f, '--writer', 'amend-w', '--dir', dir], {time: at(10)});
        expect(() => run(['--file', f, '--writer', 'amend-w', '--dir', dir], {time: at(11)}))
            .toThrow(/already in the ledger as tr_/);
        expect(lines(dir)).toHaveLength(1);
    });

    test('the clock and the committed copy are read by the command; a --dir folder has no committed copy', () => {
        const dir = freshDir();
        const f = entriesFile([entry()]);
        expect(run(['--file', f, '--writer', 'amend-w', '--dir', dir]).code).toBe(0);
        const rec = JSON.parse(lines(dir)[0]);
        expect(Math.abs(Date.parse(rec.time) - Date.now())).toBeLessThan(60000);
    });

    test('the committed copy is read when the real folder is used, and missing history is not an error', () => {
        const git = jest.spyOn(trials, 'readRefFiles').mockImplementation(() => {
            throw new Error('no git');
        });
        const write = jest.spyOn(amendCli, 'amendTrials').mockImplementation((entries, o) => ({writer: o.writer,
            trialsDir: 'x', records: []}));
        try {
            const f = entriesFile([entry()]);
            const result = run(['--file', f, '--writer', 'amend-w'], {time: at(1)});
            expect(result.code).toBe(0);
            expect(result.out[0]).toMatch(/^warning: could not read the committed ledger from git HEAD/);
            expect(git).toHaveBeenCalledWith('HEAD');
            expect(write.mock.calls[0][1].reference).toBeNull();
        } finally {
            git.mockRestore();
            write.mockRestore();
        }
    });

    test('arguments and unreadable input', () => {
        expect(amendCli.parseArgs(['--file', 'f', '--writer', 'w', '--dir', 'd'])).toEqual({file: 'f', writer: 'w',
            dir: 'd'});
        expect(() => amendCli.parseArgs(['--bogus'])).toThrow(/Unexpected argument/);
        expect(run(['--help']).out[0]).toMatch(/^Usage/);
        expect(() => run([])).toThrow(/^Usage/);
        expect(() => run(['--file', 'f'])).toThrow(/^Usage/);
        expect(() => run(['--file', path.join(root, 'absent.json'), '--writer', 'w'])).toThrow(/Cannot read/);
        const bad = path.join(root, 'bad.json');
        fs.writeFileSync(bad, '{not json');
        expect(() => run(['--file', bad, '--writer', 'w'])).toThrow(/Cannot read the amend entries/);
    });
});
