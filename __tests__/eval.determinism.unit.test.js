/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

const fs = require('fs');
const path = require('path');
const {STRATEGIES, normaliseConfig, runFromConfig} = require('../scripts/backtest/run');
const walkforward = require('../scripts/backtest/walkforward');
const doubledCosts = require('../scripts/backtest/walkforward-costs2x');
const stitchedScore = require('../scripts/eval/stitched-score');
const {computeBaselines, writeBaselines} = require('../src/backtest/baselines');
const {checkChainText} = require('../src/backtest/trials');
const {TsmomStrategy} = require('../src/strategies/tsmom');
const {Workspace, DAY, HOUR, writeStore, writeFunding} = require('./fixtures/lookahead');
const {D0, dailyBars, pathFrom} = require('./fixtures/daily-path');
const {mulberry32, syntheticBars, START} = require('./fixtures/replay-synthetic');
const {scenario, warmupSentinel, TIMEFRAMES} = require('./fixtures/backtest-scenario');
const {ZONE_LINE_EXITS} = require('./fixtures/harness');

jest.setTimeout(60000);

const iso = (ms) => new Date(ms).toISOString();
const readJson = (dir, file) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
const GIT = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const trialTime = () => new Date('2026-01-01T00:00:00Z');
const run = (config, options) => runFromConfig(config, {...options, now: trialTime});
const quiet = () => {};

const closes = pathFrom(20000, 12, [1.03, 1.02]).concat(pathFrom(26000, 12, [0.96, 0.97]),
    pathFrom(19000, 14, [1.03, 1.025]));
const dailyFrom = D0 + 8 * DAY;
const dailyTo = D0 + (closes.length - 1) * DAY;
const zonesFrom = START + DAY;
const funding = [];
for (let time = D0 + DAY + HOUR; time <= dailyTo; time += HOUR) {
    const day = Math.floor((time - 1 - D0) / DAY);
    funding.push({time_ms: time, interest_1h: day >= 15 && day < 24 ? -0.00001 : 0.00002});
}

const cases = [
    {strategy: 'zones', from: zonesFrom, to: zonesFrom + DAY,
        bars: [warmupSentinel(zonesFrom, {HTF: 60, ITF: 15, LTF: 5}), ...syntheticBars(8, 2880)],
        params: {timeframes: 'hourly'}},
    {strategy: 'tsmom', from: dailyFrom, to: dailyTo, bars: dailyBars(closes),
        params: {tsmom: {lookbackDays: [2, 4, 6], volWindowDays: 4}}},
    {strategy: 'carry', from: dailyFrom, to: dailyTo, bars: dailyBars(closes), funding,
        params: {carry: {lookbackDays: 7}}},
];

let ws;
beforeEach(() => {
    ws = new Workspace();
    for (const method of ['log', 'warn', 'error']) {
        jest.spyOn(console, method).mockImplementation(quiet);
    }
});
afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    ws.cleanup();
});

async function withAmbient(pass, execute) {
    // Fake only Date. Replay time comes from the connector, and real timers still drive the engine's async work.
    jest.useFakeTimers({now: Date.UTC(2026, 0, pass), doNotFake: [
        'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate',
        'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
    ]});
    const random = jest.spyOn(Math, 'random').mockImplementation(mulberry32(pass));
    try {
        return await execute();
    } finally {
        random.mockRestore();
        jest.useRealTimers();
    }
}

function trial(root) {
    return {family: 'determinism', purpose: 'synthetic replay', writer: 'w', git: GIT,
        trialsDir: path.join(root, 'trials')};
}

function fixtureConfig({strategy, from, to, bars, funding, params}) {
    const data = ws.folder('data');
    return normaliseConfig({instrument: 'BTC-PERPETUAL', strategy, from: iso(from), to: iso(to),
        data: {manifest: writeStore(data, bars)}, ...(funding && {fundingHistory: writeFunding(data, funding)}),
        ...params});
}

function readArtifact(root, file) {
    const bytes = fs.readFileSync(path.join(root, file));
    if (file === path.join('trials', 'w.jsonl')) {
        const text = bytes.toString('utf8');
        expect(checkChainText(text, 'w')).toMatchObject({ok: true});
        // The verified links hash preceding records, including their elapsed wall time.
        return Buffer.from(text.replace(/"wall_seconds":[^,\n]+/g, '"wall_seconds":0')
            .replace(/"prev":"[a-f0-9]{64}"(?=}$)/gm, '"prev":"<chain link>"'));
    }
    if (path.basename(file) !== 'manifest.json') return bytes;
    // Preserve JSON layout and field order, replacing only known wall-clock values in a run manifest.
    return Buffer.from(bytes.toString('utf8')
        .replace(/^(  "created_at": )"[^"\n]+"/m, '$1"<wall clock>"')
        .replace(/^(  "timing": {\n)([\s\S]*?)(^  },?$)/m, (_, start, timing, end) =>
            start + timing.replace(/^(    "(?:load_seconds|replay_seconds|bars_per_second)": )[^,\n]+/gm,
                (line, key) => key + '0') +
            end));
}

function compareBytes(file, first, second) {
    if (first.equals(second)) return;
    const mismatch = first.findIndex((byte, index) => byte !== second[index]);
    const offset = mismatch === -1 ? first.length : mismatch;
    const excerpt = (bytes) => JSON.stringify(bytes.subarray(Math.max(0, offset - 32), offset + 48).toString());
    throw new Error(`${file} differs at byte ${offset}\nfirst:  ${excerpt(first)}\nsecond: ${excerpt(second)}`);
}

function artifactFiles(root, relative = '') {
    return fs.readdirSync(path.join(root, relative), {withFileTypes: true}).flatMap(entry => {
        const file = path.join(relative, entry.name);
        return entry.isDirectory() ? artifactFiles(root, file) : [file];
    }).sort();
}

function compareFolders(first, second) {
    const files = artifactFiles(first);
    expect(artifactFiles(second)).toEqual(files);
    // Compare the decision records before the manifest so their content is visible if the digest changed.
    for (const file of files.filter(file => path.basename(file) !== 'manifest.json').concat(
        files.filter(file => path.basename(file) === 'manifest.json'))) {
        compareBytes(file, readArtifact(first, file), readArtifact(second, file));
    }
}

function replay(config, pass) {
    const root = ws.folder('replay');
    return withAmbient(pass, () => run(config, {out: root, runId: 'run', trial: trial(root)}));
}

test('every STRATEGIES entry has a determinism case', () => {
    expect(cases.map(c => c.strategy).sort()).toEqual([...STRATEGIES].sort());
});

test.each(cases)('$strategy replay files and manifest hashes repeat on fixed data', async (fixture) => {
    const config = fixtureConfig(fixture);
    const first = await replay(config, 1);
    const second = await replay(config, 2);
    for (const field of ['config_sha256', 'ledger_sha256', 'requests_sha256', 'decisions_sha256']) {
        expect(first.manifest[field]).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(first.manifest.summary.fills).toBeGreaterThan(0);
    expect(first.manifest.summary.order_requests).toBeGreaterThan(0);
    expect(first.manifest.summary.decisions).toBeGreaterThan(0);
    compareFolders(path.dirname(first.dir), path.dirname(second.dir));
});

test.each([['Date.now()', () => Date.now()], ['Math.random()', () => Math.random()]])(
    'the comparison catches a strategy that reads %s during a run', async (_, readAmbient) => {
        const onDailyBar = TsmomStrategy.prototype.onDailyBar;
        jest.spyOn(TsmomStrategy.prototype, 'onDailyBar').mockImplementation(async function (bar) {
            this.onDecision({strategy: 'tsmom', sampled: readAmbient()});
            return onDailyBar.call(this, bar);
        });
        const config = fixtureConfig(cases.find(c => c.strategy === 'tsmom'));
        const first = await replay(config, 1);
        const second = await replay(config, 2);
        expect(() => compareFolders(first.dir, second.dir)).toThrow(/decisions\.json differs at byte/);
    },
);

function walkConfig() {
    // Reuse the hand-built bracket once per month. Sparse bars keep a real rolling walk-forward cheap.
    const s = scenario();
    const bars = [];
    for (const month of [0, 1, 2]) {
        const start = Date.UTC(2024, month, 1, 8);
        bars.push(warmupSentinel(start));
        const shift = start - s.replayFrom;
        bars.push(...s.bars.map(b => ({...b, time: b.time + shift})));
    }
    bars.sort((a, b) => a.time - b.time);
    const data = ws.folder('walk-data');
    const configFile = path.join(data, 'walk.json');
    fs.writeFileSync(configFile, JSON.stringify({
        family: 'determinism', mode: 'rolling', from: '2024-01-01', to: '2024-04-02',
        trainMonths: 1, testMonths: 1, candidates: [{}], selection: 'expectancy_r', minTrainTrades: 1,
        base: {instrument: 'BTC-PERPETUAL', data: {manifest: writeStore(data, bars)}, timeframes: TIMEFRAMES,
            broker: {slippageTicks: 2, makerFee: 0.0001, takerFee: 0.0003}, startingEquityBTC: 1,
            contextRules: 'legacy', ...ZONE_LINE_EXITS},
    }));
    return configFile;
}

async function walk(configFile, pass) {
    const root = ws.folder('walk');
    const settings = {trial: trial(root), runFromConfig: run, print: quiet};
    const dir = path.join(root, 'wf');
    const costs = path.join(dir, 'costs2x', 'double');
    const scoreOut = path.join(dir, 'scores');
    const log = path.join(root, 'walk.log');
    return withAmbient(pass, async () => {
        const lines = [];
        const print = (line) => {
            if (line.startsWith('[walkforward] fold ')) lines.push(line);
        };
        const captureHalt = (line) => {
            if (typeof line === 'string' && line.includes('RISK LIMIT')) lines.push(line);
        };
        for (const method of ['log', 'warn', 'error']) console[method].mockImplementation(captureHalt);
        const code = await walkforward.main([configFile, '--out', root, '--id', 'wf'], {...settings, print});
        for (const method of ['log', 'warn', 'error']) console[method].mockImplementation(quiet);
        expect(code).toBe(0);
        fs.writeFileSync(log, lines.join('\n') + '\n');
        expect(readJson(dir, 'folds.json')).toMatchObject([{selected: 'c01'}, {selected: 'c01'}]);
        expect(await doubledCosts.main([dir, '--id', 'double', '--writer', 'w'], settings)).toBe(0);
        expect(stitchedScore.main([dir, '--costs2x', costs, '--log', log, '--id', 'score', '--writer', 'w',
            '--out', scoreOut], quiet, {trialsDir: settings.trial.trialsDir, reference: null})).toBe(1);
        return dir;
    });
}

test('walk-forward, doubled costs and stitched score repeat through the production commands', async () => {
    const config = walkConfig();
    const first = await walk(config, 1);
    const second = await walk(config, 2);
    const score = readJson(first, 'scores/score/score.json');
    expect(Number.isFinite(score.score)).toBe(true);
    expect(Number.isFinite(score.costs_doubled.score)).toBe(true);
    expect(score.checks.filter(c => !c.ok)).toEqual([]);
    expect(readJson(first, 'metrics.json').out_of_sample.sample.trades).toBeGreaterThan(1);
    compareFolders(path.dirname(first), path.dirname(second));
});

test('only random-entry figures change when the baseline master seed changes', async () => {
    const s = scenario();
    const config = fixtureConfig({strategy: 'zones', from: s.replayFrom, to: s.end,
        bars: [warmupSentinel(s.replayFrom), ...s.bars],
        params: {timeframes: TIMEFRAMES, contextRules: 'legacy', ...ZONE_LINE_EXITS}});
    const baseline = async (pass, seed) => {
        const {dir} = await replay(config, pass);
        return withAmbient(pass, () => {
            const result = computeBaselines(dir, {seed, seeds: 64});
            expect(result.random_entry_applies).toBe(true);
            writeBaselines(dir, result);
            return dir;
        });
    };
    const first = await baseline(1, 17);
    const second = await baseline(2, 17);
    compareFolders(path.dirname(first), path.dirname(second));

    const changed = await baseline(2, 23);
    const seeded = ['random_entry', 'random_entry_entry_cost_bound'];
    const before = readJson(first, 'baselines.json');
    const after = readJson(changed, 'baselines.json');
    for (const field of seeded) {
        expect(before[field].master_seed).toBe(17);
        expect(after[field].master_seed).toBe(23);
        expect(after[field].expectancy_r.distribution).not.toEqual(before[field].expectancy_r.distribution);
        delete before[field];
        delete after[field];
    }
    compareBytes('unseeded baselines.json fields', Buffer.from(JSON.stringify(before)),
        Buffer.from(JSON.stringify(after)));
    const unseededReport = (dir) => {
        const report = fs.readFileSync(path.join(dir, 'report.md'), 'utf8');
        const start = report.indexOf('\n## Random entry\n');
        const end = report.indexOf('\n## Buy and hold', start);
        expect(start).toBeGreaterThan(0);
        expect(end).toBeGreaterThan(start);
        return Buffer.from(report.slice(0, start) + report.slice(end));
    };
    compareBytes('unseeded report.md sections', unseededReport(first), unseededReport(changed));
    for (const file of artifactFiles(first).filter(file => file !== 'baselines.json' && file !== 'report.md')) {
        compareBytes(file, readArtifact(first, file), readArtifact(changed, file));
    }
});
