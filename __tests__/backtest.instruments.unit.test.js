/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Instrument specs (issue #95): src/backtest/instruments.js and the instrument-aware SimBroker.
// Rules and sources: docs/backtest-simbroker.md ("Instruments and accounts").

jest.mock('deribit-v2-ws-gitchrisqueen');
const fs = require('fs');
const os = require('os');
const path = require('path');
const SimBroker = require('../src/backtest/simbroker');
const {loadInstrumentSpec, specFromInstrumentJson, validateSpec} = require('../src/backtest/instruments');

const T0 = 1700000000000;
const MIN = 60000;

// instrument.json as scripts/data/fetch-deribit-history.js writes it (docs/data.md), values from Deribit's
// public/get_instrument on 2026-12-02.
const ETH_JSON = {
    instrument_name: 'ETH-PERPETUAL', kind: 'future', instrument_type: 'reversed', inverse: true,
    tick_size: 0.05, contract_size: 1, base_currency: 'ETH', quote_currency: 'USD', settlement_currency: 'ETH',
    maker_commission: 0.00015, taker_commission: 0.00035, creation_timestamp: 1552000000000,
};
const SOL_JSON = {
    instrument_name: 'SOL_USDC-PERPETUAL', kind: 'future', instrument_type: 'linear', inverse: false,
    tick_size: 0.001, contract_size: 0.001, base_currency: 'SOL', quote_currency: 'USDC',
    settlement_currency: 'USDC', maker_commission: 0.00015, taker_commission: 0.00035,
    creation_timestamp: 1700000000000,
};

const ETH = specFromInstrumentJson(ETH_JSON);
const SOL = specFromInstrumentJson(SOL_JSON);
const E = 'ETH-PERPETUAL';
const S = 'SOL_USDC-PERPETUAL';

function bar(i, open, high, low, close) {
    return {time: T0 + i * MIN, open, high, low, close};
}

function flat(i, price) {
    return bar(i, price, price, price, price);
}

describe('instrument spec loader', () => {
    let dir;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'instr-'));
    });
    afterEach(() => {
        fs.rmSync(dir, {recursive: true, force: true});
    });

    function write(obj, raw) {
        const file = path.join(dir, 'instrument.json');
        fs.writeFileSync(file, raw !== undefined ? raw : JSON.stringify(obj));
        return file;
    }

    test('loads the fetcher output into a frozen camelCase spec', () => {
        const spec = loadInstrumentSpec(write(ETH_JSON));
        expect(spec).toEqual({
            name: 'ETH-PERPETUAL', kind: 'future', inverse: true, tickSize: 0.05, contractSize: 1,
            baseCurrency: 'ETH', quoteCurrency: 'USD', settlementCurrency: 'ETH', makerFee: 0.00015,
            takerFee: 0.00035,
        });
        expect(Object.isFrozen(spec)).toBe(true);
        expect(loadInstrumentSpec(write(SOL_JSON))).toMatchObject({inverse: false, settlementCurrency: 'USDC'});
    });

    test('a missing file, bad JSON and a non-object are refused with the file named', () => {
        expect(() => loadInstrumentSpec(path.join(dir, 'nope.json'))).toThrow(/nope\.json: cannot read file/);
        expect(() => loadInstrumentSpec(write(null, '{oops'))).toThrow(/instrument\.json: not valid JSON/);
        expect(() => loadInstrumentSpec(write(null, '[1]'))).toThrow(/must be a JSON object/);
        expect(() => loadInstrumentSpec(write(null, 'null'))).toThrow(/must be a JSON object/);
    });

    test.each([
        ['instrument_name', undefined, /name must be a perpetual/],
        ['instrument_name', 'BTC-27MAR26', /name must be a perpetual/],
        ['kind', 'option', /kind must be one of future/],
        ['kind', undefined, /kind must be one of future/],
        ['inverse', null, /inverse must be true or false/],
        ['inverse', 'true', /inverse must be true or false/],
        ['tick_size', undefined, /tickSize must be a finite number > 0/],
        ['tick_size', 0, /tickSize/],
        ['tick_size', -0.05, /tickSize/],
        ['tick_size', '0.05', /tickSize/],
        ['contract_size', undefined, /contractSize/],
        ['contract_size', NaN, /contractSize/],
        ['base_currency', undefined, /baseCurrency must be an upper-case currency code/],
        ['quote_currency', 'usd', /quoteCurrency/],
        ['settlement_currency', undefined, /settlementCurrency/],
        ['settlement_currency', 'BTC', /an inverse contract settles in its base currency ETH/],
        ['maker_commission', undefined, /makerFee must be a fraction/],
        ['taker_commission', -0.1, /takerFee/],
        ['taker_commission', 1, /takerFee/],
    ])('refuses %s = %p', (field, value, message) => {
        const info = Object.assign({}, ETH_JSON);
        if (value === undefined) {
            delete info[field];
        } else {
            info[field] = value;
        }
        expect(() => specFromInstrumentJson(info, 'x.json')).toThrow(message);
        expect(() => specFromInstrumentJson(info, 'x.json')).toThrow(/instrument spec x\.json:/);
    });

    test('a linear contract must settle in its quote currency', () => {
        const info = Object.assign({}, SOL_JSON, {settlement_currency: 'SOL'});
        expect(() => specFromInstrumentJson(info)).toThrow(/a linear contract settles in its quote currency USDC/);
    });

    test('inverse null (the fetcher found no instrument_type) is not guessed', () => {
        expect(() => specFromInstrumentJson(Object.assign({}, ETH_JSON, {inverse: null})))
            .toThrow(/inverse must be true or false/);
    });

    test('validateSpec refuses a non-object and returns a copy, not the input', () => {
        expect(() => validateSpec(7)).toThrow(/must be an object/);
        expect(() => validateSpec([])).toThrow(/must be an object/);
        const input = Object.assign({}, ETH);
        const out = validateSpec(input);
        expect(out).not.toBe(input);
        expect(Object.isFrozen(out)).toBe(true);
    });
});

describe('inverse ETH-PERPETUAL (contract 1 USD, tick 0.05, settled in ETH)', () => {
    function ethBroker(extra = {}) {
        return new SimBroker(Object.assign({instruments: [ETH], deposits: {ETH: 10}, slippageTicks: 0}, extra));
    }

    test('long round trip: P&L, taker entry fee and maker exit fee in ETH', async () => {
        const b = ethBroker();
        b.process(flat(0, 2000), E);
        await b.placeOrder(E, 'buy_market', 200, 0, 'a|entry');
        b.process(flat(1, 2000), E);
        // Entry: taker at the open 2000. fee = 0.00035 * 200 / 2000 = 0.000035 ETH
        await b.placeOrder(E, 'sell_limit', 200, 2100, 'a|target');
        b.process(bar(2, 2000, 2100.05, 2000, 2050), E);
        // Exit: maker at 2100 (the bar traded 1 tick through). fee = 0.00015 * 200 / 2100 = 0.0000142857
        // P&L = 200 * (1/2000 - 1/2100) = 200 * 100 / 4,200,000 = 0.0047619048 ETH
        // Equity = 10 + 0.0047619048 - 0.000035 - 0.0000142857 = 10.0047126191
        expect(b.getPosition()).toMatchObject({size: 0});
        expect(b.getEquity('ETH')).toBeCloseTo(10.0047126191, 9);
        const acct = b.getAccount();
        expect(acct.accounts.ETH).toMatchObject({deposits: 10});
        expect(acct.accounts.ETH.realized_pnl).toBeCloseTo(0.0047619048, 9);
        expect(acct.accounts.ETH.fees).toBeCloseTo(0.0000492857, 9);
        expect(Object.keys(acct.accounts)).toEqual(['ETH']);
        // No BTC account: the legacy BTC fields are zero, never an ETH figure under a BTC name
        expect(acct).toMatchObject({deposits_btc: 0, realized_pnl_btc: 0, fees_btc: 0, equity_btc: 0, total_btc: 0});
    });

    test('short round trip with the spec fees', async () => {
        const b = ethBroker();
        b.process(flat(0, 2000), E);
        await b.placeOrder(E, 'sell_market', 100, 0, 'a|entry');
        b.process(flat(1, 2000), E);
        await b.placeOrder(E, 'buy_limit', 100, 1900, 'a|target');
        b.process(bar(2, 2000, 2000, 1899.95, 1950), E);
        // P&L = -100 * (1/2000 - 1/1900) = 100 * 0.000026315789 = 0.0026315789 ETH
        // fees = 0.00035 * 100 / 2000 + 0.00015 * 100 / 1900 = 0.0000175 + 0.0000078947 = 0.0000253947
        // Equity = 10 + 0.0026315789 - 0.0000253947 = 10.0026061842
        expect(b.getEquity('ETH')).toBeCloseTo(10.0026061842, 9);
    });

    test('unrealised P&L is in ETH and the total adds it', async () => {
        const b = ethBroker();
        b.process(flat(0, 2000), E);
        await b.placeOrder(E, 'buy_market', 200, 0, 'a|entry');
        b.process(flat(1, 2000), E);
        b.process(flat(2, 2100), E);
        // 200 * (1/2000 - 1/2100) = 0.0047619048 ETH
        expect(b.getUnrealizedPnl(E)).toBeCloseTo(0.0047619048, 9);
        expect(b.getPosition()).toMatchObject({
            floating_profit_loss: b.getUnrealizedPnl(E), settlement_currency: 'ETH', inverse: true
        });
        expect(b.getAccountTotal('ETH')).toBeCloseTo(10 - 0.000035 + 0.0047619048, 9);
    });

    test('funding is paid in ETH on USD size / open', async () => {
        const b = ethBroker({fundingRate8h: 0.0001});
        b.process(flat(0, 2000), E);
        await b.placeOrder(E, 'buy_market', 200, 0, 'a|entry');
        b.process(flat(1, 2000), E);
        b.process(flat(2, 2000), E);
        // Long pays on bar 2: 0.0001 * (200 / 2000) * (1/480) = 0.0000000208333 ETH
        expect(b.getAccount().accounts.ETH.funding).toBeCloseTo(-0.0000000208333, 13);
    });

    test('prices round to the instrument tick: off-tick prices are refused', async () => {
        const b = ethBroker();
        await expect(b.placeOrder(E, 'buy_limit', 3, 2000.03, 'a|entry')).rejects.toThrow(/multiple of tick 0\.05/);
        await expect(b.placeOrder(E, 'buy_limit', 3, 2000.05, 'a|entry')).resolves.toBeUndefined();
        await expect(b.placeOrder(E, 'buy_limit', 0.5, 2000.05, 'a|entry')).rejects.toThrow(/multiple of 1/);
    });
});

describe('linear SOL_USDC-PERPETUAL (contract 0.001 SOL, tick 0.001, settled in USDC)', () => {
    function solBroker(extra = {}) {
        return new SimBroker(Object.assign({instruments: [SOL], deposits: {USDC: 10000}, slippageTicks: 0}, extra));
    }

    test('long round trip with fees and funding', async () => {
        const b = solBroker({fundingRate8h: 0.0001});
        b.process(flat(0, 150), S);
        await b.placeOrder(S, 'buy_market', 100, 0, 'a|entry');
        b.process(flat(1, 150), S);
        // Entry: taker at 150 for 100 SOL. fee = 0.00035 * 100 * 150 = 5.25 USDC
        await b.placeOrder(S, 'sell_limit', 100, 160, 'a|target');
        b.process(bar(2, 150, 160.001, 150, 155), S);
        // Funding on bar 2 (position held at the open): long pays 0.0001 * (100 * 150) * (1/480) = 0.003125 USDC
        // Exit: maker at 160. fee = 0.00015 * 100 * 160 = 2.4 USDC. P&L = 100 * (160 - 150) = 1000 USDC
        // Equity = 10000 + 1000 - 5.25 - 2.4 - 0.003125 = 10992.346875
        expect(b.getPosition()).toMatchObject({size: 0});
        expect(b.getEquity('USDC')).toBeCloseTo(10992.346875, 6);
        const usdc = b.getAccount().accounts.USDC;
        expect(usdc.realized_pnl).toBeCloseTo(1000, 9);
        expect(usdc.fees).toBeCloseTo(7.65, 9);
        expect(usdc.funding).toBeCloseTo(-0.003125, 9);
    });

    test("reproduces Deribit's linear funding example: 100,000 USDC long, one minute, 0.075%", async () => {
        const b = solBroker({fundingRate8h: 0.00075, barMs: MIN});
        b.process(flat(0, 100), S);
        await b.placeOrder(S, 'buy_market', 1000, 0, 'a|entry');
        b.process(flat(1, 100), S);
        b.process(flat(2, 100), S);
        // 1000 SOL at 100 = 100,000 USDC. Payment = 0.00075 * 100,000 * (1 / 480) = 0.15625 USDC
        expect(b.getAccount().accounts.USDC.funding).toBeCloseTo(-0.15625, 9);
    });

    test('short round trip with fees and funding received', async () => {
        const b = solBroker({fundingRate8h: 0.0001});
        b.process(flat(0, 150), S);
        await b.placeOrder(S, 'sell_market', 50, 0, 'a|entry');
        b.process(flat(1, 150), S);
        // Entry: taker at 150 for 50 SOL. fee = 0.00035 * 50 * 150 = 2.625 USDC
        await b.placeOrder(S, 'buy_limit', 50, 140, 'a|target');
        b.process(bar(2, 150, 150, 139.999, 145), S);
        // Funding: short receives 0.0001 * (50 * 150) * (1/480) = 0.0015625 USDC
        // Exit: maker at 140. fee = 0.00015 * 50 * 140 = 1.05 USDC. P&L = -50 * (140 - 150) = 500 USDC
        // Equity = 10000 + 500 - 2.625 - 1.05 + 0.0015625 = 10496.3265625
        expect(b.getEquity('USDC')).toBeCloseTo(10496.3265625, 6);
    });

    test('adding to a position averages arithmetically, and unrealised P&L is in USDC', async () => {
        const b = solBroker();
        b.process(flat(0, 150), S);
        await b.placeOrder(S, 'buy_market', 100, 0, 'a|e1');
        b.process(flat(1, 150), S);
        await b.placeOrder(S, 'buy_market', 100, 0, 'a|e2');
        b.process(flat(2, 160), S);
        b.process(flat(3, 165), S);
        // avg = (100 * 150 + 100 * 160) / 200 = 155. Unrealised at 165 = 200 * (165 - 155) = 2000 USDC
        expect(b.getPosition()).toMatchObject({size: 200, average_price: 155, settlement_currency: 'USDC'});
        expect(b.getUnrealizedPnl(S)).toBeCloseTo(2000, 9);
        expect(() => b.getUnrealizedPnlBTC(S)).toThrow(/settles in USDC, not BTC/);
    });

    test('a position reversal realises the closed part and restarts the average', async () => {
        const b = solBroker();
        b.process(flat(0, 150), S);
        await b.placeOrder(S, 'buy_market', 100, 0, 'a|entry');
        b.process(flat(1, 150), S);
        await b.placeOrder(S, 'sell_market', 150, 0, 'b|entry');
        b.process(flat(2, 160), S);
        // Closes 100 long at 160: +1000 USDC; opens 50 short at 160
        expect(b.getAccount().accounts.USDC.realized_pnl).toBeCloseTo(1000, 9);
        expect(b.getPosition()).toMatchObject({size: -50, average_price: 160});
    });

    test('amount and price round to the instrument grid', async () => {
        const b = solBroker();
        await expect(b.placeOrder(S, 'buy_limit', 0.0005, 150, 'a|entry')).rejects.toThrow(/multiple of 0\.001/);
        await expect(b.placeOrder(S, 'buy_limit', 1, 150.0005, 'a|entry')).rejects.toThrow(/multiple of tick 0\.001/);
        await expect(b.placeOrder(S, 'buy_limit', 1.234, 150.123, 'a|entry')).resolves.toBeUndefined();
    });

    test('an order for an instrument the broker was not given is refused', async () => {
        const b = solBroker();
        await expect(b.placeOrder('BTC-PERPETUAL', 'buy_limit', 30, 10000, 'a|entry')).rejects
            .toThrow(/unknown instrument BTC-PERPETUAL/);
        expect(() => b.process(flat(0, 10000), 'BTC-PERPETUAL')).toThrow(/unknown instrument/);
    });
});

describe('several instruments in one run', () => {
    async function run(options = {}) {
        const b = new SimBroker(Object.assign({
            instruments: [ETH, SOL], deposits: {ETH: 10, USDC: 10000}, slippageTicks: 0
        }, options));
        b.process(flat(0, 2000), E);
        b.process(flat(0, 150), S);
        await b.placeOrder(E, 'buy_market', 200, 0, 'e|entry');
        await b.placeOrder(S, 'buy_market', 100, 0, 's|entry');
        b.process(flat(1, 2000), E);
        b.process(flat(1, 150), S);
        await b.placeOrder(E, 'sell_limit', 200, 2100, 'e|target');
        await b.placeOrder(S, 'sell_limit', 100, 160, 's|target');
        b.process(bar(2, 2000, 2100.05, 2000, 2050), E);
        b.process(bar(2, 150, 160.001, 150, 155), S);
        return b;
    }

    test('each currency has its own balance and nothing nets across them', async () => {
        const b = await run();
        // ETH account: 10 + 0.0047619048 - 0.000035 - 0.0000142857 (same figures as the single-instrument test)
        // USDC account: 10000 + 1000 - 5.25 - 2.4 = 10992.35
        expect(b.getEquity('ETH')).toBeCloseTo(10.0047126191, 9);
        expect(b.getEquity('USDC')).toBeCloseTo(10992.35, 9);
        expect(Object.keys(b.getAccount().accounts).sort()).toEqual(['ETH', 'USDC']);
        expect(() => b.getEquity('BTC')).toThrow(/no instrument settles in BTC/);
        expect(b.getEquityBTC()).toBe(0);
        // The ledger tags every entry with its own currency and the equity of that account only
        const ledger = b.getLedger();
        for (const e of ledger) {
            expect(e.currency).toBe(e.instrument === E ? 'ETH' : 'USDC');
            expect(e.equity).toBeLessThan(e.currency === 'ETH' ? 11 : 11000);
        }
        expect(ledger.filter(e => e.type === 'deposit').map(e => [e.currency, e.amount]))
            .toEqual([['ETH', 10], ['USDC', 10000]]);
    });

    test('results of one instrument do not depend on the other instrument being present', async () => {
        const both = await run();
        const solo = new SimBroker({instruments: [SOL], deposits: {USDC: 10000}, slippageTicks: 0});
        solo.process(flat(0, 150), S);
        await solo.placeOrder(S, 'buy_market', 100, 0, 's|entry');
        solo.process(flat(1, 150), S);
        await solo.placeOrder(S, 'sell_limit', 100, 160, 's|target');
        solo.process(bar(2, 150, 160.001, 150, 155), S);
        expect(both.getAccount().accounts.USDC).toEqual(solo.getAccount().accounts.USDC);
    });

    test('fee options are keyed by instrument: a bare number throws with two instruments', async () => {
        const two = {instruments: [ETH, SOL], deposits: {ETH: 10, USDC: 10000}, slippageTicks: 0};
        expect(() => new SimBroker(Object.assign({takerFee: 0.002}, two)))
            .toThrow(/takerFee must be an object keyed by instrument name/);
        expect(() => new SimBroker(Object.assign({makerFee: 0.002}, two)))
            .toThrow(/makerFee must be an object keyed by instrument name/);
        expect(() => new SimBroker(Object.assign({takerFee: {'BTC-PERPETUAL': 0.1}}, two)))
            .toThrow(/takerFee names unknown instrument BTC-PERPETUAL/);
        expect(() => new SimBroker(Object.assign({takerFee: {[S]: 1.5}}, two))).toThrow(/fee for .* fraction/);
        expect(() => new SimBroker(Object.assign({takerFee: {[S]: NaN}}, two))).toThrow(/fee for .* fraction/);

        // A keyed override changes only the named instrument; the other keeps the fee from its spec
        const b = new SimBroker(Object.assign({takerFee: {[S]: 0.002}}, two));
        b.process(flat(0, 2000), E);
        b.process(flat(0, 150), S);
        await b.placeOrder(E, 'buy_market', 200, 0, 'e|entry');
        await b.placeOrder(S, 'buy_market', 100, 0, 's|entry');
        b.process(flat(1, 2000), E);
        b.process(flat(1, 150), S);
        expect(b.getAccount().accounts.ETH.fees).toBeCloseTo(0.000035, 12);   // spec taker 0.00035 * 200 / 2000
        expect(b.getAccount().accounts.USDC.fees).toBeCloseTo(30, 9);         // 0.002 * 100 * 150
    });

    test('a legacy config cannot carry spec keys, and bad legacy numbers are refused', () => {
        const legacy = {name: 'SOL_USDC-PERPETUAL', tickSize: 0.001, contractSize: 0.001};
        expect(() => new SimBroker({instruments: [Object.assign({quoteCurrency: 'USDC'}, legacy)]}))
            .toThrow(/legacy instrument config for SOL_USDC-PERPETUAL carries spec keys quoteCurrency/);
        expect(() => new SimBroker({instruments: [Object.assign({takerFee: 0.1}, legacy)]}))
            .toThrow(/carries spec keys takerFee/);
        expect(() => new SimBroker({instruments: [Object.assign({}, legacy, {contractSize: Infinity})]}))
            .toThrow(/tickSize > 0 and contractSize > 0/);
        expect(() => new SimBroker({instruments: [{name: 7, tickSize: 1, contractSize: 1}]}))
            .toThrow(/needs name/);
    });

    test('a legacy config is accepted only for BTC-PERPETUAL; every other name needs a full spec', () => {
        const legacy = {name: 'SOL_USDC-PERPETUAL', tickSize: 0.001, contractSize: 0.001};
        expect(() => new SimBroker({instruments: [legacy]}))
            .toThrow(/SOL_USDC-PERPETUAL needs a full spec \(loadInstrumentSpec\)/);
        expect(() => new SimBroker({instruments: [{name: 'DOGE-PERPETUAL', tickSize: 1, contractSize: 1}]}))
            .toThrow(/needs a full spec/);
        expect(() => new SimBroker({instruments: [{name: 'ETH-PERPETUAL', tickSize: 0.05, contractSize: 1}]}))
            .toThrow(/needs a full spec/);
        expect(() => new SimBroker({instruments: [{name: 'ETH-PERPETUAL', tickSize: 0.05, contractSize: 1},
            {name: 'BTC-PERPETUAL', tickSize: 0.5, contractSize: 10}]})).toThrow(/ETH-PERPETUAL needs a full spec/);
        expect(() => new SimBroker({instruments: [{name: 'SOL_USDC-PERPETUAL', inverse: false, tickSize: 0.001}]}))
            .toThrow(/instrument spec SimBroker instruments:/);
        const btc = new SimBroker({instruments: [{name: 'BTC-PERPETUAL', tickSize: 0.5, contractSize: 10}]});
        expect(btc.getPositionFor('BTC-PERPETUAL')).toMatchObject({settlement_currency: 'BTC', inverse: true});
        const eth = new SimBroker({instruments: [ETH]});
        expect(eth.getPositionFor('ETH-PERPETUAL')).toMatchObject({settlement_currency: 'ETH', inverse: true});
        expect(Object.keys(eth.getAccount().accounts)).toEqual(['ETH']);
    });

    test('ETH-PERPETUAL built from a spec is charged the spec commissions, not the BTC defaults', async () => {
        const custom = specFromInstrumentJson(Object.assign({}, ETH_JSON, {maker_commission: 0.0002,
            taker_commission: 0.0005}));
        const b = new SimBroker({instruments: [custom], deposits: {ETH: 1}});
        b.process(flat(0, 2000), E);
        await b.placeOrder(E, 'buy_market', 200, 0, 'e|entry');
        b.process(flat(1, 2000), E);
        const fill = b.getLedger().find(l => l.liquidity === 'taker');
        expect(fill.fee).toBeCloseTo(200 / fill.price * 0.0005, 12);   // the custom 0.05%, not 0.035%
    });

    test('makerFee and takerFee read-outs: a spec-only broker has none, a legacy one has the defaults', () => {
        const specs = new SimBroker({instruments: [ETH, SOL], deposits: {ETH: 1, USDC: 1}});
        expect(specs.makerFee).toBeUndefined();
        expect(specs.takerFee).toBeUndefined();
        expect(new SimBroker({instruments: [SOL], deposits: {USDC: 1}, makerFee: 0.0002}).makerFee).toBe(0.0002);
        // A legacy config mixed with a full spec: the default would be wrong for the spec, so there is none
        const mixed = new SimBroker({
            instruments: [{name: 'BTC-PERPETUAL', tickSize: 0.5, contractSize: 10}, SOL], deposits: {USDC: 1}
        });
        expect(mixed.makerFee).toBeUndefined();
        expect(new SimBroker().makerFee).toBe(0.00015);
        expect(new SimBroker().takerFee).toBe(0.00035);
    });

    test('a valid large amount and price on a fine grid are not rejected for float error', async () => {
        const b = new SimBroker({instruments: [SOL], deposits: {USDC: 1}});
        // 1,000,000 SOL on a 0.001 contract grid is 1e9 steps; 99999.999 on a 0.001 tick is about 1e8 steps
        await expect(b.placeOrder(S, 'buy_limit', 1000000, 99999.999, 'a|entry')).resolves.toBeUndefined();
        await expect(b.placeOrder(S, 'buy_limit', 1234567.891, 88888.777, 'a|entry')).resolves.toBeUndefined();
        // 8774.103 / 0.001 is 8774103 plus 1.86e-9 of float error: an absolute 1e-9 tolerance refused it
        await expect(b.placeOrder(S, 'buy_limit', 1, 8774.103, 'a|entry')).resolves.toBeUndefined();
        await expect(b.placeOrder(S, 'buy_limit', 1000000.0005, 99999.999, 'a|entry')).rejects
            .toThrow(/multiple of 0\.001/);
    });

    test('each instrument uses its own fee rates from its spec', async () => {
        const odd = validateSpec(Object.assign({}, SOL, {makerFee: 0, takerFee: 0.001}));
        const b = new SimBroker({instruments: [ETH, odd], deposits: {ETH: 10, USDC: 10000}, slippageTicks: 0});
        b.process(flat(0, 2000), E);
        b.process(flat(0, 150), S);
        await b.placeOrder(E, 'buy_market', 200, 0, 'e|entry');
        await b.placeOrder(S, 'buy_market', 100, 0, 's|entry');
        b.process(flat(1, 2000), E);
        b.process(flat(1, 150), S);
        expect(b.getAccount().accounts.ETH.fees).toBeCloseTo(0.000035, 12);   // 0.00035 * 200 / 2000
        expect(b.getAccount().accounts.USDC.fees).toBeCloseTo(15, 9);         // 0.001 * 100 * 150

        // A bare number is fine with one instrument and overrides that instrument's spec fee
        const o = new SimBroker({instruments: [odd], deposits: {USDC: 10000}, slippageTicks: 0, takerFee: 0.002});
        o.process(flat(0, 150), S);
        await o.placeOrder(S, 'buy_market', 100, 0, 's|entry');
        o.process(flat(1, 150), S);
        expect(o.getAccount().accounts.USDC.fees).toBeCloseTo(30, 9);         // 0.002 * 100 * 150
    });

    test('funding settings are per instrument and must be keyed when there are several', async () => {
        expect(() => new SimBroker({instruments: [ETH, SOL], deposits: {ETH: 1, USDC: 1}, fundingRate8h: 0.0001}))
            .toThrow(/fundingRate8h must be an object keyed by instrument name/);
        expect(() => new SimBroker({instruments: [ETH, SOL], deposits: {ETH: 1, USDC: 1}, fundingSeries: []}))
            .toThrow(/fundingSeries must be an object keyed by instrument name/);
        expect(() => new SimBroker({instruments: [ETH], deposits: {ETH: 1}, fundingRate8h: {X: 1}}))
            .toThrow(/fundingRate8h names unknown instrument X/);

        const b = new SimBroker({
            instruments: [ETH, SOL], deposits: {ETH: 10, USDC: 10000}, slippageTicks: 0,
            fundingRate8h: {[S]: 0.0001}
        });
        b.process(flat(0, 2000), E);
        b.process(flat(0, 150), S);
        await b.placeOrder(E, 'buy_market', 200, 0, 'e|entry');
        await b.placeOrder(S, 'buy_market', 100, 0, 's|entry');
        b.process(flat(1, 2000), E);
        b.process(flat(1, 150), S);
        b.process(flat(2, 2000), E);
        b.process(flat(2, 150), S);
        const acct = b.getAccount();
        expect(acct.accounts.ETH.funding).toBe(0);                            // ETH has no funding set
        expect(acct.accounts.USDC.funding).toBeCloseTo(-0.003125, 9);
        expect(acct.funding_modelled_by_instrument).toEqual({[E]: false, [S]: true});
        expect(acct.funding_modelled).toBe(false);
    });

    test('USD view needs a price for every currency and sums equity at those prices', async () => {
        const b = await run();
        const view = b.getUsdView({ETH: 3000, USDC: 1});
        expect(view.equity_usd).toBeCloseTo(10.0047126191 * 3000 + 10992.35, 6);
        expect(view.total_usd).toBeCloseTo(view.equity_usd, 9);   // both positions are flat
        expect(() => b.getUsdView({ETH: 3000})).toThrow(/needs a USD price > 0 for USDC/);
        expect(() => b.getUsdView({ETH: 0, USDC: 1})).toThrow(/for ETH/);
        expect(() => b.getUsdView()).toThrow(/needs a USD price/);
    });

    test('construction refuses a duplicate instrument, an invalid full spec and a deposit in a currency no one uses',
        () => {
            expect(() => new SimBroker({instruments: [ETH, ETH], deposits: {ETH: 1}})).toThrow(/configured twice/);
            expect(() => new SimBroker({instruments: [{name: 'ETH-PERPETUAL', inverse: true, tickSize: 0.05}]}))
                .toThrow(/instrument spec SimBroker instruments:/);
            expect(() => new SimBroker({instruments: [ETH], deposits: {USDC: 5}}))
                .toThrow(/no instrument settles in USDC/);
            expect(() => new SimBroker({instruments: [ETH], depositBTC: 1, deposits: {BTC: 1}}))
                .toThrow(/not both/);
        });

    test('getInstruments reports settlement currency and contract type', () => {
        const b = new SimBroker({instruments: [ETH, SOL], deposits: {ETH: 1, USDC: 1}});
        expect(b.getInstruments().get(S)).toMatchObject({
            tick_size: 0.001, contract_size: 0.001, settlement_currency: 'USDC', inverse: false
        });
        expect(b.getInstruments().get(E)).toMatchObject({settlement_currency: 'ETH', inverse: true});
    });

    test('a BTC deposit is added with the legacy-compatible default, and the deposit API takes a currency', () => {
        const b = new SimBroker();
        expect(b.getAccount().accounts.BTC.deposits).toBe(1);
        b.deposit(0.5);
        expect(b.getEquityBTC()).toBe(1.5);
        const c = new SimBroker({instruments: [ETH, SOL], deposits: {ETH: 1, USDC: 1}});
        c.deposit(500, T0, 'USDC');
        expect(c.getEquity('USDC')).toBe(501);
        expect(() => c.deposit(1, T0, 'BTC')).toThrow(/no instrument settles in BTC/);
        expect(() => c.deposit(NaN, T0, 'ETH')).toThrow(/finite number/);
    });
});
