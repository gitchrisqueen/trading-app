/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * withGonogoRead (issue #196): the one logged go/no-go call, and the grant it opens for the loads inside it. Every
 * test runs on a scratch copy of the eval folder; the repository's own eval folder is never named.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const holdout = require('../src/backtest/holdout');

const {assertRangeAllowed} = holdout;
const SHA = 'a'.repeat(40);
const NOW = '2026-12-05T10:00:00Z';
const START = '2025-12-01T00:00:00.000Z';
const RANGE = {from: '2025-11-01T08:00:00Z', to: '2026-12-01T08:00:00Z', approvalId: 'CU-9'};

let dir;
const logPath = () => path.join(dir, 'holdout-access.jsonl');
const lines = () => fs.readFileSync(logPath(), 'utf8').split('\n').filter(Boolean);
const opts = () => ({evalDir: dir, now: NOW, commitSha: SHA});
const research = (from, to, evalDir = dir) => assertRangeAllowed({from, to}, {evalDir});
const locked = () => expect.objectContaining({code: 'HOLDOUT_LOCKED'});

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdout-read-'));
    fs.writeFileSync(path.join(dir, 'holdout.json'),
        JSON.stringify({holdoutStart: START, holdoutEnd: null, frozenAt: '2026-12-02'}));
    fs.writeFileSync(logPath(), '');
});

afterEach(() => {
    fs.rmSync(dir, {recursive: true, force: true});
});

describe('withGonogoRead', () => {
    test('makes one logged call, then lets research loads inside its range through, and only those', async () => {
        const spy = jest.spyOn(holdout, 'assertRangeAllowed');
        await holdout.withGonogoRead(RANGE, opts(), async (res) => {
            expect(res.record.purpose).toBe('gonogo');
            expect(res.readCount).toBe(1);
            // A load of the whole range, and of a part of it, is granted and logs nothing
            expect(research('2025-11-01T08:00:00Z', '2026-12-01T08:00:00Z')).toMatchObject({granted: true,
                record: null});
            expect(research('2026-01-01', '2026-02-01').granted).toBe(true);
            // Anything reaching outside the logged range, or with no end, is still refused
            expect(() => research('2025-10-31', '2026-02-01')).toThrow(locked());
            expect(() => research('2026-01-01', '2026-12-02')).toThrow(locked());
            expect(() => assertRangeAllowed({from: '2026-01-01'}, {evalDir: dir})).toThrow(locked());
        });
        const gonogoCalls = spy.mock.calls.filter(([request]) => request.purpose === 'gonogo');
        expect(gonogoCalls).toHaveLength(1);
        expect(lines()).toHaveLength(1);
        expect(JSON.parse(lines()[0])).toMatchObject({approvalId: 'CU-9', readCount: 1, repeat: false});
        spy.mockRestore();
    });

    test('the grant is for the eval folder of the call only', async () => {
        const other = fs.mkdtempSync(path.join(os.tmpdir(), 'holdout-other-'));
        try {
            fs.copyFileSync(path.join(dir, 'holdout.json'), path.join(other, 'holdout.json'));
            await holdout.withGonogoRead(RANGE, opts(), async () => {
                expect(() => research('2026-01-01', '2026-02-01', other)).toThrow(locked());
            });
        } finally {
            fs.rmSync(other, {recursive: true, force: true});
        }
    });

    test('the grant ends with the work, also when the work throws, and the read is spent', async () => {
        await expect(holdout.withGonogoRead(RANGE, opts(), async () => {
            throw new Error('run failed');
        })).rejects.toThrow('run failed');
        expect(() => research('2026-01-01', '2026-02-01')).toThrow(locked());
        await expect(holdout.withGonogoRead(RANGE, opts(), async () => 1)).rejects.toThrow(
            expect.objectContaining({code: 'APPROVAL_REUSED'}));
        expect(lines()).toHaveLength(1);
    });

    test('a refused call runs no work and opens no grant', async () => {
        assertRangeAllowed({from: RANGE.from, to: RANGE.to, purpose: 'gonogo', approvalId: 'CU-9'}, opts());
        const work = jest.fn();
        await expect(holdout.withGonogoRead(RANGE, opts(), work)).rejects.toThrow(
            expect.objectContaining({code: 'APPROVAL_REUSED'}));
        await expect(holdout.withGonogoRead(Object.assign({}, RANGE, {approvalId: ''}), opts(), work))
            .rejects.toThrow(expect.objectContaining({code: 'NO_APPROVAL'}));
        expect(work).not.toHaveBeenCalled();
        expect(() => research('2026-01-01', '2026-02-01')).toThrow(locked());
    });

    test('refuses a range with no end, an inverted range, and a second read opened inside the first', async () => {
        const work = jest.fn();
        const bad = expect.objectContaining({code: 'BAD_RANGE'});
        await expect(holdout.withGonogoRead({from: '2025-12-01', approvalId: 'x'}, opts(), work)).rejects.toThrow(bad);
        await expect(holdout.withGonogoRead({to: '2026-12-01', approvalId: 'x'}, opts(), work)).rejects.toThrow(bad);
        await expect(holdout.withGonogoRead({from: '2026-12-01', to: '2025-12-01', approvalId: 'x'}, opts(), work))
            .rejects.toThrow(bad);
        await holdout.withGonogoRead(RANGE, opts(), async () => {
            await expect(holdout.withGonogoRead(Object.assign({}, RANGE, {approvalId: 'CU-10'}), opts(), work))
                .rejects.toThrow(expect.objectContaining({code: 'READ_OPEN'}));
        });
        expect(work).not.toHaveBeenCalled();
        expect(lines()).toHaveLength(1);
    });

    test('without a grant every existing behaviour is unchanged', () => {
        expect(() => research('2025-11-01', '2025-12-02')).toThrow(locked());
        expect(research('2025-11-01', '2025-12-01')).toMatchObject({allowed: true, record: null});
        expect(research('2025-11-01', '2025-12-01').granted).toBeUndefined();
        expect(() => assertRangeAllowed({from: 'bad', to: '2025-12-01'}, {evalDir: dir}))
            .toThrow(expect.objectContaining({code: 'BAD_TIME'}));
        expect(lines()).toHaveLength(0);
    });
});
