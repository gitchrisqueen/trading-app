/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Cost eval (issue #91): every scenario in __tests__/fixtures/costs/ was worked out by hand (see
// docs/eval-cost-fixtures.md) and is run here through the SimBroker's public interface. Each fill price, fee,
// funding payment, P&L figure and the final equity must match the hand-computed ledger.

jest.mock('deribit-v2-ws-gitchrisqueen');
const fs = require('fs');
const path = require('path');
const SimBroker = require('../src/backtest/simbroker');

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'costs');

// BTC figures: the expected value is the double nearest the exact result and the broker works in doubles. Equity
// is near 1 BTC (last place 2.2e-16), so a short sum errs by about 1e-15. 1e-12 BTC leaves a wide margin and is
// still 1e-6 of the smallest figure checked (about 1e-6 BTC of funding). Reasoning: docs/eval-cost-fixtures.md.
const TOLERANCE_BTC = 1e-12;
const TOLERANCE_PRICE = 1e-9;
const BTC_KEYS = ['fee', 'realized_pnl', 'equity'];

// Scenario ids where the hand calculation is right and the broker is wrong (see docs/eval-cost-fixtures.md,
// "Debugging a failing scenario"). Each runs as test.failing and has a `bug` issue. Empty: the broker agrees with
// every scenario.
const KNOWN_BROKER_BUGS = [];

const fixtures = fs.readdirSync(FIXTURE_DIR)
    .filter(f => f.endsWith('.json'))
    .sort()
    .map(f => JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, f), 'utf8')));

function expectNear(actual, expected, tolerance, what) {
    if (!(Math.abs(actual - expected) <= tolerance)) {
        throw new Error(`${what}: broker gave ${actual}, hand-computed ${expected}, ` +
            `difference ${actual - expected}, tolerance ${tolerance}`);
    }
}

function expectExact(actual, expected, what) {
    // Math.abs(a - b) === 0 treats -0 and 0 as equal; toBe would not
    if (!(Math.abs(actual - expected) === 0)) {
        throw new Error(`${what}: broker gave ${actual}, hand-computed ${expected}, ` +
            `difference ${actual - expected}, tolerance 0`);
    }
}

/** Compare one ledger entry with its hand-computed counterpart. */
function compareEntry(actual, expected, where) {
    expect({where, type: actual.type}).toEqual({where, type: expected.type});
    for (const key of Object.keys(expected)) {
        const what = `${where} ${expected.type}.${key}`;
        const value = expected[key];
        if (key === 'type') {
            continue;
        }
        if (key === 'time' && value === null) {
            expect({what, value: actual[key]}).toEqual({what, value: null});
        } else if (key === 'direction' || key === 'liquidity') {
            expect({what, value: actual[key]}).toEqual({what, value: value});
        } else if (BTC_KEYS.includes(key) || (key === 'amount' && ['funding', 'deposit'].includes(expected.type))) {
            expectNear(actual[key], value, TOLERANCE_BTC, what);
        } else {
            expectExact(actual[key], value, what);
        }
    }
}

/** Drive the broker the way the harness does: process a bar, then place orders, then flush updates. */
async function runScenario(fx) {
    const broker = new SimBroker(Object.assign({depositBTC: 1}, fx.options));
    const placeAfter = (k) => fx.orders.filter(o => o.afterBar === k);
    const probes = [];
    for (const o of placeAfter(-1)) {
        await broker.placeOrder(fx.instrument, o.orderType, o.amount, o.price, o.label, o.reduceOnly);
    }
    for (let i = 0; i < fx.bars.length; i++) {
        broker.process(fx.bars[i], fx.instrument);
        for (const o of placeAfter(i)) {
            await broker.placeOrder(fx.instrument, o.orderType, o.amount, o.price, o.label, o.reduceOnly);
        }
        await broker.flushUpdates();
        if (fx.probes.some(p => p.afterBar === i)) {
            probes.push({afterBar: i, averagePrice: broker.getPosition().average_price});
        }
    }
    return {broker, probes};
}

describe('cost fixtures (hand-computed expected values)', () => {
    test('the fixture folder holds every scenario of the hand-computed set', () => {
        expect(fixtures.length).toBeGreaterThanOrEqual(24);
        const names = fixtures.map(f => f.name);
        expect(new Set(names).size).toBe(names.length);
        for (const fx of fixtures) {
            expect(fx.instrument).toBe('BTC-PERPETUAL');
            expect(fx.expected.ledger[0].type).toBe('deposit');
        }
    });

    const title = '%s: broker ledger equals the hand-computed ledger';
    const cases = fixtures.map(fx => [fx.name, fx]);
    const isKnown = ([name]) => KNOWN_BROKER_BUGS.includes(name);

    test('every id in KNOWN_BROKER_BUGS names a fixture', () => {
        const names = fixtures.map(f => f.name);
        expect(KNOWN_BROKER_BUGS.filter(n => !names.includes(n))).toEqual([]);
    });

    const compareScenario = async (name, fx) => {
        const {broker, probes} = await runScenario(fx);
        const ledger = broker.getLedger();
        const expected = fx.expected;

        expect(ledger.map(e => e.type)).toEqual(expected.ledger.map(e => e.type));
        expected.ledger.forEach((entry, i) => compareEntry(ledger[i], entry, `${name} ledger[${i}]`));

        const account = broker.getAccount();
        expectExact(broker.getPosition().size, expected.finalPosition, `${name} final position`);
        expectNear(account.realized_pnl_btc, expected.realizedPnlBtc, TOLERANCE_BTC, `${name} realised P&L`);
        expectNear(account.fees_btc, expected.feesBtc, TOLERANCE_BTC, `${name} fees`);
        expectNear(account.funding_btc, expected.fundingBtc, TOLERANCE_BTC, `${name} funding`);
        expectNear(account.equity_btc, expected.finalEquityBtc, TOLERANCE_BTC, `${name} final equity`);
        expectNear(broker.getEquityBTC(), expected.finalEquityBtc, TOLERANCE_BTC, `${name} getEquityBTC`);

        expect(probes.length).toBe(fx.probes.length);
        fx.probes.forEach((p, i) => {
            expect(probes[i].afterBar).toBe(p.afterBar);
            expectNear(probes[i].averagePrice, p.averagePrice, TOLERANCE_PRICE,
                `${name} average entry after bar ${p.afterBar}`);
        });
    };

    test.each(cases.filter(c => !isKnown(c)))(title, compareScenario);
    if (KNOWN_BROKER_BUGS.length) {
        test.failing.each(cases.filter(isKnown))(title, compareScenario);
    }

    test('zero-cost round trips at one price leave equity exactly unchanged', async () => {
        const zero = fixtures.filter(fx => fx.exactEquity);
        expect(zero.length).toBeGreaterThanOrEqual(2);
        for (const fx of zero) {
            const {broker} = await runScenario(fx);
            expect(broker.getEquityBTC()).toBe(1);
            expect(broker.getAccountTotalBTC()).toBe(1);
            expect(broker.getLedger().filter(e => e.type === 'fill').length).toBeGreaterThanOrEqual(2);
        }
    });

    test('the published Deribit funding example: 1 BTC long, one minute, 0.05% pays 0.000001041667 BTC', async () => {
        const fx = fixtures.find(f => f.name === '08e-funding-published-example');
        const {broker} = await runScenario(fx);
        const payments = broker.getLedger().filter(e => e.type === 'funding');
        expect(payments.length).toBe(1);
        expectNear(payments[0].amount, -0.000001041667, 1e-12, 'published funding example');
    });
});
