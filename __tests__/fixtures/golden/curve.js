/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Golden fixtures: the curve on the HTF (spec section 6; diagram image14).
// Take the nearest FRESH supply above price and the nearest FRESH demand below it. Split the range between
// their proximal lines into three equal thirds: High (top), Equilibrium (middle), Low (bottom).
// Price above the supply proximal line is High; below the demand proximal line is Low; exactly on a third
// boundary is Equilibrium. With no fresh supply or no fresh demand the curve is unknown.
// The last bar of each series closes at the price of the fixture (the spec reads the last closed bar).
// Since T19 a close beyond a zone's distal line, or more than half the zone height into it, removes the zone
// (spec section 5.1). Since T20 a bar that reaches into a zone is a visit, so the zone is not fresh (section 5). The
// fixtures that put price outside the range therefore gap over a zone, on the legacy zones.
// Rows are [open, high, low, close].

const {mirror} = require('./bars');

// Demand then supply, neither revisited. Demand base rows 2-3: bodies 91 to 92, proximal 92.
// Supply base rows 7-8: bodies 122 to 123, proximal 122. Range 122 - 92 = 30; a third is 10.
// Thirds: Low 92 to 102, Equilibrium 102 to 112, High 112 to 122.
const TWO_ZONES = [
    [110, 111, 100, 101], // 0 leg-in, exciting
    [101, 102, 91, 92],   // 1 leg-in, exciting
    [92, 94, 89, 91],     // 2 demand base, boring
    [91, 93, 88, 92],     // 3 demand base, boring
    [92, 102, 91, 101],   // 4 leg-out, exciting
    [101, 112, 100, 111], // 5 exciting
    [111, 123, 110, 122], // 6 exciting, leg-in of the supply
    [122, 126, 120, 123], // 7 supply base: body 1 <= 0.5 x 6, boring
    [123, 125, 119, 122], // 8 supply base: body 1 <= 0.5 x 6, boring
    [122, 123, 112, 113]  // 9 leg-out, exciting (body 9 > 0.5 x 11). Closes at 113
];
// The last bar moves from the close of row 9 (113) to the fixture price without touching either zone
const last = (price) => [113, Math.max(114, price + 1), Math.min(112, price - 1), price];
const twoZonesAt = (price) => TWO_ZONES.concat([last(price)]);

const atPrice = (rule, name, price, expected) => ({
    rule, name, kind: 'curve', bars: {HTF: twoZonesAt(price)}, price, expected: {curve: expected}
});

// Nearest, not latest. Older demand N (proximal 100, rows 2-3) and a NEWER demand F farther below (proximal 87,
// rows 8-9); both are fresh because price gaps past N (rows 7 and 11) and never touches it. Supply S above
// (proximal 130, rows 14-15). Price 105.
const NEAR_FAR = [
    [118, 119, 108, 109],  // 0 leg-in, exciting
    [109, 110, 99, 100],   // 1 leg-in, exciting
    [100, 102, 97, 99],    // 2 demand N base, boring. Bodies 99 to 100
    [99, 101, 96, 100],    // 3 demand N base, boring. Bodies 99 to 100. N spans 96 (distal) to 100 (proximal)
    [100, 110, 99, 109],   // 4 leg-out, exciting
    [109, 120, 108, 119],  // 5 leg-out, exciting
    [119, 121, 118, 120],  // 6 boring: ends the leg-out run of N
    [94, 95, 85, 86],      // 7 gap down past N (high 95 < 96): exciting, leg-in of F
    [86, 89, 84, 87],      // 8 demand F base, boring. Bodies 86 to 87
    [87, 90, 85, 86],      // 9 demand F base, boring. F spans 84 (distal) to 87 (proximal)
    [86, 95.5, 85, 95],    // 10 leg-out of F, exciting (high 95.5 < 96, N untouched)
    [101.5, 108, 101, 107], // 11 gap up past N (low 101 > 100): exciting
    [107, 119, 106, 118],  // 12 exciting
    [118, 130, 117, 129],  // 13 exciting, leg-in of S
    [131, 134, 128, 130],  // 14 supply S base, boring. Bodies 130 to 131
    [130, 133, 129, 131],  // 15 supply S base, boring. S spans 130 (proximal) to 134 (distal)
    [130, 131, 119, 120],  // 16 leg-out of S, exciting
    [120, 121, 104, 105]   // 17 exciting, closes at 105; low 104 > 100, N untouched
];

// A nearer demand that was retraced is skipped. D1 (proximal 92, rows 2-3) is fresh. N2 (proximal 103,
// rows 8-9) is nearer to price but price came back into it at row 11, so it is not fresh. Supply S has
// proximal 122 (rows 14-15). Price 109.
const SKIP_RETRACED = [
    [110, 111, 100, 101],  // 0 leg-in, exciting
    [101, 102, 91, 92],    // 1 leg-in, exciting
    [92, 94, 89, 91],      // 2 demand D1 base, boring. Bodies 91 to 92
    [91, 93, 88, 92],      // 3 demand D1 base, boring. D1 spans 88 to 92
    [92, 102, 91, 101],    // 4 leg-out, exciting
    [101, 112, 100, 111],  // 5 leg-out, exciting
    [111, 113, 110, 112],  // 6 boring: ends the leg-out run
    [112, 113, 102, 103],  // 7 leg-in of N2, exciting (body 9 > 0.5 x 11)
    [103, 105, 101, 102],  // 8 demand N2 base, boring. Bodies 102 to 103
    [102, 104, 100, 103],  // 9 demand N2 base, boring. N2 spans 100 (distal) to 103 (proximal)
    [103, 113, 102, 112],  // 10 leg-out of N2, exciting
    [103, 104.5, 101, 102], // 11 back inside N2 (low 101 is inside 100 to 103): one retracement, so N2 is not fresh
    [102, 114, 101.5, 113], // 12 leaves N2: exciting
    [113, 122, 112, 121],  // 13 exciting, leg-in of S
    [122, 126, 120, 123],  // 14 supply S base, boring. Bodies 122 to 123
    [123, 125, 119, 122],  // 15 supply S base, boring. S spans 122 (proximal) to 126 (distal)
    [122, 123, 112, 113],  // 16 leg-out of S, exciting
    [113, 114, 108, 109]   // 17 exciting, closes at 109; low 108 > 103, N2 untouched since row 12
];

module.exports = [
    // 117 is above 112 (122 - 10): the top third, High
    atPrice('curve.high.top_third', 'price in the top third', 117, 'High'),
    // 107 is between 102 (92 + 10) and 112 (122 - 10): the middle third, Equilibrium
    atPrice('curve.equilibrium.middle_third', 'price in the middle third', 107, 'Equilibrium'),
    // 97 is between 92 and 102 (92 + 10): the bottom third, Low
    atPrice('curve.low.bottom_third', 'price in the bottom third', 97, 'Low'),
    // 112 = 122 - 10 is exactly on the boundary: Equilibrium (spec section 6 edge cases)
    atPrice('curve.boundary.upper_third_line', 'price exactly on the upper third line', 112, 'Equilibrium'),
    // 102 = 92 + 10 is exactly on the boundary: Equilibrium
    atPrice('curve.boundary.lower_third_line', 'price exactly on the lower third line', 102, 'Equilibrium'),
    {
        rule: 'curve.outside.above_supply_proximal', name: 'price above the supply proximal line is High',
        kind: 'curve',
        // zone_detection legacy (T19, T20): under the spec detection a close beyond a zone's distal line removes the
        // zone (5.1), and a close inside it is a visit, which makes it not fresh (5). A fresh zone price is above can
        // only be one price gapped over, and the spec detection removes that one, so this runs on the legacy zones
        bars: {HTF: TWO_ZONES.concat([[128, 132, 127.5, 131]])}, price: 131, params: {zone_detection: 'legacy'},
        // The last bar gaps up over the supply (bodies 122 to 123): its low 127.5 is above the zone, so no visit and
        // the supply stays fresh. 131 is above the supply proximal line 122: High (spec section 6)
        expected: {curve: 'High'}
    },
    {
        rule: 'curve.outside.below_demand_proximal', name: 'price below the demand proximal line is Low',
        kind: 'curve',
        // zone_detection legacy, as in the supply case above
        bars: {HTF: TWO_ZONES.concat([[90, 90.5, 77.5, 78]])}, price: 78, params: {zone_detection: 'legacy'},
        // The last bar gaps down under the demand (bodies 91 to 92): its high 90.5 is below the zone, so no visit and
        // the demand stays fresh. 78 is below the demand proximal line 92: Low (spec section 6)
        expected: {curve: 'Low'}
    },
    {
        rule: 'curve.nearest_fresh.demand', name: 'the nearest fresh demand is used, not the newest',
        kind: 'curve', bars: {HTF: NEAR_FAR}, price: 105, params: {zone_detection: 'legacy'},
        // zone_detection legacy (T19): under the spec detection the gap below N (row 7, close 86 below N's
        // distal 96) removes N (spec 5.1), and a newer demand can only form below an older one after such a
        // close. So the curve's nearest-zone rule is tested here on the legacy zones, on its own.
        // Nearest fresh demand below 105 is N (proximal 100). Supply proximal 130. Range 30, third 10:
        // Low is 100 to 110, so 105 is Low. (The newest demand F, proximal 87, would give a range of 43,
        // a third of 14.33 and a Low band of 87 to 101.33, which puts 105 in Equilibrium.)
        expected: {curve: 'Low'}
    },
    {
        rule: 'curve.nearest_fresh.supply', name: 'the nearest fresh supply is used, not the newest',
        kind: 'curve', bars: {HTF: mirror(NEAR_FAR, 230)}, price: 230 - 105, params: {zone_detection: 'legacy'},
        // zone_detection legacy, as in the demand case above
        // Mirror of the demand case about 230 (p becomes 230 - p): price 125, nearest fresh supply proximal
        // 230 - 100 = 130, demand proximal 230 - 130 = 100. Range 30, third 10: High is 120 to 130, so 125 is High
        expected: {curve: 'High'}
    },
    {
        rule: 'curve.retraced_zone_skipped', name: 'a retraced nearer demand is skipped for the next fresh one',
        kind: 'curve', bars: {HTF: SKIP_RETRACED}, price: 109,
        // N2 (proximal 103) is not fresh, so the nearest FRESH demand is D1 (proximal 92). Supply proximal 122.
        // Range 30, third 10: Equilibrium is 102 to 112, so 109 is Equilibrium. (Using N2 would give a range of
        // 19, a third of 6.33 and Low below 109.33, which puts 109 in Low.)
        expected: {curve: 'Equilibrium'}
    },
    {
        rule: 'curve.no_fresh_supply.unknown', name: 'no fresh supply: the curve is unknown', kind: 'curve',
        bars: {HTF: TWO_ZONES.concat([
            [124, 125, 123, 123.5],   // 10 gaps up into the supply zone 122 to 126: one retracement
            [123.5, 123.8, 112, 113]  // 11 leaves it (exciting: body 10.5 > 0.5 x 11.8). Closes at 113
        ])},
        price: 113,
        // The only supply was retraced, so no fresh supply exists: the curve is unknown (spec section 6)
        expected: {curve: 'Unknown'}
    },
    {
        rule: 'curve.no_fresh_demand.unknown', name: 'no fresh demand: the curve is unknown', kind: 'curve',
        bars: {HTF: TWO_ZONES.concat([
            [113, 114, 102, 103],     // 10 exciting: body 10 > 0.5 x 12
            [93.5, 94, 90.5, 91],     // 11 gaps down into the demand zone 88 to 92 (exciting: body 2.5 > 0.5 x 3.5)
            [91, 103, 90.5, 102]      // 12 leaves it (exciting: body 11 > 0.5 x 12.5). Closes at 102
            // Row 11 is one retracement and closes at 91, 1 point deep of a height of 4: the demand stays valid
            // (spec 5.1) but is no longer fresh. Before T19 row 11 was a boring bar, which the spec detection reads
            // as a new one-candle demand base (rows 10-12 make a Drop-Base-Rally), so it is exciting here and no
            // new zone forms
        ])},
        price: 102,
        // The only demand was retraced, so no fresh demand exists: the curve is unknown (spec section 6)
        expected: {curve: 'Unknown'}
    }
];
