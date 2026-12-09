/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The synthetic CME futures set (issue #570): deterministic output pinned by hash, the dataset the repo's own reader
 * accepts, the command line, and a short walk-forward on ES that trades in the training and the test window
 * (it is kept to one root and one timeframe so the CI job stays under its time limit; the timing runs of the PR trade
 * in all six cells).
 * Synthetic data only; no network.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const synthetic = require('../src/backtest/syntheticfutures');
const generator = require('../scripts/backtest/synthetic-futures');
const cmd = require('../scripts/backtest/walkforward');
const {writeSyntheticOverlay, syntheticStore} = require('./fixtures/calendar-overlay');

const CLEAN_GIT = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const WINDOW = {start: Date.UTC(2018, 11, 1), end: Date.UTC(2018, 11, 12)};
let dir;
let store;

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-futures-'));
    store = syntheticStore();
});

afterAll(() => {
    fs.rmSync(dir, {recursive: true, force: true});
    fs.rmSync(store, {recursive: true, force: true});
});

/** One hash over the definitions and every bar row, in the order the set holds them. */
function digest(set) {
    const h = crypto.createHash('sha256');
    for (const def of set.defs.values()) h.update(JSON.stringify(def));
    for (const [symbol, bars] of set.bars) {
        h.update(symbol);
        h.update(bars.rows.join('\n'));
    }
    return h.digest('hex');
}

describe('the synthetic set is deterministic', () => {
    test.each([
        ['ES', 3, 28440, '28f378306c1ec04028123029b662b7848c77387ede666299d6a0729e0ca0b2c9'],
        ['NQ', 3, 28440, '474d9dc44286ee233793b7e6b7d88afdcff1faa666e975c5ac0875300d25e0e4'],
        ['GC', 6, 58320, '83b760274ef864f3144ff7a8c17051452bb50f614f8012763dd9b2288e646c85'],
    ])('%s: the same seed gives the same bytes (hash pin)', (root, contracts, rows, hash) => {
        const set = synthetic.buildSyntheticSet(Object.assign({root}, WINDOW));
        expect({contracts: set.contracts, barRows: set.barRows}).toEqual({contracts, barRows: rows});
        expect(digest(set)).toBe(hash);
        expect(digest(synthetic.buildSyntheticSet(Object.assign({root}, WINDOW)))).toBe(hash);
    });

    test('another seed, or another volatility, gives another path; the defaults are the pre-registered layout', () => {
        const base = digest(synthetic.buildSyntheticSet(WINDOW));
        expect(digest(synthetic.buildSyntheticSet(Object.assign({seed: 7}, WINDOW)))).not.toBe(base);
        expect(digest(synthetic.buildSyntheticSet(Object.assign({volMultiplier: 2}, WINDOW)))).not.toBe(base);
        expect(synthetic.DEFAULT_START).toBe(Date.UTC(2018, 11, 1));
        expect(synthetic.DEFAULT_END).toBe(Date.UTC(2026, 11, 7));
        expect(synthetic.DEFAULT_SEED).toBe(20261208);
    });

    test('the prices are on the tick grid, the contract specs are the public ones, and no bar is out of order', () => {
        const set = synthetic.buildSyntheticSet(Object.assign({root: 'GC'}, WINDOW));
        for (const def of set.defs.values()) {
            expect(def).toMatchObject({root: 'GC', tickSize: '0.1', pointValue: '100', unitOfMeasure: 'TRYOZ'});
        }
        for (const bars of set.bars.values()) {
            let last = -1;
            for (const row of bars.rows.filter((_, i) => i % 40 === 0)) {
                const [t, o, h, l, c, v] = row.split(',').map(Number);
                expect(t).toBeGreaterThan(last);
                last = t;
                expect(h).toBeGreaterThanOrEqual(Math.max(o, c));
                expect(l).toBeLessThanOrEqual(Math.min(o, c));
                expect(v).toBeGreaterThanOrEqual(1);
                expect(Math.abs(c * 10 - Math.round(c * 10))).toBeLessThan(1e-6);
            }
        }
        expect(synthetic.SPECS.ES).toMatchObject({tick: 0.25, pv: '50'});
        expect(synthetic.SPECS.NQ).toMatchObject({tick: 0.25, pv: '20'});
    });

    test('bad input is refused', () => {
        expect(() => synthetic.buildSyntheticSet({root: 'CL'})).toThrow(/Unknown root CL/);
        expect(() => synthetic.buildSyntheticSet({start: WINDOW.end, end: WINDOW.start})).toThrow(/start before end/);
    });
});

describe('the command line', () => {
    const lines = () => {
        const out = [];
        return {out, print: (m) => out.push(m)};
    };

    test('writes a dataset the repo\'s manifest reader names, and refuses a folder that holds one', () => {
        const target = path.join(dir, 'es');
        const {out, print} = lines();
        expect(generator.main([target, '--root', 'ES', '--from', '2018-12-01', '--to', '2018-12-12'], print)).toBe(0);
        expect(out[0]).toMatch(/wrote ES: 3 contracts, 28440 bar rows, 9480 session minutes/);
        const manifest = JSON.parse(fs.readFileSync(path.join(target, 'manifest.json'), 'utf8'));
        expect(manifest.format).toBe('cme-futures-1');
        expect(manifest.source).toMatch(/synthetic/);
        expect(manifest.summary).toMatchObject({contracts: 3, bar_rows: 28440, settlements: 0});
        const again = lines();
        expect(generator.main([target, '--root', 'ES', '--from', '2018-12-01', '--to', '2018-12-12'], again.print))
            .toBe(1);
    });

    test('the same arguments write the same manifest sha256', () => {
        const a = path.join(dir, 'gc-a');
        const b = path.join(dir, 'gc-b');
        const args = ['--root', 'GC', '--from', '2018-12-01', '--to', '2018-12-05', '--seed', '3'];
        expect(generator.main([a, ...args], lines().print)).toBe(0);
        expect(generator.main([b, ...args], lines().print)).toBe(0);
        const sha = (d) => crypto.createHash('sha256').update(fs.readFileSync(path.join(d, 'manifest.json')))
            .digest('hex');
        expect(sha(a)).toBe(sha(b));
    });

    test('three roots go into one dataset, each on its own path, the first as the single root writes it', () => {
        const target = path.join(dir, 'cme');
        const {out, print} = lines();
        expect(generator.main([target, '--root', 'ES,NQ,GC', '--from', '2018-12-01', '--to', '2018-12-12'], print))
            .toBe(0);
        expect(out[0]).toMatch(/wrote ES,NQ,GC: 12 contracts, 115200 bar rows, 28680 session minutes/);
        const manifest = JSON.parse(fs.readFileSync(path.join(target, 'manifest.json'), 'utf8'));
        expect(manifest.summary).toMatchObject({contracts: 12, bar_rows: 115200});
        const alone = synthetic.buildSyntheticSet(Object.assign({root: 'NQ'}, WINDOW));
        const seeded = Object.assign({root: 'NQ', seed: synthetic.DEFAULT_SEED + 1}, WINDOW);
        expect(digest(synthetic.buildSyntheticSet(seeded))).not.toBe(digest(alone));
    });

    test.each([
        [[], /Usage/],
        [['x', '--from', 'soon'], /--from needs a date/],
        [['x', '--root'], /--root needs a value/],
        [['x', '--bogus'], /Unknown argument --bogus/],
        [['x', 'y'], /Only one output folder/],
        [['x', '--seed', '1.5'], /--seed must be an integer/],
        [['x', '--vol-multiplier', '0'], /--vol-multiplier must be above 0/],
    ])('%j is refused', (argv, message) => {
        const {out, print} = lines();
        expect(generator.main(argv, print)).toBe(1);
        expect(out[0]).toMatch(message);
    });

    test('--help prints the usage and a failed write is reported', () => {
        const {out, print} = lines();
        expect(generator.main(['--help'], print)).toBe(0);
        expect(out[0]).toMatch(/Usage/);
        const bad = lines();
        expect(generator.main([path.join(dir, 'cl'), '--root', 'CL'], bad.print)).toBe(1);
        expect(bad.out[0]).toMatch(/Unknown root CL/);
        expect(generator.parseArgs(['o', '--seed', '2', '--vol-multiplier', '1.5', '--from', '2019-01-01'])).toEqual({
            outDir: 'o', options: {seed: 2, volMultiplier: 1.5, start: Date.UTC(2019, 0, 1)}});
        expect(generator.parseArgs(['o', '--root', 'ES,GC']).options).toEqual({roots: ['ES', 'GC']});
    });
});

describe('a short walk-forward on the synthetic set trades', () => {
    /**
     * One fold, one candidate: warm-up from 2018-12-01, a training window and a test window. Relaxed selection (a
     * synthetic set has no edge: every candidate loses, so the pre-registered thresholds leave a fold flat).
     */
    async function walkForward(root, {timeframes, from, to, trainMonths, testMonths, end}) {
        const dataset = path.join(dir, `wf-${root}-${timeframes}`);
        synthetic.writeSyntheticSet(dataset, {root, start: Date.UTC(2019, 0, 20), end});
        writeSyntheticOverlay(dataset);
        const file = path.join(dir, `wf-${root}-${timeframes}.json`);
        fs.writeFileSync(file, JSON.stringify({family: `timing-${root.toLowerCase()}`, purpose: 'synthetic set test',
            base: {cmeFutures: {dataset, root, feePerSideUsd: 2.3}, timeframes, marketSetup: 'spec',
                contextRules: 'spec', zoneDetection: 'spec', freshnessRules: 'spec', scoringRules: 'spec',
                sizingMode: 'spec', exitRules: 'spec', scoreMode: 'ota', exitPlan: 'plan1', trailMode: 'off',
                stopBufferTicks: 2, otaLimitMinScore: 9, otaConfirmMinScore: 8, otaProfitFullR: 3, otaProfitPartR: 2,
                otaStackGapFraction: 0.5, startingEquity: 1000000,
                broker: {fillRule: 'trade_through', sameBarMode: 'pessimistic', restingGapFill: 'limit',
                    slippageTicks: 2}},
            from, to, mode: 'rolling', trainMonths, testMonths, selection: 'profit_score', minTrainTrades: 1,
            minTrainExpectancyR: -1000, maxCandidates: 1, grid: {stopBufferAtr: [0.1]}}));
        const out = path.join(store, `wf-out-${root}-${timeframes}`);
        const muted = ['log', 'info', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
        try {
            await cmd.main([file, '--out', out, '--id', 'x', '--quiet', '--records-dir', store], {print: () => {},
                trial: {trialsDir: path.join(dir, `trials-${root}-${timeframes}`), git: CLEAN_GIT, writer: 'w'}});
        } finally {
            muted.forEach((m) => m.mockRestore());
        }
        return JSON.parse(fs.readFileSync(path.join(out, 'x', 'folds.json'), 'utf8'));
    }

    test('ES hourly: the fold selects and trades in training and in test', async () => {
        const folds = await walkForward('ES', {timeframes: 'hourly', from: '2019-05-01', to: '2019-07-01',
            trainMonths: 1, testMonths: 1, end: Date.UTC(2019, 6, 2)});
        expect(folds).toHaveLength(1);
        expect(folds[0].flat).toBe(false);
        expect(folds[0].candidates[0].n_trades).toBeGreaterThanOrEqual(1);
        expect(folds[0].test.n_trades).toBeGreaterThanOrEqual(1);
    }, 240000);
});
