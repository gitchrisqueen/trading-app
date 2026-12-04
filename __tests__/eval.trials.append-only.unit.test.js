/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The trial ledger only grows (issue #170, docs/eval-trials.md "When the append-only check runs"): no file under
 * eval/trials/ may lose a file, lose a line or change a line compared with the default branch. The comparison is
 * the one `npm run eval:trials -- --against <ref>` makes (checkAgainst, readRefFiles in src/backtest/trials.js);
 * this file only decides which ref to use and what to do when there is none. The ledger used by the unit tests is
 * a temporary folder.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {execFileSync} = require('child_process');

const trials = require('../src/backtest/trials');
const amendCli = require('../scripts/eval/amend');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_REF = 'origin/master';
const git = (args) => execFileSync('git', args,
    {cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']});

/**
 * Pick the committed copy to compare with. EVAL_TRIALS_REF names an exact ref or commit and is used as it is.
 * Otherwise it is the merge base of HEAD and origin/master, so a branch that has not caught up with files other
 * PRs added since it was cut is not blamed for them. Returns {ref} or {unavailable: <why>}.
 */
function resolveReference(env, run) {
    const explicit = env.EVAL_TRIALS_REF;
    try {
        if (explicit) return {ref: run(['rev-parse', '--verify', '--quiet', `${explicit}^{commit}`]).trim()};
        return {ref: run(['merge-base', 'HEAD', DEFAULT_REF]).trim()};
    } catch (error) {
        let shallow = false;
        try {
            shallow = run(['rev-parse', '--is-shallow-repository']).trim() === 'true';
        } catch (inner) {
            shallow = false;
        }
        const wanted = explicit || `the merge base of HEAD and ${DEFAULT_REF}`;
        return {unavailable: `cannot find ${wanted} in this ${shallow ? 'shallow ' : ''}checkout, so the ledger ` +
            'was NOT compared with the default branch (fetch it, or set EVAL_TRIALS_REF to a commit that is here)'};
    }
}

/** Compare a ledger folder with the committed copy. Returns {ok, error, files} (files = reference file count). */
function compareWithReference(ref, trialsDir, readRef = trials.readRefFiles) {
    const reference = readRef(ref);
    const check = trials.checkAgainst(trials.loadLedgers(trialsDir).texts, reference);
    return {ok: check.ok, error: check.error, files: Object.keys(reference).length};
}

// ------------------------------------------------------------------ the check on the real ledger

const resolved = resolveReference(process.env, git);
const required = process.env.EVAL_TRIALS_REQUIRE_REF === '1';

describe('the committed ledger only grows', () => {
    if (resolved.unavailable && !required) {
        // A visible skip, never a silent pass: the run output lists it as skipped, with the reason in the name
        test.skip(`SKIPPED, not compared: ${resolved.unavailable}`, () => {});
    } else {
        test('no ledger file, line or record was removed or changed since the default branch', () => {
            if (resolved.unavailable) {
                throw new Error(`EVAL_TRIALS_REQUIRE_REF=1 and ${resolved.unavailable}`);
            }
            const result = compareWithReference(resolved.ref, trials.DEFAULT_TRIALS_DIR);
            expect({error: result.error}).toEqual({error: null});
            expect(result.files).toBeGreaterThan(0);
        });
    }
});

// ------------------------------------------------------------------ the check itself, on injected references

describe('the append-only comparison', () => {
    const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
    const CLEAN = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
    const FINISH = {ledgerSha256: sha256('ledger'), wallSeconds: 1.5, summary: {bars_replayed: 10}, metrics: null};
    const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
    const at = (minutes) => new Date(T0 + minutes * 60000);
    let root;
    let counter = 0;

    beforeAll(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'trials-append-only-'));
    });

    afterAll(() => {
        fs.rmSync(root, {recursive: true, force: true});
    });

    function trial(dir, writer, minutes) {
        const config = {instrument: 'BTC-PERPETUAL', contextRules: 'spec', sizingMode: 'spec', minutes};
        const params = {riskPct: 0.01, minutes};
        const handle = trials.startTrial({
            family: 'append-only', purpose: 'unit test', runId: `run-${minutes}`, config,
            configHash: sha256(JSON.stringify(config)), paramHash: sha256(JSON.stringify(params)), params,
            instrument: 'BTC-PERPETUAL', venue: 'deribit',
            from: '2024-01-01T00:00:00.000Z', to: '2024-02-01T00:00:00.000Z',
            timeframes: {HTF: '1D', ITF: 60, LTF: 15}, timeframePreset: 'daily',
            costs: {broker: {slippageTicks: 2}, instrument_spec: null},
            data: {manifest_sha256: sha256('manifest'), files: {'a.csv': sha256('a')}},
        }, {trialsDir: dir, writer, git: CLEAN, time: at(minutes)});
        trials.finishTrial(handle, FINISH, {time: at(minutes + 1)});
    }

    const amend = (dir, label, minutes) => amendCli.amendTrials([{family: 'append-only', config_hash: sha256(label),
        commit: 'a'.repeat(40), param_hash: sha256(`p${label}`), reason: 'run made outside the ledger',
        added_by: 'unit test', source: 'example/repo#1'}], {trialsDir: dir, writer: 'amend-w', time: at(minutes)});

    /** A ledger with two writer files and an amend file, and the reference text of each. */
    function committed() {
        const dir = path.join(root, `ledger-${++counter}`);
        trial(dir, 'w1', 0);
        trial(dir, 'w1', 10);
        trial(dir, 'w2', 20);
        amend(dir, 'a', 30);
        amend(dir, 'b', 31);
        const reference = {};
        for (const name of fs.readdirSync(dir)) reference[name] = fs.readFileSync(path.join(dir, name), 'utf8');
        return {dir, reference};
    }

    const compare = (dir, reference) => compareWithReference('ref', dir, () => reference);
    const lineList = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(l => l !== '');

    test('an unchanged ledger passes', () => {
        const {dir, reference} = committed();
        expect(compare(dir, reference)).toEqual({ok: true, error: null, files: 3});
    });

    test('a line cut off the end of a file fails, although the chain still verifies', () => {
        const {dir, reference} = committed();
        const kept = lineList(dir, 'w1.jsonl').slice(0, -1);
        fs.writeFileSync(path.join(dir, 'w1.jsonl'), kept.join('\n') + '\n');
        expect(trials.loadLedgers(dir).ok).toBe(true);
        expect(compare(dir, reference)).toMatchObject({
            ok: false, error: expect.stringMatching(/w1.jsonl has fewer lines/)});
    });

    test('a removed file fails', () => {
        const {dir, reference} = committed();
        fs.unlinkSync(path.join(dir, 'w2.jsonl'));
        expect(compare(dir, reference)).toMatchObject({
            ok: false, error: 'w2.jsonl exists in the reference but not here'});
    });

    test('an edited last line fails, although the chain still verifies', () => {
        const {dir, reference} = committed();
        const all = lineList(dir, 'w2.jsonl');
        all[all.length - 1] = all[all.length - 1].replace('"wall_seconds":1.5', '"wall_seconds":1.6');
        expect(all[all.length - 1]).toContain('1.6');
        fs.writeFileSync(path.join(dir, 'w2.jsonl'), all.join('\n') + '\n');
        expect(trials.loadLedgers(dir).ok).toBe(true);
        expect(compare(dir, reference)).toMatchObject({
            ok: false, error: `w2.jsonl line ${all.length} differs from the reference copy`});
    });

    test('an amend record added to an existing file passes', () => {
        const {dir, reference} = committed();
        amend(dir, 'c', 40);
        expect(lineList(dir, 'amend-w.jsonl')).toHaveLength(reference['amend-w.jsonl'].split('\n').length);
        expect(trials.loadLedgers(dir).ok).toBe(true);
        expect(compare(dir, reference)).toMatchObject({ok: true});
    });

    test('a file added since the reference passes', () => {
        const {dir, reference} = committed();
        trial(dir, 'w3', 50);
        expect(compare(dir, reference)).toEqual({ok: true, error: null, files: 3});
    });
});

// ------------------------------------------------------------------ when the default branch is not in the checkout

describe('a checkout without the default branch', () => {
    const failing = (shallow) => (args) => {
        if (args[0] === 'rev-parse' && args[1] === '--is-shallow-repository') return shallow ? 'true\n' : 'false\n';
        throw new Error('fatal: not a valid object name');
    };

    test('is reported as not compared, and says when the checkout is shallow', () => {
        const shallow = resolveReference({}, failing(true));
        expect(shallow.ref).toBeUndefined();
        expect(shallow.unavailable).toMatch(/shallow checkout, so the ledger was NOT compared/);
        expect(resolveReference({}, failing(false)).unavailable)
            .toMatch(/this checkout, so the ledger was NOT compared/);
        expect(resolveReference({EVAL_TRIALS_REF: 'abc123'}, failing(true)).unavailable)
            .toMatch(/find abc123 in this shallow/);
    });

    test('uses the merge base by default and an explicit ref as it is', () => {
        const run = (args) => (args[0] === 'merge-base' ? `${'1'.repeat(40)}\n` : `${'2'.repeat(40)}\n`);
        expect(resolveReference({}, run)).toEqual({ref: '1'.repeat(40)});
        expect(resolveReference({EVAL_TRIALS_REF: 'origin/other'}, run)).toEqual({ref: '2'.repeat(40)});
    });
});
