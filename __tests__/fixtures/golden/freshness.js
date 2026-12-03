/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Golden fixtures: freshness (spec section 5; diagrams image28, image29).
// Score: 0 retracements = Best 3, 1 retracement = Good 1.5, 2 or more = Poor 0. A zone is "fresh" for
// the curve only with zero retracements. A retracement is any wick inside the zone after the leg-out
// (research default); consecutive bars inside the zone are one visit.
// All fixtures share the demand zone of a clean Drop-Base-Rally: base rows 2-3, proximal 92, distal 88
// (base lows 89 and 88, first leg-out low 91), so the zone spans 88 to 92. Rows are [open, high, low, close].

const {mirror} = require('./bars');

const DBR = [
    [110, 111, 100, 101], // 0 leg-in, exciting
    [101, 102, 91, 92],   // 1 leg-in, exciting
    [92, 94, 89, 91],     // 2 base, boring
    [91, 93, 88, 92],     // 3 base, boring
    [92, 102, 91, 101],   // 4 leg-out, exciting (its low 91 is part of the leg-out, not a retracement)
    [101, 112, 100, 111]  // 5 leg-out, exciting
];

// Rows used to build visits. Bars above the zone have a low above 92, so they touch nothing.
const ABOVE = [111, 112, 104, 105]; // exciting: body 6 > 0.5 x 8. Low 104 > 92
const INSIDE = [93, 93.5, 89, 92];  // boring: body 1 <= 0.5 x 4.5. Low 89 is inside the zone 88 to 92
const LEAVE = [100, 110, 99, 109];  // exciting: body 9 > 0.5 x 11. Low 99 > 92

const fresh = (extra) => ({bars: {LTF: DBR.concat(extra)}, price: 110, base: [2, 3], kind: 'freshness'});

const demand = [
    Object.assign({
        rule: 'freshness.zero_retracements', name: 'price never came back: fresh, score 3',
        // No bar after row 5 exists, so 0 retracements: Best = 3 and the zone is fresh
        expected: {fresh: true, freshnessScore: 3}
    }, fresh([])),
    Object.assign({
        rule: 'freshness.first_retracement.wick_touch', name: 'one wick into the zone: not fresh, score 1.5',
        // Row 6 is boring (body 1) and its low 90 is inside 88 to 92: one retracement, so score 1.5 and not fresh
        expected: {fresh: false, freshnessScore: 1.5}
    }, fresh([[111, 112, 90, 110]])),
    Object.assign({
        rule: 'freshness.first_retracement.single_bar_visit', name: 'one bar inside the zone: score 1.5',
        // Row 6 above the zone, row 7 inside it (low 89), row 8 above it again: one visit = one retracement
        expected: {fresh: false, freshnessScore: 1.5}
    }, fresh([ABOVE, INSIDE, LEAVE])),
    Object.assign({
        rule: 'freshness.first_retracement.multi_bar_visit', name: 'three consecutive bars inside the zone: one visit',
        // Rows 7, 8 and 9 all have lows inside the zone (89, 89.5, 89) and are consecutive, so they are one
        // visit and one retracement: score 1.5
        expected: {fresh: false, freshnessScore: 1.5}
    }, fresh([ABOVE, INSIDE, [92, 93, 89.5, 91], [91, 93, 89, 92.5], LEAVE])),
    Object.assign({
        rule: 'freshness.second_retracement', name: 'two separate visits: score 0',
        // Visits at rows 7 and 9, with a bar above the zone between them: 2 retracements, Poor = 0
        expected: {fresh: false, freshnessScore: 0}
    }, fresh([ABOVE, INSIDE, LEAVE, INSIDE, LEAVE])),
    Object.assign({
        rule: 'freshness.third_retracement', name: 'three separate visits: still score 0',
        // Visits at rows 7, 9 and 11: 3 retracements. The scale stops at "2nd retracement or more" = 0
        expected: {fresh: false, freshnessScore: 0}
    }, fresh([ABOVE, INSIDE, LEAVE, INSIDE, LEAVE, INSIDE, LEAVE]))
];

// Supply: image29 says the table is the same for supply (short) and demand (long), mirrored. Each fixture above
// is mirrored about 200 (price p becomes 200 - p, highs become lows) and keeps its expected result: the same
// retracement counts give the same scores. The zone is a Rally-Base-Drop above price, proximal 108, distal 112.
const supply = demand.map((fx) => Object.assign({}, fx, {
    rule: fx.rule.replace('freshness.', 'freshness.supply.'),
    name: 'supply: ' + fx.name,
    bars: {LTF: mirror(fx.bars.LTF, 200)},
    price: 200 - fx.price
}));

module.exports = demand.concat(supply);
