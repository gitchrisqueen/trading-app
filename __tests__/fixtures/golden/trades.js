/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Golden fixtures: entry, stop, target, exit plans, missed entries and the reward-to-risk filter
// (spec sections 10 and 11; diagrams image21, image22, image6, md).
// A buy from the demand of the scenario (scenarios.js): entry 92 (proximal, limit), stop = distal 88 minus the
// buffer, price 96. A sell from the supply: entry S (proximal), stop = distal S + 3 plus the buffer.
// Risk = |entry - stop|. Reward = |target - entry|. Rows are [open, high, low, close].
// The fixtures that need an exact number set stop_buffer_ticks and stop_buffer_atr to 0 (no buffer) or give the
// buffer in ticks with stop_buffer_atr 0, so that the stop is exact whatever ATR smoothing is used.

const {supplyDemand, PRICE, DEMAND_BASE, SUPPLY_BASE} = require('./scenarios');
const {mirror} = require('./bars');

const NO_BUFFER = {stop_buffer_ticks: 0, stop_buffer_atr: 0};
const TICK = 0.5;
const PERFECT = {freshness: 3, strength: 2, time: 2, profitZone: 3};

const buy = (S, params, extra) => Object.assign({
    kind: 'trade', base: DEMAND_BASE, bars: {LTF: supplyDemand(S)}, price: PRICE, params
}, extra);

const sell = (S, params, extra) => Object.assign({
    kind: 'trade', base: SUPPLY_BASE, bars: {LTF: supplyDemand(S)}, price: PRICE, params
}, extra);

// Bracket for the stop-management fixtures: a buy, entry 92, stop 88, target 104 (risk 4, reward 12, 3R)
const BRACKET = {direction: 'buy', stop: 88, entry: 92, target: 104};

// Technical trail (spec section 11.4): a long from the demand of supplyDemand(100), entry 92, stop 88, target 100
const TRAIL_PARAMS = Object.assign({trail_mode: 'technical', exit_plan: 'opposing_zone'}, NO_BUFFER);
const TRAIL_LONG = {direction: 'buy', stop: 88, entry: 92, target: 100};
// The entry fills at row 7 (the leg-out bar trades back to 92; mirrored, to 108): the trail counts only violations
// after the fill (spec section 11.4: "after entry")
const FILLED_BAR = 7;
// Rows 8-12 after the scenario (rows 0-7). A new demand zone must be a Drop-Base-Rally, so each series is a rally,
// a drop (leg-in), a two-candle base and a rally (leg-out).
// Violated: row 8 closes at 109, above the supply distal line 103 (a close beyond the zone). The new zone sits wholly
// above the supply: base bodies 104 to 106, base wicks 104 to 107.5
const TRAIL_VIOLATED = [
    [96, 110, 95, 109],        // 8 body 13 of range 15, exciting
    [109, 110, 104, 105],      // 9 leg-in, body 4 of range 6, exciting
    [105, 107, 104, 106],      // 10 base, body 1 of range 3, boring
    [106, 107.5, 104.5, 105.5], // 11 base, body 0.5 of range 3, boring
    [105.5, 117, 105, 116]     // 12 leg-out, body 10.5 of range 12, exciting
];
// Not violated: row 8 closes at 102.5, inside the supply zone (100 to 103) and not beyond it. A new demand zone forms
// below the supply (base bodies 97 to 98, wicks 95.5 to 100) and its leg-out closes at 101.5, still inside
const TRAIL_NOT_VIOLATED = [
    [96, 103, 95, 102.5],      // 8 body 6.5 of range 8, exciting
    [102.5, 103, 97, 98],      // 9 leg-in, body 4.5 of range 6, exciting
    [98, 100, 96, 97],         // 10 base, body 1 of range 4, boring
    [97, 99, 95.5, 97.5],      // 11 base, body 0.5 of range 3.5, boring
    [97.5, 102, 97, 101.5]     // 12 leg-out, body 4 of range 5, exciting
];


module.exports = [
    Object.assign({
        rule: 'trade.entry.limit_at_proximal.demand', name: 'a demand zone: limit buy at the proximal line',
        // Proximal = top of the highest base body = 92 (rows 5-6 bodies 91 to 92). Buy limit (spec sections 10, 4.3)
        expected: {direction: 'buy', entry: 92, entryOrder: 'buy_limit'}
    }, buy(108, NO_BUFFER)),
    Object.assign({
        rule: 'trade.entry.limit_at_proximal.supply', name: 'a supply zone: limit sell at the proximal line',
        // Proximal = bottom of the lowest base body = 108 (rows 1-2 bodies 108 to 109). Sell limit
        expected: {direction: 'sell', entry: 108, entryOrder: 'sell_limit'}
    }, sell(108, NO_BUFFER)),

    Object.assign({
        rule: 'trade.stop.at_distal_without_buffer.demand', name: 'no buffer: the buy stop sits on the distal line',
        // Distal = lowest wick of the base and first leg-out candle = 88, buffer 0, so stop 88
        expected: {stop: 88, stopOrder: 'sell_stop_market'}
    }, buy(108, NO_BUFFER)),
    Object.assign({
        rule: 'trade.stop.at_distal_without_buffer.supply', name: 'no buffer: the sell stop sits on the distal line',
        // Distal = highest wick of the base and first leg-out candle = max(111, 109.5) = 111, so stop 111
        expected: {stop: 111, stopOrder: 'buy_stop_market'}
    }, sell(108, NO_BUFFER)),
    Object.assign({
        rule: 'trade.stop.buffer_beyond_distal.demand', name: 'the buy stop is 2 ticks below the distal line',
        // Buffer = max(2 ticks, 0.1 x ATR) with the ATR term set to 0 = 2 x 0.5 = 1. Stop = 88 - 1 = 87
        expected: {stop: 87}
    }, buy(108, {stop_buffer_ticks: 2, stop_buffer_atr: 0, tick_size: TICK})),
    Object.assign({
        rule: 'trade.stop.buffer_beyond_distal.supply', name: 'the sell stop is 2 ticks above the distal line',
        // Buffer 1 as above. Stop = 111 + 1 = 112
        expected: {stop: 112}
    }, sell(108, {stop_buffer_ticks: 2, stop_buffer_atr: 0, tick_size: TICK})),

    Object.assign({
        rule: 'trade.target.opposing_zone', name: 'target = the opposing zone proximal line (opposing_zone plan)',
        // The supply proximal line is 120 (S), so the buy target is 120
        expected: {target: 120, targetOrder: 'sell_limit'}
    }, buy(120, Object.assign({exit_plan: 'opposing_zone'}, NO_BUFFER))),
    Object.assign({
        rule: 'exit.plan1.target_3r', name: 'Plan #1: the target is 3R',
        // Risk 92 - 88 = 4. 3R = 12. Target 92 + 12 = 104 (the opposing supply at 120 is farther and is ignored)
        expected: {target: 104}
    }, buy(120, Object.assign({exit_plan: 'plan1'}, NO_BUFFER))),
    Object.assign({
        rule: 'exit.plan2.target_2r', name: 'Plan #2: the target is 2R',
        // Risk 4. 2R = 8. Target 92 + 8 = 100
        expected: {target: 100}
    }, buy(120, Object.assign({exit_plan: 'plan2'}, NO_BUFFER))),
    Object.assign({
        rule: 'exit.plan1.target_3r.sell', name: 'Plan #1 on a sell: the target is 3R below the entry',
        // Sell from the supply at S = 120: entry 120, stop 123 (distal 120 + 3), risk 3. 3R = 9. Target 120 - 9 = 111
        expected: {target: 111}
    }, sell(120, Object.assign({exit_plan: 'plan1'}, NO_BUFFER))),

    // Break-even moves. Price is the last traded price; the bracket is BRACKET (risk 4)
    {
        rule: 'exit.plan1.breakeven_at_2r', name: 'Plan #1: at +2R the stop moves to the entry', kind: 'manage',
        bracket: BRACKET, price: 100, params: {exit_plan: 'plan1'},
        // +2R is 92 + 2 x 4 = 100. Price 100 has reached it, so the stop moves to the entry, 92
        expected: {stop: 92}
    },
    {
        rule: 'exit.plan1.no_move_below_2r', name: 'Plan #1: below +2R the stop stays', kind: 'manage',
        bracket: BRACKET, price: 99.5, params: {exit_plan: 'plan1'},
        // 99.5 is below 100 (+2R), so the stop stays at 88
        expected: {stop: 88}
    },
    {
        rule: 'exit.plan2.breakeven_at_1r', name: 'Plan #2: at +1R the stop moves to the entry', kind: 'manage',
        bracket: BRACKET, price: 96, params: {exit_plan: 'plan2'},
        // +1R is 92 + 4 = 96. Price 96 has reached it, so the stop moves to the entry, 92
        expected: {stop: 92}
    },
    {
        rule: 'exit.plan2.no_move_below_1r', name: 'Plan #2: below +1R the stop stays', kind: 'manage',
        bracket: BRACKET, price: 95.5, params: {exit_plan: 'plan2'},
        // 95.5 is below 96 (+1R), so the stop stays at 88
        expected: {stop: 88}
    },
    {
        rule: 'exit.stop_moves_only_toward_profit', name: 'a stop already past break-even is not moved back',
        kind: 'manage', bracket: BRACKET, currentStop: 94, price: 100, params: {exit_plan: 'plan1'},
        // The stop is already at 94, above the entry 92. Moving it to break-even (92) would move it away from profit.
        // The md says to move the stop only toward profitability, so it stays at 94
        expected: {stop: 94}
    },

    // Missed entry: bracket entry 92, target 104, reward 12. One third of the way is 92 + 4 = 96
    {
        rule: 'entry.missed.cancel_at_one_third', name: 'price one third of the way to the target: cancel the entry',
        kind: 'missed', bracket: BRACKET, price: 96.5,
        // 96.5 is 4.5 of 12 = 37.5% of the way to the target, past 1/3 (spec section 12 item 25): cancel
        expected: {cancelled: true}
    },
    {
        rule: 'entry.missed.keep_before_one_third', name: 'price short of one third of the way: keep the entry',
        kind: 'missed', bracket: BRACKET, price: 95.5,
        // 95.5 is 3.5 of 12 = 29% of the way to the target, short of 1/3: keep the entry
        expected: {cancelled: false}
    },

    // A queued limit entry once price has reached the zone (issue #179). Spec section 10: the limit goes "before
    // price reaches the proximal line"; the zone entry ("anywhere inside the zone") is not implemented. A line
    // touched exactly counts as reached (section 5). So nothing is sent and the bracket leaves the queue.
    {
        rule: 'entry.limit.not_sent_inside_zone.demand', name: 'buy: price inside the zone, nothing is sent',
        kind: 'place', bracket: BRACKET, price: 90,
        // Entry 92 (proximal), stop 88: 90 is between them, inside the demand zone
        expected: {sent: 'none', queued: false}
    },
    {
        rule: 'entry.limit.not_sent_inside_zone.demand', name: 'buy: price exactly on the proximal line',
        kind: 'place', bracket: BRACKET, price: 92,
        // 92 is the entry: price has reached the proximal line
        expected: {sent: 'none', queued: false}
    },
    {
        rule: 'entry.limit.not_sent_inside_zone.demand', name: 'buy: price beyond the stop',
        kind: 'place', bracket: BRACKET, price: 87,
        // 87 is below the stop 88: past the zone, the limit entry is missed as well
        expected: {sent: 'none', queued: false}
    },
    {
        rule: 'entry.limit.not_sent_inside_zone.supply', name: 'sell: price inside the zone, nothing is sent',
        kind: 'place', bracket: {direction: 'sell', stop: 112, entry: 108, target: 96}, price: 110,
        // Entry 108 (proximal), stop 112: 110 is between them, inside the supply zone
        expected: {sent: 'none', queued: false}
    },
    {
        rule: 'entry.limit.not_sent_inside_zone.supply', name: 'sell: price exactly on the proximal line',
        kind: 'place', bracket: {direction: 'sell', stop: 112, entry: 108, target: 96}, price: 108,
        expected: {sent: 'none', queued: false}
    },
    {
        rule: 'entry.limit.sent_before_proximal', name: 'buy: price above the proximal line, a limit is sent',
        kind: 'place', bracket: BRACKET, price: 93,
        // 93 is 1 above the entry 92, within a third of the 12-point reward: a buy limit at 92 is sent
        expected: {sent: 'limit', queued: false}
    },

    // One zone pair (issue #193, spec section 5). The buy from the demand of supplyDemand(S): entry 92, zone 88 to 92,
    // price 96. Strength 2 and time 2 are fixed, so the score is freshness + 4 + the profit zone given. A bar whose
    // low reaches 92 or below is a visit to the zone (wick rule). The minimum score is 8.
    {
        rule: 'entry.zone_pair.one_bracket', name: 'two decisions with stops a tick apart: one bracket queued',
        kind: 'zonePair', bars: {LTF: supplyDemand(120)}, price: PRICE, curve: 'low', trend: 'up',
        params: {stop_buffer_ticks: 0, stop_buffer_atr: 0.5}, enhancers: {strength: 2, time: 2, profitZone: 3},
        // The buffer is half the ATR. The added bar (a boring bar, range 13, low 95: not in the zone) raises the
        // ATR, so the stop moves one tick (83.5 to 83) and the 3R target with it: the second decision has a new uid
        // for the same zone pair. It replaces the first in the queue instead of joining it
        steps: ['decide', {bars: [[96, 108, 95, 97]]}, 'decide'],
        expected: {entries: [], queued: 1, replaced: 1, staleDropped: 0}
    },
    {
        rule: 'entry.zone_pair.stale_score_dropped', name: 'a visit before the entry is placed drops a score of 8.5',
        kind: 'zonePair', bars: {LTF: supplyDemand(104)}, price: PRICE, curve: 'low', trend: 'up', params: NO_BUFFER,
        enhancers: {strength: 2, time: 2, profitZone: 1.5},
        // Queued at 3 + 4 + 1.5 = 8.5. The bar's wick reaches 91, inside the zone: one visit, freshness 1.5, score
        // 7 < 8. Price 96 is outside the zone, so the entry is not missed (#179); it is dropped for its score
        steps: ['decide', {bars: [[95, 96, 91, 95]]}, 'place'],
        expected: {entries: [], queued: 0, replaced: 0, staleDropped: 1}
    },
    {
        rule: 'entry.zone_pair.stale_score_dropped', name: 'a score of 10 still holds after the visit and is placed',
        kind: 'zonePair', bars: {LTF: supplyDemand(104)}, price: PRICE, curve: 'low', trend: 'up', params: NO_BUFFER,
        enhancers: {strength: 2, time: 2, profitZone: 3},
        // Queued at 3 + 4 + 3 = 10; after the visit 1.5 + 4 + 3 = 8.5 >= 8: the limit entry is sent
        steps: ['decide', {bars: [[95, 96, 91, 95]]}, 'place'],
        expected: {entries: ['first'], queued: 0, replaced: 0, staleDropped: 0}
    },
    {
        rule: 'entry.zone_pair.trade_again_lower_freshness', name: 'traded once, decided again at 8.5: traded again',
        kind: 'zonePair', bars: {LTF: supplyDemand(104)}, price: PRICE, curve: 'low', trend: 'up', params: NO_BUFFER,
        enhancers: {strength: 2, time: 2, profitZone: 3},
        // The first entry (score 10) fills on the visit and the trade ends. The next decision scores the zone with
        // one visit: 1.5 + 4 + 3 = 8.5 >= 8, so it is traded again. Its prices equal the first's (no buffer), so it
        // goes out under the repeat label, never the finished one
        steps: ['decide', 'place', {bars: [[95, 96, 91, 95]]}, 'finish', {bars: [[95, 97, 94, 96]]}, 'decide',
            'place'],
        expected: {entries: ['first', 'repeat'], queued: 0, replaced: 0, staleDropped: 0}
    },
    {
        rule: 'entry.zone_pair.trade_again_lower_freshness', name: 'traded once, decided again at 7: not traded',
        kind: 'zonePair', bars: {LTF: supplyDemand(104)}, price: PRICE, curve: 'low', trend: 'up', params: NO_BUFFER,
        enhancers: {strength: 2, time: 2, profitZone: 1.5},
        // First entry at 8.5. After its fill visit the zone scores 1.5: 1.5 + 4 + 1.5 = 7 < 8, no second trade
        steps: ['decide', 'place', {bars: [[95, 96, 91, 95]]}, 'finish', {bars: [[95, 97, 94, 96]]}, 'decide',
            'place'],
        expected: {entries: ['first'], queued: 0, replaced: 0, staleDropped: 0}
    },

    // Reward to risk
    {
        rule: 'rr.raw_ratio_not_floored', name: 'reward to risk is not floored', kind: 'bracket',
        bracket: {direction: 'buy', stop: 90, entry: 100, target: 125},
        // Risk 100 - 90 = 10. Reward 125 - 100 = 25. 25 / 10 = 2.5 (spec section 1: reward / risk)
        expected: {risk: 10, reward: 25, rr: 2.5}
    },
    {
        rule: 'rr.exact_ratio', name: 'reward 30 over risk 10 is 3', kind: 'bracket',
        bracket: {direction: 'sell', stop: 110, entry: 100, target: 70},
        // Risk 110 - 100 = 10. Reward 100 - 70 = 30. 30 / 10 = 3
        expected: {risk: 10, reward: 30, rr: 3}
    },
    {
        rule: 'rr.min_3.take_at_3r', name: 'a trade at exactly 3R is taken', kind: 'queue',
        bars: {LTF: supplyDemand(104)}, price: PRICE, params: NO_BUFFER,
        curve: 'low', trend: 'up', zone: 'demand', enhancers: PERFECT,
        // Buy: entry 92, stop 88, risk 4. S = 104: target 104, reward 12, 12 / 4 = 3.0 >= min_reward_risk 3: take
        expected: {action: 'Buy'}
    },
    {
        rule: 'rr.min_3.skip_below_3r', name: 'a trade below 3R is skipped', kind: 'queue',
        bars: {LTF: supplyDemand(103)}, price: PRICE, params: NO_BUFFER,
        curve: 'low', trend: 'up', zone: 'demand', enhancers: PERFECT,
        // Buy: entry 92, stop 88, risk 4. S = 103: reward 11, 11 / 4 = 2.75 < 3: skip
        expected: {action: 'Wait'}
    },

    // Plan #2's 2R target is below the 3R minimum; spec section 12 item 21 makes it an explicit exception.
    // The scenario has a supply at 108, so the opposing-zone target would be 16 / 4 = 4R, but Plan #2 targets 2R
    // and is still taken
    {
        rule: 'rr.plan2_exempt_from_min_3', name: 'a Plan #2 trade at 2R is not skipped by the 3R minimum',
        kind: 'queue', bars: {LTF: supplyDemand(108)}, price: PRICE, curve: 'low', trend: 'up', zone: 'demand',
        params: Object.assign({exit_plan: 'plan2'}, NO_BUFFER), enhancers: PERFECT,
        expected: {action: 'Buy'}
    },

    // Technical trail (spec section 11.4, image20), long side. The scenario with S = 100 (supply rows 1-2: bodies
    // 100 to 101, distal 103) and a long from the demand (entry 92, stop 88), then a rally. Stop buffer 0.
    // Each time a supply zone is violated (a close beyond it), move the stop under a newly formed demand zone.
    {
        rule: 'trail.technical.long_moves_after_supply_violated',
        name: 'a close above the supply moves the stop under the new demand', kind: 'trail',
        params: TRAIL_PARAMS, bracket: TRAIL_LONG, currentStop: 88, price: 116, filledBar: FILLED_BAR,
        bars: {LTF: supplyDemand(100).concat(TRAIL_VIOLATED)},
        // Row 8 closes at 109, above the supply distal line 103: the supply is violated. Row 9 is a drop, rows 10-11
        // a base (bodies 104 to 106, wicks 104 to 107.5) and row 12 a rally: a new demand zone. Its distal is the
        // lowest wick of the base and first leg-out candle = min(104, 104.5, 105) = 104. The stop moves from 88 to 104
        expected: {stop: 104}
    },
    {
        rule: 'trail.technical.no_move_without_violation', name: 'no close beyond the supply: the stop stays',
        kind: 'trail', params: TRAIL_PARAMS, bracket: TRAIL_LONG, currentStop: 88, price: 101.5,
        filledBar: FILLED_BAR,
        bars: {LTF: supplyDemand(100).concat(TRAIL_NOT_VIOLATED)},
        // Row 8 closes at 102.5, inside the supply zone (100 to 103) and not beyond it, and no later close is beyond
        // it (the last close is 101.5), so the supply is never violated. A new demand zone forms at rows 10-11, but the
        // stop only moves after a violation: it stays 88
        expected: {stop: 88}
    },
    {
        rule: 'trail.technical.short_mirror',
        name: 'short side: a close below the demand moves the stop above the new supply',
        kind: 'trail', params: TRAIL_PARAMS, currentStop: 112, price: 84, filledBar: FILLED_BAR,
        bracket: {direction: 'sell', stop: 112, entry: 108, target: 100},
        bars: {LTF: mirror(supplyDemand(100).concat(TRAIL_VIOLATED), 200)},
        // Mirror of the long case about 200 (price p becomes 200 - p): the new supply distal is 200 - 104 = 96.
        // Spec section 12 item 29: the short-side trail is the mirror of the long side. The stop moves from 112 to 96
        expected: {stop: 96}
    },

    // Entry mode: confirmation. The demand of the scenario, then a bar that dips into the zone and closes back above
    // the proximal line
    {
        rule: 'trade.entry.confirmation.demand', name: 'confirmation: market buy on the close back above proximal',
        kind: 'confirmation', base: DEMAND_BASE, params: {entry_mode: 'confirmation'},
        bars: {LTF: supplyDemand(108).concat([[96, 96.5, 90, 93]])}, price: 93,
        // The last bar wicks to 90 (inside the zone 88 to 92) and closes at 93, back above the proximal line 92.
        // Confirmation entry: a market buy on that bar's close, so the entry is 93 (spec section 12 item 22)
        expected: {orderType: 'market', entry: 93}
    },
    {
        rule: 'trade.entry.confirmation.supply', name: 'confirmation: market sell on the close back below proximal',
        // base rows 5-6 are the mirrored demand: here they are the supply zone (DEMAND_BASE is a row range)
        kind: 'confirmation', base: DEMAND_BASE, params: {entry_mode: 'confirmation'},
        bars: {LTF: mirror(supplyDemand(108).concat([[96, 96.5, 90, 93]]), 200)}, price: 107,
        // Mirror of the demand case about 200: the supply zone (rows 5-6) has proximal 108 and distal 112. The last bar
        // wicks to 110 (inside the zone 108 to 112) and closes at 107, back below the proximal line 108. Confirmation
        // entry: a market sell on that bar's close, so the entry is 107 (spec section 12 item 22)
        expected: {orderType: 'market', entry: 107}
    }
];
