/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * V10a (issue #238): the zone features (src/engine/zonefeatures.js, docs/zone-features.md) on hand-built candles whose
 * answers are worked out in the comments, the rule that only closed bars are read, and a replay through the engine.
 */

const {computeZoneFeatures, featureZones} = require('../src/engine/zonefeatures');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {runBacktest} = require('../src/backtest/runner');
const {syntheticReplay, DAY} = require('./fixtures/replay-synthetic');
const {warmupSentinel, toStore} = require('./fixtures/backtest-scenario');

const L = 5 * 60000;
const T0 = Date.UTC(2024, 1, 1);
const bar = (i, open, high, low, close) => ({time: T0 + i * L, open, high, low, close, volume: 1});
const mirror = (b) => Object.assign({}, b, {open: 200 - b.open, high: 200 - b.low, low: 200 - b.high,
    close: 200 - b.close});

// A demand zone, drop-base-rally. Bar 0 is the leg-in, bar 1 the base (a down candle, 101 to 100, wicks 102 and 98),
// bars 2 and 3 the leg-out, bar 4 the first boring candle after it. Proximal 101 (highest base body), distal 98
// (lowest low of the base and the first leg-out candle), so the zone is 3 high.
const BARS = [bar(0, 110, 110, 100, 100), bar(1, 101, 102, 98, 100), bar(2, 100, 108, 100, 108),
    bar(3, 108, 116, 107, 115), bar(4, 115, 117, 113, 114)];
const NOW = T0 + 5 * L;                  // bar 4 has closed

function demand(bars, base = [1], extra = {}) {
    return Object.assign(base.map((i) => bars[i]), {zoneType: 'demand', proximal: 101, distal: 98,
        firstLegOutTime: bars[2].time, legOutEndTime: bars[3].time}, extra);
}

const features = (zone, bars, now = NOW) => computeZoneFeatures(zone, bars.slice(1), L, now);
const withBar = (bars, i, change) => bars.map((b, k) => (k === i ? Object.assign({}, b, change) : b));

describe('fair value gap', () => {
    test('demand: the gap between the candle before a leg-out candle and the one after it', () => {
        // Leg-out candle 2: bar 1 high 102, bar 3 low 107, gap 5. Leg-out candle 3: bar 2 high 108, bar 4 low 113,
        // gap 5. The largest is 5, and 5 / 3 of the zone height
        expect(features(demand(BARS), BARS)).toMatchObject({fvgPresent: true, fvgSizeRatio: 5 / 3});
    });

    test('no gap: overlapping wicks, and wicks that only touch (a gap of 0 is not a gap)', () => {
        // Bar 3 low 101 (gap -1 at candle 2), bar 4 low 106 (gap -2 at candle 3)
        const overlap = withBar(withBar(BARS, 3, {low: 101}), 4, {low: 106});
        expect(features(demand(overlap), overlap)).toMatchObject({fvgPresent: false, fvgSizeRatio: 0});
        // Bar 3 low 102 (gap 0), bar 4 low 108 (gap 0)
        const touch = withBar(withBar(BARS, 3, {low: 102}), 4, {low: 108});
        expect(features(demand(touch), touch)).toMatchObject({fvgPresent: false, fvgSizeRatio: 0});
    });

    test('supply is the mirror image and gives the same answers', () => {
        const bars = BARS.map(mirror);
        const zone = Object.assign([bars[1]], {zoneType: 'supply', proximal: 99, distal: 102,
            firstLegOutTime: bars[2].time, legOutEndTime: bars[3].time});
        expect(features(zone, bars)).toEqual({fvgPresent: true, fvgSizeRatio: 5 / 3, orderBlock: true});
    });

    test('a zone with no height has no ratio, and a zone without leg times has no features', () => {
        expect(features(demand(BARS, [1], {proximal: 98}), BARS)).toMatchObject({fvgPresent: true, fvgSizeRatio: null});
        expect(computeZoneFeatures(Object.assign([BARS[1]], {proximal: 101, distal: 98}), BARS, L, NOW)).toBeNull();
    });
});

describe('order block', () => {
    test('demand: the last base candle closes below its open', () => {
        expect(features(demand(BARS), BARS).orderBlock).toBe(true);
    });

    test('demand: an up candle last in the base is not an order block, a doji is not either', () => {
        const up = withBar(BARS, 1, {open: 100, close: 101});
        expect(features(demand(up), up).orderBlock).toBe(false);
        const doji = withBar(BARS, 1, {open: 100, close: 100});
        expect(features(demand(doji), doji).orderBlock).toBe(false);
    });

    test('only the last base candle counts: an up candle before a down one is an order block', () => {
        // Base of an up candle (bar 1) and a down candle (bar 2), leg-out bars 3 and 4
        const bars = [bar(0, 110, 110, 100, 100), bar(1, 100, 102, 98, 101), bar(2, 101, 102, 98, 100),
            bar(3, 100, 108, 100, 108), bar(4, 108, 116, 107, 115), bar(5, 115, 117, 113, 114)];
        const zone = Object.assign([bars[1], bars[2]], {zoneType: 'demand', proximal: 101, distal: 98,
            firstLegOutTime: bars[3].time, legOutEndTime: bars[4].time});
        expect(computeZoneFeatures(zone, bars.slice(2), L, T0 + 6 * L).orderBlock).toBe(true);
    });
});

describe('only closed bars are read (no look-ahead)', () => {
    // Bar 3 low 101: no gap at leg-out candle 2 (101 - 102). Bar 4 low 113: a gap of 5 at candle 3 (113 - 108), and
    // only once bar 4 has closed. The same series is handed over each time; only `now` changes
    const series = withBar(BARS, 3, {low: 101});

    test('a bar after the decision time changes nothing', () => {
        const before = features(demand(series), series, T0 + 4 * L);      // bar 3 closed, bar 4 not yet
        expect(before).toMatchObject({fvgPresent: false, fvgSizeRatio: 0});
        expect(features(demand(series), series.slice(0, 4), T0 + 4 * L)).toEqual(before);
        expect(features(demand(series), series, T0 + 5 * L)).toMatchObject({fvgPresent: true, fvgSizeRatio: 5 / 3});
    });

    test('a bar still forming is not read, and a leg-out that has not closed gives null', () => {
        expect(features(demand(series), series, T0 + 4 * L - 1)).toMatchObject({fvgPresent: false});
        expect(features(demand(series), series, T0 + 3 * L - 1)).toBeNull();      // bar 2 (first leg-out) forming
    });
});

describe('featureZones', () => {
    test('stores the features once, and leaves a zone that has them alone', () => {
        const fresh = demand(BARS);
        const kept = Object.assign(demand(BARS), {features: 'kept'});
        const legacy = Object.assign([BARS[1]], {});
        featureZones(new Map([[1, fresh], [2, kept], [3, legacy]]), {from: () => BARS.slice(1)}, L, NOW);
        expect(fresh.features).toEqual(computeZoneFeatures(fresh, BARS.slice(1), L, NOW));
        expect(kept.features).toBe('kept');
        expect(legacy.features).toBeNull();
    });
});

describe('through the engine', () => {
    const WIDE = {maxDailyLossPct: 0.2, maxDrawdownPct: 0.5, lossStreakLimit: 100, freshnessRules: 'legacy',
        scoringRules: 'legacy'};

    async function decisionsOf(store, s) {
        const connector = new HistoricalDataConnector({instrument: s.instrument,
            timeframes: [s.timeframes.HTF, s.timeframes.ITF, s.timeframes.LTF], replayFrom: s.replayFrom, store});
        const spies = ['log', 'error', 'warn'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
        try {
            return await runBacktest({connector, timeframes: s.timeframes, params: WIDE});
        } finally {
            spies.forEach((spy) => spy.mockRestore());
        }
    }

    test('each decision carries its zone features, and bars after a decision never change them', async () => {
        const s = syntheticReplay();
        const cut = s.replayFrom + 2 * DAY;
        const later = s.bars.map((b) => (b.time < cut ? b : Object.assign({}, b, {open: b.open + 50, high: b.high + 50,
            low: b.low + 50, close: b.close + 50})));
        const a = await decisionsOf(s.store, s);
        const b = await decisionsOf(toStore([warmupSentinel(s.replayFrom, s.timeframes)].concat(later)), s);
        const early = a.decisions.filter((d) => d.time <= cut);
        expect(early.length).toBeGreaterThan(0);
        expect(early.every((d) => typeof d.zoneFeatures.fvgPresent === 'boolean' &&
            typeof d.zoneFeatures.orderBlock === 'boolean')).toBe(true);
        expect(b.decisions.filter((d) => d.time <= cut)).toEqual(early);
        expect(a.decisions.some((d) => d.time > cut)).toBe(true);
    }, 120000);
});
