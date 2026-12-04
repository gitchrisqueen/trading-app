/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The strategy seam of the backtest command (issue #100): `strategy: "zones"` (default) runs the trading engine
 * with byte-identical output to before the seam existed, `strategy: "tsmom"` runs the time-series momentum
 * benchmark through the same connector, broker and event order, `fundingHistory` feeds the fetched funding into
 * the broker, and the report gives the risk-based metrics for both. Synthetic data in a temporary folder.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {normaliseConfig, runFromConfig, STRATEGIES} = require('../scripts/backtest/run');
const {generateReport} = require('../src/backtest/report');
const {CSV_HEADER} = require('../src/backtest/barstore');
const tsmom = require('../src/strategies/tsmom');
const {scenario, warmupSentinel, TIMEFRAMES} = require('./fixtures/backtest-scenario');
const {DAY, D0, dailyBars, pathFrom} = require('./fixtures/daily-path');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const HOUR = 3600000;

let dir;
let trialsDir;

// Every run goes through the trial ledger (docs/eval-trials.md); these tests write it to a temporary folder
const CLEAN_GIT = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const trial = () => ({family: 'v05-tsmom', purpose: 'unit test', writer: 'w', trialsDir: trialsDir, git: CLEAN_GIT});
const opts = (runId) => ({trial: trial(), out: path.join(dir, 'runs'), runId: runId});

function writeStore(name, bars) {
    const folder = path.join(dir, name);
    fs.mkdirSync(folder);
    const csv = [CSV_HEADER].concat(bars.map(b => [b.time, b.open, b.high, b.low, b.close, b.volume].join(',')))
        .join('\n') + '\n';
    fs.writeFileSync(path.join(folder, 'bars.csv'), csv);
    const manifest = path.join(folder, 'manifest.json');
    fs.writeFileSync(manifest, JSON.stringify({resolution: '1', files: {'bars.csv': {rows: bars.length,
        sha256: sha256(csv), from_ms: bars[0].time, to_ms: bars[bars.length - 1].time}}}));
    return manifest;
}

const SHORT = {lookbackDays: [2, 4, 6], volWindowDays: 4};
const CLOSES = pathFrom(20000, 20, [1.02, 1.01]).concat(pathFrom(26000, 10, [0.97]));
let zonesManifest;
let s;
let dailyManifest;
let fundingFile;

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strategy-seam-'));
    trialsDir = path.join(dir, 'trials');
    s = scenario();
    zonesManifest = writeStore('zones', [warmupSentinel(s.replayFrom)].concat(s.bars));
    dailyManifest = writeStore('daily', dailyBars(CLOSES));
    // Hourly funding rows over the whole path: interest_1h 0.00001 on every hour, interest_8h the trailing sum
    const rows = ['time_ms,interest_8h,interest_1h,index_price,prev_index_price'];
    for (let t = D0 + HOUR; t <= D0 + CLOSES.length * DAY; t += HOUR) {
        rows.push(`${t},0.00008,0.00001,20000,20000`);
    }
    fundingFile = path.join(dir, 'funding.csv');
    fs.writeFileSync(fundingFile, rows.join('\n') + '\n');
});

afterAll(() => {
    fs.rmSync(dir, {recursive: true, force: true});
});

function zonesConfig(extra = {}) {
    return Object.assign({
        instrument: 'BTC-PERPETUAL', data: {manifest: 'MANIFEST'},
        from: new Date(s.replayFrom).toISOString(), to: new Date(s.end).toISOString(), timeframes: TIMEFRAMES,
        broker: {fillRule: 'trade_through', slippageTicks: 2}, startingEquityBTC: 1, contextRules: 'legacy',
        // The scenario was built under the pre-T23 entries and exits and the pre-T21 scoring
        exitRules: 'legacy', scoringRules: 'legacy',
    }, extra);
}

function tsmomConfig(extra = {}) {
    return Object.assign({strategy: 'tsmom', data: {manifest: dailyManifest},
        from: new Date(D0 + 8 * DAY).toISOString(), to: new Date(D0 + 29 * DAY).toISOString(), tsmom: SHORT}, extra);
}

describe('selecting zones is byte-identical to before the seam', () => {
    // Pinned on master 5e1c321, before this change, with the same scenario and config (manifest path 'MANIFEST'
    // when hashed, as the config hash depends on the path). T21 changed two of the four values and kept the other
    // two, which is what it should do under `scoringRules: 'legacy'`: the normalised config gained the
    // `scoringRules` key (new config hash), and every decision record gained `entryMode` (new decisions hash). The
    // ledger and the order calls are exactly the old ones. V10a (#238) moved the decisions hash again, and only it:
    // each reversal decision record gained `zoneFeatures` (docs/zone-features.md), and V10b (#239) moved it once more
    // with four more features in it. Config, ledger and order calls are the values pinned before V10a.
    const PINNED = {
        config: '0603245f992f73686906d94f036adb1481198d543952f116d16a943a3a529ea4',
        ledger: '5053809a5859ae5d09ad8a6c5917b106a0a07b04d50a19ff933908dfa58e8771',
        requests: '2fd8062b531af2db563fbec7d570f78531b145a8c1d89f33c5642c0b51eb0065',
        decisions: '238f54c914ca4cfe97ff2389db90a13647e8bf4aec854495fb85f3c91b086836',
    };

    test.each([['no strategy key', {}], ['strategy "zones"', {strategy: 'zones'}]])('%s', async (_, extra) => {
        const cfg = normaliseConfig(zonesConfig(extra));
        expect(cfg).not.toHaveProperty('strategy');
        expect(sha256(JSON.stringify(cfg))).toBe(PINNED.config);
        cfg.data.manifest = zonesManifest;
        const {manifest} = await runFromConfig(cfg, opts(`zones-${!!extra.strategy}`));
        expect(manifest.ledger_sha256).toBe(PINNED.ledger);
        expect(manifest.requests_sha256).toBe(PINNED.requests);
        expect(manifest.decisions_sha256).toBe(PINNED.decisions);
        expect(manifest.data).not.toHaveProperty('funding');
        expect(manifest.decisions).toMatch(/each bracket the engine queued/);
    });
});

describe('config', () => {
    test('strategies are zones, tsmom and carry; anything else is refused', () => {
        expect(STRATEGIES).toEqual(['zones', 'tsmom', 'carry']);
        expect(() => normaliseConfig(zonesConfig({strategy: 'basis'}))).toThrow(/strategy must be one of/);
    });

    test('tsmom records every parameter, defaults filled in, and refuses the zone-only keys', () => {
        const cfg = normaliseConfig(tsmomConfig({tsmom: undefined}));
        expect(cfg.strategy).toBe('tsmom');
        expect(cfg.tsmom).toEqual(tsmom.DEFAULTS);
        expect(cfg).not.toHaveProperty('timeframes');
        expect(normaliseConfig(tsmomConfig({tsmom: {longOnly: true}})).tsmom.longOnly).toBe(true);
        for (const key of ['timeframes', 'contextRules', 'zoneDetection', 'freshnessRules', 'sizingMode',
            'marketSetup', 'exitRules', 'exitPlan', 'trailMode', 'entryMode', 'stopBufferTicks', 'stopBufferAtr']) {
            expect(() => normaliseConfig(tsmomConfig({[key]: 'daily'}))).toThrow(/zones strategy only/);
        }
        expect(() => normaliseConfig(tsmomConfig({tsmom: {bogus: 1}}))).toThrow(/Unknown tsmom parameter/);
        expect(() => normaliseConfig(zonesConfig({tsmom: {}}))).toThrow(/tsmom strategy only/);
    });

    test('fundingHistory must be a path, and is recorded in the config', () => {
        expect(() => normaliseConfig(tsmomConfig({fundingHistory: 1}))).toThrow(/fundingHistory/);
        expect(normaliseConfig(tsmomConfig({fundingHistory: 'f.csv'})).fundingHistory).toBe('f.csv');
        expect(normaliseConfig(zonesConfig({fundingHistory: 'f.csv'})).fundingHistory).toBe('f.csv');
    });
});

describe('a tsmom run through the command', () => {
    test('loads its own warm-up, writes the run, and the same config gives the same ledger hash', async () => {
        const cfg = normaliseConfig(tsmomConfig());
        const out = path.join(dir, 'runs');
        const a = await runFromConfig(cfg, {trial: trial(), out, runId: 'tsmom-a'});
        const b = await runFromConfig(cfg, {trial: trial(), out, runId: 'tsmom-b'});
        expect(a.manifest.ledger_sha256).toBe(b.manifest.ledger_sha256);
        expect(a.manifest.data.loaded_from).toBe(new Date(D0).toISOString());
        expect(a.manifest.summary.decisions).toBe(21);
        expect(a.manifest.summary.fills).toBeGreaterThan(0);
        expect(a.manifest.summary.account.funding_modelled).toBe(false);
        expect(a.manifest.decisions).toMatch(/daily decision of the tsmom benchmark/);
        const decisions = JSON.parse(fs.readFileSync(path.join(a.dir, 'decisions.json'), 'utf8'));
        expect(decisions[0]).toMatchObject({strategy: 'tsmom', time: D0 + 9 * DAY});
        // The trial ledger records the benchmark's own parameters and its one daily decision
        const records = fs.readFileSync(path.join(trialsDir, 'w.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
        const started = records.find(r => r.stage === 'started' && r.run_id === 'tsmom-a');
        expect(started.params).toEqual(Object.assign({strategy: 'tsmom'}, JSON.parse(JSON.stringify(cfg.tsmom))));
        expect(started.timeframes).toEqual({decision: '1D'});
        expect(started.timeframe_preset).toBe('custom');
        expect(started.family).toBe('v05-tsmom');
        expect(records.some(r => r.stage === 'finished' && r.trial_id === started.trial_id)).toBe(true);
    });

    test('data too short for the lookbacks is refused with a warm-up error', async () => {
        const cfg = normaliseConfig(tsmomConfig({from: new Date(D0 + 5 * DAY).toISOString()}));
        await expect(runFromConfig(cfg, opts())).rejects.toMatchObject({name: 'WarmupError'});
    });

    test('fundingHistory feeds the broker: funding is modelled and charged on the held position', async () => {
        const cfg = normaliseConfig(tsmomConfig({fundingHistory: fundingFile}));
        const {dir: runDir, manifest} = await runFromConfig(cfg, opts('funded'));
        expect(manifest.summary.account.funding_modelled).toBe(true);
        expect(manifest.data.funding).toMatchObject({file: fundingFile, sha256: sha256(fs.readFileSync(fundingFile)),
            rows_used: 21 * 24, first: new Date(D0 + 8 * DAY).toISOString(),
            end: new Date(D0 + 29 * DAY).toISOString()});
        // The trial record holds the funding file's hash beside the bars'
        const records = fs.readFileSync(path.join(trialsDir, 'w.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
        const started = records.find(r => r.stage === 'started' && r.run_id === 'funded');
        expect(started.data.funding_sha256).toBe(sha256(fs.readFileSync(fundingFile)));
        expect(records.find(r => r.stage === 'started' && r.run_id === 'tsmom-a').data).not.toHaveProperty(
            'funding_sha256');
        const ledger = JSON.parse(fs.readFileSync(path.join(runDir, 'ledger.json'), 'utf8'));
        const funding = ledger.filter(e => e.type === 'funding');
        expect(funding.length).toBeGreaterThan(0);
        // 8 x interest_1h = 0.00008 per 8 hours, on every 1-minute bar while a position is held
        expect(funding.every(e => e.rate_8h === 0.00008)).toBe(true);
    });

    test('the report gives the risk-based metrics and says the benchmark has no R multiple', async () => {
        const cfg = normaliseConfig(tsmomConfig({fundingHistory: fundingFile}));
        const {dir: runDir} = await runFromConfig(cfg, opts('reported'));
        const out = generateReport(runDir, {seed: 1, bootstrapReps: 200});
        expect(out.metrics.sample.trades).toBe(0);
        expect(out.risk.sample.daily_returns).toBe(21);
        expect(out.risk.funding.value).toBeLessThan(0);
        expect(out.summary).toMatch(/risk-based: 21 daily returns/);
        const report = fs.readFileSync(path.join(runDir, 'report.md'), 'utf8');
        expect(report).toMatch(/## Risk-based metrics \(no stop needed\)/);
        expect(report).toMatch(/\| Sharpe ratio \| -?\d+\.\d\d \(standard error \d+\.\d\d\) \| 21 \|/);
        expect(report).toMatch(/Strategy \| tsmom: one decision per daily close/);
        expect(report).toMatch(/places no stop, so it has no R multiple/);
        const metrics = JSON.parse(fs.readFileSync(path.join(runDir, 'metrics.json'), 'utf8'));
        expect(metrics.risk_based.currency).toBe('BTC');
        expect(metrics.risk_based.max_drawdown.n).toBe(22);
    });

    test('the report of a zones run carries the same risk-based section, and its R metrics are unchanged', async () => {
        const cfg = normaliseConfig(zonesConfig());
        cfg.data.manifest = zonesManifest;
        const {dir: runDir} = await runFromConfig(cfg, opts('zones-report'));
        const out = generateReport(runDir, {seed: 1, bootstrapReps: 200});
        expect(out.metrics.sample.trades).toBe(1);
        expect(out.risk.sample.daily_returns).toBe(1);
        expect(out.risk.sharpe.value).toBeNull();
        const report = fs.readFileSync(path.join(runDir, 'report.md'), 'utf8');
        expect(report).toMatch(/\| Sharpe ratio \| n\/a \(fewer than 3 daily returns\) \| 1 \|/);
        expect(report).not.toMatch(/places no stop/);
    });

    test('a ledger file that is not a JSON array is refused with the file named', async () => {
        const cfg = normaliseConfig(tsmomConfig());
        const {dir: runDir} = await runFromConfig(cfg, opts('broken-ledger'));
        fs.writeFileSync(path.join(runDir, 'ledger.json'), '{"not": "an array"}\n');
        expect(() => generateReport(runDir)).toThrow(/Cannot read the ledger \(ledger.json\): expected a JSON array/);
    });

    test('without the bars the risk section says why it is empty', async () => {
        const cfg = normaliseConfig(tsmomConfig());
        const {dir: runDir} = await runFromConfig(cfg, opts('no-bars'));
        const out = generateReport(runDir, {loadHistory: () => {
            throw new Error('gone');
        }});
        expect(out.risk).toEqual({value: null, reason: 'the 1-minute bars are not available to mark the position ' +
            'each day'});
        expect(out.markdown).toMatch(/\| \(not computed\) \| n\/a \| 0 \| the 1-minute bars are not available/);
        expect(out.summary).not.toMatch(/risk-based/);
    });
});
