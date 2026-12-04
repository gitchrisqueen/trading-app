/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The halt in a finished trial record (issue #245, docs/eval-trials.md "The halt record"): a halted run and an
 * unhalted run, records written before the field, and the readers (summary table, leaderboard note, variant report).
 * Every ledger is a temporary folder.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const trials = require('../src/backtest/trials');
const {runNote, escapeMd} = require('../src/backtest/leaderboard');
const {haltFor, haltText} = require('../src/backtest/variantcompare');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const CLEAN = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const at = (minutes) => new Date(T0 + minutes * 60000);
const FINISH = {ledgerSha256: sha256('ledger'), wallSeconds: 1.5, summary: {bars_replayed: 10, fills: 4},
    metrics: null};
const HALT = {kind: 'drawdown', limit: 'drawdown', at: '2025-01-21T08:00:00.000Z',
    last_fill_at: '2025-01-20T16:30:00.000Z', equity: 0.84, high_water: 1, currency: 'BTC', drawdown_pct: 16,
    measured: '16.00%', threshold: '15.00%', reason: 'equity 0.84 is below the high-water mark 1'};

let root;
let counter = 0;
beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'trials-halt-'));
});
afterAll(() => {
    fs.rmSync(root, {recursive: true, force: true});
});

function input(runId) {
    const config = {instrument: 'BTC-PERPETUAL', contextRules: 'spec', sizingMode: 'spec'};
    const params = {contextRules: 'spec', sizingMode: 'spec', riskPct: 0.01};
    return {family: 'v05-tsmom', purpose: 'unit test', runId, config, configHash: sha256(JSON.stringify(config)),
        paramHash: sha256(JSON.stringify(params)), params, instrument: 'BTC-PERPETUAL', venue: 'deribit',
        from: '2024-12-01T00:00:00.000Z', to: '2025-12-01T00:00:00.000Z', timeframes: {HTF: '1D', ITF: 60, LTF: 15},
        timeframePreset: 'daily', costs: {broker: {slippageTicks: 2}, instrument_spec: null},
        data: {manifest_sha256: sha256('manifest'), files: {'a.csv': sha256('a')}}};
}

/** Start and finish one trial in `dir`; `extra` is added to the finish fields. Returns the finished record. */
function finish(dir, runId, extra, minute = 0) {
    const handle = trials.startTrial(input(runId), {trialsDir: dir, writer: 'w', git: CLEAN, time: at(minute)});
    return trials.finishTrial(handle, Object.assign({}, FINISH, extra), {time: at(minute + 1)});
}

const freshDir = () => path.join(root, `ledger-${++counter}`);
const table = (dir) => trials.summaryTable(trials.buildTrials(trials.loadLedgers(dir)));

describe('the finished record', () => {
    test('a halted run records the halt, and the record stays version 1', () => {
        const dir = freshDir();
        const rec = finish(dir, 'halted', {halt: HALT});
        expect(rec).toMatchObject({v: 1, stage: 'finished', halt: HALT});
        expect(trials.loadLedgers(dir).ok).toBe(true);
        expect(table(dir)[0].halt).toEqual(HALT);
    });

    test('an unhalted run records a null halt', () => {
        const dir = freshDir();
        const rec = finish(dir, 'clean', {halt: null});
        expect(Object.prototype.hasOwnProperty.call(rec, 'halt')).toBe(true);
        expect(rec.halt).toBeNull();
        expect(trials.loadLedgers(dir).ok).toBe(true);
        expect(table(dir)[0].halt).toBeNull();
    });

    test('a record written before the field has none, still verifies, and chains to a record that has one', () => {
        const dir = freshDir();
        const old = finish(dir, 'old', {}, 0);
        expect(Object.prototype.hasOwnProperty.call(old, 'halt')).toBe(false);
        const newer = finish(dir, 'new', {halt: HALT}, 10);
        expect(newer.prev).not.toBeNull();
        const view = trials.loadLedgers(dir);
        expect(view.ok).toBe(true);
        expect(table(dir).map(r => r.halt)).toEqual([null, HALT]);
    });

    test('the halt changes no count the go/no-go reads', () => {
        const withHalt = freshDir();
        const without = freshDir();
        finish(withHalt, 'r', {halt: HALT});
        finish(without, 'r', {});
        const count = (dir) => trials.countTrials(trials.buildTrials(trials.loadLedgers(dir)));
        expect(count(withHalt)).toEqual(count(without));
        expect(count(withHalt).overall.distinct_configurations).toBe(1);
    });

    test.each([
        ['a string', 'drawdown'],
        ['an unknown kind', Object.assign({}, HALT, {kind: 'cosmic'})],
        ['a bad time', Object.assign({}, HALT, {at: 'yesterday'})],
        ['a bad last fill', Object.assign({}, HALT, {last_fill_at: 5})],
        ['a non-finite equity', Object.assign({}, HALT, {equity: NaN})],
        ['a numeric reason', Object.assign({}, HALT, {reason: 7})],
    ])('a record with %s as its halt is refused', (name, halt) => {
        expect(() => finish(freshDir(), 'bad', {halt})).toThrow(/halt is malformed/);
    });

    test('a local path in the halt text is redacted, not refused', () => {
        const halt = Object.assign({}, HALT, {limit: 'state-file', kind: 'other',
            reason: 'risk state could not be read: ENOENT, open \'/home/someone/run/state.json\''});
        const rec = finish(freshDir(), 'pathy', {halt});
        expect(rec.halt.reason).toBe('risk state could not be read: ENOENT, open \'<local-path>\'');
        expect(rec.halt.limit).toBe('state-file');
    });

    test('a halt with a null last fill and null figures is accepted', () => {
        const halt = Object.assign({}, HALT, {last_fill_at: null, equity: null, high_water: null, drawdown_pct: null,
            currency: null, measured: null, threshold: null, reason: null});
        expect(finish(freshDir(), 'nulls', {halt}).halt).toEqual(halt);
    });
});

describe('what reads the halt', () => {
    test('the leaderboard note names the limit, the time and the drawdown, and is unchanged without a halt', () => {
        expect(runNote({n_trades: 3, halt: HALT}, null))
            .toBe('halted by the drawdown limit at 2025-01-21T08:00:00.000Z, drawdown 16%');
        expect(runNote({n_trades: 3, halt: Object.assign({}, HALT, {drawdown_pct: null})}, null))
            .toBe('halted by the drawdown limit at 2025-01-21T08:00:00.000Z');
        expect(runNote({n_trades: 3, halt: null}, null)).toBeNull();
    });

    test('the variant report takes the halt from the record, and falls back to halts.json for old records', () => {
        const fromFile = {tr_1: {run_id: 'r', halt: {limit: 'drawdown', date: '2019-08-17', drawdown_pct: 15.03}}};
        expect(haltText(haltFor({trial_id: 'tr_1', halt: null}, fromFile))).toBe('drawdown 15.03%, 2019-08-17');
        expect(haltText(haltFor({trial_id: 'tr_1', halt: HALT}, fromFile)))
            .toBe(`drawdown 16.00%, 2025-01-21 (${escapeMd('last fill 2025-01-20T16:30:00.000Z')})`);
        expect(haltText(haltFor({trial_id: 'tr_2', halt: Object.assign({}, HALT, {last_fill_at: null})}, {})))
            .toBe('drawdown 16.00%, 2025-01-21 (no fill before the halt)');
        expect(haltText(haltFor({trial_id: 'tr_2', halt: null}, {}))).toBe('not recorded');
    });
});
