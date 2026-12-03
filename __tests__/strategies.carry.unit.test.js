/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Tests for the funding-carry benchmark (src/strategies/carry.js, issue #101): the signal on hand-built hourly
 * funding rows (window, boundary row, coverage), the entry and exit thresholds, short-only sizing of an inverse
 * contract, funding received by the broker while short, no lookahead in funding or bars, determinism, the refusal of
 * any connector but the historical one and of a contract that is not an inverse perpetual, and the defaults against
 * the docs. Synthetic data only, no network.
 */

const fs = require('fs');
const path = require('path');

const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {runBacktest} = require('../src/backtest/runner');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');
const carry = require('../src/strategies/carry');
const {DAY, D0, dailyBars, pathFrom, toStore} = require('./fixtures/daily-path');

const {signal, direction, resolveParams, DEFAULTS, HOUR_MS: HOUR} = carry;
const SHORT = {lookbackDays: 2};

/** Hourly funding rows (time_ms = END of the hour) from `from` (exclusive) to `to` (inclusive). */
function hourly(from, to, rate) {
    const rows = [];
    for (let t = from + HOUR; t <= to; t += HOUR) {
        rows.push({time_ms: t, interest_1h: typeof rate === 'function' ? rate(t) : rate, interest_8h: 0});
    }
    return rows;
}

/** The broker series for the same rows (fundinghistory.js, loadFundingSeries). */
function seriesOf(rows) {
    return rows.map(r => ({time_ms: r.time_ms - HOUR, rate: 8 * r.interest_1h}));
}

/** Run the benchmark on daily closes from D0; the replay starts at day `startDay`. */
async function run(closes, rows, {startDay = 3, params = SHORT, days} = {}) {
    const replayFrom = D0 + startDay * DAY;
    const connector = new HistoricalDataConnector({instrument: 'BTC-PERPETUAL', timeframes: ['1D'],
        replayFrom: replayFrom, store: toStore(dailyBars(closes)),
        broker: {depositBTC: 1, fundingSeries: seriesOf(rows.filter(r => r.time_ms > replayFrom))}});
    const result = await runBacktest({connector: connector,
        replayTo: days === undefined ? Infinity : replayFrom + days * DAY,
        engineFactory: (c, {onDecision}) => new carry.CarryStrategy(c, {params, onDecision, fundingRows: rows})});
    return Object.assign(result, {connector, replayFrom});
}

describe('signal on hand-built funding rows', () => {
    const p = resolveParams(SHORT);
    const now = D0 + 5 * DAY;

    test('annualised = mean of the hourly rows in (now - lookback, now] x 24 x 365', () => {
        const rows = hourly(D0, D0 + 10 * DAY, 0.00001);
        const s = signal(rows, now, p);
        expect(s.rows).toBe(48);
        expect(s.coverage).toBe(1);
        expect(s.annualised).toBeCloseTo(0.00001 * 24 * 365, 12);
        expect(s.reason).toBeNull();
    });

    test('the row ending exactly at now counts; a row after now and the row ending at now - lookback do not', () => {
        const base = hourly(D0, D0 + 10 * DAY, 0);
        const spike = (t) => base.map(r => (r.time_ms === t ? Object.assign({}, r, {interest_1h: 0.48}) : r));
        expect(signal(spike(now), now, p).annualised).toBeCloseTo(0.48 / 48 * 24 * 365, 10);
        expect(signal(spike(now + HOUR), now, p).annualised).toBe(0);
        expect(signal(spike(now - 2 * DAY), now, p).annualised).toBe(0);
        expect(signal(spike(now - 2 * DAY + HOUR), now, p).annualised).toBeGreaterThan(0);
    });

    test('fewer than minCoverage of the hours known: skip, with the count', () => {
        const rows = hourly(D0, D0 + 10 * DAY, 0.00001).filter((r, i) => i % 4 !== 0);
        const s = signal(rows, now, p);
        expect(s.coverage).toBeLessThan(0.9);
        expect(s.annualised).toBeNull();
        expect(s.reason).toMatch(/funding known for \d+ of the last 48 hours/);
        expect(signal(rows, now, resolveParams({lookbackDays: 2, minCoverage: 0.7})).annualised).not.toBeNull();
        expect(signal([], now, p).reason).toMatch(/0 of the last 48 hours/);
    });
});

describe('entry and exit thresholds: short or flat, never long', () => {
    const p = resolveParams();

    test('flat goes short only above the entry threshold; short stays short above the exit threshold', () => {
        expect(direction(0.06, false, p)).toBe(-1);
        expect(direction(0.05, false, p)).toBe(0);
        expect(direction(0.03, false, p)).toBe(0);
        expect(direction(0.03, true, p)).toBe(-1);
        expect(direction(0, true, p)).toBe(0);
        expect(direction(-0.5, true, p)).toBe(0);
        expect(direction(-0.5, false, p)).toBe(0);
    });
});

describe('parameters', () => {
    test('unknown keys and bad values are refused', () => {
        expect(() => resolveParams(null)).toThrow(/must be an object/);
        expect(() => resolveParams([])).toThrow(/must be an object/);
        expect(() => resolveParams({bogus: 1})).toThrow(/Unknown carry parameter bogus/);
        expect(() => resolveParams({lookbackDays: 0})).toThrow(/lookbackDays must be a whole number/);
        expect(() => resolveParams({annualisationDays: 1.5})).toThrow(/annualisationDays/);
        expect(() => resolveParams({entryThresholdAnnualised: 'x'})).toThrow(/entryThresholdAnnualised/);
        expect(() => resolveParams({exitThresholdAnnualised: Infinity})).toThrow(/exitThresholdAnnualised/);
        expect(() => resolveParams({exitThresholdAnnualised: 0.1})).toThrow(/must not be above/);
        expect(() => resolveParams({minCoverage: 0})).toThrow(/minCoverage/);
        expect(() => resolveParams({weight: 1.5})).toThrow(/never leverage/);
        expect(() => resolveParams({rebalanceBand: 1})).toThrow(/rebalanceBand/);
        expect(resolveParams({weight: 0.5}).weight).toBe(0.5);
    });

    test('the defaults are the values docs/benchmark-carry.md lists', () => {
        const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'benchmark-carry.md'), 'utf8');
        const m = /<!-- carry-defaults:start -->\s*```json\s*([\s\S]*?)```\s*<!-- carry-defaults:end -->/.exec(doc);
        expect(m).not.toBeNull();
        expect(JSON.parse(m[1])).toEqual(JSON.parse(JSON.stringify(DEFAULTS)));
    });

    test('warm-up starts a day before the daily bar holding the replay start; funding starts lookbackDays back', () => {
        const p = resolveParams();
        expect(carry.warmupStart(D0, p)).toBe(D0 - DAY);
        expect(carry.warmupStart(D0 + 3 * HOUR, p)).toBe(D0 - DAY);
        expect(carry.warmupStart(D0, p, {barOffsetsMinutes: {}})).toBe(Date.UTC(2023, 4, 31));
        expect(carry.fundingFrom(D0, p)).toBe(D0 - 7 * DAY);
    });
});

describe('backtest only, inverse perpetual only', () => {
    test('refuses any connector but the historical one, so it cannot start against the live connector', () => {
        expect(() => new carry.CarryStrategy(new FakeDataConnector(), {fundingRows: []}))
            .toThrow(/runs only on the HistoricalDataConnector/);
        expect(() => new carry.CarryStrategy({})).toThrow(/HistoricalDataConnector/);
    });

    test('refuses to start without funding rows, or on a contract that is not an inverse perpetual', () => {
        const fake = (instrument, inverse) => Object.assign(Object.create(HistoricalDataConnector.prototype),
            {instrument, getInstrumentSpec: () => ({inverse, contractSize: 10, settlementCurrency: 'BTC'})});
        expect(() => new carry.CarryStrategy(fake('BTC-PERPETUAL', true), {})).toThrow(/needs the hourly funding/);
        expect(() => new carry.CarryStrategy(fake('BTC_USDC-PERPETUAL', false), {fundingRows: []}))
            .toThrow(/inverse \(coin-margined\) perpetual/);
        expect(() => new carry.CarryStrategy(fake('BTC-27JUN25', true), {fundingRows: []}))
            .toThrow(/inverse \(coin-margined\) perpetual/);
    });

    test('nothing in the live app or the engine builds it', () => {
        const root = path.join(__dirname, '..', 'src');
        const files = ['app.js'].concat(fs.readdirSync(path.join(root, 'engine')).map(f => path.join('engine', f)));
        for (const f of files) {
            expect(fs.readFileSync(path.join(root, f), 'utf8')).not.toMatch(/strategies\/carry|CarryStrategy/);
        }
    });
});

describe('replayed through the run loop', () => {
    // 12 days that rise 2% a day, then 6 that fall 3% a day
    const closes = pathFrom(20000, 12, [1.02]).concat(pathFrom(20000 * 1.02 ** 12, 6, [0.97]).slice(1));
    const end = D0 + closes.length * DAY;
    const positive = hourly(D0 - 5 * DAY, end, 0.00001);

    test('positive funding: short 1x equity in USD at the first daily close, rounded down to 10 USD contracts; ' +
        'the broker credits funding while short; never long', async () => {
        const r = await run(closes, positive);
        const first = r.decisions[0];
        expect(first).toMatchObject({strategy: 'carry', time: r.replayFrom + DAY, action: 'trade',
            reason: 'direction change', direction: -1, current_position: 0, funding_rows: 48});
        expect(first.annualised_funding).toBeCloseTo(0.0876, 10);
        expect(first.target_position).toBe(-Math.floor(first.equity * first.close / 10) * 10);
        const fills = r.ledger.filter(e => e.type === 'fill');
        expect(fills[0]).toMatchObject({direction: 'sell', amount: -first.target_position});
        // Filled at the next bar's open (the 08:00 bar), never at the signal bar's close
        expect(fills[0].time).toBe(first.time);
        expect(r.ledger.filter(e => e.position !== undefined).every(e => e.position <= 0)).toBe(true);
        const funding = r.ledger.filter(e => e.type === 'funding');
        expect(funding.length).toBeGreaterThan(0);
        expect(funding.every(e => e.amount > 0 && e.position < 0)).toBe(true);
    });

    test('the hedge holds as the price moves: later days are at target, no resizing', async () => {
        const r = await run(closes, positive);
        expect(r.decisions.slice(1).every(d => d.action === 'hold' && d.target_position === -21220)).toBe(true);
        // The account's USD value (BTC equity x price) stays put while the price rises 2% a day and then falls
        const usd = r.decisions.map(d => d.equity * d.close);
        expect(Math.max(...usd) / Math.min(...usd) - 1).toBeLessThan(0.001);
        expect(r.requests.filter(q => q.method === 'placeOrder').length).toBe(1);
    });

    test('zero or negative funding: never trades', async () => {
        for (const rate of [0, -0.00001]) {
            const r = await run(closes, hourly(D0 - 5 * DAY, end, rate));
            expect(r.requests.filter(q => q.method === 'placeOrder')).toEqual([]);
            expect(r.decisions.every(d => d.action === 'hold' && d.direction === 0)).toBe(true);
        }
    });

    test('funding turning negative closes the short; it does not open a long', async () => {
        const turn = D0 + 8 * DAY;
        const rows = hourly(D0 - 5 * DAY, end, (t) => (t <= turn ? 0.00001 : -0.00002));
        const r = await run(closes, rows);
        const close = r.decisions.find(d => d.current_position < 0 && d.action === 'trade');
        expect(close).toMatchObject({direction: 0, target_position: 0, reason: 'direction change'});
        expect(r.connector.getPosition().size).toBe(0);
        expect(r.ledger.filter(e => e.position !== undefined).every(e => e.position <= 0)).toBe(true);
    });

    test('a day with too little funding history is skipped and keeps the position', async () => {
        const gap = hourly(D0 - 5 * DAY, end, 0.00001).filter(r => r.time_ms <= D0 + 6 * DAY ||
            r.time_ms > D0 + 7 * DAY + 12 * HOUR);
        const r = await run(closes, gap);
        const skipped = r.decisions.filter(d => d.action === 'skip');
        expect(skipped.length).toBeGreaterThan(0);
        expect(skipped.every(d => d.target_position === d.current_position && d.current_position < 0)).toBe(true);
    });

    test('no lookahead: changing later funding rows and later bars leaves earlier decisions and the ledger prefix',
        async () => {
            const cut = D0 + 9 * DAY;
            const a = await run(closes, positive);
            const laterRows = positive.map(r => (r.time_ms > cut ? Object.assign({}, r, {interest_1h: -0.001}) : r));
            const laterCloses = closes.map((c, i) => (D0 + i * DAY >= cut ? c * 0.5 : c));
            const b = await run(laterCloses, laterRows);
            const before = (ds) => ds.filter(d => d.time <= cut);
            expect(before(b.decisions)).toEqual(before(a.decisions));
            expect(before(a.decisions).length).toBe(6);
            const prefix = (l) => l.filter(e => e.time === null || e.time < cut);
            expect(prefix(b.ledger)).toEqual(prefix(a.ledger));
            expect(b.ledger).not.toEqual(a.ledger);
        });

    test('determinism: the same data gives the same ledger hash', async () => {
        const a = await run(closes, positive);
        const b = await run(closes, positive);
        expect(a.ledgerHash).toBe(b.ledgerHash);
    });

    test('a strategy built without onDecision still decides and trades', async () => {
        const connector = new HistoricalDataConnector({instrument: 'BTC-PERPETUAL', timeframes: ['1D'],
            replayFrom: D0 + 3 * DAY, store: toStore(dailyBars(closes)), broker: {depositBTC: 1}});
        const result = await runBacktest({connector, replayTo: Infinity,
            engineFactory: (c) => new carry.CarryStrategy(c, {params: SHORT, fundingRows: positive})});
        expect(result.requests.filter(q => q.method === 'placeOrder').length).toBe(1);
    });
});
