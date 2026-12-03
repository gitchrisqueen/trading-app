/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Tests for the report command and the decision record (issue #58). The data is the synthetic scenario of the
 * backtest tests, written to a temporary folder in the bar store's format. No network, no exchange.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {normaliseConfig, runFromConfig} = require('../scripts/backtest/run');
const {main, parseArgs} = require('../scripts/backtest/report');
const {generateReport, resolveSpec, takerFeeRate} = require('../src/backtest/report');
const {runBacktest} = require('../src/backtest/runner');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {CSV_HEADER} = require('../src/backtest/barstore');
const {scenario, scenarioStore, warmupSentinel, TIMEFRAMES, INSTRUMENT} = require('./fixtures/backtest-scenario');
const TradingLogic = require('../src/tradinglogic');
const {makeLogic, useFixedClock, LTF, ITF, ZONE_LINE_EXITS} = require('./fixtures/harness');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');
const f = require('./fixtures/candles');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

let dir;
let manifestPath;
let s;
let counter = 0;

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backtest-report-'));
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
    return normaliseConfig(Object.assign({
        instrument: INSTRUMENT,
        data: {manifest: manifestPath},
        from: new Date(s.replayFrom).toISOString(),
        to: new Date(s.end).toISOString(),
        timeframes: TIMEFRAMES,
        broker: {fillRule: 'trade_through', slippageTicks: 2},
        startingEquityBTC: 1,
        // The scenario was built under the pre-T22 context rules (a sell bracket follows the exit)
        contextRules: 'legacy',
    }, ZONE_LINE_EXITS, extra));
}

// Each run is a trial (docs/eval-trials.md); the ledger goes to a temporary folder, and the run does not build its
// own report, because these tests build the report themselves.
async function makeRun(extra, runId) {
    const trial = {family: 'report-test', purpose: 'unit test', writer: 'w', trialsDir: path.join(dir, 'trials'),
        git: {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null}};
    return runFromConfig(config(extra), {out: path.join(dir, 'runs'), runId: runId || `r${++counter}`, trial: trial,
        report: false});
}

describe('the decision record', () => {
    test('a run writes decisions.json with the facts the engine had when it queued each bracket', async () => {
        const {dir: runDir, manifest} = await makeRun();
        const decisions = JSON.parse(fs.readFileSync(path.join(runDir, 'decisions.json'), 'utf8'));
        expect(manifest.summary.decisions).toBe(decisions.length);
        // T19: the stop is the demand distal line 99.5 (the lowest wick), so the risk is 1.5 and the reward-to-risk
        // is 6 / 1.5 = 4. T21: the entry (demand) zone is scored: freshness 3 (no visit), time 2 (a 2-candle base),
        // strength 1 (its 3-candle leg-out spans 2.01, the ATR at the last base bar is 1.376, 1.46 times: at least 1.0
        // and under 1.5), profit zone 3 (reward 6 over risk 1.5 is 4, to the supply). Total 3 + 1 + 2 + 3 = 9.
        expect(decisions[0]).toMatchObject({
            uid: 'S:99.5|E:101|T:107|1704853980|1704854460', direction: 'buy', zone: 'demand', role: 'LTF',
            timeframe: 1, curve: 'EQUAL', trend: 'SIDEWAYS', rewardRisk: 4, oddsEnhancerScore: 9,
            oddsEnhancer: {freshness: 3, strength: 1, time: 2, profitZone: 3},
        });
        expect(decisions.map(d => d.direction)).toEqual(expect.arrayContaining(['buy', 'sell']));
        expect(manifest.decisions).toMatch(/decisions\.json/);
    });

    test('recording decisions changes no trading decision: same ledger and requests without the callback', async () => {
        const run = async (withCallback) => {
            const c = new HistoricalDataConnector({instrument: INSTRUMENT,
                timeframes: [TIMEFRAMES.HTF, TIMEFRAMES.ITF, TIMEFRAMES.LTF], replayFrom: s.replayFrom,
                store: scenarioStore().store});
            return runBacktest({connector: c, timeframes: TIMEFRAMES,
                engineFactory: (cn, hooks) => new TradingLogic(cn, false, {clock: cn.clock, params: ZONE_LINE_EXITS,
                    onDecision: withCallback ? hooks.onDecision : undefined})});
        };
        const a = await run(true);
        const b = await run(false);
        expect(a.decisions.length).toBeGreaterThan(0);
        expect(b.decisions).toEqual([]);
        expect(b.ledgerHash).toBe(a.ledgerHash);
        expect(b.requests).toEqual(a.requests);
    });
});

describe('TradingLogic onDecision', () => {
    beforeEach(useFixedClock);
    afterEach(() => jest.useRealTimers());

    function ready() {
        const {tl} = makeLogic({bars: {[LTF]: f.TRADE, [ITF]: f.TRADE}, price: f.TRADE_PRICE,
            logic: {params: ZONE_LINE_EXITS}});
        tl.assessTimeFrame(LTF);
        tl.assessTimeFrame(ITF);
        tl.curve = tl.curvePlacements.EQUAL;
        tl.trend = tl.trends.UP;
        tl.htfReward = 3;
        tl.htfRisk = 1;
        return tl;
    }

    test('is called once per queued bracket, with its facts; a bracket already in the queue is not repeated', () => {
        const tl = ready();
        const seen = [];
        tl.onDecision = (d) => seen.push(d);
        tl.determineTrades();
        tl.determineTrades();
        expect(seen).toHaveLength(1);
        // T19: stop 88, the lowest wick of the demand base and its first leg-out candle. T21: the entry zone is scored:
        // freshness 3, time 1 (a 4-candle base), strength 2 (leg-out 91 to 106 is 15, the ATR at bar 10 is
        // 88 / 11 = 8, 1.875 times), profit zone 3 (reward 28 over risk 4 is 7). Total 3 + 2 + 1 + 3 = 9.
        expect(seen[0]).toMatchObject({uid: 'S:88|E:92|T:120|1700000160|1700000460', direction: 'buy',
            zone: 'demand', role: 'LTF', curve: 'EQUAL', trend: 'UP', oddsEnhancerScore: 9,
            oddsEnhancer: {freshness: 3, strength: 2, time: 1, profitZone: 3}});
        expect(seen[0].time).toBe(tl.clock.now());
    });

    test('changes nothing the engine does: the same queue with and without a callback', () => {
        const plain = ready();
        plain.determineTrades();
        const watched = ready();
        watched.onDecision = () => {};
        watched.determineTrades();
        expect([...watched.getQueuedOrders().keys()]).toEqual([...plain.getQueuedOrders().keys()]);
        expect(JSON.stringify([...watched.getQueuedOrders().values()]))
            .toBe(JSON.stringify([...plain.getQueuedOrders().values()]));
    });

    test('a callback that throws is logged and ignored: the bracket is still queued', () => {
        const tl = ready();
        tl.onDecision = () => {
            throw new Error('boom');
        };
        const log = jest.spyOn(tl, 'log').mockImplementation(() => {});
        tl.determineTrades();
        expect(tl.getQueuedOrders().size).toBe(1);
        expect(log).toHaveBeenCalledWith('onDecision callback failed', expect.any(Error));
    });

    test('the constructor takes a function or nothing', () => {
        const connector = new FakeDataConnector();
        expect(() => new TradingLogic(connector, false, {onDecision: 'x'})).toThrow(/onDecision must be a function/);
        expect(new TradingLogic(connector, false, {}).onDecision).toBeNull();
        const fn = () => {};
        expect(new TradingLogic(connector, false, {onDecision: fn}).onDecision).toBe(fn);
    });
});

describe('report on a real run', () => {
    test('writes tradelog.csv, metrics.json and report.md and builds one trade from the scenario', async () => {
        const {dir: runDir} = await makeRun();
        const out = generateReport(runDir, {seed: 3, bootstrapReps: 200});
        expect(out.trades).toHaveLength(1);
        const t = out.trades[0];
        // Entry 101, stop 99.5 (T19: the demand base's lowest wick), target 107, inverse. The size is 30 USD (sized
        // from the stop by T18, see backtest.runner.unit.test.js), so planned risk is 30 * (1/99.5 - 1/101) =
        // 0.0044778 BTC. Gross, risk and fees all scale with the size, so R = net / risk = 3.700: gross per USD
        // (1/101 - 1/107) = 0.00055520 BTC, fees per USD 0.0000014851 + 0.0000014019, risk per USD 0.00014926.
        // In price the risk is 1.5: the low 100.5 is -0.5 / 1.5 = -1/3 R and the high 107 is 6 / 1.5 = 4 R
        expect(t).toMatchObject({side: 'long', exit_reason: 'target', planned_entry: 101, planned_stop: 99.5,
            planned_target: 107, zone: 'demand', oe_score: 9, curve: 'EQUAL', trend: 'SIDEWAYS',
            settlement_currency: 'BTC', open_at_end: false});
        expect(t.mae_r).toBeCloseTo(-1 / 3, 12);
        expect(t.mfe_r).toBeCloseTo(4, 12);
        expect(t.risk_ccy).toBeCloseTo(30 * (1 / 99.5 - 1 / 101), 12);
        expect(t.r_multiple).toBeCloseTo((10 * (1 / 101 - 1 / 107) - 0.00001485148514851485 -
            0.000014018691588785045) / (10 * (1 / 99.5 - 1 / 101)), 8);
        // The sell bracket queued after the exit finds price in its supply zone: a missed limit entry under the spec
        // rules (#179), so nothing rests at the end (before #179 it went out as a stop-market entry and never filled)
        expect(out.unfilled).toHaveLength(0);

        const csv = fs.readFileSync(path.join(runDir, 'tradelog.csv'), 'utf8').trimEnd().split('\n');
        expect(csv).toHaveLength(2);
        const metrics = JSON.parse(fs.readFileSync(path.join(runDir, 'metrics.json'), 'utf8'));
        expect(metrics.sample).toMatchObject({trades: 1, seed: 3, bootstrap_reps: 200});
        expect(metrics.exclusions.never_filled_brackets).toBe(0);
        expect(metrics.unfilled_brackets).toHaveLength(0);
        expect(metrics.caveats.join(' ')).toMatch(/Funding was not modelled/);
        // a replay of 5 minutes is not turned into a monthly rate
        expect(metrics.trades_per_month.value).toBeNull();
        expect(metrics.trades_per_month.reason).toMatch(/shorter than one month/);
        const report = fs.readFileSync(path.join(runDir, 'report.md'), 'utf8');
        const manifest = JSON.parse(fs.readFileSync(path.join(runDir, 'manifest.json'), 'utf8'));
        for (const text of [manifest.config_sha256, manifest.ledger_sha256, manifest.data.manifest_sha256,
            manifest.config.from, manifest.config.to, 'Funding modelled | NO', 'slippageTicks', 'Very small sample',
            'Entries that never filled', 'Seed', 'Exits: target 1']) {
            expect(report.toLowerCase()).toContain(text.toLowerCase());
        }
        expect(out.summary).toMatch(/1 trades?, expectancy 3\.700 R \(n = 1;/); // T19: risk 1.5, see above
    });

    test('the same run and seed give byte-identical files', async () => {
        const {dir: runDir} = await makeRun();
        generateReport(runDir, {seed: 5, bootstrapReps: 200});
        const first = ['tradelog.csv', 'metrics.json', 'report.md'].map(n => fs.readFileSync(path.join(runDir, n)));
        generateReport(runDir, {seed: 5, bootstrapReps: 200});
        const second = ['tradelog.csv', 'metrics.json', 'report.md'].map(n => fs.readFileSync(path.join(runDir, n)));
        expect(second).toEqual(first);
    });

    test('a ledger that no longer matches the manifest is refused', async () => {
        const {dir: runDir} = await makeRun();
        const file = path.join(runDir, 'ledger.json');
        const ledger = JSON.parse(fs.readFileSync(file, 'utf8'));
        ledger[1].price = 999;
        fs.writeFileSync(file, JSON.stringify(ledger));
        expect(() => generateReport(runDir)).toThrow(/does not match the manifest/);
    });

    test('an edited order record or decision record is refused, naming the file', async () => {
        const {dir: runDir} = await makeRun();
        const requestsFile = path.join(runDir, 'requests.json');
        const original = fs.readFileSync(requestsFile, 'utf8');
        const requests = JSON.parse(original);
        requests[0].args[3] = 150;
        fs.writeFileSync(requestsFile, JSON.stringify(requests));
        expect(() => generateReport(runDir)).toThrow(/requests\.json does not match the manifest/);
        fs.writeFileSync(requestsFile, original);
        const decisionsFile = path.join(runDir, 'decisions.json');
        const decisions = JSON.parse(fs.readFileSync(decisionsFile, 'utf8'));
        decisions[0].zone = 'supply';
        fs.writeFileSync(decisionsFile, JSON.stringify(decisions));
        expect(() => generateReport(runDir)).toThrow(/decisions\.json does not match the manifest/);
    });

    test('a run whose manifest has no request or decision hash is read with a loud caveat', async () => {
        const {dir: runDir} = await makeRun();
        const file = path.join(runDir, 'manifest.json');
        const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(manifest.requests_sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(manifest.decisions_sha256).toMatch(/^[0-9a-f]{64}$/);
        delete manifest.requests_sha256;
        delete manifest.decisions_sha256;
        fs.writeFileSync(file, JSON.stringify(manifest));
        const text = generateReport(runDir).markdown;
        expect(text).toMatch(/requests\.json has no sha256 in the manifest/);
        expect(text).toMatch(/decisions\.json has no sha256 in the manifest/);
    });

    test('a folder that is not a finished run is refused with the file named', async () => {
        const empty = fs.mkdtempSync(path.join(dir, 'empty-'));
        expect(() => generateReport(empty)).toThrow(/Cannot read the run manifest \(manifest.json\)/);
        fs.writeFileSync(path.join(empty, 'manifest.json'), '{}');
        expect(() => generateReport(empty)).toThrow(/not a finished run/);
    });

    test('a run from before the decision record still reports, with the gap stated', async () => {
        const {dir: runDir} = await makeRun();
        fs.rmSync(path.join(runDir, 'decisions.json'));
        const out = generateReport(runDir);
        expect(out.trades[0].decision_recorded).toBe(false);
        expect(out.trades[0].zone).toBeNull();
        const metrics = JSON.parse(fs.readFileSync(path.join(runDir, 'metrics.json'), 'utf8'));
        expect(metrics.caveats.join(' ')).toMatch(/no decisions\.json/);
    });

    test('unreadable bars leave excursions empty and say so; the report goes on', async () => {
        const {dir: runDir} = await makeRun();
        const out = generateReport(runDir, {loadHistory: () => {
            throw new Error('disk gone');
        }});
        expect(out.trades[0].mae_r).toBeNull();
        const metrics = JSON.parse(fs.readFileSync(path.join(runDir, 'metrics.json'), 'utf8'));
        expect(metrics.caveats.join(' ')).toMatch(/could not be read again \(disk gone\)/);
        const empty = generateReport(runDir, {loadHistory: () => ({length: 0})});
        expect(empty.trades[0].mae_r).toBeNull();
        expect(JSON.parse(fs.readFileSync(path.join(runDir, 'metrics.json'), 'utf8')).caveats.join(' '))
            .toMatch(/holds no 1-minute bars/);
    });

    test('a trade still open at the end is marked at the last close and reported as such', async () => {
        // Stop the replay one bar before the target bar: the entry has filled and nothing has closed it
        const cut = s.end - 60000;
        const {dir: runDir} = await makeRun({to: new Date(cut).toISOString()});
        const out = generateReport(runDir);
        const open = out.trades.find(t => t.open_at_end);
        expect(open).toMatchObject({exit_reason: 'end_of_run', side: 'long'});
        expect(open.r_multiple).not.toBeNull();
        expect(out.metrics.exclusions.open_at_end_of_run).toBe(1);
        expect(out.markdown).toMatch(/marked at the last replayed close/);
    });

    test('a result with a moved cost setting is reported with that setting', async () => {
        const {dir: runDir} = await makeRun({broker: {fillRule: 'trade_through', takerFee: 0.001, makerFee: 0}});
        const out = generateReport(runDir);
        expect(out.markdown).toContain('"takerFee":0.001');
        expect(out.trades[0].fees_ccy).toBe(0);
    });

    test('manifest caveats, data gaps and a dirty tree are carried into the report', async () => {
        const {dir: runDir} = await makeRun();
        const file = path.join(runDir, 'manifest.json');
        const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
        manifest.caveats = ['A caveat the manifest carries'];
        manifest.data.manifest_gaps = 2;
        manifest.git = {commit: null, dirty: true};
        manifest.summary.closes_already_pending = 3;
        fs.writeFileSync(file, JSON.stringify(manifest));
        const text = generateReport(runDir).markdown;
        expect(text).toMatch(/A caveat the manifest carries/);
        expect(text).toMatch(/records 2 gap/);
        expect(text).toMatch(/modified tracked files/);
        expect(text).toMatch(/3 time\(s\)/);
        expect(text).toMatch(/Code commit \| unknown/);
        manifest.caveats = 'one string caveat';
        fs.writeFileSync(file, JSON.stringify(manifest));
        expect(generateReport(runDir).markdown).toMatch(/one string caveat/);
    });

    test('a changed data manifest is noticed', async () => {
        const {dir: runDir} = await makeRun();
        const file = path.join(runDir, 'manifest.json');
        const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
        manifest.data.manifest_sha256 = '0'.repeat(64);
        fs.writeFileSync(file, JSON.stringify(manifest));
        expect(generateReport(runDir).markdown).toMatch(/data manifest has changed/);
    });
});

describe('report text for the edge cases', () => {
    const base = (extra) => ({
        manifest: Object.assign({run_id: 'x', config_sha256: 'c', ledger_sha256: 'l', git: null,
            config: {instrument: 'I', venue: 'v', from: 'a', to: 'b', timeframes: {HTF: 1, ITF: 2, LTF: 3}, broker: {},
                startingEquityBTC: 1},
            data: {loaded_from: 'z', manifest_sha256: 'd'},
            summary: {bars_replayed: 0, account: {funding_modelled: true}}}, extra),
    });
    const {renderReport} = require('../src/backtest/report');
    const {computeMetrics} = require('../src/backtest/metrics');

    test('no trades: the report says no metric is defined, never a number', () => {
        const metrics = computeMetrics([], {});
        const text = renderReport(Object.assign(base(), {metrics, trades: [], unfilled: [], caveats: [],
            anomalies: []}));
        expect(text).toMatch(/\(no trades\) \| n\/a \| 0/);
        expect(text).toMatch(/Exits: none/);
    });

    test('exclusions, long unfilled lists and anomalies are all printed', () => {
        const trades = [{trade_id: 1, r_multiple: null, exit_ms: null, open_at_end: false,
            r_null_reason: 'planned risk is zero or not finite', exit_reason: null}];
        const metrics = computeMetrics(trades, {});
        const unfilled = Array.from({length: 22}, (_, i) => ({placed_time: `t${i}`, order_type: 'buy_limit',
            price: 1, reason: 'why'}));
        const text = renderReport(Object.assign(base(), {metrics, trades, unfilled, caveats: ['c1'],
            anomalies: [{type: 'position_flipped', time: 0}]}));
        expect(text).toMatch(/Excluded, 1: planned risk is zero/);
        expect(text).toMatch(/2 more/);
        expect(text).toMatch(/position_flipped at 1970/);
        expect(text).toMatch(/Exits: no exit 1/);
    });
});

describe('spec and fee lookup', () => {
    test('BTC-PERPETUAL resolves to an inverse BTC contract; an unknown instrument is refused', () => {
        expect(resolveSpec({venue: 'deribit', instrument: 'BTC-PERPETUAL'})).toMatchObject({inverse: true,
            settlementCurrency: 'BTC'});
        expect(() => resolveSpec({venue: 'deribit', instrument: 'ETH-PERPETUAL'})).toThrow(/does not list|not list/);
        expect(() => resolveSpec({venue: 'nowhere', instrument: 'BTC-PERPETUAL'})).toThrow(/not list/);
    });

    test('a full venue instrument and an instrument without a contract type', () => {
        const venues = (instruments) => ({deribit: {name: 'deribit', instruments}});
        const config = {venue: 'deribit', instrument: 'ETH-PERPETUAL'};
        const full = venues([{name: 'ETH-PERPETUAL', inverse: true, settlementCurrency: 'ETH', takerFee: 0.0005}]);
        expect(resolveSpec(config, full)).toMatchObject({inverse: true, settlementCurrency: 'ETH', takerFee: 0.0005});
        expect(() => resolveSpec(config, venues([{name: 'ETH-PERPETUAL'}]))).toThrow(/no contract type/);
    });

    test('the taker rate comes from the config (a number or per instrument), the spec, then the broker default', () => {
        const spec = {name: 'BTC-PERPETUAL'};
        expect(takerFeeRate({broker: {takerFee: 0.002}}, spec)).toBe(0.002);
        expect(takerFeeRate({broker: {takerFee: {'BTC-PERPETUAL': 0.003}}}, spec)).toBe(0.003);
        expect(takerFeeRate({broker: {}}, Object.assign({takerFee: 0.004}, spec))).toBe(0.004);
        expect(takerFeeRate({broker: {}}, spec)).toBe(0.00035);
    });
});

describe('the command', () => {
    test('parses a folder, a seed and a draw count; refuses anything else', () => {
        expect(parseArgs(['runs/a', '--seed', '4', '--reps', '500'])).toEqual({runDir: 'runs/a', seed: 4, reps: 500});
        expect(parseArgs(['--help'])).toEqual({help: true});
        expect(() => parseArgs(['--bogus'])).toThrow(/Unknown argument/);
        expect(() => parseArgs(['a', 'b'])).toThrow(/Only one run folder/);
        expect(() => parseArgs(['a', '--seed', 'x'])).toThrow(/--seed must be an integer/);
        expect(() => parseArgs(['a', '--reps', '5'])).toThrow(/--reps must be an integer of at least 100/);
    });

    test('prints the summary and the written files; help and a missing folder are handled', async () => {
        const {dir: runDir} = await makeRun();
        const lines = [];
        expect(main([runDir, '--seed', '2', '--reps', '100'], (m) => lines.push(m))).toBe(0);
        expect(lines[0]).toMatch(/^\[report\] r\d+: 1 trade/);
        expect(lines.join('\n')).toMatch(/warning\(s\): see report\.md/);
        expect(lines[lines.length - 1]).toMatch(/Wrote tradelog\.csv, metrics\.json and report\.md/);
        const help = [];
        expect(main(['--help'], (m) => help.push(m))).toBe(0);
        expect(help[0]).toMatch(/Usage: npm run backtest:report/);
        expect(() => main([], () => {})).toThrow(/Usage/);
    });

    test('a run with no trades prints a one-line summary', async () => {
        // Replay only the first two bars: the entry order is placed but nothing has filled yet
        const {dir: runDir} = await makeRun({to: new Date(s.replayFrom + 2 * 60000).toISOString()});
        const lines = [];
        main([runDir], (m) => lines.push(m));
        expect(lines[0]).toMatch(/no trades with an R multiple \(0 in the log\)/);
    });
});
