/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Golden fixtures: the odds enhancers other than freshness (spec section 9; diagrams image24, image31, image17).
// Freshness is in freshness.js. The scores here are on the ENTRY zone, except the profit zone, which is per trade.
//   Time:        3 or fewer base candles = 2, 4 to 6 = 1, more than 6 = 0 (md; image31).
//   Strength:    leg-out range >= 1.5 x ATR(14) = 2, >= 1.0 x ATR = 1, else 0 (research default; image24
//                has no numbers).
//   Profit zone: reward to the opposing fresh zone's proximal line, in units of risk: >= 3 = 3, >= 2 = 1.5, else 0.
//                Exactly 2R is Good (spec section 12 item 16). Risk is entry - stop with stop at distal (buffer 0).
// Rows are [open, high, low, close].

const {supplyDemand, PRICE, DEMAND_BASE} = require('./scenarios');
const {mirror} = require('./bars');

// ---- Time: a demand zone whose base has n candles ----
const LEG_IN = [[110, 111, 100, 101], [101, 102, 91, 92]]; // exciting, falling
const A = [92, 94, 89, 91];                                // base, body 1 <= 0.5 x 5
const B = [91, 93, 88, 92];                                // base, body 1 <= 0.5 x 5
const LEG_OUT = [[92, 102, 91, 101], [101, 112, 100, 111]];

function timeCase(n, expected) {
    const base = Array.from({length: n}, (_, i) => (i % 2 === 0 ? A : B));
    return {
        rule: expected === 2 ? 'enhancer.time.best' : (expected === 1 ? 'enhancer.time.good' : 'enhancer.time.poor'),
        name: `${n}-candle base scores ${expected}`, kind: 'enhancer', base: [2, 1 + n],
        bars: {LTF: LEG_IN.concat(base, LEG_OUT)}, price: 110,
        // The base rows run from 2 for n candles. 3 or fewer is 2, 4 to 6 is 1, more than 6 is 0
        expected: {time: expected}
    };
}

// ---- Strength: every bar before the leg-out has range 10, so ATR(14) is about 10 whatever the smoothing ----
// Rows 0-11: twelve flat boring bars, [100, 105, 95, 100]: range 10, body 0, true range 10
// Rows 12-13: leg-in, falling, range 10, body 8 > 5: [100, 101, 91, 92] and [92, 93, 83, 84]
// Rows 14-15: base, [84, 89, 79, 85] and [85, 90, 80, 84]: range 10, bodies 1, true range 10
// Rows 16-17: leg-out of two exciting candles. The first starts at the base close 84 and sets the range L of the
// leg-out. The second stays inside the first candle's range, so L is the range of the first candle AND the range of
// the whole run, and the two readings of "leg-out range" agree. The ratio of L to ATR(14) is then L / 10 (ATR
// before the leg-out) or L / ATR with the leg-out bars included, computed in each fixture comment.
const FLAT = Array.from({length: 12}, () => [100, 105, 95, 100]);
const SERIES_HEAD = FLAT.concat([[100, 101, 91, 92], [92, 93, 83, 84], [84, 89, 79, 85], [85, 90, 80, 84]]);

function strengthCase(rule, legOut, expected) {
    const range = legOut[0][1] - legOut[0][2];
    return {
        rule, name: `leg-out range ${range} scores strength ${expected}`, kind: 'enhancer',
        base: [14, 15], bars: {LTF: SERIES_HEAD.concat(legOut)}, price: legOut[1][3],
        expected: {strength: expected}
    };
}

// ---- Profit zone: a buy from the demand, reward S - 92, risk 92 - 88 = 4 ----
function profitCase(rule, S, expected) {
    return {
        rule, name: `supply proximal ${S}: reward ${(S - 92).toFixed(1)} of risk 4 scores ${expected}`,
        kind: 'tradeEnhancer', base: DEMAND_BASE, bars: {LTF: supplyDemand(S)}, price: PRICE,
        params: {stop_buffer_ticks: 0, stop_buffer_atr: 0}, expected: {profitZone: expected}
    };
}

const demand = [
    // The scores 2, 1, 1, 0 follow the md: 3 or fewer = 2, 4 to 6 = 1, more than 6 = 0
    timeCase(3, 2),
    timeCase(4, 1),
    timeCase(6, 1),
    timeCase(7, 0),

    // Leg-out [84, 104, 84, 102] then [102, 104, 102, 104]: L = 20, bodies 18 > 10 and 2 > 1, exciting. True ranges
    // 20 and 2. ATR is 10 before the leg-out and (12 x 10 + 20 + 2) / 14 = 10.14 with it. 20 / 10 = 2.0 and
    // 20 / 10.14 = 1.97: at least 1.5 either way, so 2
    strengthCase('enhancer.strength.best', [[84, 104, 84, 102], [102, 104, 102, 104]], 2),
    // Leg-out [84, 96, 84, 94] then [94, 95, 94, 95]: L = 12, bodies 10 > 6 and 1 > 0.5, exciting. True ranges 12
    // and 1. ATR is 10 before and (12 x 10 + 12 + 1) / 14 = 9.5 with it. 12 / 10 = 1.2 and 12 / 9.5 = 1.26:
    // at least 1.0 and below 1.5 either way, so 1
    strengthCase('enhancer.strength.good', [[84, 96, 84, 94], [94, 95, 94, 95]], 1),
    // Leg-out [84, 92, 84, 91] then [91, 92, 91, 92]: L = 8, bodies 7 > 4 and 1 > 0.5, exciting. True ranges 8 and 1.
    // ATR is 10 before and (12 x 10 + 8 + 1) / 14 = 9.2 with it. 8 / 10 = 0.8 and 8 / 9.2 = 0.87:
    // below 1.0 either way, so 0
    strengthCase('enhancer.strength.poor', [[84, 92, 84, 91], [91, 92, 91, 92]], 0),

    // S = 104: reward 104 - 92 = 12, risk 4, 12 / 4 = 3.0: at least 3, so 3
    profitCase('enhancer.profit.best', 104, 3),
    // S = 103.9: reward 11.9, 11.9 / 4 = 2.975: below 3 and at least 2, so 1.5
    profitCase('enhancer.profit.just_below_best', 103.9, 1.5),
    // S = 100: reward 8, 8 / 4 = 2.0 exactly: Good, so 1.5 (the diagram prints 2 in both Good and Poor)
    profitCase('enhancer.profit.good_at_exactly_2r', 100, 1.5),
    // S = 99.9: reward 7.9, 7.9 / 4 = 1.975: below 2, so 0
    profitCase('enhancer.profit.just_below_good', 99.9, 0),
    // S = 99: reward 7, 7 / 4 = 1.75: below 2, so 0
    profitCase('enhancer.profit.poor', 99, 0),
    // The spec does not say what a trade with no opposing FRESH zone in its direction scores (open spec question,
    // conservative reading: 0). S = 104 would give 3, but a wick bar (row 8, high 104.5 reaches the supply proximal
    // 104, so it is a visit) makes the supply not fresh. The buy still targets that supply, so the order exists
    Object.assign(profitCase('enhancer.profit.no_fresh_opposing', 104, 0), {
        name: 'a supply the price has revisited is not fresh: no reward counted, so 0',
        bars: {LTF: supplyDemand(104).concat([[96, 104.5, 95, 96]])}
    })
];

// Supply (sell) side. The rulebook says "mirrored" for the profit zone (image17) and freshness (image29); the
// strength (image24) and time (image31) mirrors are inferred, because their scoring has no side. Each fixture
// above is mirrored about 200 (price p becomes 200 - p, highs become lows) and keeps its expected score and its
// base rows. The profit-zone fixtures become a sell from the supply (rows 5-6, proximal 108, distal 112)
// to the demand at 200 - S: reward 108 - (200 - S) = S - 92, the same as the buy, and risk 112 - 108 = 4.
const supply = demand.map((fx) => Object.assign({}, fx, {
    rule: fx.rule + '.supply',
    name: 'supply: ' + fx.name,
    bars: {LTF: mirror(fx.bars.LTF, 200)},
    price: 200 - fx.price
}));

module.exports = demand.concat(supply);
