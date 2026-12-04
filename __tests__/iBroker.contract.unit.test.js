/*
 * Contract test: the live connector, the simulated broker and the test fake each implement every iBroker
 * method with the same arity, and the TradeManager calls nothing on its broker outside iBroker.
 * No network: the Deribit API object is auto-mocked.
 */

jest.mock('deribit-v2-ws-gitchrisqueen');
const fs = require('fs');
const path = require('path');
const Connection = require('deribit-v2-ws-gitchrisqueen');
const iBroker = require('../src/interfaces/iBroker');
const iDataConnector = require('../src/interfaces/iDataConnector');
const Deribit = require('../src/deribit');
const SimBroker = require('../src/backtest/simbroker');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');

const METHODS = iBroker.METHOD_NAMES;

describe('iBroker', () => {
    test('lists every method it declares', () => {
        const declared = Object.getOwnPropertyNames(iBroker.prototype).filter(n => n !== 'constructor');
        expect([...METHODS].sort()).toEqual(declared.sort());
    });

    test.each(METHODS)('base %s() throws not implemented', async (name) => {
        const base = new iBroker();
        await expect((async () => base[name]())()).rejects.toThrow(/not implemented/);
    });

    test.each(METHODS)('%s() is also an iDataConnector method with the same arity', (name) => {
        expect(iDataConnector.METHOD_NAMES).toContain(name);
        expect(iBroker.prototype[name].length).toBe(iDataConnector.prototype[name].length);
    });

    test('the TradeManager calls only iBroker methods (and the optional getInitialPosition,' +
        ' refreshAccountIfOlderThan and refreshPositionIfOlderThan, and reads lastStopEditError) on its broker', () => {
        const source = fs.readFileSync(path.join(__dirname, '../src/engine/trademanager.js'), 'utf8');
        const called = new Set([...source.matchAll(/this\.broker\.(\w+)/g)].map((m) => m[1]));
        expect(called.size).toBeGreaterThan(0);
        for (const name of called) {
            // refreshAccountIfOlderThan (T24, risk limits) and refreshPositionIfOlderThan (issue #169): optional,
            // called only when the broker has them. lastStopEditError (issue #252): an optional field read after a
            // failed editStopOrder, for the alert line
            expect([...METHODS, 'getInitialPosition', 'refreshAccountIfOlderThan', 'refreshPositionIfOlderThan',
                'lastStopEditError']).toContain(name);
        }
    });
});

const brokers = {
    Deribit: () => new Deribit(new Connection(), false),
    SimBroker: () => new SimBroker(),
    FakeDataConnector: () => new FakeDataConnector(),
};

describe.each(Object.keys(brokers))('%s satisfies iBroker', (brokerName) => {
    let broker;

    beforeAll(() => {
        broker = brokers[brokerName]();
    });

    test.each(METHODS)('implements %s()', (name) => {
        expect(typeof broker[name]).toBe('function');
        // Overridden, not inherited from a throwing base class.
        expect(broker[name]).not.toBe(iBroker.prototype[name]);
        expect(broker[name]).not.toBe(iDataConnector.prototype[name]);
        // Same number of required parameters as the interface.
        expect(broker[name].length).toBe(iBroker.prototype[name].length);
    });

    test('getAccountTotal(\'BTC\') equals getAccountTotalBTC() (issue #154)', () => {
        expect(Number.isFinite(broker.getAccountTotalBTC())).toBe(true);
        expect(broker.getAccountTotal('BTC')).toBe(broker.getAccountTotalBTC());
    });
});
