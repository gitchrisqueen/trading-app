/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Golden fixtures: position sizing (spec section 11.5; md "2% rule").
// Risk at most 2% of the account per trade. Size = risk amount / risk per unit, rounded DOWN to the size step.
// Below one lot the trade is skipped (size 0).
//
// Tick form:
//   risk_amount   = account x risk_pct
//   risk_ticks    = |entry - stop| / tick_size
//   risk_per_unit = risk_ticks x tick_value        (tick_value = tick_size x multiplier)
//   units         = floor(risk_amount / risk_per_unit)
// Instrument for the tick fixtures: tick_size 0.25, multiplier 50, so tick_value = 12.5. Account $100,000 (the fake
// connector holds 1 coin at a price of 100000). risk_pct 0.02, so risk_amount = $2,000. Size step 1.
//
// Inverse-contract form (BTC-PERPETUAL: quoted in USD, settled in BTC):
//   risk_BTC   = equity_BTC x risk_pct
//   USD amount = risk_BTC / |1/entry - 1/stop|  =  risk_BTC x entry x stop / |entry - stop|
// rounded down to the contract step (10 USD).

const TICK_PARAMS = {tick_size: 0.25, multiplier: 50, size_step: 1, risk_pct: 0.02};
const tick = (rule, name, entry, stop, expected, extra) => Object.assign({
    rule, name, kind: 'size', form: 'tick', entry, stop, price: 100000, params: TICK_PARAMS,
    connector: {accountTotalBTC: 1}, expected: {size: expected}
}, extra);

const INVERSE_PARAMS = {risk_pct: 0.01, size_step: 10};
const inverse = (rule, name, equityBTC, entry, stop, expected) => ({
    rule, name, kind: 'size', form: 'inverse', equityBTC, entry, stop, price: entry,
    params: INVERSE_PARAMS, connector: {accountTotalBTC: equityBTC}, expected: {size: expected}
});

module.exports = [
    // Entry 5000, stop 4990: 10 points = 10 / 0.25 = 40 ticks. Per unit 40 x 12.5 = 500. 2000 / 500 = 4.0, so 4
    tick('sizing.tick.units', 'tick form: 40 ticks of risk sizes 4 units', 5000, 4990, 4),
    // Entry 5000, stop 4991: 9 points = 36 ticks. Per unit 36 x 12.5 = 450. 2000 / 450 = 4.44, rounded down to 4
    tick('sizing.tick.round_down', 'tick form: 4.44 units round down to 4', 5000, 4991, 4),
    // Entry 5000, stop 4800: 200 points = 800 ticks. Per unit 800 x 12.5 = 10000.
    // 2000 / 10000 = 0.2, below one lot: 0
    tick('sizing.tick.skip_below_one_lot', 'tick form: 0.2 of a lot is skipped', 5000, 4800, 0),
    // Entry 5000, stop 4995: 5 points = 20 ticks. Per unit 250. 2000 / 250 = 8. A stop half as wide gives twice the
    // size of the 4990 case (4), so the stop distance sets the size
    tick('sizing.stop_distance_sets_size', 'a tighter stop gives a larger size', 5000, 4995, 8),
    // risk_pct 0.05 is above the 2% cap, so it is capped at 0.02: the same $2,000 and the same 4 units as the
    // first case
    tick('sizing.risk_capped_at_2_percent', 'a risk_pct above 2% is capped at 2%', 5000, 4990, 4,
        {params: Object.assign({}, TICK_PARAMS, {risk_pct: 0.05})}),

    // Equity 1 BTC, risk 1%: risk_BTC 0.01. |1/60000 - 1/59400| = 600 / (60000 x 59400) = 1.6835e-7.
    // 0.01 x 60000 x 59400 / 600 = 59,400 USD, already a multiple of 10
    inverse('sizing.inverse.units', 'inverse form: 0.01 BTC of risk over a 600 point stop is 59,400 USD',
        1, 60000, 59400, 59400),
    // Entry 60000, stop 59450: 550 points. 0.01 x 60000 x 59450 / 550 = 64,854.54 USD, rounded down to a
    // multiple of 10: 64,850
    inverse('sizing.inverse.round_down', 'inverse form: 64,854.54 USD rounds down to 64,850',
        1, 60000, 59450, 64850),
    // Equity 0.0001 BTC: risk_BTC 0.000001. 0.000001 x 60000 x 59400 / 600 = 5.94 USD, below one 10 USD contract: 0
    inverse('sizing.inverse.skip_below_one_lot', 'inverse form: 5.94 USD is below one contract, skipped',
        0.0001, 60000, 59400, 0)
];
