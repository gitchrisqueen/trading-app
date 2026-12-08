/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Tests for the backtest command (scripts/backtest/run.js), issue #57. The data is the synthetic
 * scenario written to a temporary folder in the bar store's CSV and manifest format. No network.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {main, parseArgs, normaliseConfig, runFromConfig, parseTime, engineParams} = require('../scripts/backtest/run');
const {CSV_HEADER} = require('../src/backtest/barstore');
const {scenario, warmupSentinel, TIMEFRAMES} = require('./fixtures/backtest-scenario');
const {ZONE_LINE_EXITS} = require('./fixtures/harness');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

let dir;
let manifestPath;
let trialsDir;
let s;

// Every run goes through the trial ledger (docs/eval-trials.md); these tests write it to a temporary folder
const CLEAN_GIT = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const trial = (extra) => Object.assign({family: 'test-family', purpose: 'unit test', writer: 'w', trialsDir: trialsDir,
    git: CLEAN_GIT}, extra);

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backtest-run-'));
    trialsDir = path.join(dir, 'trials');
    s = scenario();
    const bars = [warmupSentinel(s.replayFrom)].concat(s.bars);
    const csv = [CSV_HEADER].concat(bars.map(b => [b.time, b.open, b.high, b.low, b.close, b.volume].join(',')))
        .join('\n') + '\n';
    fs.writeFileSync(path.join(dir, 'scenario.csv'), csv);
    manifestPath = path.join(dir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify({
        resolution: '1',
        files: {'scenario.csv': {rows: bars.length, sha256: sha256(csv), from_ms: bars[0].time,
            to_ms: bars[bars.length - 1].time}},
    }));
});

afterAll(() => {
    fs.rmSync(dir, {recursive: true, force: true});
});

function config(extra = {}) {
    return Object.assign({
        instrument: 'BTC-PERPETUAL',
        data: {manifest: manifestPath},
        from: new Date(s.replayFrom).toISOString(),
        to: new Date(s.end).toISOString(),
        timeframes: TIMEFRAMES,
        broker: {fillRule: 'trade_through', slippageTicks: 2},
        startingEquityBTC: 1,
        // The scenario was built under the pre-T22 context rules (a sell bracket follows the exit)
        contextRules: 'legacy',
    }, ZONE_LINE_EXITS, extra);
}

describe('config', () => {
    test('defaults: Deribit, BTC-PERPETUAL, Daily / 60 / 15, 1 BTC, the spec context rules and zone detection', () => {
        const c = normaliseConfig({data: {manifest: 'm.json'}, from: '2024-01-01', to: '2024-02-01'});
        expect(c).toEqual({
            instrument: 'BTC-PERPETUAL', venue: 'deribit', data: {manifest: 'm.json'},
            from: '2024-01-01T00:00:00.000Z', to: '2024-02-01T00:00:00.000Z',
            timeframes: {HTF: '1D', ITF: 60, LTF: 15}, broker: {}, startingEquityBTC: 1,
            contextRules: 'spec', zoneDetection: 'spec', freshnessRules: 'spec', scoringRules: 'spec',
            scoreMode: 'threshold', sizingMode: 'spec', marketSetup: 'spec',
            // T23 entry and exit defaults
            exitRules: 'spec', exitPlan: 'plan1', trailMode: 'off', entryMode: 'limit', stopBufferTicks: 2,
            stopBufferAtr: 0.1,
        });
    });

    test('the exit keys (T23) accept the engine values, including legacy, and refuse anything else', () => {
        const base = {data: {manifest: 'm'}, from: '2024-01-01', to: '2024-02-01'};
        const c = normaliseConfig(Object.assign({exitRules: 'legacy', exitPlan: 'plan2', trailMode: 'technical',
            entryMode: 'confirmation', stopBufferTicks: 0, stopBufferAtr: 0}, base));
        expect([c.exitRules, c.exitPlan, c.trailMode, c.entryMode, c.stopBufferTicks, c.stopBufferAtr]).toEqual(
            ['legacy', 'plan2', 'technical', 'confirmation', 0, 0]);
        expect(() => normaliseConfig(Object.assign({exitRules: 'old'}, base))).toThrow(/Config exitRules/);
        expect(() => normaliseConfig(Object.assign({exitPlan: 'plan3'}, base))).toThrow(/Config exitPlan/);
        expect(() => normaliseConfig(Object.assign({stopBufferTicks: -1}, base))).toThrow(/stopBufferTicks/);
    });

    test('marketSetup accepts spec and legacy; legacy Daily is 1D / 180 / 60; 2W is refused with a reason', () => {
        const base = {data: {manifest: 'm'}, from: '2024-01-01', to: '2024-02-01'};
        expect(normaliseConfig(Object.assign({marketSetup: 'legacy'}, base)).timeframes)
            .toEqual({HTF: '1D', ITF: 180, LTF: 60});
        expect(() => normaliseConfig(Object.assign({marketSetup: 'old'}, base))).toThrow(/marketSetup/);
        // Weekly and monthly run since #155; above one day only 1W and 1M are supplied
        expect(() => normaliseConfig(Object.assign({timeframes: {HTF: '2W', ITF: '1D', LTF: 60}}, base)))
            .toThrow(/not supplied/);
    });

    test('sizingMode accepts spec and legacy and refuses anything else', () => {
        const base = {data: {manifest: 'm'}, from: '2024-01-01', to: '2024-02-01'};
        expect(normaliseConfig(Object.assign({sizingMode: 'legacy'}, base)).sizingMode).toBe('legacy');
        expect(() => normaliseConfig(Object.assign({sizingMode: 'old'}, base))).toThrow(/sizingMode/);
    });

    test('contextRules accepts spec and legacy and refuses anything else', () => {
        const base = {data: {manifest: 'm'}, from: '2024-01-01', to: '2024-02-01'};
        expect(normaliseConfig(Object.assign({contextRules: 'legacy'}, base)).contextRules).toBe('legacy');
        expect(() => normaliseConfig(Object.assign({contextRules: 'old'}, base))).toThrow(/contextRules/);
    });

    test.each([
        [{from: '2024-01-01', to: '2024-02-01'}, /data.manifest/],
        [{data: {manifest: 'm'}, from: '2024-02-01', to: '2024-01-01'}, /before/],
        [{data: {manifest: 'm'}, from: '2024-01-01T10:00:00', to: '2024-02-01'}, /time zone/],
        [{data: {manifest: 'm'}, from: '2024-01-01T10:00:30Z', to: '2024-02-01'}, /whole minute/],
        [{data: {manifest: 'm'}, from: '2024-01-01', to: '2024-02-01', venue: 'binance'}, /venue/],
        [{data: {manifest: 'm'}, from: '2024-01-01', to: '2024-02-01', broker: {foo: 1}}, /broker setting/],
        [{data: {manifest: 'm'}, from: '2024-01-01', to: '2024-02-01', startingEquityBTC: 0}, /above 0/],
        [{data: {manifest: 'm'}, from: '2024-01-01', to: '2024-02-01', extra: 1}, /Unknown config key/],
        [{data: {manifest: 'm'}, from: '2024-01-01', to: '2024-02-01', zoneDetection: 'old'}, /zoneDetection/],
        [null, /JSON object/],
    ])('refuses %j', (raw, message) => {
        expect(() => normaliseConfig(raw)).toThrow(message);
    });

    test('zoneDetection (T19) accepts legacy and is recorded in the config', () => {
        const base = {data: {manifest: 'm.json'}, from: '2024-01-01', to: '2024-02-01'};
        expect(normaliseConfig(Object.assign({zoneDetection: 'legacy'}, base)).zoneDetection).toBe('legacy');
    });

    test('freshnessRules (T20) accepts spec and legacy, refuses anything else, and is recorded in the config', () => {
        const base = {data: {manifest: 'm.json'}, from: '2024-01-01', to: '2024-02-01'};
        expect(normaliseConfig(Object.assign({freshnessRules: 'legacy'}, base)).freshnessRules).toBe('legacy');
        expect(() => normaliseConfig(Object.assign({freshnessRules: 'old'}, base))).toThrow(/freshnessRules/);
    });

    test('scoringRules (T21) accepts spec and legacy, refuses anything else, and is recorded in the config', () => {
        const base = {data: {manifest: 'm.json'}, from: '2024-01-01', to: '2024-02-01'};
        expect(normaliseConfig(Object.assign({scoringRules: 'legacy'}, base)).scoringRules).toBe('legacy');
        expect(() => normaliseConfig(Object.assign({scoringRules: 'old'}, base))).toThrow(/scoringRules/);
    });

    test('scoreMode (T21) accepts threshold and seiden, refuses anything else, and is recorded in the config', () => {
        const base = {data: {manifest: 'm.json'}, from: '2024-01-01', to: '2024-02-01'};
        expect(normaliseConfig(Object.assign({scoreMode: 'seiden'}, base)).scoreMode).toBe('seiden');
        expect(() => normaliseConfig(Object.assign({scoreMode: 'other'}, base))).toThrow(/scoreMode/);
        expect(engineParams(normaliseConfig(Object.assign({scoreMode: 'seiden'}, base))).scoreMode).toBe('seiden');
    });

    test('scoreMode ota (#421) is accepted with the spec exit rules, refused with Plan #2 or legacy exits', () => {
        const base = {data: {manifest: 'm.json'}, from: '2024-01-01', to: '2024-02-01', scoreMode: 'ota'};
        expect(normaliseConfig(base).scoreMode).toBe('ota');
        expect(engineParams(normaliseConfig(base)).scoreMode).toBe('ota');
        expect(normaliseConfig(Object.assign({exitPlan: 'zone_target'}, base)).exitPlan).toBe('zone_target');
        expect(() => normaliseConfig(Object.assign({exitPlan: 'plan2'}, base))).toThrow(
            /Config scoreMode 'ota' refuses/);
        expect(() => normaliseConfig(Object.assign({exitRules: 'legacy'}, base))).toThrow(/needs exitRules 'spec'/);
        expect(() => normaliseConfig(Object.assign({scoringRules: 'legacy'}, base))).toThrow(/needs scoringRules/);
        // Plan #2 stays valid under the other modes
        expect(normaliseConfig({data: {manifest: 'm.json'}, from: '2024-01-01', to: '2024-02-01',
            exitPlan: 'plan2'}).exitPlan).toBe('plan2');
    });

    test('times accept epoch ms', () => {
        expect(parseTime(Date.UTC(2024, 0, 1), 'from')).toBe(Date.UTC(2024, 0, 1));
    });

    test('arguments', () => {
        expect(parseArgs(['--config', 'c.json', '--out', 'o', '--run-id', 'r', '--quiet']))
            .toEqual({config: 'c.json', out: 'o', runId: 'r', quiet: true});
        expect(() => parseArgs(['--bogus'])).toThrow(/Unknown argument/);
    });
});

describe('a run', () => {
    test('writes the ledger, the order requests and a manifest with every hash', async () => {
        const out = path.join(dir, 'runs');
        const cfg = normaliseConfig(config());
        const {dir: runDir, manifest} = await runFromConfig(cfg, {trial: trial(), out, runId: 'a'});
        expect(runDir).toBe(path.join(out, 'a'));
        const ledgerText = fs.readFileSync(path.join(runDir, 'ledger.json'), 'utf8');
        const ledger = JSON.parse(ledgerText);
        expect(manifest.ledger_sha256).toBe(sha256(JSON.stringify(ledger)));
        expect(manifest.config).toEqual(cfg);
        expect(manifest.config_sha256).toBe(sha256(JSON.stringify(cfg)));
        expect(manifest.data.manifest_sha256).toBe(sha256(fs.readFileSync(manifestPath)));
        expect(Object.keys(manifest.data.files)).toEqual(['scenario.csv']);
        expect(manifest.git).toHaveProperty('commit');
        expect(manifest.summary.bars_replayed).toBe(5);
        expect(manifest.summary.fills).toBe(2);
        // The buy bracket's entry and two legs. The sell bracket queued after the exit finds price in its supply zone:
        // a missed limit entry (#179), so it sends nothing (before #179 its stop-market entry was the fourth request)
        expect(manifest.summary.order_requests).toBe(3);
        expect(manifest.summary.closes_already_pending).toBe(0);
        const onDisk = JSON.parse(fs.readFileSync(path.join(runDir, 'manifest.json'), 'utf8'));
        expect(onDisk.ledger_sha256).toBe(manifest.ledger_sha256);
        const requests = JSON.parse(fs.readFileSync(path.join(runDir, 'requests.json'), 'utf8'));
        expect(requests[0].method).toBe('placeOrder');
        // Issue #299: the refused orders sit in their own file, with their own hash; requests.json is unchanged
        const rejections = JSON.parse(fs.readFileSync(path.join(runDir, 'rejections.json'), 'utf8'));
        expect(rejections).toEqual([]);
        expect(manifest.rejections_sha256).toBe(sha256(JSON.stringify(rejections)));
    });

    test('the same config and data give the same ledger hash', async () => {
        const out = path.join(dir, 'runs');
        const cfg = normaliseConfig(config());
        const a = await runFromConfig(cfg, {trial: trial(), out, runId: 'det-1'});
        const b = await runFromConfig(cfg, {trial: trial(), out, runId: 'det-2'});
        expect(b.manifest.ledger_sha256).toBe(a.manifest.ledger_sha256);
        expect(fs.readFileSync(path.join(b.dir, 'ledger.json'), 'utf8'))
            .toBe(fs.readFileSync(path.join(a.dir, 'ledger.json'), 'utf8'));
    });

    test('a different cost setting changes the ledger hash', async () => {
        const out = path.join(dir, 'runs');
        const a = await runFromConfig(normaliseConfig(config()), {trial: trial(), out, runId: 'cost-1'});
        const cheaper = normaliseConfig(config({broker: {makerFee: 0}}));
        const b = await runFromConfig(cheaper, {trial: trial(), out, runId: 'cost-2'});
        expect(b.manifest.ledger_sha256).not.toBe(a.manifest.ledger_sha256);
    });

    test('a range that reaches into the holdout is refused with the guard error', async () => {
        const cfg = normaliseConfig(config({from: '2025-11-30', to: '2025-12-02'}));
        await expect(runFromConfig(cfg, {trial: trial(), out: path.join(dir, 'runs')}))
            .rejects.toMatchObject({name: 'HoldoutError', code: 'HOLDOUT_LOCKED'});
    });

    test('data that does not reach back far enough for the warm-up is refused', async () => {
        // One day earlier: the warm-up window then starts a day before the stored data
        const cfg = normaliseConfig(config({from: new Date(s.replayFrom - 24 * 3600000).toISOString()}));
        await expect(runFromConfig(cfg, {trial: trial(), out: path.join(dir, 'runs')}))
            .rejects.toMatchObject({name: 'WarmupError'});
    });

    test.each([['../x'], ['a b'], ['.'], ['..'], ['.hidden']])('run id %j is refused', async (runId) => {
        const cfg = normaliseConfig(config());
        await expect(runFromConfig(cfg, {trial: trial(), out: path.join(dir, 'runs'), runId}))
            .rejects.toThrow(/Run id/);
    });

    test('a bad run id fails before any data is read', async () => {
        // The manifest does not exist: if data were read first, the error would be about the manifest
        const cfg = normaliseConfig(config({data: {manifest: path.join(dir, 'no-such-manifest.json')}}));
        await expect(runFromConfig(cfg, {trial: trial(), out: path.join(dir, 'runs'), runId: 'a b'}))
            .rejects.toThrow(/Run id/);
    });

    test('a run id is never reused: the second run is refused and the first run is unchanged', async () => {
        const out = path.join(dir, 'runs');
        const cfg = normaliseConfig(config());
        const first = await runFromConfig(cfg, {trial: trial(), out, runId: 'once'});
        const before = fs.readFileSync(path.join(first.dir, 'ledger.json'));
        const other = normaliseConfig(config({broker: {makerFee: 0}}));
        await expect(runFromConfig(other, {trial: trial(), out, runId: 'once'})).rejects.toThrow(/already exists/);
        expect(fs.readFileSync(path.join(first.dir, 'ledger.json')).equals(before)).toBe(true);
    });

    test('a failed run leaves error.json with the error and how far it got', async () => {
        const out = path.join(dir, 'runs');
        const cfg = normaliseConfig(config({from: '2025-11-30', to: '2025-12-02'}));
        await expect(runFromConfig(cfg, {trial: trial(), out, runId: 'failed'}))
            .rejects.toMatchObject({name: 'HoldoutError'});
        const failure = JSON.parse(fs.readFileSync(path.join(out, 'failed', 'error.json'), 'utf8'));
        expect(failure.error.name).toBe('HoldoutError');
        expect(failure.bars_replayed).toBe(0);
        expect(failure.simulated_time).toBeNull();
        expect(fs.existsSync(path.join(out, 'failed', 'ledger.json'))).toBe(false);
    });

    test('main reads the config file and writes the run', async () => {
        const cfgPath = path.join(dir, 'config.json');
        fs.writeFileSync(cfgPath, JSON.stringify(config({family: 'test-family'})));
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        try {
            const out = path.join(dir, 'runs-main');
            const argv = ['--config', cfgPath, '--out', out, '--run-id', 'm', '--quiet'];
            await expect(main(argv, {trial: trial()})).resolves.toBe(0);
            expect(fs.existsSync(path.join(out, 'm', 'manifest.json'))).toBe(true);
            expect(log.mock.calls[0][0]).toMatch(/Wrote .*5 bars, 2 fills, ledger sha256 [0-9a-f]{64}/);
            await expect(main(['--help'])).resolves.toBe(0);
            await expect(main([])).rejects.toThrow(/Usage/);
        } finally {
            log.mockRestore();
        }
    });
});
