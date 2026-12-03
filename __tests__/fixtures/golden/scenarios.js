/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Shared builders for the golden fixtures that need a supply zone and a demand zone on the LTF.
// Rows are [open, high, low, close]. Boring: body <= 0.50 x range. Exciting: body > 0.50 x range.

/**
 * A supply zone, a drop, a demand zone and a short rally. Price is 96, between them.
 * S is the supply proximal line (the bottom of the lowest base body), so the reward of a buy from the demand is
 * S - 92.
 *
 * Rows (S is the argument, m = (S + 93) / 2 is the mid point of the drop):
 *   0     leg-in of the supply: rises from S - 14 to S - 2, body 12 of range 14, exciting
 *   1-2   supply base: bodies S to S + 1, wicks S - 1 to S + 3, body 1 of range 4, boring
 *   3-4   leg-out of the supply and leg-in of the demand: falls to 92, exciting
 *         row 3 body S + 1 - m, range S + 2 - m, so body > range / 2 whenever S > 93
 *         row 4 body m - 92, range m - 91, so body > range / 2 whenever S > 93
 *   5-6   demand base: bodies 91 to 92, wicks 88 to 94, body 1 of range 5, boring
 *   7     leg-out of the demand: [92, 97, 91, 96], body 4 of range 6, exciting. Its high 97 is below the supply
 *         proximal line for every S used here (99 or more), so neither zone has been revisited: both are fresh
 * Spec lines: demand proximal 92, distal 88 (lowest wick of the base and the first leg-out candle: 88, 91);
 *             supply proximal S, distal S + 3 (highest wick of the base and the first leg-out candle: S + 3, S + 1.5).
 * Engine lines today (body distal): demand distal 91, supply distal S + 1.
 */
function supplyDemand(S) {
    const m = (S + 93) / 2;
    return [
        [S - 14, S - 1, S - 15, S - 2],
        [S + 1, S + 3, S - 1, S],
        [S, S + 3, S - 1, S + 1],
        [S + 1, S + 1.5, m - 0.5, m],
        [m, m + 0.5, 91.5, 92],
        [92, 94, 89, 91],
        [91, 93, 88, 92],
        [92, 97, 91, 96]
    ];
}

const PRICE = 96;
const DEMAND_BASE = [5, 6];
const SUPPLY_BASE = [1, 2];

module.exports = {supplyDemand, PRICE, DEMAND_BASE, SUPPLY_BASE};
