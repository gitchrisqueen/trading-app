/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Golden fixtures: the decision matrix (spec section 8; diagram image5) and the minimum score (spec section 9).
// All 18 cells: curve (High, Equilibrium, Low) x zone type (Supply, Demand) x trend (Down, Sideways, Up).
// The zone is on the LTF for every cell (spec section 12 item 13), so the fixtures give LTF bars only.
// The scenario (scenarios.js) has a fresh supply (proximal 108) and a fresh demand (proximal 92), price 96.
// Spec trade checks: a buy has entry 92, stop 88, target 108: risk 4, reward 16, 4R, at least 3R.
// A sell has entry 108, stop 111 (distal 108 + 3), target 92: risk 3, reward 16, 5.33R.
// Odds enhancers are fixed at 3 + 2 + 2 + 3 = 10 so that only the matrix decides.

const {supplyDemand, PRICE} = require('./scenarios');

const BARS = {LTF: supplyDemand(108)};
const PERFECT = {freshness: 3, strength: 2, time: 2, profitZone: 3};

// Image5, row by row. Columns: Supply Down, Supply Sideways, Supply Up, Demand Down, Demand Sideways, Demand Up.
const MATRIX = {
    high: ['Sell', 'Sell', 'Sell', 'Wait', 'Wait', 'Wait'],
    equilibrium: ['Sell', 'Sell', 'Wait', 'Wait', 'Buy', 'Buy'],
    low: ['Wait', 'Wait', 'Wait', 'Buy', 'Buy', 'Buy']
};
const COLUMNS = [['supply', 'down'], ['supply', 'sideways'], ['supply', 'up'],
    ['demand', 'down'], ['demand', 'sideways'], ['demand', 'up']];

const fixtures = [];
for (const [curve, row] of Object.entries(MATRIX)) {
    row.forEach((action, i) => {
        const [zone, trend] = COLUMNS[i];
        fixtures.push({
            rule: `matrix.${curve}.${zone}.${trend}`,
            name: `${curve} curve, ${zone} zone, ${trend}: ${action}`,
            kind: 'queue', bars: BARS, price: PRICE, curve, trend, zone, enhancers: PERFECT,
            // The expected action is this cell of the MATRIX table above (image5). Wait means no order for the zone
            expected: {action}
        });
    });
}

fixtures.push(
    {
        rule: 'matrix.unknown_trend.wait', name: 'an unknown trend means no trade and no error', kind: 'queue',
        bars: BARS, price: PRICE, curve: 'low', trend: 'unknown', zone: 'demand', enhancers: PERFECT,
        // Spec sections 6 and 8: a missing input means Wait. The engine must not throw
        expected: {action: 'Wait', queued: []}
    },
    {
        rule: 'matrix.unknown_curve.wait', name: 'an unknown curve means no trade and no error', kind: 'queue',
        bars: BARS, price: PRICE, curve: 'unknown', trend: 'up', zone: 'demand', enhancers: PERFECT,
        // Spec section 6: with no fresh supply or no fresh demand the curve is unknown and the action is Wait
        expected: {action: 'Wait', queued: []}
    },
    {
        rule: 'score.default_min_8.take_at_8', name: 'a score of 8 is taken with the default minimum',
        kind: 'queue', bars: BARS, price: PRICE, curve: 'low', trend: 'up', zone: 'demand',
        enhancers: {freshness: 3, strength: 1, time: 1, profitZone: 3},
        // 3 + 1 + 1 + 3 = 8, and the default min_score is 8 (spec section 9): 8 >= 8, so Buy
        expected: {action: 'Buy', entry: 'limit'}
    },
    {
        rule: 'score.default_min_8.skip_at_7_5', name: 'a score of 7.5 is skipped with the default minimum',
        kind: 'queue', bars: BARS, price: PRICE, curve: 'low', trend: 'up', zone: 'demand',
        enhancers: {freshness: 1.5, strength: 1, time: 2, profitZone: 3},
        // 1.5 + 1 + 2 + 3 = 7.5, below the default min_score 8 (spec section 9), so skip
        expected: {action: 'Wait', entry: 'skip'}
    },
    {
        rule: 'score.min_score_param.raise', name: 'raising min_score to 9 skips a score of 8', kind: 'queue',
        bars: BARS, price: PRICE, curve: 'low', trend: 'up', zone: 'demand', params: {min_score: 9},
        enhancers: {freshness: 3, strength: 1, time: 1, profitZone: 3},
        // 3 + 1 + 1 + 3 = 8 < 9, so skip. The md says the trader chooses the minimum (spec section 9)
        expected: {action: 'Wait', entry: 'skip'}
    },
    {
        rule: 'score.min_score_param.lower', name: 'lowering min_score to 5 takes a score of 5', kind: 'queue',
        bars: BARS, price: PRICE, curve: 'low', trend: 'up', zone: 'demand', params: {min_score: 5},
        enhancers: {freshness: 3, strength: 2, time: 0, profitZone: 0},
        // 3 + 2 + 0 + 0 = 5 >= 5, so Buy
        expected: {action: 'Buy', entry: 'limit'}
    },
    {
        rule: 'score.max_is_10', name: 'the four enhancers add up to at most 10', kind: 'scoreTotal',
        enhancers: PERFECT,
        // 3 + 2 + 2 + 3 = 10 (spec section 9)
        expected: {total: 10}
    },
    {
        rule: 'score.seiden.limit_at_9', name: 'seiden mode: 9 or more is a limit entry', kind: 'queue',
        bars: BARS, price: PRICE, curve: 'low', trend: 'up', zone: 'demand', params: {score_mode: 'seiden'},
        enhancers: {freshness: 3, strength: 2, time: 1, profitZone: 3},
        // 3 + 2 + 1 + 3 = 9: limit entry (spec section 9, option score_mode = seiden)
        expected: {action: 'Buy', entry: 'limit'}
    },
    {
        rule: 'score.seiden.confirmation_at_8', name: 'seiden mode: 8 is a confirmation entry', kind: 'queue',
        // A confirmation entry needs a confirming candle (spec section 10, item 22), so this fixture adds one to the
        // scenario: a bar that dips into the demand zone (low 90, inside 88 to 92) and closes at 93, back above the
        // proximal line 92. The supply is at 120, far enough that the room to it passes the 3R filter
        bars: {LTF: supplyDemand(120).concat([[96, 96.5, 90, 93]])}, price: 93, curve: 'low', trend: 'up',
        zone: 'demand', params: {score_mode: 'seiden'},
        enhancers: {freshness: 3, strength: 1, time: 1, profitZone: 3},
        // 3 + 1 + 1 + 3 = 8: confirmation entry, a market buy on the confirming close
        expected: {action: 'Buy', entry: 'confirmation'}
    },
    {
        rule: 'score.seiden.skip_at_7', name: 'seiden mode: 7 or less is skipped', kind: 'queue',
        bars: BARS, price: PRICE, curve: 'low', trend: 'up', zone: 'demand', params: {score_mode: 'seiden'},
        enhancers: {freshness: 3, strength: 1, time: 0, profitZone: 3},
        // 3 + 1 + 0 + 3 = 7: skipped
        expected: {action: 'Wait', entry: 'skip'}
    }
);

module.exports = fixtures;
