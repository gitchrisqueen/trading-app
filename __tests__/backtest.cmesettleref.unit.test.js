/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Unit tests for src/backtest/cmesettleref.js and its use in cmecontinuous.js and backadjust.js (issue #555): the
 * roll reference is the final settlement spread of the decision date, with the minute rule as a counted fallback and a
 * refusal of any settlement assumed published at or after the roll. Synthetic fixtures only; no network.
 */
const ref = require('../src/backtest/cmesettleref');
const cont = require('../src/backtest/cmecontinuous');
const {backAdjust} = require('../src/backtest/backadjust');
const {sessionBounds} = require('../src/backtest/cmesessions');
const {frontMonthSchedule} = require('../src/backtest/cmerolls');

const MIN = 60000;

function weekdays(from, to) {
    const out = [];
    for (let t = Date.parse(from); t <= Date.parse(to); t += 86400000) {
        const dow = new Date(t).getUTCDay();
        if (dow !== 0 && dow !== 6) out.push(new Date(t).toISOString().slice(0, 10));
    }
    return out;
}

/** The first 3 and last 3 minutes of each session; a contract's price on date index d is `base + d`. */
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

function fixture(flipOn = '2024-03-05', edit) {
    const volumes = {};
    for (const d of DATES) volumes[d] = d >= flipOn ? {ESH4: 100, ESM4: 900} : {ESH4: 900, ESM4: 100};
    const schedule = frontMonthSchedule({tradeDates: DATES, volumes, contracts: CONTRACTS});
    const minuteBars = {ESH4: contractBars(DATES, 5000, edit), ESM4: contractBars(DATES, 5000 + BASIS, edit)};
    return {schedule, minuteBars};
}

const final = (symbol, sessionDate, price, flags = 7) => ({symbol, sessionDate, price, flags});
/** Decision date 2024-03-05: old ESH4 settles 5001, new ESM4 5008.5, a spread of -7.5 (the minute gap is -7.3). */
const SETTLED = [final('ESH4', '2024-03-05', 5001), final('ESM4', '2024-03-05', 5008.5)];
const code = (fn) => {
    try {
        fn();
    } catch (err) {
        return err.code;
    }
    return 'allowed';
};

describe('the roll gap is the final settlement spread of the decision date', () => {
    test('old minus new settlement replaces the minute gap; the minute gap is kept beside it', () => {
        const {schedule, minuteBars} = fixture();
        const s = cont.continuousSeries({minuteBars, schedule, settlements: SETTLED, root: 'ES'});
        expect(s.rolls).toHaveLength(1);
        expect(s.rolls[0].gap).toBe(5001 - 5008.5);
        expect(s.rolls[0].minuteGap).toBeCloseTo(-BASIS, 9);
        expect(s.rolls[0].gapSource).toBe('given');
        expect(s.rolls[0].offsetAfter).toBe(-7.5);
        // the reference minute and its prices still describe the minute (rollFills and the roll-gap report use them)
        expect(s.rolls[0].refTimeMs).toBe(Date.UTC(2024, 2, 5, 21, 59));
        const first = [...s.time].findIndex((t) => t >= s.rolls[0].atMs);
        expect(cont.heldBar(s, first).adjusted.open).toBe(5000 + BASIS + 2 - 7.5);
        expect(s.rollReference).toEqual({rule: 'final-settlement-spread', root: 'ES', published_at_ct: '15:30 CT',
            rolls: 1, from_settlement: 1, fallbacks: 0, fallback_rolls: []});
    });

    test('the sign: a new contract above the old gives a negative gap, as the minute rule does', () => {
        const {schedule, minuteBars} = fixture();
        const plain = cont.continuousSeries({minuteBars, schedule});
        const settled = cont.continuousSeries({minuteBars, schedule, settlements: SETTLED, root: 'ES'});
        expect(Math.sign(settled.rolls[0].gap)).toBe(Math.sign(plain.rolls[0].gap));
        // an equal spread gives the same series as the minute rule, bar for bar
        const equal = [final('ESH4', '2024-03-05', 5001.25), final('ESM4', '2024-03-05', 5001.25 + BASIS)];
        const same = cont.continuousSeries({minuteBars, schedule, settlements: equal, root: 'ES'});
        expect(same.rolls[0].gap).toBeCloseTo(plain.rolls[0].gap, 9);
        expect(Array.from(same.close).map((v) => Math.round(v * 1e6)))
            .toEqual(Array.from(plain.close).map((v) => Math.round(v * 1e6)));
    });

    test('no look-ahead: bars before the roll do not depend on the settlement, only bars after it', () => {
        const {schedule, minuteBars} = fixture();
        const plain = cont.continuousSeries({minuteBars, schedule});
        const settled = cont.continuousSeries({minuteBars, schedule, settlements: SETTLED, root: 'ES'});
        const n = [...plain.time].findIndex((t) => t >= plain.rolls[0].atMs);
        expect(Array.from(settled.close.subarray(0, n))).toEqual(Array.from(plain.close.subarray(0, n)));
        expect(settled.close[n]).not.toBe(plain.close[n]);
    });

    test('a leg with no final settlement on the decision date falls back to the minute rule and is counted', () => {
        const {schedule, minuteBars} = fixture();
        const cases = [
            [final('ESH4', '2024-03-05', 5001)],
            [final('ESH4', '2024-03-05', 5001), final('ESM4', '2024-03-05', 5008.5, 6)],
            [final('ESH4', '2024-03-04', 5001), final('ESM4', '2024-03-04', 5008.5)],
            [],
            [final('ESM4', '2024-03-05', 5008.5)],
        ];
        const missing = [['ESM4'], ['ESM4'], ['ESH4', 'ESM4'], ['ESH4', 'ESM4'], ['ESH4']];
        cases.forEach((settlements, i) => {
            const s = cont.continuousSeries({minuteBars, schedule, settlements, root: 'ES'});
            expect(s.rolls[0].gap).toBeCloseTo(-BASIS, 9);
            expect(s.rolls[0]).not.toHaveProperty('gapSource');
            expect(s.rollReference).toMatchObject({rolls: 1, from_settlement: 0, fallbacks: 1,
                fallback_rolls: [{decision_date: '2024-03-05', effective_date: '2024-03-06', from: 'ESH4', to: 'ESM4',
                    missing: missing[i]}]});
        });
    });

    test('without settlements every roll keeps the minute rule and the reference is null', () => {
        const {schedule, minuteBars} = fixture();
        const s = cont.continuousSeries({minuteBars, schedule});
        expect(s.rollReference).toBeNull();
        expect(Object.keys(s.rolls[0]).sort()).toEqual(['atMs', 'from', 'fromPrice', 'gap', 'offsetAfter',
            'refTimeMs', 'to', 'toPrice']);
    });
});

describe('causality: the settlement must be published before the roll fills', () => {
    test('the assumed publication time per root, US Central, daylight saving aware', () => {
        expect(ref.PUBLISHED_AT_CT).toEqual({GC: 755, ES: 930, NQ: 930});
        // Friday 8 March 2024 is standard time (UTC-6), Monday 11 March daylight time (UTC-5)
        expect(ref.assumedPublishedMs('GC', '2024-03-08')).toBe(Date.UTC(2024, 2, 8, 18, 35));
        expect(ref.assumedPublishedMs('GC', '2024-03-11')).toBe(Date.UTC(2024, 2, 11, 17, 35));
        expect(ref.assumedPublishedMs('ES', '2024-03-08')).toBe(Date.UTC(2024, 2, 8, 21, 30));
        expect(ref.assumedPublishedMs('NQ', '2024-11-04')).toBe(Date.UTC(2024, 10, 4, 21, 30));
        expect(code(() => ref.assumedPublishedMs('CL', '2024-03-08'))).toBe('BAD_ROOT');
    });

    test('a settlement assumed published at or after the roll is refused; one minute before is used', () => {
        const {schedule, minuteBars} = fixture();
        // the roll fills at the open of 6 March's session: Tuesday 5 March 17:00 CT
        const at = (minute) => () => cont.continuousSeries({minuteBars, schedule, settlements: SETTLED, root: 'ES',
            publishedAtCt: {ES: minute}});
        expect(code(at(17 * 60))).toBe('SETTLEMENT_AFTER_FILL');
        expect(code(at(23 * 60 + 59))).toBe('SETTLEMENT_AFTER_FILL');
        expect(at(17 * 60 - 1)().rolls[0].gap).toBe(-7.5);
        expect(() => at(17 * 60)()).toThrow(/assumed published at 2024-03-05T23:00:00.000Z, not before the roll/);
    });

    test('a fallback roll uses no settlement, so it is not refused', () => {
        const {schedule, minuteBars} = fixture();
        const s = cont.continuousSeries({minuteBars, schedule, settlements: [], root: 'ES',
            publishedAtCt: {ES: 17 * 60}});
        expect(s.rollReference.fallbacks).toBe(1);
    });

    test('a Monday roll is decided on Friday, published Friday afternoon, long before Sunday\'s open', () => {
        const {schedule, minuteBars} = fixture('2024-03-08');
        const settlements = [final('ESH4', '2024-03-08', 5004), final('ESM4', '2024-03-08', 5011)];
        const s = cont.continuousSeries({minuteBars, schedule, settlements, root: 'ES'});
        expect(s.rolls[0].atMs).toBe(Date.UTC(2024, 2, 10, 22, 0));
        expect(s.rolls[0].gap).toBe(-7);
        expect(ref.assumedPublishedMs('ES', '2024-03-08')).toBeLessThan(s.rolls[0].atMs);
    });
});

describe('inputs and the holdout', () => {
    test('a settlement row dated on or after the read ceiling is refused', () => {
        const schedule = {held: [{tradeDate: '2025-11-25', contract: 'ESZ5'}], rolls: []};
        const ok = {time: Date.UTC(2025, 10, 28, 12), open: 1, high: 2, low: 1, close: 2, volume: 1};
        const run = (settlements) => () => cont.continuousSeries({minuteBars: {ESZ5: [ok]}, schedule, settlements,
            root: 'ES'});
        expect(code(run([final('ESZ5', '2025-11-28', 1)]))).toBe('allowed');
        expect(code(run([final('ESZ5', '2025-12-01', 1)]))).toBe('HOLDOUT');
        expect(code(run([final('ESZ5', '2025-12-01', 1, 6)]))).toBe('HOLDOUT');
        expect(code(() => ref.finalSettlements([final('ESZ5', '2025-11-30', 1)], '2025-11-30'))).toBe('HOLDOUT');
    });

    test('bad settlements, a bad ceiling day and a missing root refuse', () => {
        const bad = (rows, day = '2025-12-01') => code(() => ref.finalSettlements(rows, day));
        expect(bad('x')).toBe('BAD_SETTLEMENTS');
        expect(bad([], '2025/12/01')).toBe('BAD_SETTLEMENTS');
        expect(bad([], null)).toBe('BAD_SETTLEMENTS');
        expect(bad([null])).toBe('BAD_SETTLEMENTS');
        expect(bad([{symbol: 'ESH4', price: 1, flags: 7}])).toBe('BAD_SETTLEMENTS');
        expect(bad([final('ESH4', '2024-03-05', 0)])).toBe('BAD_SETTLEMENTS');
        expect(bad([final('ESH4', '2024-03-05', NaN)])).toBe('BAD_SETTLEMENTS');
        // a non-final row is ignored, whatever its price
        expect(ref.finalSettlements([final('ESH4', '2024-03-05', 0, 6)], '2025-12-01').size).toBe(0);
        expect(code(() => ref.settlementRolls({root: 'ES', schedule: {rolls: []}, settlements: {}})))
            .toBe('BAD_SETTLEMENTS');
        // two final rows for one contract and date refuse; a non-final duplicate is ignored
        expect(bad([final('ESH4', '2024-03-05', 1), final('ESH4', '2024-03-05', 1)])).toBe('BAD_SETTLEMENTS');
        expect(bad([final('ESH4', '2024-03-05', 1), final('ESH4', '2024-03-05', 2, 6)])).toBe('allowed');
        // a publication-time table without the root refuses before any roll, even when every roll would fall back
        expect(code(() => ref.settlementRolls({root: 'ES', schedule: {rolls: []}, settlements: new Map(),
            publishedAtCt: {GC: 755}}))).toBe('BAD_ROOT');
        const {schedule, minuteBars} = fixture();
        expect(code(() => cont.continuousSeries({minuteBars, schedule, settlements: SETTLED}))).toBe('BAD_SCHEDULE');
    });

    test('BTC dated rolls are untouched: backAdjust without a given gap gives the record it always did', () => {
        const store = (base) => ({length: 3, time: [0, MIN, 2 * MIN], open: [base, base, base],
            high: [base, base, base], low: [base, base, base], close: [base, base + 1, base + 2], volume: [1, 1, 1]});
        const bars = {'BTC-29MAR24': store(100), 'BTC-28JUN24': store(110)};
        const s = backAdjust({bars, rolls: [{atMs: 2 * MIN, from: 'BTC-29MAR24', to: 'BTC-28JUN24'}]});
        expect(s.rolls).toEqual([{atMs: 2 * MIN, from: 'BTC-29MAR24', to: 'BTC-28JUN24', refTimeMs: MIN,
            fromPrice: 101, toPrice: 111, gap: -10, offsetAfter: -10}]);
        const given = backAdjust({bars, rolls: [{atMs: 2 * MIN, from: 'BTC-29MAR24', to: 'BTC-28JUN24', gap: -9}]});
        expect(given.rolls[0]).toMatchObject({gap: -9, minuteGap: -10, gapSource: 'given', offsetAfter: -9});
        for (const gap of [NaN, Infinity, '1', null]) {
            expect(code(() => backAdjust({bars, rolls: [{atMs: 2 * MIN, from: 'BTC-29MAR24', to: 'BTC-28JUN24',
                gap}]}))).toBe('BAD_ROLLS');
        }
    });
});
