/*
 * Contract test: every connector implements every method of iDataConnector with the same arity.
 * No network: the Deribit API object is auto-mocked.
 */

jest.mock('deribit-v2-ws-gitchrisqueen');
const Connection = require('deribit-v2-ws-gitchrisqueen');
const iDataConnector = require('../src/interfaces/iDataConnector');
const Deribit = require('../src/deribit');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {scenarioStore} = require('./fixtures/backtest-scenario');

const METHODS = iDataConnector.METHOD_NAMES;

describe('iDataConnector', () => {

    test('lists every method it declares', () => {
        const declared = Object.getOwnPropertyNames(iDataConnector.prototype).filter(n => n !== 'constructor');
        expect([...METHODS].sort()).toEqual(declared.sort());
    });

    test.each(METHODS)('base %s() throws not implemented', async (name) => {
        const base = new iDataConnector();
        // Sync methods throw, async methods reject.
        await expect((async () => base[name]())()).rejects.toThrow(/not implemented/);
    });
});

const connectors = {
    Deribit: () => new Deribit(new Connection(), false),
    FakeDataConnector: () => new FakeDataConnector(),
    HistoricalDataConnector: () => {
        const {store, replayFrom} = scenarioStore();
        return new HistoricalDataConnector({instrument: 'BTC-PERPETUAL', timeframes: [15, 5, 1], replayFrom, store});
    },
};

describe.each(Object.keys(connectors))('%s satisfies iDataConnector', (connectorName) => {
    let connector;

    beforeAll(() => {
        connector = connectors[connectorName]();
    });

    test('is an iDataConnector', () => {
        expect(connector).toBeInstanceOf(iDataConnector);
    });

    test.each(METHODS)('implements %s()', (name) => {
        expect(typeof connector[name]).toBe('function');
        // Overridden, not inherited from the throwing base class.
        expect(connector[name]).not.toBe(iDataConnector.prototype[name]);
        // Same number of required parameters as the interface.
        expect(connector[name].length).toBe(iDataConnector.prototype[name].length);
    });

    test('getAccountTotal(\'BTC\') equals getAccountTotalBTC() (issue #154)', () => {
        expect(Number.isFinite(connector.getAccountTotalBTC())).toBe(true);
        expect(connector.getAccountTotal('BTC')).toBe(connector.getAccountTotalBTC());
    });
});

describe('FakeDataConnector.getAccountTotal (issue #154)', () => {
    test('another currency is its accountTotals entry, NaN without one', () => {
        const fake = new FakeDataConnector({accountTotalBTC: 2, accountTotals: {ETH: 30}});
        expect(fake.getAccountTotal('ETH')).toBe(30);
        expect(fake.getAccountTotal('eth')).toBe(30);
        expect(fake.getAccountTotal('btc')).toBe(2);
        expect(fake.getAccountTotal('USDC')).toBeNaN();
        expect(fake.getAccountTotal('BTC')).toBe(2);
    });
});
