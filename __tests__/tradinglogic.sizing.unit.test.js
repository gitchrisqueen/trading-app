/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Position sizing through TradingLogic (issue #52, rebuilt by T18, issue #63): the tick-form helpers
// (getRiskInTicks, getTradeSize), the account figures, the legacy sizing kept for backtest A/B runs
// (getLeverage, getRiskMultiplier and the capped tick risk), and getBracketTradeSize.
// Spec mode defaults: riskPct 1%, tickValue 10, minTickSize 0.5, contractMultiple 10. Legacy: 2% of the account.

const TradingLogic = require('../src/tradinglogic');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');
const {makeLogic, useFixedClock} = require('./fixtures/harness');

beforeEach(useFixedClock);
afterEach(() => jest.useRealTimers());

function logic(price = 10000, connector = {}, engine = undefined) {
    return makeLogic({price: price, connector: connector, logic: engine}).tl;
}

// The pre-T18 sizing, selectable in a backtest only
const LEGACY = {params: {sizingMode: 'legacy'}, backtest: true};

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
    test('is riskPct (1%) of the account by default', () => {
        expect(logic().getMaxAccountRiskUSD()).toBe(100);
    });

    test('takes another percentage', () => {
        expect(logic().getMaxAccountRiskUSD(0.02)).toBe(200);
    });

    test('a riskPct above the 2% cap is clamped to the cap when it changes after start-up', () => {
        const tl = logic();
        tl.params.riskPct = 0.05;
        expect(tl.getMaxAccountRiskUSD()).toBe(200);
    });

    test('is never negative', () => {
        expect(logic(10000, {accountTotalBTC: -1}).getMaxAccountRiskUSD()).toBe(0);
    });

    test('legacy mode reads maxAccountRiskPercent (2%)', () => {
        expect(logic(10000, {}, LEGACY).getMaxAccountRiskUSD()).toBe(200);
    });
});

describe('getRiskInTicks (spec mode)', () => {
    test('is the stop distance over the tick size, not capped (100 points is 200 ticks)', () => {
        const tl = logic();
        expect([tl.getRiskInTicks(0.5), tl.getRiskInTicks(1), tl.getRiskInTicks(100)]).toEqual([1, 2, 200]);
    });
});

describe('getTradeSize (spec mode)', () => {
    // 1 BTC at 10000 is $10,000. 1% risk is $100. Size is risk / (ticks x 10), rounded down to the multiple of 10.
    test('a wider stop gives a smaller position', () => {
        // 100 BTC = $1,000,000, risk $10,000. 1 point is 2 ticks: 10000 / 20 = 500.
        // 100 points is 200 ticks: 10000 / 2000 = 5, below the step of 10: 0
        const big = logic(10000, {accountTotalBTC: 100});
        expect([big.getTradeSize(big.getRiskInTicks(1)), big.getTradeSize(big.getRiskInTicks(100))])
            .toEqual([500, 0]);
        // 10 points is 20 ticks: 10000 / 200 = 50
        expect(big.getTradeSize(big.getRiskInTicks(10))).toBe(50);
    });

    test('the size rounds down to the contract multiple, never up', () => {
        // 2% of $10,050 = $201. 201 / (0.05 x 10) = 402, down to 400 (the old code gave 410)
        const tl = logic(10050);
        tl.params.riskPct = 0.02;
        expect(tl.getTradeSize(0.05)).toBe(400);
    });

    test('0 ticks of risk gives 0, not a lot', () => {
        expect(logic().getTradeSize(0)).toBe(0);
    });

    test('no account value gives 0', () => {
        expect(logic(10000, {loggedIn: false}).getTradeSize(0.05)).toBe(0);
    });
});

describe('legacy sizing (backtest only): the pre-T18 behaviour, kept for A/B comparison', () => {
    test('risk below the tick size is risk / tick value', () => {
        expect(logic(10000, {}, LEGACY).getRiskInTicks(0.2)).toBeCloseTo(0.02);
    });

    test('risk is capped at the tick size, so 1 and 100 points of risk both give 0.05 ticks', () => {
        const tl = logic(10000, {}, LEGACY);
        expect([tl.getRiskInTicks(1), tl.getRiskInTicks(100)]).toEqual([0.05, 0.05]);
    });

    test('$200 of risk at 0.05 ticks is 400', () => {
        expect(logic(10000, {}, LEGACY).getTradeSize(0.05)).toBe(400);
    });

    test('position size ignores stop distance', () => {
        const tl = logic(10000, {}, LEGACY);
        expect(tl.getTradeSize(tl.getRiskInTicks(1))).toBe(tl.getTradeSize(tl.getRiskInTicks(100)));
    });

    test('the size rounds up to the contract multiple: $201 / 0.5 = 402 becomes 410', () => {
        expect(logic(10050, {}, LEGACY).getTradeSize(0.05)).toBe(410);
    });

    test('0 ticks of risk falls back to the contract multiple', () => {
        expect(logic(10000, {}, LEGACY).getTradeSize(0)).toBe(10);
    });

    test('with no leverage on the position it is 1', () => {
        expect(logic(10000, {position: {size: 0}}).getLeverage()).toBe(1);
    });

    test('the leverage clamp is inverted, so leverage is always 1 at the defaults', () => {
        // Math.max(1, Math.min(minDefault, leverage)) pins it to 1x
        const tl = logic(10000, {position: {size: 0, leverage: 50}});
        expect([tl.getLeverage(), tl.getLeverage(0, 100), tl.getLeverage(1, 100)]).toEqual([1, 1, 1]);
    });

    test('a minDefault above 1 is the leverage, up to 75% of the position leverage', () => {
        const tl = logic(10000, {position: {size: 0, leverage: 50}});
        expect([tl.getLeverage(10, 100), tl.getLeverage(60, 100), tl.getLeverage(60, 20)]).toEqual([10, 37.5, 20]);
    });

    test('the multiplier is 1 for every score at the legacy defaults (leverage pinned at 1)', () => {
        const tl = logic(10000, {position: {size: 0, leverage: 50}});
        const multipliers = [0, 5, 7, 10].map(
            (s) => tl.getRiskMultiplier(s, tl.minLeverage, tl.params.legacyMaxLeverage));
        expect(multipliers).toEqual([1, 1, 1, 1]);
    });

    test('the multiplier scales with the score when leverage is above 1', () => {
        const tl = logic(10000, {position: {size: 0, leverage: 50}});
        // leverage min(20, 37.5) = 20; score 5 is 50%, so 10
        expect(tl.getRiskMultiplier(5, 20, 100)).toBe(10);
    });

    test('getBracketTradeSize in legacy mode is the old size: capped risk, rounded up, times the multiplier', () => {
        // Buy bracket stop 9900, entry 10000 (risk 100): risk in ticks min(100, 0.5) / 10 = 0.05.
        // $200 / (0.05 x 10) = 400, already a multiple of 10. Multiplier 1
        const {tl} = makeLogic({price: 10000, logic: LEGACY});
        const bo = tl.createCompleteBracketOrder(tl.getBracketOrderBlank().BUY, 9900, 10000, 10300, {});
        expect(tl.getBracketTradeSize(bo)).toEqual({size: 400, reason: null});
    });
});

describe('getBracketTradeSize (spec mode)', () => {
    // Fake connector default spec: BTC-PERPETUAL, inverse, tick 0.5, contract 10 USD, taker fee 0.0005.
    // Defaults: riskPct 1%, costs in the risk with 2 ticks of stop slippage, maxLeverage 3.
    function bracket(tl, stop = 9900, entry = 10000, target = 10300) {
        const blank = tl.getBracketOrderBlank();
        return tl.createCompleteBracketOrder(stop < entry ? blank.BUY : blank.SELL, stop, entry, target, {});
    }

    test('sizes from the stop distance with the costs in the risk', () => {
        // Equity 1 BTC, risk 0.01 BTC. Stop fill 9899 (2 ticks of slippage). Loss per USD =
        // (1/9899 - 1/10000) + 0.0005 / 9899 = 1.070815e-6 BTC. 0.01 / 1.070815e-6 = 9338.68 USD, down to 9330
        // riskFraction (T24, the open-risk limit): the loss at the stop over equity, 9330 x 1.070815e-6 / 1 BTC
        const tl = logic(10000);
        const r = tl.getBracketTradeSize(bracket(tl));
        expect(r).toEqual({size: 9330, reason: null, riskFraction: expect.any(Number)});
        expect(r.riskFraction).toBeCloseTo(9330 * 1.070815e-6, 8);
    });

    test('a wider stop gives a smaller size', () => {
        // Stop 9800: fill 9799. (1/9799 - 1/10000) = 2.0512e-6, fee 5.1026e-8: 2.1022e-6.
        // 0.01 / 2.1022e-6 = 4756.8, down to 4750
        const tl = logic(10000);
        expect(tl.getBracketTradeSize(bracket(tl, 9800)).size).toBe(4750);
    });

    test('a sell bracket is sized from the stop above the entry', () => {
        // Stop 10100: fill 10101. (1/10000 - 1/10101) = 9.9990e-7, fee 0.0005 / 10101 = 4.9500e-8: 1.04940e-6.
        // 0.01 / 1.0494e-6 = 9529.2, down to 9520
        const tl = logic(10000);
        expect(tl.getBracketTradeSize(bracket(tl, 10100, 10000, 9700)).size).toBe(9520);
    });

    test('a stop that is not one tick away is skipped, with the reason', () => {
        const tl = logic(10000);
        const r = tl.getBracketTradeSize(bracket(tl, 9999.9, 10000, 10300));
        expect(r.size).toBe(0);
        expect(r.reason).toMatch(/less than one tick/);
    });

    test('a size below the minimum contract is skipped, never rounded up to one lot', () => {
        // Equity 0.0001 BTC: risk 1e-6 BTC / 1.070815e-6 = 0.93 USD, below the 10 USD contract
        const tl = logic(10000, {accountTotalBTC: 0.0001});
        const r = tl.getBracketTradeSize(bracket(tl));
        expect(r.size).toBe(0);
        expect(r.reason).toMatch(/below the minimum size 10/);
    });

    test.each([
        ['zero equity', {accountTotalBTC: 0}],
        ['negative equity', {accountTotalBTC: -1}],
        ['not logged in', {loggedIn: false}],
        ['equity not a number', {accountTotalBTC: NaN}]
    ])('%s: no trade', (name, connector) => {
        const tl = logic(10000, connector);
        const r = tl.getBracketTradeSize(bracket(tl));
        expect(r.size).toBe(0);
        expect(r.reason).toMatch(/equity is zero, unknown or stale/);
    });

    test('no current price: no trade', () => {
        const {tl, connector} = makeLogic();
        connector.setPrice('BTC-PERPETUAL', 'not a number');
        expect(tl.getBracketTradeSize(bracket(tl)).size).toBe(0);
    });

    test('equity is the realised balance: the floating profit of the open position is taken out', () => {
        // Total 1.5 BTC with 0.5 BTC floating profit: sized from 1 BTC, the same 9330 as with no position
        const tl = logic(10000, {accountTotalBTC: 1.5, position: {size: 0, leverage: 1, floating_profit_loss: 0.5}});
        expect(tl.getBracketTradeSize(bracket(tl)).size).toBe(9330);
    });

    test('equity takes out the floating profit of every open position the connector reports (issue #231)', () => {
        // Total 2 BTC, floating 0.5 and 0.5 BTC: sized from 1 BTC, the same 9330 as the single position above
        const {tl, connector} = makeLogic({price: 10000, connector: {accountTotalBTC: 2}});
        connector.getPositions = () => [
            {size: 10, leverage: 1, floating_profit_loss: 0.5, settlement_currency: 'BTC'},
            {size: -10, leverage: 1, floating_profit_loss: 0.5, settlement_currency: 'BTC'}
        ];
        expect(tl.getBracketTradeSize(bracket(tl)).size).toBe(9330);
    });

    test('one open position with an unknown P&L among several: no trade (issue #231)', () => {
        const {tl, connector} = makeLogic({price: 10000, connector: {accountTotalBTC: 2}});
        connector.getPositions = () => [
            {size: 10, leverage: 1, floating_profit_loss: 0.5, settlement_currency: 'BTC'},
            {size: null, leverage: 1, floating_profit_loss: null, settlement_currency: 'BTC'}
        ];
        const r = tl.getBracketTradeSize(bracket(tl));
        expect(r.size).toBe(0);
        expect(r.reason).toMatch(/equity is zero, unknown or stale/);
    });

    test('the leverage check cuts the size to maxLeverage times equity', () => {
        // A 1-tick stop (entry 10000, stop 9999.5) would size to over $1m on 1 BTC; 3 x $10,000 = 30000 USD
        // riskFraction (T24): fill 9998.5, (1/9998.5 - 1/10000) + 0.0005 / 9998.5 = 6.50098e-8 BTC per USD, x 30000
        const tl = logic(10000);
        const r = tl.getBracketTradeSize(bracket(tl, 9999.5));
        expect(r).toEqual({size: 30000, reason: null, riskFraction: expect.any(Number)});
        expect(r.riskFraction).toBeCloseTo(30000 * 6.50098e-8, 8);
    });

    test('an exchange position that is still unknown (size and P&L null): no trade', () => {
        const tl = logic(10000, {position: {size: null, leverage: 1, floating_profit_loss: null}});
        const r = tl.getBracketTradeSize(bracket(tl));
        expect(r.size).toBe(0);
        expect(r.reason).toMatch(/equity is zero, unknown or stale/);
    });

    describe('every skip says so on console.warn, even with debug off', () => {
        let warn;
        beforeEach(() => {
            warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        });
        afterEach(() => warn.mockRestore());
        const warned = () => warn.mock.calls.map((c) => c[0]);

        test.each([
            ['no instrument spec', (c) => { c.getInstrumentSpec = undefined; }, /no instrument spec for sizing/],
            ['unknown equity', (c) => { c.loggedIn = false; }, /equity is zero, unknown or stale/],
            ['a size below the minimum', (c) => { c.accountTotalBTC = 0.0001; }, /below the minimum size 10/]
        ])('%s', (name, arrange, pattern) => {
            const {tl, connector} = makeLogic({price: 10000});
            arrange(connector);
            expect(tl.getBracketTradeSize(bracket(tl)).size).toBe(0);
            expect(warned()).toHaveLength(1);
            expect(warned()[0]).toMatch(/^\[TradingLogic\.js\] WARN no trade sized: /);
            expect(warned()[0]).toMatch(pattern);
        });

        test('legacy sizing in a live run', () => {
            const tl = logic(10000);
            tl.params.sizingMode = 'legacy';
            tl.getBracketTradeSize(bracket(tl));
            expect(warned()[0]).toMatch(/backtest comparison only/);
        });

        test('the same reason is printed once, and a sized trade prints nothing', () => {
            const {tl, connector} = makeLogic({price: 10000});
            connector.accountTotalBTC = 0.0001;
            tl.getBracketTradeSize(bracket(tl));
            tl.getBracketTradeSize(bracket(tl));
            // Same reason with different numbers (equity, size) is the same key
            connector.accountTotalBTC = 0.0002;
            tl.getBracketTradeSize(bracket(tl));
            expect(warn).toHaveBeenCalledTimes(1);
            connector.accountTotalBTC = 1;
            warn.mockClear();
            expect(tl.getBracketTradeSize(bracket(tl)).size).toBe(9330);
            expect(warn).not.toHaveBeenCalled();
        });

        test('at most 50 distinct reasons are printed', () => {
            const tl = logic(10000);
            for (let i = 0; i < 80; i++) {
                const letters = String.fromCharCode(97 + (i % 26)) + String.fromCharCode(97 + Math.floor(i / 26));
                tl.warnNoTrade('reason-' + letters);
            }
            expect(warn).toHaveBeenCalledTimes(50);
        });
    });

    test('with no instrument spec there is no trade, and the reason says so', () => {
        const {tl, connector} = makeLogic({price: 10000});
        connector.getInstrumentSpec = undefined;
        expect(tl.getBracketTradeSize(bracket(tl))).toEqual({size: 0, reason: 'no instrument spec for sizing'});
    });

    test('an instrument spec with a bad field is a skipped trade with the field named', () => {
        const {tl, connector} = makeLogic({price: 10000});
        connector.instrumentSpec = {inverse: true, tickSize: 0, contractSize: 10};
        expect(tl.getBracketTradeSize(bracket(tl)).reason).toMatch(/tickSize must be a finite number above 0/);
    });

    test('the constructor option overrides the connector spec', () => {
        // Contract step 100 USD: 9338.68 down to 9300
        const spec = {inverse: true, tickSize: 0.5, contractSize: 100, takerFee: 0.0005, settlementCurrency: 'BTC'};
        const {tl} = makeLogic({price: 10000, logic: {instrumentSpec: spec}});
        expect(tl.getBracketTradeSize(bracket(tl)).size).toBe(9300);
    });

    test('a spec settled in another coin takes its equity from getAccountTotal, or skips without it', () => {
        const spec = {inverse: true, tickSize: 0.5, contractSize: 10, takerFee: 0.0005, settlementCurrency: 'ETH'};
        const {tl, connector} = makeLogic({price: 10000, logic: {instrumentSpec: spec}});
        expect(tl.getBracketTradeSize(bracket(tl)).size).toBe(0);
        connector.getAccountTotal = jest.fn(() => 1);
        expect(tl.getBracketTradeSize(bracket(tl)).size).toBe(9330);
        expect(connector.getAccountTotal).toHaveBeenCalledWith('ETH');
    });

    test('a linear contract settled in its quote currency uses that balance as USD', () => {
        // Tick 0.5, size in base units with a step of 1, no fee, no slippage; equity 10000 USDC, risk $100.
        // 100 points = 200 ticks x 0.5 = $100 per unit. 100 / 100 = 1 unit
        const spec = {inverse: false, tickSize: 0.5, contractSize: 1, takerFee: 0, settlementCurrency: 'USDC',
            quoteSettled: true, slippageTicks: 0};
        const {tl, connector} = makeLogic({price: 10000, logic: {instrumentSpec: spec}});
        connector.getAccountTotal = () => 10000;
        expect(tl.getBracketTradeSize(bracket(tl)).size).toBe(1);
    });

    test('legacy mode in a live run returns no size', () => {
        const tl = logic(10000);
        tl.params.sizingMode = 'legacy';
        expect(tl.getBracketTradeSize(bracket(tl)).reason).toMatch(/backtest comparison only/);
    });
});

describe('start-up checks', () => {
    const make = (options) => new TradingLogic(new FakeDataConnector(), false, options);

    test('riskPct above the 2% cap is refused', () => {
        expect(() => make({params: {riskPct: 0.021}})).toThrow(/riskPct 0.021 is above the hard cap of 0.02/);
    });

    test('riskPct of exactly 2% is accepted', () => {
        expect(() => make({params: {riskPct: 0.02}})).not.toThrow();
    });

    test.each([0, -0.01, NaN, '0.01', undefined])('riskPct %p is refused', (value) => {
        expect(() => make({params: {riskPct: value}})).toThrow(/riskPct must be a number above 0/);
    });

    test('maxLeverage must be above 0', () => {
        expect(() => make({params: {maxLeverage: 0}})).toThrow(/maxLeverage must be a number above 0/);
    });

    test('legacy sizing is refused in a live run, by default and with backtest false', () => {
        expect(() => make({params: {sizingMode: 'legacy'}})).toThrow(/backtest comparison only/);
        expect(() => make({params: {sizingMode: 'legacy'}, backtest: false})).toThrow(/backtest comparison only/);
    });

    test('legacy sizing is accepted when the run is a backtest', () => {
        expect(() => make({params: {sizingMode: 'legacy'}, backtest: true})).not.toThrow();
    });

    test('an unknown sizingMode is refused', () => {
        expect(() => make({params: {sizingMode: 'fancy'}})).toThrow(/sizingMode must be one of spec, legacy/);
    });

    test('init refuses a configuration that changed after construction', async () => {
        const tl = make();
        tl.params.riskPct = 0.5;
        await expect(tl.init()).rejects.toThrow(/above the hard cap/);
        const live = make();
        live.params.sizingMode = 'legacy';
        await expect(live.init()).rejects.toThrow(/backtest comparison only/);
    });
});
