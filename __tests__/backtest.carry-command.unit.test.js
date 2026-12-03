/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The funding-carry benchmark through the backtest command (issue #101): `strategy: "carry"` with a `carry` block,
 * `fundingHistory` required and read as the signal through the raw-row loader and the holdout guard, the refusals
 * between the zones, tsmom and carry keys, the trial record, the report's USD section, and the default-off rule (a
 * zones or tsmom config hashes exactly as on master). Synthetic data in a temporary folder.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {normaliseConfig, runFromConfig, trialInput} = require('../scripts/backtest/run');
const {generateReport} = require('../src/backtest/report');
const {hashJson} = require('../src/backtest/runner');
const {CSV_HEADER} = require('../src/backtest/barstore');
const {loadFundingRows, loadFundingSeries, HEADER} = require('../src/backtest/fundinghistory');
const rm = require('../src/backtest/riskmetrics');
const carry = require('../src/strategies/carry');
const {scenario, warmupSentinel, TIMEFRAMES} = require('./fixtures/backtest-scenario');
const {DAY, D0, MINUTE, dailyBars, pathFrom} = require('./fixtures/daily-path');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const HOUR = 3600000;
const CLEAN_GIT = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};

let dir;
let trialsDir;
let dailyManifest;
let fundingFile;
const trial = () => ({family: 'v06-funding-carry', purpose: 'unit test', writer: 'w', trialsDir, git: CLEAN_GIT});
const opts = (runId) => ({trial: trial(), out: path.join(dir, 'runs'), runId});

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

function writeFunding(name, from, to, rate) {
    const lines = [HEADER];
    for (let t = from + HOUR; t <= to; t += HOUR) {
        lines.push(`${t},${8 * rate},${rate},20000,20000`);
    }
    const file = path.join(dir, name);
    fs.writeFileSync(file, lines.join('\n') + '\n');
    return file;
}

const CLOSES = pathFrom(20000, 12, [1.02]).concat(pathFrom(25000, 10, [0.98]));

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carry-command-'));
    trialsDir = path.join(dir, 'trials');
    dailyManifest = writeStore('daily', dailyBars(CLOSES));
    // Funding from ten days before the bars, so the look-back before the replay is covered
    fundingFile = writeFunding('funding.csv', D0 - 10 * DAY, D0 + CLOSES.length * DAY, 0.00001);
});

afterAll(() => {
    fs.rmSync(dir, {recursive: true, force: true});
});

function carryConfig(extra = {}) {
    return Object.assign({strategy: 'carry', data: {manifest: dailyManifest}, fundingHistory: fundingFile,
        from: new Date(D0 + 2 * DAY).toISOString(), to: new Date(D0 + 20 * DAY).toISOString(),
        carry: {lookbackDays: 3}}, extra);
}

describe('config', () => {
    test('carry records every parameter, defaults filled in, and requires fundingHistory', () => {
        const cfg = normaliseConfig(carryConfig({carry: undefined}));
        expect(cfg.strategy).toBe('carry');
        expect(cfg.carry).toEqual(carry.DEFAULTS);
        expect(cfg.fundingHistory).toBe(fundingFile);
        expect(cfg).not.toHaveProperty('timeframes');
        expect(cfg).not.toHaveProperty('tsmom');
        expect(() => normaliseConfig(carryConfig({fundingHistory: undefined})))
            .toThrow(/fundingHistory is required for the carry strategy/);
        expect(() => normaliseConfig(carryConfig({carry: {bogus: 1}}))).toThrow(/Unknown carry parameter/);
    });

    test('zone-only keys and a tsmom block are refused on carry; a carry block is refused on zones and tsmom', () => {
        for (const key of ['timeframes', 'contextRules', 'zoneDetection', 'freshnessRules', 'scoringRules',
            'scoreMode', 'sizingMode', 'marketSetup', 'exitRules', 'exitPlan', 'trailMode', 'entryMode',
            'stopBufferTicks', 'stopBufferAtr']) {
            expect(() => normaliseConfig(carryConfig({[key]: 'daily'}))).toThrow(/zones strategy only/);
        }
        expect(() => normaliseConfig(carryConfig({tsmom: {}}))).toThrow(/tsmom strategy only/);
        const base = {data: {manifest: 'M'}, from: '2024-01-01', to: '2024-02-01', carry: {}};
        expect(() => normaliseConfig(base)).toThrow(/carry applies to the carry strategy only/);
        expect(() => normaliseConfig(Object.assign({strategy: 'tsmom'}, base)))
            .toThrow(/carry applies to the carry strategy only/);
    });
});

describe('default-off: zones and tsmom hash exactly as on master', () => {
    test('a zones config keeps its param_hash (recorded on master 3180696, without this change)', () => {
        const s = scenario();
        const manifest = writeStore('zones', [warmupSentinel(s.replayFrom)].concat(s.bars));
        const cfg = normaliseConfig({instrument: 'BTC-PERPETUAL', data: {manifest},
            from: new Date(s.replayFrom).toISOString(), to: new Date(s.end).toISOString(), timeframes: TIMEFRAMES,
            broker: {fillRule: 'trade_through', slippageTicks: 2}, startingEquityBTC: 1, contextRules: 'legacy',
            exitRules: 'legacy'});
        const input = trialInput(cfg, hashJson(cfg), 'z', {family: 'x', purpose: 'y'});
        expect(input.paramHash).toBe('7248bcc873e639f5f90ef9f65a169db95d957aaae39c3f2024b2352708b4786e');
    });

    test('the tsmom reference config still hashes to the value docs/benchmark-tsmom.md records', () => {
        const cfg = normaliseConfig({strategy: 'tsmom', instrument: 'BTC-PERPETUAL',
            data: {manifest: 'data/deribit/BTC-PERPETUAL/1/manifest.json'},
            fundingHistory: 'data/deribit/BTC-PERPETUAL/funding.csv', from: '2019-05-01', to: '2025-12-01',
            startingEquityBTC: 1, tsmom: {longOnly: false}});
        expect(hashJson(cfg)).toBe('f0e7387c2392c61745ccc80d8ddb896c1fdff4fc4f42670121eeb841af945123');
    });
});

describe('the raw funding-row loader', () => {
    test('keeps the hours inside [from, to) with their END time, including look-back rows before a replay', () => {
        const rows = loadFundingRows({file: fundingFile, from: D0 - 3 * DAY, to: D0});
        expect(rows.length).toBe(72);
        expect(rows[0]).toEqual({time_ms: D0 - 3 * DAY + HOUR, interest_1h: 0.00001, interest_8h: 0.00008});
        expect(rows[rows.length - 1].time_ms).toBe(D0);
        // The broker series is the same rows, keyed by hour start, as before
        const {series} = loadFundingSeries({file: fundingFile, from: D0 - 3 * DAY, to: D0});
        expect(series.map(x => x.time_ms + HOUR)).toEqual(rows.map(r => r.time_ms));
    });

    test('a range into the holdout is refused before the file is read', () => {
        expect(() => loadFundingRows({file: path.join(dir, 'missing.csv'), from: Date.UTC(2025, 10, 20),
            to: Date.UTC(2025, 11, 2)})).toThrow(expect.objectContaining({name: 'HoldoutError'}));
    });

    test('a carry run into the holdout is refused, not shortened', async () => {
        const cfg = normaliseConfig(carryConfig({from: '2025-12-01', to: '2025-12-05'}));
        await expect(runFromConfig(cfg, opts('holdout'))).rejects.toMatchObject({name: 'HoldoutError'});
    });
});

describe('a carry run through the command', () => {
    test('shorts on positive funding, records its trial and its signal rows, and repeats byte for byte', async () => {
        const cfg = normaliseConfig(carryConfig());
        const a = await runFromConfig(cfg, opts('carry-a'));
        const b = await runFromConfig(cfg, opts('carry-b'));
        expect(a.manifest.ledger_sha256).toBe(b.manifest.ledger_sha256);
        // One daily bar before the one that holds the replay start; no price history is read
        expect(a.manifest.data.loaded_from).toBe(new Date(D0 + DAY).toISOString());
        expect(a.manifest.data.funding).toMatchObject({rows_used: 18 * 24, signal_rows: 21 * 24,
            signal_from: new Date(D0 - DAY).toISOString()});
        expect(a.manifest.decisions).toMatch(/daily decision of the carry benchmark/);
        const decisions = JSON.parse(fs.readFileSync(path.join(a.dir, 'decisions.json'), 'utf8'));
        expect(decisions[0]).toMatchObject({strategy: 'carry', time: D0 + 3 * DAY, direction: -1, action: 'trade'});
        const ledger = JSON.parse(fs.readFileSync(path.join(a.dir, 'ledger.json'), 'utf8'));
        expect(ledger.filter(e => e.type === 'funding').every(e => e.amount > 0 && e.position < 0)).toBe(true);
        const records = fs.readFileSync(path.join(trialsDir, 'w.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
        const started = records.find(r => r.stage === 'started' && r.run_id === 'carry-a');
        expect(started.params).toEqual(Object.assign({strategy: 'carry'}, JSON.parse(JSON.stringify(cfg.carry))));
        expect(started.timeframes).toEqual({decision: '1D'});
        expect(started.timeframe_preset).toBe('custom');
        expect(started.data.funding_sha256).toBe(sha256(fs.readFileSync(fundingFile)));
        expect(records.some(r => r.stage === 'finished' && r.trial_id === started.trial_id)).toBe(true);
    });

    test('the report names the carry doc, says there is no R multiple, and adds the USD view', async () => {
        const cfg = normaliseConfig(carryConfig());
        const {dir: runDir} = await runFromConfig(cfg, opts('carry-report'));
        const out = generateReport(runDir, {seed: 1, bootstrapReps: 200});
        expect(out.metrics.sample.trades).toBe(0);
        expect(out.risk.funding.value).toBeGreaterThan(0);
        const usd = out.risk.usd_view;
        expect(usd.currency).toBe('USD');
        expect(usd.funding_usd.value).toBeGreaterThan(0);
        expect(usd.by_state.map(x => x.state)).toEqual(['short', 'flat', 'long']);
        expect(usd.by_state.find(x => x.state === 'long').n).toBe(0);
        // The first day ends flat (the decision comes at its close): in USD the BTC account rises with the price.
        // Once short, the USD value stays put (the fixture has two 1-minute bars a day, so the broker's per-minute
        // funding is small, and the fee is the main cost) while the price rises 2% a day and then falls 2% a day; in
        // BTC the same account swings with the price.
        const [shortDays, flatDays] = usd.by_state;
        expect(flatDays.n).toBe(1);
        expect(flatDays.return).toBeCloseTo(0.02, 2);
        expect(shortDays.n).toBe(17);
        expect(Math.abs(shortDays.return)).toBeLessThan(0.001);
        expect(Math.abs(out.risk.total_return.value)).toBeGreaterThan(0.04);
        const report = fs.readFileSync(path.join(runDir, 'report.md'), 'utf8');
        expect(report).toMatch(/Strategy \| carry: one decision per daily close \(docs\/benchmark-carry.md\)/);
        expect(report).toMatch(/## Risk-based metrics in USD \(carry benchmark\)/);
        expect(report).toMatch(/\| Days ending short \| -?\d+\.\d\d% \| \d+ \|/);
        expect(report).toMatch(/funding-carry benchmark .* no R multiple/);
        const metrics = JSON.parse(fs.readFileSync(path.join(runDir, 'metrics.json'), 'utf8'));
        expect(metrics.risk_based.usd_view.currency).toBe('USD');
    });

    test('without a price to convert at, the USD section says why it is empty', async () => {
        const cfg = normaliseConfig(carryConfig());
        const {dir: runDir} = await runFromConfig(cfg, opts('carry-no-open'));
        const out = generateReport(runDir, {seed: 1, bootstrapReps: 200, loadHistory: ({from}) => ({length: 1,
            time: [from], close: [20000]})});
        expect(out.risk.usd_view).toEqual({value: null, reason: 'a daily point has no price to convert at'});
        expect(out.markdown).toMatch(/Not computed: a daily point has no price to convert at\./);
    });

    test('a tsmom report keeps its doc link and has no USD section', async () => {
        const cfg = normaliseConfig({strategy: 'tsmom', data: {manifest: dailyManifest},
            from: new Date(D0 + 8 * DAY).toISOString(), to: new Date(D0 + 20 * DAY).toISOString(),
            tsmom: {lookbackDays: [2, 4, 6], volWindowDays: 4}});
        const {dir: runDir} = await runFromConfig(cfg, opts('tsmom-report'));
        const out = generateReport(runDir, {seed: 1, bootstrapReps: 200});
        const records = fs.readFileSync(path.join(trialsDir, 'w.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
        const finished = records.find(r => r.stage === 'finished' && r.run_id === 'tsmom-report');
        expect(finished).toMatchObject({weekly_equity_return: {basis: 'btc_equity'}});
        const total = finished.weekly_equity_return.values.reduce((a, r) => a * (1 + r), 1) - 1;
        expect(total).toBeCloseTo(out.risk.total_return.value, 12);
        expect(out.risk).not.toHaveProperty('usd_view');
        expect(out.markdown).toMatch(/Strategy \| tsmom: one decision per daily close \(docs\/benchmark-tsmom.md\)/);
        expect(out.markdown).not.toMatch(/in USD \(carry benchmark\)/);
    });
});

describe('the USD view on a hand-built ledger', () => {
    const INVERSE = {inverse: true, settlementCurrency: 'BTC'};
    // 1 BTC at 20,000; short 20,000 USD at 20,000 a minute into day 1 (fee 0.0001 BTC); 0.0002 BTC funding on day 2.
    // Day closes 25,000 and 16,000: BTC equity moves against the price, USD equity stays near 20,000.
    const LEDGER = [
        {type: 'deposit', time: null, amount: 1, equity: 1, position: 0},
        {type: 'fill', time: D0 + MINUTE, direction: 'sell', price: 20000, amount: 20000, fee: 0.0001,
            position: -20000, equity: 0.9999},
        {type: 'funding', time: D0 + DAY + MINUTE, price: 25000, amount: 0.0002, equity: 1.0001, position: -20000},
    ];
    const BARS = {time: [D0, D0 + DAY - MINUTE, D0 + 2 * DAY - MINUTE], open: [20000, 24000, 17000],
        close: [20000, 25000, 16000]};
    const WINDOW = {from_ms: D0, to_ms: D0 + 2 * DAY};

    test('equity x mark at each daily point; funding and fees at their own prices; days split by position', () => {
        const u = rm.usdView({ledger: LEDGER, bars: BARS, spec: INVERSE, window: WINDOW, dayOffsetMs: 8 * HOUR});
        // Start: no bar has closed, so the first bar's open prices it: 1 BTC x 20,000
        expect(u.sample.start_equity).toBe(20000);
        // Day 1 end: 0.9999 + 20000 x (1/25000 - 1/20000) = 0.7999 BTC at 25,000
        const day1 = (0.9999 + 20000 * (1 / 25000 - 1 / 20000)) * 25000;
        const day2 = (1.0001 + 20000 * (1 / 16000 - 1 / 20000)) * 16000;
        expect(u.sample.end_equity).toBeCloseTo(day2, 6);
        expect(u.total_return.value).toBeCloseTo(day2 / 20000 - 1, 10);
        expect(u.funding_usd).toMatchObject({value: 5, n: 1});
        expect(u.fees_usd).toMatchObject({value: 2, n: 1});
        // Both days end short (the short fills one minute into day 1)
        expect(u.by_state).toEqual([{state: 'short', n: 2, return: expect.any(Number)},
            {state: 'flat', n: 0, return: 0}, {state: 'long', n: 0, return: 0}]);
        expect(u.by_state[0].return).toBeCloseTo(day2 / 20000 - 1, 10);
        expect(day1 / 20000 - 1).toBeCloseTo(-0.0001 * 25000 / 20000, 10);
    });

    test('a long day is counted as long; a fill without a fee counts 0; a wiped-out day counts -100%', () => {
        const ledger = [{type: 'deposit', time: null, amount: 1, equity: 1, position: 0},
            {type: 'fill', time: D0 + MINUTE, direction: 'buy', price: 20000, amount: 20000, position: 20000,
                equity: 1}];
        const bars = {time: [D0, D0 + DAY - MINUTE, D0 + 2 * DAY - MINUTE], open: [20000, 20000, 10000],
            close: [20000, 10000, 9000]};
        const u = rm.usdView({ledger, bars, spec: INVERSE, window: WINDOW, dayOffsetMs: 8 * HOUR});
        expect(u.fees_usd.value).toBe(0);
        // Day 1: 1 + 20000 x (1/20000 - 1/10000) = 0 BTC; day 2 starts from nothing and counts -100%
        expect(u.by_state.find(x => x.state === 'long')).toEqual({state: 'long', n: 2, return: -1});
    });

    test('a linear contract or a point with no price is not converted', () => {
        expect(rm.usdView({ledger: LEDGER, bars: BARS, spec: {inverse: false, settlementCurrency: 'USDC'},
            window: WINDOW})).toMatchObject({value: null, reason: expect.stringMatching(/not inverse/)});
        expect(rm.usdView({ledger: LEDGER, bars: {time: [], close: []}, spec: INVERSE, window: WINDOW}))
            .toMatchObject({value: null, reason: 'a daily point has no price to convert at'});
    });
});
