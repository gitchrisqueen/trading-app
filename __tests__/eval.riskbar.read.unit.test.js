/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The risk-bar command on run folders that already exist (issue #194; docs/eval-risk.md): a single run, the tsmom and
 * carry benchmarks with their doubled-cost twins, a walk-forward with a flat fold and its doubled-cost file (the format
 * proposed on issue #173), the halt record from a log, and every input that is missing or wrong failing closed. The run
 * folders are written by hand (manifest, ledger and hashes as the run command writes them) and the bars are a few
 * literal 1-minute bars, so every daily equity and every expected figure is worked out in the comments. No backtest is
 * replayed and no holdout bar is read.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {hashJson} = require('../src/backtest/runner');
const {hashJsonArray, writeJsonArray} = require('../src/backtest/jsonarray');
const {configHash} = require('../src/backtest/walkforward');
const RB = require('../src/backtest/riskbar');
const R = require('../src/backtest/riskbar-read');
const cli = require('../scripts/eval/risk');

const MINUTE = 60000;
const DAY = 24 * 60 * MINUTE;
const T0 = Date.UTC(2024, 0, 1, 8);                   // a Deribit daily boundary
const iso = (ms) => new Date(ms).toISOString();
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

let root;
let dataManifest;
let calls;
// Marks: the close of a 1-minute bar two minutes before each daily point; the first bar opens at T0 at 10,000
const MARKS = [10000, 10100, 9900, 10200, 10300, 10000, 10400];

/** Literal bars: one at T0 (open and close 10,000), then one closing before each daily point k at MARKS[k]. */
function allBars() {
    const rows = [[T0, 10000, 10000]];
    for (let k = 1; k < MARKS.length; k++) {
        rows.push([T0 + k * DAY - 2 * MINUTE, MARKS[k - 1], MARKS[k]]);
    }
    return rows;
}

/** The loader the readers call: the literal bars inside [from, to), and every call recorded. */
function loadHistory(args) {
    calls.push(args);
    const rows = allBars().filter(r => r[0] >= args.from && r[0] < args.to);
    const col = (i) => Float64Array.from(rows.map(r => r[i]));
    return {length: rows.length, time: col(0), open: col(1), close: col(2), high: col(2), low: col(1),
        volume: Float64Array.from(rows.map(() => 1)), meta: {files: [], manifestGaps: 0}};
}

beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-riskbar-'));
    dataManifest = path.join(root, 'data-manifest.json');
    fs.writeFileSync(dataManifest, JSON.stringify({resolution: '1', files: {}}));
});

afterAll(() => {
    fs.rmSync(root, {recursive: true, force: true});
});

beforeEach(() => {
    calls = [];
});

function runConfig(extra = {}, broker = {}) {
    return Object.assign({
        instrument: 'BTC-PERPETUAL', venue: 'deribit', data: {manifest: dataManifest},
        from: iso(T0), to: iso(T0 + 4 * DAY),
        broker: Object.assign({fillRule: 'trade_through', slippageTicks: 2, sameBarMode: 'pessimistic',
            restingGapFill: 'limit', makerFee: 0.00015, takerFee: 0.00035}, broker),
        startingEquityBTC: 1, family: 'test', purpose: 'unit test',
    }, extra);
}

const deposit = {type: 'deposit', time: null, label: null, price: null, amount: 1, fee: 0, equity: 1, position: 0,
    currency: 'BTC'};

/** Funding rows one minute before each daily point, setting the realised equity at that point. */
function equityLedger(equities, from = T0) {
    return [deposit].concat(equities.map((e, i) => ({type: 'funding', time: from + (i + 1) * DAY - MINUTE,
        label: null, price: 10000, amount: 0, fee: 0, equity: e, position: 0, currency: 'BTC'})));
}

/** Compound returns from 1 into the realised equity at each daily point. */
function equities(rs) {
    let e = 1;
    return rs.map(r => (e *= 1 + r));
}

/** A run folder as the run command writes it: config, ledger, order and decision records, and their hashes. */
function writeRun(dir, config, ledger, extra = {}) {
    fs.mkdirSync(dir, {recursive: true});
    writeJsonArray(path.join(dir, 'ledger.json'), ledger);
    fs.writeFileSync(path.join(dir, 'requests.json'), '[]\n');
    fs.writeFileSync(path.join(dir, 'decisions.json'), '[]\n');
    const manifest = Object.assign({run_id: path.basename(dir), trial: {trial_id: `t-${path.basename(dir)}`},
        config, config_sha256: hashJson(config), data: {manifest_sha256: sha256(fs.readFileSync(dataManifest))},
        ledger_sha256: hashJsonArray(ledger), requests_sha256: hashJson([]), decisions_sha256: hashJson([]),
        summary: {account: {funding_modelled: false}}}, extra);
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    return dir;
}

let counter = 0;
const fresh = (name) => path.join(root, `${name}-${++counter}`);

/** The twin of a config at doubled costs. */
const doubled = (c) => Object.assign({}, c, {family: 'test-costs2x', purpose: 'doubled',
    broker: Object.assign({}, c.broker, {makerFee: 0.0003, takerFee: 0.0007, slippageTicks: 4})});

// r = 0.02, -0.01, 0.03, 0.01: C1 = -8.4168263577 (worked out in eval.riskbar.unit.test.js)
const RS = [0.02, -0.01, 0.03, 0.01];

// ---------------------------------------------------------------------------------------------------------
// A single run
// ---------------------------------------------------------------------------------------------------------

describe('a single run', () => {
    test('its own daily series in BTC, C1 to C4 with the twin and its log; read through the guard', () => {
        const config = runConfig();
        const run = writeRun(fresh('run'), config, equityLedger(equities(RS)));
        // The twin loses 0.1% more each day: 0.019, -0.011, 0.029, 0.009
        const twin = writeRun(fresh('twin'), doubled(config), equityLedger(equities(RS.map(r => r - 0.001))));
        const log = path.join(root, `run-${counter}.log`);
        fs.writeFileSync(log, `[backtest] Loaded 5 bars\n[backtest] Wrote ${run}: 5 bars, 0 fills\n`);
        const r = R.evaluate({run, costs2x: twin, runLog: log, loadHistory});

        expect(r.target).toMatchObject({kind: 'run', strategy: 'zones', id: path.basename(run)});
        expect(r.series.values.map(v => v[0])).toEqual([1, 2, 3, 4].map(k => iso(T0 + k * DAY)));
        r.series.values.forEach((v, i) => expect(v[1]).toBeCloseTo(RS[i], 12));
        const [c1, c2, c3, c4] = r.criteria;
        expect(c1.value).toBeCloseTo(-8.4168263577, 7);
        expect(c1.pass).toBe(false);
        // equity 1, 1.02, 1.0098, 1.040094, 1.05049494: peak 1.02, drawdown 1 - 1.0098 / 1.02 = 0.01
        expect(c2).toMatchObject({pass: true});
        expect(c2.value).toBeCloseTo(0.01, 12);
        // one year (2024) holds all of L: share 1 > 0.5
        expect(c3).toMatchObject({pass: false, value: 1});
        expect(c4.value).toBeCloseTo(RB.criterionC1({from_ms: T0, returns: RS.map((x, i) =>
            ({time: T0 + (i + 1) * DAY, r: x - 0.001}))}).value, 7);
        expect(r.doubled_cost).toMatchObject({source: 'twin run', run_id: path.basename(twin), missing: null});
        expect(r.d).toEqual({applies: false, reason: 'section 4D applies to the tsmom candidates and the slow-trend ' +
            'gate only'});
        expect(r.passes).toBe(false);
        // every read of bars is a research read of the run's own window
        expect(calls.map(c => [c.holdout.purpose, c.from, c.to])).toEqual([['research', T0, T0 + 4 * DAY],
            ['research', T0, T0 + 4 * DAY]]);
    });

    test('no log, no twin: C2 and C4 fail by name', () => {
        const run = writeRun(fresh('run'), runConfig(), equityLedger(equities(RS)));
        const r = R.evaluate({run, loadHistory});
        expect(r.criteria[1].reason).toBe('not computable: the halt record is missing (no log of the run command ' +
            'was given (--run-log))');
        expect(r.criteria[3].reason).toBe('not computable: no doubled-cost twin run was given (--costs2x)');
    });

    test('a halted run fails C2: "halted by <limit>"', () => {
        const run = writeRun(fresh('run'), runConfig(), equityLedger(equities(RS)));
        const log = path.join(root, `halted-${counter}.log`);
        fs.writeFileSync(log, ['[TradingLogic.js] RISK LIMIT | drawdown | measured: 15.20% | threshold: 15.00% | ' +
            'action: halt (entries refused, resting entries cancelled, open positions keep their stops)',
        `[backtest] Wrote ${run}: 5 bars`].join('\n'));
        const r = R.evaluate({run, runLog: log, loadHistory});
        expect(r.criteria[1]).toMatchObject({pass: false, reason: 'halted by drawdown'});
        expect(r.halts.halts).toHaveLength(1);
    });

    test('an unreadable log, and a log of another run, fail C2', () => {
        const run = writeRun(fresh('run'), runConfig(), equityLedger(equities(RS)));
        expect(R.evaluate({run, runLog: path.join(root, 'nope.log'), loadHistory}).criteria[1].reason)
            .toMatch(/cannot read the log .*ENOENT/);
        const other = path.join(root, `other-${counter}.log`);
        fs.writeFileSync(other, '[backtest] Wrote runs/somebody-else: 5 bars\n');
        expect(R.evaluate({run, runLog: other, loadHistory}).criteria[1].reason).toMatch(/not the finished log/);
    });

    test('a twin that is not exactly double, or differs elsewhere, is refused: C4 fails', () => {
        const config = runConfig();
        const run = writeRun(fresh('run'), config, equityLedger(equities(RS)));
        const notDouble = writeRun(fresh('twin'), Object.assign(doubled(config), {broker: Object.assign({},
            doubled(config).broker, {takerFee: 0.0006})}), equityLedger(equities(RS)));
        expect(R.evaluate({run, costs2x: notDouble, loadHistory}).criteria[3].reason)
            .toMatch(/is not the doubled-cost twin of .*takerFee is 0.0006, not twice 0.00035/);
        const otherWindow = writeRun(fresh('twin'), Object.assign(doubled(config), {to: iso(T0 + 3 * DAY)}),
            equityLedger(equities(RS.slice(0, 3))));
        expect(R.evaluate({run, costs2x: otherWindow, loadHistory}).criteria[3].reason)
            .toMatch(/differs from the run's in more than family, purpose, fees and slippage/);
        expect(R.evaluate({run, costs2x: path.join(root, 'missing-twin'), loadHistory}).criteria[3].reason)
            .toMatch(/^not computable: the doubled-cost twin cannot be read/);
    });

    test('an edited ledger: the run is not read and every criterion fails', () => {
        const run = writeRun(fresh('run'), runConfig(), equityLedger(equities(RS)));
        writeJsonArray(path.join(run, 'ledger.json'), equityLedger(equities([0.5, 0.5, 0.5, 0.5])));
        const r = R.evaluate({run, loadHistory});
        expect(r.error).toMatch(/ledger.json does not match the manifest/);
        expect(r.criteria.map(c => c.pass)).toEqual([false, false, false, false]);
        expect(r.criteria.every(c => c.value === null && /^not computable: /.test(c.reason))).toBe(true);
        expect(r.d.D1.pass).toBe(false);
        expect(r.passes).toBe(false);
    });

    test('a window inside the holdout is refused by the guard, not read', () => {
        const config = runConfig({from: '2026-01-01T08:00:00.000Z', to: '2026-01-05T08:00:00.000Z'});
        const run = writeRun(fresh('run'), config, equityLedger(equities(RS), Date.parse(config.from)));
        const r = R.evaluate({run});                      // the real, guarded loader
        expect(r.error).toMatch(/holdout/i);
        expect(r.passes).toBe(false);
    });

    test('no target, or both kinds at once', () => {
        expect(R.evaluate({loadHistory}).error).toBe('no run or walk-forward was given');
        expect(R.evaluate({run: 'a', walkforward: 'b', loadHistory}).error)
            .toBe('give a run or a walk-forward, not both');
    });
});

// ---------------------------------------------------------------------------------------------------------
// The benchmarks
// ---------------------------------------------------------------------------------------------------------

describe('tsmom: D applies, with the perpetual_long series', () => {
    test('the perpetual_long series at the run\'s daily points, worked out by hand, and D1 on it', () => {
        const config = runConfig({strategy: 'tsmom', tsmom: {longOnly: false}});
        const run = writeRun(fresh('tsmom'), config, equityLedger(equities(RS)));
        const r = R.evaluate({run, loadHistory});
        expect(r.halts).toMatchObject({applies: false, halts: []});
        expect(r.criteria[1].reason).toBe(null);
        expect(r.d.applies).toBe(true);
        expect(r.d.reason).toBe('a tsmom candidate (section 4D)');
        // N = floor(1 x 1 x 10,000 / 10) x 10 = 10,000 USD; entry = 10,000 + 2 ticks x 0.5 = 10,001;
        // entry fee = 0.00035 x 10,000 / 10,001; no funding (no history, constant rate 0); never sold.
        // Coin equity at mark m: 1 + 10,000 (1 / 10,001 - 1 / m) - fee. Point 0 is before any bar closed: 1.
        const fee = 0.00035 * 10000 / 10001;
        const eq = [1].concat([10100, 9900, 10200, 10300].map(m => 1 + 10000 * (1 / 10001 - 1 / m) - fee));
        const hold = eq.slice(1).map((e, i) => e / eq[i] - 1);
        const pl = r.d.perpetual_long;
        expect(pl).toMatchObject({notional_usd: 10000, entry_price: 10001, funding_coin: 0, funding_source: 'none'});
        expect(pl.fees_coin).toBeCloseTo(fee, 15);
        pl.series.values.forEach((v, i) => expect(v[1]).toBeCloseTo(hold[i], 12));
        const expected = RB.criterionD1({from_ms: T0, returns: RS.map((x, i) => ({time: T0 + (i + 1) * DAY, r: x}))},
            {from_ms: T0, returns: hold.map((x, i) => ({time: T0 + (i + 1) * DAY, r: x}))});
        expect(r.d.D1.value).toBeCloseTo(expected.value, 9);
        expect(r.d.D1.inputs.T).toBe(4);
        expect(r.passes).toBe(false);
    });

    test('the slow-trend gate (#97) also falls under D; a config with it off does not', () => {
        expect(R.slowTrendOn({slowTrendGate: 'on'})).toBe(true);
        expect(R.slowTrendOn({slowTrendGate: 'off'})).toBe(false);
        expect(R.slowTrendOn(undefined)).toBe(false);
        const run = writeRun(fresh('gate'), runConfig({slowTrendGate: 'on'}), equityLedger(equities(RS)));
        const r = R.evaluate({run, loadHistory});
        expect(r.d).toMatchObject({applies: true, reason: 'the slow-trend gate, issue #97 (section 4D)'});
    });

    test('a span with no bars: D1 fails by name', () => {
        const config = runConfig({strategy: 'tsmom', tsmom: {}, from: iso(T0 - 10 * DAY), to: iso(T0 - 6 * DAY)});
        const run = writeRun(fresh('tsmom'), config, equityLedger(equities(RS), T0 - 10 * DAY));
        const r = R.evaluate({run, loadHistory});
        expect(r.d.D1.reason).toBe('not computable: the span holds no bars to price the perpetual_long series');
    });
});

describe('the perpetual_long series pays funding from the run\'s history', () => {
    // Hourly rows with interest_1h 0.0001, so an 8-hour rate of 0.0008 at every hour of the window.
    // Funding is charged on every bar after the first, one minute each, at the rate in force at the bar:
    //   -0.0008 x (10,000 / open) x (1 / 480); the bars before points 1 to 4 open at 10,000, 10,100, 9,900, 10,200.
    const opens = [10000, 10100, 9900, 10200];
    const fee = 0.00035 * 10000 / 10001;
    const hand = () => {
        let paid = 0;
        const eq = [1];
        [10100, 9900, 10200, 10300].forEach((m, k) => {
            paid += -0.0008 * (10000 / opens[k]) / 480;
            eq.push(1 + 10000 * (1 / 10001 - 1 / m) - fee + paid);
        });
        return {eq, paid};
    };

    test('history: funding at the history rate, from the file the run recorded', () => {
        const file = path.join(root, 'funding.csv');
        const rows = ['time_ms,interest_8h,interest_1h,index_price,prev_index_price'];
        for (let h = 1; h <= 96; h++) rows.push(`${T0 + h * 3600000},0.0008,0.0001,10000,10000`);
        fs.writeFileSync(file, rows.join('\n') + '\n');
        const config = runConfig({strategy: 'tsmom', tsmom: {}, fundingHistory: file});
        const run = writeRun(fresh('tsmom'), config, equityLedger(equities(RS)), {data: {
            manifest_sha256: sha256(fs.readFileSync(dataManifest)), funding: {sha256: sha256(fs.readFileSync(file))}}});
        const r = R.evaluate({run, loadHistory});
        const {eq, paid} = hand();
        expect(r.d.perpetual_long.funding_source).toBe('history');
        expect(r.d.perpetual_long.funding_coin).toBeCloseTo(paid, 15);
        r.d.perpetual_long.series.values.forEach((v, i) => expect(v[1]).toBeCloseTo(eq[i + 1] / eq[i] - 1, 12));
    });

    test('a constant rate: the same figures, labelled as such', () => {
        const config = runConfig({strategy: 'tsmom', tsmom: {}}, {fundingRate8h: 0.0008});
        const run = writeRun(fresh('tsmom'), config, equityLedger(equities(RS)));
        const r = R.evaluate({run, loadHistory});
        const {eq} = hand();
        expect(r.d.perpetual_long.funding_source).toBe('constant_rate');
        r.d.perpetual_long.series.values.forEach((v, i) => expect(v[1]).toBeCloseTo(eq[i + 1] / eq[i] - 1, 12));
    });
});

describe('carry: judged on its hedged days', () => {
    // A short of 10,000 USD at 10,000 (one minute into the first day), so its BTC P&L at mark m is
    // -10,000 (1/10,000 - 1/m) = 10,000 / m - 1, and the account's USD value is (realised - 1) m + 10,000.
    // Realised equity (funding received) at the daily points: 1, 1, 1.001, 1.002, 1.0025.
    //   point 0 (T0): flat (the fill is after it), realised 1             -> USD 1 x 10,000 = 10,000
    //   point 1: short, realised 1,      m 10,100 -> USD 0 x 10,100 + 10,000 = 10,000
    //   point 2: short, realised 1.001,  m  9,900 -> USD 0.001 x 9,900 + 10,000 = 10,009.9
    //   point 3: short, realised 1.002,  m 10,200 -> USD 0.002 x 10,200 + 10,000 = 10,020.4
    //   point 4: short, realised 1.0025, m 10,300 -> USD 0.0025 x 10,300 + 10,000 = 10,025.75
    // Judged: day 1 opens flat: 0; day 2: 10,009.9 / 10,000 - 1 = 0.00099; day 3: 10,020.4 / 10,009.9 - 1;
    // day 4: 10,025.75 / 10,020.4 - 1.
    const fill = {type: 'fill', time: T0 + MINUTE, label: 'carry', price: 10000, amount: 10000, fee: 0, equity: 1,
        position: -10000, currency: 'BTC', direction: 'sell'};
    const funding = (k, e) => ({type: 'funding', time: T0 + k * DAY - MINUTE, label: null, price: 10000,
        amount: 0, fee: 0, equity: e, position: -10000, currency: 'BTC'});
    const ledger = (es) => [deposit, fill].concat(es.map((e, i) => funding(i + 1, e)));
    const judgedHand = [0, 10009.9 / 10000 - 1, 10020.4 / 10009.9 - 1, 10025.75 / 10020.4 - 1];

    test('the judged series by hand, C1 to C4 on it, the BTC C1 for ranking and the USD view beside it', () => {
        const config = runConfig({strategy: 'carry', fundingHistory: undefined, carry: {}});
        delete config.fundingHistory;
        const run = writeRun(fresh('carry'), config, ledger([1, 1.001, 1.002, 1.0025]));
        const twin = writeRun(fresh('carry2x'), doubled(config), ledger([1, 1.0005, 1.001, 1.0012]));
        const r = R.evaluate({run, costs2x: twin, loadHistory});
        expect(r.judged_series).toBe('carry_judged_usd');
        r.series.values.forEach((v, i) => expect(v[1]).toBeCloseTo(judgedHand[i], 12));
        expect(r.carry.short_days).toBe(3);
        expect(r.criteria[0].value).toBeCloseTo(RB.criterionC1({from_ms: T0, returns: judgedHand.map((x, i) =>
            ({time: T0 + (i + 1) * DAY, r: x}))}).value, 9);
        expect(r.criteria[3].value).not.toBeNull();
        // BTC equity at the points: 1, 1 + 10000/10100 - 1, 1.001 + 10000/9900 - 1, ...
        const btc = [1, 10000 / 10100, 0.001 + 10000 / 9900, 0.002 + 10000 / 10200, 0.0025 + 10000 / 10300];
        r.btc.series.values.forEach((v, i) => expect(v[1]).toBeCloseTo(btc[i + 1] / btc[i] - 1, 12));
        expect(r.btc_c1_for_ranking.value).toBeCloseTo(RB.criterionC1({from_ms: T0, returns: btc.slice(1).map(
            (e, i) => ({time: T0 + (i + 1) * DAY, r: e / btc[i] - 1}))}).value, 9);
        expect(r.carry.usd.currency).toBe('USD');
        expect(r.d).toMatchObject({applies: false});
        expect(r.d.reason).toMatch(/^the carry benchmark/);
        expect(r.halts.reason).toMatch(/does not use the engine/);
    });

    test('a carry run with no bar to price it in USD cannot be read', () => {
        const config = runConfig({strategy: 'carry', carry: {}, from: iso(T0 - 10 * DAY), to: iso(T0 - 6 * DAY)});
        const run = writeRun(fresh('carry'), config, equityLedger([1, 1, 1, 1], T0 - 10 * DAY));
        expect(R.evaluate({run, loadHistory}).error).toMatch(/has no price to value the account in USD/);
    });

    test('a carry run that is never short: all-zero judged series, C1 fails as not defined', () => {
        const config = runConfig({strategy: 'carry', carry: {}});
        const run = writeRun(fresh('carry'), config, equityLedger([1, 1, 1, 1]));
        const r = R.evaluate({run, loadHistory});
        expect(r.series.values.every(v => v[1] === 0)).toBe(true);
        expect(r.criteria[0]).toMatchObject({pass: false, reason: 'not defined: daily returns have no variance'});
        expect(r.passes).toBe(false);
    });
});

describe('judged-daily.json: the carry judged series, bound to its run (issue #194, read by #163)', () => {
    const fill = {type: 'fill', time: T0 + MINUTE, label: 'carry', price: 10000, amount: 10000, fee: 0, equity: 1,
        position: -10000, currency: 'BTC', direction: 'sell'};
    const funding = (k, e) => ({type: 'funding', time: T0 + k * DAY - MINUTE, label: null, price: 10000,
        amount: 0, fee: 0, equity: e, position: -10000, currency: 'BTC'});
    const carryRun = () => {
        const config = runConfig({strategy: 'carry', carry: {}});
        delete config.fundingHistory;
        return writeRun(fresh('jd'), config, [deposit, fill].concat([1, 1.001, 1.002, 1.0025]
            .map((e, i) => funding(i + 1, e))));
    };
    const judgedHand = [0, 10009.9 / 10000 - 1, 10020.4 / 10009.9 - 1, 10025.75 / 10020.4 - 1];
    const argv = (run, id = 'jd-risk') => ['--run', run, '--id', id, '--writer', 'w'];
    const quiet = {loadHistory, print: () => {}};

    test('the command writes the exact shape: run id, ledger hash, one point per daily return', () => {
        const run = carryRun();
        expect(cli.main(argv(run), quiet)).toBe(0);
        const file = path.join(run, 'judged-daily.json');
        const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
        const manifest = JSON.parse(fs.readFileSync(path.join(run, 'manifest.json'), 'utf8'));
        expect(Object.keys(doc)).toEqual(['run_id', 'ledger_sha256', 'points']);
        expect(doc.run_id).toBe(manifest.run_id);
        expect(doc.ledger_sha256).toBe(manifest.ledger_sha256);
        const ledgerText = fs.readFileSync(path.join(run, 'ledger.json'), 'utf8');
        expect(doc.ledger_sha256).toBe(sha256(JSON.stringify(JSON.parse(ledgerText))));
        expect(doc.points).toHaveLength(4);
        doc.points.forEach((p, i) => {
            expect(Object.keys(p)).toEqual(['time', 'r']);
            expect(p.time).toBe(iso(T0 + (i + 1) * DAY));
            expect(p.r).toBeCloseTo(judgedHand[i], 12);
        });
        // the same values the bar judges, not a second computation
        const judged = R.evaluate({run, loadHistory}).series.values;
        doc.points.forEach((p, i) => expect(p.r).toBe(judged[i][1]));
        expect(fs.readdirSync(run).filter(f => f.includes('.tmp'))).toEqual([]);
        // the risk document does not carry the series twice
        const risk = JSON.parse(fs.readFileSync(path.join(run, 'risk', 'jd-risk.json'), 'utf8'));
        expect(risk).not.toHaveProperty('judgedDaily');
    });

    test('deterministic bytes: a second run of the command leaves the file as it was', () => {
        const run = carryRun();
        cli.main(argv(run, 'a'), quiet);
        const file = path.join(run, 'judged-daily.json');
        const first = fs.readFileSync(file);
        expect(cli.main(argv(run, 'b'), quiet)).toBe(0);
        expect(fs.readFileSync(file).equals(first)).toBe(true);
        expect(first.toString('utf8').endsWith('}\n')).toBe(true);
    });

    test('a file that differs is refused, before anything else is written, and left as it is', () => {
        const run = carryRun();
        const file = path.join(run, 'judged-daily.json');
        fs.writeFileSync(file, '{"run_id":"other"}\n');
        expect(() => cli.main(argv(run), quiet)).toThrow(/judged-daily\.json already exists and differs/);
        expect(fs.readFileSync(file, 'utf8')).toBe('{"run_id":"other"}\n');
        expect(fs.existsSync(path.join(run, 'risk'))).toBe(false);
        expect(fs.readdirSync(run).filter(f => f.includes('.tmp'))).toEqual([]);
    });

    test('writeJudgedDaily: unchanged when identical, a lost race to another writer is refused', () => {
        const dir = fresh('wj');
        fs.mkdirSync(dir);
        const doc = {run_id: 'r', ledger_sha256: 'h', points: [{time: iso(T0), r: 0.5}]};
        expect(R.writeJudgedDaily(dir, doc)).toBe('written');
        expect(R.writeJudgedDaily(dir, doc)).toBe('unchanged');
        expect(() => R.writeJudgedDaily(dir, Object.assign({}, doc, {run_id: 's'}))).toThrow(/already exists/);
        expect(JSON.parse(fs.readFileSync(path.join(dir, 'judged-daily.json'), 'utf8'))).toEqual(doc);
        expect(() => R.writeJudgedDaily(path.join(dir, 'missing'), doc)).toThrow(/cannot write/);
    });

    test('a writer that gets there between the check and the link is not overwritten', () => {
        const doc = {run_id: 'r', ledger_sha256: 'h', points: [{time: iso(T0), r: 0.5}]};
        const bytes = JSON.stringify(doc, null, 2) + '\n';
        const racing = (content) => {
            const real = fs.linkSync;
            return jest.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
                fs.writeFileSync(to, content);
                return real(from, to);
            });
        };
        const same = fresh('race-same');
        fs.mkdirSync(same);
        let spy = racing(bytes);
        expect(R.writeJudgedDaily(same, doc)).toBe('unchanged');
        spy.mockRestore();
        const other = fresh('race-other');
        fs.mkdirSync(other);
        spy = racing('{}\n');
        expect(() => R.writeJudgedDaily(other, doc)).toThrow(/already exists and differs/);
        spy.mockRestore();
        expect(fs.readFileSync(path.join(other, 'judged-daily.json'), 'utf8')).toBe('{}\n');
        expect(fs.readdirSync(other)).toEqual(['judged-daily.json']);
    });

    test('judged-daily.json is written first: a failing risk/ write leaves it, and a rerun completes', () => {
        const run = carryRun();
        fs.writeFileSync(path.join(run, 'risk'), 'in the way');
        expect(() => cli.main(argv(run), quiet)).toThrow();
        const file = path.join(run, 'judged-daily.json');
        const kept = fs.readFileSync(file);
        fs.rmSync(path.join(run, 'risk'));
        expect(cli.main(argv(run), quiet)).toBe(0);
        expect(fs.readFileSync(file).equals(kept)).toBe(true);
        expect(fs.existsSync(path.join(run, 'risk', 'jd-risk.json'))).toBe(true);
    });

    test('a name that cannot be read as a file is an error, not an overwrite', () => {
        const dir = fresh('dirname');
        fs.mkdirSync(path.join(dir, 'judged-daily.json'), {recursive: true});
        expect(() => R.writeJudgedDaily(dir, {run_id: 'r', ledger_sha256: 'h', points: []})).toThrow(/EISDIR/);
    });

    test('no file for a run that is not carry, a walk-forward, or an unreadable run', () => {
        const plain = writeRun(fresh('plain'), runConfig(), equityLedger(equities(RS)));
        cli.main(argv(plain), quiet);
        expect(fs.existsSync(path.join(plain, 'judged-daily.json'))).toBe(false);
        const wf = writeWalkForward({extra: {strategy: 'carry', carry: {}}});
        cli.main(['--walkforward', wf.dir, '--id', 'wf-risk', '--writer', 'w'], quiet);
        expect(fs.readdirSync(wf.dir)).not.toContain('judged-daily.json');
        const config = runConfig({strategy: 'carry', carry: {}, from: iso(T0 - 10 * DAY), to: iso(T0 - 6 * DAY)});
        const bad = writeRun(fresh('nobar'), config, equityLedger([1, 1, 1, 1], T0 - 10 * DAY));
        cli.main(argv(bad), quiet);
        expect(fs.existsSync(path.join(bad, 'judged-daily.json'))).toBe(false);
    });

    test('judgedDailyDoc binds a series to its run in ISO time, in the order given', () => {
        expect(RB.judgedDailyDoc('r1', 'abc', [{time: T0, r: 0.1}, {time: T0 + DAY, r: -0.2}])).toEqual({
            run_id: 'r1', ledger_sha256: 'abc', points: [{time: iso(T0), r: 0.1}, {time: iso(T0 + DAY), r: -0.2}]});
    });
});

// ---------------------------------------------------------------------------------------------------------
// A walk-forward
// ---------------------------------------------------------------------------------------------------------

/**
 * A walk-forward folder with three 2-day test windows: fold 1 traded (c01), fold 2 flat, fold 3 traded (c02), each
 * test window from a fresh 1 BTC.
 *   fold 1: +2%, -1%     fold 2: flat: 0, 0     fold 3: +3%, +1%
 */
function writeWalkForward(options = {}) {
    const dir = fresh('wf');
    const base = {instrument: 'BTC-PERPETUAL', venue: 'deribit', data: {manifest: dataManifest},
        broker: runConfig().broker, startingEquityBTC: 1};
    const config = {family: 'wf-test', purpose: '', base, from: '2023-01-01', mode: 'rolling', trainMonths: 12,
        testMonths: 3, candidates: [{id: 'c01', overrides: {}}, {id: 'c02', overrides: options.overrides || {}}],
        maxCandidates: 32, selection: 'profit_score', minTrainTrades: 30, minTrainExpectancyR: 0};
    const win = (k) => ({test_from: iso(T0 + 2 * (k - 1) * DAY), test_to: iso(T0 + 2 * k * DAY)});
    const folds = [
        Object.assign({fold: 1, selected: 'c01', flat: false, test: {run_id: 'f01-test-c01'}}, win(1)),
        Object.assign({fold: 2, selected: null, flat: true, test: {run_id: null}}, win(2)),
        Object.assign({fold: 3, selected: 'c02', flat: false, test: {run_id: 'f03-test-c02'}}, win(3)),
    ];
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config, null, 2));
    fs.writeFileSync(path.join(dir, 'folds.json'), JSON.stringify(folds, null, 2) + '\n');
    fs.writeFileSync(path.join(dir, 'metrics.json'), JSON.stringify({config_sha256: configHash(config)}));
    fs.writeFileSync(path.join(dir, 'progress.json'), JSON.stringify({status: options.status || 'done'}));
    const runCfg = (k, extra) => Object.assign({}, base, {from: win(k).test_from, to: win(k).test_to,
        family: 'wf-test', purpose: `fold ${k}`}, extra);
    writeRun(path.join(dir, 'runs', 'f01-test-c01'), runCfg(1, options.extra), equityLedger(equities([0.02, -0.01])));
    writeRun(path.join(dir, 'runs', 'f03-test-c02'), runCfg(3, options.extra),
        equityLedger(equities([0.03, 0.01]), T0 + 4 * DAY));
    return {dir, config, folds, runCfg, id: path.basename(dir)};
}

/** The doubled-cost file of issue #173 for a walk-forward, with its two runs; `edit` changes the document. */
function writeCosts2x(wf, {id = 'gng-x-costs2x-a1', edit = (d) => d, rs = [[0.019, -0.011], [0.029, 0.009]]} = {}) {
    const dir = path.join(wf.dir, 'costs2x', id);
    const runs = [];
    [[1, 'c01', 'f01-test-c01'], [3, 'c02', 'f03-test-c02']].forEach(([k, c, src], i) => {
        const runId = `${src}-costs2x`;
        const ledger = equityLedger(equities(rs[i]), T0 + 2 * (k - 1) * DAY);
        writeRun(path.join(dir, 'runs', runId), doubled(wf.runCfg(k)), ledger, {trial: {trial_id: `t2-${runId}`}});
        runs.push({fold: k, selected: c, source_run_id: src, run_id: runId, trial_id: `t2-${runId}`,
            ledger_sha256: hashJsonArray(ledger)});
    });
    const doc = {kind: 'walkforward-costs2x', version: 1, id, writer: 'gng-x-costs2x', status: 'done',
        walkforward: {id: wf.id, config_sha256: configHash(wf.config),
            folds_sha256: sha256(fs.readFileSync(path.join(wf.dir, 'folds.json')))},
        costs: {makerFee: 0.0003, takerFee: 0.0007, slippageTicks: 4, funding_doubled: false},
        folds: wf.folds.map(f => {
            const run = runs.find(x => x.fold === f.fold);
            return Object.assign({fold: f.fold, test_from: f.test_from, test_to: f.test_to, flat: f.flat,
                selected: f.selected, source_run_id: null, run_id: null, trial_id: null, ledger_sha256: null}, run);
        })};
    fs.writeFileSync(path.join(dir, 'costs2x.json'), JSON.stringify(edit(doc), null, 2));
    return dir;
}

function wfLog(wf, lines = []) {
    const file = path.join(root, `${wf.id}.log`);
    fs.writeFileSync(file, [`Config sha256: ${configHash(wf.config)} (the first 12 characters are in the purpose ` +
        'of every run)', '[walkforward] fold 1/3 train c01', '[walkforward] fold 1/3 test with c01',
    '[walkforward] fold 2/3 no selectable candidate: flat', '[walkforward] fold 3/3 test with c02'].concat(lines,
        [`[walkforward] Wrote walkforward/${wf.id}: 3 folds, 8 runs (trials), 9 out-of-sample trades`]).join('\n'));
    return file;
}

describe('a walk-forward', () => {
    test('the test runs joined in fold order, the flat fold adding zeros, C4 from the #173 file', () => {
        const wf = writeWalkForward();
        writeCosts2x(wf);
        const r = R.evaluate({walkforward: wf.dir, runLog: wfLog(wf), loadHistory});
        // 0.02, -0.01 | 0, 0 | 0.03, 0.01
        const joined = [0.02, -0.01, 0, 0, 0.03, 0.01];
        expect(r.series.values.map(v => v[0])).toEqual([1, 2, 3, 4, 5, 6].map(k => iso(T0 + k * DAY)));
        r.series.values.forEach((v, i) => expect(v[1]).toBeCloseTo(joined[i], 12));
        expect(r.series.segments.map(s => [s.fold, s.flat, s.run_id, s.daily_returns])).toEqual([
            [1, false, 'f01-test-c01', 2], [2, true, null, 2], [3, false, 'f03-test-c02', 2]]);
        // compounded: 1, 1.02, 1.0098, 1.0098, 1.0098, 1.040094, 1.05049494; drawdown 1 - 1.0098 / 1.02 = 0.01
        expect(r.criteria[1]).toMatchObject({pass: true});
        expect(r.criteria[1].value).toBeCloseTo(0.01, 12);
        const handC1 = (rs) => RB.criterionC1({from_ms: T0, returns: rs.map((x, i) =>
            ({time: T0 + (i + 1) * DAY, r: x}))}).value;
        expect(r.criteria[0].value).toBeCloseTo(handC1(joined), 9);
        expect(r.criteria[3].value).toBeCloseTo(handC1([0.019, -0.011, 0, 0, 0.029, 0.009]), 9);
        expect(r.doubled_cost).toMatchObject({id: 'gng-x-costs2x-a1', missing: null});
        expect(r.halts).toMatchObject({halts: [], training_halts: []});
        expect(r.d.applies).toBe(false);
        // every bar read is a research read of one test window: two runs and two doubled-cost runs
        expect(calls.every(c => c.holdout.purpose === 'research' && c.to - c.from === 2 * DAY)).toBe(true);
        expect(calls).toHaveLength(4);
    });

    test('a halt in a test window fails C2; one in a training window does not', () => {
        const wf = writeWalkForward();
        const halt = '[TradingLogic.js] RISK LIMIT | max-handler-errors | measured: 5 | threshold: 5 | action: halt ' +
            '(entries refused)';
        const train = wfLog(wf);
        const text = fs.readFileSync(train, 'utf8').replace('[walkforward] fold 1/3 train c01',
            `[walkforward] fold 1/3 train c01\n${halt}`);
        fs.writeFileSync(train, text);
        const r1 = R.evaluate({walkforward: wf.dir, runLog: train, loadHistory});
        expect(r1.criteria[1].pass).toBe(true);
        expect(r1.halts.training_halts).toHaveLength(1);
        const r2 = R.evaluate({walkforward: wf.dir, runLog: wfLog(wf, [halt]), loadHistory});
        expect(r2.criteria[1]).toMatchObject({pass: false, reason: 'halted by max-handler-errors'});
        expect(r2.halts.halts[0]).toMatchObject({fold: 3, role: 'test'});
    });

    test('no doubled-cost file: C4 fails by name; two files are ambiguous unless one is named', () => {
        const wf = writeWalkForward();
        const none = R.evaluate({walkforward: wf.dir, runLog: wfLog(wf), loadHistory});
        expect(none.criteria[3]).toMatchObject({pass: false, value: null});
        expect(none.criteria[3].reason).toBe(`not computable: no doubled-cost result (issue #173) in ` +
            `${path.join(wf.dir, 'costs2x')}`);
        writeCosts2x(wf, {id: 'gng-x-costs2x-a1'});
        const second = writeCosts2x(wf, {id: 'gng-x-costs2x-a2'});
        expect(R.evaluate({walkforward: wf.dir, loadHistory}).criteria[3].reason)
            .toMatch(/2 doubled-cost results in .*; pass --costs2x to name one/);
        const named = R.evaluate({walkforward: wf.dir, costs2x: second, loadHistory});
        expect(named.doubled_cost.id).toBe('gng-x-costs2x-a2');
        expect(named.criteria[3].value).not.toBeNull();
        expect(R.evaluate({walkforward: wf.dir, costs2x: path.join(second, 'costs2x.json'), loadHistory})
            .criteria[3].value).toBeCloseTo(named.criteria[3].value, 12);
        expect(R.evaluate({walkforward: wf.dir, costs2x: path.join(root, 'none.json'), loadHistory})
            .criteria[3].reason).toMatch(/does not exist/);
    });

    test('a doubled-cost file that does not belong to this walk-forward is refused', () => {
        const cases = [
            [(d) => Object.assign(d, {version: 2}), /expected walkforward-costs2x version 1/],
            [(d) => Object.assign(d, {status: 'running'}), /status running, not done/],
            [(d) => Object.assign(d, {walkforward: Object.assign({}, d.walkforward, {folds_sha256: 'x'})}),
                /bound to another walk-forward/],
            [(d) => Object.assign(d, {costs: Object.assign({}, d.costs, {funding_doubled: true})}),
                /funding_doubled must be false/],
            [(d) => Object.assign(d, {folds: d.folds.slice(1)}), /its folds are not the walk-forward's/],
            [(d) => { d.folds[2].selected = 'c01'; return d; }, /fold 3 differs from the walk-forward/],
            [(d) => { d.folds[1].flat = false; return d; }, /fold 2 differs/],
            [(d) => { d.folds[0].run_id = null; return d; }, /fold 1 names no usable run id/],
            [(d) => { delete d.walkforward; return d; }, /bound to another walk-forward/],
            [(d) => { delete d.id; return d; }, /it names no usable id/],
            [(d) => { d.folds[0].trial_id = 'other'; return d; }, /is not the run the file names/],
            [(d) => { d.folds[2].ledger_sha256 = 'x'; return d; }, /is not the run the file names/],
        ];
        for (const [edit, why] of cases) {
            const wf = writeWalkForward();
            writeCosts2x(wf, {edit});
            const c4 = R.evaluate({walkforward: wf.dir, loadHistory}).criteria[3];
            expect(c4.pass).toBe(false);
            expect(c4.reason).toMatch(why);
        }
    });

    test('a doubled-cost run at the wrong costs is refused', () => {
        const wf = writeWalkForward();
        const dir = writeCosts2x(wf);
        const run = path.join(dir, 'runs', 'f03-test-c02-costs2x');
        const ledger = equityLedger(equities([0.029, 0.009]), T0 + 4 * DAY);
        writeRun(run, Object.assign(doubled(wf.runCfg(3)), {broker: Object.assign({}, doubled(wf.runCfg(3)).broker,
            {slippageTicks: 3})}), ledger, {trial: {trial_id: 't2-f03-test-c02-costs2x'}});
        expect(R.evaluate({walkforward: wf.dir, loadHistory}).criteria[3].reason)
            .toMatch(/fold 3: run f03-test-c02-costs2x is not its test run at doubled costs: slippageTicks is 3/);
    });

    test('an incomplete walk-forward fails every criterion', () => {
        const wf = writeWalkForward({status: 'running'});
        const r = R.evaluate({walkforward: wf.dir, loadHistory});
        expect(r.error).toMatch(/is not complete \(progress status running\)/);
        expect(r.passes).toBe(false);
        expect(r.d.D1.pass).toBe(false);
    });

    test('a folder that does not hang together fails every criterion', () => {
        const edits = [
            [(wf) => fs.writeFileSync(path.join(wf.dir, 'metrics.json'), JSON.stringify({config_sha256: 'x'})),
                /config.json hashes to/],
            [(wf) => fs.writeFileSync(path.join(wf.dir, 'folds.json'), '[]'), /has no folds/],
            [(wf) => fs.rmSync(path.join(wf.dir, 'folds.json')), /cannot read the walk-forward folds/],
            [(wf) => fs.rmSync(path.join(wf.dir, 'progress.json')),
                /cannot read the walk-forward progress file .*ENOENT/],
            [(wf) => fs.writeFileSync(path.join(wf.dir, 'config.json'), '{'), /is not JSON/],
            [(wf) => fs.writeFileSync(path.join(wf.dir, 'folds.json'), JSON.stringify(wf.folds.map(f =>
                Object.assign({}, f, f.fold === 1 ? {test: {}} : {})))), /fold 1 traded but names no usable/],
            [(wf) => fs.writeFileSync(path.join(wf.dir, 'folds.json'), JSON.stringify(wf.folds.map(f =>
                Object.assign({}, f, f.fold === 3 ? {test_to: iso(T0 + 7 * DAY)} : {})))),
            /not the fold's test window/],
        ];
        for (const [edit, why] of edits) {
            const wf = writeWalkForward();
            edit(wf);
            const r = R.evaluate({walkforward: wf.dir, loadHistory});
            expect(r.error).toMatch(why);
            expect(r.criteria.every(c => !c.pass)).toBe(true);
        }
    });

    test('the slow-trend gate in a walk-forward: D applies and the hold covers the whole span', () => {
        const wf = writeWalkForward({overrides: {slowTrendGate: 'on'}, extra: {slowTrendGate: 'on'}});
        writeCosts2x(wf);
        const r = R.evaluate({walkforward: wf.dir, runLog: wfLog(wf), loadHistory});
        expect(r.d.applies).toBe(true);
        // one perpetual_long over T0 .. T0 + 6 days at the six joined daily points, from one read of the span
        expect(r.d.perpetual_long.series.daily_returns).toBe(6);
        expect(calls.some(c => c.from === T0 && c.to === T0 + 6 * DAY)).toBe(true);
        expect(r.d.D1.inputs.T).toBe(6);
    });

    test('every fold flat: the series is all zero and C1 and D1 fail', () => {
        const wf = writeWalkForward({overrides: {slowTrendGate: 'on'}});
        fs.writeFileSync(path.join(wf.dir, 'folds.json'), JSON.stringify(wf.folds.map(f =>
            Object.assign({}, f, {flat: true, selected: null, test: {run_id: null}}))));
        const r = R.evaluate({walkforward: wf.dir, loadHistory});
        expect(r.series.values.every(v => v[1] === 0)).toBe(true);
        expect(r.series.daily_returns).toBe(6);
        expect(r.criteria[0].reason).toBe('not defined: daily returns have no variance');
        expect(r.d.D1.reason).toBe('not computable: no test run: every fold was flat');
    });

    test('carry test runs are judged on the joined judged series; mixed runs are refused', () => {
        const wf = writeWalkForward({extra: {strategy: 'carry', carry: {}}});
        const r = R.evaluate({walkforward: wf.dir, loadHistory});
        expect(r.judged_series).toBe('carry_judged_usd');
        expect(r.carry.usd).toMatch(/per test run/);
        const mixed = writeWalkForward();
        const run = path.join(mixed.dir, 'runs', 'f03-test-c02');
        writeRun(run, mixed.runCfg(3, {strategy: 'carry', carry: {}}), equityLedger(equities([0.03, 0.01]),
            T0 + 4 * DAY));
        expect(R.evaluate({walkforward: mixed.dir, loadHistory}).error)
            .toBe('some test runs are the carry benchmark and some are not');
    });
});

// ---------------------------------------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------------------------------------

describe('the command', () => {
    test('writes <target>/risk/<id>.json and .md, records the writer, and refuses an existing id', () => {
        const wf = writeWalkForward();
        writeCosts2x(wf);
        const printed = [];
        const argv = ['--walkforward', wf.dir, '--run-log', wfLog(wf), '--id', 'gng-x-risk-a1',
            '--writer', 'gng-x-risk'];
        expect(cli.main(argv, {loadHistory, print: (m) => printed.push(m), git: {commit: 'c', dirty: false},
            now: () => new Date(Date.UTC(2026, 11, 3))})).toBe(0);
        const doc = JSON.parse(fs.readFileSync(path.join(wf.dir, 'risk', 'gng-x-risk-a1.json'), 'utf8'));
        expect(doc).toMatchObject({kind: 'risk-bar', version: 1, id: 'gng-x-risk-a1', writer: 'gng-x-risk',
            writes_trial: false, created_at: '2026-12-03T00:00:00.000Z', git: {commit: 'c', dirty: false}});
        expect(doc.criteria.map(c => c.id)).toEqual(['C1', 'C2', 'C3', 'C4']);
        expect(fs.readFileSync(path.join(wf.dir, 'risk', 'gng-x-risk-a1.md'), 'utf8')).toMatch(/^# Risk-based bar/);
        expect(printed.join('\n')).toMatch(/\[risk\] Wrote .*gng-x-risk-a1.json/);
        expect(() => cli.main(argv, {loadHistory, print: () => {}})).toThrow(/already exists; pick another --id/);
        // and no trial: the ledger folder is untouched
        expect(fs.existsSync(path.join(wf.dir, 'trials'))).toBe(false);
    });

    test('a run target, with the real clock and git state', () => {
        const run = writeRun(fresh('run'), runConfig(), equityLedger(equities(RS)));
        expect(cli.main(['--run', run, '--id', 'r-risk', '--writer', 'w'], {loadHistory, print: () => {}})).toBe(0);
        const doc = JSON.parse(fs.readFileSync(path.join(run, 'risk', 'r-risk.json'), 'utf8'));
        expect(doc.target.kind).toBe('run');
        expect(typeof doc.created_at).toBe('string');
        expect(doc.git).toHaveProperty('commit');
    });

    test('arguments', () => {
        expect(cli.main(['--help'], {print: () => {}})).toBe(0);
        expect(() => cli.parseArgs(['--run', 'a', '--walkforward', 'b', '--id', 'i', '--writer', 'w']))
            .toThrow(/exactly one of --walkforward and --run/);
        expect(() => cli.parseArgs(['--run', 'a', '--writer', 'w'])).toThrow(/--id is required/);
        expect(() => cli.parseArgs(['--run', 'a', '--id', '../x', '--writer', 'w'])).toThrow(/may hold only/);
        expect(() => cli.parseArgs(['--run'])).toThrow(/--run needs a value/);
        expect(() => cli.parseArgs(['--run', '--id'])).toThrow(/--run needs a value/);
        expect(() => cli.parseArgs(['--seed', '3'])).toThrow(/Unexpected argument: --seed/);
        expect(cli.parseArgs(['--run', 'a', '--costs2x', 'b', '--run-log', 'l', '--id', 'i', '--writer', 'w']))
            .toEqual({run: 'a', costs2x: 'b', runLog: 'l', id: 'i', writer: 'w'});
    });
});
