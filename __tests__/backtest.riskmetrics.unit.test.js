/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Risk-based metrics (src/backtest/riskmetrics.js, issue #100) and the funding-history loader
 * (src/backtest/fundinghistory.js), on hand-built ledgers and files.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const rm = require('../src/backtest/riskmetrics');
const {loadFundingSeries} = require('../src/backtest/fundinghistory');

const MINUTE = 60000;
const DAY = 24 * 60 * MINUTE;
const HOUR = 3600000;
const D0 = Date.UTC(2023, 5, 1, 8, 0);
const INVERSE = {inverse: true, settlementCurrency: 'BTC'};

function columns(bars) {
    return {time: bars.map(b => b[0]), close: bars.map(b => b[1])};
}

// Deposit 1 BTC; buy 10,000 USD at 20,000 half way into day 1 (fee 0.0001); pay 0.00005 funding on day 2;
// sell it all at 25,000 ten minutes into day 3 (realised 0.1, fee 0.00004). Day closes 22,000, 24,000, 25,000.
const LEDGER = [
    {type: 'deposit', time: null, amount: 1, equity: 1, position: 0},
    {type: 'fill', time: D0 + DAY / 2, direction: 'buy', price: 20000, amount: 10000, fee: 0.0001, position: 10000,
        equity: 0.9999},
    {type: 'fee', time: D0 + DAY / 2, amount: 0.0001, equity: 0.9999, position: 10000},
    {type: 'funding', time: D0 + DAY + MINUTE, amount: -0.00005, equity: 0.99985, position: 10000},
    {type: 'fill', time: D0 + 2 * DAY + 10 * MINUTE, direction: 'sell', price: 25000, amount: 10000, fee: 0.00004,
        position: 0, equity: 0.99985 + 0.1 - 0.00004},
];
const BARS = columns([[D0 + DAY - MINUTE, 22000], [D0 + 2 * DAY - MINUTE, 24000], [D0 + 3 * DAY - MINUTE, 25000]]);
const WINDOW = {from_ms: D0, to_ms: D0 + 3 * DAY};

describe('daily points and marks', () => {
    test('points are the start, every daily boundary inside, and the end', () => {
        expect(rm.dailyPoints(D0, D0 + 3 * DAY, 8 * HOUR)).toEqual([D0, D0 + DAY, D0 + 2 * DAY, D0 + 3 * DAY]);
        expect(rm.dailyPoints(D0 + HOUR, D0 + DAY + 2 * HOUR, 8 * HOUR))
            .toEqual([D0 + HOUR, D0 + DAY, D0 + DAY + 2 * HOUR]);
        expect(rm.dailyPoints(Date.UTC(2023, 5, 1), Date.UTC(2023, 5, 2, 12))).toEqual([Date.UTC(2023, 5, 1),
            Date.UTC(2023, 5, 2), Date.UTC(2023, 5, 2, 12)]);
    });

    test('the mark is the last 1-minute close at or before the point', () => {
        const times = [0, MINUTE, 2 * MINUTE];
        expect(rm.lastClosedBar(times, MINUTE)).toBe(0);
        expect(rm.lastClosedBar(times, MINUTE - 1)).toBe(-1);
        expect(rm.lastClosedBar(times, 10 * MINUTE)).toBe(2);
    });

    test('equity = realised equity + unrealised P&L at the mark (inverse, by hand)', () => {
        const pts = rm.equityPoints({ledger: LEDGER, bars: BARS, spec: INVERSE, window: WINDOW,
            dayOffsetMs: 8 * HOUR});
        expect(pts.map(p => p.time)).toEqual([D0, D0 + DAY, D0 + 2 * DAY, D0 + 3 * DAY]);
        expect(pts[0].equity).toBe(1);
        expect(pts[0].mark).toBeNull();
        expect(pts[1].equity).toBeCloseTo(0.9999 + 10000 * (1 / 20000 - 1 / 22000), 12);
        expect(pts[2].equity).toBeCloseTo(0.99985 + 10000 * (1 / 20000 - 1 / 24000), 12);
        expect(pts[3].equity).toBeCloseTo(1.09981, 12);
        expect(pts.map(p => p.position)).toEqual([0, 10000, 10000, 0]);
    });

    test('scale-ins average harmonically (inverse) or arithmetically (linear); a flip restarts the average', () => {
        const ledger = [
            {type: 'deposit', time: null, equity: 1},
            {type: 'fill', time: D0, price: 100, amount: 100, position: 100, equity: 1, fee: 0},
            {type: 'fill', time: D0 + MINUTE, price: 200, amount: 100, position: 200, equity: 1, fee: 0},
            {type: 'fill', time: D0 + 2 * MINUTE, price: 150, amount: 50, position: 150, equity: 1, fee: 0},
        ];
        const bars = columns([[D0 + DAY - MINUTE, 300]]);
        const w = {from_ms: D0, to_ms: D0 + DAY};
        const inv = rm.equityPoints({ledger, bars, spec: INVERSE, window: w, dayOffsetMs: 8 * HOUR});
        const avgInv = 200 / (100 / 100 + 100 / 200);                       // 133.33; a reduction keeps it
        expect(inv[1].equity).toBeCloseTo(1 + 150 * (1 / avgInv - 1 / 300), 12);
        const lin = rm.equityPoints({ledger, bars, spec: {inverse: false, settlementCurrency: 'USDC'}, window: w,
            dayOffsetMs: 8 * HOUR});
        expect(lin[1].equity).toBeCloseTo(1 + 150 * (300 - 150), 9);
        const flip = ledger.concat([{type: 'fill', time: D0 + 3 * MINUTE, price: 120, amount: 250, position: -100,
            equity: 1, fee: 0}]);
        expect(rm.equityPoints({ledger: flip, bars, spec: INVERSE, window: w, dayOffsetMs: 8 * HOUR})[1].equity)
            .toBeCloseTo(1 - 100 * (1 / 120 - 1 / 300), 12);
        const other = [{type: 'deposit', time: null, equity: 5, currency: 'ETH'}].concat(ledger);
        expect(rm.equityPoints({ledger: other, bars, spec: INVERSE, window: w})[0].equity).toBe(1);
    });
});

describe('series metrics', () => {
    test('return, volatility, drawdown and return over drawdown on a known series', () => {
        const pts = [1, 1.2, 0.9, 1.1].map((e, i) => ({time: D0 + i * DAY, equity: e}));
        const m = rm.seriesMetrics(pts);
        const rs = [0.2, 0.9 / 1.2 - 1, 1.1 / 0.9 - 1];
        const mean = rs.reduce((a, b) => a + b) / 3;
        const sd = Math.sqrt(rs.reduce((a, r) => a + (r - mean) ** 2, 0) / 2);
        expect(m.sample).toEqual({daily_returns: 3, days: 3, start_equity: 1, end_equity: 1.1});
        expect(m.total_return.value).toBeCloseTo(0.1, 12);
        expect(m.annualised_return.value).toBeCloseTo(1.1 ** (365 / 3) - 1, 6);
        expect(m.annualised_volatility.value).toBeCloseTo(sd * Math.sqrt(365), 12);
        expect(m.max_drawdown.value).toBeCloseTo(0.25, 12);
        expect(m.return_over_max_drawdown.value).toBeCloseTo(m.annualised_return.value / 0.25, 6);
        expect(m.sharpe.value).toBeCloseTo(mean / sd * Math.sqrt(365), 12);
    });

    test('Sharpe standard error: (1 + SR^2/2 - skew SR + (kurtosis - 3)/4 SR^2) / n, daily, x sqrt(365)', () => {
        const rs = [0.01, -0.02, 0.03, 0.005, -0.01, 0.02];
        const pts = [{time: D0, equity: 1}];
        rs.forEach((r, i) => pts.push({time: D0 + (i + 1) * DAY, equity: pts[i].equity * (1 + r)}));
        const m = rm.seriesMetrics(pts);
        const n = rs.length;
        const mean = rs.reduce((a, b) => a + b) / n;
        const sd = Math.sqrt(rs.reduce((a, r) => a + (r - mean) ** 2, 0) / (n - 1));
        const m2 = rs.reduce((a, r) => a + (r - mean) ** 2, 0) / n;
        const skew = rs.reduce((a, r) => a + (r - mean) ** 3, 0) / n / m2 ** 1.5;
        const kurt = rs.reduce((a, r) => a + (r - mean) ** 4, 0) / n / m2 ** 2;
        const sr = mean / sd;
        const se = Math.sqrt((1 + sr * sr / 2 - skew * sr + (kurt - 3) / 4 * sr * sr) / n) * Math.sqrt(365);
        expect(m.sharpe.skew).toBeCloseTo(skew, 12);
        expect(m.sharpe.kurtosis).toBeCloseTo(kurt, 12);
        expect(m.sharpe.standard_error).toBeCloseTo(se, 12);
        expect(m.sharpe.risk_free_rate).toBe(0);
    });

    test('undefined figures are null with a reason, never 0 or Infinity', () => {
        const one = rm.seriesMetrics([{time: D0, equity: 1}, {time: D0 + DAY, equity: 1.1}]);
        expect(one.annualised_volatility).toMatchObject({value: null, reason: 'fewer than 2 daily returns'});
        expect(one.sharpe).toMatchObject({value: null, reason: 'fewer than 3 daily returns'});
        expect(one.return_over_max_drawdown).toMatchObject({value: null, reason: 'no drawdown'});
        const flat = rm.seriesMetrics([0, 1, 2, 3].map(i => ({time: D0 + i * DAY, equity: 1})));
        expect(flat.sharpe).toMatchObject({value: null, reason: 'daily returns have no variance'});
        expect(flat.by_year[0]).toMatchObject({n: 3, return: 0, sharpe: null});
        const empty = rm.seriesMetrics([{time: D0, equity: 1}, {time: D0, equity: 1}]);
        expect(empty.annualised_return).toMatchObject({value: null});
        const broke = rm.seriesMetrics([{time: D0, equity: 0}, {time: D0 + DAY, equity: 1}]);
        expect(broke.total_return.value).toBeNull();
    });

    test('ruin: equity at or below 0 is a -100% return and a 100% drawdown', () => {
        const m = rm.seriesMetrics([1, 0.5, -0.1, 0.2].map((e, i) => ({time: D0 + i * DAY, equity: e})));
        expect(m.total_return.value).toBeCloseTo(-0.8, 12);
        expect(m.max_drawdown.value).toBeCloseTo(1.1, 12);
        expect(rm.maxDrawdown([1, 0.5, -0.1, 0.2])).toBeCloseTo(1.1, 12);
        expect(rm.seriesMetrics([1, -1, 0.5].map((e, i) => ({time: D0 + i * DAY, equity: e}))).annualised_return
            .value).toBe(-1);
    });

    test('results by year are split at the UTC year of each return interval end, each with its n', () => {
        const start = Date.UTC(2023, 11, 30, 8);
        const pts = [1, 1.01, 1.02, 0.99, 1.0].map((e, i) => ({time: start + i * DAY, equity: e}));
        const m = rm.seriesMetrics(pts);
        expect(m.by_year.map(y => [y.year, y.n])).toEqual([[2023, 1], [2024, 3]]);
        expect(m.by_year[0].annualised_volatility).toBeNull();
        expect(m.by_year[1].return).toBeCloseTo(1.0 / 1.01 - 1, 12);
    });
});

describe('risk metrics of a run', () => {
    test('turnover, fees, funding, exposure and gross leverage, by hand', () => {
        const r = rm.computeRiskMetrics({ledger: LEDGER, bars: BARS, spec: INVERSE, window: WINDOW,
            dayOffsetMs: 8 * HOUR});
        const e = [1, 0.9999 + 10000 * (1 / 20000 - 1 / 22000), 0.99985 + 10000 * (1 / 20000 - 1 / 24000), 1.09981];
        const meanEquity = e.reduce((a, b) => a + b) / 4;
        expect(r.turnover.traded).toBeCloseTo(0.5 + 0.4, 12);
        expect(r.turnover.total).toBeCloseTo(0.9 / meanEquity, 12);
        expect(r.turnover.value).toBeCloseTo(0.9 / meanEquity * 365 / 3, 10);
        expect(r.turnover.n).toBe(2);
        expect(r.fees).toMatchObject({n: 2});
        expect(r.fees.value).toBeCloseTo(0.00014, 15);
        expect(r.funding).toMatchObject({value: -0.00005, n: 1});
        expect(r.exposure.value).toBeCloseTo((1.5 * DAY + 10 * MINUTE) / (3 * DAY), 12);
        const lev = [10000 / 22000 / e[1], 10000 / 24000 / e[2], 0];
        expect(r.average_gross_leverage.value).toBeCloseTo(lev.reduce((a, b) => a + b) / 3, 12);
        expect(r.sample.daily_returns).toBe(3);
    });

    test('a position held to the end counts to the end; a window with no mark has no gross leverage', () => {
        const ledger = LEDGER.slice(0, 2);
        const r = rm.computeRiskMetrics({ledger, bars: BARS, spec: INVERSE, window: WINDOW, dayOffsetMs: 8 * HOUR});
        expect(r.exposure.value).toBeCloseTo(2.5 / 3, 12);
        const none = rm.computeRiskMetrics({ledger, bars: {time: [], close: []}, spec: INVERSE,
            window: {from_ms: D0, to_ms: D0}, dayOffsetMs: 8 * HOUR});
        expect(none.average_gross_leverage).toMatchObject({value: null, n: 0});
        expect(none.turnover.value).toBeNull();
        expect(none.exposure.value).toBeNull();
    });
});

describe('edge branches', () => {
    test('a linear contract trades notional amount x price; no starting equity leaves the shares undefined', () => {
        const ledger = [{type: 'fill', time: D0 + MINUTE, price: 100, amount: 2, fee: 0.1, position: 2, equity: -0.1}];
        const bars = columns([[D0 + DAY - MINUTE, 110]]);
        const r = rm.computeRiskMetrics({ledger, bars, spec: {inverse: false, settlementCurrency: 'USDC'},
            window: {from_ms: D0, to_ms: D0 + DAY}, dayOffsetMs: 8 * HOUR});
        expect(r.sample.start_equity).toBe(0);
        expect(r.fees).toMatchObject({value: 0.1, share_of_start_equity: null});
        expect(r.funding).toMatchObject({value: 0, share_of_start_equity: null});
        expect(r.average_gross_leverage.value).toBeCloseTo(2 * 110 / (-0.1 + 2 * 10), 12);
    });

    test('a drawdown with no annualised return says why the ratio is empty', () => {
        const m = rm.seriesMetrics([0, 1, 0.5].map((e, i) => ({time: D0 + i * DAY, equity: e})));
        expect(m.max_drawdown.value).toBeCloseTo(0.5, 12);
        expect(m.return_over_max_drawdown).toMatchObject({value: null, reason: 'annualised return undefined'});
    });
});

describe('funding history', () => {
    let dir;
    beforeAll(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'funding-'));
    });
    afterAll(() => {
        fs.rmSync(dir, {recursive: true, force: true});
    });
    const write = (name, lines) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, lines.join('\n') + '\n');
        return file;
    };
    const HEADER = 'time_ms,interest_8h,interest_1h,index_price,prev_index_price';

    test('each hourly row becomes an 8-hour rate of 8 x interest_1h from the start of its hour', () => {
        const t = Date.UTC(2024, 0, 1, 1);
        const file = write('f.csv', [HEADER, `${t},0.0008,0.0001,1,1`, `${t + HOUR},0.0008,-0.00002,1,1`,
            `${t + 2 * HOUR},0.0008,0.00003,1,1`]);
        const out = loadFundingSeries({file, from: Date.UTC(2024, 0, 1), to: t + HOUR});
        expect(out.series).toEqual([{time_ms: t - HOUR, rate: 0.0008}, {time_ms: t, rate: -0.00016}]);
        expect(out).toMatchObject({rows: 2, first_ms: t - HOUR, last_ms: t + HOUR});
        const none = loadFundingSeries({file, from: Date.UTC(2023, 0, 1), to: Date.UTC(2023, 0, 2)});
        expect(none).toEqual({series: [], rows: 0, first_ms: null, last_ms: null});
    });

    test('a bad header or row is refused; a range into the holdout is refused before the file is read', () => {
        const bad = write('bad.csv', ['time,rate', '1,2']);
        expect(() => loadFundingSeries({file: bad, from: 0, to: HOUR})).toThrow(/must start with the header/);
        const order = write('order.csv', [HEADER, `${2 * HOUR},0,0,1,1`, `${HOUR},0,0,1,1`]);
        expect(() => loadFundingSeries({file: order, from: 0, to: 3 * HOUR})).toThrow(/line 3/);
        const odd = write('odd.csv', [HEADER, `${HOUR + 1},0,0,1,1`]);
        expect(() => loadFundingSeries({file: odd, from: 0, to: 3 * HOUR})).toThrow(/line 2/);
        expect(() => loadFundingSeries({file: path.join(dir, 'missing.csv'), from: Date.UTC(2025, 10, 30),
            to: Date.UTC(2025, 11, 2)})).toThrow(expect.objectContaining({name: 'HoldoutError'}));
    });
});
