/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Golden fixtures: zone line placement (spec section 4.3; diagrams image1, image15).
// Demand: proximal = top of the highest candle BODY in the base; distal = lowest WICK of the
// base plus the first leg-out candle (default distal_span; the whole structure is the option
// distal_span = "entire_structure"). Supply is the mirror.
// The supply fixtures are the demand fixtures mirrored about 200: price p becomes 200 - p.
// Rows are [open, high, low, close]. Base rows 2 and 3 in every fixture.

const {mirror} = require('./bars');

const BASE = [2, 3];

// Common rows: leg-in 0-1 (exciting), base 2-3 (boring), leg-out 4-5 (exciting), as in zone-shape.js
const LEG_IN = [[110, 111, 100, 101], [101, 102, 91, 92]];
const BASE_ROWS = [
    [92, 94, 89, 91], // 2 body 1 <= 0.5 x 5, boring. Body 91 to 92, wick 89 to 94
    [91, 93, 88, 92]  // 3 body 1 <= 0.5 x 5, boring. Body 91 to 92, wick 88 to 93
];
const LEG_OUT = [[92, 102, 91, 101], [101, 112, 100, 111]];

const demandCases = [
    {
        key: 'proximal', name: 'proximal is the top of the highest base body',
        rows: LEG_IN.concat(BASE_ROWS, LEG_OUT),
        // Base bodies span 91 to 92, so the highest body top is 92. The base wick reaches 94 and the
        // leg-out bodies reach 102; neither counts (image1: the highest body IN THE BASE)
        expected: {proximal: 92}
    },
    {
        key: 'distal', name: 'distal is the lowest wick of the base',
        rows: LEG_IN.concat(BASE_ROWS, LEG_OUT),
        // Base lows are 89 and 88; the first leg-out candle's low is 91. The lowest is 88
        expected: {distal: 88}
    },
    {
        key: 'distal.first_legout_wick', name: 'distal reaches the first leg-out candle wick',
        rows: LEG_IN.concat(BASE_ROWS, [
            [92, 102, 86, 101], // 4 first leg-out: low 86 is below the base lows; body 9 > 0.5 x 16, exciting
            [101, 112, 100, 111]
        ]),
        // Base lows 89 and 88, first leg-out low 86: the lowest of base plus first leg-out candle is 86
        expected: {distal: 86}
    },
    {
        key: 'distal.ignores_leg_in_wick', name: 'distal ignores a leg-in wick below the base',
        rows: [LEG_IN[0], [101, 102, 85, 92]].concat(BASE_ROWS, LEG_OUT),
        // Row 1 is the last leg-in candle: low 85, body 9 > 0.5 x 17, exciting. By default the distal
        // span is the base plus the first leg-out candle, so 85 is outside it: the distal is 88
        expected: {distal: 88}
    },
    {
        key: 'distal.entire_structure', name: 'entire_structure distal reaches the leg-in wick',
        rows: [LEG_IN[0], [101, 102, 85, 92]].concat(BASE_ROWS, LEG_OUT),
        params: {distal_span: 'entire_structure'},
        // distal_span = entire_structure takes the lowest wick of the whole Drop-Base-Rally: the leg-in low 85
        expected: {distal: 85}
    }
];

const fixtures = [];

for (const c of demandCases) {
    fixtures.push({
        rule: 'lines.demand.' + c.key, name: c.name, kind: 'lines', base: BASE,
        bars: {LTF: c.rows}, price: 105, params: c.params,
        expected: Object.assign({type: 'demand'}, c.expected)
    });
}

// Supply: mirror of the demand fixtures about 200. Proximal 92 becomes 200 - 92 = 108 (the bottom of the
// lowest base body); distal 88 becomes 200 - 88 = 112 (the highest wick); and so on.
const mirrorOf = (v) => 200 - v;
for (const c of demandCases) {
    const expected = {type: 'supply'};
    for (const [key, value] of Object.entries(c.expected)) {
        expected[key] = mirrorOf(value);
    }
    fixtures.push({
        rule: 'lines.supply.' + c.key, name: 'supply, mirrored: ' + c.name, kind: 'lines', base: BASE,
        bars: {LTF: mirror(c.rows, 200)}, price: mirrorOf(105), params: c.params,
        expected
    });
}

module.exports = fixtures;
