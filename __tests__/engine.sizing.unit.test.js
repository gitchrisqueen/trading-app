/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// T18 (issue #63): spec sizing in src/engine/sizing.js, with the arithmetic worked by hand in the comments.
// The size comes only from the stop distance and the risk budget, rounds down, and skips a trade below the
// minimum size. A property test checks the loss at the stop against an independent profit-and-loss formula.

const sizing = require('../src/engine/sizing');
const {DEFAULT_PARAMS, createParams} = require('../src/engine/params');

// Costs off, leverage check out of the way: the plain rule, as the spec writes it
const PLAIN = createParams({includeCostsInRisk: false, maxLeverage: 1000, riskPct: 0.01});
const INVERSE = sizing.normalizeSizingSpec({inverse: true, tickSize: 0.5, contractSize: 10, takerFee: 0.0005});
// ES-like linear future: tick 0.25, $50 a point, so $12.50 a tick; one contract at a time
const TICK = sizing.normalizeSizingSpec({
    inverse: false, tickSize: 0.25, tickValue: 12.5, sizeStep: 1, takerFee: 0, settlementCurrency: 'BTC'
});

/** Size an inverse trade on equity in BTC with the price at the entry. */
function inverse(equity, entry, stop, params = PLAIN, spec = INVERSE) {
    return sizing.positionSize({spec, entry, stop, equity, equityUsd: equity * entry, params});
}

/** Size a tick-form trade on an account in USD. */
function tick(equityUsd, entry, stop, params = PLAIN, spec = TICK) {
    return sizing.positionSize({spec, entry, stop, equity: equityUsd / entry, equityUsd, params});
}

describe('inverse form: USD = risk in coin / |1/entry - 1/stop|, rounded down to the contract', () => {
    test('equity 1 BTC, 1%, entry 60000, stop 59400: 59,400 USD', () => {
        // risk 0.01 BTC. |1/60000 - 1/59400| = 600 / (60000 x 59400) = 1.6835e-7. 0.01 / 1.6835e-7 = 59,400
        const r = inverse(1, 60000, 59400);
        expect(r.size).toBe(59400);
        expect(r.reason).toBeNull();
        expect(r.riskAmount).toBeCloseTo(0.01, 15);
        expect(r.lossAtStop).toBeCloseTo(0.01, 12);
    });

    test('a short mirrors the long: entry 59400, stop 60000 gives 59,400 USD', () => {
        // |1/59400 - 1/60000| is the same number, so 0.01 x 59400 x 60000 / 600 = 59,400
        expect(inverse(1, 59400, 60000).size).toBe(59400);
    });

    test('the same 600 point stop at half the price is a smaller size: the loss per USD is not linear', () => {
        // Entry 60000, stop 59400 pays 1.6835e-7 BTC per USD. Entry 30000, stop 29400 pays
        // |1/30000 - 1/29400| = 600 / (30000 x 29400) = 6.8027e-7, so 0.01 / 6.8027e-7 = 14,700
        expect(inverse(1, 30000, 29400).size).toBe(14700);
    });

    test('entry 60000, stop 59450 gives 64,854.54 USD, rounded down to 64,850', () => {
        // 0.01 x 60000 x 59450 / 550 = 35,670,000 / 550 = 64,854.545
        expect(inverse(1, 60000, 59450).size).toBe(64850);
    });

    test('a stop of exactly one tick (the minimum): 71,999,400 USD with the leverage check out of the way', () => {
        // Entry 60000, stop 59999.5. 0.01 x 60000 x 59999.5 / 0.5 = 35,999,700 / 0.5 = 71,999,400
        // (the leverage cap is lifted to 1,000,000x: 1000x of $60,000 would cut it to 60,000,000)
        expect(inverse(1, 60000, 59999.5, createParams({...PLAIN, maxLeverage: 1e6})).size).toBe(71999400);
    });

    test('a huge stop (50% away): entry 60000, stop 30000 gives 600 USD', () => {
        // |1/60000 - 1/30000| = 1/60000. 0.01 / (1/60000) = 600
        expect(inverse(1, 60000, 30000).size).toBe(600);
    });

    test('a stop under one tick away is skipped', () => {
        const r = inverse(1, 60000, 59999.7);
        expect(r.size).toBe(0);
        expect(r.reason).toMatch(/less than one tick/);
    });

    test('a stop equal to the entry is skipped', () => {
        expect(inverse(1, 60000, 60000).size).toBe(0);
    });

    test('equity 0.0001 BTC: 5.94 USD is below one 10 USD contract, skipped, never rounded up', () => {
        // risk 1e-6 BTC. 1e-6 x 60000 x 59400 / 600 = 5.94
        const r = inverse(0.0001, 60000, 59400);
        expect(r.size).toBe(0);
        expect(r.reason).toMatch(/below the minimum size 10/);
    });

    test('the minimum size is the spec minSize when it is above the contract step', () => {
        const spec = sizing.normalizeSizingSpec({inverse: true, tickSize: 0.5, contractSize: 10, minSize: 100});
        // 59,400 passes; with equity 0.001 BTC the size 59.4 is above one 10 USD step but below 100
        expect(inverse(1, 60000, 59400, PLAIN, spec).size).toBe(59400);
        expect(inverse(0.001, 60000, 59400, PLAIN, spec).size).toBe(0);
    });

    test('riskPct above 2% is clamped to 2%: the same size as 2%', () => {
        // 0.02 x 60000 x 59400 / 600 = 118,800
        expect(inverse(1, 60000, 59400, createParams({...PLAIN, riskPct: 0.05})).size).toBe(118800);
        expect(inverse(1, 60000, 59400, createParams({...PLAIN, riskPct: 0.02})).size).toBe(118800);
    });

    test('costs on: the taker fee on the stop fill and 2 ticks of slippage are in the risk', () => {
        // Entry 60000, stop 59400, slippage 2 ticks x 0.5 = 1, so the stop fills at 59399. Loss per USD =
        // (1/59399 - 1/60000) + 0.0005 / 59399 = 601 / (59399 x 60000) + 8.4175e-9 = 1.68627e-7 + 8.4175e-9
        // = 1.77045e-7 BTC. 0.01 / 1.77045e-7 = 56,483.4, down to 56,480
        const params = createParams({maxLeverage: 1000});
        const r = inverse(1, 60000, 59400, params);
        expect(r.size).toBe(56480);
        expect(r.lossAtStop).toBeLessThanOrEqual(0.01);
        expect(r.lossAtStop).toBeCloseTo(56480 * 1.77045e-7, 5);
    });

    test('costs on: a spec slippage overrides exitSlippageTicks, and 0 ticks leaves only the fee', () => {
        // Fee only: (1/59400 - 1/60000) + 0.0005 / 59400 = 1.68350e-7 + 8.4175e-9 = 1.76768e-7.
        // 0.01 / 1.76768e-7 = 56,571.9, down to 56,570
        const spec = sizing.normalizeSizingSpec({
            inverse: true, tickSize: 0.5, contractSize: 10, takerFee: 0.0005, slippageTicks: 0
        });
        expect(inverse(1, 60000, 59400, createParams({maxLeverage: 1000}), spec).size).toBe(56570);
    });

    test('a long whose slipped stop would reach 0 or below is skipped', () => {
        // Entry 3, stop 1.5, slippage 2 ticks x 0.5 = 1: fill 0.5 is above 0; but stop 1, fill 0 is not
        const params = createParams({maxLeverage: 1000});
        expect(inverse(1, 3, 1, params).reason).toMatch(/stop fill \(0\) is not above 0/);
    });
});

describe('defaults and numeric limits', () => {
    test('with no params it uses the defaults: 1% risk, costs in the risk, 3x leverage cap', () => {
        // Entry 60000, stop 59400, fill 59399 with 2 ticks of slippage, fee 0.0005: 56,483.4 down to 56,480.
        // Notional 56,480 on $60,000 is 0.94x, under the cap
        const r = sizing.positionSize({spec: INVERSE, entry: 60000, stop: 59400, equity: 1, equityUsd: 60000});
        expect(r.size).toBe(56480);
    });

    test('a size that overflows to infinity is skipped, not placed', () => {
        // Entry 1e17 and a stop one 16-point tick away: the loss per USD is about 1e-33 BTC, and a risk budget of
        // 1e298 BTC over it is 1e331, past the largest double
        const spec = sizing.normalizeSizingSpec({inverse: true, tickSize: 16, contractSize: 10});
        const r = sizing.positionSize({
            spec, entry: 1e17, stop: 1e17 - 16, equity: 1e300, equityUsd: 1e300, params: PLAIN
        });
        expect(r.size).toBe(0);
        expect(r.reason).toMatch(/not a finite number/);
    });
});

describe('equity edge cases', () => {
    test.each([
        ['zero', 0], ['negative', -1], ['NaN', NaN], ['Infinity', Infinity], ['a string', '1'], ['undefined', undefined]
    ])('equity %s: no trade', (name, equity) => {
        const r = sizing.positionSize({
            spec: INVERSE, entry: 60000, stop: 59400, equity: equity, equityUsd: 60000, params: PLAIN
        });
        expect(r.size).toBe(0);
        expect(r.reason).toMatch(/equity is zero, unknown or stale/);
    });

    test('equity in USD unknown with coin equity known: no trade', () => {
        const r = sizing.positionSize({
            spec: INVERSE, entry: 60000, stop: 59400, equity: 1, equityUsd: NaN, params: PLAIN
        });
        expect(r.size).toBe(0);
    });

    test.each([['entry', 0, 59400], ['stop', 60000, 0], ['entry NaN', NaN, 59400], ['stop negative', 60000, -5]])(
        'a bad %s price is skipped', (name, entry, stop) => {
            expect(inverse(1, entry, stop).size).toBe(0);
        });

    test('riskPct that is not a positive number is skipped', () => {
        expect(inverse(1, 60000, 59400, createParams({...PLAIN, riskPct: 0})).size).toBe(0);
        expect(inverse(1, 60000, 59400, createParams({...PLAIN, riskPct: NaN})).size).toBe(0);
    });

    test('maxLeverage that is not a positive number is skipped', () => {
        expect(inverse(1, 60000, 59400, createParams({...PLAIN, maxLeverage: 0})).reason).toMatch(/maxLeverage/);
    });
});

describe('the leverage check (a separate hard cap, not part of the size)', () => {
    test('a size over maxLeverage x equity is cut to the cap and flagged', () => {
        // Equity 1 BTC at 60000 = $60,000. A 1-tick stop sizes to 71,999,400 USD. Cap 3 x 60,000 = 180,000
        const r = inverse(1, 60000, 59999.5, createParams({...PLAIN, maxLeverage: 3}));
        expect(r.size).toBe(180000);
        expect(r.capped).toBe(true);
        expect(r.leverage).toBe(3);
        expect(r.notionalUsd).toBe(180000);
    });

    test('a size under the cap is not touched and not flagged', () => {
        // 59,400 USD on $60,000 is 0.99x
        const r = inverse(1, 60000, 59400, createParams({...PLAIN, maxLeverage: 3}));
        expect(r.size).toBe(59400);
        expect(r.capped).toBe(false);
        expect(r.leverage).toBeCloseTo(0.99, 12);
    });

    test('the cap is rounded down to the contract step', () => {
        // Equity 0.0001 BTC at 60000 = $6. Cap 3 x 6 = 18 USD, down to 10. The raw size (a 1-tick stop) is huge
        const r = inverse(0.0001, 60000, 59999.5, createParams({...PLAIN, maxLeverage: 3}));
        expect(r.size).toBe(10);
        expect(r.capped).toBe(true);
    });

    test('a cap below the minimum size skips the trade and says the cap did it', () => {
        // Equity 0.00001 BTC = $0.60. Cap 1.8 USD, below the 10 USD contract
        const r = inverse(0.00001, 60000, 59999.5, createParams({...PLAIN, maxLeverage: 3}));
        expect(r.size).toBe(0);
        expect(r.reason).toMatch(/after the 3x leverage cap/);
    });

    test('the cut size never raises the loss: the loss at the stop is below the risk budget', () => {
        const r = inverse(1, 60000, 59999.5, createParams({...PLAIN, maxLeverage: 3}));
        expect(r.lossAtStop).toBeLessThan(r.riskAmount);
    });

    test('tick form: notional is size x entry x point value', () => {
        // $100,000 account, 2% risk. Entry 5000, stop 4999.75 (1 tick): 2000 / 12.5 = 160 contracts, notional
        // 160 x 5000 x 50 = $40,000,000. Cap 3 x 100,000 = $300,000 gives 300000 / (5000 x 50) = 1.2, down to 1
        const params = createParams({...PLAIN, riskPct: 0.02, maxLeverage: 3});
        const r = tick(100000, 5000, 4999.75, params);
        expect(r.size).toBe(1);
        expect(r.capped).toBe(true);
        expect(r.notionalUsd).toBe(250000);
    });
});

describe('tick form: units = floor(risk USD / (stop ticks x tick value))', () => {
    const TWO_PCT = createParams({...PLAIN, riskPct: 0.02});

    test('40 ticks of risk sizes 4 units', () => {
        // Entry 5000, stop 4990: 10 points = 40 ticks. Per unit 40 x 12.5 = 500. 2000 / 500 = 4
        expect(tick(100000, 5000, 4990, TWO_PCT).size).toBe(4);
    });

    test('4.44 units round down to 4', () => {
        // Stop 4991: 9 points = 36 ticks, 450 per unit. 2000 / 450 = 4.44
        expect(tick(100000, 5000, 4991, TWO_PCT).size).toBe(4);
    });

    test('a stop at the minimum tick: 160 units', () => {
        // Stop 4999.75: 1 tick, 12.5 per unit. 2000 / 12.5 = 160
        expect(tick(100000, 5000, 4999.75, TWO_PCT).size).toBe(160);
    });

    test('a huge stop is below one lot and skipped', () => {
        // Stop 4000: 1000 points = 4000 ticks, 50,000 per unit. 2000 / 50000 = 0.04
        const r = tick(100000, 5000, 4000, TWO_PCT);
        expect(r.size).toBe(0);
        expect(r.reason).toMatch(/below the minimum size 1/);
    });

    test('a short: entry 5000, stop 5010 is the same 4 units as the long with a 10 point stop', () => {
        expect(tick(100000, 5000, 5010, TWO_PCT).size).toBe(4);
    });

    test('the size step: a step of 5 rounds 12.5 down to 10', () => {
        // Stop 4980: 20 points = 80 ticks, 1000 per unit. 2000 / 1000 = 2. Use a smaller stop: 4996 = 16 ticks,
        // 200 per unit, 2000 / 200 = 10. Stop 4997.5: 10 ticks, 125 per unit, 2000 / 125 = 16, down to 15
        const spec = sizing.normalizeSizingSpec({inverse: false, tickSize: 0.25, tickValue: 12.5, sizeStep: 5});
        expect(tick(100000, 5000, 4997.5, TWO_PCT, spec).size).toBe(15);
    });

    test('costs on: taker fee on the stop fill and 2 ticks of slippage', () => {
        // Entry 5000, stop 4990, slippage 2 x 0.25 = 0.5: fill 4989.5. Distance 10.5 = 42 ticks x 12.5 = 525.
        // Fee 0.0002 x 4989.5 x 50 (point value) = 49.895. Loss per unit 574.895. 2000 / 574.895 = 3.479, down to 3
        const spec = sizing.normalizeSizingSpec({
            inverse: false, tickSize: 0.25, tickValue: 12.5, sizeStep: 1, takerFee: 0.0002
        });
        const params = createParams({maxLeverage: 1000, riskPct: 0.02});
        const r = tick(100000, 5000, 4990, params, spec);
        expect(r.size).toBe(3);
        expect(r.lossAtStop).toBeCloseTo(3 * 574.895, 9);
    });

    test('helper form: getTickRisk and getTickSize', () => {
        expect(sizing.getTickRisk(100, 0.5)).toBe(200);
        // $200 / (400 ticks x 10) = 0.05, below the step of 10: 0. $200 / (0.5 x 10) = 40 -> 40
        expect(sizing.getTickSize(400, 200, 10, 10)).toBe(0);
        expect(sizing.getTickSize(0.5, 200, 10, 10)).toBe(40);
        expect(sizing.getTickSize(0, 200, 10, 10)).toBe(0);
        expect(sizing.getTickSize(NaN, 200, 10, 10)).toBe(0);
    });
});

describe('roundDownToStep', () => {
    test('rounds down, and float error in the division does not lose a step', () => {
        expect(sizing.roundDownToStep(64854.54, 10)).toBe(64850);
        expect(sizing.roundDownToStep(59399.99999999999, 10)).toBe(59400);
        expect(sizing.roundDownToStep(0.99999, 1)).toBe(0);
        expect(sizing.roundDownToStep(9.999, 10)).toBe(0);
    });
});

describe('realisedBalance', () => {
    test('removes the floating P&L of the open position, in the same currency', () => {
        expect(sizing.realisedBalance(1.5, {floating_profit_loss: 0.5}, 'BTC')).toBe(1);
        expect(sizing.realisedBalance(1.5, {floating_profit_loss: 0.5, settlement_currency: 'BTC'}, 'BTC')).toBe(1);
        expect(sizing.realisedBalance(0.8, {floating_profit_loss: -0.2}, 'BTC')).toBeCloseTo(1, 12);
    });

    test('leaves the total alone when the P&L is in another currency or there is no position', () => {
        expect(sizing.realisedBalance(1.5, {floating_profit_loss: 0.5, settlement_currency: 'ETH'}, 'BTC')).toBe(1.5);
        expect(sizing.realisedBalance(1.5, {size: null, floating_profit_loss: null, settlement_currency: 'ETH'},
            'BTC')).toBe(1.5);
        expect(sizing.realisedBalance(1.5, undefined, 'BTC')).toBe(1.5);
    });

    test('a flat position with no P&L figure leaves the total alone', () => {
        expect(sizing.realisedBalance(1.5, {size: 0, floating_profit_loss: null}, 'BTC')).toBe(1.5);
    });

    test('a position that may be open with an unknown P&L gives NaN: the realised part is unknown', () => {
        // The exchange connector reports {size: null, floating_profit_loss: null} until it knows the position
        expect(sizing.realisedBalance(1.5, {size: null, floating_profit_loss: null}, 'BTC')).toBeNaN();
        expect(sizing.realisedBalance(1.5, {size: 30, floating_profit_loss: undefined}, 'BTC')).toBeNaN();
        expect(sizing.realisedBalance(1.5, {floating_profit_loss: null}, 'BTC')).toBeNaN();
    });

    test('an unknown total stays unknown', () => {
        expect(sizing.realisedBalance(NaN, {floating_profit_loss: 0}, 'BTC')).toBeNaN();
        expect(sizing.realisedBalance(undefined, null, 'BTC')).toBeNaN();
    });

    describe('every open position (issue #231)', () => {
        const btc = (size, pnl) => ({size: size, floating_profit_loss: pnl, settlement_currency: 'BTC'});
        const eth = (size, pnl) => ({size: size, floating_profit_loss: pnl, settlement_currency: 'ETH'});

        test('two open positions in the account currency: both floating P&Ls come off', () => {
            expect(sizing.realisedBalance(3, [btc(100, 0.5), btc(-50, 0.25)], 'BTC')).toBe(2.25);
            expect(sizing.realisedBalance(3, [btc(100, 0.5), btc(-50, -0.25)], 'BTC')).toBe(2.75);
        });

        test('a one-entry array gives the same result as the bare position', () => {
            const p = btc(100, 0.3);
            expect(sizing.realisedBalance(1.5, [p], 'BTC')).toBe(sizing.realisedBalance(1.5, p, 'BTC'));
            expect(sizing.realisedBalance(1.5, [p], 'BTC')).toBe(1.5 - 0.3);
        });

        test('a position in another currency is not mixed in, known or not', () => {
            expect(sizing.realisedBalance(3, [btc(100, 0.5), eth(10, 7)], 'BTC')).toBe(2.5);
            expect(sizing.realisedBalance(3, [btc(100, 0.5), eth(null, null)], 'BTC')).toBe(2.5);
            expect(sizing.realisedBalance(3, [eth(10, 7)], 'BTC')).toBe(3);
        });

        test('one unknown floating P&L among known ones fails closed, never a partial sum', () => {
            expect(sizing.realisedBalance(3, [btc(100, 0.5), btc(null, null)], 'BTC')).toBeNaN();
            expect(sizing.realisedBalance(3, [btc(100, undefined), btc(-50, 0.25)], 'BTC')).toBeNaN();
            expect(sizing.realisedBalance(3, [{size: 5, floating_profit_loss: 'x'}, btc(-50, 0.25)], 'BTC'))
                .toBeNaN();
        });

        test('a flat position with no P&L figure does not block the sum', () => {
            expect(sizing.realisedBalance(3, [btc(100, 0.5), btc(0, null)], 'BTC')).toBe(2.5);
        });

        test('no positions, or an unknown total, behave as before', () => {
            expect(sizing.realisedBalance(3, [], 'BTC')).toBe(3);
            expect(sizing.realisedBalance(NaN, [btc(100, 0.5), btc(-50, 0.25)], 'BTC')).toBeNaN();
        });
    });
});

describe('normalizeSizingSpec', () => {
    test('maps the backtest spec of an inverse contract: size in USD, one contract is the step', () => {
        const s = sizing.normalizeSizingSpec({
            name: 'ETH-PERPETUAL', inverse: true, tickSize: 0.05, contractSize: 1, takerFee: 0.0005,
            settlementCurrency: 'ETH'
        });
        expect(s).toMatchObject({inverse: true, tickSize: 0.05, sizeStep: 1, minSize: 1, takerFee: 0.0005,
            settlementCurrency: 'ETH', quoteSettled: false});
        expect(Object.isFrozen(s)).toBe(true);
    });

    test('maps the backtest spec of a linear contract: base units, settled in the quote currency', () => {
        const s = sizing.normalizeSizingSpec({
            inverse: false, tickSize: 0.01, contractSize: 0.1, takerFee: 0.0004, settlementCurrency: 'USDC'
        });
        expect(s).toMatchObject({inverse: false, tickValue: 0.01, sizeStep: 0.1, minSize: 0.1, quoteSettled: true});
    });

    test('an engine-shaped linear spec must give its tick value: a default could be 50x off', () => {
        expect(() => sizing.normalizeSizingSpec({inverse: false, tickSize: 0.25, sizeStep: 1}))
            .toThrow(/tickValue must be a finite number above 0/);
        // An engine-shaped inverse spec never reads it
        expect(sizing.normalizeSizingSpec({inverse: true, tickSize: 0.5, sizeStep: 10}).tickValue).toBe(0.5);
    });

    test('an engine-shaped spec passes through, and a missing fee is 0', () => {
        const s = sizing.normalizeSizingSpec({inverse: false, tickSize: 0.25, tickValue: 12.5, sizeStep: 1});
        expect(s).toMatchObject({tickValue: 12.5, sizeStep: 1, minSize: 1, takerFee: 0, quoteSettled: false,
            settlementCurrency: 'BTC'});
    });

    test.each([
        ['not an object', 5, /must be an object/],
        ['null', null, /must be an object/],
        ['no tick size', {inverse: true, contractSize: 10}, /tickSize must be a finite number above 0/],
        ['no contract size', {inverse: true, tickSize: 0.5}, /sizeStep must be a finite number above 0/],
        ['negative minSize', {inverse: true, tickSize: 0.5, contractSize: 10, minSize: -1}, /minSize/],
        ['fee of 1', {inverse: true, tickSize: 0.5, contractSize: 10, takerFee: 1}, /takerFee must be in \[0, 1\)/],
        ['negative slippage', {inverse: true, tickSize: 0.5, contractSize: 10, slippageTicks: -1}, /slippageTicks/]
    ])('%s is an error that names the field', (name, raw, message) => {
        expect(() => sizing.normalizeSizingSpec(raw)).toThrow(message);
    });
});

describe('legacy sizing function', () => {
    test('legacyBracketSize is the old calculation: capped risk, rounded up, times the multiplier', () => {
        const params = createParams({minLeverage: 20, sizingMode: 'legacy'});
        // risk 100 points: min(100, 0.5) / 10 = 0.05 ticks. $200 / (0.05 x 10) = 400. Leverage min(20, 37.5) = 20.
        // Score 5 of 10 is 50%: 20 x 0.5 = 10, floor 10. Size 400 x 10 = 4000
        const position = {leverage: 50};
        expect(sizing.legacyBracketSize({risk: 100, maxAccountRiskUSD: 200, oeScore: 5, position, params})).toBe(4000);
    });
});

describe('validateSizingConfig and validateSizingMode', () => {
    test('the defaults pass in a live run and in a backtest', () => {
        expect(() => sizing.validateSizingConfig(DEFAULT_PARAMS, 'live')).not.toThrow();
        expect(() => sizing.validateSizingConfig(DEFAULT_PARAMS, 'backtest')).not.toThrow();
    });

    test('the default riskPct is 1% and the hard cap is 2%', () => {
        expect(DEFAULT_PARAMS.riskPct).toBe(0.01);
        expect(sizing.MAX_RISK_PCT).toBe(0.02);
        expect(DEFAULT_PARAMS.maxLeverage).toBe(3);
        expect(DEFAULT_PARAMS.sizingMode).toBe('spec');
    });

    test('an unknown run mode is refused', () => {
        expect(() => sizing.validateSizingConfig(DEFAULT_PARAMS, 'paper'))
            .toThrow(/runMode must be one of live, backtest/);
    });

    test('validateSizingMode does not look at riskPct', () => {
        expect(() => sizing.validateSizingMode(createParams({riskPct: 5}), 'live')).not.toThrow();
        expect(() => sizing.validateSizingConfig(createParams({riskPct: 5}), 'live')).toThrow(/hard cap/);
    });

    test('legacy mode skips the riskPct and maxLeverage checks (it reads neither) but needs a backtest', () => {
        const legacy = createParams({sizingMode: 'legacy', riskPct: 5});
        expect(() => sizing.validateSizingConfig(legacy, 'backtest')).not.toThrow();
        expect(() => sizing.validateSizingConfig(legacy, 'live')).toThrow(/backtest comparison only/);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Property test. The loss at the stop is computed here from the profit-and-loss definitions, not from the
// module's own formula: inverse P&L in coin, linear P&L in USD, fee on the closed notional.
// ---------------------------------------------------------------------------------------------------------------

/** A small seeded generator (mulberry32), so a failure reproduces. */
function rng(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Loss in coin of closing `size` USD of an inverse position at `exit`, with the taker fee on the closed value. */
function inverseLoss(size, entry, exit, long, fee) {
    const pnl = long ? size * (1 / entry - 1 / exit) : size * (1 / exit - 1 / entry);
    return -pnl + fee * size / exit;
}

/** Loss in USD of closing `size` units of a linear position at `exit`; `pointValue` USD per point per unit. */
function tickLoss(size, entry, exit, long, fee, pointValue) {
    const pnl = (long ? exit - entry : entry - exit) * pointValue * size;
    return -pnl + fee * exit * pointValue * size;
}

describe('property: the loss at the stop never exceeds riskPct x equity', () => {
    const CASES = 4000;
    const REL = 1e-9; // relative slack for float error in the final division (see STEP_EPS in sizing.js)

    function draw(rand) {
        const entry = Math.exp(Math.log(50) + rand() * (Math.log(200000) - Math.log(50)));
        const tickSize = [0.01, 0.05, 0.25, 0.5, 1][Math.floor(rand() * 5)];
        // Stop distance from half a tick to 90% of the entry, log-uniform
        const minDist = tickSize * (rand() < 0.15 ? 1 : 0.5);
        const maxDist = entry * 0.9;
        const dist = Math.exp(Math.log(minDist) + rand() * (Math.log(maxDist) - Math.log(minDist)));
        const long = rand() < 0.5;
        // Snap to the tick grid half the time, so a stop exactly one tick away occurs
        const snapped = rand() < 0.5 ? Math.max(tickSize, Math.round(dist / tickSize) * tickSize) : dist;
        const stop = long ? entry - snapped : entry + snapped;
        return {
            entry, stop, long, tickSize,
            equity: Math.exp(Math.log(1e-6) + rand() * (Math.log(1000) - Math.log(1e-6))),
            riskPct: [0.001, 0.005, 0.01, 0.02, 0.05][Math.floor(rand() * 5)],
            sizeStep: [1, 10, 100][Math.floor(rand() * 3)],
            takerFee: rand() < 0.3 ? 0 : rand() * 0.001,
            slippageTicks: Math.floor(rand() * 6),
            maxLeverage: [0.5, 1, 3, 10, 1000][Math.floor(rand() * 5)],
            costs: rand() < 0.5
        };
    }

    /** The stop price, moved against the trade by the slippage the risk assumed when costs are on. */
    function stopFillPrice(c) {
        const slip = c.costs ? c.slippageTicks * c.tickSize : 0;
        return c.long ? c.stop - slip : c.stop + slip;
    }

    test('inverse form, long and short, with and without costs', () => {
        const rand = rng(20261203);
        let sized = 0;
        let skipped = 0;
        let capped = 0;
        for (let i = 0; i < CASES; i++) {
            const c = draw(rand);
            const spec = sizing.normalizeSizingSpec({
                inverse: true, tickSize: c.tickSize, contractSize: c.sizeStep, takerFee: c.takerFee,
                slippageTicks: c.slippageTicks
            });
            const params = createParams({
                riskPct: c.riskPct, includeCostsInRisk: c.costs, maxLeverage: c.maxLeverage
            });
            const r = sizing.positionSize({
                spec, entry: c.entry, stop: c.stop, equity: c.equity, equityUsd: c.equity * c.entry, params
            });
            const risk = Math.min(c.riskPct, 0.02) * c.equity;
            const label = JSON.stringify({i, c, r});
            expect(r.size >= 0).toBe(true);
            if (r.size === 0) {
                skipped++;
                expect(typeof r.reason).toBe('string');
                continue;
            }
            sized++;
            capped += r.capped ? 1 : 0;
            expect(r.reason).toBeNull();
            // A whole number of contract steps, and at least one
            expect(Math.abs(r.size / c.sizeStep - Math.round(r.size / c.sizeStep))).toBeLessThan(1e-9);
            expect(r.size).toBeGreaterThanOrEqual(c.sizeStep);
            // The stop price, with the slippage the risk assumed when costs are on
            const exit = stopFillPrice(c);
            const fee = c.costs ? c.takerFee : 0;
            // Loss as the risk was defined: slipped stop fill plus fee when costs are on
            expect(inverseLoss(r.size, c.entry, exit, c.long, fee)).toBeLessThanOrEqual(risk * (1 + REL));
            // Loss at the plain stop with no costs is never above the budget either
            expect(inverseLoss(r.size, c.entry, c.stop, c.long, 0)).toBeLessThanOrEqual(risk * (1 + REL));
            // Notional over equity never above maxLeverage (the equity in USD is equity x entry)
            expect(r.size / (c.equity * c.entry)).toBeLessThanOrEqual(c.maxLeverage * (1 + REL));
            // The module's own report agrees with the independent loss
            expect(r.lossAtStop).toBeLessThanOrEqual(risk * (1 + REL));
            expect(label).toBeTruthy();
        }
        // The generator reaches every branch: sized trades, skipped trades and trades cut by the leverage check
        expect(sized).toBeGreaterThan(CASES / 4);
        expect(skipped).toBeGreaterThan(CASES / 20);
        expect(capped).toBeGreaterThan(CASES / 50);
    });

    test('tick form (point value 50), long and short, with and without costs', () => {
        const rand = rng(63);
        let sized = 0;
        for (let i = 0; i < CASES; i++) {
            const c = draw(rand);
            const pointValue = 50;
            const spec = sizing.normalizeSizingSpec({
                inverse: false, tickSize: c.tickSize, tickValue: c.tickSize * pointValue, sizeStep: c.sizeStep,
                takerFee: c.takerFee, slippageTicks: c.slippageTicks
            });
            const params = createParams({
                riskPct: c.riskPct, includeCostsInRisk: c.costs, maxLeverage: c.maxLeverage
            });
            const equityUsd = c.equity * c.entry;
            const r = sizing.positionSize({
                spec, entry: c.entry, stop: c.stop, equity: c.equity, equityUsd, params
            });
            const risk = Math.min(c.riskPct, 0.02) * equityUsd;
            if (r.size === 0) {
                expect(typeof r.reason).toBe('string');
                continue;
            }
            sized++;
            expect(Math.abs(r.size / c.sizeStep - Math.round(r.size / c.sizeStep))).toBeLessThan(1e-9);
            const exit = stopFillPrice(c);
            const fee = c.costs ? c.takerFee : 0;
            expect(tickLoss(r.size, c.entry, exit, c.long, fee, pointValue)).toBeLessThanOrEqual(risk * (1 + REL));
            expect(tickLoss(r.size, c.entry, c.stop, c.long, 0, pointValue)).toBeLessThanOrEqual(risk * (1 + REL));
            expect(r.size * c.entry * pointValue / equityUsd).toBeLessThanOrEqual(c.maxLeverage * (1 + REL));
        }
        expect(sized).toBeGreaterThan(CASES / 50);
    });

    test('a wider stop never gives a larger size (same entry, equity and costs)', () => {
        const rand = rng(7);
        for (let i = 0; i < 500; i++) {
            const entry = 1000 + rand() * 100000;
            const d1 = 0.5 + rand() * entry * 0.2;
            const d2 = d1 + rand() * entry * 0.2;
            const params = createParams({maxLeverage: 1000});
            const a = inverse(1, entry, entry - d1, params).size;
            const b = inverse(1, entry, entry - d2, params).size;
            expect(b).toBeLessThanOrEqual(a);
        }
    });
});
