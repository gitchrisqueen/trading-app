/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

const df = require('../src/backtest/datedfutures');
const {validateSpec} = require('../src/backtest/instruments');

const DAY = 24 * 3600 * 1000;
const at = (iso) => Date.parse(iso);

describe('contract names and expiry', () => {
    test('quarterlies expire on the last Friday of Mar, Jun, Sep and Dec at 08:00 UTC', () => {
        const names = df.quarterlyExpiries(at('2025-01-01T00:00:00Z'), at('2026-04-01T00:00:00Z'))
            .map((e) => df.contractName(e));
        expect(names).toEqual(['BTC-28MAR25', 'BTC-27JUN25', 'BTC-26SEP25', 'BTC-26DEC25', 'BTC-27MAR26']);
        expect(df.parseContractName('BTC-26DEC25').expiryMs).toBe(at('2025-12-26T08:00:00Z'));
        // 31 December 2021 was the last Friday, and its name is not zero padded for single-digit days
        expect(df.contractName(at('2021-12-31T08:00:00Z'))).toBe('BTC-31DEC21');
        expect(df.contractName(at('2026-12-07T08:00:00Z'))).toBe('BTC-7DEC26');
    });

    test('the range is inclusive at both ends', () => {
        const e = at('2025-12-26T08:00:00Z');
        expect(df.quarterlyExpiries(e, e)).toEqual([e]);
        expect(df.quarterlyExpiries(e + 1, e + 2)).toEqual([]);
    });

    test('a name is parsed, flagged quarterly or not, and refused when it is not a real dated contract', () => {
        expect(df.parseContractName('BTC-26DEC25')).toEqual({name: 'BTC-26DEC25', underlying: 'BTC',
            expiryMs: at('2025-12-26T08:00:00Z'), quarterly: true});
        expect(df.parseContractName('BTC-19DEC25').quarterly).toBe(false);
        expect(df.parseContractName('BTC-18DEC26').quarterly).toBe(false);
        for (const bad of ['BTC-PERPETUAL', 'BTC-26DEC2025', 'btc-26dec25', 'BTC-26XYZ25', '', undefined]) {
            expect(() => df.parseContractName(bad)).toThrow(/must look like BTC-26DEC25/);
        }
        expect(() => df.parseContractName('BTC-31FEB25')).toThrow(/not a real date/);
        // Deribit does not pad the day: a padded spelling would split one contract across two keys
        expect(() => df.parseContractName('BTC-07DEC26')).toThrow(/must look like/);
    });

    test('the spec carries the Deribit BTC dated facts, is frozen, and keeps a perpetual out of this module', () => {
        const spec = df.datedSpec('BTC-26DEC25');
        expect(spec).toEqual({name: 'BTC-26DEC25', kind: 'future', inverse: true, tickSize: 2.5, contractSize: 10,
            baseCurrency: 'BTC', quoteCurrency: 'USD', settlementCurrency: 'BTC', makerFee: 0.00015,
            takerFee: 0.00035, expiryMs: at('2025-12-26T08:00:00Z')});
        expect(Object.isFrozen(spec)).toBe(true);
        expect(() => df.datedSpec('ETH-26DEC25')).toThrow(/only BTC contracts have a known spec/);
        expect(() => df.datedSpec('BTC-PERPETUAL')).toThrow(/must look like/);
        // The perpetual-only validator still refuses a dated name: the perpetual path is unchanged
        expect(() => validateSpec(spec, 'dated')).toThrow(/name must be a perpetual/);
    });
});

describe('roll rule and expiry refusal', () => {
    test('ROLL_DAYS is 7', () => {
        expect(df.ROLL_DAYS).toBe(7);
    });

    test('the held contract is the nearest quarterly outside its last 7 days', () => {
        expect(df.heldContract(at('2025-12-01T00:00:00Z'))).toBe('BTC-26DEC25');
        // exactly 7 days before expiry the contract is already inside the window: roll
        expect(df.heldContract(at('2025-12-19T08:00:00Z') - 1)).toBe('BTC-26DEC25');
        expect(df.heldContract(at('2025-12-19T08:00:00Z'))).toBe('BTC-27MAR26');
        expect(df.heldContract(at('2025-12-26T08:00:00Z'))).toBe('BTC-27MAR26');
        // across a year end
        expect(df.heldContract(at('2021-12-30T00:00:00Z'))).toBe('BTC-25MAR22');
    });

    test('a contract inside its last 7 days is refused, an expired one too, and an earlier time passes', () => {
        const expiry = at('2025-12-26T08:00:00Z');
        expect(df.assertTradable('BTC-26DEC25', expiry - 7 * DAY - 1).expiryMs).toBe(expiry);
        let error;
        try {
            df.assertTradable('BTC-26DEC25', expiry - 7 * DAY);
        } catch (e) {
            error = e;
        }
        expect(error).toBeInstanceOf(df.ExpiryError);
        expect(error.code).toBe('CONTRACT_EXPIRING');
        expect(error.message).toMatch(/inside its last 7 days \(7\.00 days to expiry\)/);
        expect(() => df.assertTradable('BTC-26DEC25', expiry - DAY)).toThrow(/inside its last 7 days/);
        expect(() => df.assertTradable('BTC-26DEC25', expiry)).toThrow(/expired at 2025-12-26T08:00:00.000Z/);
        expect(() => df.assertTradable('BTC-26DEC25', expiry + DAY)).toThrow(
            expect.objectContaining({code: 'CONTRACT_EXPIRED'}));
        expect(() => df.assertTradable('BTC-26DEC25', expiry - 3 * DAY, 2)).not.toThrow();
        expect(df.daysToExpiry('BTC-26DEC25', expiry - DAY / 2)).toBe(0.5);
    });

    test('the schedule lists each roll once, with the contract left and the contract entered', () => {
        const rolls = df.rollSchedule(at('2025-01-01T00:00:00Z'), at('2025-12-31T00:00:00Z'));
        expect(rolls.map((r) => [new Date(r.timeMs).toISOString(), r.from, r.to])).toEqual([
            ['2025-03-21T08:00:00.000Z', 'BTC-28MAR25', 'BTC-27JUN25'],
            ['2025-06-20T08:00:00.000Z', 'BTC-27JUN25', 'BTC-26SEP25'],
            ['2025-09-19T08:00:00.000Z', 'BTC-26SEP25', 'BTC-26DEC25'],
            ['2025-12-19T08:00:00.000Z', 'BTC-26DEC25', 'BTC-27MAR26'],
        ]);
        // each roll lands on the minute heldContract switches
        for (const r of rolls) {
            expect(df.heldContract(r.timeMs - 60000)).toBe(r.from);
            expect(df.heldContract(r.timeMs)).toBe(r.to);
        }
        expect(df.rollSchedule(at('2025-03-21T08:00:01Z'), at('2025-06-20T07:59:59Z'))).toEqual([]);
    });
});

describe('a time that is not a finite number never reads as tradable', () => {
    test.each([[NaN], [undefined], [Infinity], ['2025-12-01']])('time %p is refused everywhere', (bad) => {
        const refused = expect.objectContaining({code: 'BAD_TIME'});
        expect(() => df.assertTradable('BTC-26DEC25', bad)).toThrow(refused);
        expect(() => df.daysToExpiry('BTC-26DEC25', bad)).toThrow(refused);
        expect(() => df.heldContract(bad)).toThrow(refused);
        expect(() => df.rollSchedule(bad, 1)).toThrow(refused);
        expect(() => df.rollSchedule(0, bad)).toThrow(refused);
    });

    test('a roll window that is not a finite number is refused too', () => {
        const refused = expect.objectContaining({code: 'BAD_TIME'});
        const t = Date.parse('2025-12-01T00:00:00Z');
        expect(() => df.assertTradable('BTC-26DEC25', t, NaN)).toThrow(refused);
        expect(() => df.heldContract(t, NaN)).toThrow(refused);
        expect(() => df.rollSchedule(t, t + 1, NaN)).toThrow(refused);
    });
});

describe('roll cost', () => {
    const base = {size: 1000, oldPrice: 100000, newPrice: 102000};

    test('a long roll sells the old contract and buys the new one, taker fee and 2 ticks of slippage', () => {
        const r = df.rollCost(base);
        expect(r.legs.map((l) => [l.role, l.side, l.price, l.amount])).toEqual([
            ['close', 'sell', 100000, 1000], ['open', 'buy', 102000, 1000]]);
        expect(r.legs[0].fee).toBeCloseTo(0.00035 * 1000 / 100000, 15);
        expect(r.legs[1].fee).toBeCloseTo(0.00035 * 1000 / 102000, 15);
        // the sell fills 5 USD lower, the buy 5 USD higher
        expect(r.legs[0].slippage).toBeCloseTo(1000 * (1 / 99995 - 1 / 100000), 15);
        expect(r.legs[1].slippage).toBeCloseTo(1000 * (1 / 102000 - 1 / 102005), 15);
        expect(r.cost).toBeCloseTo(r.fee + r.slippage, 15);
        expect(r.cost).toBeGreaterThan(0);
        expect(r.gap).toBe(-2000);
        expect(r.currency).toBe('BTC');
    });

    test('a short roll buys the old contract and sells the new one; the size sign is the only difference', () => {
        const r = df.rollCost({...base, size: -1000});
        expect(r.legs.map((l) => [l.role, l.side])).toEqual([['close', 'buy'], ['open', 'sell']]);
        expect(r.legs[0].slippage).toBeCloseTo(1000 * (1 / 100000 - 1 / 100005), 15);
        expect(r.legs[1].slippage).toBeCloseTo(1000 * (1 / 101995 - 1 / 102000), 15);
    });

    test('fee and slippage settings scale the cost; zero of both costs nothing', () => {
        const none = df.rollCost({...base, takerFee: 0, slippageTicks: 0});
        expect(none.cost).toBe(0);
        const wide = df.rollCost({...base, slippageTicks: 4});
        expect(wide.slippage).toBeGreaterThan(df.rollCost(base).slippage * 1.99);
        expect(wide.fee).toBe(df.rollCost(base).fee);
    });

    test('a zero size, a non-number size and a non-positive price are refused', () => {
        expect(() => df.rollCost({...base, size: 0})).toThrow(/size must be a non-zero number/);
        expect(() => df.rollCost({...base, size: NaN})).toThrow(/size must be a non-zero number/);
        expect(() => df.rollCost({...base, newPrice: 0})).toThrow(/both prices must be above 0/);
        expect(() => df.rollCost({...base, oldPrice: Infinity})).toThrow(/both prices must be above 0/);
    });
});
