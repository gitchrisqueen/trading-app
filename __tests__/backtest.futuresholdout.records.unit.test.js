/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The futures holdout command with the private records store (issue #572, rulings 292 and 293): every record of the
 * read is written in the store; the public tree changes only by the hash file the records command writes; the gate
 * refuses a store that is not clean, not published or not the published one; the re-run rules work unchanged in the
 * store. Synthetic fixtures only (fixtures/cme-holdout-scenario.js) and temporary git repositories; no network.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const holdout = require('../src/backtest/futuresholdout');
const records = require('../src/backtest/recordsstore');
const recordsCli = require('../scripts/eval/futures-records');
const {writeHoldoutScenario} = require('./fixtures/cme-holdout-scenario');
const {makeSetup, scoreRecord, codeOf} = require('./fixtures/futures-holdout-setup');
const {git, makeStore, addSalt, commitAll, SALT} = require('./fixtures/records-store');
const {SYNTHETIC_OVERLAY} = require('./fixtures/calendar-overlay');

const [A1, A2] = holdout.ATTEMPTS;
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const SCORE = 'fsd-scores/fsd-score-a1/futures-score.json';
const SETS = 'holdout/sets.json';
let root;
let fixture;
const cleanup = [];

beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'futures-records-data-'));
    fixture = writeHoldoutScenario(path.join(root, 'cme'));
});

afterAll(() => {
    fs.rmSync(root, {recursive: true, force: true});
    for (const dir of cleanup) fs.rmSync(dir, {recursive: true, force: true});
});

/** Every file under `dir` with its sha256 (the public tree as it stands). */
function snapshot(dir) {
    const out = {};
    const walk = (d) => {
        for (const e of fs.readdirSync(d, {withFileTypes: true})) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p);
            else out[path.relative(dir, p)] = sha256(fs.readFileSync(p));
        }
    };
    walk(dir);
    return out;
}

/**
 * A scratch public layout (makeSetup) whose records live in a store: the score record and the sets file are files of
 * the store, committed, and the hash file is published in the public layout. No seam names a record folder.
 */
function storeSetup() {
    const s = makeSetup(fixture.dataset, fixture.window);
    const store = addSalt(makeStore());
    cleanup.push(s.dir, store);
    const write = (rel, text) => {
        fs.mkdirSync(path.dirname(path.join(store, rel)), {recursive: true});
        fs.writeFileSync(path.join(store, rel), text);
    };
    write(SCORE, JSON.stringify(scoreRecord({manifest: s.manifest, configs: s.configs}), null, 2) + '\n');
    write(SETS, fs.readFileSync(s.paths.sets));
    // The dataset's calendar overlay is a record of the store too (issue #571); the dataset keeps its copy
    write('calendar-overlay.json', fs.readFileSync(SYNTHETIC_OVERLAY));
    // The score and sets of the scratch layout are not used: the store's are
    fs.rmSync(s.paths.score);
    fs.rmSync(s.paths.sets);
    const publish = () => {
        commitAll(store, 'records');
        const printed = [];
        expect(recordsCli.run(['--records-dir', store, '--write'], (m) => printed.push(m),
            {repoRoot: s.dir, git: s.git})).toBe(0);
        return printed;
    };
    publish();
    const {evalDir, recordDir, out, ...rest} = s.options;
    // The recompute (issue #529) returns the store's committed record; it is given the cells inside the store
    const rescoreCalls = [];
    const rescore = (specs, scoreOptions, env) => {
        rescoreCalls.push({specs, scoreOptions, env});
        return JSON.parse(fs.readFileSync(path.join(store, SCORE), 'utf8'));
    };
    const options = Object.assign(rest, {recordsDir: store, score: path.join(store, SCORE),
        sets: path.join(store, SETS), deps: Object.assign({}, rest.deps, {rescore})});
    return {s, store, options, publish, rescoreCalls};
}

const storeFile = (store, rel) => path.join(store, rel);
const accessLog = (store) => {
    const file = storeFile(store, 'eval/futures-access.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [];
};

describe('a read with the records store', () => {
    test('every record goes to the store; the public tree changes only by the hash file', async () => {
        const {s, store, options, rescoreCalls} = storeSetup();
        const hashFile = path.join(s.dir, records.HASH_FILE);
        expect(fs.readFileSync(hashFile, 'utf8')).toMatch(/^# T28 futures records: salted sha256 only/);
        const before = snapshot(s.dir);
        const out = await holdout.runFuturesHoldout(options);
        expect(out.doc.attempt_id).toBe(A1);
        // The recompute read the cells and the ledger of the store: its trial ledger is one of the folders read
        const real = fs.realpathSync(store);
        expect(rescoreCalls[0].env.recordsRoot).toBe(real);
        expect(rescoreCalls[0].specs[0].walkForward).toBe(path.join(real, 'walkforward/fsd-es-daily-a1'));
        expect(rescoreCalls[0].scoreOptions.trialsDir).toEqual([path.join(s.dir, 'eval', 'trials'),
            path.join(real, 'eval', 'trials')]);
        // Nothing was written in the public tree: not one file added, removed or changed
        expect(snapshot(s.dir)).toEqual(before);
        // The access log, the record, the marker, the result and the run folders are in the store
        expect(accessLog(store)).toHaveLength(2);
        for (const rel of [`eval/futures-holdout/${A1}.record.json`, `eval/futures-holdout/${A1}.emitted`,
            `eval/futures-holdout/${A1}.result.json`, `runs/${A1}/es-daily/ledger.json`]) {
            expect(fs.existsSync(storeFile(store, rel))).toBe(true);
        }
        const record = JSON.parse(fs.readFileSync(storeFile(store, `eval/futures-holdout/${A1}.record.json`)));
        expect(record).toMatchObject({status: 'finished', score: {file: SCORE}, sets: {file: SETS}});
        // The lock is gone: no .holdout.lock in the store or the public tree
        expect(fs.existsSync(storeFile(store, 'eval/futures-holdout/.holdout.lock'))).toBe(false);
    }, 120000);

    test('the hash file lists the store head and each record, with the bulk folders as one digest each', async () => {
        const {s, store, options, publish} = storeSetup();
        await holdout.runFuturesHoldout(options);
        publish();
        const text = fs.readFileSync(path.join(s.dir, records.HASH_FILE), 'utf8');
        const parsed = records.parseHashFile(text);
        expect(parsed.head).toBe(git(store, 'rev-parse', 'HEAD').trim());
        expect([...parsed.entries.keys()]).toEqual(['calendar-overlay.json', 'eval/futures-access.jsonl',
            `eval/futures-holdout/${A1}.emitted`, `eval/futures-holdout/${A1}.record.json`,
            `eval/futures-holdout/${A1}.result.json`, SCORE, SETS, 'runs/']);
        expect(parsed.entries.get(SCORE)).toBe(records.saltedDigest(SALT, fs.readFileSync(storeFile(store, SCORE))));
        expect(parsed.entries.has(records.SALT_FILE)).toBe(false);
        expect(text).not.toContain(SALT);
        // The sets file has 5^6 possible contents: none of their plain sha256s is in the public file
        const choices = ['c01', 'c02', 'c03', 'c04', null];
        const keys = ['es-daily', 'es-hourly', 'nq-daily', 'nq-hourly', 'gc-daily', 'gc-hourly'];
        let tried = 0;
        const walk = (i, value) => {
            if (i === keys.length) {
                tried++;
                for (const t of [JSON.stringify(value) + '\n', JSON.stringify(value), JSON.stringify(value, null, 2),
                    JSON.stringify(value, null, 2) + '\n']) {
                    expect(text.includes(sha256(t))).toBe(false);
                }
                return;
            }
            for (const o of choices) walk(i + 1, Object.assign({}, value, {[keys[i]]: o}));
        };
        walk(0, {});
        expect(tried).toBe(15625);
        expect(parsed.entries.get(SETS)).toBe(records.saltedDigest(SALT, fs.readFileSync(storeFile(store, SETS))));
        // No run folder, cell or window name is in the public file
        expect(text).not.toMatch(/es-daily|replay-output/);
        // The same check the gate makes, from the command line
        const printed = [];
        expect(recordsCli.run(['--records-dir', store, '--check'], (m) => printed.push(m),
            {repoRoot: s.dir, git: s.git})).toBe(0);
        expect(printed[0]).toMatch(/^The records store matches eval\/futures-records\.sha256: store head [0-9a-f]{40}/);
    }, 120000);
});

describe('the gate refuses the store before the lock, with nothing read or written', () => {
    /** Expect `code`, no access-log line, no record and no lock. */
    async function refuses(setup, code, options = setup.options) {
        const lines = accessLog(setup.store).length;
        expect(await codeOf(holdout.runFuturesHoldout(options))).toBe(code);
        expect(accessLog(setup.store)).toHaveLength(lines);
        expect(fs.existsSync(storeFile(setup.store, 'eval/futures-holdout/.holdout.lock'))).toBe(false);
        expect(fs.existsSync(storeFile(setup.store, `eval/futures-holdout/${A1}.record.json`))).toBe(false);
    }

    test('no store, a missing one, a wrong mode, one inside the public tree, not git, with a remote', async () => {
        const x = storeSetup();
        await refuses(x, 'RECORDS_DIR_MISSING', Object.assign({}, x.options, {recordsDir: undefined}));
        await refuses(x, 'RECORDS_DIR_MISSING', Object.assign({}, x.options, {recordsDir: path.join(x.store, 'no')}));
        fs.chmodSync(x.store, 0o750);
        await refuses(x, 'RECORDS_DIR_MODE');
        fs.chmodSync(x.store, 0o700);
        const inside = makeStore(path.join(x.s.dir, 'records'));
        await refuses(x, 'RECORDS_DIR_INSIDE_REPO', Object.assign({}, x.options, {recordsDir: inside}));
        fs.rmSync(inside, {recursive: true, force: true});
        const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'records-plain-'));
        cleanup.push(plain);
        fs.chmodSync(plain, 0o700);
        await refuses(x, 'RECORDS_NOT_GIT', Object.assign({}, x.options, {recordsDir: plain}));
        git(x.store, 'remote', 'add', 'origin', 'https://example.invalid/x.git');
        await refuses(x, 'RECORDS_HAS_REMOTE');
    }, 120000);

    test('the dataset\'s calendar overlay differs from the one the store records and publishes (#571)', async () => {
        const x = storeSetup();
        const doc = JSON.parse(fs.readFileSync(SYNTHETIC_OVERLAY, 'utf8'));
        doc.entries[0].closeMinuteCt += 1;
        fs.writeFileSync(storeFile(x.store, 'calendar-overlay.json'), JSON.stringify(doc));
        x.publish();
        await refuses(x, 'OVERLAY_HASH');
        expect(fs.readFileSync(path.join(x.s.dir, records.HASH_FILE), 'utf8')).toMatch(/ {2}calendar-overlay\.json$/m);
    }, 120000);

    test('a dirty store, an unpublished commit, an edited record, an unlisted record, a public record', async () => {
        const x = storeSetup();
        fs.writeFileSync(storeFile(x.store, 'stray.txt'), 'x\n');
        await refuses(x, 'RECORDS_DIRTY');
        commitAll(x.store, 'stray');
        await refuses(x, 'RECORDS_HEAD_MISMATCH');
        x.publish();
        // A hash file edited by hand to name another sha256 for the score record
        const file = path.join(x.s.dir, records.HASH_FILE);
        const good = fs.readFileSync(file, 'utf8');
        const hex = records.parseHashFile(good).entries.get(SCORE);
        fs.writeFileSync(file, good.replace(hex, 'e'.repeat(64)));
        await refuses(x, 'RECORDS_HASH_MISMATCH');
        fs.writeFileSync(file, good.split('\n').filter((l) => !l.endsWith('stray.txt')).join('\n'));
        await refuses(x, 'RECORDS_UNLISTED');
        fs.writeFileSync(file, good);
        x.s.state.publicRecords = 'eval/futures-access.jsonl\n';
        await refuses(x, 'PUBLIC_RECORD');
        x.s.state.publicRecords = '';
        x.s.state.tracked = false;
        await refuses(x, 'RECORDS_HASH_FILE_MISSING');
    }, 120000);

    test('a lock a killed command left in the store: RECORDS_DIRTY names it; nothing is read or written', async () => {
        const x = storeSetup();
        const lock = storeFile(x.store, 'eval/futures-holdout/.holdout.lock');
        fs.mkdirSync(path.dirname(lock), {recursive: true});
        fs.writeFileSync(lock, 'stale\n');
        let error = null;
        await holdout.runFuturesHoldout(x.options).catch((e) => {
            error = e;
        });
        expect(error).toMatchObject({code: 'RECORDS_DIRTY'});
        expect(error.message).toMatch(/eval\/futures-holdout\/\.holdout\.lock\)\. A lock file /);
        expect(error.message).toMatch(/trash the lock; never commit it/);
        expect(accessLog(x.store)).toHaveLength(0);
        expect(fs.existsSync(storeFile(x.store, `eval/futures-holdout/${A1}.record.json`))).toBe(false);
        expect(fs.readFileSync(lock, 'utf8')).toBe('stale\n');
        expect(() => holdout.logRerunCause(Object.assign({}, x.options, {cause: 'x'})))
            .toThrow(expect.objectContaining({code: 'RECORDS_DIRTY'}));
        // The documented recovery: trash the lock, run again
        fs.rmSync(lock);
        expect((await holdout.runFuturesHoldout(x.options)).doc.attempt_id).toBe(A1);
    }, 120000);

    test('a score record or sets file the store does not track is refused', async () => {
        const x = storeSetup();
        const copy = storeFile(x.store, 'loose/score.json');
        fs.mkdirSync(path.dirname(copy));
        fs.copyFileSync(storeFile(x.store, SCORE), copy);
        fs.writeFileSync(storeFile(x.store, '.git/info/exclude'), 'loose/\n');
        // An untracked score copy inside the store: even when git ignores it, the store is not clean
        await refuses(x, 'RECORDS_DIRTY', Object.assign({}, x.options, {score: copy}));
        fs.rmSync(path.dirname(copy), {recursive: true});
        fs.writeFileSync(storeFile(x.store, '.git/info/exclude'), '');
        const outside = path.join(x.s.dir, 'x.json');
        fs.copyFileSync(storeFile(x.store, SCORE), outside);
        await refuses(x, 'SCORE_NOT_COMMITTED', Object.assign({}, x.options, {score: outside}));
        await refuses(x, 'SETS_NOT_COMMITTED', Object.assign({}, x.options, {sets: x.s.paths.docPath}));
    }, 120000);
});

describe('the re-run rules work unchanged in the store', () => {
    test('an interrupted first attempt, its cause and the one re-run, each step published first', async () => {
        const x = storeSetup();
        const killed = Object.assign({}, x.options, {deps: Object.assign({}, x.options.deps,
            {replayInMemory: async () => {
                x.s.proc.emit('SIGTERM', 'SIGTERM');
                throw new Error('the process is going away');
            }})});
        await holdout.runFuturesHoldout(killed).catch(() => {});
        expect(accessLog(x.store)).toHaveLength(1);
        // The cause needs the store as published: dirty first, then published
        expect(() => holdout.logRerunCause(Object.assign({}, x.options, {cause: 'the host rebooted'})))
            .toThrow(expect.objectContaining({code: 'RECORDS_DIRTY'}));
        x.publish();
        const cause = holdout.logRerunCause(Object.assign({}, x.options, {cause: 'the host rebooted'}));
        expect(cause).toMatchObject({seq: 2, event: 'rerun-cause', attempt: A2});
        expect(await codeOf(holdout.runFuturesHoldout(x.options))).toBe('RECORDS_DIRTY');
        x.publish();
        const out = await holdout.runFuturesHoldout(x.options);
        expect(out.doc.attempt_id).toBe(A2);
        expect(accessLog(x.store)).toHaveLength(4);
        x.publish();
        expect(await codeOf(holdout.runFuturesHoldout(x.options))).toBe('THIRD_READ');
    }, 120000);
});
