/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Characterisation tests (issue #52): position sizing (getRiskInTicks, getTradeSize,
// getLeverage, getRiskMultiplier, getMaxAccountRiskUSD, getAccountTotalUSD).
// Defaults: tickValue 10, minTickSize 0.5, contractMultiple 10, risk 2% of the account.

const {makeLogic, useFixedClock} = require('./fixtures/harness');

beforeEach(useFixedClock);
afterEach(() => jest.useRealTimers());

function logic(price = 10000, connector = {}) {
    return makeLogic({price: price, connector: connector}).tl;
}

describe('getAccountTotalUSD', () => {
    test('is BTC total times the current price', () => {
        expect(logic(10000, {accountTotalBTC: 2}).getAccountTotalUSD()).toBe(20000);
    });

    test('is 0 when not logged in', () => {
        expect(logic(10000, {loggedIn: false}).getAccountTotalUSD()).toBe(0);
    });

    test('is 0 when the price is not a number', () => {
        const {tl, connector} = makeLogic();
        connector.setPrice('BTC-PERPETUAL', 'not a number');
        expect(tl.getAccountTotalUSD()).toBe(0);
    });
});

describe('getMaxAccountRiskUSD', () => {
    test('is 2% of the account by default', () => {
        expect(logic().getMaxAccountRiskUSD()).toBe(200);
    });

    test('takes another percentage', () => {
        expect(logic().getMaxAccountRiskUSD(0.01)).toBe(100);
    });

    test('is never negative', () => {
        expect(logic(10000, {accountTotalBTC: -1}).getMaxAccountRiskUSD()).toBe(0);
    });
});

describe('getRiskInTicks', () => {
    test('a risk below the tick size is risk / tick value', () => {
        expect(logic().getRiskInTicks(0.2)).toBeCloseTo(0.02);
    });

    test('KNOWN DEFECT (T18): risk is capped at the tick size', () => {
        // KNOWN DEFECT (plan section 4, Sizing): fixed by T18.
        // Math.min(risk, minTickSize), so 1 and 100 points of risk
        // both give 0.05 "ticks".
        const tl = logic();
        expect([tl.getRiskInTicks(1), tl.getRiskInTicks(100)]).toEqual([0.05, 0.05]);
    });
});

describe('getTradeSize', () => {
    test('$200 of risk at 0.05 ticks is 400', () => {
        expect(logic().getTradeSize(0.05)).toBe(400);
    });

    test('KNOWN DEFECT (T18): position size ignores stop distance', () => {
        // KNOWN DEFECT (plan section 4, Sizing): fixed by T18.
        // a 1-point and a 100-point stop give the same size
        const tl = logic();
        expect(tl.getTradeSize(tl.getRiskInTicks(1))).toBe(tl.getTradeSize(tl.getRiskInTicks(100)));
    });

    test('KNOWN DEFECT (T18): the size rounds up to the contract multiple', () => {
        // KNOWN DEFECT (plan section 4, Sizing): fixed by T18.
        // $201 / 0.5 = 402, rounded up with ceil to 410
        expect(logic(10050).getTradeSize(0.05)).toBe(410);
    });

    test('0 ticks of risk falls back to the contract multiple', () => {
        expect(logic().getTradeSize(0)).toBe(10);
    });

    test('no account value gives 0', () => {
        expect(logic(10000, {loggedIn: false}).getTradeSize(0.05)).toBe(0);
    });
});

describe('getLeverage', () => {
    test('with no leverage on the position it is 1', () => {
        expect(logic(10000, {position: {size: 0}}).getLeverage()).toBe(1);
    });

    test('KNOWN DEFECT (T18): the clamp is inverted, so leverage is always 1', () => {
        // KNOWN DEFECT (plan section 4, Sizing): fixed by T18.
        // Math.max(1, Math.min(minDefault, leverage)) pins it to 1x
        const tl = logic(10000, {position: {size: 0, leverage: 50}});
        expect([tl.getLeverage(), tl.getLeverage(0, 100), tl.getLeverage(1, 100)]).toEqual([1, 1, 1]);
    });

    test('a minDefault above 1 is the leverage, up to 75% of the position leverage', () => {
        const tl = logic(10000, {position: {size: 0, leverage: 50}});
        expect([tl.getLeverage(10, 100), tl.getLeverage(60, 100), tl.getLeverage(60, 20)]).toEqual([10, 37.5, 20]);
    });
});

describe('getRiskMultiplier', () => {
    test('is 1 for every score at the engine defaults (leverage pinned at 1)', () => {
        const tl = logic(10000, {position: {size: 0, leverage: 50}});
        expect([0, 5, 7, 10].map((s) => tl.getRiskMultiplier(s, tl.minLeverage, tl.maxLeverage))).toEqual([1, 1, 1, 1]);
    });

    test('scales with the score when leverage is above 1', () => {
        const tl = logic(10000, {position: {size: 0, leverage: 50}});
        // leverage min(20, 37.5) = 20; score 5 is 50%, so 10
        expect(tl.getRiskMultiplier(5, 20, 100)).toBe(10);
    });
});

describe('spec rules (not implemented yet)', () => {
    // Spec section 11.5: units = floor(risk_amount / (risk_ticks x tick_value)). Fixed by T18.
    test.failing('a wider stop gives a smaller position', () => {
        const tl = logic();
        expect(tl.getTradeSize(tl.getRiskInTicks(100))).toBeLessThan(tl.getTradeSize(tl.getRiskInTicks(1)));
    });

    test.failing('the size rounds down to the size step, never up', () => {
        expect(logic(10050).getTradeSize(0.05)).toBe(400);
    });

    // Spec section 11.5: risk_ticks = abs(entry - stop) / tick_size. Fixed by T18.
    test.failing('risk in ticks is the stop distance over the tick size (100 points is 200 ticks)', () => {
        expect(logic().getRiskInTicks(100)).toBe(200);
    });
});
