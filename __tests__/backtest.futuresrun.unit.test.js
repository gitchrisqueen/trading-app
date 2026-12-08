/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The CME futures run pieces (issue #458): the broker's per-contract fees and rolls at the next open, the linear
 * marks, the trade-date daily bar, the read guard, the calendar check and the pre-registered costs. Synthetic data
 * only; no network.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const {backAdjust} = require('../src/backtest/backadjust');
const {alignToTicks} = require('../src/backtest/datedrun');
const {rollFills} = require('../src/backtest/cmecontinuous');
const {Aggregator} = require('../src/backtest/aggregator');
const {sessionBucket, sessionBounds} = require('../src/backtest/cmesessions');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const futuresRun = require('../src/backtest/futuresrun');
const {writeCmeScenario} = require('./fixtures/cme-scenario');

const {FuturesConnector, runSpec, rollOpens, firstNoticeDate, PREREGISTERED_COSTS} = futuresRun;

const MIN = 60000;
// Wednesday 2024-01-10 00:00 UTC is Tuesday 18:00 CT: inside the Globex session of trade date 2024-01-10
const T0 = Date.UTC(2024, 0, 10, 0, 0);
const ROLL_BAR = 6;
const ROLL_AT = T0 + ROLL_BAR * MIN;
const OLD = 'ESH4';
const NEW = 'ESM4';
const I = 'ES-DATED';

function flat(level, n = 12, skip = []) {
    const bars = [];
    for (let i = 0; i < n; i++) {
        if (skip.includes(i)) continue;
        bars.push({time: T0 + i * MIN, open: level, high: level + 1, low: level - 1, close: level, volume: 1});
    }
    const col = (k) => Float64Array.from(bars.map(b => b[k]));
    return {store: {length: bars.length, time: col('time'), open: col('open'), high: col('high'), low: col('low'),
        close: col('close'), volume: col('volume')}, rows: bars};
}

/** ES at 4000 on the old contract and 4010 on the new one: the engine reads 4000 throughout. */
function series({skipOld = []} = {}) {
    const old = flat(4000, 12, skipOld);
    const neu = flat(4010);
    const s = alignToTicks(backAdjust({bars: {[OLD]: old.store, [NEW]: neu.store},
        rolls: [{atMs: ROLL_AT, from: OLD, to: NEW}], initial: OLD}), 0.25);
    s.rollOpens = rollOpens(s, {[OLD]: old.rows, [NEW]: neu.rows});
    return s;
}

function connector(s, fee = 2.30) {
    return new FuturesConnector({instrument: I, instrumentSpec: runSpec('ES'), timeframes: [15], replayFrom: T0,
        series: s, venue: HistoricalDataConnector.VENUES.cme, broker: {deposits: {USD: 1000000},
            fillRule: 'trade_through', slippageTicks: 2, feePerSideUsd: fee, root: 'ES'}});
}

async function step(c, i) {
    const bar = c.barAt(i);
    c.processBar(bar);
    await c.deliverOrderUpdates();
    await c.fireClosedBars(c.closeBar(bar));
    await c.deliverOrderUpdates();
}

const fillsOf = (c) => c.broker.getLedger().filter(e => e.type === 'fill');

describe('the broker and the connector of a futures run', () => {
    async function acrossRoll(side = 'buy', s = series()) {
        const c = connector(s);
        await step(c, 0);
        await c.placeOrder(I, `${side}_market`, 500, 0, 'a|entry');      // 10 contracts of 50 units
        await step(c, 1);
        const long = side === 'buy';
        await c.placeOrder(I, long ? 'sell_stop_market' : 'buy_stop_market', 500, long ? 3990 : 4010, 'a|stop', true);
        for (let i = 2; i <= ROLL_BAR; i++) await step(c, i);
        return c;
    }

    test('every fill pays the fee per contract per side, whatever its price', async () => {
        const c = await acrossRoll();
        const entry = fillsOf(c)[0];
        expect(entry).toMatchObject({direction: 'buy', amount: 500, price: 4000.5, currency: 'USD'});
        expect(entry.fee).toBeCloseTo(10 * 2.30, 12);
    });

    test('a long rolls at the next open: two fills with the fee and the slippage of rollFills', async () => {
        const c = await acrossRoll();
        const fills = fillsOf(c).filter(f => f.roll);
        const want = rollFills({roll: {from: OLD, to: NEW, fromPrice: 4000, toPrice: 4010}, side: 'long', qty: 10,
            facts: {tickSize: 0.25, tickValue: 12.5}, slippageTicks: 2, feeTable: {ES: {usdPerSide: 2.30}}});
        expect(fills.map(f => [f.label, f.direction, f.price, f.amount, f.contract])).toEqual([
            [`roll:${OLD}>${NEW}|rollclose`, 'sell', 3999.5, 500, OLD],
            [`roll:${OLD}>${NEW}|rollopen`, 'buy', 4010.5, 500, NEW]]);
        expect(fills[0].fee + fills[1].fee).toBeCloseTo(want.feesUsd, 12);
        // The close realises the old contract's P&L in USD: 500 units x (3999.5 - 4000.5)
        expect(fills[0].realized_pnl).toBeCloseTo(-500, 9);
        expect(c.broker.getPositionFor(I)).toMatchObject({size: 500, average_price: 4010.5});
        const f = futuresRun.summarise(c);
        expect(f.rolls[0]).toMatchObject({position: 500, fill_from_price: 4000, fill_to_price: 4010,
            fill_from_source: 'open'});
        expect(f.roll_cost_usd).toBeCloseTo(want.costUsd, 9);
        expect(want.costUsd).toBeCloseTo(2 * 10 * (2.30 + 2 * 12.5), 9);
        // a series built without settlements (this hand-built one) has no roll reference to report (#555)
        expect(f.roll_reference).toBeNull();
    });

    test('a short rolls the other way round', async () => {
        const c = await acrossRoll('sell');
        const fills = fillsOf(c).filter(f => f.roll);
        expect(fills.map(f => [f.direction, f.price])).toEqual([['buy', 4000.5], ['sell', 4009.5]]);
        expect(c.broker.getPositionFor(I).size).toBe(-500);
    });

    test('the stop keeps its distance: it moves to the new contract by the roll difference', async () => {
        const c = await acrossRoll();
        const stop = [...c.broker._orders.values()].find(o => o.label === 'a|stop' && o.order_state === 'untriggered');
        expect(stop.stop_price).toBe(4000);
        expect((await c.getOpenOrders(I)).result[0].stop_price).toBe(3990);
    });

    test('the account is marked linearly at the held contract\'s raw close, in USD', async () => {
        const c = await acrossRoll();
        const p = c.broker.getPositionFor(I);
        expect(c.getAccountTotal('USD') - c.broker.getEquity('USD')).toBeCloseTo(p.size * (4010 - 4010.5), 9);
        expect(c.marksLinear).toBe(true);
    });

    test('the old contract with no bar in the roll\'s minute: its reference close, said so', () => {
        const s = series({skipOld: [ROLL_BAR]});
        expect(s.rollOpens[`${OLD}>${NEW}`]).toMatchObject({oldPrice: 4000, newPrice: 4010,
            oldSource: 'reference_close', time: ROLL_AT});
    });

    test('the sizing spec carries the per-contract fee as a rate at the last raw close', async () => {
        const c = connector(series());
        await step(c, 0);
        expect(c.getInstrumentSpec(I)).toMatchObject({inverse: false, tickSize: 0.25, contractSize: 50,
            settlementCurrency: 'USD'});
        expect(c.getInstrumentSpec(I).takerFee * 50 * 4000).toBeCloseTo(2.30, 12);
    });

    test('a broker without the fee is refused', () => {
        expect(() => connector(series(), null)).toThrow(/feePerSideUsd/);
    });

    test('the connector of the generic run still refuses a linear spec', () => {
        expect(() => new HistoricalDataConnector({instrument: I, instrumentSpec: runSpec('ES'), timeframes: [15],
            replayFrom: T0, store: flat(1).store})).toThrow(/linear contract/);
    });
});

describe('the trade-date daily bar', () => {
    test('a minute belongs to the session of its trade date, 17:00 CT to 16:00 CT', () => {
        const b = sessionBounds('2024-01-10');
        expect(sessionBucket(T0)).toEqual({open: b.openMs, close: b.closeMs});
        expect(() => sessionBucket(Date.UTC(2024, 0, 13, 12))).toThrow(/outside every Globex session/);
    });

    test('the aggregator builds one daily bar per session through its bucket rule', () => {
        const agg = new Aggregator({timeframes: [1440], bucketFns: {1440: sessionBucket}});
        const b = sessionBounds('2024-01-10');
        const out = [];
        out.push(...agg.push({time: b.openMs, open: 1, high: 2, low: 0.5, close: 1.5}));
        expect(out).toEqual([]);
        // The session's last minute closes the bar at 16:00 CT, not at a UTC midnight
        out.push(...agg.push({time: b.closeMs - MIN, open: 1.5, high: 3, low: 1, close: 2}));
        expect(out.map(e => e.bar)).toMatchObject([{time: b.openMs, open: 1, high: 3, low: 0.5, close: 2}]);
        expect(() => new Aggregator({timeframes: [1440], bucketFns: {1440: 5}})).toThrow(/must be a function/);
    });

    test('the cme venue gives the connector that rule for 1D', () => {
        expect(HistoricalDataConnector.VENUES.cme.bucketFns[1440]).toBe(sessionBucket);
        const c = new FuturesConnector({instrument: I, instrumentSpec: runSpec('ES'), timeframes: ['1D', 15],
            replayFrom: T0, series: series(), venue: HistoricalDataConnector.VENUES.cme,
            broker: {deposits: {USD: 1000000}, feePerSideUsd: 2.30, root: 'ES'}});
        // The daily bar holding 18:00 CT closes at 16:00 CT the next day, the session's close; 15 minutes stay UTC
        expect(c._aggregator.closeTime(1440, T0)).toBe(sessionBounds('2024-01-10').closeMs);
        expect(c._aggregator.closeTime(15, T0)).toBe(T0 + 15 * MIN);
    });
});

describe('contracts and costs', () => {
    test('gold\'s first notice day is the last business day before the contract month (Good Friday skipped)', () => {
        expect(firstNoticeDate(Date.UTC(2024, 3, 26, 17))).toBe('2024-03-28');
        expect(firstNoticeDate(Date.UTC(2024, 11, 27, 17))).toBe('2024-11-29');
    });

    test('the run spec is linear in USD, one unit per dollar per point, for each root', () => {
        expect(runSpec('NQ')).toMatchObject({name: 'NQ-DATED', inverse: false, tickSize: 0.25, contractSize: 20});
        expect(runSpec('GC')).toMatchObject({name: 'GC-DATED', tickSize: 0.1, contractSize: 100});
        expect(() => runSpec('CL')).toThrow(/root must be one of/);
    });

    test('the pre-registered costs are the ones section 5 of the futures pre-registration fixes', () => {
        const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'go-no-go', 'preregistration-futures.md'),
            'utf8');
        for (const root of ['ES', 'NQ', 'GC']) {
            const line = doc.split('\n').find(l => l.startsWith(`  | ${root} |`));
            const fee = /\| \*\*(\d+\.\d{2})\*\* \|/.exec(line)[1];
            expect(PREREGISTERED_COSTS[root].feePerSideUsd).toBe(Number(fee));
            expect(line).toContain(`**${PREREGISTERED_COSTS[root].slippageTicks} ticks**`);
        }
        expect(futuresRun.PREREGISTERED_EQUITY_USD).toBe(1000000);
        expect(doc).toMatch(/USD 1,000,000 per cell/);
    });
});

describe('the data a run reads', () => {
    let dir;
    let fixture;

    beforeAll(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'futuresrun-'));
        fixture = writeCmeScenario(path.join(dir, 'cme'));
    });

    afterAll(() => {
        fs.rmSync(dir, {recursive: true, force: true});
    });

    const range = () => ({dataset: fixture.dataset, root: 'ES', from: fixture.need - futuresRun.WARMUP_MARGIN_MS,
        to: Date.parse(fixture.to)});

    test('bars come only through the futures read guard, and never with an approval id', () => {
        const calls = [];
        jest.isolateModules(() => {
            jest.doMock('../src/backtest/futuresguard', () => {
                const real = jest.requireActual('../src/backtest/futuresguard');
                return Object.assign({}, real, {loadFuturesBars: (o) => {
                    calls.push(o);
                    return real.loadFuturesBars(o);
                }});
            });
            require('../src/backtest/futuresrun').loadSeries(range());
        });
        expect(calls.map(o => path.basename(path.dirname(o.manifestPath)))).toEqual(['ESZ3', 'ESH4']);
        expect(calls.every(o => !('approvalId' in o) && o.to === range().to)).toBe(true);
    });

    test('the series rolls by volume at the next open and its offset is whole ticks', () => {
        const s = futuresRun.loadSeries(range());
        expect(s.contracts).toEqual(['ESZ3', 'ESH4']);
        expect(s.rolls).toMatchObject([{from: 'ESZ3', to: 'ESH4', gap: -2.5, tickOffsetAfter: -2.5,
            atMs: sessionBounds('2023-12-07').openMs}]);
        expect(s.rollOpens['ESZ3>ESH4']).toMatchObject({oldPrice: 100, newPrice: 102.5, oldSource: 'open'});
    });

    test('a GC load that starts in the last days of the leading month starts on the next contract (issue #560)', () => {
        // In this synthetic scenario GCQ3 leads on volume until 2023-09-06; its first notice day is 2023-07-31, so
        // 2023-07-26 has 3 left
        const gc = writeCmeScenario(path.join(dir, 'gc-start'), {root: 'GC', start: Date.UTC(2023, 6, 26)});
        const s = futuresRun.loadSeries({dataset: gc.dataset, root: 'GC', from: Date.UTC(2023, 6, 26),
            to: Date.parse(gc.to)});
        expect(s.schedule.held[0]).toEqual({tradeDate: '2023-07-26', contract: 'GCZ3'});
        expect(s.schedule.rolls).toMatchObject([{from: 'GCZ3', to: 'GCG4'}]);
    });

    test('settlements are read through the guard, with the bars\' range and no approval id (#555)', () => {
        const calls = [];
        jest.isolateModules(() => {
            jest.doMock('../src/backtest/futuresguard', () => {
                const real = jest.requireActual('../src/backtest/futuresguard');
                return Object.assign({}, real, {loadFuturesSettlements: (o) => {
                    calls.push(o);
                    return real.loadFuturesSettlements(o);
                }});
            });
            require('../src/backtest/futuresrun').loadSeries(range());
        });
        expect(calls).toEqual([{dataset: fixture.dataset, from: range().from, to: range().to}]);
    });

    test('the roll gap is the final settlement spread of the decision date when both legs have one (#555)', () => {
        // decided 2023-12-06: old ESZ3 settles 100, new ESH4 103, so the gap is -3, not the minute's -2.5
        const settled = writeCmeScenario(path.join(dir, 'settled'), {settlements: [
            {symbol: 'ESZ3', sessionDate: '2023-12-06', price: 100, flags: 7},
            {symbol: 'ESH4', sessionDate: '2023-12-06', price: 103, flags: 7},
            // another date, and a row without the final flag, are not used
            {symbol: 'ESZ3', sessionDate: '2023-12-05', price: 1, flags: 7},
            {symbol: 'ESH4', sessionDate: '2023-12-05', price: 2, flags: 6}]});
        const s = futuresRun.loadSeries(Object.assign(range(), {dataset: settled.dataset}));
        expect(s.rolls).toMatchObject([{from: 'ESZ3', to: 'ESH4', gap: -3, minuteGap: -2.5, gapSource: 'given',
            tickOffsetAfter: -3}]);
        expect(s.rollReference).toMatchObject({rule: 'final-settlement-spread', rolls: 1, from_settlement: 1,
            fallbacks: 0, fallback_rolls: []});
        // the fills at the roll are still the two contracts' own opens
        expect(s.rollOpens['ESZ3>ESH4']).toMatchObject({oldPrice: 100, newPrice: 102.5, oldSource: 'open'});
        // one leg without a final settlement on the decision date: the minute rule, counted
        const half = writeCmeScenario(path.join(dir, 'half'), {settlements: [
            {symbol: 'ESZ3', sessionDate: '2023-12-06', price: 100, flags: 7},
            {symbol: 'ESH4', sessionDate: '2023-12-06', price: 103, flags: 2}]});
        const h = futuresRun.loadSeries(Object.assign(range(), {dataset: half.dataset}));
        expect(h.rolls[0].gap).toBe(-2.5);
        expect(h.rollReference).toMatchObject({from_settlement: 0, fallbacks: 1,
            fallback_rolls: [{decision_date: '2023-12-06', missing: ['ESH4']}]});
    });

    test('a dataset manifest that does not list settlements.csv is refused', () => {
        const bare = writeCmeScenario(path.join(dir, 'bare'));
        const file = path.join(bare.dataset, 'manifest.json');
        const top = JSON.parse(fs.readFileSync(file, 'utf8'));
        delete top.files['settlements.csv'];
        fs.writeFileSync(file, JSON.stringify(top));
        expect(() => futuresRun.provenance(Object.assign(range(), {dataset: bare.dataset})))
            .toThrow(expect.objectContaining({code: 'BAD_MANIFEST'}));
        expect(() => futuresRun.loadSeries(Object.assign(range(), {dataset: bare.dataset})))
            .toThrow(expect.objectContaining({code: 'SHA_MISMATCH'}));
    });

    test('a range that reaches the futures holdout is refused before a manifest is read', () => {
        expect(() => futuresRun.provenance(Object.assign(range(), {dataset: path.join(dir, 'none'),
            to: Date.UTC(2025, 11, 1, 0, 1)}))).toThrow(expect.objectContaining({code: 'HOLDOUT'}));
    });

    test('a weekday with no bar and no calendar entry stops the run', () => {
        const gap = writeCmeScenario(path.join(dir, 'gap'), {skipDates: ['2023-11-14']});
        expect(() => futuresRun.loadSeries(Object.assign(range(), {dataset: gap.dataset})))
            .toThrow(/does not reconcile.*2023-11-14/);
    });

    test('data that ends early inside the range stops the run too', () => {
        const late = writeCmeScenario(path.join(dir, 'late'), {skipDates: ['2024-01-08', '2024-01-09']});
        expect(() => futuresRun.loadSeries(Object.assign(range(), {dataset: late.dataset})))
            .toThrow(expect.objectContaining({code: 'CALENDAR', message: expect.stringMatching(
                /no bars and not in the table on 2024-01-08, 2024-01-09/)}));
    });

    test('a contract manifest that differs from the dataset manifest is refused', () => {
        const bad = writeCmeScenario(path.join(dir, 'bad'));
        fs.appendFileSync(path.join(bad.dataset, 'ES', 'ESH4', 'manifest.json'), ' ');
        expect(() => futuresRun.provenance(Object.assign(range(), {dataset: bad.dataset})))
            .toThrow(expect.objectContaining({code: 'SHA_MISMATCH'}));
    });

    test('a dataset manifest that is not JSON, or not a CME dataset, is refused', () => {
        const bad = path.join(dir, 'badtop');
        fs.mkdirSync(bad);
        fs.writeFileSync(path.join(bad, 'manifest.json'), '{');
        expect(() => futuresRun.provenance(Object.assign(range(), {dataset: bad})))
            .toThrow(/not valid JSON/);
        fs.writeFileSync(path.join(bad, 'manifest.json'), JSON.stringify({format: 'deribit', files: {}}));
        expect(() => futuresRun.provenance(Object.assign(range(), {dataset: bad})))
            .toThrow(/not a CME futures dataset/);
    });

    test('a range after every listed contract expired has nothing to read', () => {
        expect(() => futuresRun.provenance(Object.assign(range(), {from: Date.UTC(2024, 5, 1),
            to: Date.UTC(2024, 6, 1)}))).toThrow(/No ES contract of the dataset covers the range/);
    });

    test('a held contract whose data ends before its roll stops the run', () => {
        let error;
        jest.isolateModules(() => {
            jest.doMock('../src/backtest/cmecontinuous', () => {
                const real = jest.requireActual('../src/backtest/cmecontinuous');
                return Object.assign({}, real, {continuousSeries: (o) => Object.assign(real.continuousSeries(o),
                    {stoppedBefore: {from: 'ESZ3', to: 'ESH4'}})});
            });
            try {
                require('../src/backtest/futuresrun').loadSeries(range());
            } catch (e) {
                error = e;
            }
        });
        expect(error).toMatchObject({code: 'SHORT_SERIES'});
        expect(error.message).toMatch(/ESZ3 ends before its roll into ESH4/);
    });

    test('a missing dataset names the fetch', () => {
        expect(() => futuresRun.provenance(Object.assign(range(), {dataset: path.join(dir, 'none')})))
            .toThrow(expect.objectContaining({code: 'NO_DATA'}));
    });
});
