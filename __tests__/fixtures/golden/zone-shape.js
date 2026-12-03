/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Golden fixtures: zone shape and invalidation (spec sections 4 and 5.1; diagrams image2, image13, image32).
// A zone is a leg-in of exciting candles, a base of boring candles, then a leg-out of exciting candles.
// DBR (Drop, Base, Rally) is demand. RBD (Rally, Base, Drop) is supply. All fixtures are on the LTF.
// Rows are [open, high, low, close]. Boring: body <= 0.50 x range. Exciting: body > 0.50 x range.
// firstBar and lastBar are the row indexes of the first and last base candle.

const {mirror} = require('./bars');

// Drop, Base, Rally. Zone lines: highest base body 92 (proximal), lowest wick 88 (distal).
const DBR = [
    [110, 111, 100, 101], // 0 leg-in: body 9 > 0.5 x 11, exciting, falling
    [101, 102, 91, 92],   // 1 leg-in: body 9 > 0.5 x 11, exciting, falling
    [92, 94, 89, 91],     // 2 base: body 1 <= 0.5 x 5, boring
    [91, 93, 88, 92],     // 3 base: body 1 <= 0.5 x 5, boring
    [92, 102, 91, 101],   // 4 leg-out: body 9 > 0.5 x 11, exciting, rising
    [101, 112, 100, 111]  // 5 leg-out: body 10 > 0.5 x 12, exciting, rising
];

// Rally, Base, Drop. Zone lines: lowest base body 109 (proximal), highest wick 113 (distal).
const RBD = [
    [90, 101, 89, 100],   // 0 leg-in: body 10 > 0.5 x 12, exciting, rising
    [100, 110, 99, 109],  // 1 leg-in: body 9 > 0.5 x 11, exciting, rising
    [109, 112, 107, 110], // 2 base: body 1 <= 0.5 x 5, boring
    [110, 113, 108, 109], // 3 base: body 1 <= 0.5 x 5, boring
    [109, 110, 99, 100],  // 4 leg-out: body 9 > 0.5 x 11, exciting, falling
    [100, 101, 90, 91]    // 5 leg-out: body 9 > 0.5 x 11, exciting, falling
];

// Rally, Base, Rally: a continuation pattern. Off unless allowContinuation is on (spec section 4).
const RBR = [
    [90, 101, 89, 100],   // 0 leg-in: body 10 > 0.5 x 12, exciting, rising
    [100, 102, 98, 101],  // 1 base: body 1 <= 0.5 x 4, boring
    [101, 103, 99, 100],  // 2 base: body 1 <= 0.5 x 4, boring
    [100, 111, 99, 110]   // 3 leg-out: body 10 > 0.5 x 12, exciting, rising
];
// Drop, Base, Drop: the mirror of RBR about 200 (price p becomes 200 - p)
const DBD = mirror(RBR, 200);

const demandZone = {type: 'demand', firstBar: 2, lastBar: 3};
const supplyZone = {type: 'supply', firstBar: 2, lastBar: 3};

module.exports = [
    {
        rule: 'zone.dbr.demand', name: 'Drop-Base-Rally below price is a demand zone', kind: 'zones',
        bars: {LTF: DBR}, price: 105,
        // rows 0-1 exciting, 2-3 boring, 4-5 exciting: one DBR, base rows 2 to 3, demand (spec section 4)
        expected: {zones: [demandZone]}
    },
    {
        rule: 'zone.rbd.supply', name: 'Rally-Base-Drop above price is a supply zone', kind: 'zones',
        bars: {LTF: RBD}, price: 95,
        // rows 0-1 exciting, 2-3 boring, 4-5 exciting: one RBD, base rows 2 to 3, supply (spec section 4)
        expected: {zones: [supplyZone]}
    },
    {
        rule: 'zone.type.fixed.demand_price_inside', name: 'a demand zone stays demand with price inside it',
        kind: 'zones',
        bars: {LTF: DBR.concat([
            // 6 closes at 90.5, inside the zone 88 to 92 but under 50% deep (92 - 90.5 = 1.5 < 2)
            [111, 112, 90, 90.5]
        ])},
        price: 90.5,
        // The type is fixed when the zone is found, so it stays demand. The zone is still valid:
        // no close beyond the distal line 88 and no close more than 50% (2 points) deep (spec sections 4 and 5.1).
        expected: {zones: [demandZone]}
    },
    {
        rule: 'zone.type.fixed.supply_price_inside', name: 'a supply zone stays supply with price inside it',
        kind: 'zones',
        bars: {LTF: RBD.concat([
            // 6 closes at 110.5, inside the zone 109 to 113 but under 50% deep (110.5 - 109 = 1.5 < 2)
            [91, 111, 90, 110.5]
        ])},
        price: 110.5,
        // Mirror of the demand case: the zone stays supply and is still valid
        expected: {zones: [supplyZone]}
    },
    {
        rule: 'zone.continuation.rbr_off', name: 'Rally-Base-Rally is not a zone by default', kind: 'zones',
        bars: {LTF: RBR}, price: 120,
        // allowContinuation defaults to false (spec section 4): a rally leg-in and a rally leg-out make no zone
        expected: {zones: []}
    },
    {
        rule: 'zone.continuation.dbd_off', name: 'Drop-Base-Drop is not a zone by default', kind: 'zones',
        bars: {LTF: DBD}, price: 80,
        // Mirror of RBR about 200. allowContinuation defaults to false, so no zone
        expected: {zones: []}
    },
    {
        rule: 'zone.continuation.rbr_on_is_demand', name: 'with allowContinuation, Rally-Base-Rally is demand',
        kind: 'zones',
        bars: {LTF: RBR}, price: 120, params: {allowContinuation: true},
        // The leg-out sets the type: a rally leg-out gives demand (image2). Base rows 1 to 2.
        expected: {zones: [{type: 'demand', firstBar: 1, lastBar: 2}]}
    },
    {
        rule: 'zone.continuation.dbd_on_is_supply', name: 'with allowContinuation, Drop-Base-Drop is supply',
        kind: 'zones',
        bars: {LTF: DBD}, price: 80, params: {allowContinuation: true},
        // A drop leg-out gives supply (image2). Base rows 1 to 2.
        expected: {zones: [{type: 'supply', firstBar: 1, lastBar: 2}]}
    },
    {
        rule: 'zone.legin.required', name: 'a base with no leg-in is not a zone', kind: 'zones',
        bars: {LTF: [
            [100, 102, 98, 100.5], // 0 boring: body 0.5 <= 0.5 x 4
            [100.5, 102, 98, 100], // 1 boring: body 0.5 <= 0.5 x 4
            [100, 110, 99, 109]    // 2 exciting: body 9 > 0.5 x 11
        ]},
        price: 120,
        // min_legin_candles = 1 (spec section 13): rows 0-1 start the series, so there is no leg-in
        expected: {zones: []}
    },
    {
        rule: 'zone.legout.required', name: 'a base with no leg-out yet is not a zone', kind: 'zones',
        bars: {LTF: DBR.slice(0, 4)}, price: 105,
        // min_legout_candles = 1 (spec section 13): the series ends with the base, so there is no leg-out
        expected: {zones: []}
    },
    {
        rule: 'zone.legout.run_ends_at_first_boring',
        name: 'the leg-out is the exciting run up to the first boring candle',
        kind: 'legOut', base: [2, 3],
        bars: {LTF: DBR.concat([
            [111, 122, 110, 121], // 6 leg-out: body 10 > 0.5 x 12, exciting
            [121, 124, 119, 122]  // 7 body 1 <= 0.5 x 5, boring: ends the run
        ])},
        price: 122,
        // Rows 4, 5 and 6 are exciting and row 7 is boring (spec section 12 item 3): a leg-out of 3 candles
        expected: {legOutCount: 3}
    },
    {
        rule: 'zone.invalidation.close_beyond_distal', name: 'a close beyond the distal line drops the zone',
        kind: 'zones',
        bars: {LTF: DBR.concat([
            [111, 112, 84, 85] // 6 closes at 85, below the distal line 88
        ])},
        price: 85,
        // Spec section 5.1: any close beyond the distal line drops the zone (low-confidence research default)
        expected: {zones: []}
    },
    {
        rule: 'zone.invalidation.close_deeper_than_half', name: 'a close more than 50% into the zone drops it',
        kind: 'zones',
        bars: {LTF: DBR.concat([
            [111, 112, 89, 89.5] // 6 closes at 89.5
        ])},
        price: 89.5,
        // Zone 88 to 92, height 4. Depth of the close from the proximal line: 92 - 89.5 = 2.5, which is
        // 62.5% of 4 and more than 50% (spec section 5.1), so the zone is dropped
        expected: {zones: []}
    },
    {
        rule: 'zone.invalidation.close_at_half_is_valid', name: 'a close exactly 50% into the zone keeps it',
        kind: 'zones',
        bars: {LTF: DBR.concat([
            [111, 112, 89, 90] // 6 closes at 90
        ])},
        price: 90,
        // Depth 92 - 90 = 2, exactly 50% of 4. The rule says "more than 50%", so the zone is kept
        expected: {zones: [demandZone]}
    },
    {
        rule: 'zone.base.single_candle', name: 'one boring candle between a drop and a rally is a base',
        kind: 'zones',
        bars: {LTF: [
            [110, 111, 100, 101], // 0 leg-in: body 9 > 0.5 x 11, exciting, falling
            [101, 102, 91, 92],   // 1 leg-in: body 9 > 0.5 x 11, exciting, falling
            [92, 94, 89, 91],     // 2 base: body 1 <= 0.5 x 5, boring
            [91, 102, 90, 101]    // 3 leg-out: body 10 > 0.5 x 12, exciting, rising
        ]},
        price: 105,
        // Spec section 4 and section 12 item 4: the base is boring candles with no minimum beyond one
        // (research default; image31 draws bases of 2 to 9). One DBR, base row 2, demand
        expected: {zones: [{type: 'demand', firstBar: 2, lastBar: 2}]}
    },
    {
        rule: 'zone.legout.no_strength_floor', name: 'a small exciting leg-out still makes a zone', kind: 'zones',
        bars: {LTF: DBR.slice(0, 4).concat([
            [92, 92.6, 91.6, 92.6] // 4 leg-out: body 0.6 > 0.5 x 1 (range 92.6 - 91.6 = 1), exciting, rising
        ])},
        price: 95,
        // Spec section 12 item 5: "explosive" has no threshold; the strength enhancer scores the leg-out. A
        // leg-out of one barely exciting candle still makes the zone: DBR, base rows 2 to 3, demand
        expected: {zones: [demandZone]}
    },
    {
        rule: 'zone.invalidation.wick_beyond_distal_is_valid',
        name: 'a wick beyond the distal line does not drop the zone',
        kind: 'zones',
        bars: {LTF: DBR.concat([
            [111, 112, 86, 110] // 6 wicks to 86, below the distal line 88, but closes at 110
        ])},
        price: 110,
        // Only a CLOSE beyond the distal line drops a zone (spec section 5.1). The close is 110, so it stays
        expected: {zones: [demandZone]}
    }
];

module.exports.DBR = DBR;
module.exports.RBD = RBD;
