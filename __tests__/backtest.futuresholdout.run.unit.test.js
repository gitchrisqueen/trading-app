/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The futures holdout command end to end (issue #441, pre-registration section 7): one guarded read of a synthetic ES
 * dataset across the boundary, the record, the emission marker, and the re-run rule of 2026-12-08 on every path.
 * Synthetic fixtures only; no real CME data and no network. The window is the fixture's replay (a test seam).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const holdout = require('../src/backtest/futuresholdout');
const guard = require('../src/backtest/futuresguard');
const run = require('../scripts/backtest/run');
const {writeHoldoutScenario} = require('./fixtures/cme-holdout-scenario');
const {makeSetup, logLines, readJson, recordOf, codeOf, sha256} = require('./fixtures/futures-holdout-setup');

const [A1, A2] = holdout.ATTEMPTS;
let root;
let fixture;
const setups = [];

beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'futures-holdout-data-'));
    fixture = writeHoldoutScenario(path.join(root, 'cme'));
});

afterAll(() => {
    fs.rmSync(root, {recursive: true, force: true});
    for (const s of setups) fs.rmSync(s.dir, {recursive: true, force: true});
});

function setup(extra) {
    const s = makeSetup(fixture.dataset, fixture.window, extra);
    setups.push(s);
    return s;
}

const exists = (s, name) => fs.existsSync(path.join(s.paths.recordDir, name));
/** Replays that end the way a kill would: the signal arrives while a cell replays. */
const killedReplay = (s) => async () => {
    s.proc.emit('SIGTERM', 'SIGTERM');
    throw new Error('the process is going away');
};

const PROGRESS = /^\[futures-holdout\] (Guard call made once|Replaying es-(daily|hourly) \(parameter set c01\))/;

describe('one read, start to finish', () => {
    let s;
    let out;

    beforeAll(async () => {
        s = setup();
        out = await holdout.runFuturesHoldout(s.options);
    }, 120000);

    test('the guard logs the read: the whole range, from the earliest warm-up to the window end; then emission-begin',
        () => {
            const lines = logLines(s.paths.evalDir);
            expect(lines).toHaveLength(2);
            const line = JSON.parse(lines[0]);
            expect(line).toMatchObject({seq: 1, approvalId: holdout.APPROVAL_ID, to: new Date(fixture.window.to)
                .toISOString(), commit: 'a'.repeat(40)});
            expect(Date.parse(line.from)).toBeLessThan(guard.FUTURES_BOUNDARY_MS);
            expect(line.event).toBeUndefined();
            const begin = JSON.parse(lines[1]);
            expect(begin).toMatchObject({seq: 2, event: 'emission-begin', attempt: A1, approvalId: holdout.APPROVAL_ID,
                from: null, to: null, prev: sha256(lines[0])});
            expect(begin.record_sha256).toMatch(/^[0-9a-f]{64}$/);
            expect(begin.cause).toBeUndefined();
        });

    test('the record names the read: commit, manifest, config hashes, sets, the log line hash, times', () => {
        const record = recordOf(s, A1);
        const line = logLines(s.paths.evalDir)[0];
        expect(record).toMatchObject({attempt_id: A1, approval_id: holdout.APPROVAL_ID, commit: 'a'.repeat(40),
            frozen_commit: 'f'.repeat(40), dataset_manifest_sha256: s.manifest, config_sha256: s.configs,
            sets_sha256: sha256(fs.readFileSync(s.paths.sets)), status: 'finished', emitted: true, rerun_of: null,
            error: null});
        expect(record.access_log).toMatchObject({read_line_seq: 1, read_line_sha256: sha256(line),
            head_before: '0'.repeat(64), cause_line_sha256: null});
        for (const key of ['started_at', 'reads_ended_at', 'ended_at']) expect(record[key]).toMatch(/Z$/);
        const result = fs.readFileSync(path.join(s.paths.recordDir, `${A1}.result.json`));
        expect(record.result_sha256).toBe(sha256(result));
        const score = fs.readFileSync(s.paths.score);
        expect(record.score).toEqual({file: 'docs/reports/fsd-score-a1.json', sha256: sha256(score),
            id: 'fsd-score-a1'});
        expect(record.score_sha256).toBe(sha256(score));
    });

    test('pooled over the two cells: two trades entered after the boundary, too few to tell, H1 holds', () => {
        const doc = out.doc;
        expect(doc.classification.result).toBe('too few trades to tell');
        expect(doc.figures.trades).toBe(2);
        expect(doc.figures.cells.map((c) => [c.key, c.trades])).toEqual([['es-daily', 1], ['es-hourly', 1]]);
        expect(doc.classification.checks.find((c) => c.id === 'H1').pass).toBe(true);
        expect(doc.classification.checks.find((c) => c.id === 'H5').pass).toBe(true);
        expect(doc.figures.instruments.find((i) => i.root === 'ES').trades).toBe(2);
        expect(doc.figures.randomMedian === null || Number.isFinite(doc.figures.randomMedian)).toBe(true);
    });

    test('the marker, the run folders and the replay output exist; output came only after the record', () => {
        expect(exists(s, `${A1}.emitted`)).toBe(true);
        for (const key of ['es-daily', 'es-hourly']) {
            expect(fs.existsSync(path.join(s.paths.out, A1, key, 'ledger.json'))).toBe(true);
        }
        expect(fs.existsSync(path.join(s.paths.out, A1, 'replay-output.log'))).toBe(true);
        const firstResult = s.printed.findIndex((m) => m.startsWith('# Futures holdout read'));
        expect(firstResult).toBeGreaterThan(0);
        for (const m of s.printed.slice(0, firstResult)) {
            expect(m).toMatch(PROGRESS);
        }
    });

    test('a second invocation is refused before any bar; no re-run cause may be logged', async () => {
        expect(await codeOf(holdout.runFuturesHoldout(s.options))).toBe('READ_SPENT');
        const again = () => holdout.logRerunCause(Object.assign({}, s.options, {cause: 'try again'}));
        expect(again).toThrow(/emission-begin/);
        expect(logLines(s.paths.evalDir)).toHaveLength(2);
        expect(fs.existsSync(path.join(s.paths.recordDir, '.holdout.lock'))).toBe(false);
    });
});

describe('the re-run rule', () => {
    test('a kill before any output: interrupted, then a re-run only after its cause is logged, then never again',
        async () => {
            const s = setup();
            const lock = path.join(s.paths.recordDir, '.holdout.lock');
            const lockAtExit = [];
            const killed = Object.assign({}, s.options, {deps: Object.assign({}, s.options.deps,
                {replayInMemory: killedReplay(s), exit: (code) => {
                    s.exits.push(code);
                    lockAtExit.push(fs.existsSync(lock));
                }})});
            const error = await holdout.runFuturesHoldout(killed).catch((e) => e);
            expect(error.code).toBe('INTERRUPTED');
            expect(holdout.exitCodeOf(error)).toBe(2);
            expect(s.exits).toEqual([2]);
            // the lock is gone before the process exits, so the re-run is not refused with LOCKED
            expect(lockAtExit).toEqual([false]);
            expect(recordOf(s, A1)).toMatchObject({status: 'interrupted', emitted: false,
                error: 'interrupted by SIGTERM'});
            expect(exists(s, `${A1}.emitted`)).toBe(false);
            expect(exists(s, `${A1}.result.json`)).toBe(false);
            expect(fs.existsSync(path.join(s.paths.out, A1))).toBe(false);
            expect(s.proc.listenerCount('SIGTERM')).toBe(0);

            expect(await codeOf(holdout.runFuturesHoldout(s.options))).toBe('CAUSE_NOT_LOGGED');
            fs.writeFileSync(lock, '');
            expect(() => holdout.logRerunCause(Object.assign({}, s.options, {cause: 'while another runs'})))
                .toThrow(/another holdout command is running/);
            fs.unlinkSync(lock);
            expect(logLines(s.paths.evalDir)).toHaveLength(1);
            expect(() => holdout.logRerunCause(Object.assign({}, s.options, {cause: 'two\nlines'})))
                .toThrow(/one line/);
            const cause = holdout.logRerunCause(Object.assign({}, s.options, {cause: 'the host rebooted'}));
            expect(cause).toMatchObject({seq: 2, event: 'rerun-cause', attempt: A2, cause: 'the host rebooted',
                from: null, to: null});
            expect(() => holdout.logRerunCause(Object.assign({}, s.options, {cause: 'again'})))
                .toThrow(/already logged/);

            const out = await holdout.runFuturesHoldout(s.options);
            expect(out.doc.attempt_id).toBe(A2);
            expect(logLines(s.paths.evalDir)).toHaveLength(4);
            const record = recordOf(s, A2);
            expect(record.rerun_of).toMatchObject({attempt: A1, cause: 'the host rebooted', cause_seq: 2,
                cause_line_sha256: sha256(logLines(s.paths.evalDir)[1])});
            expect(record.access_log).toMatchObject({read_line_seq: 3,
                cause_line_sha256: sha256(logLines(s.paths.evalDir)[1])});

            expect(await codeOf(holdout.runFuturesHoldout(s.options))).toBe('THIRD_READ');
            expect(() => holdout.logRerunCause(Object.assign({}, s.options, {cause: 'x'}))).toThrow(/already/);
            expect(logLines(s.paths.evalDir)).toHaveLength(4);
        }, 120000);

    test('the re-run must use the same sets, code, manifest and configs; a refusal reads nothing', async () => {
        const s = setup();
        const killed = Object.assign({}, s.options, {deps: Object.assign({}, s.options.deps,
            {replayInMemory: killedReplay(s)})});
        await holdout.runFuturesHoldout(killed).catch(() => {});
        holdout.logRerunCause(Object.assign({}, s.options, {cause: 'out of memory'}));
        s.writeSets({'es-daily': 'c02', 'es-hourly': 'c01', 'nq-daily': null, 'nq-hourly': null, 'gc-daily': null,
            'gc-hourly': null});
        expect(await codeOf(holdout.runFuturesHoldout(s.options))).toBe('INPUTS_CHANGED');
        s.writeSets({'es-daily': 'c01', 'es-hourly': 'c01', 'nq-daily': null, 'nq-hourly': null, 'gc-daily': null,
            'gc-hourly': null});
        s.state.head = 'b'.repeat(40);
        s.state.diff = 'src/backtest/futuresrun.js\n';
        expect(await codeOf(holdout.runFuturesHoldout(s.options))).toBe('CODE_CHANGED');
        s.state.diff = '';
        s.state.ancestor = false;
        expect(await codeOf(holdout.runFuturesHoldout(s.options))).toBe('NOT_AT_FREEZE');
        expect(logLines(s.paths.evalDir)).toHaveLength(2);
        expect(exists(s, `${A2}.record.json`)).toBe(false);
    }, 120000);

    test('an exception in a replay is a result ("not run"): final, no re-run', async () => {
        const s = setup();
        const broken = Object.assign({}, s.options, {deps: Object.assign({}, s.options.deps,
            {replayInMemory: async () => {
                throw new Error('CME calendar does not reconcile');
            }})});
        const out = await holdout.runFuturesHoldout(broken);
        expect(out.doc.classification).toMatchObject({result: 'not run'});
        expect(out.doc.classification.reason).toMatch(/es-daily did not finish: Error: CME calendar/);
        expect(out.doc.figures).toBeNull();
        expect(out.text).toMatch(/The holdout is spent/);
        expect(recordOf(s, A1)).toMatchObject({status: 'finished', emitted: true});
        expect(exists(s, `${A1}.emitted`)).toBe(true);
        expect(await codeOf(holdout.runFuturesHoldout(s.options))).toBe('READ_SPENT');
    });

    test('console lines during the replay (a risk-limit line) are held, then saved only after the record', async () => {
        const s = setup();
        const noisy = Object.assign({}, s.options, {deps: Object.assign({}, s.options.deps,
            {replayInMemory: async (...args) => {
                console.error('[TradingLogic.js] RISK LIMIT | daily-loss | measured: 0.031 | action: halt');
                return run.replayInMemory(...args);
            }})});
        const spy = jest.spyOn(process.stderr, 'write');
        await holdout.runFuturesHoldout(noisy);
        expect(spy.mock.calls.some(([m]) => String(m).includes('RISK LIMIT'))).toBe(false);
        spy.mockRestore();
        expect(s.printed.some((m) => m.includes('RISK LIMIT'))).toBe(false);
        const saved = fs.readFileSync(path.join(s.paths.out, A1, 'replay-output.log'), 'utf8');
        expect(saved).toContain('[error] [TradingLogic.js] RISK LIMIT | daily-loss');
    }, 120000);

    test('a read line under the approval id that is not this attempt\'s stops before any bar is read', async () => {
        const s = setup();
        let calls = 0;
        const now = () => {
            calls++;
            if (calls === 2) {
                // Another process gets its read in between this command's checks and its guard call
                guard.assertFuturesRead({from: '2025-11-01T00:00:00Z', to: '2025-12-02T00:00:00Z',
                    approvalId: holdout.APPROVAL_ID}, {docPath: s.paths.docPath, evalDir: s.paths.evalDir,
                    commitSha: 'a'.repeat(40)});
            }
            return new Date(Date.UTC(2026, 11, 9, 12, 0, calls));
        };
        const replays = [];
        const opts = Object.assign({}, s.options, {now, deps: Object.assign({}, s.options.deps,
            {replayInMemory: async () => replays.push(1)})});
        const error = await holdout.runFuturesHoldout(opts).catch((e) => e);
        expect(error.code).toBe('CONCURRENT_READ');
        expect(error.readSpent).toBe(true);
        expect(replays).toEqual([]);
        expect(recordOf(s, A1).status).toBe('failed');
        expect(await codeOf(holdout.runFuturesHoldout(s.options))).toBe('THIRD_READ');
    });
});

describe('the re-run pins the first attempt\'s record (issue #524)', () => {
    const recordFile = (s) => path.join(s.paths.recordDir, `${A1}.record.json`);
    /** A first attempt killed before any output, and the cause of its one re-run logged. */
    async function interruptedWithCause(cause = 'the host rebooted') {
        const s = setup();
        const killed = Object.assign({}, s.options, {deps: Object.assign({}, s.options.deps,
            {replayInMemory: killedReplay(s)})});
        await holdout.runFuturesHoldout(killed).catch(() => {});
        const pinnedText = fs.readFileSync(recordFile(s));
        const line = holdout.logRerunCause(Object.assign({}, s.options, {cause}));
        return {s, line, pinnedText};
    }
    /** The re-run is refused as RECORD_CHANGED and reads and writes nothing. */
    async function refusedAsChanged(s) {
        const before = logLines(s.paths.evalDir);
        const error = await holdout.runFuturesHoldout(s.options).catch((e) => e);
        expect(error.code).toBe('RECORD_CHANGED');
        expect(holdout.exitCodeOf(error)).toBe(1);
        expect(logLines(s.paths.evalDir)).toEqual(before);
        expect(exists(s, `${A2}.record.json`)).toBe(false);
        expect(fs.existsSync(path.join(s.paths.out, A2))).toBe(false);
        expect(exists(s, '.holdout.lock')).toBe(false);
    }

    test('the cause line carries the sha256 of the record as it stands; the honest re-run goes through', async () => {
        const {s, line, pinnedText} = await interruptedWithCause();
        expect(line.record_sha256).toBe(sha256(pinnedText));
        expect(JSON.parse(logLines(s.paths.evalDir)[1]).record_sha256).toBe(sha256(pinnedText));
        const out = await holdout.runFuturesHoldout(s.options);
        expect(out.doc.attempt_id).toBe(A2);
        expect(recordOf(s, A2).rerun_of).toMatchObject({attempt: A1, first_record_sha256: sha256(pinnedText)});
        expect(await codeOf(holdout.runFuturesHoldout(s.options))).toBe('THIRD_READ');
    }, 120000);

    test('a record rewritten after the cause line is refused, even one that still reads as re-runnable', async () => {
        const {s} = await interruptedWithCause();
        const record = readJson(recordFile(s));
        fs.writeFileSync(recordFile(s), JSON.stringify(Object.assign(record, {status: 'failed', error: 'x'}), null, 2));
        await refusedAsChanged(s);
    }, 120000);

    test('one byte of whitespace changes the hash: the record is pinned as bytes, not as parsed values', async () => {
        const {s} = await interruptedWithCause();
        fs.appendFileSync(recordFile(s), ' ');
        await refusedAsChanged(s);
    }, 120000);

    test('a marker written and then deleted along with an edited record is refused', async () => {
        const {s} = await interruptedWithCause();
        const marker = path.join(s.paths.recordDir, `${A1}.emitted`);
        fs.writeFileSync(marker, '{}\n');
        const record = readJson(recordFile(s));
        fs.writeFileSync(recordFile(s), JSON.stringify(Object.assign(record, {status: 'replayed', error: null}),
            null, 2));
        expect(await codeOf(holdout.runFuturesHoldout(s.options))).toBe('RECORD_CHANGED');
        fs.unlinkSync(marker);
        await refusedAsChanged(s);
    }, 120000);

    test('a deleted record is refused too, and restoring the exact bytes reopens the one re-run', async () => {
        const {s, pinnedText} = await interruptedWithCause();
        fs.unlinkSync(recordFile(s));
        await refusedAsChanged(s);
        fs.writeFileSync(recordFile(s), pinnedText);
        const out = await holdout.runFuturesHoldout(s.options);
        expect(out.doc.attempt_id).toBe(A2);
    }, 120000);

    test('an unchanged record that now shows an emission is still refused by the rule itself', async () => {
        const {s} = await interruptedWithCause();
        fs.writeFileSync(path.join(s.paths.recordDir, `${A1}.emitted`), '{}\n');
        expect(await codeOf(holdout.runFuturesHoldout(s.options))).toBe('READ_SPENT');
    }, 120000);

    test('a cause line without a pin (written by the guard alone) never opens the re-run', async () => {
        const s = setup();
        const killed = Object.assign({}, s.options, {deps: Object.assign({}, s.options.deps,
            {replayInMemory: killedReplay(s)})});
        await holdout.runFuturesHoldout(killed).catch(() => {});
        guard.logRerunCause({approvalId: holdout.APPROVAL_ID, attempt: A2, cause: 'no pin'},
            {docPath: s.paths.docPath, evalDir: s.paths.evalDir, now: '2026-12-09T12:00:00Z',
                commitSha: 'a'.repeat(40)});
        await refusedAsChanged(s);
    }, 120000);

    test('no cause is logged for a record that is missing or that names another read', async () => {
        const s = setup();
        const killed = Object.assign({}, s.options, {deps: Object.assign({}, s.options.deps,
            {replayInMemory: killedReplay(s)})});
        await holdout.runFuturesHoldout(killed).catch(() => {});
        const record = readJson(recordFile(s));
        fs.writeFileSync(recordFile(s), JSON.stringify(Object.assign(record, {access_log: Object.assign(
            record.access_log, {read_line_sha256: '0'.repeat(64)})})));
        expect(() => holdout.logRerunCause(Object.assign({}, s.options, {cause: 'x'})))
            .toThrow(/does not name the read line/);
        fs.unlinkSync(recordFile(s));
        expect(() => holdout.logRerunCause(Object.assign({}, s.options, {cause: 'x'}))).toThrow(/is missing/);
        expect(logLines(s.paths.evalDir)).toHaveLength(1);
    }, 120000);
});

describe('the start of emission is in the chain (issue #541)', () => {
    const recordFile = (s) => path.join(s.paths.recordDir, `${A1}.record.json`);
    const beginsOf = (s) => logLines(s.paths.evalDir).map((l) => JSON.parse(l))
        .filter((l) => l.event === 'emission-begin');
    /** A finished first attempt, then the files an editor would rewrite to make it look re-runnable. */
    async function forgedAfterEmission() {
        const s = setup();
        await holdout.runFuturesHoldout(s.options);
        const record = readJson(recordFile(s));
        fs.writeFileSync(recordFile(s), JSON.stringify(Object.assign(record, {status: 'interrupted', emitted: false,
            error: 'interrupted by SIGTERM', result_sha256: null, ended_at: null}), null, 2));
        fs.unlinkSync(path.join(s.paths.recordDir, `${A1}.emitted`));
        fs.unlinkSync(path.join(s.paths.recordDir, `${A1}.result.json`));
        fs.rmSync(path.join(s.paths.out, A1), {recursive: true, force: true});
        return s;
    }

    test('the begin line is in the chain before the marker exists, and pins the record it saw', async () => {
        const s = setup();
        const seen = [];
        const marker = path.join(s.paths.recordDir, `${A1}.emitted`);
        const origWrite = fs.writeFileSync;
        const spy = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, ...rest) => {
            if (file === marker) {
                seen.push({begins: beginsOf(s).length, markerExisted: fs.existsSync(marker),
                    record: sha256(fs.readFileSync(recordFile(s)))});
            }
            return origWrite(file, ...rest);
        });
        try {
            await holdout.runFuturesHoldout(s.options);
        } finally {
            spy.mockRestore();
        }
        expect(seen).toHaveLength(1);
        expect(seen[0]).toMatchObject({begins: 1, markerExisted: false});
        const [begin] = beginsOf(s);
        expect(begin).toMatchObject({attempt: A1, seq: 2, record_sha256: seen[0].record});
    }, 120000);

    test('a forged record, marker, result and run folders after emission began: the re-run is refused', async () => {
        const s = await forgedAfterEmission();
        const before = logLines(s.paths.evalDir);
        const cause = () => holdout.logRerunCause(Object.assign({}, s.options, {cause: 'the host rebooted'}));
        expect(cause).toThrow(/emission-begin/);
        expect(logLines(s.paths.evalDir)).toEqual(before);
        const error = await holdout.runFuturesHoldout(s.options).catch((e) => e);
        expect(error.code).toBe('READ_SPENT');
        expect(holdout.exitCodeOf(error)).toBe(1);
        expect(logLines(s.paths.evalDir)).toEqual(before);
        expect(exists(s, `${A2}.record.json`)).toBe(false);
        expect(fs.existsSync(path.join(s.paths.out, A2))).toBe(false);
        expect(exists(s, '.holdout.lock')).toBe(false);
    }, 120000);

    test('a cause that was logged before the forgery does not reopen it either', async () => {
        const s = setup();
        const killed = Object.assign({}, s.options, {deps: Object.assign({}, s.options.deps,
            {replayInMemory: killedReplay(s)})});
        await holdout.runFuturesHoldout(killed).catch(() => {});
        // Emission begins by hand in the chain, as if a run had gone past it and left no trace in the files
        guard.logEmissionBegin({approvalId: holdout.APPROVAL_ID, attempt: A1,
            recordSha256: sha256(fs.readFileSync(recordFile(s)))}, {docPath: s.paths.docPath,
            evalDir: s.paths.evalDir, now: '2026-12-09T12:00:00Z', commitSha: 'a'.repeat(40)});
        expect(() => holdout.logRerunCause(Object.assign({}, s.options, {cause: 'x'}))).toThrow(/emission-begin/);
        expect(await codeOf(holdout.runFuturesHoldout(s.options))).toBe('READ_SPENT');
    }, 120000);

    test('an attempt that failed before emission began (no begin line) still logs a cause and re-runs once',
        async () => {
            const s = setup();
            const killed = Object.assign({}, s.options, {deps: Object.assign({}, s.options.deps,
                {replayInMemory: killedReplay(s)})});
            await holdout.runFuturesHoldout(killed).catch(() => {});
            expect(beginsOf(s)).toEqual([]);
            holdout.logRerunCause(Object.assign({}, s.options, {cause: 'the host rebooted'}));
            const out = await holdout.runFuturesHoldout(s.options);
            expect(out.doc.attempt_id).toBe(A2);
            expect(beginsOf(s).map((b) => b.attempt)).toEqual([A2]);
            expect(await codeOf(holdout.runFuturesHoldout(s.options))).toBe('THIRD_READ');
            expect(() => holdout.logRerunCause(Object.assign({}, s.options, {cause: 'x'}))).toThrow(/already/);
        }, 120000);

    test('a begin line with no read before it, or for an attempt that has no read, is refused as inconsistent',
        async () => {
            const s = setup();
            const opts = {docPath: s.paths.docPath, evalDir: s.paths.evalDir, now: '2026-12-09T12:00:00Z',
                commitSha: 'a'.repeat(40)};
            const hash = '1'.repeat(64);
            guard.logEmissionBegin({approvalId: holdout.APPROVAL_ID, attempt: A1, recordSha256: hash}, opts);
            expect(await codeOf(holdout.runFuturesHoldout(s.options))).toBe('LOG_INCONSISTENT');
            expect(logLines(s.paths.evalDir)).toHaveLength(1);
        });
});

describe('the out-of-sample gate (issue #525): refused before the guard call, nothing logged or written', () => {
    const NQ_FAILS = ['ES', 'NQ', 'GC'].map((instrument) => ({instrument, id: 'A8', pass: instrument !== 'NQ'}));
    const cases = [
        ['the record says fail (pooled A2 and B1)', 'SCORE_FAILED', {status: 'fail', passes: false,
            failed: ['A2', 'B1'], pooled: {failed: ['A2', 'B1']}, verdicts: {pooled: 'fail', decides: 'fail'}}],
        ['the pooled criteria pass but A8 fails (NQ)', 'SCORE_A8_FAILED', {status: 'fail', passes: false,
            failed: ['A8'], a8: NQ_FAILS, pooled: {failed: ['A8']}, verdicts: {a8: 'fail', decides: 'fail'}}],
        ['another frozen commit', 'SCORE_COMMIT_MISMATCH', {provenance: {frozen_commit: 'e'.repeat(40)}}],
        ['the score ran on another Node version (#537)', 'SCORE_NODE_MISMATCH', {provenance: {node_version: 'v0.0.1'}}],
        ['the score records no Node version (#537)', 'SCORE_INVALID', {provenance: {node_version: null}}],
        ['another dataset manifest', 'SCORE_MANIFEST_MISMATCH',
            {provenance: {dataset_manifest_sha256: 'e'.repeat(64)}}],
        ['another config hash (gc-hourly)', 'SCORE_CONFIG_MISMATCH', {provenance: {config_sha256: {'es-daily': 'x'}}}],
        ['a trial of the score ran on a dirty tree', 'SCORE_COMMIT_MISMATCH',
            {provenance: {trial_code: [{commit: 'a'.repeat(40), dirty: true, trials: 1}]}}],
        ['the ledger at HEAD is not the one the score read', 'SCORE_LEDGER_CHANGED',
            {provenance: {ledger_sha256: 'e'.repeat(64)}}],
    ];

    const refusedCleanly = async (s, code) => {
        const error = await holdout.runFuturesHoldout(s.options).catch((e) => e);
        expect(error.code).toBe(code);
        expect(holdout.exitCodeOf(error)).toBe(1);
        expect(logLines(s.paths.evalDir)).toEqual([]);
        expect(exists(s, `${A1}.record.json`)).toBe(false);
        expect(exists(s, '.holdout.lock')).toBe(false);
        return error;
    };

    test.each(cases)('%s: %s', async (name, code, change) => {
        const s = setup();
        if (change.provenance && change.provenance.config_sha256) {
            change.provenance.config_sha256 = Object.assign({}, s.configs, {'gc-hourly': '0'.repeat(64)});
        }
        s.writeScore(change);
        await refusedCleanly(s, code);
    });

    test('a missing record: none named, or the named file does not exist', async () => {
        const s = setup();
        const none = await holdout.runFuturesHoldout(Object.assign({}, s.options, {score: undefined}))
            .catch((e) => e);
        expect(none.code).toBe('SCORE_MISSING');
        expect(none.message).toMatch(/--score <file>/);
        fs.unlinkSync(s.paths.score);
        expect((await refusedCleanly(s, 'SCORE_MISSING')).message).toMatch(/Cannot read the score record/);
    });

    test('a record git does not track (the default fsd-scores/ output is ignored) is not the committed one',
        async () => {
            const s = setup();
            s.state.tracked = false;
            await refusedCleanly(s, 'SCORE_NOT_COMMITTED');
            expect(s.gitCalls).toContainEqual(['ls-files', '--error-unmatch', '--', 'docs/reports/fsd-score-a1.json']);
        });

    test('all match and pass: the gate opens and the record names the score', async () => {
        const s = setup({sets: {'es-daily': null, 'es-hourly': null, 'nq-daily': null, 'nq-hourly': null,
            'gc-daily': null, 'gc-hourly': null}});
        const out = await holdout.runFuturesHoldout(s.options);
        expect(out.doc.classification.result).toBe('not run');
        expect(recordOf(s, A1).score_sha256).toBe(sha256(fs.readFileSync(s.paths.score)));
    });

    test('a re-run must name the same score record as the first attempt', async () => {
        const s = setup();
        const killed = Object.assign({}, s.options, {deps: Object.assign({}, s.options.deps,
            {replayInMemory: killedReplay(s)})});
        await holdout.runFuturesHoldout(killed).catch(() => {});
        holdout.logRerunCause(Object.assign({}, s.options, {cause: 'the host rebooted'}));
        s.writeScore({id: 'fsd-score-a2'});
        expect(await codeOf(holdout.runFuturesHoldout(s.options))).toBe('INPUTS_CHANGED');
        expect(logLines(s.paths.evalDir)).toHaveLength(2);
        expect(exists(s, `${A2}.record.json`)).toBe(false);
    }, 120000);
});

describe('the recompute (issue #529): the score again from its inputs, refused on any difference', () => {
    // The seam's recompute returns the committed record; `state.rescore` turns it into what the score command would
    // compute, so each case is a committed record edited by hand. The real recompute runs in
    // eval.futuresscore.run.unit.test.js
    const failing = (r, change) => Object.assign(r, {status: 'fail', passes: false}, change,
        {verdicts: Object.assign(r.verdicts, {decides: 'fail'}, change.verdicts)});
    const cases = [
        ['A8 recomputes as failed for NQ',
            /differs: status .*; passes .*; failed .*; verdicts .*; a8 \(committed .*"NQ","pass":true.*"NQ","pass":fa/,
            (r) => failing(r, {failed: ['A8'], a8: r.a8.map((x) => Object.assign(x, {pass: x.instrument !== 'NQ'})),
                pooled: Object.assign(r.pooled, {failed: ['A8']}), verdicts: {a8: 'fail'}})],
        ['the pooled verdict recomputes as failed (B1)', new RegExp(String.raw`verdicts \(committed \{"a8":"pass",` +
            String.raw`"decides":"pass","pooled":"pass"\}, recomputed \{"a8":"pass","decides":"fail",` +
            String.raw`"pooled":"fail"\}\)`),
        (r) => failing(r, {failed: ['B1'], pooled: Object.assign(r.pooled, {failed: ['B1']}),
            verdicts: {pooled: 'fail'}})],
        ['trial_code recomputes to another commit', new RegExp(String.raw`^The committed score record docs/reports/` +
            String.raw`fsd-score-a1\.json is not what the score command computes from its inputs and the ledger at ` +
            String.raw`HEAD; differs: provenance\.trial_code \(committed \[\{"commit":"a{40}","dirty":false,` +
            String.raw`"trials":48\}\], recomputed \[\{"commit":"b{40}","dirty":false,"trials":48\}\]\)$`),
        (r) => Object.assign(r.provenance, {trial_code: [{commit: 'b'.repeat(40), dirty: false, trials: 48}]}) && r],
        ['a pooled figure differs',
            /differs: pooled\.criteria \(committed \[\{"id":"A1","pass":true\},.*recomputed \[\{"id":"A1","pass":tru/,
            (r) => Object.assign(r.pooled.criteria[0], {value: 0.25}) && r],
    ];

    const refusedCleanly = async (s, code) => {
        const error = await holdout.runFuturesHoldout(s.options).catch((e) => e);
        expect(error.code).toBe(code);
        expect(holdout.exitCodeOf(error)).toBe(1);
        expect(logLines(s.paths.evalDir)).toEqual([]);
        expect(exists(s, `${A1}.record.json`)).toBe(false);
        expect(exists(s, '.holdout.lock')).toBe(false);
        return error;
    };

    test.each(cases)('%s: refused, nothing logged, no record, no lock', async (name, message, edit) => {
        const s = setup();
        s.state.rescore = edit;
        expect((await refusedCleanly(s, 'SCORE_RECOMPUTE_MISMATCH')).message).toMatch(message);
        expect(s.rescoreCalls).toHaveLength(1);
    });

    test('the recorded cells, under the repository, with the ledger at HEAD, before the guard call', async () => {
        const s = setup();
        const linesAtRecompute = [];
        s.state.rescore = (r) => {
            linesAtRecompute.push(logLines(s.paths.evalDir).length);
            return r;
        };
        const killed = Object.assign({}, s.options, {deps: Object.assign({}, s.options.deps,
            {replayInMemory: killedReplay(s)})});
        await holdout.runFuturesHoldout(killed).catch(() => {});
        expect(linesAtRecompute).toEqual([0]);                      // the read line came after the recompute
        expect(logLines(s.paths.evalDir)).toHaveLength(1);
        const [{specs, scoreOptions, env}] = s.rescoreCalls;
        expect(specs[0]).toEqual({cell: 'es-daily', walkForward: path.join(s.dir, 'walkforward', 'fsd-es-daily-a1'),
            costs2x: path.join(s.dir, 'walkforward', 'fsd-es-daily-a1', 'costs2x', 'c2x'),
            log: path.join(s.dir, 'fsd-logs', 'es-daily-a1.log'), config12: 'abcdef012345'});
        expect(specs[1].config12).toBeUndefined();                  // a cell run without --config
        expect(specs.map((x) => x.cell)).toEqual(['es-daily', 'es-hourly', 'nq-daily', 'nq-hourly', 'gc-daily',
            'gc-hourly']);
        expect(scoreOptions).toEqual({trialsDir: s.paths.trialsDir, seeds: 20});
        expect(env).toMatchObject({repoRoot: s.dir, docText: fs.readFileSync(s.paths.docPath, 'utf8'),
            git: s.git, parseFreeze: holdout.parseHoldoutFreeze});
    }, 120000);

    test('a committed field edited out of shape differs from the recomputed one; it does not throw', async () => {
        const s = setup();
        s.writeScore({pooled: {failed: [], criteria: null}});
        s.state.rescore = (r) => Object.assign(r, {pooled: Object.assign(r.pooled, {criteria: [{id: 'A1',
            pass: true}]})});
        expect((await refusedCleanly(s, 'SCORE_RECOMPUTE_MISMATCH')).message).toMatch(new RegExp(
            String.raw`differs: pooled\.criteria \(committed \{"unreadable":"TypeError: .*\}, recomputed ` +
            String.raw`\[\{"id":"A1","pass":true\}\]\)$`));
    });

    test('inputs that cannot be scored again are refused cleanly', async () => {
        const s = setup();
        s.state.rescore = () => {
            throw new Error('The log of es-daily (fsd-logs/es-daily-a1.log) cannot be read');
        };
        expect((await refusedCleanly(s, 'SCORE_RECOMPUTE_FAILED')).message)
            .toMatch(/^The recorded inputs cannot be scored again \(Error: The log of es-daily .* unread$/);
    });

    test.each([
        ['no cells (a record written before #529)', undefined],
        ['five cells', (cells) => cells.slice(1)],
        ['a folder outside the repository', (cells) => [Object.assign(cells[0], {log: '../logs/es.log'})]
            .concat(cells.slice(1))],
        ['an absolute path', (cells) => [Object.assign(cells[0], {walk_forward: '/data/wf'})].concat(cells.slice(1))],
        ['a cell named twice', (cells) => [cells[1]].concat(cells.slice(1))],
        ['a bad config12', (cells) => [Object.assign(cells[0], {config12: 'xyz'})].concat(cells.slice(1))],
    ])('a record whose cells cannot be scored again: %s', async (name, change) => {
        const s = setup();
        const cells = setupCells(s);
        s.writeScore({provenance: {cells: change === undefined ? undefined : change(cells)}});
        expect((await refusedCleanly(s, 'SCORE_INVALID')).message).toMatch(/provenance\.cells, issue #529/);
        expect(s.rescoreCalls).toEqual([]);
    });

    test('cells in another order (the score command takes any) are scored again in that order', async () => {
        const s = setup({sets: {'es-daily': null, 'es-hourly': null, 'nq-daily': null, 'nq-hourly': null,
            'gc-daily': null, 'gc-hourly': null}});
        s.writeScore({provenance: {cells: setupCells(s).reverse()}});
        expect((await holdout.runFuturesHoldout(s.options)).doc.classification.result).toBe('not run');
        expect(s.rescoreCalls[0].specs.map((x) => x.cell)).toEqual(['gc-hourly', 'gc-daily', 'nq-hourly', 'nq-daily',
            'es-hourly', 'es-daily']);
    });

    test('a record changed between the check and the recompute is refused', async () => {
        const s = setup();
        const real = fs.readFileSync;
        let reads = 0;
        const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...rest) => {
            if (file === s.paths.score && ++reads === 2) return real(file, ...rest).replace('fsd-score-a1', 'x');
            return real(file, ...rest);
        });
        try {
            expect((await refusedCleanly(s, 'SCORE_RECOMPUTE_MISMATCH')).message).toMatch(/changed after it was/);
        } finally {
            spy.mockRestore();
        }
    });

    test('the cheaper refusals come first: a bad sets file never reaches the recompute', async () => {
        const s = setup();
        s.writeSets({'es-daily': 'x1'});
        await refusedCleanly(s, 'BAD_SETS');
        expect(s.rescoreCalls).toEqual([]);
    });
});

/** The cells the fixture's record names. */
const setupCells = (s) => readJson(s.paths.score).provenance.cells;

describe('nothing to read, and refusals before the read', () => {
    test('no cell has a set: not run, the guard is not called, and the attempt is closed', async () => {
        const s = setup({sets: {'es-daily': null, 'es-hourly': null, 'nq-daily': null, 'nq-hourly': null,
            'gc-daily': null, 'gc-hourly': null}});
        const out = await holdout.runFuturesHoldout(s.options);
        expect(out.doc.classification.result).toBe('not run');
        expect(logLines(s.paths.evalDir)).toEqual([]);
        expect(recordOf(s, A1)).toMatchObject({status: 'finished', range: null, access_log: null});
        expect(await codeOf(holdout.runFuturesHoldout(s.options))).toBe('RECORD_MISMATCH');
    });

    test('each refusal leaves the access log empty and the attempt unspent', async () => {
        const s = setup();
        s.state.status = ' M src/backtest/futuresrun.js\n';
        expect(await codeOf(holdout.runFuturesHoldout(s.options))).toBe('TREE_DIRTY');
        s.state.status = '?? eval/futures-holdout/\n M eval/futures-access.jsonl\n';
        // The score record names what the freeze block names (else the gate refuses first); the files on disk differ
        const configs = Object.assign({}, s.configs, {'es-daily': '0'.repeat(64)});
        s.rewriteDoc({configs});
        s.writeScore({provenance: {config_sha256: configs}});
        expect(await codeOf(holdout.runFuturesHoldout(s.options))).toBe('CONFIG_NOT_FROZEN');
        s.rewriteDoc({manifest: '0'.repeat(64)});
        s.writeScore({provenance: {dataset_manifest_sha256: '0'.repeat(64)}});
        expect(await codeOf(holdout.runFuturesHoldout(s.options))).toBe('MANIFEST_NOT_FROZEN');
        s.rewriteDoc();
        s.writeScore();
        const late = Object.assign({}, s.options, {deps: Object.assign({}, s.options.deps,
            {dataStartMs: () => fixture.window.from})});
        expect(await codeOf(holdout.runFuturesHoldout(late))).toBe('DATA_TOO_SHORT');
        expect(await codeOf(holdout.runFuturesHoldout(Object.assign({}, s.options, {sets: undefined}))))
            .toBe('BAD_SETS');
        s.writeSets({'es-daily': 'c09', 'es-hourly': null, 'nq-daily': null, 'nq-hourly': null, 'gc-daily': null,
            'gc-hourly': null});
        expect(await codeOf(holdout.runFuturesHoldout(s.options))).toBe('BAD_SETS');
        const before = Object.assign({}, s.options, {window: {from: fixture.window.from - 864e5 * 30,
            to: fixture.window.to}});
        expect(await codeOf(holdout.runFuturesHoldout(before))).toBe('BAD_WINDOW');
        fs.writeFileSync(path.join(s.paths.recordDir, '.holdout.lock'), '');
        expect(await codeOf(holdout.runFuturesHoldout(s.options))).toBe('LOCKED');
        expect(logLines(s.paths.evalDir)).toEqual([]);
        expect(exists(s, `${A1}.record.json`)).toBe(false);
    });

    test('a guard refusal at the read call leaves a pending record, and the next attempt is still a1', async () => {
        const s = setup();
        fs.writeFileSync(path.join(s.paths.evalDir, `futures-access.jsonl${guard.LOCK_SUFFIX}`), '');
        const error = await holdout.runFuturesHoldout(s.options).catch((e) => e);
        expect(error.code).toBe('LOG_LOCKED');
        expect(holdout.exitCodeOf(error)).toBe(1);
        expect(recordOf(s, A1).status).toBe('pending');
        const files = {a1: holdout.attemptFiles(s.paths.recordDir, s.paths.out, A1),
            a2: holdout.attemptFiles(s.paths.recordDir, s.paths.out, A2)};
        expect(holdout.decideAttempt(holdout.logState(s.paths.evalDir), files)).toEqual({attempt: A1});
    });
});

describe('the futures run path outside the holdout read is unchanged', () => {
    test('a run whose range reaches the boundary is still refused without the read', () => {
        const futuresRun = require('../src/backtest/futuresrun');
        expect(() => futuresRun.provenance({dataset: fixture.dataset, root: 'ES', from: fixture.window.from - 864e5,
            to: fixture.window.to})).toThrow(/futures holdout/);
        expect(guard.activeFuturesGrant()).toBeNull();
    });
});
