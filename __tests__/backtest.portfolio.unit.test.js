/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Tests for the portfolio runner (V01c, issue #96): scripts/backtest/portfolio.js, src/backtest/portfolio.js and the
 * instrument-spec run keys in scripts/backtest/run.js. The data is the synthetic scenario written to a temporary
 * folder in the bar store's format. No network, no repo data folder.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const run = require('../scripts/backtest/run');
const portfolioCmd = require('../scripts/backtest/portfolio');
const portfolio = require('../src/backtest/portfolio');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {resolveSpec} = require('../src/backtest/report');
const {CSV_HEADER} = require('../src/backtest/barstore');
const {loadLedgers} = require('../src/backtest/trials');
const {scenario, warmupSentinel, TIMEFRAMES} = require('./fixtures/backtest-scenario');
const {ZONE_LINE_EXITS} = require('./fixtures/harness');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const CLEAN_GIT = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const HOURLY = {HTF: 60, ITF: 15, LTF: 5};

// A synthetic ETH-PERPETUAL instrument.json in the fetcher's format. The fees are fixture values, not Deribit's.
const ETH_JSON = {instrument_name: 'ETH-PERPETUAL', kind: 'future', inverse: true, tick_size: 0.05,
    contract_size: 1, base_currency: 'ETH', quote_currency: 'USD', settlement_currency: 'ETH',
    maker_commission: 0.0002, taker_commission: 0.0005};

let dir;
let s;
let manifest;          // the scenario under the 15 / 5 / 1 timeframes
let hourlyManifest;    // the same bars with a warm-up sentinel for the hourly preset
let badManifest;       // a manifest whose file hash is wrong: the leg fails while loading, after its trial started
let ethSpec;
let linearSpec;
let n = 0;

function writeData(name, bars, hashOverride) {
    const csv = [CSV_HEADER].concat(bars.map(b => [b.time, b.open, b.high, b.low, b.close, b.volume].join(',')))
        .join('\n') + '\n';
    fs.writeFileSync(path.join(dir, `${name}.csv`), csv);
    const file = path.join(dir, `${name}.manifest.json`);
    fs.writeFileSync(file, JSON.stringify({resolution: '1', files: {[`${name}.csv`]: {rows: bars.length,
        sha256: hashOverride || sha256(csv), from_ms: bars[0].time, to_ms: bars[bars.length - 1].time}}}));
    return file;
}

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backtest-portfolio-'));
    s = scenario();
    manifest = writeData('scenario', [warmupSentinel(s.replayFrom)].concat(s.bars));
    hourlyManifest = writeData('hourly', [warmupSentinel(s.replayFrom, HOURLY)].concat(s.bars));
    badManifest = writeData('bad', [warmupSentinel(s.replayFrom)].concat(s.bars), 'f'.repeat(64));
    ethSpec = path.join(dir, 'eth-instrument.json');
    fs.writeFileSync(ethSpec, JSON.stringify(ETH_JSON));
    linearSpec = path.join(dir, 'linear-instrument.json');
    fs.writeFileSync(linearSpec, JSON.stringify({instrument_name: 'SOL_USDC-PERPETUAL', kind: 'future',
        inverse: false, tick_size: 0.01, contract_size: 0.1, base_currency: 'SOL', quote_currency: 'USDC',
        settlement_currency: 'USDC', maker_commission: 0, taker_commission: 0.0005}));
});

afterAll(() => {
    fs.rmSync(dir, {recursive: true, force: true});
});

/** A fresh ledger and output folder for one test. */
function sandbox() {
    n += 1;
    const base = path.join(dir, `case-${n}`);
    return {out: path.join(base, 'runs'), trialsDir: path.join(base, 'trials'),
        trial: {writer: 'w', trialsDir: path.join(base, 'trials'), git: CLEAN_GIT, reference: null}};
}

/** The run settings shared by the scenario legs (the run-command tests use the same). */
function shared(extra = {}) {
    return Object.assign({
        family: 'v01-breadth', purpose: 'unit test',
        data: {manifest: manifest},
        from: new Date(s.replayFrom).toISOString(), to: new Date(s.end).toISOString(),
        timeframes: TIMEFRAMES, broker: {fillRule: 'trade_through', slippageTicks: 2}, contextRules: 'legacy',
    }, ZONE_LINE_EXITS, extra);
}

const ETH_LEG = Object.freeze({instrument: 'ETH-PERPETUAL', instrumentSpec: null, startingEquity: 2,
    broker: {fillRule: 'trade_through', slippageTicks: 2, fundingRate8h: 0.0008}});
const ethLeg = (extra = {}) => Object.assign({}, ETH_LEG, {instrumentSpec: ethSpec}, extra);
const btcLeg = (extra = {}) => Object.assign({instrument: 'BTC-PERPETUAL'}, extra);

function portfolioConfig(legs, extra = {}) {
    return shared(Object.assign({portfolio: {id: 'pf', legs: legs}}, extra));
}

function records(trialsDir) {
    const file = path.join(trialsDir, 'w.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
}

const quiet = {metricsOptions: {bootstrapReps: 200}};

describe('default off: a config without the new keys is exactly as on master', () => {
    // Recorded on origin/master 54363d7 without this change (first on db4bb88; T21 then added keys), from the
    // trialInput of normaliseConfig({data, from: '2024-01-01', to: '2024-02-01', timeframes}): the param hash
    // ignores the manifest path, the config hash does not.
    const PINNED = {
        daily: {config: '38182ad2d4d4d2169d00a30453e216a93662dcbb96f5375824974b0b36b0ca00',
            param: '383fcc92c8b9249c431c5d34061684007be0275a532dfa6bb05cf633c5cb2558'},
        hourly: {config: 'c81255cbd14aa62de1cdbe981edd6b5e4ced638bf5db6e55364c4de1911af8d5',
            param: '8f5491fbdaabfcdb60b44a700b47095b003c5494775a3da30478fffd63ef9e8c'},
    };

    test.each(['daily', 'hourly'])('%s: config hash and param hash are unchanged', async (preset) => {
        const raw = {from: '2024-01-01', to: '2024-02-01', timeframes: preset};
        const cfg = run.normaliseConfig(Object.assign({data: {manifest: 'data/deribit/BTC-PERPETUAL/1/manifest.json'}},
            raw));
        expect(cfg).not.toHaveProperty('instrumentSpec');
        expect(cfg).not.toHaveProperty('startingEquity');
        expect(sha256(JSON.stringify(cfg))).toBe(PINNED[preset].config);
        // The param hash is in the started record, written before the replay (which then fails: no bars)
        const box = sandbox();
        const empty = path.join(dir, `empty-${preset}.json`);
        fs.writeFileSync(empty, JSON.stringify({resolution: '1', files: {}}));
        await expect(run.runFromConfig(run.normaliseConfig(Object.assign({data: {manifest: empty}}, raw)),
            {out: box.out, runId: 'r', trial: Object.assign({family: 'f', purpose: 'p'}, box.trial)})).rejects
            .toThrow();
        const started = records(box.trialsDir)[0];
        expect(started.param_hash).toBe(PINNED[preset].param);
        expect(started.costs).not.toHaveProperty('startingEquity');
        expect(started.costs.startingEquityBTC).toBe(1);
    });

    test('the single-run command still refuses a portfolio key', async () => {
        const file = path.join(dir, 'single-with-portfolio.json');
        fs.writeFileSync(file, JSON.stringify(portfolioConfig([btcLeg()])));
        await expect(run.main(['--config', file, '--quiet'], {trial: sandbox().trial}))
            .rejects.toThrow('Unknown config key portfolio');
    });
});

describe('run config: instrumentSpec and startingEquity', () => {
    const base = {data: {manifest: 'm'}, from: '2024-01-01', to: '2024-02-01', instrument: 'ETH-PERPETUAL'};

    test('a spec from instrument.json is loaded into the config; the deposit is in the settlement currency', () => {
        const cfg = run.normaliseConfig(Object.assign({instrumentSpec: ethSpec, startingEquity: 3}, base));
        expect(cfg.instrumentSpec).toEqual({name: 'ETH-PERPETUAL', kind: 'future', inverse: true, tickSize: 0.05,
            contractSize: 1, baseCurrency: 'ETH', quoteCurrency: 'USD', settlementCurrency: 'ETH', makerFee: 0.0002,
            takerFee: 0.0005});
        expect(cfg.startingEquity).toBe(3);
        expect(cfg).not.toHaveProperty('startingEquityBTC');
        // Normalising a normalised config gives it back (the spec object is accepted as well as a path)
        expect(run.normaliseConfig(cfg)).toEqual(cfg);
        expect(run.normaliseConfig(Object.assign({instrumentSpec: ethSpec}, base)).startingEquity).toBe(1);
        const costs = run.resolveCosts(cfg);
        expect(costs.startingEquity).toBe(3);
        expect(costs.settlementCurrency).toBe('ETH');
        expect(costs.instrument_spec).toEqual(cfg.instrumentSpec);
    });

    test.each([
        [{startingEquity: 1}, /startingEquity needs instrumentSpec/],
        [{instrumentSpec: 'ETH', startingEquityBTC: 1}, /not startingEquityBTC/],
        [{instrumentSpec: 'SPEC', instrument: 'BTC-PERPETUAL'}, /is for ETH-PERPETUAL, not BTC-PERPETUAL/],
        [{instrumentSpec: 'LINEAR', instrument: 'SOL_USDC-PERPETUAL'}, /is linear/],
        [{instrumentSpec: 'SPEC', startingEquity: 0}, /startingEquity must be above 0/],
        [{instrumentSpec: 'SPEC', sizingMode: 'legacy'}, /sizingMode legacy sizes from the BTC account/],
        [{instrumentSpec: 'SPEC', portfolio: {}}, /Unknown config key portfolio/],
        [{instrumentSpec: {name: 'ETH-PERPETUAL'}}, /instrument spec Config instrumentSpec/],
    ])('refused: %j', (extra, message) => {
        const map = {SPEC: ethSpec, LINEAR: linearSpec, ETH: ethSpec};
        const cfg = Object.assign({}, base, extra);
        if (typeof cfg.instrumentSpec === 'string') cfg.instrumentSpec = map[cfg.instrumentSpec];
        expect(() => run.normaliseConfig(cfg)).toThrow(message);
    });

    test('the connector takes the spec for an instrument the venue does not list, and checks it', () => {
        const spec = run.normaliseConfig(Object.assign({instrumentSpec: ethSpec}, base)).instrumentSpec;
        const store = {length: 0, time: [], meta: {files: [], manifestGaps: 0}};
        const opts = {instrument: 'ETH-PERPETUAL', timeframes: [1], replayFrom: s.replayFrom, store: store};
        expect(() => new HistoricalDataConnector(opts)).toThrow(/ETH-PERPETUAL is not listed/);
        const c = new HistoricalDataConnector(Object.assign({instrumentSpec: spec, broker: {deposits: {ETH: 1}}},
            opts));
        expect(c.getInstrumentSpec('ETH-PERPETUAL').settlementCurrency).toBe('ETH');
        expect(c.getAccountTotal('ETH')).toBe(1);
        expect(() => new HistoricalDataConnector(Object.assign({instrumentSpec: spec}, opts,
            {instrument: 'BTC-PERPETUAL'}))).toThrow(/instrumentSpec is for ETH-PERPETUAL/);
        const lin = Object.assign({}, spec, {name: 'SOL_USDC-PERPETUAL', inverse: false, baseCurrency: 'SOL',
            quoteCurrency: 'USDC', settlementCurrency: 'USDC'});
        expect(() => new HistoricalDataConnector(Object.assign({}, opts, {instrument: 'SOL_USDC-PERPETUAL',
            instrumentSpec: lin}))).toThrow(/linear contract/);
    });

    test('the report reads the contract type from the config spec', () => {
        const cfg = run.normaliseConfig(Object.assign({instrumentSpec: ethSpec}, base));
        expect(resolveSpec(cfg)).toEqual({name: 'ETH-PERPETUAL', inverse: true, settlementCurrency: 'ETH',
            takerFee: 0.0005});
        expect(() => resolveSpec(Object.assign({}, cfg, {instrumentSpec: undefined}))).toThrow(/does not list/);
    });
});

describe('planLegs and run ids', () => {
    test('legs inherit the shared settings, a leg key replaces the shared one, the order is the config order', () => {
        const plan = portfolio.planLegs({family: 'f', purpose: 'p', from: 'a', broker: {x: 1},
            portfolio: {id: 'pid', legs: [{instrument: 'A'}, {instrument: 'B', broker: {y: 2}}]}});
        expect(plan.id).toBe('pid');
        expect(plan.legs.map(l => l.raw)).toEqual([{from: 'a', broker: {x: 1}, instrument: 'A'},
            {from: 'a', broker: {y: 2}, instrument: 'B'}]);
        expect(portfolio.planLegs({portfolio: {id: 'pid', legs: [{}]}}, {id: 'other'}).id).toBe('other');
    });

    test.each([
        [null, /must be a JSON object/],
        [{}, /needs a portfolio object/],
        [{portfolio: {id: 'p', legs: [], extra: 1}}, /Unknown portfolio key extra/],
        [{portfolio: {id: '.p', legs: [{}]}}, /Portfolio id/],
        [{portfolio: {id: 'p', legs: []}}, /non-empty array/],
        [{portfolio: {id: 'p', legs: new Array(100).fill({})}}, /at most 99 legs/],
        [{portfolio: {id: 'p', legs: [1]}}, /Leg 1 must be an object/],
        [{portfolio: {id: 'p', legs: [{family: 'x'}]}}, /family belongs to the portfolio/],
    ])('refused: %j', (raw, message) => {
        expect(() => portfolio.planLegs(raw)).toThrow(message);
    });

    test('run ids are fixed: id, leg number, instrument, preset', () => {
        const daily = run.normaliseConfig({data: {manifest: 'm'}, from: '2024-01-01', to: '2024-02-01'});
        const hourly = Object.assign({}, daily, {timeframes: {HTF: 60, ITF: 15, LTF: 5}});
        expect(portfolio.legRunId('pf', 0, daily)).toBe('pf-01-BTC-PERPETUAL-daily');
        expect(portfolio.legRunId('pf', 10, hourly)).toBe('pf-11-BTC-PERPETUAL-hourly');
        expect(portfolio.presetName({timeframes: TIMEFRAMES})).toBe('custom');
        expect(portfolio.presetName({strategy: 'tsmom'})).toBe('tsmom');
        expect(portfolio.presetName({strategy: 'carry'})).toBe('carry');
        expect(portfolio.pooledRunId('pf')).toBe('pf-pooled');
    });
});

describe('every leg is checked before the first replay', () => {
    test.each([
        // The weekly and monthly presets run since #155; above one day only 1W and 1M are supplied
        ['2W', {timeframes: {HTF: '2W', ITF: '1D', LTF: 60}}, /Leg 2: Timeframe set .*HTF: 2W bars are not supplied/],
        ['3M', {timeframes: {HTF: '3M', ITF: '1W', LTF: '1D'}}, /Leg 2: Timeframe set .*HTF: 3M bars are not supplied/],
    ])('a %s HTF is refused, naming the missing bars, and nothing is written', async (_, extra, message) => {
        const box = sandbox();
        await expect(portfolioCmd.runPortfolio(portfolioConfig([btcLeg(), btcLeg(extra)]),
            Object.assign({out: box.out, trial: box.trial}, quiet))).rejects.toThrow(message);
        expect(fs.existsSync(box.trialsDir)).toBe(false);
        expect(fs.existsSync(box.out)).toBe(false);
    });

    test.each([
        ['a range into the holdout', btcLeg({to: '2026-01-01'}), /leg 3 .*holdout/i],
        ['an instrument the venue does not list, with no spec', {instrument: 'ETH-PERPETUAL'},
            /leg 3 .*ETH-PERPETUAL is not listed for venue deribit: give instrumentSpec/],
        ['data that starts after the warm-up start', btcLeg({timeframes: 'daily'}),
            /leg 3 .*Warm-up data too short/],
        ['a missing data manifest', btcLeg({data: {manifest: path.join('nowhere', 'manifest.json')}}),
            /leg 3 .*ENOENT/],
    ])('a bad leg 3 (%s) stops the portfolio before legs 1 and 2 are run', async (_, bad, message) => {
        const box = sandbox();
        await expect(portfolioCmd.runPortfolio(portfolioConfig([btcLeg(), ethLeg(), bad]),
            Object.assign({out: box.out, trial: box.trial}, quiet))).rejects.toThrow(message);
        expect(records(box.trialsDir)).toEqual([]);
        expect(fs.existsSync(box.out)).toBe(false);
    });

    test('a benchmark leg is checked with the benchmark\'s own warm-up', () => {
        const cfg = run.normaliseConfig({strategy: 'tsmom', data: {manifest: manifest}, from: '2023-11-01',
            to: '2023-12-01'});
        expect(() => run.checkRun(cfg, {out: sandbox().out, runId: 'b', trial: Object.assign({family: 'f'},
            sandbox().trial)})).toThrow(/Warm-up data too short/);
        expect(portfolio.legRunId('pf', 0, cfg)).toBe('pf-01-BTC-PERPETUAL-tsmom');
    });

    test('a dirty tree, a ledger that does not verify, or a used run folder stops it too', async () => {
        const dirty = sandbox();
        await expect(portfolioCmd.runPortfolio(portfolioConfig([btcLeg(), ethLeg()]), Object.assign({out: dirty.out,
            trial: Object.assign({}, dirty.trial, {git: Object.assign({}, CLEAN_GIT, {dirty: true, dirty_count: 1,
                dirty_paths: ['x.js'], dirty_sha256: 'b'.repeat(64)})})}, quiet))).rejects.toThrow(/DIRTY|change/);
        const broken = sandbox();
        fs.mkdirSync(broken.trialsDir, {recursive: true});
        fs.writeFileSync(path.join(broken.trialsDir, 'w.jsonl'), 'not json\n');
        await expect(portfolioCmd.runPortfolio(portfolioConfig([btcLeg(), ethLeg()]),
            Object.assign({out: broken.out, trial: broken.trial}, quiet))).rejects.toThrow(/does not verify/);
        const used = sandbox();
        fs.mkdirSync(path.join(used.out, 'pf-02-ETH-PERPETUAL-custom'), {recursive: true});
        await expect(portfolioCmd.runPortfolio(portfolioConfig([btcLeg(), ethLeg()]),
            Object.assign({out: used.out, trial: used.trial}, quiet))).rejects.toThrow(/leg 2 .*already exists/);
        fs.mkdirSync(path.join(used.out, 'pf-pooled'), {recursive: true});
        await expect(portfolioCmd.runPortfolio(portfolioConfig([btcLeg()]),
            Object.assign({out: used.out, trial: used.trial}, quiet))).rejects.toThrow(/pf-pooled already exists/);
        expect(records(used.trialsDir)).toEqual([]);
        await expect(portfolioCmd.runPortfolio(portfolioConfig([btcLeg({startingEquityBTC: 0})]),
            Object.assign({out: used.out, trial: used.trial}, quiet))).rejects.toThrow(/Leg 1: .*above 0/);
    });
});

describe('a portfolio run end to end: BTC and ETH on the scenario, BTC on the hourly preset', () => {
    let box;
    let result;

    beforeAll(async () => {
        box = sandbox();
        result = await portfolioCmd.runPortfolio(portfolioConfig([btcLeg(), ethLeg(),
            btcLeg({timeframes: 'hourly', data: {manifest: hourlyManifest}})]),
        Object.assign({out: box.out, trial: box.trial}, quiet));
    });

    test('each leg is its own trial, started before its replay and finished after, in config order', () => {
        const recs = records(box.trialsDir);
        expect(recs.map(r => [r.stage, r.run_id])).toEqual([
            ['started', 'pf-01-BTC-PERPETUAL-custom'], ['finished', 'pf-01-BTC-PERPETUAL-custom'],
            ['started', 'pf-02-ETH-PERPETUAL-custom'], ['finished', 'pf-02-ETH-PERPETUAL-custom'],
            ['started', 'pf-03-BTC-PERPETUAL-hourly'], ['finished', 'pf-03-BTC-PERPETUAL-hourly']]);
        const started = recs.filter(r => r.stage === 'started');
        expect(started.map(r => r.family)).toEqual(['v01-breadth', 'v01-breadth', 'v01-breadth']);
        expect(started.map(r => r.instrument)).toEqual(['BTC-PERPETUAL', 'ETH-PERPETUAL', 'BTC-PERPETUAL']);
        expect(started.map(r => r.timeframe_preset)).toEqual(['custom', 'custom', 'hourly']);
        expect(started[2].timeframes).toEqual(HOURLY);
        expect(started[1].purpose).toBe('unit test [portfolio pf, leg 2 of 3: ETH-PERPETUAL custom]');
        expect(started[1].costs.instrument_spec.name).toBe('ETH-PERPETUAL');
        expect(started[1].costs.startingEquity).toBe(2);
        expect(started[0].data.manifest_sha256).toBe(sha256(fs.readFileSync(manifest)));
        expect(started[2].data.manifest_sha256).toBe(sha256(fs.readFileSync(hourlyManifest)));
        expect(loadLedgers(box.trialsDir).ok).toBe(true);
        for (const leg of result.summary.legs) {
            expect(fs.existsSync(path.join(box.out, leg.run_id, 'manifest.json'))).toBe(true);
            expect(fs.existsSync(path.join(box.out, leg.run_id, 'report.md'))).toBe(true);
        }
    });

    test('the ETH trade: fill, fees, funding and P&L in ETH, computed by hand', () => {
        const ledger = JSON.parse(fs.readFileSync(path.join(box.out, 'pf-02-ETH-PERPETUAL-custom', 'ledger.json')));
        expect(ledger.every(e => e.currency === 'ETH')).toBe(true);
        expect(ledger[0]).toMatchObject({type: 'deposit', amount: 2, currency: 'ETH'});
        // Size: risk 1% of 2 ETH = 0.02 ETH. One USD of an inverse contract loses |1/101 - 1/99.4| ETH at the stop
        // (99.5 less 2 ticks of 0.05 slippage) plus the 0.0005 taker fee on 1/99.4 ETH: 0.02 / 0.00016440 = 121.65,
        // rounded down to whole 1-USD contracts: 121. The leverage cap (3 x about 206 USD of equity) does not bind.
        const perUsd = Math.abs(1 / 101 - 1 / 99.4) + 0.0005 / 99.4;
        expect(Math.floor(0.02 / perUsd)).toBe(121);
        const fills = ledger.filter(e => e.type === 'fill');
        expect(fills.map(f => [f.direction, f.price, f.amount, f.liquidity])).toEqual([
            ['buy', 101, 121, 'maker'], ['sell', 107, 121, 'maker']]);
        // Maker fee 0.0002 of the ETH value of the fill
        expect(fills[0].fee).toBeCloseTo(0.0002 * 121 / 101, 15);
        expect(fills[1].fee).toBeCloseTo(0.0002 * 121 / 107, 15);
        // Funding: the position is held at the open (100.5) of one bar; 0.0008 per 8 hours, a 1-minute bar is 1/480
        const funding = ledger.filter(e => e.type === 'funding');
        expect(funding).toHaveLength(1);
        expect(funding[0].amount).toBeCloseTo(-0.0008 * (121 / 100.5) / 480, 15);
        // Inverse P&L: 121 * (1/101 - 1/107) ETH
        const pnl = 121 * (1 / 101 - 1 / 107);
        expect(fills[1].realized_pnl).toBeCloseTo(pnl, 15);
        const net = pnl - 0.0002 * 121 / 101 - 0.0002 * 121 / 107 - 0.0008 * (121 / 100.5) / 480;
        const m = JSON.parse(fs.readFileSync(path.join(box.out, 'pf-02-ETH-PERPETUAL-custom', 'manifest.json')));
        expect(m.summary.account.accounts.ETH.equity).toBeCloseTo(2 + net, 15);
        expect(m.summary.account.accounts).not.toHaveProperty('BTC');
        // The trade log, metrics and report accept the ETH account: R = net P&L / (121 * |1/101 - 1/99.5|)
        const csv = fs.readFileSync(path.join(box.out, 'pf-02-ETH-PERPETUAL-custom', 'tradelog.csv'), 'utf8')
            .trim().split('\n').map(l => l.split(','));
        const row = Object.fromEntries(csv[0].map((k, i) => [k, csv[1][i]]));
        expect(row.settlement_currency).toBe('ETH');
        expect(Number(row.net_pnl_ccy)).toBeCloseTo(net, 12);
        expect(Number(row.r_multiple)).toBeCloseTo(net / (121 * (1 / 99.5 - 1 / 101)), 12);
        const metrics = JSON.parse(fs.readFileSync(path.join(box.out, 'pf-02-ETH-PERPETUAL-custom', 'metrics.json')));
        expect(metrics.sample.trades).toBe(1);
        expect(metrics.risk_based.currency).toBe('ETH');
        const report = fs.readFileSync(path.join(box.out, 'pf-02-ETH-PERPETUAL-custom', 'report.md'), 'utf8');
        expect(report).toContain('| Starting equity | 2 ETH |');
        const finished = records(box.trialsDir).filter(r => r.stage === 'finished')[1];
        expect(finished.metrics.n_trades).toBe(1);
        expect(finished.metrics.mean_r).toBeCloseTo(Number(row.r_multiple), 12);
    });

    test('the pooled summary pools R by exit time, next to the per-leg results, with the weekly overlap', () => {
        const sm = result.summary;
        expect(sm.legs.map(l => [l.status, l.settlement_currency, l.trades_with_r])).toEqual([
            ['finished', 'BTC', 1], ['finished', 'ETH', 1], ['finished', 'BTC', 0]]);
        expect(sm.pooled.complete).toBe(true);
        expect(sm.pooled.trades_with_r).toBe(2);
        expect(sm.pooled.expectancy_r).toBeCloseTo((sm.legs[0].expectancy_r + sm.legs[1].expectancy_r) / 2, 12);
        expect(sm.overlap.summary).toEqual({weeks_with_trades: 1, weeks_with_trades_from_2_or_more_legs: 1, trades: 2,
            trades_in_shared_weeks: 2, share_in_shared_weeks: 1});
        expect(sm.assumptions.join(' ')).toMatch(/overstates the independent evidence/);
        for (const file of ['summary.json', 'summary.md', 'weeks.csv']) {
            expect(fs.existsSync(path.join(result.dir, file))).toBe(true);
        }
        expect(fs.readFileSync(path.join(result.dir, 'weeks.csv'), 'utf8').split('\n')[1]).toMatch(/^2024-01-08,1,/);
    });

    test('determinism: the same config again gives the same per-leg ledgers and the same set of run ids', async () => {
        const again = sandbox();
        const second = await portfolioCmd.runPortfolio(portfolioConfig([btcLeg(), ethLeg(),
            btcLeg({timeframes: 'hourly', data: {manifest: hourlyManifest}})]),
        Object.assign({out: again.out, trial: again.trial}, quiet));
        expect(second.summary.legs.map(l => [l.run_id, l.ledger_sha256])).toEqual(
            result.summary.legs.map(l => [l.run_id, l.ledger_sha256]));
        expect(second.summary.pooled).toEqual(result.summary.pooled);
        const a = records(box.trialsDir).filter(r => r.stage === 'started').map(r => r.config_hash);
        const b = records(again.trialsDir).filter(r => r.stage === 'started').map(r => r.config_hash);
        expect(b).toEqual(a);
    });

    test('no lookahead across legs: each leg equals the same config run alone through the single-run command',
        async () => {
            const legs = [btcLeg(), ethLeg(), btcLeg({timeframes: 'hourly', data: {manifest: hourlyManifest}})];
            for (let i = 0; i < legs.length; i++) {
                const alone = sandbox();
                const raw = Object.assign(shared(), legs[i]);
                const file = path.join(dir, `alone-${n}.json`);
                fs.writeFileSync(file, JSON.stringify(raw));
                await run.main(['--config', file, '--out', alone.out, '--run-id', 'alone', '--quiet'],
                    {trial: alone.trial});
                const solo = JSON.parse(fs.readFileSync(path.join(alone.out, 'alone', 'manifest.json')));
                const leg = JSON.parse(fs.readFileSync(path.join(box.out, result.summary.legs[i].run_id,
                    'manifest.json')));
                for (const key of ['config_sha256', 'ledger_sha256', 'requests_sha256', 'decisions_sha256']) {
                    expect([i, key, leg[key]]).toEqual([i, key, solo[key]]);
                }
            }
        });
});

describe('a leg that fails during its run', () => {
    test('is recorded as failed, the other legs still run, the pool is not computed, the command exits 1',
        async () => {
            const box = sandbox();
            const file = path.join(dir, 'failing-portfolio.json');
            fs.writeFileSync(file, JSON.stringify(portfolioConfig([btcLeg(), btcLeg({data: {manifest: badManifest}}),
                ethLeg()])));
            const log = jest.spyOn(console, 'log').mockImplementation(() => {});
            let code;
            try {
                code = await portfolioCmd.main(['--config', file, '--out', box.out, '--quiet'],
                    Object.assign({trial: box.trial}, quiet));
            } finally {
                log.mockRestore();
            }
            expect(code).toBe(1);
            expect(records(box.trialsDir).map(r => r.stage)).toEqual(['started', 'finished', 'started', 'failed',
                'started', 'finished']);
            const summary = JSON.parse(fs.readFileSync(path.join(box.out, 'pf-pooled', 'summary.json')));
            expect(summary.legs.map(l => l.status)).toEqual(['finished', 'failed', 'finished']);
            expect(summary.legs[1].error).toMatch(/sha256 mismatch/);
            expect(summary.pooled).toEqual({complete: false, reason: 'leg 2 (BTC-PERPETUAL custom) did not finish ' +
                'with a trade log: the pooled result needs every leg'});
            expect(fs.readFileSync(path.join(box.out, 'pf-pooled', 'summary.md'), 'utf8')).toMatch(/Pooled: not/);
            expect(fs.readFileSync(path.join(box.out, 'pf-pooled', 'weeks.csv'), 'utf8').trim().split('\n'))
                .toHaveLength(1);
        });
});

describe('the command', () => {
    test('arguments, help and a successful run', async () => {
        expect(portfolioCmd.parseArgs(['--config', 'c', '--out', 'o', '--run-id', 'r', '--quiet', '--writer', 'w',
            '--allow-dirty'])).toEqual({config: 'c', out: 'o', runId: 'r', quiet: true, writer: 'w', allowDirty: true});
        expect(() => portfolioCmd.parseArgs(['--bogus'])).toThrow(/Unknown argument --bogus/);
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        try {
            expect(await portfolioCmd.main(['--help'])).toBe(0);
            await expect(portfolioCmd.main([])).rejects.toThrow(/Usage/);
            const box = sandbox();
            const file = path.join(dir, 'ok-portfolio.json');
            fs.writeFileSync(file, JSON.stringify(portfolioConfig([btcLeg(), ethLeg()])));
            expect(await portfolioCmd.main(['--config', file, '--out', box.out, '--run-id', 'cmd'],
                Object.assign({trial: box.trial}, quiet))).toBe(0);
            expect(fs.existsSync(path.join(box.out, 'cmd-02-ETH-PERPETUAL-custom'))).toBe(true);
            expect(log.mock.calls.map(c => c[0]).join('\n')).toMatch(/2 of 2 legs finished; pooled 2 trades with R/);
        } finally {
            log.mockRestore();
        }
    });
});

describe('pooling helpers', () => {
    const DAY = 24 * 3600 * 1000;
    const MON = Date.UTC(2024, 0, 8);
    const trade = (day, r) => ({r_multiple: r, exit_ms: MON + day * DAY, entry_ms: MON + day * DAY - 60000,
        trade_id: day});
    const leg = (label, trades, extra = {}) => Object.assign({label, run_id: label, instrument: 'X',
        settlement_currency: 'BTC', timeframes: {HTF: '1D', ITF: 60, LTF: 15}, timeframe_preset: 'daily',
        from: new Date(MON).toISOString(), to: new Date(MON + 28 * DAY).toISOString(), status: 'finished',
        trades}, extra);

    test('weekStart is Monday 00:00 UTC', () => {
        expect(portfolio.weekStart(MON + 6 * DAY + 5)).toBe(MON);
        expect(portfolio.weekStart(MON - 1)).toBe(MON - 7 * DAY);
    });

    test('weekly overlap and the weekly R correlation of each pair', () => {
        const a = leg('A', [trade(0, 1), trade(8, -1), trade(15, 2), trade(22, -1)]);
        const b = leg('B', [trade(1, 1), trade(9, -1), trade(16, 3), {r_multiple: null, exit_ms: MON}]);
        const o = portfolio.weeklyOverlap([a, b]);
        expect(o.summary).toEqual({weeks_with_trades: 4, weeks_with_trades_from_2_or_more_legs: 3, trades: 7,
            trades_in_shared_weeks: 6, share_in_shared_weeks: 6 / 7});
        expect(o.pairs).toHaveLength(1);
        expect(o.pairs[0].weeks_compared).toBe(4);
        expect(o.pairs[0].weeks_both_traded).toBe(3);
        expect(o.pairs[0].weekly_r_correlation).toBeCloseTo(portfolio.correlation([1, -1, 2, -1], [1, -1, 3, 0]), 6);
        expect(portfolio.correlation([1, 2], [1, 2])).toBeNull();
        expect(portfolio.correlation([1, 1, 1], [1, 2, 3])).toBeNull();
        expect(portfolio.correlation([1, 2, 3], [2, 4, 6])).toBeCloseTo(1, 12);
    });

    test('summarise: pooled R is every leg\'s trades by exit time; a missing trade log stops the pool', () => {
        const a = leg('A', [trade(0, 1), trade(8, -1)]);
        const b = leg('B', [trade(1, 2), trade(9, 0)]);
        const sm = portfolio.summarise({id: 'p', legs: [a, b], metricsOptions: {bootstrapReps: 100}});
        expect(sm.pooled.trades_with_r).toBe(4);
        expect(sm.pooled.expectancy_r).toBeCloseTo(0.5, 12);
        expect(sm.legs.map(l => l.expectancy_r)).toEqual([0, 1]);
        expect(portfolio.renderSummary(sm)).toMatch(/\| Pooled \| \| \| \| .* \| 4 \| 0\.500 \|/);
        expect(portfolio.weeksCsv(sm).split('\n')[0]).toBe('week_start,A trades,A r,B trades,B r,trades,' +
            'legs_with_trades');
        const failed = portfolio.summarise({id: 'p', legs: [a, leg('B', null, {status: 'failed', error: 'E: x'})]});
        expect(failed.pooled.complete).toBe(false);
        expect(failed.overlap).toBeNull();
        expect(failed.legs[1]).toMatchObject({status: 'failed', error: 'E: x', trades_in_log: null});
        expect(portfolio.renderSummary(failed)).toMatch(/failed: E: x/);
    });
});
