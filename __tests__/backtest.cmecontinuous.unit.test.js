/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

const cont = require('../src/backtest/cmecontinuous');
const contracts = require('../src/backtest/cmecontracts');
const {sessionBounds, tradeDate} = require('../src/backtest/cmesessions');
const {frontMonthSchedule, REFUSE_DAYS} = require('../src/backtest/cmerolls');
const {ExpiryError} = require('../src/backtest/datedfutures');

const MIN = 60000;

/** Monday to Friday dates from `from` to `to` inclusive. */
function weekdays(from, to) {
    const out = [];
    for (let t = Date.parse(from); t <= Date.parse(to); t += 86400000) {
        const dow = new Date(t).getUTCDay();
        if (dow !== 0 && dow !== 6) out.push(new Date(t).toISOString().slice(0, 10));
    }
    return out;
}

/**
 * Synthetic minute bars for one contract: the first 3 and the last 3 minutes of each session. The price of a date is
 * `base + dayIndex`, so each contract is a straight line and two contracts differ by a constant basis.
 */
function contractBars(dates, base, edit = (bar) => bar) {
    const rows = [];
    dates.forEach((date, d) => {
        const {openMs, closeMs} = sessionBounds(date);
        const times = [0, 1, 2].map((i) => openMs + i * MIN).concat([3, 2, 1].map((i) => closeMs - i * MIN));
        for (const time of times) {
            const p = base + d;
            rows.push(edit({time, open: p, high: p + 1, low: p - 0.5, close: p + 0.25, volume: 5}));
        }
    });
    return rows;
}

const DATES = weekdays('2024-03-04', '2024-03-22');
const CONTRACTS = {ESH4: {lastTradeDate: '2024-03-15'}, ESM4: {lastTradeDate: '2024-06-21'}};
const BASIS = 7.3;

/** Volume: ESH4 leads until the session of `flipOn`, ESM4 from then on. */
function volumes(flipOn) {
    const out = {};
    for (const d of DATES) out[d] = d >= flipOn ? {ESH4: 100, ESM4: 900} : {ESH4: 900, ESM4: 100};
    return out;
}

function fixture(flipOn = '2024-03-05', edit) {
    const schedule = frontMonthSchedule({tradeDates: DATES, volumes: volumes(flipOn), contracts: CONTRACTS});
    const minuteBars = {ESH4: contractBars(DATES, 5000, edit), ESM4: contractBars(DATES, 5000 + BASIS, edit)};
    return {schedule, minuteBars};
}

describe('definition record to contract facts', () => {
    const es = {symbol: 'ESH4', tickSize: '0.25', pointValue: '50', unitOfMeasure: 'IPNT', currency: 'USD'};

    test('ES, NQ and GC rows map to {symbol, tickSize, tickValue}', () => {
        expect(cont.definitionToContract(es)).toEqual({symbol: 'ESH4', tickSize: 0.25, tickValue: 12.5});
        expect(cont.definitionToContract({...es, symbol: 'NQM4', pointValue: '20'}))
            .toEqual({symbol: 'NQM4', tickSize: 0.25, tickValue: 5});
        expect(cont.definitionToContract({symbol: 'GCQ4', tickSize: '0.1', pointValue: '100', unitOfMeasure: 'TRYOZ',
            currency: 'USD'})).toEqual({symbol: 'GCQ4', tickSize: 0.1, tickValue: 10});
    });

    test('a unit that does not support the mapping refuses, including an empty one', () => {
        for (const unitOfMeasure of ['', 'OZT', 'USD', undefined]) {
            expect(() => cont.definitionToContract({...es, unitOfMeasure})).toThrow(/does not support reading/);
        }
        expect(() => cont.definitionToContract({...es, symbol: 'GCM4', tickSize: '0.1', pointValue: '100'}))
            .toThrow(/GC needs TRYOZ/);
        // the code first assumed for gold; the real definitions say TRYOZ (issue #435)
        expect(() => cont.definitionToContract({symbol: 'GCQ4', tickSize: '0.1', pointValue: '100',
            unitOfMeasure: 'OZT', currency: 'USD'})).toThrow(/GC needs TRYOZ/);
    });

    test('a currency, a number or a value that disagrees with the specification refuses', () => {
        expect(() => cont.definitionToContract({...es, currency: 'EUR'})).toThrow(/must be USD/);
        expect(() => cont.definitionToContract({...es, tickSize: '0'})).toThrow(/positive decimal/);
        expect(() => cont.definitionToContract({...es, pointValue: '5e1'})).toThrow(/positive decimal/);
        expect(() => cont.definitionToContract({...es, pointValue: '20'})).toThrow(/disagrees with the specification/);
        expect(() => cont.definitionToContract(null)).toThrow(/must be an object/);
        expect(() => cont.definitionToContract({...es, symbol: 'CLH4'})).toThrow(/must look like/);
    });
});

describe('continuous series over a roll week', () => {
    test('the volume roll lands at the next session open and the adjusted series is continuous', () => {
        const {schedule, minuteBars} = fixture('2024-03-05');
        expect(schedule.rolls).toHaveLength(1);
        expect(schedule.rolls[0]).toMatchObject({decisionDate: '2024-03-05', effectiveDate: '2024-03-06',
            from: 'ESH4', to: 'ESM4', reason: 'volume'});
        const s = cont.continuousSeries({minuteBars, schedule});
        // the roll is the open of 6 March's session: Tuesday 5 March 17:00 CST, 23:00 UTC
        const atMs = Date.UTC(2024, 2, 5, 23, 0);
        expect(s.rolls).toHaveLength(1);
        expect(s.rolls[0]).toMatchObject({atMs, from: 'ESH4', to: 'ESM4'});
        // the reference minute is the last minute of the session just ended: 15:59 CST, 21:59 UTC
        expect(s.rolls[0].refTimeMs).toBe(Date.UTC(2024, 2, 5, 21, 59));
        expect(s.rolls[0].fromPrice).toBe(5000 + 1 + 0.25);
        expect(s.rolls[0].toPrice).toBe(5000 + BASIS + 1 + 0.25);
        expect(s.rolls[0].gap).toBeCloseTo(-BASIS, 9);
        const first = [...s.time].findIndex((t) => t >= atMs);
        // raw prices for fills are the held contract's own, adjusted prices for zones continue the old level
        expect(cont.heldBar(s, first - 1).contract).toBe('ESH4');
        const after = cont.heldBar(s, first);
        expect(after.contract).toBe('ESM4');
        expect(after.raw.open).toBe(5000 + BASIS + 2);
        expect(after.adjusted.open).toBeCloseTo(5000 + 2, 9);
        expect(after.offset).toBeCloseTo(-BASIS, 9);
        expect(s.minAdjustedLow).toBeGreaterThan(4900);
    });

    test('an adjusted price is kept off the tick grid, never rounded to it', () => {
        const {schedule, minuteBars} = fixture('2024-03-05');
        const s = cont.continuousSeries({minuteBars, schedule});
        const last = cont.heldBar(s, s.length - 1);
        // the raw close is 5007.3 + 18 + 0.25 and the adjusted close is the old contract's level, 5000 + 18 + 0.25
        expect(last.raw.close).toBe(5000 + BASIS + DATES.length - 1 + 0.25);
        expect(last.adjusted.close).toBeCloseTo(5000 + DATES.length - 1 + 0.25, 9);
        // the shift is 7.3, which is 29.2 ticks: the adjusted series keeps it exactly
        expect((last.raw.close - last.adjusted.close) / 0.25).toBeCloseTo(29.2, 9);
        expect(Math.abs(last.offset / 0.25 % 1)).toBeGreaterThan(0.1);
    });

    test('a roll on a Monday reaches back across the weekend for its reference minute', () => {
        // the flip on Friday 8 March decides a roll for Monday 11 March, whose session opens on Sunday evening
        const {schedule, minuteBars} = fixture('2024-03-08');
        expect(schedule.rolls[0]).toMatchObject({decisionDate: '2024-03-08', effectiveDate: '2024-03-11'});
        const s = cont.continuousSeries({minuteBars, schedule});
        expect(s.rolls[0].atMs).toBe(Date.UTC(2024, 2, 10, 22, 0)); // Sunday 17:00 CDT
        expect(s.rolls[0].refTimeMs).toBe(Date.UTC(2024, 2, 8, 21, 59)); // Friday 15:59 CST
        expect(s.rolls[0].atMs - s.rolls[0].refTimeMs).toBeGreaterThan(60 * MIN);
        expect(() => cont.continuousSeries({minuteBars, schedule, maxLookbackBars: 60})).toThrow(/share no minute/);
    });

    test('a forced roll keeps the old contract out of its last 5 trade dates', () => {
        // volume never leaves ESH4; it expires 15 March, so the fifth-from-last trade date (11 March) is refused
        const schedule = frontMonthSchedule({tradeDates: DATES, volumes: volumes('2099-01-01'),
            contracts: CONTRACTS});
        expect(schedule.rolls).toHaveLength(1);
        expect(schedule.rolls[0]).toMatchObject({reason: 'forced', from: 'ESH4', to: 'ESM4'});
        const minuteBars = {ESH4: contractBars(DATES, 5000), ESM4: contractBars(DATES, 5000 + BASIS)};
        const s = cont.continuousSeries({minuteBars, schedule});
        const held = (i) => cont.heldBar(s, i);
        for (let i = 0; i < s.length; i++) {
            const date = tradeDate(s.time[i]);
            const left = DATES.filter((d) => d > date && d <= CONTRACTS.ESH4.lastTradeDate).length;
            if (held(i).contract === 'ESH4') expect(left).toBeGreaterThanOrEqual(REFUSE_DAYS);
        }
        expect(new Set(s.contract)).toEqual(new Set([0, 1]));
        // the last ESH4 session is the one before the forced roll; ESM4 holds from the refused date on
        expect(schedule.rolls[0].effectiveDate).toBe('2024-03-11');
        expect(schedule.held.find((h) => h.tradeDate === '2024-03-08').contract).toBe('ESH4');
        expect(schedule.held.find((h) => h.tradeDate === '2024-03-11').contract).toBe('ESM4');
    });

    test('a next contract that is itself inside its last 5 trade dates refuses the roll', () => {
        const near = {ESH4: {lastTradeDate: '2024-03-15'}, ESM4: {lastTradeDate: '2024-03-20'}};
        expect(() => frontMonthSchedule({tradeDates: DATES, volumes: volumes('2024-03-05'), contracts: near}))
            .toThrow(ExpiryError);
    });

    test('there is no look-ahead: bars and gap before a roll do not depend on data after it', () => {
        const base = fixture('2024-03-05');
        const full = cont.continuousSeries(base);
        const atMs = full.rolls[0].atMs;
        // every bar at or after the roll changed, and the volumes after the decision date flipped
        const changed = fixture('2024-03-05', (bar) => (bar.time >= atMs ? {...bar, open: bar.open + 123,
            high: bar.high + 123, low: bar.low + 123, close: bar.close + 321} : bar));
        const other = cont.continuousSeries(changed);
        const n = [...full.time].findIndex((t) => t >= atMs);
        expect(n).toBeGreaterThan(0);
        for (const key of ['time', 'open', 'high', 'low', 'close', 'rawOpen', 'rawClose', 'offset']) {
            expect(Array.from(other[key].subarray(0, n))).toEqual(Array.from(full[key].subarray(0, n)));
        }
        expect(other.rolls[0].gap).toBe(full.rolls[0].gap);
        // a series that stops at the roll is a prefix of the full one
        const cut = cont.continuousSeries({...base, toMs: atMs});
        expect(cut.length).toBe(n);
        expect(Array.from(cut.close)).toEqual(Array.from(full.close.subarray(0, n)));
        // the schedule's decision on a date uses no later volume
        const later = volumes('2024-03-05');
        for (const d of DATES.filter((x) => x > '2024-03-05')) later[d] = {ESH4: 1, ESM4: 1};
        const again = frontMonthSchedule({tradeDates: DATES, volumes: later, contracts: CONTRACTS});
        expect(again.rolls[0]).toEqual(base.schedule.rolls[0]);
    });

    test('the futures holdout is refused: a late toMs, and any bar at or after 2025-12-01', () => {
        const schedule = {held: [{tradeDate: '2025-11-25', contract: 'ESZ5'}], rolls: []};
        const ok = {time: Date.UTC(2025, 10, 28, 12), open: 1, high: 2, low: 1, close: 2, volume: 1};
        expect(cont.continuousSeries({minuteBars: {ESZ5: [ok]}, schedule}).length).toBe(1);
        const late = {...ok, time: Date.UTC(2025, 11, 1)};
        expect(() => cont.continuousSeries({minuteBars: {ESZ5: [ok, late]}, schedule})).toThrow(/futures holdout/);
        expect(() => cont.continuousSeries({minuteBars: {ESZ5: [ok]}, schedule, toMs: Date.UTC(2025, 11, 2)}))
            .toThrow(/futures holdout/);
        expect(() => cont.continuousSeries({minuteBars: {ESZ5: [ok]}, schedule, toMs: NaN})).toThrow(/holdout/);
        // a bar exactly one minute before the boundary is read; a bar with no usable time refuses
        const edge = {...ok, time: Date.UTC(2025, 11, 1) - MIN};
        expect(cont.continuousSeries({minuteBars: {ESZ5: [edge]}, schedule}).length).toBe(1);
        for (const time of [NaN, undefined, '2025-12-02']) {
            expect(() => cont.continuousSeries({minuteBars: {ESZ5: [{...ok, time}]}, schedule}))
                .toThrow(/not a finite number/);
        }
    });

    test('a bad schedule or bars refuse', () => {
        expect(() => cont.continuousSeries({minuteBars: {}, schedule: {held: [], rolls: []}})).toThrow(/frontMonth/);
        expect(() => cont.continuousSeries({minuteBars: {ESH4: 1}, schedule: {held: [{contract: 'ESH4'}], rolls: []}}))
            .toThrow(/must be an array/);
        expect(() => cont.heldBar({length: 1}, 5)).toThrow(/no bar 5/);
    });
});

describe('roll cost: two fills on raw prices, each with fee and slippage', () => {
    const roll = {from: 'ESH4', to: 'ESM4', fromPrice: 5000.25, toPrice: 5007.5};
    const es = {tickSize: 0.25, tickValue: 12.5};

    test('a long position sells the old contract and buys the new one, against it by the slippage', () => {
        const r = cont.rollFills({roll, side: 'long', qty: 2, facts: es, slippageTicks: 1});
        expect(r.legs).toEqual([
            {action: 'close', contract: 'ESH4', side: 'sell', qty: 2, refPrice: 5000.25, price: 5000, feeUsd: 4.56,
                slippageUsd: 25},
            {action: 'open', contract: 'ESM4', side: 'buy', qty: 2, refPrice: 5007.5, price: 5007.75, feeUsd: 4.56,
                slippageUsd: 25},
        ]);
        expect(r.feesUsd).toBeCloseTo(9.12, 9);
        expect(r.slippageUsd).toBe(50);
        expect(r.costUsd).toBeCloseTo(59.12, 9);
    });

    test('a short position buys the old contract and sells the new one', () => {
        const r = cont.rollFills({roll, side: 'short', qty: 1, facts: es, slippageTicks: 2});
        expect(r.legs.map((l) => [l.action, l.side, l.price])).toEqual([['close', 'buy', 5000.75],
            ['open', 'sell', 5007]]);
        expect(r.costUsd).toBeCloseTo(2 * 2.28 + 2 * 2 * 12.5, 9);
    });

    test('gold uses its own fee and tick value, and zero slippage costs only the fees', () => {
        const gc = {from: 'GCJ4', to: 'GCM4', fromPrice: 2000.1, toPrice: 2010.3};
        const r = cont.rollFills({roll: gc, side: 'long', qty: 3, facts: {tickSize: 0.1, tickValue: 10},
            slippageTicks: 0});
        expect(r.slippageUsd).toBe(0);
        expect(r.costUsd).toBeCloseTo(2 * 3 * 2.55, 9);
        expect(cont.rollFills({roll: gc, side: 'long', qty: 1, facts: {tickSize: 0.1, tickValue: 10},
            slippageTicks: 3}).slippageUsd).toBe(60);
    });

    test('a caller table is used, a table without a figure refuses and bad input refuses', () => {
        const table = {ES: {usdPerSide: 5}};
        expect(cont.rollFills({roll, side: 'long', qty: 1, facts: es, slippageTicks: 0, feeTable: table}).feesUsd)
            .toBe(10);
        expect(() => cont.rollFills({roll, side: 'long', qty: 1, facts: es, slippageTicks: 0,
            feeTable: {ES: {usdPerSide: null, source: 'x'}}})).toThrow(/not filled in/);
        const base = {roll, side: 'long', qty: 1, facts: es, slippageTicks: 1};
        expect(() => cont.rollFills({...base, side: 'flat'})).toThrow(/long or short/);
        expect(() => cont.rollFills({...base, qty: 0})).toThrow(/whole number/);
        expect(() => cont.rollFills({...base, qty: 1.5})).toThrow(/whole number/);
        expect(() => cont.rollFills({...base, slippageTicks: undefined})).toThrow(/slippageTicks/);
        expect(() => cont.rollFills({...base, slippageTicks: -1})).toThrow(/slippageTicks/);
        expect(() => cont.rollFills({...base, roll: {from: 'ESH4', to: 'ESM4'}})).toThrow(/series.rolls/);
        expect(() => cont.rollFills({...base, roll: undefined})).toThrow(/series.rolls/);
        expect(() => cont.rollFills({...base, roll: {...roll, to: 'NQM4'}})).toThrow(/one root/);
    });

    test('facts of another root, or a tick that is not the root\'s, refuse', () => {
        const gc = {from: 'GCJ4', to: 'GCM4', fromPrice: 2000.1, toPrice: 2010.3};
        const base = {roll: gc, side: 'long', qty: 1, slippageTicks: 1};
        expect(() => cont.rollFills({...base, facts: {...es, symbol: 'ESH4'}})).toThrow(/do not belong to the GC/);
        expect(() => cont.rollFills({...base, facts: es})).toThrow(/do not match GC: tickSize, tickValue/);
        expect(() => cont.rollFills({...base, facts: undefined})).toThrow(/do not belong/);
        const ok = cont.rollFills({...base, facts: {symbol: 'GCJ4', tickSize: 0.1, tickValue: 10}});
        expect(ok.slippageUsd).toBe(20);
    });

    test('a fee table with a negative or non-numeric figure refuses', () => {
        for (const bad of [-1, NaN, '1.5']) {
            expect(() => contracts.perSideFee('ES', {ES: {usdPerSide: bad}})).toThrow(/0 or more/);
        }
    });

    test('a roll taken from a built series prices on that roll\'s reference prices', () => {
        const {schedule, minuteBars} = fixture('2024-03-05');
        const s = cont.continuousSeries({minuteBars, schedule});
        const r = cont.rollFills({roll: s.rolls[0], side: 'long', qty: 1, facts: es, slippageTicks: 1});
        expect(r.legs[0].refPrice).toBe(s.rolls[0].fromPrice);
        expect(r.legs[1].refPrice).toBe(s.rolls[0].toPrice);
        expect(r.legs[1].price - r.legs[0].price).toBeCloseTo(BASIS + 0.5, 9);
    });
});

describe('fee table (issue #436)', () => {
    test('each root has a sourced figure that is the sum of its parts, read on 2026-12-08', () => {
        for (const root of ['ES', 'NQ', 'GC']) {
            const fee = contracts.FEES[root];
            expect(fee.usdPerSide).toBeCloseTo(fee.exchangeUsd + fee.nfaUsd + fee.brokerUsd + fee.clearingUsd, 9);
            expect(fee.clearingUsd).toBe(0.4); // the top of the source's 0.05 to 0.40 range
            expect(fee).toMatchObject({readOn: '2026-12-08', verified: false, source: contracts.FEE_SOURCES.schedule});
            expect(contracts.perSideFee(root)).toBe(fee.usdPerSide);
        }
        expect(contracts.perSideFee('ES')).toBe(2.28);
        expect(contracts.perSideFee('NQ')).toBe(2.28);
        expect(contracts.perSideFee('GC')).toBe(2.55);
        expect(contracts.FEE_SOURCES.schedule).toMatch(/^https:\/\//);
    });
});
