/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * withForwardRead (issue #368): the one logged forward call, and the grant it opens for the loads inside it. Every
 * test runs on a temporary eval folder and a temporary freeze document; the repository's own are never named.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const holdout = require('../src/backtest/holdout');

const {assertRangeAllowed} = holdout;
const SHA = 'a'.repeat(40);
const NOW = '2026-12-20T10:00:00Z';
const ID = 'ruling-279-2026-12-05';
const START = '2025-12-01T00:00:00.000Z';
const RANGE = {from: '2026-12-01T08:00:00Z', to: '2026-12-12T08:00:00Z', approvalId: ID};
const block = (lines) => ['# The forward test', '', '<!-- forward-freeze:start -->', ...lines,
    '<!-- forward-freeze:end -->', ''].join('\n');
const FILLED = block([`- Forward frozen commit: ${SHA}`, `- Forward-read approval id (O2): \`${ID}\``]);
const UNFILLED = block(['**FORWARD FREEZE BLOCK: not yet filled.**']);

let dir;
let doc;
const logPath = () => path.join(dir, 'holdout-access.jsonl');
const lines = () => fs.readFileSync(logPath(), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
const opts = () => ({evalDir: dir, now: NOW, commitSha: SHA, forwardFreezeDoc: doc});
const research = (from, to, evalDir = dir) => assertRangeAllowed({from, to}, {evalDir});
const locked = () => expect.objectContaining({code: 'HOLDOUT_LOCKED'});

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdout-fwd-read-'));
    doc = path.join(dir, 'forward-test.md');
    fs.writeFileSync(doc, FILLED);
    fs.writeFileSync(path.join(dir, 'holdout.json'),
        JSON.stringify({holdoutStart: START, holdoutEnd: null, frozenAt: '2026-12-02'}));
    fs.writeFileSync(logPath(), '');
});

afterEach(() => {
    fs.rmSync(dir, {recursive: true, force: true});
});

describe('withForwardRead', () => {
    test('makes one logged forward call, then lets research loads inside its range through, and only those',
        async () => {
            const spy = jest.spyOn(holdout, 'assertRangeAllowed');
            const out = await holdout.withForwardRead(RANGE, opts(), async (res) => {
                expect(res.record).toMatchObject({purpose: 'forward', outcome: 'allowed'});
                expect(res.readCount).toBe(1);
                expect(research(RANGE.from, RANGE.to)).toMatchObject({granted: true, record: null});
                expect(research('2026-12-03', '2026-12-04').granted).toBe(true);
                // Outside the range on either side, before FORWARD_START, or with no end: refused
                expect(() => research('2026-12-01T07:59:00Z', '2026-12-02')).toThrow(locked());
                expect(() => research('2026-12-03', '2026-12-12T08:01:00Z')).toThrow(locked());
                expect(() => research('2025-11-01', '2026-12-02')).toThrow(locked());
                expect(() => assertRangeAllowed({from: '2026-12-03'}, {evalDir: dir})).toThrow(locked());
                return 'done';
            });
            expect(out).toBe('done');
            const forwardCalls = spy.mock.calls.filter(([request]) => request.purpose === 'forward');
            expect(forwardCalls).toHaveLength(1);
            expect(lines()).toHaveLength(1);
            expect(lines()[0]).toMatchObject({purpose: 'forward', approvalId: ID, outcome: 'allowed'});
            spy.mockRestore();
        });

    test('the grant is for the eval folder of the call only', async () => {
        const other = fs.mkdtempSync(path.join(os.tmpdir(), 'holdout-fwd-other-'));
        try {
            fs.copyFileSync(path.join(dir, 'holdout.json'), path.join(other, 'holdout.json'));
            await holdout.withForwardRead(RANGE, opts(), async () => {
                expect(() => research('2026-12-03', '2026-12-04', other)).toThrow(locked());
            });
        } finally {
            fs.rmSync(other, {recursive: true, force: true});
        }
    });

    test('the grant ends with the work, also when the work throws, and the read is spent', async () => {
        await holdout.withForwardRead(RANGE, opts(), async () => 1);
        expect(() => research('2026-12-03', '2026-12-04')).toThrow(locked());
        const again = Object.assign({}, RANGE);
        await expect(holdout.withForwardRead(again, opts(), async () => 1)).rejects.toThrow(
            expect.objectContaining({code: 'APPROVAL_REUSED'}));
        expect(() => research('2026-12-03', '2026-12-04')).toThrow(locked());
    });

    test('the grant ends when the work throws', async () => {
        await expect(holdout.withForwardRead(RANGE, opts(), async () => {
            throw new Error('run failed');
        })).rejects.toThrow('run failed');
        expect(() => research('2026-12-03', '2026-12-04')).toThrow(locked());
        expect(lines()).toHaveLength(1);
    });

    test('grants cannot be nested, with either kind of read', async () => {
        const work = jest.fn();
        const open = expect.objectContaining({code: 'READ_OPEN'});
        await holdout.withForwardRead(RANGE, opts(), async () => {
            await expect(holdout.withForwardRead(Object.assign({}, RANGE, {approvalId: 'x'}), opts(), work))
                .rejects.toThrow(open);
            await expect(holdout.withGonogoRead({from: '2025-01-01', to: '2025-06-01', approvalId: 'y'},
                opts(), work)).rejects.toThrow(open);
        });
        await holdout.withGonogoRead({from: '2025-01-01', to: '2025-12-01', approvalId: 'g'}, opts(), async () => {
            await expect(holdout.withForwardRead(RANGE, opts(), work)).rejects.toThrow(open);
        });
        expect(work).not.toHaveBeenCalled();
        expect(lines().map((l) => l.purpose)).toEqual(['forward', 'gonogo']);
    });

    test('a refused forward call runs no work, opens no grant and reads nothing', async () => {
        const work = jest.fn();
        const refuse = async (request, code, options = opts()) => {
            await expect(holdout.withForwardRead(request, options, work)).rejects.toThrow(
                expect.objectContaining({code}));
            expect(() => research('2026-12-03', '2026-12-04')).toThrow(locked());
        };
        await refuse(Object.assign({}, RANGE, {approvalId: 'unlisted-id'}), 'APPROVAL_NOT_LISTED');
        await refuse(Object.assign({}, RANGE, {approvalId: ''}), 'NO_APPROVAL');
        await refuse(Object.assign({}, RANGE, {approvalId: 'x'.repeat(65)}), 'ID_TOO_LONG');
        await refuse(Object.assign({}, RANGE, {from: '2026-11-30T08:00:00Z'}), 'FORWARD_TOO_EARLY');
        fs.writeFileSync(doc, UNFILLED);
        await refuse(RANGE, 'FORWARD_NOT_FROZEN');
        fs.writeFileSync(doc, FILLED);
        const lock = `${logPath()}.lock`;
        fs.writeFileSync(lock, '');
        await refuse(RANGE, 'LOG_LOCKED');
        fs.unlinkSync(lock);
        expect(work).not.toHaveBeenCalled();
    });

    test('a reused id is refused before the work, with the one allowed line kept', async () => {
        const work = jest.fn();
        await holdout.withForwardRead(RANGE, opts(), async () => 1);
        await expect(holdout.withForwardRead(RANGE, opts(), work)).rejects.toThrow(
            expect.objectContaining({code: 'APPROVAL_REUSED'}));
        expect(work).not.toHaveBeenCalled();
        expect(lines().map((l) => l.outcome)).toEqual(['allowed', 'refused']);
    });

    test('refuses a range with no end, no start or an inverted range, before the call is logged', async () => {
        const work = jest.fn();
        const bad = expect.objectContaining({code: 'BAD_RANGE'});
        await expect(holdout.withForwardRead({from: RANGE.from, approvalId: ID}, opts(), work)).rejects.toThrow(bad);
        await expect(holdout.withForwardRead({to: RANGE.to, approvalId: ID}, opts(), work)).rejects.toThrow(bad);
        await expect(holdout.withForwardRead({from: RANGE.to, to: RANGE.from, approvalId: ID}, opts(), work))
            .rejects.toThrow(bad);
        expect(work).not.toHaveBeenCalled();
        expect(lines()).toHaveLength(0);
    });

    test('the purpose is forced to forward, whatever the request says', async () => {
        await holdout.withForwardRead(Object.assign({}, RANGE, {purpose: 'research'}), opts(), async (res) => {
            expect(res.record.purpose).toBe('forward');
        });
    });
});
