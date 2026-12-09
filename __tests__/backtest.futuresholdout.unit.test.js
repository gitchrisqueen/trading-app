/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The futures holdout command's pure parts (issue #441): the freeze block it needs, the tree check, the holdout sets,
 * the re-run rule of 2026-12-08 branch by branch, the trades that count, H1 to H5 and the classification of
 * pre-registration section 7 item 3. Synthetic values only; no market data and no network.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const h = require('../src/backtest/futuresholdout');
const futuresScore = require('../src/backtest/futuresscore');
const {freezeBlock, scoreRecord, PROSE, KEYS} = require('./fixtures/futures-holdout-setup');
const {writeSyntheticOverlay} = require('./fixtures/calendar-overlay');

const [A1, A2] = h.ATTEMPTS;
const B = h.HOLDOUT_WINDOW.from;
const HEX = (c) => c.repeat(64);
const CONFIGS = Object.fromEntries(KEYS.map((k, i) => [k, HEX(String(i))]));
const DOC = PROSE + freezeBlock({configs: CONFIGS, manifest: HEX('d')});

const codeOf = (fn) => {
    try {
        fn();
    } catch (error) {
        return error.code;
    }
    return 'ok';
};
let dir;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'futures-holdout-unit-'));
});

afterEach(() => {
    fs.rmSync(dir, {recursive: true, force: true});
});

describe('the freeze block the holdout needs', () => {
    test('a complete block gives the commit, the configs and the manifest', () => {
        const f = h.parseHoldoutFreeze(DOC.replace(/\n/g, '\r\n'));
        expect(f.frozenCommit).toBe('f'.repeat(40));
        expect(f.manifestSha256).toBe(HEX('d'));
        expect(f.configs.get('backtests/futures-sd/fsd-gc-hourly.walkforward.json')).toBe(HEX('5'));
    });

    test('unfilled, another id, a line twice or a missing line is refused', () => {
        const block = (extra) => PROSE + freezeBlock(Object.assign({configs: CONFIGS, manifest: HEX('d')}, extra));
        const unfilled = PROSE + '<!-- futures-freeze:start -->\nNot yet filled.\n<!-- futures-freeze:end -->\n';
        expect(codeOf(() => h.parseHoldoutFreeze(unfilled))).toBe('FREEZE_UNREADY');
        expect(codeOf(() => h.parseHoldoutFreeze(block({id: 'other-id'})))).toBe('APPROVAL_NOT_IN_FREEZE');
        const twice = `- Config \`backtests/futures-sd/fsd-es-daily.walkforward.json\` sha256 \`${HEX('9')}\``;
        expect(codeOf(() => h.parseHoldoutFreeze(block({extra: [twice]})))).toBe('FREEZE_INVALID');
        expect(codeOf(() => h.parseHoldoutFreeze(block({extra: [`- Dataset manifest.json sha256 \`${HEX('e')}\``]}))))
            .toBe('FREEZE_INVALID');
        const noManifest = DOC.replace(/^- Dataset manifest.*\n/m, '');
        expect(codeOf(() => h.parseHoldoutFreeze(noManifest))).toBe('FREEZE_INCOMPLETE');
        const noConfig = DOC.replace(/^- Config `[^`]*fsd-nq-daily[^\n]*\n/m, '');
        expect(() => h.parseHoldoutFreeze(noConfig)).toThrow(/fsd-nq-daily/);
    });

    test('the tree: only the allowed paths may differ from the frozen commit; the document itself may', () => {
        const git = (diff) => (args) => ({status: '', 'rev-parse': 'a'.repeat(40), 'merge-base': '', diff})[args[0]];
        const allowed = 'docs/go-no-go/preregistration-futures.md\ndocs/reports/x.md\neval/futures-holdout/a.json\n' +
            'eval/futures-access.jsonl\neval/trials/t.jsonl\n';
        expect(h.assertFrozen({docText: DOC, git: git(allowed)}).head).toBe('a'.repeat(40));
        const config = 'backtests/futures-sd/fsd-es-daily.walkforward.json\n';
        expect(codeOf(() => h.assertFrozen({docText: DOC, git: git(config)}))).toBe('CODE_CHANGED');
        expect(codeOf(() => h.assertFrozen({docText: DOC, git: git('eval/futures-access.jsonl.bak\n')})))
            .toBe('CODE_CHANGED');
    });
});

describe('the out-of-sample gate: each way a score record is refused (issue #525)', () => {
    const freeze = () => h.parseHoldoutFreeze(DOC);
    const HEAD = 'a'.repeat(40);
    /** An empty trial ledger folder (the fixture's record names its fingerprint). */
    const trials = () => path.join(dir, 'eval', 'trials');
    const git = ({tracked = true, ancestor = true, diff = ''} = {}) => (args) => {
        if (args[0] === 'ls-files' && !tracked) throw new Error('not tracked');
        if (args[0] === 'merge-base' && !ancestor) throw new Error('no');
        return args[0] === 'diff' ? diff : '';
    };
    const write = (doc, rel = 'docs/reports/score.json') => {
        const file = path.join(dir, rel);
        fs.mkdirSync(path.dirname(file), {recursive: true});
        fs.writeFileSync(file, typeof doc === 'string' ? doc : JSON.stringify(doc));
        return file;
    };
    const passing = (change) => scoreRecord({manifest: HEX('d'), configs: CONFIGS, change});
    const why = (file, g = git()) => {
        try {
            h.checkScore({file, repoRoot: dir, freeze: freeze(), head: HEAD, git: g, trialsDir: trials()});
        } catch (error) {
            return `${error.code} ${error.message}`;
        }
        return 'ok';
    };

    test('a passing record for the frozen inputs opens the gate and is identified by its sha256', () => {
        const file = write(passing());
        const out = h.checkScore({file, repoRoot: dir, freeze: freeze(), head: HEAD, git: git(), trialsDir: trials()});
        expect(out).toEqual({file: 'docs/reports/score.json', sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
            id: 'fsd-score-a1'});
        expect(h.checkScore({file: write(passing({id: 7})), repoRoot: dir, freeze: freeze(), head: HEAD,
            git: git(), trialsDir: trials()}).id).toBeNull();
    });

    test('where the file is: missing, outside the repository, among the command\'s outputs, untracked', () => {
        expect(why(undefined)).toMatch(/^SCORE_MISSING Name the committed/);
        expect(why(path.join(dir, 'nope.json'))).toMatch(/^SCORE_MISSING Cannot read the score record nope.json/);
        const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'futures-score-outside-'));
        try {
            const file = path.join(outside, 'score.json');
            fs.writeFileSync(file, JSON.stringify(passing()));
            expect(why(file)).toMatch(/^SCORE_NOT_COMMITTED/);
        } finally {
            fs.rmSync(outside, {recursive: true, force: true});
        }
        expect(why(write(passing(), 'eval/futures-holdout/score.json'))).toMatch(/^SCORE_NOT_COMMITTED/);
        const target = write(passing(), 'docs/reports/real.json');
        fs.symlinkSync(target, path.join(dir, 'docs', 'reports', 'link.json'));
        expect(why(path.join(dir, 'docs', 'reports', 'link.json'))).toMatch(/^SCORE_NOT_COMMITTED .*symbolic link/);
        expect(why(write(passing()), git({tracked: false}))).toMatch(/^SCORE_NOT_COMMITTED .*not committed/);
    });

    test('what it holds: not JSON, not a futures score, no verdicts or provenance', () => {
        expect(why(write('{'))).toMatch(/^SCORE_INVALID .*not JSON/);
        expect(why(write('null'))).toMatch(/^SCORE_INVALID/);
        expect(why(write(passing({kind: 'stitched_score'})))).toMatch(/^SCORE_INVALID/);
        const old = passing();
        delete old.verdicts;
        expect(why(write(old))).toMatch(/^SCORE_INVALID .*verdicts and provenance/);
        expect(why(write(passing({pooled: {}})))).toMatch(/^SCORE_INVALID/);
    });

    test('the Node version: a different one is refused naming both, a missing one is invalid (#537)', () => {
        const other = 'v0.0.1';
        expect(why(write(passing({provenance: {node_version: process.version}})))).toBe('ok');
        const message = why(write(passing({provenance: {node_version: other}})));
        expect(message).toMatch(/^SCORE_NODE_MISMATCH /);
        expect(message).toContain(`Node ${other}`);
        expect(message).toContain(`Node ${process.version}`);
        for (const missing of [undefined, null, '', 20]) {
            expect(why(write(passing({provenance: {node_version: missing}}))))
                .toMatch(/^SCORE_INVALID .*no Node version/);
        }
        const old = passing();
        delete old.provenance.node_version;
        expect(why(write(old))).toMatch(/^SCORE_INVALID .*no Node version/);
    });

    test('the verdicts: an input error, a pooled fail, a short or failing A8 list, a record that contradicts itself',
        () => {
            expect(why(write(passing({status: 'input_error'})))).toMatch(/^SCORE_FAILED .*status input_error/);
            expect(why(write(passing({verdicts: {pooled: 'fail'}})))).toMatch(/^SCORE_FAILED .*none listed/);
            expect(why(write(passing({pooled: {failed: ['C2', 'A8']}})))).toMatch(/^SCORE_FAILED .*failed: C2\)/);
            const a8 = (pass) => ['ES', 'NQ', 'GC'].map((instrument) => ({instrument, pass: pass(instrument)}));
            expect(why(write(passing({a8: a8((i) => i !== 'GC')})))).toMatch(/^SCORE_A8_FAILED .*failed: GC\)/);
            expect(why(write(passing({a8: a8(() => true).slice(0, 2)})))).toMatch(/2 of 3 instruments/);
            expect(why(write(passing({a8: [null, ...a8(() => true).slice(1)]})))).toMatch(/failed: \?/);
            expect(why(write(passing({verdicts: {a8: 'fail'}})))).toMatch(/^SCORE_A8_FAILED/);
            expect(why(write(passing({passes: false})))).toMatch(/^SCORE_FAILED .*does not say pass overall/);
            expect(why(write(passing({failed: ['A8']})))).toMatch(/^SCORE_FAILED .*failed: A8\)/);
            expect(why(write(passing({verdicts: {decides: 'fail'}})))).toMatch(/^SCORE_FAILED/);
            expect(why(write(passing({status: 'fail'})))).toMatch(/^SCORE_FAILED/);
        });

    test('the commit: another frozen commit, a dirty tree, a commit whose code differs from HEAD', () => {
        expect(why(write(passing({provenance: {frozen_commit: null}}))))
            .toMatch(/^SCORE_COMMIT_MISMATCH .*frozen.*\(no freeze block\): run the score after the freeze PR merges/);
        expect(why(write(passing({provenance: {frozen_commit: null, freeze_error: 'not yet filled'}}))))
            .toMatch(/\(not yet filled\): run the score/);
        expect(why(write(passing({provenance: {frozen_commit: 'e'.repeat(40)}})))).not.toMatch(/run the score/);
        expect(why(write(passing({provenance: {tree_clean: false}})))).toMatch(/^SCORE_COMMIT_MISMATCH .*clean tree/);
        expect(why(write(passing({provenance: {commit: null}})))).toMatch(/^SCORE_COMMIT_MISMATCH/);
        expect(why(write(passing({provenance: {commit: 'A'.repeat(40)}})))).toMatch(/^SCORE_COMMIT_MISMATCH/);
        expect(why(write(passing()), git({ancestor: false}))).toMatch(/^SCORE_COMMIT_MISMATCH .*not an ancestor/);
        expect(why(write(passing()), git({diff: 'src/backtest/futuresscore.js\n'})))
            .toMatch(/^SCORE_COMMIT_MISMATCH .*since the score commit .*futuresscore\.js/);
        expect(why(write(passing()), git({diff: 'docs/reports/x.md\neval/futures-holdout/a.json\n'}))).toBe('ok');
    });

    test('the trials: a dirty or unnamed trial commit, one whose code differs from HEAD, none named', () => {
        const code = (trialCode) => passing({provenance: {trial_code: trialCode}});
        const clean = {commit: HEAD, dirty: false, trials: 40};
        expect(why(write(code([clean, {commit: 'b'.repeat(40), dirty: false, trials: 8}])))).toBe('ok');
        expect(why(write(code([clean, {commit: HEAD, dirty: true, trials: 2}]))))
            .toMatch(/^SCORE_COMMIT_MISMATCH .*"dirty":true,"trials":2\} is not a clean commit: every trial/);
        expect(why(write(code([{commit: null, dirty: false, trials: 1}])))).toMatch(/"commit":null.* not a clean/);
        expect(why(write(code([null])))).toMatch(/^SCORE_COMMIT_MISMATCH The score's trial_code entry null is not/);
        expect(why(write(code([])))).toMatch(/^SCORE_COMMIT_MISMATCH .*does not name the commits its trials ran on/);
        expect(why(write(code(undefined)))).toMatch(/trial_code/);
        // The score commit passes, the trial commit's code differs from HEAD
        const byCommit = (args) => (args[0] === 'diff' && args[2] === 'b'.repeat(40) ? 'src/engine/x.js\n' : '');
        expect(why(write(code([{commit: 'b'.repeat(40), dirty: false, trials: 3}])), byCommit))
            .toMatch(/^SCORE_COMMIT_MISMATCH Code, configs or data changed since the trial commit \(3 trials\) b{40}/);
        const notAncestor = (args) => {
            if (args[0] === 'merge-base' && args[2] === 'b'.repeat(40)) throw new Error('no');
            return '';
        };
        expect(why(write(code([{commit: 'b'.repeat(40), dirty: false, trials: 3}])), notAncestor))
            .toMatch(/^SCORE_COMMIT_MISMATCH the trial commit \(3 trials\) b{40} is not an ancestor/);
    });

    test('the ledger: another ledger at HEAD than the one the score read, or one that does not verify', () => {
        expect(why(write(passing({provenance: {ledger_sha256: HEX('9'), ledger_n: 12}}))))
            .toMatch(new RegExp('^SCORE_LEDGER_CHANGED The score read the ledger 9{64} \\(N 12\\); the ledger at ' +
                'HEAD is [0-9a-f]{64}: N and V may differ'));
        fs.mkdirSync(trials(), {recursive: true});
        fs.writeFileSync(path.join(trials(), 'not-a-ledger.txt'), 'x');
        expect(why(write(passing()))).toMatch(/^SCORE_LEDGER_CHANGED The trial ledger does not verify/);
    });

    test('the data and the configs: another manifest, none, another config hash, a walk-forward not run from it',
        () => {
            expect(why(write(passing({provenance: {dataset_manifest_sha256: null}}))))
                .toMatch(/^SCORE_MANIFEST_MISMATCH .*null/);
            const other = Object.assign({}, CONFIGS, {'nq-daily': HEX('9')});
            expect(why(write(passing({provenance: {config_sha256: other}}))))
                .toMatch(/^SCORE_CONFIG_MISMATCH .*fsd-nq-daily/);
            expect(why(write(passing({provenance: {config_sha256: null}})))).toMatch(/^SCORE_CONFIG_MISMATCH/);
            const unbound = Object.fromEntries(KEYS.map((k) => [k, k !== 'gc-daily']));
            expect(why(write(passing({provenance: {config_matches_walk_forward: unbound}}))))
                .toMatch(/^SCORE_CONFIG_MISMATCH .*gc-daily walk-forward was run from/);
            expect(why(write(passing({provenance: {config_matches_walk_forward: null}}))))
                .toMatch(/^SCORE_CONFIG_MISMATCH .*es-daily walk-forward/);
        });
});

describe('the holdout sets file', () => {
    const write = (text) => {
        const file = path.join(dir, 'sets.json');
        fs.writeFileSync(file, text);
        return file;
    };
    const all = (value) => JSON.stringify(Object.fromEntries(KEYS.map((k) => [k, value])));

    test('exactly the six cells, each a candidate id or null', () => {
        expect(h.readSets(write(all('c01'))).sets['gc-daily']).toBe('c01');
        expect(h.readSets(write(all(null))).sha256).toMatch(/^[0-9a-f]{64}$/);
        for (const text of ['not json', '[]', 'null', JSON.stringify({'es-daily': 'c01'}), all('C01'), all(1),
            JSON.stringify(Object.assign(JSON.parse(all(null)), {extra: null}))]) {
            expect(codeOf(() => h.readSets(write(text)))).toBe('BAD_SETS');
        }
        expect(() => h.readSets(path.join(dir, 'missing.json'))).toThrow(/Cannot read the holdout sets file/);
    });

    test('a config that cannot be read, or a set the grid does not have, is refused', () => {
        const freeze = {configs: new Map()};
        const args = {freeze, sets: JSON.parse(all(null)), configDir: dir, window: h.HOLDOUT_WINDOW, run: null};
        expect(() => h.resolveCells(args)).toThrow(/Cannot read backtests\/futures-sd\/fsd-es-daily/);
    });

    test('a dataset manifest that cannot be read, or data that starts nowhere, is refused', () => {
        const cell = {key: 'es-daily', config: {cmeFutures: {dataset: dir, root: 'ES'}, from: '2025-12-01T00:00:00Z',
            timeframes: {HTF: 15, ITF: 5, LTF: 1}}};
        expect(codeOf(() => h.checkData(cell, HEX('d'), {}))).toBe('MANIFEST_NOT_FROZEN');
        fs.writeFileSync(path.join(dir, 'manifest.json'), '{}');
        const sha = require('crypto').createHash('sha256').update('{}').digest('hex');
        // The private calendar overlay is checked before the read opens (issue #571): missing, then changed
        const starts = jest.fn(() => null);
        expect(codeOf(() => h.checkData(cell, sha, {dataStartMs: starts}))).toBe('OVERLAY_MISSING');
        fs.writeFileSync(path.join(dir, 'calendar-overlay.json'), '{"format":"cme-calendar-overlay/1","entries":[]}');
        expect(codeOf(() => h.checkData(cell, sha, {dataStartMs: starts}))).toBe('OVERLAY_HASH');
        expect(starts).not.toHaveBeenCalled();
        writeSyntheticOverlay(dir);
        expect(() => h.checkData(cell, sha, {dataStartMs: () => null})).toThrow(/the data starts at nowhere/);
    });
});

describe('the re-run rule, branch by branch (pure)', () => {
    const read = (seq, sha = HEX('1')) => ({seq, sha256: sha, approvalId: h.APPROVAL_ID});
    const cause = (seq, attempt = A2) => ({seq, sha256: HEX('c'), event: 'rerun-cause', attempt, cause: 'reboot',
        record_sha256: HEX('b')});
    const none = {record: null, emitted: false, result: false, runs: false};
    const a1Rerunnable = (status = 'interrupted') => ({record: {status, emitted: false,
        access_log: {read_line_sha256: HEX('1')}}, recordSha256: HEX('b'), emitted: false, result: false,
        runs: false});
    const decide = (log, a1 = none, a2 = none) => h.decideAttempt(log, {a1, a2});
    const code = (log, a1, a2) => codeOf(() => decide(log, a1, a2));

    test('no read yet: the first attempt; a pending record from a refused guard call does not count', () => {
        expect(decide({reads: [], causes: []})).toEqual({attempt: A1});
        expect(decide({reads: [], causes: []}, {record: {status: 'pending'}, emitted: false, result: false,
            runs: false})).toEqual({attempt: A1});
    });

    test('no read but files of a1, or a cause: refused', () => {
        expect(code({reads: [], causes: []}, Object.assign({}, none, {emitted: true}))).toBe('RECORD_MISMATCH');
        expect(code({reads: [], causes: [], }, Object.assign({}, none, {runs: true}))).toBe('RECORD_MISMATCH');
        expect(code({reads: [], causes: [cause(1)]})).toBe('LOG_INCONSISTENT');
    });

    test('a third read is always refused: two reads, two causes, or a re-run that started', () => {
        expect(code({reads: [read(1), read(3)], causes: [cause(2)]})).toBe('THIRD_READ');
        expect(code({reads: [read(1)], causes: [cause(2), cause(3)]}, a1Rerunnable())).toBe('THIRD_READ');
        expect(code({reads: [read(1)], causes: [cause(2)]}, a1Rerunnable(), Object.assign({}, none,
            {record: {status: 'reading'}}))).toBe('THIRD_READ');
        expect(code({reads: [read(1)], causes: [cause(2)]}, a1Rerunnable(), Object.assign({}, none,
            {result: true}))).toBe('THIRD_READ');
    });

    test('one read: a re-run needs the cause first, and only if a1 emitted nothing', () => {
        expect(code({reads: [read(1)], causes: []}, a1Rerunnable())).toBe('CAUSE_NOT_LOGGED');
        expect(code({reads: [read(1)], causes: []}, Object.assign(a1Rerunnable(), {emitted: true})))
            .toBe('READ_SPENT');
        expect(code({reads: [read(1)], causes: [cause(2)]}, Object.assign(a1Rerunnable(), {result: true})))
            .toBe('READ_SPENT');
        expect(code({reads: [read(1)], causes: [cause(2, 'fsd-holdout-a3')]}, a1Rerunnable()))
            .toBe('LOG_INCONSISTENT');
        expect(code({reads: [read(3)], causes: [cause(2)]}, a1Rerunnable())).toBe('LOG_INCONSISTENT');
        expect(code({reads: [read(1)], causes: [{seq: 2, event: 'other', attempt: A2}]}, a1Rerunnable()))
            .toBe('LOG_INCONSISTENT');
        const ok = decide({reads: [read(1)], causes: [cause(2)]}, a1Rerunnable('failed'));
        expect(ok.attempt).toBe(A2);
        expect(ok.cause.seq).toBe(2);
        expect(ok.previous.status).toBe('failed');
    });

    test('the cause line pins the first record: another hash, no record or no pin refuses (#524)', () => {
        const log = {reads: [read(1)], causes: [cause(2)]};
        const edited = Object.assign(a1Rerunnable('failed'), {recordSha256: HEX('e')});
        expect(code(log, edited)).toBe('RECORD_CHANGED');
        expect(code(log, Object.assign(a1Rerunnable(), {record: null, recordSha256: null}))).toBe('RECORD_CHANGED');
        const unpinned = {reads: [read(1)], causes: [Object.assign(cause(2), {record_sha256: undefined})]};
        expect(code(unpinned, a1Rerunnable())).toBe('RECORD_CHANGED');
        expect(decide(log, a1Rerunnable()).attempt).toBe(A2);
        // the pin does not replace the rule: a matching hash of a record that says it emitted is still final
        expect(code(log, a1Rerunnable('finished'))).toBe('READ_SPENT');
    });

    test('an emission-begin line for the first attempt makes it final, whatever its files say (#541)', () => {
        const begin = (seq, attempt = A1) => ({seq, sha256: HEX('d'), event: 'emission-begin', attempt,
            record_sha256: HEX('b')});
        const forged = a1Rerunnable('interrupted');
        // before and after the cause line, with and without a pin that matches the (forged) record
        expect(code({reads: [read(1)], causes: [], begins: [begin(2)]}, forged)).toBe('READ_SPENT');
        expect(code({reads: [read(1)], causes: [cause(3)], begins: [begin(2)]}, forged)).toBe('READ_SPENT');
        expect(code({reads: [read(1)], causes: [cause(2)], begins: [begin(3)]}, forged)).toBe('READ_SPENT');
        expect(code({reads: [read(1)], causes: [], begins: [begin(2)]}, none)).toBe('READ_SPENT');
        expect(h.rerunBlocker(forged, read(1), begin(2)))
            .toMatch(/emission-begin line of fsd-holdout-a1 \(log line 2\)/);
        expect(h.rerunBlocker(forged, read(1))).toBeNull();
        // no begin line: the honest pre-emission failure is still re-runnable
        expect(decide({reads: [read(1)], causes: [cause(2)], begins: []}, forged).attempt).toBe(A2);
        // a begin line for the re-run does not touch the first attempt's decision (the third read is refused)
        expect(code({reads: [read(1), read(3)], causes: [cause(2)], begins: [begin(4, A2)]}, forged))
            .toBe('THIRD_READ');
    });

    test('an emission-begin line with no read before it is inconsistent (#541)', () => {
        const begin = (seq, attempt = A1) => ({seq, sha256: HEX('d'), event: 'emission-begin', attempt,
            record_sha256: HEX('b')});
        expect(code({reads: [], causes: [], begins: [begin(1)]})).toBe('LOG_INCONSISTENT');
        expect(code({reads: [read(2)], causes: [], begins: [begin(1)]}, a1Rerunnable())).toBe('LOG_INCONSISTENT');
        expect(code({reads: [read(1)], causes: [], begins: [begin(2, 'fsd-holdout-a2')]}, a1Rerunnable()))
            .toBe('LOG_INCONSISTENT');
        expect(code({reads: [read(1)], causes: [], begins: [begin(2, 'fsd-holdout-a3')]}, a1Rerunnable()))
            .toBe('LOG_INCONSISTENT');
    });

    test('rerunBlocker names why the first attempt is final', () => {
        const r = read(1);
        expect(h.rerunBlocker(none, r)).toMatch(/record of fsd-holdout-a1 is missing/);
        expect(h.rerunBlocker({record: {status: 'reading'}}, r)).toMatch(/does not name the read line/);
        expect(h.rerunBlocker(Object.assign(a1Rerunnable(), {record: {status: 'reading', emitted: false,
            access_log: {read_line_sha256: HEX('2')}}}), r)).toMatch(/does not name the read line/);
        expect(h.rerunBlocker(Object.assign(a1Rerunnable(), {emitted: true}), r)).toMatch(/emission marker/);
        expect(h.rerunBlocker(Object.assign(a1Rerunnable(), {result: true}), r)).toMatch(/result file/);
        expect(h.rerunBlocker(Object.assign(a1Rerunnable(), {runs: true}), r)).toMatch(/run folders/);
        for (const status of ['emitting', 'finished', 'interrupted-after-emission', 'failed-after-emission',
            'unreadable']) {
            expect(h.rerunBlocker(a1Rerunnable(status), r)).toMatch(new RegExp(`status ${status}`));
        }
        const emittedFlag = a1Rerunnable('replayed');
        emittedFlag.record.emitted = true;
        expect(h.rerunBlocker(emittedFlag, r)).toMatch(/status replayed/);
        for (const status of ['reading', 'replayed', 'interrupted', 'failed']) {
            expect(h.rerunBlocker(a1Rerunnable(status), r)).toBeNull();
        }
    });

    test('the re-run uses the first attempt\'s frozen commit, code, manifest, configs, sets and score', () => {
        const previous = {frozen_commit: 'f'.repeat(40), commit: 'a'.repeat(40), dataset_manifest_sha256: HEX('d'),
            config_sha256: CONFIGS, sets_sha256: HEX('s'), preregistration_sha256: HEX('p'), score_sha256: HEX('r')};
        const now = {frozenCommit: 'f'.repeat(40), head: 'b'.repeat(40), manifestSha256: HEX('d'),
            configSha256: Object.assign({}, CONFIGS), setsSha256: HEX('s'), docSha256: HEX('p'),
            scoreSha256: HEX('r')};
        const git = ({ancestor = true, diff = ''} = {}) => (args) => {
            if (args[0] === 'merge-base' && !ancestor) throw new Error('no');
            return args[0] === 'diff' ? diff : '';
        };
        expect(() => h.assertSameInputs(previous, now, git({diff: 'eval/futures-holdout/x.json\n'}))).not.toThrow();
        const why = (change, g = git()) => {
            try {
                h.assertSameInputs(previous, Object.assign({}, now, change), g);
            } catch (error) {
                return `${error.code} ${error.message}`;
            }
            return 'ok';
        };
        expect(why({frozenCommit: 'e'.repeat(40)})).toMatch(/INPUTS_CHANGED .*frozen commit/);
        expect(why({}, git({ancestor: false}))).toMatch(/not an ancestor of HEAD/);
        expect(why({}, git({diff: 'src/backtest/futuresrun.js\n'}))).toMatch(/code/);
        expect(why({manifestSha256: HEX('e')})).toMatch(/dataset manifest/);
        expect(why({configSha256: Object.assign({}, CONFIGS, {'gc-daily': HEX('e')})})).toMatch(/config hashes/);
        expect(why({setsSha256: HEX('e')})).toMatch(/holdout sets/);
        expect(why({scoreSha256: HEX('e')})).toMatch(/INPUTS_CHANGED .*score record/);
        expect(why({docSha256: HEX('e')})).toMatch(/pre-registration/);
    });

    test('attempt files: an unreadable record counts as started; the log must verify', () => {
        fs.writeFileSync(path.join(dir, `${A1}.record.json`), '{not json');
        const files = h.attemptFiles(dir, dir, A1);
        expect(files.record).toEqual({status: 'unreadable'});
        expect(codeOf(() => h.decideAttempt({reads: [], causes: []}, {a1: files, a2: h.attemptFiles(dir, dir, A2)})))
            .toBe('RECORD_MISMATCH');
        fs.writeFileSync(path.join(dir, 'futures-access.jsonl'), 'broken\n');
        expect(codeOf(() => h.logState(dir))).toBe('LOG_BROKEN');
    });
});

describe('the trades that count and the holdout checks (section 7 item 3)', () => {
    const t = (entry, r = 1, exit = entry + 60000) => ({entry_ms: entry, exit_ms: exit, r_multiple: r});
    const window = {from: B, to: B + 864e5};

    test('only trades entered at or after the boundary and before the window end, with an exit and an R', () => {
        const trades = [t(B - 1), t(B), t(B + 1000), t(window.to - 1), t(window.to), t(B, null), t(B, 1, null),
            {entry_ms: null, exit_ms: B, r_multiple: 1}];
        expect(h.countedTrades(trades, window)).toEqual([t(B), t(B + 1000), t(window.to - 1)]);
    });

    const figures = (extra) => Object.assign({status: 'finished', trades: 40, meanR: 0.3, sharpe: 1.1,
        maxDrawdown: 0.1, randomMedian: -0.1, halts: [], errors: {}}, extra);

    test('consistent when H1 to H5 all hold', () => {
        const c = h.classify(figures());
        expect(c.result).toBe('consistent');
        expect(c.failed).toEqual([]);
        expect(c.checks.map((k) => k.id)).toEqual(['H1', 'H2', 'H3', 'H4', 'H5']);
    });

    test('inconsistent when any check fails, each with its reason', () => {
        const c = h.classify(figures({meanR: -0.2, sharpe: -0.5, maxDrawdown: 0.25, randomMedian: 0.1,
            halts: [{cell: 'es-daily', limit: 'daily-loss'}]}));
        expect(c.result).toBe('inconsistent');
        expect(c.failed).toEqual(['H1', 'H2', 'H3', 'H4', 'H5']);
        expect(c.checks.map((k) => k.reason)).toEqual(['mean R -0.2 is not above 0', 'Sharpe ratio -0.5 is not above 0',
            'maximum drawdown 0.25 is above 0.2', 'mean R -0.2 is not above the random-entry median 0.1',
            'halted: es-daily daily-loss']);
        expect(h.classify(figures({maxDrawdown: 0.2})).result).toBe('consistent');
    });

    test('a check that cannot be computed does not hold', () => {
        const c = h.classify(figures({meanR: null, sharpe: null, maxDrawdown: null, randomMedian: null, halts: null,
            errors: {trades: 'es-daily: no bars', risk: 'no daily return', baselines: 'no profile'}}));
        expect(c.failed).toEqual(['H1', 'H2', 'H3', 'H4', 'H5']);
        expect(c.checks.map((k) => k.reason)).toEqual(['not computable: es-daily: no bars',
            'not computable: no daily return', 'not computable: no daily return', 'not computable: no profile',
            'not computable: the halt record could not be read']);
        expect(h.evaluateChecks({}).map((k) => k.reason)).toEqual(['not computable: no trade',
            'not computable: the Sharpe ratio is not defined', 'not computable: no daily equity',
            'not computable: no baseline', 'not computable: the halt record could not be read']);
    });

    test('fewer than 30 pooled trades is "too few trades to tell", checked first; 30 is enough', () => {
        expect(h.classify(figures({trades: 29})).result).toBe('too few trades to tell');
        expect(h.classify(figures({trades: 0, meanR: null})).reason).toBe('0 pooled holdout trades, fewer than 30');
        expect(h.classify(figures({trades: 30})).result).toBe('consistent');
        expect(h.classify({status: 'not_run', reason: 'no cell'})).toEqual({result: 'not run', failed: [],
            trades: null, reason: 'no cell', checks: []});
    });

    test('the printout: the pooled checks, then the per-instrument figures as information', () => {
        const doc = (classification, f = {}) => ({attempt_id: A1, approval_id: h.APPROVAL_ID, commit: 'a'.repeat(40),
            window: {from: '2025-12-01T00:00:00.000Z', to: '2026-12-07T00:00:00.000Z'}, classification,
            figures: Object.assign({trades: 40, randomMedian: -0.1, randomP95: 0.2, instruments: [{root: 'ES',
                trades: 40, total_r: 12, mean_r: 0.3, halts: 0}]}, f)});
        const ok = h.renderResult(doc(h.classify(figures())));
        expect(ok).toMatch(/## Pooled: consistent\n/);
        expect(ok).toMatch(/\| H1 \| 0\.3000 \| pooled mean R above 0 \| holds \|/);
        expect(ok).toMatch(/\| ES \| 40 \| 12\.0000 \| 0\.3000 \| 0 \|/);
        const bad = h.renderResult(doc(h.classify(figures({sharpe: -1}))));
        expect(bad).toMatch(/## Pooled: inconsistent \(failed: H2\)/);
        const few = h.renderResult(doc(h.classify(figures({trades: 3})), {randomMedian: null}));
        expect(few).toMatch(/3 pooled holdout trades, fewer than 30: the checks below are information only/);
        expect(few).toMatch(/Random entry p50 n\/a/);
    });

    test('per instrument: trades, total and mean R, halts; an instrument with no cell has no mean', () => {
        const cells = [{key: 'es-daily', root: 'ES', counted: [t(B, 2), t(B, -1)], halts: [{}]},
            {key: 'es-hourly', root: 'ES', counted: [t(B, 1)], halts: []}];
        expect(h.perInstrument(cells)).toEqual([
            {root: 'ES', cells: ['es-daily', 'es-hourly'], trades: 3, total_r: 2, mean_r: 2 / 3, halts: 1},
            {root: 'NQ', cells: [], trades: 0, total_r: 0, mean_r: null, halts: 0},
            {root: 'GC', cells: [], trades: 0, total_r: 0, mean_r: null, halts: 0}]);
    });
});

describe('gatherFigures with stubbed readers', () => {
    const day = 864e5;
    const window = {from: B, to: B + 10 * day};
    const series = (rs) => ({segment: {from_ms: window.from, to_ms: window.to,
        returns: rs.map((r, i) => ({time: window.from + (i + 1) * day, r}))}});
    const cell = (key, halt = null) => {
        const d = path.join(dir, key);
        fs.mkdirSync(d);
        fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({config: {from: new Date(window.from)
            .toISOString(), to: new Date(window.to).toISOString()}}));
        return {key, root: 'ES', candidate: 'c01', dir: d, halt};
    };
    const trade = (entry, r) => ({entry_ms: entry, exit_ms: entry + 60000, r_multiple: r});

    test('the pooled figures: trades, mean R, the random-entry median and the combined account', () => {
        const cells = [cell('es-daily'), cell('es-hourly', {limit: 'max-drawdown', at: '2025-12-05T00:00:00.000Z'})];
        const returns = {'es-daily': [0.01, -0.005, 0.002, 0.004, 0.0, -0.001, 0.003, 0.001, 0.002, 0.001],
            'es-hourly': [0.0, 0.001, -0.002, 0.003, 0.001, 0.0, 0.002, -0.001, 0.001, 0.002]};
        const deps = {
            runTrades: (d) => ({check: {ok: true}, trades: path.basename(d) === 'es-daily' ?
                [trade(B - 1000, 5), trade(B, 1), trade(B + day, -1)] : [trade(B + 2 * day, 3)]}),
            loadRunBars: () => ({bars: {length: 0}, rolls: []}),
            costSettings: () => ({}),
            randomEntryPerRun: (inputs, seeds) => {
                expect(inputs.map((x) => x.trades.length)).toEqual([2, 1]);
                expect(seeds).toBe(7);
                return {random_entry: inputs.map(() => [{sumR: -1, n: 2}]), entry_cost_bound: []};
            },
            stitchRuns: (perRun) => require('../src/backtest/stitchedscore').stitchRuns(perRun, 1),
            readRun: (d) => series(returns[path.basename(d)]),
        };
        const f = h.gatherFigures(cells, window, deps, 7);
        expect(f.trades).toBe(3);
        expect(f.total_r).toBe(3);
        expect(f.meanR).toBe(1);
        expect(f.randomMedian).toBe(-0.5);
        expect(Number.isFinite(f.sharpe)).toBe(true);
        expect(f.maxDrawdown).toBeGreaterThan(0);
        expect(f.errors).toEqual({});
        expect(f.halts).toEqual([{cell: 'es-hourly', limit: 'max-drawdown', at: '2025-12-05T00:00:00.000Z'}]);
        expect(f.cells[0]).toMatchObject({key: 'es-daily', trades: 2, total_r: 0,
            entered_before_boundary_not_counted: 1});
        expect(futuresScore.DAYS_PER_YEAR).toBe(252);
    });

    test('a cell whose trades cannot be read stops the R figures; baseline and risk errors are recorded', () => {
        const cells = [cell('es-daily')];
        const f = h.gatherFigures(cells, window, {runTrades: () => ({check: {ok: false, detail: 'no bars'},
            trades: []}), readRun: () => {
            throw new Error('unreadable');
        }}, 7);
        expect(f.errors.trades).toBe('es-daily: Error: no bars');
        expect(f.meanR).toBeNull();
        expect(f.errors.risk).toBe('Error: unreadable');
        const g = h.gatherFigures([cell('es-hourly')], window, {runTrades: () => ({check: {ok: true},
            trades: [trade(B, 1)]}), loadRunBars: () => {
            throw new Error('bars gone');
        }, readRun: () => series([0.01])}, 7);
        expect(g.errors.baselines).toBe('Error: bars gone');
        expect(g.meanR).toBe(1);
    });
});

describe('helpers', () => {
    test('holdConsole buffers every console method and restores them', () => {
        const held = [];
        const original = console.warn;
        const restore = h.holdConsole(held);
        console.log('a', 1);
        console.warn('b');
        restore();
        expect(held).toEqual(['[log] a 1', '[warn] b']);
        expect(console.warn).toBe(original);
    });

    test('read lines under the approval id now; an unreadable log counts as changed', () => {
        expect(h.readLinesNow(dir)).toBe(0);
        fs.writeFileSync(path.join(dir, 'futures-access.jsonl'), 'broken\n');
        expect(h.readLinesNow(dir)).toBe(Infinity);
    });

    test('exit codes: 2 once the read was made, else 1', () => {
        expect(h.exitCodeOf(Object.assign(new Error('x'), {readSpent: true}))).toBe(2);
        expect(h.exitCodeOf(new Error('x'))).toBe(1);
        expect(h.exitCodeOf(null)).toBe(1);
    });

    test('the test seams take effect only inside a Jest run', () => {
        expect(h.seams({window: 1, evalDir: 'x', sets: 'y'})).toEqual({window: 1, evalDir: 'x'});
        const saved = process.env.JEST_WORKER_ID;
        delete process.env.JEST_WORKER_ID;
        try {
            expect(h.seams({window: 1, evalDir: 'x'})).toEqual({});
        } finally {
            process.env.JEST_WORKER_ID = saved;
        }
    });

    test('a re-run cause is refused when there is no read, or two, before anything is written', () => {
        const setup = require('./fixtures/futures-holdout-setup');
        const fixtureDir = path.join(dir, 'cme');
        fs.mkdirSync(fixtureDir);
        fs.writeFileSync(path.join(fixtureDir, 'manifest.json'), '{}');
        const s = setup.makeSetup(fixtureDir, h.HOLDOUT_WINDOW);
        const opts = (cause) => Object.assign({}, s.options, {cause});
        expect(codeOf(() => h.logRerunCause(opts('')))).toBe('BAD_CAUSE');
        expect(codeOf(() => h.logRerunCause(opts('x'.repeat(501))))).toBe('BAD_CAUSE');
        expect(codeOf(() => h.logRerunCause(opts('a reboot')))).toBe('NO_READ');
        const line = (seq, prev) => JSON.stringify({seq, time: '2026-12-09T00:00:00.000Z', approvalId: h.APPROVAL_ID,
            from: '2025-11-01T00:00:00.000Z', to: '2026-12-07T00:00:00.000Z', boundary: '2025-12-01T00:00:00.000Z',
            commit: 'a'.repeat(40), prev});
        const first = line(1, '0'.repeat(64));
        const second = line(2, setup.sha256(first));
        fs.writeFileSync(path.join(s.paths.evalDir, 'futures-access.jsonl'), `${first}\n${second}\n`);
        expect(codeOf(() => h.logRerunCause(opts('a reboot')))).toBe('THIRD_READ');
        fs.rmSync(s.dir, {recursive: true, force: true});
    });
});
