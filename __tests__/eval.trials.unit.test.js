/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Tests for the trial ledger (src/backtest/trials.js, scripts/eval/trials.js), issue #82. Every ledger here is a
 * temporary folder; the committed ledger is only read. See docs/eval-trials.md.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {execFileSync} = require('child_process');

const trials = require('../src/backtest/trials');
const cli = require('../scripts/eval/trials');
const {GENESIS_PREV} = require('../src/backtest/holdout');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);
const CLEAN = {commit: COMMIT_A, dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const at = (minutes) => new Date(T0 + minutes * 60000);

let root;
let counter = 0;

beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'trials-'));
});

afterAll(() => {
    fs.rmSync(root, {recursive: true, force: true});
});

function freshDir() {
    counter++;
    return path.join(root, `ledger-${counter}`);
}

function input(extra = {}) {
    const config = Object.assign({instrument: 'BTC-PERPETUAL', contextRules: 'spec', sizingMode: 'spec'},
        extra.config || {});
    const configHash = sha256(JSON.stringify(config));
    const params = Object.assign({contextRules: config.contextRules, sizingMode: config.sizingMode, riskPct: 0.01},
        extra.params || {});
    return Object.assign({
        family: 'zone-baseline', purpose: 'unit test', runId: 'run-1', config: config, configHash: configHash,
        paramHash: sha256(JSON.stringify(params)), params: params, instrument: 'BTC-PERPETUAL', venue: 'deribit',
        from: '2024-01-01T00:00:00.000Z', to: '2024-02-01T00:00:00.000Z',
        timeframes: {HTF: '1D', ITF: 60, LTF: 15}, timeframePreset: 'daily',
        costs: {broker: {slippageTicks: 2}, instrument_spec: null},
        data: {manifest_sha256: sha256('manifest'), files: {'a.csv': sha256('a')}},
    }, extra, {config: config, params: params});
}

function options(dir, extra = {}) {
    return Object.assign({trialsDir: dir, writer: 'w1', git: CLEAN, time: at(0)}, extra);
}

const FINISH = {ledgerSha256: sha256('ledger'), wallSeconds: 1.5, summary: {bars_replayed: 10}, metrics: null};

function start(dir, extra, opts) {
    return trials.startTrial(input(extra), options(dir, opts));
}

function readLines(dir, writer = 'w1') {
    return fs.readFileSync(path.join(dir, `${writer}.jsonl`), 'utf8').split('\n').filter(l => l !== '');
}

function writeLines(dir, lines, writer = 'w1') {
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, `${writer}.jsonl`), lines.join('\n') + '\n');
}

describe('the started record', () => {
    test('is one chained line with the trial, the code, the config and the data', () => {
        const dir = freshDir();
        const h = start(dir);
        const lines = readLines(dir);
        expect(lines).toHaveLength(1);
        const rec = JSON.parse(lines[0]);
        expect(rec).toMatchObject({
            v: 1, seq: 1, writer: 'w1', stage: 'started', time: at(0).toISOString(), family: 'zone-baseline',
            purpose: 'unit test', repeat_of: null, run_id: 'run-1', instrument: 'BTC-PERPETUAL', venue: 'deribit',
            from: '2024-01-01T00:00:00.000Z', to: '2024-02-01T00:00:00.000Z', timeframe_preset: 'daily',
            prev: GENESIS_PREV, git: {commit: COMMIT_A, dirty: false, allow_dirty: false},
        });
        expect(rec.trial_id).toBe(h.trialId);
        expect(rec.config).toEqual(input().config);
        expect(rec.params.sizingMode).toBe('spec');
        expect(rec.data.files).toEqual({'a.csv': sha256('a')});
        expect(rec.config_hash).toMatch(/^[0-9a-f]{64}$/);
    });

    test('the second line chains to the sha256 of the first line', () => {
        const dir = freshDir();
        const h = start(dir);
        trials.finishTrial(h, FINISH, {time: at(1)});
        const lines = readLines(dir);
        expect(JSON.parse(lines[1]).prev).toBe(sha256(lines[0]));
        expect(JSON.parse(lines[1])).toMatchObject({stage: 'finished', seq: 2, trial_id: h.trialId, wall_seconds: 1.5});
    });

    test('ids and lines are the same for the same inputs', () => {
        const a = freshDir();
        const b = freshDir();
        const ha = start(a);
        const hb = start(b);
        expect(hb.trialId).toBe(ha.trialId);
        const text = (d) => fs.readFileSync(path.join(d, 'w1.jsonl'), 'utf8');
        expect(text(b)).toBe(text(a));
        expect(trials.trialIdFor({writer: 'w1', seq: 1, configHash: input().configHash, commit: COMMIT_A,
            time: at(0).toISOString()})).toBe(ha.trialId);
    });

    test('ids differ by writer, position, config, commit and time', () => {
        const base = {writer: 'w1', seq: 1, configHash: 'c', commit: COMMIT_A, time: 't'};
        const id = trials.trialIdFor(base);
        for (const change of [{writer: 'w2'}, {seq: 2}, {configHash: 'd'}, {commit: COMMIT_B}, {time: 'u'}]) {
            expect(trials.trialIdFor(Object.assign({}, base, change))).not.toBe(id);
        }
    });

    test('the time must be passed in', () => {
        const dir = freshDir();
        expect(() => trials.startTrial(input(), options(dir, {time: undefined}))).toThrow(/time passed in/);
        expect(() => trials.startTrial(input(), options(dir, {time: 'not a time'}))).toThrow(/not a valid time/);
        expect(() => trials.startTrial(input(), options(dir, {time: 'x'})))
            .toThrow(expect.objectContaining({code: 'BAD_TIME'}));
        expect(fs.existsSync(dir)).toBe(false);
        // epoch ms and ISO strings are accepted
        start(dir, {}, {time: T0});
        start(dir, {}, {time: at(1).toISOString()});
        expect(readLines(dir)).toHaveLength(2);
    });
});

describe('refusals', () => {
    test.each([
        [{family: undefined}, 'NO_FAMILY'],
        [{family: ''}, 'NO_FAMILY'],
        [{family: 42}, 'NO_FAMILY'],
        [{family: 'Has Spaces'}, 'BAD_FAMILY'],
        [{family: '-leading'}, 'BAD_FAMILY'],
        [{purpose: 7}, 'BAD_PURPOSE'],
        [{purpose: 'x'.repeat(501)}, 'BAD_PURPOSE'],
    ])('a trial with %j is refused and nothing is written', (extra, code) => {
        const dir = freshDir();
        expect(() => start(dir, extra)).toThrow(expect.objectContaining({name: 'TrialError', code: code}));
        expect(fs.existsSync(dir)).toBe(false);
    });

    test('a missing input is refused before anything is written', () => {
        expect(() => trials.preflight(null, options(freshDir()))).toThrow(/family/);
    });

    test('a dirty tree is refused unless allowDirty, and the flag is recorded', () => {
        const dir = freshDir();
        const dirty = {commit: COMMIT_A, dirty: true, dirty_count: 2, dirty_paths: ['src/a.js', 'src/b.js'],
            dirty_sha256: sha256('diff')};
        expect(() => start(dir, {}, {git: dirty})).toThrow(expect.objectContaining({code: 'DIRTY_TREE'}));
        expect(() => start(dir, {}, {git: dirty})).toThrow(/src\/a\.js/);
        expect(fs.existsSync(dir)).toBe(false);
        start(dir, {}, {git: dirty, allowDirty: true});
        const rec = JSON.parse(readLines(dir)[0]);
        expect(rec.git).toMatchObject({dirty: true, allow_dirty: true, dirty_count: 2,
            dirty_paths: ['src/a.js', 'src/b.js'], dirty_sha256: sha256('diff')});
    });

    test.each([
        [{commit: null, dirty: null, dirty_paths: []}],
        [{commit: 'abc', dirty: false, dirty_paths: []}],
        [{commit: COMMIT_A, dirty: null, dirty_paths: []}],
    ])('unknown code identity %j is refused', (git) => {
        expect(() => start(freshDir(), {}, {git: git, allowDirty: true}))
            .toThrow(expect.objectContaining({code: 'NO_GIT'}));
    });

    test('a writer name is required and checked', () => {
        const dir = freshDir();
        expect(() => start(dir, {}, {writer: '../x'})).toThrow(expect.objectContaining({code: 'BAD_WRITER'}));
        expect(() => start(dir, {}, {writer: '.hidden'})).toThrow(expect.objectContaining({code: 'BAD_WRITER'}));
    });

    test('a ledger that does not verify refuses the next trial and is not extended', () => {
        const dir = freshDir();
        const h = start(dir);
        trials.finishTrial(h, FINISH, {time: at(1)});
        const lines = readLines(dir);
        const rec = JSON.parse(lines[0]);
        rec.family = 'edited-after-the-fact';
        const edited = [JSON.stringify(rec), lines[1]];
        writeLines(dir, edited);
        expect(() => start(dir)).toThrow(expect.objectContaining({code: 'LEDGER_BROKEN'}));
        expect(() => start(dir)).toThrow(/does not chain|trial_id|line 2/);
        expect(readLines(dir)).toEqual(edited);
    });

    test('a deleted line in the middle is refused', () => {
        const dir = freshDir();
        for (let i = 0; i < 3; i++) {
            trials.finishTrial(start(dir, {}, {time: at(i * 2)}), FINISH, {time: at(i * 2 + 1)});
        }
        const lines = readLines(dir);
        expect(lines).toHaveLength(6);
        writeLines(dir, lines.filter((l, i) => i !== 2));
        const view = trials.loadLedgers(dir);
        expect(view.ok).toBe(false);
        expect(view.error).toMatch(/w1\.jsonl: line 3/);
        expect(() => start(dir)).toThrow(expect.objectContaining({code: 'LEDGER_BROKEN'}));
    });

    test('a truncated last line is refused; so is a file that does not end with a newline', () => {
        const dir = freshDir();
        trials.finishTrial(start(dir), FINISH, {time: at(1)});
        const text = fs.readFileSync(path.join(dir, 'w1.jsonl'), 'utf8');
        fs.writeFileSync(path.join(dir, 'w1.jsonl'), text.slice(0, -20));
        expect(trials.loadLedgers(dir).error).toMatch(/not newline-terminated/);
        fs.writeFileSync(path.join(dir, 'w1.jsonl'), text.slice(0, -1));
        expect(() => start(dir)).toThrow(expect.objectContaining({code: 'LEDGER_BROKEN'}));
    });

    test('the documented recovery for a torn last line: cut the partial text, keep every complete record', () => {
        const dir = freshDir();
        trials.finishTrial(start(dir, {}, {time: at(0)}), FINISH, {time: at(1)});
        const file = path.join(dir, 'w1.jsonl');
        const complete = fs.readFileSync(file, 'utf8');
        fs.appendFileSync(file, complete.split('\n')[0].slice(0, 40));                // a write that did not finish
        expect(trials.loadLedgers(dir).error).toMatch(/not newline-terminated/);
        const torn = fs.readFileSync(file, 'utf8');
        fs.writeFileSync(file, torn.slice(0, torn.lastIndexOf('\n') + 1));           // cut after the last newline
        expect(trials.loadLedgers(dir).ok).toBe(true);
        expect(fs.readFileSync(file, 'utf8')).toBe(complete);
        // a whole valid record that only lacks its newline: adding the newline is enough
        fs.writeFileSync(file, complete.slice(0, -1));
        expect(trials.loadLedgers(dir).ok).toBe(false);
        fs.writeFileSync(file, complete);
        expect(trials.loadLedgers(dir).ok).toBe(true);
        start(dir, {config: {sizingMode: 'legacy'}}, {time: at(2)});
    });

    test('lines cut off the end verify as a chain; the committed copy reveals them', () => {
        const dir = freshDir();
        for (let i = 0; i < 3; i++) {
            trials.finishTrial(start(dir, {}, {time: at(i * 2)}), FINISH, {time: at(i * 2 + 1)});
        }
        const committed = {'w1.jsonl': fs.readFileSync(path.join(dir, 'w1.jsonl'), 'utf8')};
        writeLines(dir, readLines(dir).slice(0, 4));
        expect(trials.loadLedgers(dir).ok).toBe(true);
        expect(() => start(dir, {}, {reference: committed})).toThrow(/does not extend the committed copy.*fewer lines/);
        // the same cut is invisible without the reference: this is the limit the docs state
        start(dir, {}, {time: at(30)});
    });

    test('a whole file removed or a line edited is refused against the committed copy', () => {
        const dir = freshDir();
        const h = start(dir);
        trials.finishTrial(h, FINISH, {time: at(1)});
        const committed = {'w1.jsonl': fs.readFileSync(path.join(dir, 'w1.jsonl'), 'utf8')};
        expect(() => start(dir, {}, {writer: 'w2', reference: committed})).not.toThrow();
        fs.rmSync(path.join(dir, 'w1.jsonl'));
        expect(() => start(dir, {}, {writer: 'w2', reference: committed}))
            .toThrow(/exists in the reference but not here/);
    });

    test('an unexpected file name in the ledger folder is an error; the placeholder files and a lock are not', () => {
        const dir = freshDir();
        start(dir);
        fs.writeFileSync(path.join(dir, '.gitkeep'), '');
        fs.writeFileSync(path.join(dir, 'README.md'), 'x');
        fs.writeFileSync(path.join(dir, 'w9.jsonl.lock'), '');
        expect(trials.loadLedgers(dir).ok).toBe(true);
        fs.copyFileSync(path.join(dir, 'w1.jsonl'), path.join(dir, 'w1.jsonl.bak'));
        const view = trials.loadLedgers(dir);
        expect(view.ok).toBe(false);
        expect(view.error).toMatch(/w1\.jsonl\.bak: not a ledger file name/);
        expect(() => start(dir, {}, {writer: 'w2'})).toThrow(expect.objectContaining({code: 'LEDGER_BROKEN'}));
    });

    test('a file copied under another writer name is refused: the writer is part of every line', () => {
        const dir = freshDir();
        start(dir);
        fs.copyFileSync(path.join(dir, 'w1.jsonl'), path.join(dir, 'w2.jsonl'));
        expect(trials.loadLedgers(dir).error).toMatch(/w2\.jsonl: line 1: writer does not match the file name/);
    });

    test.each([
        ['not json', (l) => `{${l}`, /not valid JSON/],
        ['wrong version', (l) => l.replace('"v":1', '"v":2'), /unknown record version/],
        ['out of sequence', (l) => l.replace('"seq":1', '"seq":5'), /out of sequence/],
        ['unknown stage', (l) => l.replace('"stage":"started"', '"stage":"begun"'), /unknown stage/],
        ['a dirty tree without the flag', (l) => l.replace('"dirty":false', '"dirty":true'),
            /dirty tree was recorded without allow_dirty/],
        ['a forged id', (l) => l.replace(/"trial_id":"tr_[0-9a-f]{16}"/, '"trial_id":"tr_0000000000000000"'),
            /trial_id does not match its inputs/],
        ['a missing family', (l) => l.replace('"family":"zone-baseline"', '"family":""'), /family is missing/],
        ['a bad time', (l) => l.replace(/"time":"[^"]+"/, '"time":"yesterday"'), /time is not an ISO time/],
    ])('a line with %s does not verify', (name, mutate, message) => {
        const dir = freshDir();
        start(dir);
        writeLines(dir, [mutate(readLines(dir)[0])]);
        const view = trials.loadLedgers(dir);
        expect(view.ok).toBe(false);
        expect(view.error).toMatch(message);
    });

    test('an end record needs its own open started record', () => {
        const dir = freshDir();
        const h = start(dir);
        trials.finishTrial(h, FINISH, {time: at(1)});
        expect(() => trials.finishTrial(h, FINISH, {time: at(2)})).toThrow(/not open/);
        expect(() => trials.failTrial(h, {error: new Error('x')}, {time: at(2)})).toThrow(/not open/);
        const stray = Object.assign({}, h, {trialId: 'tr_' + '1'.repeat(16)});
        expect(() => trials.finishTrial(stray, FINISH, {time: at(2)})).toThrow(/not open/);
        const lines = readLines(dir);
        // an end record with another config hash, or for a trial never started, breaks the chain checks
        const forged = JSON.parse(lines[1]);
        forged.config_hash = sha256('other');
        forged.prev = sha256(lines[0]);
        expect(trials.checkChainText(lines[0] + '\n' + JSON.stringify(forged) + '\n', 'w1').error)
            .toMatch(/different config hash/);
        const orphan = JSON.parse(lines[1]);
        orphan.trial_id = 'tr_' + '2'.repeat(16);
        expect(trials.checkChainText(lines[0] + '\n' + JSON.stringify(orphan) + '\n', 'w1').error)
            .toMatch(/not open/);
    });

    test.each([
        ['finished with a bad hash', {stage: 'finished', ledger_sha256: 'zz'}, /ledger_sha256/],
        ['finished with a bad wall time', {stage: 'finished', wall_seconds: -1}, /wall_seconds/],
        ['finished with bad metrics', {stage: 'finished', metrics: 5}, /metrics is malformed/],
    ])('an end record that is %s does not verify', (name, change, message) => {
        const dir = freshDir();
        trials.finishTrial(start(dir), FINISH, {time: at(1)});
        const lines = readLines(dir);
        const rec = Object.assign(JSON.parse(lines[1]), change);
        writeLines(dir, [lines[0], JSON.stringify(rec)]);
        expect(trials.loadLedgers(dir).error).toMatch(message);
    });

    test('a failed record needs an error message', () => {
        const dir = freshDir();
        trials.failTrial(start(dir), {error: {name: 'RangeError', message: 'boom'}, barsReplayed: 3}, {time: at(1)});
        const lines = readLines(dir);
        expect(JSON.parse(lines[1])).toMatchObject({stage: 'failed', error: {name: 'RangeError', message: 'boom'},
            bars_replayed: 3});
        const rec = JSON.parse(lines[1]);
        rec.error = {name: 'E'};
        writeLines(dir, [lines[0], JSON.stringify(rec)]);
        expect(trials.loadLedgers(dir).error).toMatch(/error is malformed/);
        const h = start(freshDir());
        trials.failTrial(h, {}, {time: at(1)});
        expect(JSON.parse(readLines(h.trialsDir)[1])).toMatchObject({error: {name: 'Error', message: ''},
            bars_replayed: null});
    });

    test('invalid started fields are refused at write time', () => {
        const dir = freshDir();
        expect(() => start(dir, {paramHash: 'short'})).toThrow(expect.objectContaining({code: 'BAD_RECORD'}));
        expect(() => start(dir, {data: {files: {}}})).toThrow(expect.objectContaining({code: 'BAD_RECORD'}));
        expect(fs.existsSync(path.join(dir, 'w1.jsonl'))).toBe(false);
    });
});

describe('counting', () => {
    test('a started trial with nothing after it is abandoned and still counts', () => {
        const dir = freshDir();
        trials.finishTrial(start(dir, {}, {time: at(0)}), FINISH, {time: at(1)});
        trials.failTrial(start(dir, {config: {sizingMode: 'legacy'}}, {time: at(2)}), {error: new Error('x')},
            {time: at(3)});
        start(dir, {config: {contextRules: 'legacy'}}, {time: at(4)});
        const view = trials.loadLedgers(dir);
        const list = trials.buildTrials(view);
        expect(list.map(t => t.status)).toEqual(['finished', 'failed', 'abandoned']);
        expect(trials.countTrials(list).overall).toMatchObject({started: 3, finished: 1, failed: 1, abandoned: 1,
            repeats: 0, new_trials: 3});
    });

    test('the same config on the same commit as an earlier finished trial is a repeat, counted separately', () => {
        const dir = freshDir();
        const first = start(dir, {}, {time: at(0)});
        trials.finishTrial(first, FINISH, {time: at(1)});
        const second = start(dir, {}, {time: at(2)});
        expect(second.record.repeat_of).toBe(first.trialId);
        trials.finishTrial(second, FINISH, {time: at(3)});
        const third = start(dir, {}, {time: at(4)});
        expect(third.record.repeat_of).toBe(first.trialId);          // always the earliest finished one
        const counts = trials.countTrials(trials.buildTrials(trials.loadLedgers(dir)));
        expect(counts.overall).toMatchObject({started: 3, new_trials: 1, repeats: 2, param_sets: 1, variants: 1});
    });

    test('a different commit, a different config or a different dirty state is not a repeat', () => {
        const dir = freshDir();
        trials.finishTrial(start(dir, {}, {time: at(0)}), FINISH, {time: at(1)});
        const other = Object.assign({}, CLEAN, {commit: COMMIT_B});
        expect(start(dir, {}, {time: at(2), git: other}).record.repeat_of).toBeNull();
        expect(start(dir, {config: {sizingMode: 'legacy'}}, {time: at(3)}).record.repeat_of).toBeNull();
        const dirty = Object.assign({}, CLEAN, {dirty: true, dirty_count: 1, dirty_paths: ['x'],
            dirty_sha256: sha256('d')});
        expect(start(dir, {}, {time: at(4), git: dirty, allowDirty: true}).record.repeat_of).toBeNull();
    });

    test('the same config on different data is a new trial, not a repeat', () => {
        const dir = freshDir();
        trials.finishTrial(start(dir, {}, {time: at(0)}), FINISH, {time: at(1)});
        const regenerated = {manifest_sha256: sha256('regenerated manifest'), files: {'a.csv': sha256('b')}};
        const second = start(dir, {data: regenerated}, {time: at(2)});
        expect(second.record.repeat_of).toBeNull();
        trials.finishTrial(second, FINISH, {time: at(3)});
        expect(start(dir, {data: regenerated}, {time: at(4)}).record.repeat_of).toBe(second.trialId);
        const counts = trials.countTrials(trials.buildTrials(trials.loadLedgers(dir)));
        expect(counts.overall).toMatchObject({started: 3, new_trials: 2, repeats: 1});
    });

    test('a lock error says what to do', () => {
        const dir = freshDir();
        start(dir);
        fs.writeFileSync(path.join(dir, 'w1.jsonl.lock'), '');
        expect(() => start(dir, {config: {sizingMode: 'legacy'}}, {time: at(1)})).toThrow(/trash that file/);
    }, 20000);

    test('a failed or abandoned earlier trial does not make a later one a repeat', () => {
        const dir = freshDir();
        trials.failTrial(start(dir, {}, {time: at(0)}), {error: new Error('x')}, {time: at(1)});
        start(dir, {}, {time: at(2)});
        expect(start(dir, {}, {time: at(3)}).record.repeat_of).toBeNull();
    });

    test('counts per family, and distinct parameter sets with what each family varied', () => {
        const dir = freshDir();
        const mk = (family, config, params, minutes, finish = true) => {
            const h = start(dir, {family, config, params}, {time: at(minutes)});
            if (finish) trials.finishTrial(h, FINISH, {time: at(minutes + 1)});
        };
        mk('zone-baseline', {}, {}, 0);
        mk('zone-baseline', {}, {}, 2);
        mk('zone-baseline', {sizingMode: 'legacy'}, {sizingMode: 'legacy'}, 4);
        mk('slow-trend', {}, {riskPct: 0.02}, 6, false);
        const list = trials.buildTrials(trials.loadLedgers(dir));
        const counts = trials.countTrials(list);
        expect(Object.keys(counts.families)).toEqual(['slow-trend', 'zone-baseline']);
        expect(counts.families['zone-baseline']).toMatchObject({started: 3, finished: 3, repeats: 1, param_sets: 2});
        expect(counts.families['slow-trend']).toMatchObject({started: 1, finished: 0, abandoned: 1, param_sets: 1});
        expect(counts.overall).toMatchObject({started: 4, param_sets: 3});
        const sets = trials.parameterSets(list);
        expect(sets['zone-baseline']).toHaveLength(2);
        expect(sets['zone-baseline'].map(s => s.trials).sort()).toEqual([1, 2]);
        const legacy = sets['zone-baseline'].find(s => s.distinguishing['params.sizingMode'] === 'legacy');
        expect(Object.keys(legacy.distinguishing)).toEqual(['params.sizingMode']);
        expect(legacy.commits).toEqual([COMMIT_A]);
        // a family with one set has nothing that varies
        expect(sets['slow-trend'][0].distinguishing).toEqual({});
    });

    test('variants separate the same parameters on different code', () => {
        const dir = freshDir();
        start(dir, {}, {time: at(0)});
        start(dir, {}, {time: at(1), git: Object.assign({}, CLEAN, {commit: COMMIT_B})});
        const counts = trials.countTrials(trials.buildTrials(trials.loadLedgers(dir)));
        expect(counts.overall).toMatchObject({param_sets: 1, variants: 2});
    });

    test('the summary table has one row per trial, abandoned and failed included, and a CSV form', () => {
        const dir = freshDir();
        const metrics = {n_trades: 12, mean_r: 0.25, sd_r: 1.5, skew: -0.5, kurtosis: 3.1, sharpe_per_trade: 0.1667,
            r_sha256: sha256('r'), weekly_r: {week_start: '2024-01-01', values: [1, -1]}};
        trials.finishTrial(start(dir, {purpose: 'has, a "comma"'}, {time: at(0)}),
            Object.assign({}, FINISH, {metrics: metrics}), {time: at(1)});
        trials.failTrial(start(dir, {config: {sizingMode: 'legacy'}}, {time: at(2)}),
            {error: new RangeError('bad\nrange')}, {time: at(3)});
        trials.finishTrial(start(dir, {config: {contextRules: 'legacy'}}, {time: at(4)}),
            Object.assign({}, FINISH, {metrics: null, metricsError: 'Error: no bars'}), {time: at(5)});
        start(dir, {config: {sizingMode: 'x'}}, {time: at(6)});
        const rows = trials.summaryTable(trials.buildTrials(trials.loadLedgers(dir)));
        expect(rows.map(r => r.status)).toEqual(['finished', 'failed', 'finished', 'abandoned']);
        expect(rows[0]).toMatchObject({n_trades: 12, mean_r: 0.25, sd_r: 1.5, skew: -0.5, kurtosis: 3.1,
            sharpe_per_trade: 0.1667, wall_seconds: 1.5, commit: COMMIT_A, dirty: false, family: 'zone-baseline',
            weekly_r: {week_start: '2024-01-01', values: [1, -1]}});
        expect(rows[1]).toMatchObject({error: 'RangeError: bad\nrange', n_trades: null, ledger_sha256: null});
        expect(rows[2]).toMatchObject({n_trades: null, metrics_error: 'Error: no bars'});
        expect(rows[3]).toMatchObject({ended_at: null, wall_seconds: null, error: null});
        const csv = trials.tableToCsv(rows).split('\n');
        expect(csv[0]).toBe(trials.TABLE_COLUMNS.join(','));
        expect(csv[1]).toContain('"has, a ""comma"""');
        expect(trials.tableToCsv(rows)).toContain('"RangeError: bad\nrange"');
        expect(csv[csv.length - 1]).toBe('');
    });
});

describe('writers, divergence and merging', () => {
    function copyDir(from, to) {
        fs.mkdirSync(to, {recursive: true});
        for (const f of fs.readdirSync(from)) fs.copyFileSync(path.join(from, f), path.join(to, f));
    }

    // Two branches start from one ledger. Each writes its own file. A git merge of the two folders keeps both.
    function diverge() {
        const base = freshDir();
        trials.finishTrial(start(base, {}, {writer: 'main', time: at(0)}), FINISH, {time: at(1)});
        const a = freshDir();
        const b = freshDir();
        copyDir(base, a);
        copyDir(base, b);
        const ha = start(a, {config: {sizingMode: 'legacy'}}, {writer: 'agent-a', time: at(10)});
        trials.finishTrial(ha, FINISH, {time: at(11)});
        const hb = start(b, {config: {contextRules: 'legacy'}}, {writer: 'agent-b', time: at(5)});
        trials.finishTrial(hb, FINISH, {time: at(6)});
        return {base, a, b};
    }

    test('two diverging ledgers merge by taking both files, with no conflict and every trial counted', () => {
        const {a, b} = diverge();
        const merged = freshDir();
        copyDir(a, merged);
        for (const f of fs.readdirSync(b)) {
            if (!fs.existsSync(path.join(merged, f))) fs.copyFileSync(path.join(b, f), path.join(merged, f));
        }
        // the shared history is byte-identical on both sides, so git merges it without a conflict
        const shared = (d) => fs.readFileSync(path.join(d, 'main.jsonl'), 'utf8');
        expect(shared(a)).toBe(shared(b));
        const view = trials.loadLedgers(merged);
        expect(view.ok).toBe(true);
        expect(view.files.map(f => f.writer)).toEqual(['agent-a', 'agent-b', 'main']);
        const list = trials.buildTrials(view);
        expect(trials.countTrials(list).overall).toMatchObject({started: 3, finished: 3, param_sets: 3});
        // merged order is by start time, then writer: main (0), agent-b (5), agent-a (10)
        expect(list.map(t => t.writer)).toEqual(['main', 'agent-b', 'agent-a']);
    });

    test('the merged view does not depend on the order the files were merged in', () => {
        const {a, b} = diverge();
        const one = freshDir();
        const two = freshDir();
        copyDir(a, one);
        copyDir(b, one);
        copyDir(b, two);
        copyDir(a, two);
        const v1 = trials.loadLedgers(one);
        const v2 = trials.loadLedgers(two);
        expect(v1.records).toEqual(v2.records);
        expect(trials.summaryTable(trials.buildTrials(v1))).toEqual(trials.summaryTable(trials.buildTrials(v2)));
    });

    test('a repeat across two writers is found in the merged view, though neither writer could see it', () => {
        const a = freshDir();
        const b = freshDir();
        const ha = start(a, {}, {writer: 'agent-a', time: at(0)});
        trials.finishTrial(ha, FINISH, {time: at(1)});
        const hb = start(b, {}, {writer: 'agent-b', time: at(5)});
        trials.finishTrial(hb, FINISH, {time: at(6)});
        expect(ha.record.repeat_of).toBeNull();
        expect(hb.record.repeat_of).toBeNull();
        const merged = freshDir();
        copyDir(a, merged);
        copyDir(b, merged);
        const list = trials.buildTrials(trials.loadLedgers(merged));
        expect(list.map(t => [t.writer, t.repeat_of, t.repeat_of_recorded])).toEqual([
            ['agent-a', null, null], ['agent-b', ha.trialId, null]]);
        expect(trials.countTrials(list).overall).toMatchObject({started: 2, repeats: 1, new_trials: 1});
        // and the next trial in the merged folder records it at write time
        expect(start(merged, {}, {writer: 'agent-c', time: at(9)}).record.repeat_of).toBe(ha.trialId);
    });

    test('one shared file would not merge: both branches extend the same line, and the chain breaks', () => {
        const base = freshDir();
        trials.finishTrial(start(base, {}, {time: at(0)}), FINISH, {time: at(1)});
        const a = freshDir();
        const b = freshDir();
        copyDir(base, a);
        copyDir(base, b);
        start(a, {config: {sizingMode: 'legacy'}}, {time: at(10)});
        start(b, {config: {contextRules: 'legacy'}}, {time: at(11)});
        const la = readLines(a);
        const lb = readLines(b);
        // a textual merge of the two files keeps both new lines
        writeLines(freshDir(), la.concat(lb.slice(2)));
        const dir = freshDir();
        writeLines(dir, la.concat(lb.slice(2)));
        const view = trials.loadLedgers(dir);
        expect(view.ok).toBe(false);
        expect(view.error).toMatch(/line 4/);
    });

    test('two checkouts that write one writer name fork its chain, and verification fails', () => {
        const base = freshDir();
        trials.finishTrial(start(base, {}, {time: at(0)}), FINISH, {time: at(1)});
        const a = freshDir();
        const b = freshDir();
        copyDir(base, a);
        copyDir(base, b);
        start(a, {config: {sizingMode: 'legacy'}}, {time: at(10)});
        start(b, {config: {contextRules: 'legacy'}}, {time: at(11)});
        expect(trials.loadLedgers(a).ok).toBe(true);
        expect(trials.loadLedgers(b).ok).toBe(true);
        const merged = freshDir();
        writeLines(merged, readLines(a).concat(readLines(b).slice(2)));
        expect(trials.loadLedgers(merged).ok).toBe(false);
    });

    test('a started line copied into another writer\'s file is refused: its id is tied to its writer', () => {
        const dir = freshDir();
        start(dir, {}, {writer: 'w1', time: at(0)});
        const rec = JSON.parse(readLines(dir, 'w1')[0]);
        rec.writer = 'w2';
        writeLines(dir, [JSON.stringify(rec)], 'w2');
        expect(trials.loadLedgers(dir).error).toMatch(/w2\.jsonl: line 1: trial_id does not match its inputs/);
    });

    test('an empty or missing ledger folder is an empty ledger', () => {
        const view = trials.loadLedgers(path.join(root, 'does-not-exist'));
        expect(view.ok).toBe(true);
        expect(view.records).toEqual([]);
        expect(trials.countTrials(trials.buildTrials(view)).overall.started).toBe(0);
    });
});

describe('locking', () => {
    test('the lock is removed after a write, and a stale lock is replaced', () => {
        const dir = freshDir();
        start(dir);
        expect(fs.readdirSync(dir)).toEqual(['w1.jsonl']);
        const lock = path.join(dir, 'w1.jsonl.lock');
        fs.writeFileSync(lock, '');
        const old = new Date(Date.now() - 120000);
        fs.utimesSync(lock, old, old);
        start(dir, {config: {sizingMode: 'legacy'}}, {time: at(1)});
        expect(fs.readdirSync(dir)).toEqual(['w1.jsonl']);
        expect(readLines(dir)).toHaveLength(2);
    });

    test('a lock that is held makes the write fail without touching the chain', () => {
        const dir = freshDir();
        start(dir);
        const before = readLines(dir);
        fs.writeFileSync(path.join(dir, 'w1.jsonl.lock'), '');
        expect(() => start(dir, {config: {sizingMode: 'legacy'}}, {time: at(1)}))
            .toThrow(expect.objectContaining({code: 'LOCKED'}));
        expect(readLines(dir)).toEqual(before);
    }, 20000);
});

describe('return statistics', () => {
    const trade = (r, exitMs) => ({r_multiple: r, exit_ms: exitMs, entry_ms: exitMs - 1000});

    test('mean, sample standard deviation, skew and kurtosis of the R multiples', () => {
        const window = {from_ms: Date.UTC(2024, 0, 3), to_ms: Date.UTC(2024, 0, 24)};
        const sym = trials.summariseReturns([2, -1, -1, 2].map((r, i) => trade(r, Date.UTC(2024, 0, 2 + i))), window);
        expect(sym.n_trades).toBe(4);
        expect(sym.mean_r).toBeCloseTo(0.5, 12);
        expect(sym.sd_r).toBeCloseTo(Math.sqrt(3), 12);
        expect(sym.skew).toBeCloseTo(0, 12);
        expect(sym.kurtosis).toBeCloseTo(1, 12);
        expect(sym.sharpe_per_trade).toBeCloseTo(0.5 / Math.sqrt(3), 12);
        const skewed = trials.summariseReturns([1, 1, 1, -3].map((r, i) => trade(r, Date.UTC(2024, 0, 2 + i))), window);
        expect(skewed.mean_r).toBeCloseTo(0, 12);
        expect(skewed.skew).toBeCloseTo(-6 / Math.pow(3, 1.5), 12);
        expect(skewed.kurtosis).toBeCloseTo(21 / 9, 12);
        expect(skewed.sharpe_per_trade).toBeCloseTo(0, 12);
    });

    test('the R series hash depends on the trades in exit order', () => {
        const window = {from_ms: Date.UTC(2024, 0, 1), to_ms: Date.UTC(2024, 0, 8)};
        const a = trials.summariseReturns([trade(1, 2000), trade(2, 1000)], window);
        const b = trials.summariseReturns([trade(2, 1000), trade(1, 2000)], window);
        const c = trials.summariseReturns([trade(2, 1000), trade(3, 2000)], window);
        expect(a.r_sha256).toBe(b.r_sha256);
        expect(a.r_sha256).toBe(sha256(JSON.stringify([2, 1])));
        expect(c.r_sha256).not.toBe(a.r_sha256);
    });

    test('weekly net R by exit week, weeks starting on Monday on or before the start', () => {
        // 2024-01-03 is a Wednesday: the first week starts on Monday 2024-01-01
        const window = {from_ms: Date.UTC(2024, 0, 3), to_ms: Date.UTC(2024, 0, 24)};
        const s = trials.summariseReturns([
            trade(1.5, Date.UTC(2024, 0, 2)), trade(1, Date.UTC(2024, 0, 9)), trade(-0.25, Date.UTC(2024, 0, 10, 5)),
            trade(2, Date.UTC(2024, 0, 23)), trade(5, Date.UTC(2024, 0, 30)),
        ], window);
        expect(s.weekly_r).toEqual({week_start: '2024-01-01', values: [1.5, 0.75, 0, 7]});
        // a Monday start stays on that Monday; a Sunday start goes back six days
        expect(trials.summariseReturns([], {from_ms: Date.UTC(2024, 0, 1), to_ms: Date.UTC(2024, 0, 2)}).weekly_r)
            .toEqual({week_start: '2024-01-01', values: [0]});
        const sunday = {from_ms: Date.UTC(2024, 0, 7), to_ms: Date.UTC(2024, 0, 8)};
        expect(trials.summariseReturns([], sunday).weekly_r.week_start).toBe('2024-01-01');
    });

    test('too few trades give null where the statistic is undefined; trades without R or exit are left out', () => {
        const window = {from_ms: Date.UTC(2024, 0, 1), to_ms: Date.UTC(2024, 0, 8)};
        expect(trials.summariseReturns([], window)).toMatchObject({n_trades: 0, mean_r: null, sd_r: null, skew: null,
            kurtosis: null, sharpe_per_trade: null});
        const one = trials.summariseReturns([trade(2, 1000)], window);
        expect(one).toMatchObject({n_trades: 1, mean_r: 2, sd_r: null, skew: null, sharpe_per_trade: null});
        const flat = trials.summariseReturns([1, 1, 1].map((r, i) => trade(r, 1000 + i)), window);
        expect(flat).toMatchObject({sd_r: 0, skew: null, kurtosis: null, sharpe_per_trade: null});
        const mixed = trials.summariseReturns([trade(1, 1000), {r_multiple: null, exit_ms: 5},
            {r_multiple: 2, exit_ms: null}], window);
        expect(mixed.n_trades).toBe(1);
    });
});

describe('run folders', () => {
    function runFolder(name, doc) {
        const dir = path.join(root, 'runs-' + counter, name);
        fs.mkdirSync(dir, {recursive: true});
        if (doc !== null) {
            fs.writeFileSync(path.join(dir, doc.file || 'manifest.json'), doc.text || JSON.stringify(doc.body));
        }
        return path.dirname(dir);
    }

    test('every run folder must name a trial in the ledger with the same config hash', () => {
        const dir = freshDir();
        const h = start(dir);
        const view = trials.loadLedgers(dir);
        const runs = runFolder('good', {body: {trial: {trial_id: h.trialId}, config_sha256: input().configHash}});
        runFolder('failed-run', {file: 'error.json',
            body: {trial: {trial_id: h.trialId}, config_sha256: input().configHash}});
        runFolder('no-trial', {body: {config_sha256: input().configHash}});
        runFolder('unknown-trial', {body: {trial: {trial_id: 'tr_' + '3'.repeat(16)}, config_sha256: 'x'}});
        runFolder('edited-config', {body: {trial: {trial_id: h.trialId}, config_sha256: sha256('other')}});
        runFolder('garbled', {text: '{nope'});
        runFolder('empty', null);
        const audit = trials.auditRuns(runs, view);
        expect(audit.checked).toBe(5);
        expect(audit.problems).toHaveLength(4);
        expect(audit.problems.join('\n')).toMatch(/no-trial: result without a trial id/);
        expect(audit.problems.join('\n')).toMatch(/unknown-trial: trial tr_3+ is not in the ledger/);
        expect(audit.problems.join('\n')).toMatch(/edited-config: config hash differs/);
        expect(audit.problems.join('\n')).toMatch(/garbled\/manifest\.json: not valid JSON/);
        expect(trials.auditRuns(path.join(root, 'no-runs'), view)).toEqual({checked: 0, problems: []});
    });
});

describe('git', () => {
    let repo;

    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
        {cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});

    beforeAll(() => {
        repo = path.join(root, 'repo');
        fs.mkdirSync(path.join(repo, 'eval', 'trials'), {recursive: true});
        git('init', '--quiet');
        git('symbolic-ref', 'HEAD', 'refs/heads/feature/x-1');
        fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
        fs.writeFileSync(path.join(repo, 'eval', 'trials', 'w1.jsonl'), 'committed\n');
        git('add', '-A');
        git('commit', '--quiet', '-m', 'first');
    });

    test('a clean tree has a commit and no difference', () => {
        const state = trials.readGitState(repo);
        expect(state.commit).toBe(git('rev-parse', 'HEAD').trim());
        expect(state).toMatchObject({dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null});
    });

    test('the ledger folder is not part of the code: writing a trial does not dirty the tree', () => {
        fs.appendFileSync(path.join(repo, 'eval', 'trials', 'w1.jsonl'), 'more\n');
        fs.writeFileSync(path.join(repo, 'eval', 'trials', 'w2.jsonl'), 'new file\n');
        expect(trials.readGitState(repo).dirty).toBe(false);
        git('checkout', '--', 'eval/trials/w1.jsonl');
        fs.rmSync(path.join(repo, 'eval', 'trials', 'w2.jsonl'));
    });

    test('a tracked change and an untracked file make it dirty, and the difference is pinned', () => {
        fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
        fs.writeFileSync(path.join(repo, 'new-strategy.js'), 'x\n');
        const one = trials.readGitState(repo);
        expect(one.dirty).toBe(true);
        expect(one.dirty_count).toBe(2);
        expect(one.dirty_paths).toEqual(['M a.txt'.slice(2), 'new-strategy.js'].map(p => p.trim()));
        expect(one.dirty_sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(trials.readGitState(repo).dirty_sha256).toBe(one.dirty_sha256);
        fs.writeFileSync(path.join(repo, 'new-strategy.js'), 'y\n');
        expect(trials.readGitState(repo).dirty_sha256).not.toBe(one.dirty_sha256);
        git('checkout', '--', 'a.txt');
        fs.rmSync(path.join(repo, 'new-strategy.js'));
        expect(trials.readGitState(repo).dirty).toBe(false);
    });

    test('outside a git repository the state is unknown', () => {
        expect(trials.readGitState(os.tmpdir())).toMatchObject({commit: null, dirty: null});
        expect(trials.branchWriter(os.tmpdir())).toBeNull();
    });

    test('the writer defaults to the branch name made safe; a detached head has none', () => {
        expect(trials.branchWriter(repo)).toBe('feature-x-1');
        const sha = git('rev-parse', 'HEAD').trim();
        git('checkout', '--quiet', '--detach', sha);
        expect(trials.branchWriter(repo)).toBeNull();
        git('symbolic-ref', 'HEAD', 'refs/heads/feature/x-1');
        expect(() => trials.startTrial(input(), {trialsDir: freshDir(), git: CLEAN, time: at(0), cwd: os.tmpdir()}))
            .toThrow(expect.objectContaining({code: 'NO_WRITER'}));
        const dir = freshDir();
        trials.startTrial(input(), {trialsDir: dir, git: CLEAN, time: at(0), cwd: repo});
        expect(fs.readdirSync(dir)).toEqual(['feature-x-1.jsonl']);
    });

    test('the committed ledger files of a ref can be read back', () => {
        expect(trials.readRefFiles('HEAD', repo)).toEqual({'w1.jsonl': 'committed\n'});
        expect(() => trials.readRefFiles('no-such-ref', repo)).toThrow(expect.objectContaining({code: 'BAD_REF'}));
        expect(() => trials.readRefFiles('--upload-pack=x', repo)).toThrow(/Invalid git ref/);
    });
});

describe('the command', () => {
    function lines(argv, extra) {
        const out = [];
        const code = cli.run(argv, (l) => out.push(l), extra);
        return {code, out};
    }

    function populated() {
        const dir = freshDir();
        trials.finishTrial(start(dir, {}, {time: at(0)}), FINISH, {time: at(1)});
        trials.finishTrial(start(dir, {}, {time: at(2)}), FINISH, {time: at(3)});
        trials.failTrial(start(dir, {family: 'slow-trend', config: {sizingMode: 'legacy'}}, {time: at(4)}),
            {error: new Error('x')}, {time: at(5)});
        start(dir, {family: 'slow-trend', config: {contextRules: 'legacy'}}, {time: at(6)});
        return dir;
    }

    test('prints the chain state, the overall counts and the counts per family', () => {
        const dir = populated();
        const {code, out} = lines(['--dir', dir]);
        expect(code).toBe(0);
        const text = out.join('\n');
        expect(text).toMatch(/ledger files: +1 \(w1\)/);
        expect(text).toMatch(/records: +7/);
        expect(text).toMatch(/chains verify: +yes/);
        expect(text).toMatch(
            /trials: +started 4 \(new 3, repeats 1\), finished 2, failed 1, abandoned 1; parameter sets 3/);
        expect(text).toMatch(/family slow-trend: +started 2 .*failed 1, abandoned 1/);
        expect(text).toMatch(/family zone-baseline: +started 2 \(new 1, repeats 1\)/);
        expect(text).not.toMatch(/parameter sets of/);
    });

    test('--sets lists the parameter sets of each family', () => {
        const dir = populated();
        const text = lines(['--dir', dir, '--sets']).out.join('\n');
        expect(text).toMatch(/parameter sets of slow-trend:\n  [0-9a-f]{12} {2}trials 1 .*params\.sizingMode/);
        expect(text).toMatch(/parameter sets of zone-baseline:\n  [0-9a-f]{12} {2}trials 2 /);
    });

    test('exits 1 and says why when a chain does not verify', () => {
        const dir = populated();
        const l = readLines(dir);
        writeLines(dir, [l[0], l[2], l[3]]);
        const {code, out} = lines(['--dir', dir]);
        expect(code).toBe(1);
        expect(out.join('\n')).toMatch(/chains verify: +NO \(w1\.jsonl: line 2/);
        expect(out.join('\n')).not.toMatch(/started \d/);
        expect(() => lines(['--dir', dir, '--table', 'csv'])).toThrow(/does not verify/);
    });

    test('--table prints only the table, as CSV or JSON', () => {
        const dir = populated();
        const csv = lines(['--dir', dir, '--table', 'csv']);
        expect(csv.code).toBe(0);
        expect(csv.out).toHaveLength(1);
        expect(csv.out[0].split('\n')[0]).toBe(trials.TABLE_COLUMNS.join(','));
        expect(csv.out[0].split('\n')).toHaveLength(5);
        const json = JSON.parse(lines(['--dir', dir, '--table', 'json']).out[0]);
        expect(json.map(r => r.status)).toEqual(['finished', 'finished', 'failed', 'abandoned']);
        expect(json[1].repeat_of).toBe(json[0].trial_id);
    });

    test('--against needs the files to extend the reference copy', () => {
        const dir = populated();
        const full = {'w1.jsonl': fs.readFileSync(path.join(dir, 'w1.jsonl'), 'utf8')};
        expect(lines(['--dir', dir, '--against', 'origin/master'], {readReference: () => full}).code).toBe(0);
        writeLines(dir, readLines(dir).slice(0, 5));
        const cut = lines(['--dir', dir, '--against', 'origin/master'], {readReference: () => full});
        expect(cut.code).toBe(1);
        expect(cut.out.join('\n')).toMatch(/compared against: +origin\/master/);
        expect(cut.out.join('\n')).toMatch(/fewer lines than the reference copy/);
    });

    test('--runs fails when a run folder was not run through the ledger', () => {
        const dir = populated();
        const runs = path.join(root, 'cli-runs');
        fs.mkdirSync(path.join(runs, 'orphan'), {recursive: true});
        fs.writeFileSync(path.join(runs, 'orphan', 'manifest.json'), JSON.stringify({config_sha256: 'x'}));
        const {code, out} = lines(['--dir', dir, '--runs', runs]);
        expect(code).toBe(1);
        expect(out.join('\n')).toMatch(/run folders checked: +1/);
        expect(out.join('\n')).toMatch(/PROBLEM orphan: result without a trial id/);
        expect(lines(['--dir', dir, '--runs', path.join(root, 'cli-no-runs')]).code).toBe(0);
    });

    test('arguments', () => {
        expect(cli.parseArgs(['--dir', 'd', '--sets', '--table', 'json', '--against', 'r', '--runs', 'x']))
            .toEqual({dir: 'd', sets: true, table: 'json', against: 'r', runs: 'x'});
        expect(() => cli.parseArgs(['--bogus'])).toThrow(/Unexpected argument/);
        expect(() => cli.parseArgs(['--table', 'xml'])).toThrow(/csv or json/);
        expect(lines(['--help']).out[0]).toMatch(/^Usage/);
        const empty = lines(['--dir', path.join(root, 'nothing-here')]);
        expect(empty.code).toBe(0);
        expect(empty.out.join('\n')).toMatch(/ledger files: +0 \(none\)/);
    });
});

describe('the committed ledger', () => {
    // The CI check: the files committed under eval/trials/ must verify as chains.
    test('verifies', () => {
        const view = trials.loadLedgers(trials.DEFAULT_TRIALS_DIR);
        expect(view.error).toBeNull();
        expect(view.ok).toBe(true);
        for (const f of view.files) {
            expect(f.ok).toBe(true);
            expect(f.head).toMatch(/^[0-9a-f]{64}$/);
        }
    });

    test('holds no local absolute path in any record (the repo is public)', () => {
        expect(trials.findLocalPathRecords(trials.loadLedgers(trials.DEFAULT_TRIALS_DIR))).toEqual([]);
    });

    test('t134 collapses matching results within each window and retains distinct results', () => {
        // Deltas, not totals: later ledger files must not break this test
        const view = trials.loadLedgers(trials.DEFAULT_TRIALS_DIR);
        const list = trials.buildTrials(view);
        const withoutT134 = list.filter(t => !t.writer.startsWith('t134-bounded-bars'));
        expect(list.length - withoutT134.length).toBe(42);
        const all = trials.countTrials(list).overall;
        const rest = trials.countTrials(withoutT134).overall;
        expect(all.distinct_configurations - rest.distinct_configurations).toBe(19);
        expect(all.new_trials - rest.new_trials).toBe(41);
        expect(all.duplicate_records).toBe(all.new_trials - all.distinct_configurations);
        expect(all.distinct_configurations).toBeLessThan(all.new_trials);
        const rows = trials.summaryTable(list.filter(trial => trial.writer.startsWith('t134-bounded-bars')));
        const keys = trials.configurationKeys(rows);
        const first = rows.findIndex(row => row.purpose.includes('six-week'));
        const sameWindow = row => row.param_hash === rows[first].param_hash && row.from === rows[first].from &&
            row.to === rows[first].to;
        const identical = rows.findIndex((row, i) => i > first && sameWindow(row) &&
            row.commit !== rows[first].commit && row.r_sha256 === rows[first].r_sha256);
        const different = rows.findIndex((row, i) => i > first && sameWindow(row) &&
            row.commit !== rows[first].commit && row.r_sha256 !== rows[first].r_sha256);
        expect(identical).toBeGreaterThan(first);
        expect(different).toBeGreaterThan(first);
        expect(keys[identical]).toBe(keys[first]);
        expect(keys[different]).not.toBe(keys[first]);
        const key = row => JSON.stringify([row.family, row.strategy, row.param_hash]);
        const earlier = new Set(trials.summaryTable(withoutT134).filter(row => !row.amended).map(key));
        const added = new Set(trials.summaryTable(list).filter(row => !row.amended).map(key)
            .filter(config => !earlier.has(config)));
        const hash = 'cbe724c664978ae0977e32c8faf061c5a1034742f181dcc09d023a5b67346aef';
        expect(added).toEqual(new Set([key({family: 'zone-baseline', strategy: 'zones', param_hash: hash})]));
        expect(earlier.has(key({family: 'v03-zone-break', strategy: 'zones', param_hash: hash}))).toBe(true);
    });

    test('the benchmark trials committed with PR #142 are unchanged, and are not amend records', () => {
        const view = trials.loadLedgers(trials.DEFAULT_TRIALS_DIR);
        const own = view.records.filter(r => r.writer === 'v05a-tsmom-benchmark');
        expect(own.slice(0, 4).map(r => [r.stage, r.trial_id, r.v])).toEqual([
            ['started', 'tr_470803881dd1e3c9', 1], ['finished', 'tr_470803881dd1e3c9', 1],
            ['started', 'tr_de28070d71a19360', 1], ['finished', 'tr_de28070d71a19360', 1]]);
        expect(own.some(r => r.stage === 'amend')).toBe(false);
    });

    test('the five benchmark runs that were not in the ledger are counted as amended trials citing #142', () => {
        const view = trials.loadLedgers(trials.DEFAULT_TRIALS_DIR);
        const amended = trials.buildTrials(view).filter(t => t.writer === 'amend-pr142-tsmom-benchmark');
        expect(amended).toHaveLength(5);
        for (const t of amended) {
            expect(t).toMatchObject({status: 'amended', amended: true, repeat_of: null, family: 'v05-tsmom'});
            expect(t.started.source).toMatch(/gitchrisqueen\/trading-app#142/);
            expect(t.started.added_by).not.toBe('');
        }
        const labels = amended.map(t => t.started.run_label);
        expect(labels).toEqual(['smoke-3-month-long-short', 'full-long-short-199ac97', 'full-long-only-199ac97',
            'set-aside-record-1', 'set-aside-record-2']);
        // what PR #142 does not say is marked unknown, with the reason, and not invented
        expect(amended[0].started).toMatchObject({config_hash: null, commit: null});
        expect(Object.keys(amended[3].started.unknown).sort()).toEqual(['commit', 'config_hash', 'param_hash']);
        expect(amended[1].started.commit).toBe('199ac979a998a19e788853dcf479e70de06d50bc');
        const family = trials.countTrials(trials.buildTrials(view)).families['v05-tsmom'];
        expect(family.amended).toBeGreaterThanOrEqual(5);
        expect(family.started).toBeGreaterThanOrEqual(family.finished + family.amended);
    });

    test('the folder is tracked, so a checkout always has it', () => {
        expect(fs.existsSync(path.join(trials.DEFAULT_TRIALS_DIR, '.gitkeep')) ||
            fs.readdirSync(trials.DEFAULT_TRIALS_DIR).some(f => f.endsWith('.jsonl'))).toBe(true);
    });
});

describe('CSV formula cell neutralisation (#171)', () => {
    test('prefixes text cells starting with =, +, - or @ with a quote and leaves negative numbers alone', () => {
        const csv = trials.tableToCsv([
            {run_id: 'r1', purpose: '=CMD|"/C calc"!A0', mean_r: -1.5},
            {run_id: 'r2', purpose: '-2+3', mean_r: 2.5},
            {run_id: 'r3', purpose: '+SUM(A1:A2)', mean_r: 0},
            {run_id: 'r4', purpose: '@HYPERLINK("http://x")', mean_r: 0}
        ]);
        expect(csv).toContain("'=CMD|");
        expect(csv).toContain(',-1.5,');
        expect(csv).toContain("'-2+3");
        expect(csv).toContain("'+SUM(A1:A2)");
        expect(csv).toContain("'@HYPERLINK");
    });

    test('prefixes a leading tab or carriage return, before the quoting', () => {
        const csv = trials.tableToCsv([
            {run_id: 'r1', purpose: '\t=1+1'},
            {run_id: 'r2', purpose: '\r=1+1'}
        ]);
        expect(csv).toContain(",,,'\t=1+1,");
        expect(csv).toContain('"\'\r=1+1"');
    });

    test('prefixes a numeric-looking string, and leaves a number alone', () => {
        const csv = trials.tableToCsv([{run_id: 'r1', purpose: '-1.5', mean_r: -1.5}]);
        expect(csv).toContain("'-1.5");
        expect(csv).toContain(',-1.5,');
        expect(csv.match(/-1\.5/g)).toHaveLength(2);
        expect(csv.match(/'-1\.5/g)).toHaveLength(1);
    });

    test('prefixes an object or array that prints as text starting with a formula character', () => {
        const row = {run_id: 'r1', purpose: 'p', metrics_error: ['=1+1'], error: {toString: () => '@x'}};
        const csv = trials.tableToCsv([row]);
        expect(csv).toContain("'=1+1");
        expect(csv).toContain("'@x");
    });

    test('does not prefix ordinary text, a leading space, or a formula character that is not first', () => {
        const csv = trials.tableToCsv([{run_id: 'r1', purpose: 'a=b, c-d @e'}, {run_id: 'r2', purpose: ' =x'}]);
        expect(csv).toContain('"a=b, c-d @e"');
        expect(csv).toContain(' =x');
        expect(csv).not.toContain("' =x");
    });
});
