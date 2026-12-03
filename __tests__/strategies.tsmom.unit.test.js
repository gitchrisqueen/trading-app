/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Tests for the time-series momentum benchmark (src/strategies/tsmom.js, issue #100): the signal and blend on
 * hand-built price paths, volatility targeting and the leverage cap, the rebalance band, inverse-contract sizing,
 * decisions only at the daily close with orders on the next bar, no lookahead, funding on held positions,
 * determinism, the risk guard, the refusal of any connector but the historical one, and the defaults against the
 * docs. Synthetic data only, no network.
 */

const fs = require('fs');
const path = require('path');

const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {runBacktest} = require('../src/backtest/runner');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');
const tsmom = require('../src/strategies/tsmom');
const {DAY, D0, MINUTE, dailyBars, pathFrom, toStore} = require('./fixtures/daily-path');

const {signal, targetPosition, rebalanceDecision, resolveParams, DEFAULTS} = tsmom;
const INVERSE = {inverse: true, contractSize: 10};
const SHORT = {lookbackDays: [2, 4, 6], volWindowDays: 4};

/** Map of daily closes keyed by day open time, from D0. */
function closesMap(closes) {
    return new Map(closes.map((c, i) => [D0 + i * DAY, c]));
}

/** Run the benchmark on daily closes; the replay starts at day `startDay`. */
async function run(closes, {startDay, params = {}, broker = {}, gap, days} = {}) {
    const bars = dailyBars(closes, {gap});
    const replayFrom = D0 + startDay * DAY;
    const connector = new HistoricalDataConnector({instrument: 'BTC-PERPETUAL', timeframes: ['1D'],
        replayFrom: replayFrom, store: toStore(bars), broker: Object.assign({depositBTC: 1}, broker)});
    const decisions = [];
    const result = await runBacktest({connector: connector,
        replayTo: days === undefined ? Infinity : replayFrom + days * DAY,
        engineFactory: (c, {onDecision}) => new tsmom.TsmomStrategy(c, {params, onDecision})});
    return Object.assign(result, {decisions: result.decisions, connector, replayFrom});
}

describe('signal and blend on hand-built paths', () => {
    const p = resolveParams(SHORT);

    test('a steady rise is long on every lookback: blend 1, direction long', () => {
        const closes = [100, 101, 102, 103, 104, 105, 106];
        const s = signal(closesMap(closes), D0 + 6 * DAY, p);
        expect(s.returns[2]).toBeCloseTo(106 / 104 - 1, 12);
        expect(s.returns[6]).toBeCloseTo(106 / 100 - 1, 12);
        expect(s.signs).toEqual({2: 1, 4: 1, 6: 1});
        expect(s.blend).toBe(1);
        expect(s.direction).toBe(1);
        expect(s.reason).toBeNull();
    });

    test('one negative lookback of three: blend 1/3, still long', () => {
        // 2 days back 103 (up), 4 days back 110 (down), 6 days back 100 (up)
        const closes = [100, 108, 110, 104, 103, 105, 106];
        const s = signal(closesMap(closes), D0 + 6 * DAY, p);
        expect(s.signs).toEqual({2: 1, 4: -1, 6: 1});
        expect(s.blend).toBeCloseTo(1 / 3, 12);
        expect(s.direction).toBe(1);
    });

    test('two negative of three: short, or flat when longOnly', () => {
        // 2 days back 105 (up), 4 days back 115 (down), 6 days back 110 (down)
        const down = [110, 112, 115, 111, 105, 104, 106];
        const d = signal(closesMap(down), D0 + 6 * DAY, p);
        expect(d.signs).toEqual({2: 1, 4: -1, 6: -1});
        expect(d.blend).toBeCloseTo(-1 / 3, 12);
        expect(d.direction).toBe(-1);
        const longOnly = resolveParams(Object.assign({longOnly: true}, SHORT));
        expect(signal(closesMap(down), D0 + 6 * DAY, longOnly).direction).toBe(0);
    });

    test('a zero blend is flat', () => {
        const s = signal(closesMap([100, 1, 1, 1, 100, 1, 100]), D0 + 6 * DAY,
            resolveParams({lookbackDays: [2, 6], volWindowDays: 2}));
        expect(s.signs).toEqual({2: 0, 6: 0});
        expect(s.blend).toBe(0);
        expect(s.direction).toBe(0);
        expect(targetPosition({direction: s.direction, weight: 1, equity: 1, price: 100, spec: INVERSE})).toBe(0);
    });

    test('a missing close back in a lookback or the volatility window skips the decision', () => {
        const m = closesMap([100, 101, 102, 103, 104, 105, 106]);
        m.delete(D0 + 2 * DAY);
        expect(signal(m, D0 + 6 * DAY, p).reason).toBe('no daily close 4 days back');
        const m2 = closesMap([100, 101, 102, 103, 104, 105, 106]);
        m2.delete(D0 + 3 * DAY);
        expect(signal(m2, D0 + 6 * DAY, p).reason).toMatch(/volatility window \(3 days back\)/);
    });
});

describe('volatility targeting and the leverage cap', () => {
    test('realised volatility is the sample sd of daily log returns x sqrt(365); weight = target / vol', () => {
        // Log returns alternate +a, -a over 4 days: mean 0, sample sd = a * sqrt(4 / 3)
        const a = 0.05;
        const closes = [100];
        for (let i = 0; i < 6; i++) {
            closes.push(closes[i] * Math.exp(i % 2 ? -a : a));
        }
        const s = signal(closesMap(closes), D0 + 6 * DAY, resolveParams(SHORT));
        const vol = a * Math.sqrt(4 / 3) * Math.sqrt(365);
        expect(s.realisedVol).toBeCloseTo(vol, 12);
        expect(s.weight).toBeCloseTo(0.2 / vol, 12);
        expect(s.weight).toBeLessThan(1);
    });

    test('low volatility is capped at maxLeverage; zero volatility takes the cap', () => {
        const calm = pathFrom(100, 7, [1.001, 1.0011]);
        const s = signal(closesMap(calm), D0 + 6 * DAY, resolveParams(SHORT));
        expect(0.2 / s.realisedVol).toBeGreaterThan(1);
        expect(s.weight).toBe(1);
        const flat = signal(closesMap([100, 100, 100, 100, 100, 100, 100]), D0 + 6 * DAY, resolveParams(SHORT));
        expect(flat.realisedVol).toBe(0);
        expect(flat.weight).toBe(1);
        const capped = signal(closesMap(calm), D0 + 6 * DAY,
            resolveParams(Object.assign({maxLeverage: 0.5}, SHORT)));
        expect(capped.weight).toBe(0.5);
    });
});

describe('sizing in instrument units', () => {
    test('inverse contract: USD = equity x price x weight, rounded down to whole 10-USD contracts', () => {
        expect(targetPosition({direction: 1, weight: 0.5, equity: 1, price: 30000, spec: INVERSE})).toBe(15000);
        // 1 x 30019 x 0.5 = 15009.5 USD -> 1500 contracts -> 15000
        expect(targetPosition({direction: 1, weight: 0.5, equity: 1, price: 30019, spec: INVERSE})).toBe(15000);
        expect(targetPosition({direction: -1, weight: 0.25, equity: 2, price: 30000, spec: INVERSE})).toBe(-15000);
    });

    test('linear contract: base units = equity x weight / price, rounded down to the contract size', () => {
        const linear = {inverse: false, contractSize: 0.001};
        // 10,000 USDC x 0.3 / 150 = 20 SOL
        expect(targetPosition({direction: 1, weight: 0.3, equity: 10000, price: 150, spec: linear}))
            .toBeCloseTo(20, 10);
        // 1,000 x 1 / 3 = 333.333... -> 333.333
        expect(targetPosition({direction: 1, weight: 1, equity: 1000, price: 3, spec: linear})).toBe(333.333);
    });

    test('no equity or no price gives no position', () => {
        expect(targetPosition({direction: 1, weight: 1, equity: 0, price: 100, spec: INVERSE})).toBe(0);
        expect(targetPosition({direction: 1, weight: 1, equity: 1, price: 0, spec: INVERSE})).toBe(0);
    });
});

describe('one equity of position', () => {
    test('inverse: equity x price USD; linear: equity / price base units', () => {
        expect(tsmom.oneTimesEquity({equity: 2, price: 30000, spec: INVERSE})).toBe(60000);
        expect(tsmom.oneTimesEquity({equity: 3000, price: 150, spec: {inverse: false}})).toBe(20);
    });
});

describe('rebalance band', () => {
    const units = 30000;                                  // one equity's worth in USD
    test('inside the band holds; outside trades; a direction change always trades', () => {
        expect(rebalanceDecision({current: 10000, target: 10000, equityUnits: units, band: 0.1}))
            .toEqual({trade: false, reason: 'at target'});
        expect(rebalanceDecision({current: 10000, target: 12990, equityUnits: units, band: 0.1}))
            .toEqual({trade: false, reason: 'inside band'});
        expect(rebalanceDecision({current: 10000, target: 13010, equityUnits: units, band: 0.1}))
            .toEqual({trade: true, reason: 'outside band'});
        expect(rebalanceDecision({current: 1000, target: 0, equityUnits: units, band: 0.1}))
            .toEqual({trade: true, reason: 'direction change'});
        expect(rebalanceDecision({current: 1000, target: -1000, equityUnits: units, band: 0.1}).trade).toBe(true);
        expect(rebalanceDecision({current: 0, target: 10, equityUnits: units, band: 0.1}).trade).toBe(true);
    });
});

describe('parameters', () => {
    test('unknown keys and bad values are refused', () => {
        expect(() => resolveParams({lookback: [1]})).toThrow(/Unknown tsmom parameter lookback/);
        expect(() => resolveParams([])).toThrow(/must be an object/);
        expect(() => resolveParams({lookbackDays: []})).toThrow(/lookbackDays/);
        expect(() => resolveParams({lookbackDays: [1.5]})).toThrow(/lookbackDays/);
        expect(() => resolveParams({volWindowDays: 1})).toThrow(/volWindowDays/);
        expect(() => resolveParams({annualisationDays: 0})).toThrow(/annualisationDays/);
        expect(() => resolveParams({targetVol: 0})).toThrow(/targetVol/);
        expect(() => resolveParams({maxLeverage: Infinity})).toThrow(/maxLeverage/);
        expect(() => resolveParams({rebalanceBand: 1})).toThrow(/rebalanceBand/);
        expect(() => resolveParams({longOnly: 'yes'})).toThrow(/longOnly/);
        expect(() => resolveParams({stopBelowEquityFraction: 1})).toThrow(/stopBelowEquityFraction/);
        expect(resolveParams({stopBelowEquityFraction: 0.5}).stopBelowEquityFraction).toBe(0.5);
    });

    test('the defaults are the values docs/benchmark-tsmom.md lists, and the history needed follows from them', () => {
        const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'benchmark-tsmom.md'), 'utf8');
        const m = /<!-- tsmom-defaults:start -->\s*```json\s*([\s\S]*?)```\s*<!-- tsmom-defaults:end -->/.exec(doc);
        expect(m).not.toBeNull();
        expect(JSON.parse(m[1])).toEqual(JSON.parse(JSON.stringify(DEFAULTS)));
        expect(tsmom.historyDays(resolveParams())).toBe(85);
    });

    test('warm-up starts historyDays + 1 days back, on the 08:00 UTC boundary', () => {
        const p = resolveParams();
        expect(tsmom.warmupStart(D0, p)).toBe(D0 - 86 * DAY);
        expect(tsmom.warmupStart(D0 + 3 * 3600000, p)).toBe(D0 - 86 * DAY);
        expect(tsmom.warmupStart(D0, p, {barOffsetsMinutes: {}})).toBe(Date.UTC(2023, 2, 7));
    });
});

describe('backtest only', () => {
    test('refuses any connector but the historical one, so it cannot start against the live connector', () => {
        expect(() => new tsmom.TsmomStrategy(new FakeDataConnector()))
            .toThrow(/runs only on the HistoricalDataConnector/);
        expect(() => new tsmom.TsmomStrategy({})).toThrow(/HistoricalDataConnector/);
    });
});

describe('replayed through the run loop', () => {
    // 20 rising days, then 10 falling days, then rising again
    const closes = pathFrom(20000, 20, [1.02, 1.01]).concat(pathFrom(20000 * 1.3, 10, [0.97])).slice(0, 30)
        .concat(pathFrom(20000, 12, [1.03]));

    test('decides once a day at the daily close; orders fill at the next bar open, never the signal bar', async () => {
        const r = await run(closes, {startDay: 8, params: SHORT, broker: {slippageTicks: 2}});
        expect(r.decisions.length).toBeGreaterThan(20);
        for (const d of r.decisions) {
            expect((d.time - D0) % DAY).toBe(0);                // 08:00 UTC, the end of the daily bar
            expect(d.time).toBe(d.bar_time + DAY);
        }
        const places = r.requests.filter(q => q.method === 'placeOrder');
        expect(places.length).toBeGreaterThan(1);
        const fills = r.ledger.filter(e => e.type === 'fill');
        // The order of the last daily close has no later bar to fill on
        expect(fills.length).toBeGreaterThanOrEqual(places.length - 1);
        expect(fills.length).toBeGreaterThan(1);
        places.forEach((q) => {
            const decision = r.decisions.find(d => d.time === q.time);
            expect(decision.action).toBe('trade');
            expect(q.args[1]).toMatch(/^(buy|sell)_market$/);
            expect(q.args[4]).toBe('tsmom|rebalance');
        });
        fills.forEach((f, i) => {
            const q = places[i];
            const decision = r.decisions.find(d => d.time === q.time);
            expect(f.time).toBe(q.time);                          // the 08:00 bar, after the 07:59 signal bar
            const k = r.connector.store.time.indexOf(f.time);
            const slip = (f.direction === 'buy' ? 1 : -1) * 2 * 0.5;
            expect(f.price).toBe(r.connector.store.open[k] + slip);
            expect(f.price).not.toBe(decision.close);
        });
    });

    test('inverse sizing in the run: the first order is equity x price x weight, rounded down', async () => {
        const r = await run(closes, {startDay: 8, params: SHORT});
        const first = r.decisions.find(d => d.action === 'trade');
        const expected = Math.floor(first.equity * first.close * first.weight / 10) * 10;
        expect(first.equity).toBe(1);
        expect(first.target_position).toBe(first.direction * expected);
        const order = r.requests.find(q => q.method === 'placeOrder');
        expect(order.args[2]).toBe(expected);
    });

    test('no lookahead: altering or appending future bars leaves earlier decisions and fills unchanged', async () => {
        const base = await run(closes, {startDay: 8, params: SHORT});
        const cut = D0 + 30 * DAY;
        const altered = closes.slice(0, 30).concat(closes.slice(30).map((c, i) => c * (i % 2 ? 0.5 : 1.8)))
            .concat([1, 999999, 5]);
        const other = await run(altered, {startDay: 8, params: SHORT});
        const before = (xs) => xs.filter(x => x.time !== null && x.time <= cut);
        expect(before(other.decisions)).toEqual(before(base.decisions));
        expect(before(other.ledger)).toEqual(before(base.ledger));
        expect(before(other.requests)).toEqual(before(base.requests));
        expect(other.decisions.length).toBeGreaterThan(base.decisions.length);
    });

    test('determinism: the same data gives the same ledger hash', async () => {
        const a = await run(closes, {startDay: 8, params: SHORT});
        const b = await run(closes, {startDay: 8, params: SHORT});
        expect(a.ledgerHash).toBe(b.ledgerHash);
        expect(a.ledgerHash).toMatch(/^[0-9a-f]{64}$/);
    });

    test('funding is charged on held positions only, at the broker formula', async () => {
        const rate = 0.0001;
        const r = await run(closes, {startDay: 8, params: SHORT, broker: {fundingRate8h: rate}});
        const funding = r.ledger.filter(e => e.type === 'funding');
        expect(funding.length).toBeGreaterThan(0);
        expect(r.account.funding_modelled).toBe(true);
        // Every funding row is on a bar where the position before it was open; the first is checked by hand
        const firstFill = r.ledger.find(e => e.type === 'fill');
        const f = funding[0];
        expect(f.time).toBeGreaterThan(firstFill.time);
        const k = r.connector.store.time.indexOf(f.time);
        const open = r.connector.store.open[k];
        const size = firstFill.position;
        expect(f.amount).toBeCloseTo(-Math.sign(size) * rate * (Math.abs(size) / open) * (MINUTE / (8 * 3600000)),
            15);
        const flat = await run(closes, {startDay: 8, params: SHORT, broker: {fundingRate8h: rate}, days: 0.5});
        expect(flat.ledger.filter(e => e.type === 'funding')).toEqual([]);
    });

    test('longOnly never holds a short', async () => {
        const r = await run(closes, {startDay: 8, params: Object.assign({longOnly: true}, SHORT)});
        expect(r.ledger.filter(e => e.type === 'fill').every(e => e.position >= 0)).toBe(true);
        expect(r.decisions.some(d => d.signs && d.direction === 0 && d.blend < 0)).toBe(true);
    });

    test('a decision with a missing daily close is skipped and keeps the position', async () => {
        const bars = dailyBars(closes).filter(b => b.time < D0 + 10 * DAY || b.time >= D0 + 11 * DAY);
        const connector = new HistoricalDataConnector({instrument: 'BTC-PERPETUAL', timeframes: ['1D'],
            replayFrom: D0 + 8 * DAY, store: toStore(bars)});
        const result = await runBacktest({connector,
            engineFactory: (c, o) => new tsmom.TsmomStrategy(c, {params: SHORT, onDecision: o.onDecision})});
        const skipped = result.decisions.filter(d => d.action === 'skip');
        expect(skipped.length).toBeGreaterThan(0);
        expect(skipped[0].reason).toMatch(/no daily close/);
        expect(skipped.every(d => d.target_position === d.current_position)).toBe(true);
    });

    test('the risk guard flattens and stops once equity falls below its floor; it is off by default', async () => {
        // Up for 10 days (long), then a crash: the long loses
        const crash = pathFrom(20000, 12, [1.02]).concat(pathFrom(20000 * 1.2, 15, [0.85]));
        const off = await run(crash, {startDay: 8, params: SHORT});
        expect(off.decisions.some(d => d.action === 'stopped')).toBe(false);
        const on = await run(crash, {startDay: 8, params: Object.assign({stopBelowEquityFraction: 0.97}, SHORT)});
        const i = on.decisions.findIndex(d => /risk guard/.test(d.reason));
        expect(i).toBeGreaterThan(-1);
        expect(on.decisions[i].action).toBe('stopped');
        expect(on.decisions[i].current_position).not.toBe(0);
        expect(on.decisions[i].equity).toBeLessThan(0.97);
        expect(on.decisions[i].target_position).toBe(0);
        expect(on.decisions.slice(i + 1).every(d => d.action === 'stopped')).toBe(true);
        expect(on.connector.broker.getPosition().size).toBe(0);
        const lastPlace = on.requests.filter(q => q.method === 'placeOrder').pop();
        expect(lastPlace.time).toBe(on.decisions[i].time);
    });

    test('a strategy built without onDecision still decides and trades', async () => {
        const connector = new HistoricalDataConnector({instrument: 'BTC-PERPETUAL', timeframes: ['1D'],
            replayFrom: D0 + 8 * DAY, store: toStore(dailyBars(closes))});
        const result = await runBacktest({connector,
            engineFactory: (c) => new tsmom.TsmomStrategy(c, {params: SHORT})});
        expect(result.requests.filter(q => q.method === 'placeOrder').length).toBeGreaterThan(0);
        expect(result.decisions).toEqual([]);
    });

    test('flattening an account that is already flat sends no order', async () => {
        const connector = new HistoricalDataConnector({instrument: 'BTC-PERPETUAL', timeframes: ['1D'],
            replayFrom: D0 + 8 * DAY, store: toStore(dailyBars(closes))});
        const strategy = new tsmom.TsmomStrategy(connector, {params: SHORT});
        await strategy._order(0, 0);
        expect(connector.requests).toEqual([]);
        await expect(strategy.drain()).resolves.toBeUndefined();
    });
});
