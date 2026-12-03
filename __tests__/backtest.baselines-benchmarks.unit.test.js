/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The baselines command for runs with no R-multiple trades and for large ledgers (issue #146). The run folders are
 * the scenario run of the baselines tests with the ledger (and where needed the config) replaced by a hand-built one,
 * and the bars are synthetic and seeded or literal, so every expected number is known. No network.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {seededRandom} = require('../src/backtest/metrics');
const {CSV_HEADER} = require('../src/backtest/barstore');
const {hashJson} = require('../src/backtest/runner');
const {HEADER: FUNDING_HEADER} = require('../src/backtest/fundinghistory');
const {hashJsonArray, writeJsonArray} = require('../src/backtest/jsonarray');
const {computeRiskMetrics, equityPoints} = require('../src/backtest/riskmetrics');
const {normaliseConfig, runFromConfig} = require('../scripts/backtest/run');
const {main} = require('../scripts/backtest/baselines');
const B = require('../src/backtest/baselines');
const {scenario, warmupSentinel, TIMEFRAMES, INSTRUMENT} = require('./fixtures/backtest-scenario');
const {ZONE_LINE_EXITS} = require('./fixtures/harness');

const MINUTE = 60000;
const DAY = 24 * 60 * MINUTE;
const T0 = Date.UTC(2024, 0, 10);                      // 00:00 UTC; Deribit's daily bar starts at 08:00
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

const tickRound = (x) => Math.round(x * 2) / 2;

/** Seeded 1-minute bars as columns: a random walk with per-minute volatility `vol`. */
function walkBars(n, seed, {start = 10000, vol = 0.0006, drift = 0, t0 = T0} = {}) {
    const random = seededRandom(seed);
    const gauss = () => Math.sqrt(-2 * Math.log(Math.max(random(), 1e-12))) * Math.cos(2 * Math.PI * random());
    const cols = {time: new Float64Array(n), open: new Float64Array(n), high: new Float64Array(n),
        low: new Float64Array(n), close: new Float64Array(n), volume: new Float64Array(n)};
    let price = start;
    for (let i = 0; i < n; i++) {
        const o = tickRound(price);
        const c = tickRound(o * (1 + drift + vol * gauss()));
        cols.time[i] = t0 + i * MINUTE;
        cols.open[i] = o;
        cols.close[i] = c;
        cols.high[i] = tickRound(Math.max(o, c) + Math.abs(gauss()) * vol * o * 0.5);
        cols.low[i] = tickRound(Math.min(o, c) - Math.abs(gauss()) * vol * o * 0.5);
        cols.volume[i] = 1;
        price = c;
    }
    return Object.assign({length: n, meta: {files: [], manifestGaps: 0}}, cols);
}

/** Bars from literal [open, high, low, close] rows, one a minute from `start`. */
function literalBars(rows, start = T0) {
    const cols = {time: new Float64Array(rows.length), open: new Float64Array(rows.length),
        high: new Float64Array(rows.length), low: new Float64Array(rows.length),
        close: new Float64Array(rows.length), volume: new Float64Array(rows.length)};
    rows.forEach(([o, h, l, c], i) => {
        cols.time[i] = start + i * MINUTE;
        cols.open[i] = o;
        cols.high[i] = h;
        cols.low[i] = l;
        cols.close[i] = c;
        cols.volume[i] = 1;
    });
    return Object.assign({length: rows.length, meta: {files: [], manifestGaps: 0}}, cols);
}

let dir;
let manifestPath;
let s;
let counter = 0;

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backtest-baselines-benchmarks-'));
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
        instrument: INSTRUMENT, data: {manifest: manifestPath}, from: new Date(s.replayFrom).toISOString(),
        to: new Date(s.end).toISOString(), timeframes: TIMEFRAMES,
        broker: {fillRule: 'trade_through', slippageTicks: 2}, startingEquityBTC: 1, contextRules: 'legacy',
    }, ZONE_LINE_EXITS, extra));
}

// Each run is a trial (docs/eval-trials.md): the ledger goes to a temporary folder
async function makeRun(extra) {
    const trial = {family: 'baselines-test', purpose: 'unit test', writer: 'w', trialsDir: path.join(dir, 'trials'),
        git: {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null}};
    const run = await runFromConfig(config(extra), {out: path.join(dir, 'runs'), runId: `r${++counter}`,
        trial: trial, report: false});
    return run.dir;
}

// ---------------------------------------------------------------------------------------------------------
// A run with R trades is unchanged
// ---------------------------------------------------------------------------------------------------------

/**
 * The files of a baselines run as one hash each, with what varies from machine to machine (the config hash, which
 * holds the temporary folder's path) and the three fields this change added (named in the PR) taken out. The hashes
 * below were taken from master at e32fc17, before this change: the output of a run with R trades is otherwise the same.
 */
function pinned(runDir) {
    const b = readJson(path.join(runDir, 'baselines.json'));
    expect([b.random_entry_applies, b.random_entry_reason_code, b.random_entry_reason]).toEqual([true, null, null]);
    for (const added of ['config_sha256', 'random_entry_applies', 'random_entry_reason_code', 'random_entry_reason']) {
        delete b[added];
    }
    const report = fs.readFileSync(path.join(runDir, 'report.md'), 'utf8').replace(/r\d+/g, 'rN');
    return {json: sha256(JSON.stringify(b)), report: sha256(report)};
}

describe('a run with R trades is unchanged', () => {
    test('the scenario run: baselines.json and the report section, byte for byte', async () => {
        const runDir = await makeRun();
        main([runDir, '--seeds', '25', '--seed', '3', '--risk-fraction', '0.005'], () => {});
        expect(pinned(runDir)).toEqual({
            json: '371f0debca59887c18db2cd923805a1599abc508dd07ab54d18159e6000814ef',
            report: 'a8499c7a1b984219dd813b3baa5e608140879c71292e9a4d6c323ca52c69b8dc',
        });
    }, 60000);

    test('the same run on longer synthetic bars, and a legacy-sized run with funding', async () => {
        const runDir = await makeRun({sizingMode: 'legacy', broker: {fillRule: 'trade_through', slippageTicks: 2,
            fundingRate8h: 0.0001}});
        const baselines = B.computeBaselines(runDir, {seeds: 40, seed: 5,
            loadHistory: () => walkBars(3000, 11, {start: 100})});
        B.writeBaselines(runDir, baselines);
        expect(pinned(runDir)).toEqual({
            json: 'f82dcb6e66959a094100fc1b47cb0fa79cf67bd4a0d24fc7dd7e9e02370e5055',
            report: '57d9964b18aa44261c8d91c378016ae261017fcda7ed5024bcc8a69be6298066',
        });
        expect(baselines.random_entry.weekly_mean_r.values.length).toBeGreaterThan(0);
    }, 60000);
});

// ---------------------------------------------------------------------------------------------------------
// A benchmark-style run: a long position, no stop, no R. Three days of flat bars whose price steps, so each answer
// is a sum that can be written down:  10,000 for minutes 0-479, 12,000 for 480-1919, 9,000 for 1920-3359, 10,000 for
// 3360-4319. Daily points (Deribit's 08:00 boundary): the start, +8 h, +32 h, +56 h and the end, marked at the last
// closed bar: no bar yet, 10,000, 12,000, 9,000, 10,000.
// ---------------------------------------------------------------------------------------------------------

const BARS = 3 * 24 * 60;
const priceAt = (k) => (k < 480 ? 10000 : (k < 1920 ? 12000 : (k < 3360 ? 9000 : 10000)));
const stepBars = () => literalBars(Array.from({length: BARS}, (_, k) => [priceAt(k), priceAt(k), priceAt(k),
    priceAt(k)]));
const MARKS = [null, 10000, 12000, 9000, 10000];
const TAKER = 0.00035;
const ENTRY = 10001;                                   // the first open plus 2 ticks of 0.5
const iso = (ms) => new Date(ms).toISOString();

const deposit = {type: 'deposit', time: null, label: null, price: null, amount: 1, fee: 0,
    instrument: INSTRUMENT, currency: 'BTC', position: 0, equity: 1};
const fillRow = (minute, direction, price, amount, position, fee, realised, equity) => ({type: 'fill',
    time: T0 + minute * MINUTE, label: null, order_id: `SIM-${minute}`, direction, price, amount, liquidity: 'taker',
    fee, realized_pnl: realised, instrument: INSTRUMENT, currency: 'BTC', position, equity});
const fundingRow = (minute, amount, equity) => ({type: 'funding', time: T0 + minute * MINUTE, label: null,
    price: priceAt(minute), amount, fee: 0, rate_8h: 0.0001, instrument: INSTRUMENT, currency: 'BTC', position: 5000,
    equity});

const ENTRY_FEE = TAKER * 5000 / ENTRY;
/** A long of 5,000 USD bought at minute 100 and held to the end: 300 funding rows of -0.000001 BTC after it. */
function openLongLedger() {
    const ledger = [deposit, fillRow(100, 'buy', ENTRY, 5000, 5000, ENTRY_FEE, 0, 1 - ENTRY_FEE)];
    for (let i = 1; i <= 300; i++) {
        ledger.push(fundingRow(100 + i, -0.000001, 1 - ENTRY_FEE - 0.000001 * i));
    }
    return ledger;
}
const REALISED = 1 - ENTRY_FEE - 0.0003;               // the equity after the last funding row

/** Replace a run folder's ledger, orders and (where given) window and funding, and make the manifest agree. */
function rewriteRun(runDir, {ledger, from = T0, to = T0 + 3 * DAY, funding = null, fundingModelled = false}) {
    writeJsonArray(path.join(runDir, 'ledger.json'), ledger);
    fs.writeFileSync(path.join(runDir, 'requests.json'), '[]\n');
    fs.writeFileSync(path.join(runDir, 'decisions.json'), '[]\n');
    const file = path.join(runDir, 'manifest.json');
    const m = readJson(file);
    m.config = Object.assign({}, m.config, {from: iso(from), to: iso(to)},
        funding ? {fundingHistory: funding.file} : {});
    m.config_sha256 = hashJson(m.config);
    m.ledger_sha256 = hashJsonArray(ledger);
    m.requests_sha256 = hashJson([]);
    m.decisions_sha256 = hashJson([]);
    m.summary = Object.assign({}, m.summary, {account: Object.assign({}, m.summary.account,
        {funding_modelled: fundingModelled})});
    if (funding) {
        m.data = Object.assign({}, m.data, {funding: {sha256: funding.sha256}});
    }
    fs.writeFileSync(file, JSON.stringify(m));
    return file;
}

/** A funding.csv from hourly entries {start (ms), interest1h}; the row's time is the end of the hour (docs/data.md). */
function writeFunding(name, entries) {
    const lines = [FUNDING_HEADER].concat(entries.map(e => [e.start + 3600000, e.interest1h * 8, e.interest1h, 10000,
        10000].join(',')));
    const file = path.join(dir, name);
    const text = lines.join('\n') + '\n';
    fs.writeFileSync(file, text);
    return {file, sha256: sha256(text)};
}

const hours = (from, to, interest1h) => Array.from({length: to - from}, (_, i) => ({start: T0 + (from + i) * 3600000,
    interest1h}));

const load = () => stepBars();
const coinOf = (notional, entry, mark, fee, funding = 0) => 1 + notional * (1 / entry - 1 / mark) - fee + funding;

describe('a run with no R trades: buy and hold on the risk-based metrics', () => {
    let runDir;
    let b;

    beforeAll(async () => {
        runDir = await makeRun();
        rewriteRun(runDir, {ledger: openLongLedger()});
        b = B.computeBaselines(runDir, {loadHistory: load});
    }, 60000);

    test('says that random entry does not apply, and why, in the file', () => {
        expect(b).toMatchObject({random_entry_applies: false, random_entry_reason_code: 'no_r_trades',
            random_entry: null, random_entry_entry_cost_bound: null});
        expect(b.random_entry_reason).toBe(B.RANDOM_ENTRY_REASONS.no_r_trades);
        expect(b.random_entry_reason).toMatch(/No trade of the run has an R multiple.*no stop.*no R to compare/);
        expect(b.warnings[0]).toContain(b.random_entry_reason);
        expect(b.warnings[0]).toMatch(/does not apply; the run is compared with holding on the risk-based metrics/);
        expect(b.strategy).toMatchObject({trades: 1, trades_with_r: 0, open_at_end: 1});
        expect(b.window.bars).toBe(BARS);
        expect(b.buy_and_hold).toBeUndefined();
        expect(b.strategy_beside).toBeUndefined();
    });

    test('daily points are the run\'s own: Deribit\'s 08:00 boundary, five points, four returns', () => {
        expect(b.risk_based.daily_points).toEqual({n: 5, first: iso(T0), last: iso(T0 + 3 * DAY),
            day_offset_minutes: 480});
        expect(b.risk_based.settlement_currency).toBe('BTC');
        const rows = b.risk_based.views.usd.rows;
        expect(Object.values(rows).filter(Boolean).every(r => r.sample.daily_returns === 4)).toBe(true);
    });

    test('the strategy row is the report\'s risk-based metrics, from the whole ledger', () => {
        const full = openLongLedger();
        const input = {ledger: full, bars: stepBars(), spec: {inverse: true, settlementCurrency: 'BTC'},
            window: {from_ms: T0, to_ms: T0 + 3 * DAY}, dayOffsetMs: 480 * MINUTE};
        expect(b.risk_based.views.settlement.rows.strategy).toEqual(JSON.parse(JSON.stringify(
            computeRiskMetrics(input))));
        // By hand: the equity after the last funding row, plus the open position at the mark
        const points = equityPoints(input);
        MARKS.forEach((mark, i) => {
            const expected = mark === null ? 1 : REALISED + 5000 * (1 / ENTRY - 1 / mark);
            expect(points[i].equity).toBeCloseTo(expected, 12);
        });
        const strategy = b.risk_based.views.settlement.rows.strategy;
        expect(strategy.total_return.value).toBeCloseTo(REALISED + 5000 * (1 / ENTRY - 1 / 10000) - 1, 12);
        expect(strategy.funding).toMatchObject({n: 300});
        expect(strategy.funding.value).toBeCloseTo(-0.0003, 12);
        expect(b.strategy.exposure).toBeCloseTo(1 - 100 / BARS, 10);
    });

    test('a constant long at 1x: 10,000 USD at the first open, by hand, in coin', () => {
        const hold = b.risk_based.holds.constant_long_1x;
        expect(hold).toMatchObject({leverage: 1, notional_usd: 10000, entry_price: ENTRY, funding_coin: 0});
        expect(hold.fees_coin).toBeCloseTo(TAKER * 10000 / ENTRY, 15);
        const fee = TAKER * 10000 / ENTRY;
        const coin = MARKS.map(m => (m === null ? 1 : coinOf(10000, ENTRY, m, fee)));
        const row = b.risk_based.views.settlement.rows.constant_long_1x;
        expect(row.sample).toMatchObject({daily_returns: 4, start_equity: 1});
        expect(row.sample.end_equity).toBeCloseTo(coin[4], 12);
        expect(row.total_return.value).toBeCloseTo(coin[4] - 1, 12);
        // The peak is the 12,000 point, the trough the 9,000 one
        expect(row.max_drawdown.value).toBeCloseTo(1 - coin[3] / coin[2], 12);
        const returns = coin.slice(1).map((c, i) => c / coin[i] - 1);
        const mean = returns.reduce((a, r) => a + r, 0) / 4;
        const sd = Math.sqrt(returns.reduce((a, r) => a + (r - mean) ** 2, 0) / 3);
        expect(row.annualised_volatility.value).toBeCloseTo(sd * Math.sqrt(365), 10);
        expect(row.sharpe.value).toBeCloseTo(mean / sd * Math.sqrt(365), 10);
        expect(row.sharpe.standard_error).toBeGreaterThan(0);
    });

    test('holding the coin is a USD row only: the account follows the price, and the coin has no row', () => {
        const usd = b.risk_based.views.usd.rows.hold_coin;
        // 10,000 at the first open, then the marks 10,000, 12,000, 9,000, 10,000
        expect(usd.sample).toMatchObject({start_equity: 10000, end_equity: 10000});
        expect(usd.total_return.value).toBe(0);
        expect(usd.max_drawdown.value).toBeCloseTo(0.25, 12);
        expect(b.risk_based.views.settlement.rows.hold_coin).toBeUndefined();
        expect(b.risk_based.holds.hold_coin.definition).toMatch(/in USD only .* 0 by definition/);
    });

    test('the long at the strategy\'s own average leverage is sized from it, rounded down to a contract', () => {
        const eq = MARKS.slice(1).map(m => REALISED + 5000 * (1 / ENTRY - 1 / m));
        const leverage = MARKS.slice(1).map((m, i) => 5000 / m / eq[i]).reduce((a, x) => a + x, 0) / 4;
        const held = b.risk_based.holds.constant_long_matched;
        expect(held.leverage).toBeCloseTo(leverage, 12);
        expect(b.risk_based.views.settlement.rows.strategy.average_gross_leverage.value).toBeCloseTo(leverage, 12);
        expect(held.notional_usd).toBe(Math.floor(leverage * 1 * 10000 / 10) * 10);
        expect(held.notional_usd).toBeGreaterThan(0);
        expect(held.notional_usd % 10).toBe(0);
        const fee = TAKER * held.notional_usd / ENTRY;
        const row = b.risk_based.views.settlement.rows.constant_long_matched;
        expect(row.sample.end_equity).toBeCloseTo(coinOf(held.notional_usd, ENTRY, 10000, fee), 12);
    });

    test('coin and USD are separate views: each row of a view is in that view\'s currency only', () => {
        const {settlement, usd} = b.risk_based.views;
        expect(settlement.currency).toBe('BTC');
        expect(usd.currency).toBe('USD');
        expect(Object.keys(settlement.rows)).toEqual(['strategy', 'constant_long_1x', 'constant_long_matched']);
        expect(Object.keys(usd.rows)).toEqual(['strategy', 'hold_coin', 'constant_long_1x', 'constant_long_matched']);
        expect(settlement.rows.constant_long_1x.sample.start_equity).toBe(1);
        expect(usd.rows.constant_long_1x.sample.start_equity).toBe(10000);
        // The USD account of the 1x long: coin equity times the mark, the first point at the first open
        const fee = TAKER * 10000 / ENTRY;
        expect(usd.rows.constant_long_1x.sample.end_equity).toBeCloseTo(coinOf(10000, ENTRY, 10000, fee) * 10000, 8);
    });

    test('no funding: none in the holds, and the file and the warnings say so', () => {
        expect(b.risk_based.funding).toEqual({source: 'none', constant_rate_8h: 0, file_sha256: null, rows_used: 0,
            first: null, end: null, gaps: 0, largest_gap_hours: 0});
        const text = b.warnings.join(' | ');
        expect(text).toMatch(/Funding was not modelled in the run, so the constant longs carry none either/);
        expect(text).toMatch(/1 trade\(s\) were open at the end of the run: the daily equity marks the position/);
        expect(text).toMatch(/Only 4 daily return\(s\)/);
    });

    test('the section and the console say it plainly, with the two currencies in tables of their own', () => {
        const text = B.renderBaselinesSection(b);
        expect(text.startsWith(B.SECTION_START) && text.endsWith(B.SECTION_END)).toBe(true);
        expect(text).toContain('## Random entry\n\n**Does not apply.** No trade of the run has an R multiple');
        expect(text).toContain('Nothing was computed for it and there is no random-entry verdict.');
        expect(text).toContain('### In BTC (the account\'s settlement currency)');
        expect(text).toContain('### In USD (the same accounts valued at the daily close)');
        expect(text).toContain('**Each table is in one currency. The two are not comparable with each other.**');
        expect(text.split('### In USD')[0]).not.toContain('Hold the coin (no contract, fee or funding) |');
        expect(text.split('### In USD')[1]).toContain('| Hold the coin (no contract, fee or funding) |');
        expect(text).toContain('| Constant long, 1.00x equity (10000 USD) |');
        expect(text).toMatch(/\| Constant long, 0\.\d\dx equity \(\d+ USD\), the strategy's average leverage \|/);
        expect(text).toContain('Holding the coin has no row here: its BTC return and volatility are 0 by definition.');
        expect(text).not.toMatch(/\/home\/|\/Users\/|localhost/);
        const summary = B.summarise(b).split('\n');
        expect(summary).toHaveLength(3);
        expect(summary[0]).toMatch(/^\[baselines\] r\d+: the random-entry baseline does not apply\. No trade of/);
        expect(summary[1]).toMatch(/^\[baselines\] 4 daily returns\. In BTC: strategy Sharpe .*; constant long 1x /);
        expect(summary[2]).toMatch(/^\[baselines\] In USD \(not comparable with the BTC figures\): .*hold the coin/);
    });

    test('the command writes both files and prints the reason first', () => {
        const out = [];
        expect(main([runDir], (m) => out.push(m))).toBe(0);
        expect(out[0]).toMatch(/the random-entry baseline does not apply\. No trade of the run has an R multiple/);
        expect(out[1]).toMatch(/^\[baselines\] Wrote baselines\.json and the baselines section of report\.md in /);
        const written = readJson(path.join(runDir, 'baselines.json'));
        expect(written.random_entry_applies).toBe(false);
        const report = fs.readFileSync(path.join(runDir, 'report.md'), 'utf8');
        expect(report).toContain('**Does not apply.**');
        // The same files again for the same run
        main([runDir], () => {});
        expect(fs.readFileSync(path.join(runDir, 'report.md'), 'utf8')).toBe(report);
    });
});

// ---------------------------------------------------------------------------------------------------------
// Edge cases
// ---------------------------------------------------------------------------------------------------------

describe('edge cases of the hold-only comparison', () => {
    /** A long of 5,000 USD held from minute 100 to minute 2000 (12,000 to 9,000 in the steps): no funding rows. */
    const roundTrip = () => {
        const exit = 9000 - 1;
        const realised = 5000 * (1 / ENTRY - 1 / exit);
        const exitFee = TAKER * 5000 / exit;
        return [deposit, fillRow(100, 'buy', ENTRY, 5000, 5000, ENTRY_FEE, 0, 1 - ENTRY_FEE),
            fillRow(2000, 'sell', exit, 5000, 0, exitFee, realised, 1 - ENTRY_FEE - exitFee + realised)];
    };

    test('a run with no trade at all: no random entry, the holds still given, no leverage to match', async () => {
        const runDir = await makeRun();
        rewriteRun(runDir, {ledger: [deposit]});
        const b = B.computeBaselines(runDir, {loadHistory: load});
        expect(b).toMatchObject({random_entry_applies: false, random_entry_reason_code: 'no_trades',
            random_entry: null});
        expect(b.random_entry_reason).toBe(B.RANDOM_ENTRY_REASONS.no_trades);
        expect(b.strategy).toEqual({trades: 0, trades_with_r: 0, open_at_end: 0, exposure: 0});
        const {settlement, usd} = b.risk_based.views;
        expect(settlement.rows.strategy.total_return.value).toBe(0);
        expect(settlement.rows.strategy.sharpe.value).toBeNull();
        expect(settlement.rows.constant_long_matched).toBeNull();
        expect(usd.rows.constant_long_matched).toBeNull();
        expect(b.risk_based.holds.constant_long_matched.not_shown).toMatch(/held no position at any daily point/);
        expect(settlement.rows.constant_long_1x.sample.end_equity).toBeLessThan(1);
        const text = B.renderBaselinesSection(b);
        expect(text).toContain('Strategy: 0 trades, none with an R multiple.');
        expect(text).toContain('The run took no trade, so there is no trade count');
        expect(text).toContain('- No constant long at the strategy\'s leverage: the strategy held no position');
        expect(text).toContain('| Strategy | 4 | 0.0% | 0.0% | 0.0% | n/a | 0.0% | n/a |');
        expect(B.summarise(b)).toMatch(/does not apply\. The run took no trade[\s\S]*strategy Sharpe n\/a/);
        expect(b.warnings.join(' ')).not.toMatch(/open at the end of the run/);
    });

    test('a position closed before the end, and a ledger with no funding rows', async () => {
        const runDir = await makeRun();
        rewriteRun(runDir, {ledger: roundTrip()});
        const b = B.computeBaselines(runDir, {loadHistory: load});
        expect(b.random_entry_reason_code).toBe('no_r_trades');
        expect(b.strategy).toMatchObject({trades: 1, trades_with_r: 0, open_at_end: 0});
        const strategy = b.risk_based.views.settlement.rows.strategy;
        expect(strategy.funding).toMatchObject({n: 0, value: 0});
        expect(strategy.exposure.value).toBeCloseTo(1900 / BARS, 10);
        expect(b.warnings.join(' ')).not.toMatch(/open at the end of the run/);
        // Flat after minute 2000: the last daily points hold the realised equity
        expect(strategy.sample.end_equity).toBeCloseTo(roundTrip()[2].equity, 12);
        expect(B.renderBaselinesSection(b)).toContain('### In BTC');
    });

    test('a position under one contract at the starting equity gives no matched long, and says why', async () => {
        const runDir = await makeRun();
        const big = Object.assign({}, deposit, {amount: 1000, equity: 1000});
        rewriteRun(runDir, {ledger: [big, fillRow(100, 'buy', ENTRY, 10, 10, 0, 0, 1000)]});
        const b = B.computeBaselines(runDir, {loadHistory: load});
        expect(b.risk_based.views.settlement.rows.strategy.average_gross_leverage.value).toBeGreaterThan(0);
        expect(b.risk_based.holds.constant_long_matched.not_shown).toMatch(/less than one contract \(10 USD\)/);
        expect(b.risk_based.views.settlement.rows.constant_long_matched).toBeNull();
    });

    test('a run with R trades that took its funding from a history file is told the baselines use the constant', () => {
        const base = {exitMix: {target: 1}, trades: 1, fundingModelled: true};
        const warn = (config, extra) => B.runWarnings(Object.assign({}, base, {config}, extra)).join(' ');
        expect(warn({sizingMode: 'spec', fundingHistory: 'funding.csv'}))
            .toMatch(/took its funding from a history file.*constant fundingRate8h only/);
        expect(warn({sizingMode: 'spec'})).toBe('');
        expect(warn({sizingMode: 'spec'}, {withoutR: 2})).toMatch(/2 of the run's 3 trades have no R multiple/);
    });

    test('the daily boundary is the venue\'s, and midnight UTC for a venue that names none', () => {
        expect(B.dayOffsetMs({venue: 'deribit'})).toBe(480 * MINUTE);
        expect(B.dayOffsetMs({venue: 'x'}, {x: {}})).toBe(0);
        expect(B.dayOffsetMs({venue: 'x'}, {x: {barOffsetsMinutes: {}}})).toBe(0);
    });

    test('a long enough run carries no few-returns warning, and a short one does', () => {
        const warn = (dailyReturns) => B.holdOnlyWarnings({code: 'no_r_trades', config: {}, fundingModelled: true,
            funding: {rows_used: 0}, window: {from_ms: 0, to_ms: 1}, openAtEnd: 0, dailyReturns}).join(' ');
        expect(warn(29)).toMatch(/Only 29 daily return\(s\)/);
        expect(warn(30)).not.toMatch(/daily return\(s\)/);
        expect(B.holdOnlyWarnings({code: 'no_trades', config: {}, fundingModelled: true, funding: {}, window: {},
            openAtEnd: 0, dailyReturns: 99})).toEqual([`${B.RANDOM_ENTRY_REASONS.no_trades} The random-entry ` +
            'baseline does not apply; the run is compared with holding on the risk-based metrics.']);
    });

    test('two gaps in the funding file are counted in the plural in the section', async () => {
        const entries = hours(0, 72, 0.00001).filter((e, h) => !(h === 20 || h === 21 || h === 50));
        const runDir = await makeRun();
        rewriteRun(runDir, {ledger: openLongLedger(), funding: writeFunding('two.csv', entries),
            fundingModelled: true});
        const b = B.computeBaselines(runDir, {loadHistory: load});
        expect(b.risk_based.funding).toMatchObject({gaps: 2, largest_gap_hours: 2});
        expect(B.renderBaselinesSection(b)).toContain('(69 hourly entries, 2 gaps)');
    });

    test('a mixed run: trades with R get the unchanged baselines, the others are named and left out', async () => {
        const runDir = await makeRun();
        const ledger = readJson(path.join(runDir, 'ledger.json'));
        const last = s.end - MINUTE;
        const extra = [Object.assign(fillRow(0, 'buy', 105, 10, 10, 0, 0, 1), {time: last}),
            Object.assign(fillRow(0, 'sell', 106, 10, 0, 0, 0, 1), {time: last})];
        const edited = ledger.concat(extra);
        const file = path.join(runDir, 'manifest.json');
        const m = readJson(file);
        m.ledger_sha256 = hashJsonArray(edited);
        writeJsonArray(path.join(runDir, 'ledger.json'), edited);
        fs.writeFileSync(file, JSON.stringify(m));
        const b = B.computeBaselines(runDir, {seeds: 10});
        expect(b.random_entry_applies).toBe(true);
        expect(b.strategy.trades).toBe(1);
        expect(b.random_entry).not.toBeNull();
        expect(b.buy_and_hold).toBeDefined();
        expect(b.warnings.join(' | ')).toMatch(/1 of the run's 2 trades have no R multiple .* left out of these/);
        const plain = B.computeBaselines(await makeRun(), {seeds: 10});
        expect(plain.warnings.join(' ')).not.toMatch(/have no R multiple/);
    }, 60000);

    describe('funding from the run\'s history file', () => {
        const total = (rateAtHour) => {
            const bars = stepBars();
            let sum = 0;
            for (let k = 1; k < BARS; k++) {
                sum += -rateAtHour(Math.floor(k / 60)) * (10000 / bars.open[k]) * (MINUTE / (8 * 3600000));
            }
            return sum;
        };

        test('an hour missing from the file: the previous rate carries on, and the gap is counted and warned',
            async () => {
                const entries = hours(0, 72, 0.00001).filter((e, h) => !(h >= 30 && h < 40));
                const file = writeFunding('gap.csv', entries);
                const runDir = await makeRun();
                rewriteRun(runDir, {ledger: openLongLedger(), funding: file, fundingModelled: true});
                const b = B.computeBaselines(runDir, {loadHistory: load});
                const f = b.risk_based.funding;
                expect(f).toMatchObject({source: 'history', file_sha256: file.sha256, rows_used: 62, gaps: 1,
                    largest_gap_hours: 10, first: iso(T0), end: iso(T0 + 72 * 3600000)});
                // 8 x 0.00001 every hour, the missing ones included
                expect(b.risk_based.holds.constant_long_1x.funding_coin).toBeCloseTo(total(() => 8 * 0.00001), 12);
                expect(b.warnings.join(' ')).toMatch(/funding history has 1 gap\(s\), the longest 10 missing hour/);
                expect(b.warnings.join(' ')).not.toMatch(/Funding was not modelled/);
                const text = B.renderBaselinesSection(b);
                expect(text).toContain('Funding: from the run\'s funding history (62 hourly entries, 1 gap).');
            });

        test('a gap changes the answer when the rate changes across it', async () => {
            // Hours 0-29 at 0.00001, 40-71 at 0.00003, 30-39 missing: those ten hours are charged at the earlier rate
            const entries = hours(0, 30, 0.00001).concat(hours(40, 72, 0.00003));
            const file = writeFunding('gap2.csv', entries);
            const runDir = await makeRun();
            rewriteRun(runDir, {ledger: openLongLedger(), funding: file, fundingModelled: true});
            const b = B.computeBaselines(runDir, {loadHistory: load});
            const rate = (h) => 8 * (h < 40 ? 0.00001 : 0.00003);
            expect(b.risk_based.holds.constant_long_1x.funding_coin).toBeCloseTo(total(rate), 12);
        });

        test('a file that starts after the window opens or ends before it closes is warned about', async () => {
            const file = writeFunding('short.csv', hours(10, 60, 0.00001));
            const runDir = await makeRun();
            rewriteRun(runDir, {ledger: openLongLedger(), funding: file, fundingModelled: true});
            const b = B.computeBaselines(runDir, {loadHistory: load});
            const text = b.warnings.join(' | ');
            expect(text).toMatch(/funding history starts .* after the window opens: until then the constant rate/);
            expect(text).toMatch(/funding history ends .* before the window does: its last rate carries on/);
            // Before hour 10 the constant rate (0) applies, after hour 59 the last entry's
            const rate = (h) => (h < 10 ? 0 : 8 * 0.00001);
            expect(b.risk_based.holds.constant_long_1x.funding_coin).toBeCloseTo(total(rate), 12);
        });

        test('a file with no row in the window: the constant rate applies throughout', async () => {
            const file = writeFunding('far.csv', hours(-200, -100, 0.00001));
            const runDir = await makeRun();
            rewriteRun(runDir, {ledger: openLongLedger(), funding: file, fundingModelled: true});
            const b = B.computeBaselines(runDir, {loadHistory: load});
            expect(b.risk_based.funding).toMatchObject({rows_used: 0, first: null, end: null});
            expect(b.warnings.join(' ')).toMatch(/holds no row inside the replay window/);
            expect(b.risk_based.holds.constant_long_1x.funding_coin).toBe(0);
        });

        test('the constant rate of the run is charged on every bar after the first', async () => {
            const runDir = await makeRun({broker: {fillRule: 'trade_through', slippageTicks: 2,
                fundingRate8h: 0.0001}});
            rewriteRun(runDir, {ledger: openLongLedger(), fundingModelled: true});
            const b = B.computeBaselines(runDir, {loadHistory: load});
            expect(b.risk_based.funding).toMatchObject({source: 'constant_rate', constant_rate_8h: 0.0001});
            expect(b.risk_based.holds.constant_long_1x.funding_coin).toBeCloseTo(total(() => 0.0001), 12);
            expect(B.renderBaselinesSection(b)).toContain('Funding: at the constant rate 0.0001 per 8 hours.');
        });

        test('the funding file must be the one the run used: changed, missing or unrecorded is refused',
            async () => {
                const file = writeFunding('check.csv', hours(0, 72, 0.00001));
                const runDir = await makeRun();
                rewriteRun(runDir, {ledger: openLongLedger(), funding: file, fundingModelled: true});
                fs.appendFileSync(file.file, `${T0 + 73 * 3600000},0,0,1,1\n`);
                expect(() => B.computeBaselines(runDir, {loadHistory: load}))
                    .toThrow(/funding file does not match the run: sha256 [0-9a-f]{64}, run [0-9a-f]{64}/);
                const gone = await makeRun();
                rewriteRun(gone, {ledger: openLongLedger(), fundingModelled: true,
                    funding: {file: path.join(dir, 'none.csv'), sha256: '0'.repeat(64)}});
                expect(() => B.computeBaselines(gone, {loadHistory: load})).toThrow(/Cannot read the funding file/);
                const bare = await makeRun();
                rewriteRun(bare, {ledger: openLongLedger(), fundingModelled: true,
                    funding: writeFunding('bare.csv', hours(0, 72, 0.00001))});
                const mf = path.join(bare, 'manifest.json');
                const m = readJson(mf);
                delete m.data.funding;
                fs.writeFileSync(mf, JSON.stringify(m));
                expect(() => B.computeBaselines(bare, {loadHistory: load}))
                    .toThrow(/holds no sha256 for the funding file/);
            });
    });
});

// ---------------------------------------------------------------------------------------------------------
// Large ledgers
// ---------------------------------------------------------------------------------------------------------

describe('the ledger is read in pieces', () => {
    /** A long held, with a funding row on each of `rows` minutes: the shape of a multi-year ledger, smaller. */
    const fundedLedger = (rows) => {
        const ledger = [deposit, fillRow(0, 'buy', ENTRY, 5000, 5000, ENTRY_FEE, 0, 1 - ENTRY_FEE)];
        for (let i = 1; i <= rows; i++) {
            ledger.push(fundingRow(i, -0.000001, 1 - ENTRY_FEE - 0.000001 * i));
        }
        return ledger;
    };

    test('the same answer as the one-string path on an existing small fixture, at any read size', async () => {
        const runDir = await makeRun();
        const fromString = JSON.parse(fs.readFileSync(path.join(runDir, 'ledger.json'), 'utf8'));
        for (const size of [1, 7, 64, 1 << 20]) {
            const read = B.readLedger(path.join(runDir, 'ledger.json'), size);
            expect(read.ledger).toEqual(fromString);
            expect(read.sha256).toBe(hashJson(fromString));
            expect(read.rows).toBe(fromString.length);
        }
        const whole = B.computeBaselines(runDir, {seeds: 12, seed: 4});
        const small = B.computeBaselines(runDir, {seeds: 12, seed: 4, ledgerChunkBytes: 5});
        expect(JSON.stringify(small)).toBe(JSON.stringify(whole));
        expect(B.verifyRunHashes(runDir, {ledgerChunkBytes: 9}).ledger).toEqual(fromString);
    });

    test('the whole-file read is never used for the ledger: it is made to throw, and the result is the same',
        async () => {
            const runDir = await makeRun();
            rewriteRun(runDir, {ledger: fundedLedger(3000), fundingModelled: true});
            const expected = B.computeBaselines(runDir, {loadHistory: load});
            const ledgerFile = path.join(runDir, 'ledger.json');
            const realRead = fs.readFileSync;
            const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...rest) => {
                if (String(file) === ledgerFile) {
                    throw new Error('the ledger was read as one string');
                }
                return realRead(file, ...rest);
            });
            try {
                const result = B.computeBaselines(runDir, {loadHistory: load, ledgerChunkBytes: 4096});
                expect(JSON.stringify(result)).toBe(JSON.stringify(expected));
                expect(() => fs.readFileSync(ledgerFile, 'utf8')).toThrow(/one string/);
            } finally {
                spy.mockRestore();
            }
        });

    test('funding rows are cut to the fields the metrics read, and counted; the hash is of the full ledger', () => {
        const file = path.join(dir, 'funded-ledger.json');
        const ledger = fundedLedger(500);
        writeJsonArray(file, ledger);
        const read = B.readLedger(file, 1000);
        expect(read).toMatchObject({rows: 502, funding_rows: 500, sha256: hashJsonArray(ledger)});
        expect(Object.keys(read.ledger[2]).sort()).toEqual(['amount', 'currency', 'equity', 'instrument', 'time',
            'type']);
        expect(read.ledger[1]).toEqual(ledger[1]);
        // The trimmed ledger gives the same risk metrics as the full one
        const spec = {inverse: true, settlementCurrency: 'BTC'};
        const input = (l) => ({ledger: l, bars: stepBars(), spec, window: {from_ms: T0, to_ms: T0 + 3 * DAY},
            dayOffsetMs: 480 * MINUTE});
        expect(computeRiskMetrics(input(read.ledger))).toEqual(computeRiskMetrics(input(ledger)));
    });

    test('an unreadable or truncated ledger is named as such', async () => {
        const runDir = await makeRun();
        const file = path.join(runDir, 'ledger.json');
        fs.writeFileSync(file, '[{"type":"deposit"');
        expect(() => B.verifyRunHashes(runDir)).toThrow(/Cannot read the ledger \(ledger\.json\): unterminated/);
        fs.rmSync(file);
        expect(() => B.verifyRunHashes(runDir)).toThrow(/Cannot read the ledger \(ledger\.json\)/);
    });

    test('sixty thousand funding rows are read and hashed without error', () => {
        const file = path.join(dir, 'many.json');
        const ledger = fundedLedger(60000);
        writeJsonArray(file, ledger);
        const read = B.readLedger(file);
        expect(read.rows).toBe(60002);
        expect(read.sha256).toBe(hashJsonArray(ledger));
    });
});
