/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const {createLedger, openLedger, LedgerError, KINDS, APPENDABLE, GENESIS_PREV, sha256} =
    require('../src/forward/ledger');

const POINT0 = {
    point0Ms: Date.UTC(2026, 11, 7, 8), point0: '2026-12-07T08:00:00.000Z', attemptId: 'carry-paper-1',
    commit: 'a'.repeat(40), configSha256: 'b'.repeat(64), startingEquityBtc: 1, approvalId: 'ruling-279-2026-12-05',
    schema: 1,
};

const SAMPLES = {
    decision: {
        atMs: 1, pointMs: 2, barMs: 3, price: 100000.5, rowsUsed: 168, coverage: 1, annualisedFunding: 0.07,
        equityBtc: 1, positionBefore: 0, direction: -1, target: -100000, action: 'trade', reason: 'direction change',
        orderAmount: 100000, side: 'sell', fundingRows: [{time_ms: 3600000, interest_1h: 0.00001}], lastRowMs: 3600000,
        balanceBtc: 1, retries: 0, clockSkewMs: 12,
    },
    paperFill: {
        atMs: 1, cause: 'rebalance', pointMs: 2, decisionSeq: 1, barMs: 3, laterBar: false, side: 'sell',
        amount: 100000, open: 100001, fillPrice: 100000, slippageTicks: 2, tickSize: 0.5, feeRate: 0.00035,
        feeBtc: 0.00035, realizedBtc: 0, positionAfter: -100000, averagePriceAfter: 100000, retries: 0,
    },
    snapshot: {
        atMs: 1, reason: 'daily', pointMs: 2, markBarMs: 3, markPrice: 100000, balanceBtc: 1, equityBtc: 1,
        equityUsd: 100000, unrealizedBtc: 0, positionUsd: 0, averagePrice: 0, realizedBtcCum: 0, feesBtcCum: 0,
        fundingBtcCum: 0, fundingThroughMs: null, pendingFundingHours: [], peakEquityUsd: 100000, peakEquityBtc: 1,
        drawdownUsd: 0, drawdownBtc: 0,
    },
    alert: {atMs: 1, code: 'read-failed', pointMs: null, positionUsd: null, values: [1, 2]},
    stopped: {atMs: 1, cause: 'end', positionUsd: 0, closeFillSeq: null, lastSnapshotSeq: null},
};

let dir;
beforeEach(() => {
    dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-')), 'state');
});
afterEach(() => {
    fs.rmSync(path.dirname(dir), {recursive: true, force: true});
});

const fresh = () => createLedger({dir, point0: POINT0});
const clone = (v) => JSON.parse(JSON.stringify(v));
const fileOf = () => path.join(dir, 'ledger.jsonl');
const linesOf = () => fs.readFileSync(fileOf(), 'utf8').split('\n').slice(0, -1);

describe('createLedger and openLedger', () => {
    test('createLedger writes line 0 as point0, chained to 64 zeros, in a 0700 folder and a 0600 file', () => {
        const ledger = fresh();
        expect(linesOf()).toHaveLength(1);
        expect(ledger.firstLine()).toEqual(Object.assign({seq: 0, kind: 'point0', prev: GENESIS_PREV}, POINT0));
        expect(ledger.firstLineText()).toBe(linesOf()[0]);
        expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
        expect(fs.statSync(fileOf()).mode & 0o777).toBe(0o600);
        expect(ledger.verifyChain()).toEqual({ok: true, lines: 1, headSha256: sha256(linesOf()[0]), firstBadSeq: null});
    });

    test('createLedger fails when ledger.jsonl exists and leaves it unchanged', () => {
        fresh();
        const before = fs.readFileSync(fileOf(), 'utf8');
        expect(() => fresh()).toThrow(/EEXIST/);
        expect(fs.readFileSync(fileOf(), 'utf8')).toBe(before);
    });

    test('createLedger refuses an open folder, a symlinked folder or file, a bad point0', () => {
        fs.mkdirSync(dir, {recursive: true, mode: 0o755});
        fs.chmodSync(dir, 0o755);
        expect(() => fresh()).toThrow(/mode 0700/);
        fs.chmodSync(dir, 0o700);
        fs.symlinkSync(path.join(dir, 'elsewhere'), fileOf());
        expect(() => fresh()).toThrow();
        const link = path.join(path.dirname(dir), 'link');
        fs.symlinkSync(dir, link);
        expect(() => createLedger({dir: link, point0: POINT0})).toThrow(/symlink/);
        expect(() => createLedger({dir: path.join(path.dirname(dir), 'new'), point0: {}})).toThrow(LedgerError);
        expect(() => createLedger({dir: path.join(path.dirname(dir), 'new2'),
            point0: Object.assign({}, POINT0, {point0: '2026-12-08T08:00:00.000Z'})})).toThrow(/time of point0Ms/);
    });

    test('openLedger verifies the chain and resumes appending with the right seq and prev', () => {
        const first = fresh();
        first.append('alert', SAMPLES.alert);
        const reopened = openLedger({dir});
        const entry = reopened.append('decision', SAMPLES.decision);
        expect(entry.seq).toBe(2);
        expect(entry.prev).toBe(sha256(linesOf()[1]));
        expect(openLedger({dir}).verifyChain()).toMatchObject({ok: true, lines: 3});
    });

    test('openLedger throws on a broken chain, a missing file, and a point0 that differs', () => {
        expect(() => openLedger({dir: path.dirname(dir)})).toThrow();
        const ledger = fresh();
        ledger.append('alert', SAMPLES.alert);
        expect(openLedger({dir, expectedPoint0: POINT0}).firstLine().attemptId).toBe('carry-paper-1');
        expect(openLedger({dir, expectedPoint0: JSON.stringify(POINT0)})).toBeTruthy();
        expect(openLedger({dir, expectedPoint0: ledger.firstLineText()})).toBeTruthy();
        expect(() => openLedger({dir, expectedPoint0: Object.assign({}, POINT0, {attemptId: 'other'})}))
            .toThrow(/differs/);
        expect(() => openLedger({dir, expectedPoint0: Object.assign({x: 1}, POINT0)})).toThrow(/not a POINT0/);
        const lines = linesOf();
        fs.writeFileSync(fileOf(), lines[0].replace('carry-paper-1', 'carry-paper-2') + '\n' + lines[1] + '\n');
        expect(() => openLedger({dir})).toThrow(/chain check failed/);
    });

    test('openLedger refuses a symlinked ledger file', () => {
        fresh();
        const real = path.join(path.dirname(dir), 'real.jsonl');
        fs.renameSync(fileOf(), real);
        fs.symlinkSync(real, fileOf());
        expect(() => openLedger({dir})).toThrow(/symlink/);
    });
});

describe('append', () => {
    test('refuses point0 and every unknown kind', () => {
        const ledger = fresh();
        expect(() => ledger.append('point0', POINT0)).toThrow(/cannot append/);
        for (const kind of ['', 'Decision', 'other', '__proto__', 'constructor', 'toString', null, undefined, 7]) {
            expect(() => ledger.append(kind, SAMPLES.alert)).toThrow(/cannot append/);
        }
        expect(linesOf()).toHaveLength(1);
    });

    test('APPENDABLE names the five kinds and KINDS adds point0', () => {
        expect(APPENDABLE).toEqual(['decision', 'paperFill', 'snapshot', 'alert', 'stopped']);
        expect(Object.keys(KINDS).sort()).toEqual([...APPENDABLE, 'point0'].sort());
    });

    test.each(APPENDABLE)('%s: a valid record is written with seq, kind and prev, then its fields in order', (kind) => {
        const ledger = fresh();
        const entry = ledger.append(kind, SAMPLES[kind]);
        expect(Object.keys(entry)).toEqual(['seq', 'kind', 'prev', ...Object.keys(KINDS[kind])]);
        expect(entry).toMatchObject({seq: 1, kind, prev: sha256(linesOf()[0])});
        expect(ledger.verifyChain().ok).toBe(true);
    });

    test.each(APPENDABLE)('%s: the sample holds exactly the allowlist (so the tests below cover every key)', (kind) => {
        expect(Object.keys(SAMPLES[kind]).sort()).toEqual(Object.keys(KINDS[kind]).sort());
    });

    test.each(APPENDABLE)('%s: an extra key, or an account-named key, fails', (kind) => {
        const ledger = fresh();
        for (const key of ['extra', 'username', 'email', 'account_id', 'client_id', 'api_key', 'token', 'seq', 'kind',
            'prev']) {
            const record = Object.assign(clone(SAMPLES[kind]), {[key]: 'x'});
            expect(() => ledger.append(kind, record)).toThrow(/unexpected key/);
        }
        expect(linesOf()).toHaveLength(1);
    });

    test.each(APPENDABLE)('%s: a missing key fails, for every key', (kind) => {
        const ledger = fresh();
        for (const key of Object.keys(KINDS[kind])) {
            const record = clone(SAMPLES[kind]);
            delete record[key];
            expect(() => ledger.append(kind, record)).toThrow(new RegExp(`missing key "${key}"`));
        }
        expect(linesOf()).toHaveLength(1);
    });

    test.each(APPENDABLE)('%s: a non-finite number, a wrong type or undefined in any field fails', (kind) => {
        const ledger = fresh();
        for (const key of Object.keys(KINDS[kind])) {
            for (const bad of [NaN, Infinity, -Infinity, undefined, {}, [], 'x', true, 1e400]) {
                const record = clone(SAMPLES[kind]);
                record[key] = bad;
                const valid = KINDS[kind][key](bad);
                if (!valid) {
                    expect(() => ledger.append(kind, record)).toThrow(LedgerError);
                }
            }
        }
        expect(linesOf()).toHaveLength(1);
    });

    test('a path, a host name or a message in any string field fails', () => {
        const ledger = fresh();
        const texts = ['/home/x', '~/s', 'C:\\x', 'host.example.ts.net', 'free text here'];
        const stringFields = [];
        for (const kind of APPENDABLE) {
            for (const [key, value] of Object.entries(SAMPLES[kind])) {
                if (typeof value === 'string') {
                    stringFields.push([kind, key]);
                }
            }
        }
        expect(stringFields.map(([k, f]) => `${k}.${f}`).sort()).toEqual([
            'alert.code', 'decision.action', 'decision.reason', 'decision.side', 'paperFill.cause', 'paperFill.side',
            'snapshot.reason', 'stopped.cause']);
        for (const [kind, key] of stringFields) {
            for (const text of texts) {
                const record = Object.assign(clone(SAMPLES[kind]), {[key]: text});
                expect(() => ledger.append(kind, record)).toThrow(LedgerError);
            }
        }
        for (const text of texts) {
            expect(() => createLedger({dir: path.join(path.dirname(dir), 'p0'),
                point0: Object.assign({}, POINT0, {attemptId: text})})).toThrow(LedgerError);
            for (const key of ['point0', 'commit', 'configSha256', 'approvalId']) {
                expect(() => createLedger({dir: path.join(path.dirname(dir), 'p0'),
                    point0: Object.assign({}, POINT0, {[key]: text})})).toThrow(LedgerError);
            }
        }
        expect(linesOf()).toHaveLength(1);
    });

    test('the decision reason is a closed enum', () => {
        const ledger = fresh();
        for (const reason of ['at target', 'direction change', 'outside band', 'inside band', 'coverage']) {
            expect(ledger.append('decision', Object.assign(clone(SAMPLES.decision), {reason})).reason).toBe(reason);
        }
        const skipText = 'funding known for 100 of the last 168 hours, below minCoverage';
        expect(() => ledger.append('decision', Object.assign(clone(SAMPLES.decision), {reason: skipText})))
            .toThrow(LedgerError);
    });

    test('point0 fields: pattern, enum and literal checks', () => {
        const make = (patch) => () => createLedger({dir: path.join(path.dirname(dir), 'q'),
            point0: Object.assign({}, POINT0, patch)});
        expect(make({attemptId: 'A'})).toThrow(LedgerError);
        expect(make({attemptId: 'a'.repeat(33)})).toThrow(LedgerError);
        expect(make({commit: 'a'.repeat(39)})).toThrow(LedgerError);
        expect(make({configSha256: 'B'.repeat(64)})).toThrow(LedgerError);
        expect(make({startingEquityBtc: 2})).toThrow(LedgerError);
        expect(make({approvalId: 'ruling-280'})).toThrow(LedgerError);
        expect(make({schema: 2})).toThrow(LedgerError);
        expect(make({point0: '2026-12-07T09:00:00.000Z'})).toThrow(LedgerError);
        expect(make({atMs: 1})).toThrow(/unexpected key/);
    });

    test('stopped causes: the closed set and the operator forms only', () => {
        const ledger = fresh();
        const bad = ['RL3', 'OF7', 'operator', 'operator:x', 'operator:OF7', 'End', 'Owner', 'operator:RL3',
            'operator:RL6', 'operator:RL12', 'operator:RL0', 'RL6'];
        for (const cause of bad) {
            expect(() => ledger.append('stopped', Object.assign(clone(SAMPLES.stopped), {cause}))).toThrow(LedgerError);
        }
        const good = ['RL1', 'RL2', 'RL4', 'RL5', 'OF1', 'OF6', 'end', 'owner', 'operator:RL1', 'operator:RL2',
            'operator:RL4', 'operator:RL5', 'operator:OF1', 'operator:OF2', 'operator:OF6'];
        for (const cause of good) {
            const other = path.join(path.dirname(dir), `s-${cause.replace(':', '-')}`);
            const l = createLedger({dir: other, point0: POINT0});
            expect(l.append('stopped', Object.assign(clone(SAMPLES.stopped), {cause})).cause).toBe(cause);
        }
    });

    test('list fields are bounded: 72 pending hours, 4 alert values, nested row keys exact', () => {
        const ledger = fresh();
        const snap = (pendingFundingHours) => Object.assign(clone(SAMPLES.snapshot), {pendingFundingHours});
        expect(ledger.append('snapshot', snap(Array.from({length: 72}, (_, i) => i))).seq).toBe(1);
        expect(() => ledger.append('snapshot', snap(Array.from({length: 73}, (_, i) => i)))).toThrow(LedgerError);
        expect(() => ledger.append('alert', Object.assign(clone(SAMPLES.alert), {values: [1, 2, 3, 4, 5]})))
            .toThrow(LedgerError);
        const row = (r) => Object.assign(clone(SAMPLES.decision), {fundingRows: [r]});
        expect(() => ledger.append('decision', row({time_ms: 1, interest_1h: 0, interest_8h: 0}))).toThrow(LedgerError);
        expect(() => ledger.append('decision', row({time_ms: 1}))).toThrow(LedgerError);
        expect(() => ledger.append('decision', row({time_ms: 1, interest_1h: NaN}))).toThrow(LedgerError);
    });

    test('nothing can follow the stopped line, and a second stopped is refused', () => {
        const ledger = fresh();
        ledger.append('stopped', SAMPLES.stopped);
        expect(() => ledger.append('alert', SAMPLES.alert)).toThrow(/stopped/);
        expect(() => ledger.append('stopped', SAMPLES.stopped)).toThrow(/stopped/);
        expect(() => openLedger({dir}).append('alert', SAMPLES.alert)).toThrow(/stopped/);
        expect(ledger.verifyChain().ok).toBe(true);
    });

    test('refuses to write when another writer changed the file', () => {
        const ledger = fresh();
        const other = openLedger({dir});
        other.append('alert', SAMPLES.alert);
        expect(() => ledger.append('alert', SAMPLES.alert)).toThrow(/changed/);
        expect(openLedger({dir}).verifyChain()).toMatchObject({ok: true, lines: 2});
    });

    test('refuses to write through a symlink', () => {
        const ledger = fresh();
        const real = path.join(path.dirname(dir), 'real.jsonl');
        fs.renameSync(fileOf(), real);
        fs.symlinkSync(real, fileOf());
        expect(() => ledger.append('alert', SAMPLES.alert)).toThrow();
    });
});

describe('verifyChain', () => {
    const build = () => {
        const ledger = fresh();
        ledger.append('snapshot', SAMPLES.snapshot);
        ledger.append('decision', SAMPLES.decision);
        ledger.append('paperFill', SAMPLES.paperFill);
        ledger.append('alert', SAMPLES.alert);
        return ledger;
    };
    const rewrite = (lines) => fs.writeFileSync(fileOf(), lines.map((l) => l + '\n').join(''));

    test('a clean chain reports ok, the line count and the head hash', () => {
        const ledger = build();
        expect(ledger.verifyChain()).toEqual({ok: true, lines: 5, headSha256: sha256(linesOf()[4]), firstBadSeq: null});
    });

    test('an edited line fails at the line after it', () => {
        const ledger = build();
        const lines = linesOf();
        lines[2] = lines[2].replace('"price":100000.5', '"price":100000.25');
        rewrite(lines);
        expect(ledger.verifyChain()).toMatchObject({ok: false, lines: 5, firstBadSeq: 3});
    });

    test('reordered lines fail', () => {
        const ledger = build();
        const lines = linesOf();
        [lines[2], lines[3]] = [lines[3], lines[2]];
        rewrite(lines);
        expect(ledger.verifyChain()).toMatchObject({ok: false, firstBadSeq: 2});
    });

    test('a deleted line, a duplicated line and a truncated file fail', () => {
        const ledger = build();
        const lines = linesOf();
        rewrite([...lines.slice(0, 2), ...lines.slice(3)]);
        expect(ledger.verifyChain()).toMatchObject({ok: false, firstBadSeq: 2});
        rewrite([...lines.slice(0, 3), lines[2]]);
        expect(ledger.verifyChain()).toMatchObject({ok: false, firstBadSeq: 3});
        fs.writeFileSync(fileOf(), lines.join('\n').slice(0, -10));
        expect(ledger.verifyChain()).toMatchObject({ok: false, firstBadSeq: 4});
    });

    test('a bad first line fails: wrong kind, wrong prev, wrong seq', () => {
        const ledger = build();
        const lines = linesOf();
        rewrite([lines[1], ...lines.slice(2)]);
        expect(ledger.verifyChain()).toMatchObject({ok: false, firstBadSeq: 0});
        rewrite([lines[0].replace(GENESIS_PREV, 'f'.repeat(64)), ...lines.slice(1)]);
        expect(ledger.verifyChain()).toMatchObject({ok: false, firstBadSeq: 0});
        rewrite([lines[0].replace('"seq":0', '"seq":1'), ...lines.slice(1)]);
        expect(ledger.verifyChain()).toMatchObject({ok: false, firstBadSeq: 0});
    });

    test('a second point0 line, an unknown kind, a line that breaks its allowlist and a blank line fail', () => {
        const ledger = build();
        const lines = linesOf();
        const forge = (seq, prev, extra) =>
            JSON.stringify(Object.assign({seq, kind: 'alert', prev}, SAMPLES.alert, extra));
        const prev4 = sha256(lines[4]);
        const p0 = JSON.parse(lines[0]);
        for (const text of [
            JSON.stringify(Object.assign({}, p0, {seq: 5, prev: prev4})),
            JSON.stringify({seq: 5, kind: 'order', prev: prev4}),
            forge(5, prev4, {username: 'u'}),
            forge(5, prev4, {code: 'free text'}),
            '',
        ]) {
            fs.writeFileSync(fileOf(), lines.join('\n') + '\n' + text + '\n');
            expect(ledger.verifyChain()).toMatchObject({ok: false, firstBadSeq: 5});
        }
    });

    test('a stopped line that is not last fails', () => {
        const ledger = fresh();
        ledger.append('stopped', SAMPLES.stopped);
        const lines = linesOf();
        const next = JSON.stringify(Object.assign({seq: 2, kind: 'alert', prev: sha256(lines[1])}, SAMPLES.alert));
        fs.writeFileSync(fileOf(), lines.join('\n') + '\n' + next + '\n');
        expect(ledger.verifyChain()).toMatchObject({ok: false, firstBadSeq: 1});
    });

    test('an empty or missing file fails', () => {
        const ledger = fresh();
        fs.writeFileSync(fileOf(), '');
        expect(ledger.verifyChain()).toEqual({ok: false, lines: 0, headSha256: null, firstBadSeq: 0});
        fs.rmSync(fileOf());
        expect(ledger.verifyChain().ok).toBe(false);
    });
});

describe('last, records and firstLine', () => {
    test('records returns every record of a kind oldest first, last the newest, null when none', () => {
        const ledger = fresh();
        expect(ledger.last('decision')).toBeNull();
        expect(ledger.records('decision')).toEqual([]);
        ledger.append('decision', SAMPLES.decision);
        ledger.append('alert', SAMPLES.alert);
        ledger.append('decision', Object.assign(clone(SAMPLES.decision), {pointMs: 99}));
        ledger.append('alert', Object.assign(clone(SAMPLES.alert), {code: 'late-row'}));
        expect(ledger.records('decision').map((r) => [r.seq, r.pointMs])).toEqual([[1, 2], [3, 99]]);
        expect(ledger.last('decision')).toMatchObject({seq: 3, pointMs: 99});
        expect(ledger.last('alert')).toMatchObject({seq: 4, code: 'late-row'});
        expect(ledger.last('paperFill')).toBeNull();
        expect(ledger.last('stopped')).toBeNull();
        expect(ledger.records('point0')).toHaveLength(1);
        expect(() => ledger.records('order')).toThrow(/unknown kind/);
        expect(() => ledger.last('__proto__')).toThrow(/unknown kind/);
    });

    test('they read the file, so a second handle sees what the first wrote', () => {
        const a = fresh();
        const b = openLedger({dir});
        a.append('alert', SAMPLES.alert);
        expect(b.last('alert')).toMatchObject({seq: 1});
        expect(b.firstLine().attemptId).toBe('carry-paper-1');
    });
});

test('the module graph requires only fs, path and crypto', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'forward', 'ledger.js'), 'utf8');
    const required = [...source.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]).sort();
    expect(required).toEqual(['crypto', 'fs', 'path']);
    expect(source).not.toMatch(/private\/|API_KEY|API_SECRET|process\.env/);
});

describe('hardening (gauntlet round 1)', () => {
    const rawAlert = (prev, seq, body) => `{"seq":${seq},"kind":"alert","prev":"${prev}",${body}}`;
    const FIELDS = '"atMs":1,"code":"read-failed","pointMs":null,"positionUsd":null,"values":[]';
    const appendRaw = (text) => {
        fs.writeFileSync(fileOf(), fs.readFileSync(fileOf(), 'utf8') + text + '\n');
    };
    const headHash = () => sha256(linesOf()[linesOf().length - 1]);

    test('a correctly chained line in the exact form append writes verifies (the control)', () => {
        const ledger = fresh();
        appendRaw(rawAlert(headHash(), 1, FIELDS));
        expect(ledger.verifyChain()).toMatchObject({ok: true, lines: 2});
    });

    test.each([
        ['an own __proto__ key', `${FIELDS},"__proto__":1`],
        ['a duplicate key', `${FIELDS},"atMs":1`],
        ['keys in another order', '"code":"read-failed","atMs":1,"pointMs":null,"positionUsd":null,"values":[]'],
        ['a number in another form (1.0)', FIELDS.replace('"atMs":1', '"atMs":1.0')],
        ['an escaped character', FIELDS.replace('read-failed', 'read\\u002dfailed')],
    ])('a chained line with %s fails at that line', (name, body) => {
        const ledger = fresh();
        appendRaw(rawAlert(headHash(), 1, body));
        expect(ledger.verifyChain()).toMatchObject({ok: false, firstBadSeq: 1});
        expect(() => openLedger({dir})).toThrow(/chain check failed/);
    });

    test('a line 0 whose point0 and point0Ms disagree fails verifyChain', () => {
        const ledger = fresh();
        const later = POINT0.point0Ms + 86400000;
        const forged = linesOf()[0].replace(`"point0Ms":${POINT0.point0Ms}`, `"point0Ms":${later}`);
        fs.writeFileSync(fileOf(), forged + '\n');
        expect(ledger.verifyChain()).toMatchObject({ok: false, firstBadSeq: 0});
    });

    test('openLedger without expectedPoint0 opens a valid ledger (the runner must pass it; see the header)', () => {
        fresh();
        expect(openLedger({dir}).firstLine().attemptId).toBe('carry-paper-1');
    });

    test('a short write on create throws SHORT_WRITE and leaves the half-written file as the record', () => {
        const real = fs.writeSync;
        const spy = jest.spyOn(fs, 'writeSync').mockImplementationOnce((fd, data) => real(fd, data.subarray(0, 1)));
        let error;
        try {
            fresh();
        } catch (err) {
            error = err;
        } finally {
            spy.mockRestore();
        }
        expect(error).toBeInstanceOf(LedgerError);
        expect(error.code).toBe('SHORT_WRITE');
        expect(fs.existsSync(fileOf())).toBe(true);
        expect(() => fresh()).toThrow(expect.objectContaining({code: 'EXISTS'}));
        expect(() => openLedger({dir})).toThrow(expect.objectContaining({code: 'BAD_CHAIN'}));
    });

    test('a short write on append throws SHORT_WRITE, and the handle is then unusable', () => {
        const ledger = fresh();
        const real = fs.writeSync;
        const spy = jest.spyOn(fs, 'writeSync').mockImplementationOnce((fd, data) => real(fd, data.subarray(0, 1)));
        try {
            expect(() => ledger.append('alert', SAMPLES.alert)).toThrow(expect.objectContaining({code: 'SHORT_WRITE'}));
        } finally {
            spy.mockRestore();
        }
        expect(() => ledger.append('alert', SAMPLES.alert)).toThrow(expect.objectContaining({code: 'CHANGED'}));
    });

    test('a torn last line makes records, last, firstLine and openLedger throw BAD_CHAIN, not a raw error', () => {
        const ledger = fresh();
        ledger.append('alert', SAMPLES.alert);
        fs.writeFileSync(fileOf(), fs.readFileSync(fileOf(), 'utf8').slice(0, -1));
        for (const call of [() => ledger.records('decision'), () => ledger.last('decision'),
            () => openLedger({dir})]) {
            expect(call).toThrow(expect.objectContaining({code: 'BAD_CHAIN'}));
        }
        fs.writeFileSync(fileOf(), 'not json\n');
        expect(() => ledger.firstLine()).toThrow(expect.objectContaining({code: 'BAD_CHAIN'}));
        expect(() => ledger.records('alert')).toThrow(expect.objectContaining({code: 'BAD_CHAIN'}));
        fs.writeFileSync(fileOf(), '');
        expect(() => ledger.firstLine()).toThrow(expect.objectContaining({code: 'EMPTY'}));
    });

    test('every error code in the module is in the table of the header', () => {
        const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'forward', 'ledger.js'), 'utf8');
        const header = source.slice(0, source.indexOf('const fs'));
        const errno = ['ENOENT', 'ELOOP', 'EEXIST'];
        const used = [...new Set([...source.matchAll(/'([A-Z][A-Z0-9_]{3,})'(?=\)|,)/g)].map((m) => m[1]))]
            .filter((c) => !errno.includes(c));
        for (const code of ['BAD_KIND', 'STOPPED', 'BAD_RECORD', 'CHANGED', 'SHORT_WRITE', 'EMPTY', 'BAD_DIR',
            'BAD_FILE', 'BAD_CHAIN', 'POINT0_MISMATCH', 'EXISTS', 'IO']) {
            expect(header).toContain(code);
        }
        for (const code of used) {
            expect(header).toContain(code);
        }
    });

    describe('what is written is what was checked', () => {
        const appendCopy = (record) => () => {
            fs.rmSync(dir, {recursive: true, force: true});
            return fresh().append('alert', record);
        };
        const base = () => clone(SAMPLES.alert);
        const throwsClean = (call) => {
            expect(call).toThrow(expect.objectContaining({code: 'BAD_RECORD'}));
            expect(fs.existsSync(fileOf()) ? linesOf() : []).toHaveLength(fs.existsSync(fileOf()) ? 1 : 0);
        };

        test('a getter that returns another value on the second read is refused', () => {
            let reads = 0;
            const record = base();
            const get = () => (reads++ === 0 ? 'read-failed' : '/home/x');
            Object.defineProperty(record, 'code', {enumerable: true, get});
            throwsClean(appendCopy(record));
        });

        test('a Proxy, a sparse array, a toJSON on an array or an element, and a symbol key are refused', () => {
            const sparse = base();
            sparse.values = [1, , 3]; // eslint-disable-line no-sparse-arrays
            throwsClean(appendCopy(sparse));
            const arr = base();
            arr.values = [1];
            arr.values.toJSON = () => '/home/x';
            throwsClean(appendCopy(arr));
            const row = clone(SAMPLES.decision);
            const element = {time_ms: 1, interest_1h: 0.1};
            Object.defineProperty(element, 'toJSON', {value: () => '/home/x', enumerable: false});
            row.fundingRows = [element];
            fs.rmSync(dir, {recursive: true, force: true});
            expect(() => fresh().append('decision', row)).toThrow(expect.objectContaining({code: 'BAD_RECORD'}));
            const sym = base();
            sym[Symbol('s')] = 1;
            throwsClean(appendCopy(sym));
        });

        test('a Proxy is read once, through its descriptors: the line holds the validated copy', () => {
            const ledger = fresh();
            const proxy = new Proxy(base(), {get: () => '/home/x'});
            expect(ledger.append('alert', proxy).code).toBe('read-failed');
            expect(linesOf()[1]).not.toContain('/home/x');
        });

        test('an own __proto__ key in a record is an extra key', () => {
            const record = JSON.parse('{"atMs":1,"code":"read-failed","pointMs":null,"positionUsd":null,"values":[],' +
                '"__proto__":1}');
            expect(() => fresh().append('alert', record)).toThrow(/unexpected key/);
        });

        test('undefined, functions and class instances are refused', () => {
            for (const bad of [undefined, () => 1, new Date(0), new Map(), Object.create(null)]) {
                const record = base();
                record.values = [bad];
                expect(() => fresh().append('alert', record)).toThrow(LedgerError);
                fs.rmSync(dir, {recursive: true, force: true});
            }
        });
    });

    describe('the file and the folder', () => {
        test('readers refuse a FIFO, a hard-linked file and a file that others can read', () => {
            const ledger = fresh();
            const link = path.join(dir, 'other-name');
            fs.linkSync(fileOf(), link);
            for (const call of [() => ledger.verifyChain(), () => ledger.records('alert'), () => ledger.firstLine(),
                () => openLedger({dir})]) {
                expect(call).toThrow(expect.objectContaining({code: 'BAD_FILE'}));
            }
            fs.rmSync(link);
            fs.chmodSync(fileOf(), 0o644);
            expect(() => ledger.verifyChain()).toThrow(expect.objectContaining({code: 'BAD_FILE'}));
            fs.chmodSync(fileOf(), 0o600);
            expect(ledger.verifyChain().ok).toBe(true);
            fs.rmSync(fileOf());
            require('child_process').execFileSync('mkfifo', [fileOf()]);
            expect(() => ledger.verifyChain()).toThrow(expect.objectContaining({code: 'BAD_FILE'}));
        });

        test('a same-size file renamed over the ledger is CHANGED on the next append', () => {
            const ledger = fresh();
            const copy = path.join(dir, 'copy');
            fs.writeFileSync(copy, fs.readFileSync(fileOf()), {mode: 0o600});
            fs.renameSync(copy, fileOf());
            expect(() => ledger.append('alert', SAMPLES.alert)).toThrow(expect.objectContaining({code: 'CHANGED'}));
        });

        test('errors carry no path, no newline and no attacker text', () => {
            const ledger = fresh();
            const record = JSON.parse('{"a\\nb":1}');
            let message = '';
            try {
                ledger.append('alert', Object.assign(clone(SAMPLES.alert), record));
            } catch (err) {
                message = err.message;
            }
            expect(message).toMatch(/unexpected key/);
            expect(message).not.toMatch(/\n/);
            fs.rmSync(fileOf());
            fs.mkdirSync(fileOf());
            for (const call of [() => openLedger({dir}), () => ledger.verifyChain(), () => ledger.append('alert',
                SAMPLES.alert)]) {
                try {
                    call();
                } catch (err) {
                    expect(err).toBeInstanceOf(LedgerError);
                    expect(err.message).not.toContain(dir);
                }
            }
            fs.writeFileSync(path.join(path.dirname(dir), 'afile'), '');
            expect(() => createLedger({dir: path.join(path.dirname(dir), 'afile', 'x'), point0: POINT0}))
                .toThrow(LedgerError);
        });

        test('a missing ledger is EMPTY, and a state folder that is a file is BAD_DIR', () => {
            fs.mkdirSync(dir, {mode: 0o700});
            expect(() => openLedger({dir})).toThrow(expect.objectContaining({code: 'EMPTY'}));
            fs.rmSync(dir, {recursive: true});
            fs.writeFileSync(dir, '');
            expect(() => openLedger({dir})).toThrow(expect.objectContaining({code: 'BAD_DIR'}));
        });
    });
});

describe('null fields and stop causes (coordinator rulings, 2026-12-05; issue #356)', () => {
    test('a snapshot pointMs is null only on a restart snapshot', () => {
        const ledger = fresh();
        const snap = (reason) => Object.assign(clone(SAMPLES.snapshot), {reason, pointMs: null});
        expect(ledger.append('snapshot', snap('restart')).pointMs).toBeNull();
        for (const reason of ['daily', 'end', 'stop']) {
            expect(() => ledger.append('snapshot', snap(reason))).toThrow(/pointMs is null only on a restart/);
        }
        expect(ledger.verifyChain().ok).toBe(true);
    });

    test('an average price is null only when the account is flat', () => {
        const ledger = fresh();
        const flat = Object.assign(clone(SAMPLES.snapshot), {positionUsd: 0, averagePrice: null});
        expect(ledger.append('snapshot', flat).averagePrice).toBeNull();
        expect(ledger.append('snapshot', Object.assign(clone(SAMPLES.snapshot), {positionUsd: 0, averagePrice: 0}))
            .averagePrice).toBe(0);
        expect(() => ledger.append('snapshot', Object.assign(clone(SAMPLES.snapshot),
            {positionUsd: -100000, averagePrice: null}))).toThrow(/averagePrice is null only when the account is flat/);
        const closing = Object.assign(clone(SAMPLES.paperFill),
            {side: 'buy', positionAfter: 0, averagePriceAfter: null});
        expect(ledger.append('paperFill', closing).averagePriceAfter).toBeNull();
        expect(() => ledger.append('paperFill', Object.assign(clone(SAMPLES.paperFill), {averagePriceAfter: null})))
            .toThrow(/averagePriceAfter is null only when the fill leaves the account flat/);
        expect(ledger.verifyChain().ok).toBe(true);
    });

    test('stopped.lastSnapshotSeq is null before the first snapshot, else the newest snapshot seq', () => {
        const early = fresh();
        expect(() => early.append('stopped', Object.assign(clone(SAMPLES.stopped), {lastSnapshotSeq: 1})))
            .toThrow(/lastSnapshotSeq/);
        expect(early.append('stopped', SAMPLES.stopped).lastSnapshotSeq).toBeNull();

        const other = path.join(path.dirname(dir), 'late');
        const late = createLedger({dir: other, point0: POINT0});
        const first = late.append('snapshot', SAMPLES.snapshot).seq;
        const second = late.append('snapshot', SAMPLES.snapshot).seq;
        expect(() => late.append('stopped', SAMPLES.stopped)).toThrow(/lastSnapshotSeq/);
        expect(() => late.append('stopped', Object.assign(clone(SAMPLES.stopped), {lastSnapshotSeq: first})))
            .toThrow(/lastSnapshotSeq/);
        expect(late.append('stopped', Object.assign(clone(SAMPLES.stopped), {lastSnapshotSeq: second}))
            .lastSnapshotSeq).toBe(second);
        expect(late.verifyChain().ok).toBe(true);
    });

    test('verifyChain applies the same cross-field rules to a line written by hand', () => {
        const ledger = fresh();
        ledger.append('snapshot', SAMPLES.snapshot);
        const lines = linesOf();
        const bad = Object.assign(JSON.parse(lines[1]), {pointMs: null});
        const text = JSON.stringify(bad);
        fs.writeFileSync(fileOf(), [lines[0], text].join('\n') + '\n');
        expect(openLedgerSafe()).toBe(false);
    });
});

function openLedgerSafe() {
    try {
        return openLedger({dir}).verifyChain().ok;
    } catch (err) {
        return false;
    }
}

describe('a hand-written stopped line breaks verifyChain when its lastSnapshotSeq is wrong (issue #356)', () => {
    /** Rewrite the ledger's last line through `edit`, as a forger with write access would; returns its seq. */
    const forgeLast = (edit) => {
        const lines = linesOf();
        const last = JSON.parse(lines[lines.length - 1]);
        edit(last);
        lines[lines.length - 1] = JSON.stringify(last);
        fs.writeFileSync(fileOf(), lines.join('\n') + '\n');
        return lines.length - 1;
    };
    /** The handle was opened before the forgery; verifyChain reads the file again. openLedger must refuse it. */
    const expectBad = (handle, seq) => {
        const result = handle.verifyChain();
        expect(result.ok).toBe(false);
        expect(result.firstBadSeq).toBe(seq);
        expect(() => openLedger({dir})).toThrow(LedgerError);
    };

    test('a non-null lastSnapshotSeq with no snapshot fails', () => {
        const ledger = fresh();
        ledger.append('stopped', SAMPLES.stopped);
        expectBad(ledger, forgeLast((line) => {
            line.lastSnapshotSeq = 5;
        }));
    });

    test('a null lastSnapshotSeq after a snapshot, and a stale one, fail; the true one passes', () => {
        const ledger = fresh();
        ledger.append('snapshot', SAMPLES.snapshot);
        const newest = ledger.append('snapshot', SAMPLES.snapshot).seq;
        ledger.append('stopped', Object.assign(clone(SAMPLES.stopped), {lastSnapshotSeq: newest}));
        expect(openLedger({dir}).verifyChain().ok).toBe(true);
        const original = linesOf();
        expectBad(ledger, forgeLast((line) => {
            line.lastSnapshotSeq = null;
        }));
        fs.writeFileSync(fileOf(), original.join('\n') + '\n');
        expectBad(ledger, forgeLast((line) => {
            line.lastSnapshotSeq = newest - 1;
        }));
    });
});
