/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

const setups = require('../src/backtest/cmesetups');

const MIN = 60000;
const at = (iso) => Date.parse(iso);

/** Synthetic 1-minute bars from `fromIso` (inclusive) to `toIso` (exclusive), all at one price level. */
function flat(fromIso, toIso, price, extra = {}) {
    const out = [];
    for (let t = at(fromIso); t < at(toIso); t += MIN) {
        out.push({time: t, open: price, high: price + 0.5, low: price - 0.5, close: price, volume: 1, ...extra});
    }
    return out;
}

const atr40 = () => 40;
// Winter (CST, UTC-6): 08:30 CT is 14:30Z, 09:30 CT is 15:30Z, 15:00 CT is 21:00Z.
// Summer (CDT, UTC-5): 08:30 CT is 13:30Z, 09:30 CT is 14:30Z, 15:00 CT is 20:00Z.
const winterPrior = (close) => flat('2024-01-08T14:30:00Z', '2024-01-08T21:00:00Z', close);
const winterDay = (open) => flat('2024-01-09T14:30:00Z', '2024-01-09T21:00:00Z', open);

describe('RTH window', () => {
    test('ES and NQ run 08:30 to 15:00 CT in winter and in summer', () => {
        const w = setups.rthWindow('ES', '2024-01-09');
        expect([w.openMs, w.closeMs, w.firstHourEndMs]).toEqual(
            [at('2024-01-09T14:30:00Z'), at('2024-01-09T21:00:00Z'), at('2024-01-09T15:30:00Z')]);
        const s = setups.rthWindow('NQ', '2024-07-09');
        expect([s.openMs, s.closeMs, s.firstHourEndMs]).toEqual(
            [at('2024-07-09T13:30:00Z'), at('2024-07-09T20:00:00Z'), at('2024-07-09T14:30:00Z')]);
    });

    test('GC has no RTH and no gap setup is ever produced', () => {
        expect(setups.hasGapSetups('GC')).toBe(false);
        expect(setups.rthWindow('GC', '2024-01-09')).toBeNull();
        const bars = [...winterPrior(100), ...winterDay(120)];
        expect(setups.buildSetups(bars, {root: 'GC', atrBefore: atr40})).toEqual([]);
    });

    test('an early close ends the RTH with the session; one at or before the open leaves none', () => {
        expect(setups.rthWindow('ES', '2024-11-29', 12 * 60).closeMs).toBe(at('2024-11-29T18:00:00Z'));
        expect(setups.rthWindow('ES', '2024-11-29', 9 * 60).firstHourComplete).toBe(false);
        expect(setups.rthWindow('ES', '2024-11-29', 8 * 60 + 30)).toBeNull();
        expect(setups.rthWindow('ES', '2024-11-29', 8 * 60)).toBeNull();
    });

    test('a weekend date and a bad close refuse', () => {
        expect(() => setups.rthWindow('ES', '2024-01-13')).toThrow(/weekend/);
        expect(() => setups.rthWindow('ES', '2024-01-09', 17 * 60)).toThrow(RangeError);
    });
});

describe('reference prices (rule 5.3)', () => {
    test('prior close is the 14:59 CT bar close; bars after 15:00 CT are ignored', () => {
        const prior = [...winterPrior(100), ...flat('2024-01-08T21:00:00Z', '2024-01-08T22:00:00Z', 777)];
        prior[prior.length - 61].close = 101.25; // the 14:59 CT bar
        expect(prior[prior.length - 61].time).toBe(at('2024-01-08T20:59:00Z'));
        const [d1, d2] = setups.buildSetups([...prior, ...winterDay(110)], {root: 'ES', atrBefore: atr40});
        expect(d1.priorClose).toBeNull();
        expect(d1.gap).toBeNull();
        expect(d1.gapDirection).toBeNull();
        expect(d2.priorClose).toBe(101.25);
        expect(d2.priorTradeDate).toBe('2024-01-08');
        expect(d2.gap).toBe(110 - 101.25);
    });

    test('with no 08:30 bar the open is the 08:31 bar open and the order follows that bar', () => {
        const day = winterDay(110).slice(1);
        day[0].open = 111;
        const [, d2] = setups.buildSetups([...winterPrior(100), ...day], {root: 'ES', atrBefore: atr40});
        expect(d2.open).toBe(111);
        expect(d2.openTime).toBe(at('2024-01-09T14:31:00Z'));
        expect(d2.orderTime).toBe(at('2024-01-09T14:32:00Z'));
    });

    test('a first bar at 08:35 CT keeps the gap; at 08:36 CT there is no gap setup; a 08:30 open is normal', () => {
        const from = (hhmmZ) => flat(`2024-01-09T${hhmmZ}:00Z`, '2024-01-09T21:00:00Z', 110);
        const run = (hhmmZ) => setups.buildSetups([...winterPrior(100), ...from(hhmmZ)],
            {root: 'ES', atrBefore: atr40})[1];
        const normal = run('14:30');
        const edge = run('14:35'); // 08:35 CT
        const late = run('14:36'); // 08:36 CT
        expect([normal.lateOpen, edge.lateOpen, late.lateOpen]).toEqual([false, false, true]);
        expect([normal.gapDirection, edge.gapDirection, late.gapDirection]).toEqual(['UP', 'UP', null]);
        expect(late.gap).toBe(10);
        expect(late.openTime).toBe(at('2024-01-09T14:36:00Z'));
        const supply = {zoneType: 'supply', proximal: 108, distal: 115};
        const args = {zones: [supply], trend: 'DOWN', allowed: {SELL: true, BUY: true}};
        expect(setups.gapCandidate(edge, args)).not.toBeNull();
        expect(setups.gapCandidate(late, args)).toBeNull();
    });

    test('a late open does not change the prior close of the next date', () => {
        const day2 = flat('2024-01-10T14:40:00Z', '2024-01-10T21:00:00Z', 120);
        const list = setups.buildSetups([...winterPrior(100), ...flat('2024-01-09T14:36:00Z', '2024-01-09T21:00:00Z',
            110), ...day2], {root: 'ES', atrBefore: atr40});
        expect(list[2].priorClose).toBe(110);
        expect(list[2].lateOpen).toBe(true);
    });

    test('the order fills at the 08:31 CT bar when the 08:30 bar exists', () => {
        const [, d2] = setups.buildSetups([...winterPrior(100), ...winterDay(110)], {root: 'ES', atrBefore: atr40});
        expect(d2.orderTime).toBe(at('2024-01-09T14:31:00Z'));
    });

    test('the Sunday evening bars are not RTH and set no open or close', () => {
        const sunday = flat('2024-01-07T23:00:00Z', '2024-01-08T14:30:00Z', 555);
        const [d1] = setups.buildSetups([...sunday, ...winterPrior(100)], {root: 'ES', atrBefore: atr40});
        expect(d1.tradeDate).toBe('2024-01-08');
        expect(d1.open).toBe(100);
    });

    test('a holiday has no bars and no record; the prior close comes from the last day with bars', () => {
        const friday = flat('2024-01-05T14:30:00Z', '2024-01-05T21:00:00Z', 90);
        const tuesday = winterDay(95);
        const list = setups.buildSetups([...friday, ...tuesday], {root: 'ES', atrBefore: atr40});
        expect(list.map((s) => s.tradeDate)).toEqual(['2024-01-05', '2024-01-09']);
        expect(list[1].priorTradeDate).toBe('2024-01-05');
        expect(list[1].priorClose).toBe(90);
    });

    test('an early-close day supplies its own last bar as the prior close', () => {
        const early = [...flat('2024-11-29T14:30:00Z', '2024-11-29T18:00:00Z', 200),
            ...flat('2024-11-29T18:00:00Z', '2024-11-29T21:00:00Z', 999)]; // 12:00 to 15:00 CT is after the close
        const next = flat('2024-12-02T14:30:00Z', '2024-12-02T21:00:00Z', 210);
        const list = setups.buildSetups([...early, ...next], {root: 'ES', atrBefore: atr40, earlyCloses: {
            '2024-11-29': 12 * 60}});
        expect(list[1].priorClose).toBe(200);
    });

    test('a short session that ends before the open has no RTH day and is skipped as a prior', () => {
        const short = flat('2024-11-28T14:00:00Z', '2024-11-28T14:30:00Z', 300); // ends 08:30 CT
        const list = setups.buildSetups([...flat('2024-11-27T14:30:00Z', '2024-11-27T21:00:00Z', 280), ...short,
            ...flat('2024-11-29T14:30:00Z', '2024-11-29T21:00:00Z', 290)],
        {root: 'ES', atrBefore: atr40, earlyCloses: {'2024-11-28': 8 * 60 + 30}});
        expect(list.map((s) => s.tradeDate)).toEqual(['2024-11-27', '2024-11-29']);
        expect(list[1].priorClose).toBe(280);
    });

    test('summer time uses the daylight offset', () => {
        const prior = flat('2024-07-08T13:30:00Z', '2024-07-08T20:00:00Z', 100);
        const day = flat('2024-07-09T13:30:00Z', '2024-07-09T20:00:00Z', 120);
        const [, d2] = setups.buildSetups([...prior, ...day], {root: 'NQ', atrBefore: atr40});
        expect(d2.openTime).toBe(at('2024-07-09T13:30:00Z'));
        expect(d2.gap).toBe(20);
    });
});

describe('gap size (rule 5.4)', () => {
    const run = (open, atr) => setups.buildSetups([...winterPrior(100), ...winterDay(open)],
        {root: 'ES', atrBefore: () => atr})[1];

    test('ATR 40: a gap of 10 is up, 9.99 is none, -10 is down', () => {
        expect(run(110, 40).gapDirection).toBe('UP');
        expect(run(109.99, 40).gapDirection).toBeNull();
        expect(run(90, 40).gapDirection).toBe('DOWN');
        expect(run(90.01, 40).gapDirection).toBeNull();
    });

    test('no ATR (null, 0 or not a number) means no gap direction', () => {
        expect(run(110, null).gapDirection).toBeNull();
        expect(run(110, null).atr).toBeNull();
        expect(run(110, 0).gapDirection).toBeNull();
        expect(run(110, NaN).atr).toBeNull();
    });

    test('minGapAtr is a parameter', () => {
        const [, d] = setups.buildSetups([...winterPrior(100), ...winterDay(105)],
            {root: 'ES', atrBefore: atr40, minGapAtr: 0.1});
        expect(d.gapDirection).toBe('UP');
    });

    test('dailyAtrBefore reads only earlier trade dates and needs a full period', () => {
        const daily = [];
        for (let i = 1; i <= 15; i++) {
            const date = `2024-01-${String(i).padStart(2, '0')}`;
            daily.push({tradeDate: date, open: 100, high: 110, low: 100, close: 105});
        }
        expect(setups.dailyAtrBefore(daily, '2024-01-15')).toBe(10); // 14 bars before the 15th, each range 10
        expect(setups.dailyAtrBefore(daily, '2024-01-14')).toBeNull(); // only 13
        daily[14].high = 5000; // the 15th itself is never read
        expect(setups.dailyAtrBefore(daily, '2024-01-15')).toBe(10);
    });
});

describe('first hour (rules 5.7 and no look-ahead)', () => {
    test('range covers 08:30 to 09:29 CT and is known from the 09:30 CT bar', () => {
        const day = winterDay(110);
        day[10].high = 130; // 08:40 CT
        day[59].low = 80; // 09:29 CT, the last minute of the hour
        day[60].high = 999; // 09:30 CT is outside the hour
        const [d] = setups.buildSetups(day, {root: 'ES', atrBefore: atr40});
        expect(d.firstHour).toMatchObject({open: 110, close: 110, high: 130, low: 80, minutes: 60});
        expect(setups.firstHourAt(d, at('2024-01-09T15:29:00Z'))).toBeNull();
        expect(setups.firstHourAt(d, at('2024-01-09T15:30:00Z'))).toBe(d.firstHour);
        expect(setups.firstHourAt(d, at('2024-01-09T20:00:00Z'))).toBe(d.firstHour);
    });

    test('bars at or after 09:30 CT never change the first-hour value', () => {
        const a = winterDay(110);
        const b = winterDay(110).map((x, i) => (i >= 60 ? {...x, high: 5000, low: -5000, close: 1} : x));
        const [da] = setups.buildSetups(a, {root: 'ES', atrBefore: atr40});
        const [db] = setups.buildSetups(b, {root: 'ES', atrBefore: atr40});
        expect(db.firstHour).toEqual(da.firstHour);
    });

    test('firstHourAt is null for a missing setup or a day with no first hour', () => {
        expect(setups.firstHourAt(null, Date.now())).toBeNull();
        expect(setups.firstHourAt({firstHour: null}, Date.now())).toBeNull();
    });

    test('an early close before 09:30 CT leaves no first-hour range, and the gap still stands', () => {
        const day = flat('2024-11-29T14:30:00Z', '2024-11-29T15:00:00Z', 250); // closes 09:00 CT
        const prior = flat('2024-11-27T14:30:00Z', '2024-11-27T21:00:00Z', 200);
        const list = setups.buildSetups([...prior, ...day], {root: 'ES', atrBefore: atr40,
            earlyCloses: {'2024-11-29': 9 * 60}});
        expect(list[1].firstHour).toBeNull();
        expect(list[1].gapDirection).toBe('UP');
    });

    test('fills at 08:30 and 09:29 CT are first hour, 09:30 is not, in winter and summer', () => {
        expect(setups.isFirstHourFill(at('2024-01-09T14:30:00Z'))).toBe(true);
        expect(setups.isFirstHourFill(at('2024-01-09T15:29:00Z'))).toBe(true);
        expect(setups.isFirstHourFill(at('2024-01-09T15:30:00Z'))).toBe(false);
        expect(setups.isFirstHourFill(at('2024-01-09T14:29:00Z'))).toBe(false);
        expect(setups.isFirstHourFill(at('2024-07-09T13:30:00Z'))).toBe(true);
        expect(setups.isFirstHourFill(at('2024-07-09T14:30:00Z'))).toBe(false);
        expect(setups.isFirstHourFill(at('2024-07-13T13:30:00Z'))).toBe(false); // Saturday
    });
});

describe('gap into a zone (rule 5.5)', () => {
    const [, up] = setups.buildSetups([...winterPrior(100), ...winterDay(110)], {root: 'ES', atrBefore: atr40});
    const [, down] = setups.buildSetups([...winterPrior(100), ...winterDay(90)], {root: 'ES', atrBefore: atr40});
    const [, none] = setups.buildSetups([...winterPrior(100), ...winterDay(101)], {root: 'ES', atrBefore: atr40});
    const supply = {zoneType: 'supply', proximal: 108, distal: 115};
    const demand = {zoneType: 'demand', proximal: 92, distal: 85};
    const both = {SELL: true, BUY: true};

    test('a gap up into supply with a down trend is a sell candidate; with an up trend it is none', () => {
        const c = setups.gapCandidate(up, {zones: [supply], trend: 'DOWN', allowed: both});
        expect(c).toEqual({side: 'SELL', zone: supply, orderTime: up.orderTime});
        expect(setups.gapCandidate(up, {zones: [supply], trend: 'UP', allowed: both})).toBeNull();
        expect(setups.gapCandidate(up, {zones: [supply], trend: 'STRONGUP', allowed: both})).toBeNull();
        expect(setups.gapCandidate(up, {zones: [supply], trend: 'SIDEWAYS', allowed: both})).not.toBeNull();
        expect(setups.gapCandidate(up, {zones: [supply], trend: 'STRONGDOWN', allowed: both})).not.toBeNull();
    });

    test('STRONGUP and STRONGDOWN act as UP and DOWN for the trend filter (coordinator ruling 2026-12-08)', () => {
        const args = (trend) => ({zones: [supply], trend, allowed: both});
        const dArgs = (trend) => ({zones: [demand], trend, allowed: both});
        expect(setups.gapCandidate(up, args('STRONGDOWN')).side).toBe('SELL');
        expect(setups.gapCandidate(up, args('STRONGUP'))).toBeNull();
        expect(setups.gapCandidate(down, dArgs('STRONGUP')).side).toBe('BUY');
        expect(setups.gapCandidate(down, dArgs('STRONGDOWN'))).toBeNull();
    });

    test('a gap down into demand mirrors it', () => {
        expect(setups.gapCandidate(down, {zones: [demand], trend: 'UP', allowed: both}).side).toBe('BUY');
        expect(setups.gapCandidate(down, {zones: [demand], trend: 'DOWN', allowed: both})).toBeNull();
        expect(setups.gapCandidate(down, {zones: [demand], trend: 'STRONGUP', allowed: both})).not.toBeNull();
    });

    test('an unknown trend, a blocking matrix, a wrong zone type or an open outside the zone gives none', () => {
        const args = {zones: [supply], trend: 'DOWN', allowed: both};
        expect(setups.gapCandidate(up, {...args, trend: 'UNKOWN'})).toBeNull();
        expect(setups.gapCandidate(up, {...args, allowed: {SELL: false, BUY: true}})).toBeNull();
        expect(setups.gapCandidate(up, {...args, allowed: undefined})).toBeNull();
        expect(setups.gapCandidate(up, {...args, zones: [demand]})).toBeNull();
        expect(setups.gapCandidate(up, {...args, zones: [{...supply, distal: 109}]})).toBeNull();
        expect(setups.gapCandidate(up, {...args, zones: undefined})).toBeNull();
    });

    test('the zone lines are inclusive and either order works; no gap or no setup gives none', () => {
        expect(setups.gapCandidate(up, {zones: [{zoneType: 'supply', proximal: 110, distal: 120}], trend: 'DOWN',
            allowed: both})).not.toBeNull();
        expect(setups.gapCandidate(up, {zones: [{zoneType: 'supply', proximal: 100, distal: 110}], trend: 'DOWN',
            allowed: both})).not.toBeNull();
        expect(setups.gapCandidate(none, {zones: [supply], trend: 'DOWN', allowed: both})).toBeNull();
        expect(setups.gapCandidate(null, {zones: [supply], trend: 'DOWN', allowed: both})).toBeNull();
    });
});

describe('input checks', () => {
    test('bars must be ascending, on a minute boundary and finite', () => {
        const day = winterDay(110);
        expect(() => setups.buildSetups([day[1], day[0]], {root: 'ES', atrBefore: atr40})).toThrow(/ascending/);
        expect(() => setups.buildSetups([{...day[0], time: day[0].time + 5}], {root: 'ES', atrBefore: atr40}))
            .toThrow(/minute boundary/);
        expect(() => setups.buildSetups([{...day[0], time: NaN}], {root: 'ES', atrBefore: atr40}))
            .toThrow(RangeError);
        expect(() => setups.buildSetups([null], {root: 'ES', atrBefore: atr40})).toThrow(RangeError);
    });

    test('atrBefore is required for ES and NQ', () => {
        expect(() => setups.buildSetups([], {root: 'ES'})).toThrow(/atrBefore/);
        expect(() => setups.buildSetups([])).not.toThrow();
        expect(setups.buildSetups([])).toEqual([]);
    });

    test('bars in the weekly break are skipped', () => {
        const brk = flat('2024-01-09T22:00:00Z', '2024-01-09T23:00:00Z', 5);
        expect(setups.buildSetups(brk, {root: 'ES', atrBefore: atr40})).toEqual([]);
    });
});
