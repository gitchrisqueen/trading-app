/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Hand-built candle series for the TradingLogic characterisation tests (issue #52).
// Every series is tiny and uses fixed timestamps, one bar per minute from T0.
// "Boring" means body <= 50% of range; "exciting" means body > 50% of range (src/charthelper.js).
// Bars are written as bar(index, open, high, low, close).

const MINUTE = 60 * 1000;
// 2023-11-14T22:14:00Z, a whole minute
const T0 = 1700000040000;
// Fake "now" for every test: one hour after T0, after the last bar of every series
const NOW = T0 + 60 * MINUTE;

function bar(i, open, high, low, close) {
    return {time: T0 + i * MINUTE, open: open, high: high, low: low, close: close};
}

/** A Map of bars keyed by time, the shape TradingLogic.barMap holds per timeframe. */
function toBarMap(bars) {
    return new Map(bars.map((b) => [b.time, b]));
}

/** Boring bars with open = close = mid, high = mid + 1, low = mid - 1 (used for pivot series). */
function midBars(mids) {
    return mids.map((m, i) => bar(i, m, m + 1, m - 1, m));
}

// Clean Drop-Base-Rally (demand). Two exciting down bars (leg-in), a 2-bar base, two exciting up
// bars (leg-out). Base bodies span 91-92, base wicks span 88-94, the whole DBR's lowest wick is 88.
const DBR = [
    bar(0, 110, 111, 100, 101), // leg-in, exciting down
    bar(1, 101, 102, 91, 92),   // leg-in, exciting down
    bar(2, 92, 94, 89, 91),     // base, boring
    bar(3, 91, 93, 88, 92),     // base, boring
    bar(4, 92, 102, 91, 101),   // leg-out, exciting up
    bar(5, 101, 112, 100, 111)  // leg-out, exciting up
];
const DBR_BASE = [DBR[2], DBR[3]];

// Clean Rally-Base-Drop (supply), the mirror of DBR. Base bodies span 109-110, base wicks span
// 107-113, the whole RBD's highest wick is 113.
const RBD = [
    bar(0, 90, 101, 89, 100),   // leg-in, exciting up
    bar(1, 100, 110, 99, 109),  // leg-in, exciting up
    bar(2, 109, 112, 107, 110), // base, boring
    bar(3, 110, 113, 108, 109), // base, boring
    bar(4, 109, 110, 99, 100),  // leg-out, exciting down
    bar(5, 100, 101, 90, 91)    // leg-out, exciting down
];
const RBD_BASE = [RBD[2], RBD[3]];

// Rally-Base-Rally: a continuation pattern the spec turns off (allowContinuation = false).
const RBR = [
    bar(0, 90, 101, 89, 100),   // leg-in, exciting up
    bar(1, 100, 102, 98, 101),  // base, boring
    bar(2, 101, 103, 99, 100),  // base, boring
    bar(3, 100, 111, 99, 110)   // leg-out, exciting up
];

// DBR followed by one bar whose wick dips into the zone (low 90) while its body stays above it.
// Per the spec this wick is one retracement.
const DBR_WICK_RETEST = DBR.concat([
    bar(6, 111, 112, 90, 110)   // wick-only retest, boring
]);

// DBR followed by one full retracement: a bar fully inside the zone wicks (88-94), then a bar
// that leaves it again. Per the spec this is one retracement (score 1.5).
const DBR_FULL_RETEST = DBR.concat([
    bar(6, 111, 112, 104, 105), // exciting down, still above the zone
    bar(7, 93, 93.5, 89, 92),   // inside the zone
    bar(8, 92, 103, 91, 102)    // exciting up, leaves the zone
]);

// DBR with a 3-bar leg-out followed by a boring bar. The leg-out moves 30 points in 3 minutes.
const DBR_MULTI_LEG_OUT = [
    bar(0, 110, 111, 100, 101), // leg-in
    bar(1, 101, 102, 91, 92),   // leg-in
    bar(2, 92, 94, 89, 91),     // base
    bar(3, 91, 93, 88, 92),     // base
    bar(4, 92, 102, 91, 101),   // leg-out 1
    bar(5, 101, 112, 100, 111), // leg-out 2
    bar(6, 111, 122, 110, 121), // leg-out 3
    bar(7, 121, 124, 119, 122)  // boring, ends the leg-out
];

// Curve series: a fresh demand zone (base bodies 91-92, wicks 88-94), a rally, a fresh supply
// zone (base bodies 121-122, wicks 118-125), then a drop. Neither zone is revisited.
// Proximal lines are 92 (demand) and 121 (supply); the range is 29, a third is 9.67, so
// equilibrium spans about 101.67-111.33.
const CURVE = [
    bar(0, 110, 111, 100, 101),  // leg-in, drop
    bar(1, 101, 102, 91, 92),    // leg-in, drop
    bar(2, 92, 94, 89, 91),      // demand base
    bar(3, 91, 93, 88, 92),      // demand base
    bar(4, 92, 102, 91, 101),    // leg-out, rally
    bar(5, 101, 112, 100, 111),  // rally
    bar(6, 111, 122, 110, 121),  // rally (leg-in of the supply)
    bar(7, 121, 125, 119, 122),  // supply base
    bar(8, 122, 124, 118, 121),  // supply base
    bar(9, 121, 122, 111, 112),  // leg-out, drop
    bar(10, 112, 113, 101, 102)  // drop
];
const CURVE_PRICES = {
    aboveSupply: 125,   // above the supply proximal line (121)
    high: 115,          // top third
    equilibrium: 105,   // middle third
    low: 100,           // bottom third
    belowDemand: 85     // below the demand proximal line (92)
};

// Trade series (LTF): an older supply zone (base bars 2-3, bodies 120-121), a drop, a 4-bar
// demand base (bodies 91-92, wicks 88-94), and a rally that has not yet reached the supply.
// With price at 104, a buy has stop 91 (distal), entry 92 (proximal), target 120 (supply proximal).
const TRADE = [
    bar(0, 100, 111, 99, 110),   // rally
    bar(1, 110, 121, 109, 120),  // rally
    bar(2, 120, 123, 118, 121),  // supply base
    bar(3, 121, 124, 119, 120),  // supply base
    bar(4, 120, 121, 110, 111),  // drop
    bar(5, 111, 112, 100, 101),  // drop
    bar(6, 101, 102, 90, 91),    // drop
    bar(7, 91, 93, 88, 92),      // demand base
    bar(8, 92, 94, 89, 91),      // demand base
    bar(9, 91, 93, 88.5, 92),    // demand base
    bar(10, 92, 93.5, 89, 91.5), // demand base
    bar(11, 92, 100, 91, 99),    // rally
    bar(12, 99, 106, 98, 105)    // rally
];
const TRADE_PRICE = 104;

// Pivot series for the trend (ITF). Each mid becomes a boring bar from mid - 1 to mid + 1.
// With HTF 15 and ITF 5 a pivot needs 2 bars on each side.
const TREND = {
    // Higher highs and higher lows
    strongUp: midBars([10, 12, 14, 12, 11, 13, 16, 14, 13, 15, 18, 16, 15]),
    // Higher lows, equal highs
    up: midBars([10, 12, 14, 12, 11, 13, 14, 13, 12, 13, 14, 13, 12.5]),
    // Lower highs and lower lows (mirror of strongUp)
    strongDown: midBars([10, 12, 14, 12, 11, 13, 16, 14, 13, 15, 18, 16, 15].map((m) => 30 - m)),
    // Lower highs, equal lows (mirror of up)
    down: midBars([10, 12, 14, 12, 11, 13, 14, 13, 12, 13, 14, 13, 12.5].map((m) => 30 - m)),
    // Equal highs and equal lows
    sideways: midBars([10, 12, 14, 12, 10, 12, 14, 12, 10, 12, 14, 12, 11]),
    // Higher lows and lower highs (a contracting range)
    contracting: midBars([10, 12, 16, 12, 10, 12, 15, 12, 11, 12, 14, 12, 11.5]),
    // Highs equal, lows rise by 0.05: equal within any reasonable tolerance
    nearlyFlat: midBars([10, 12, 14, 12, 10, 12, 14, 12, 10.05, 12, 14, 12, 11]),
    // Too few bars for 2 pivot highs and 2 pivot lows
    tooShort: midBars([10, 12, 14])
};

module.exports = {
    MINUTE, T0, NOW, bar, toBarMap, midBars,
    DBR, DBR_BASE, RBD, RBD_BASE, RBR, DBR_WICK_RETEST, DBR_FULL_RETEST, DBR_MULTI_LEG_OUT,
    CURVE, CURVE_PRICES, TRADE, TRADE_PRICE, TREND
};
