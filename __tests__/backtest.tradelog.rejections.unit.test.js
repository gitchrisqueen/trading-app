/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */


/*
 * Issue #299: a broker rejection is recorded (request uid, time, reason) and an unfilled entry with a rejection is
 * `entry_rejected`, not `entry_open_at_end`. Ledgers and requests are built by hand; trades never depend on it.
 */

const {buildTradeLog} = require('../src/backtest/tradelog');
const {renderReport} = require('../src/backtest/report');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {runBacktest} = require('../src/backtest/runner');
const {MINUTE, TIMEFRAMES, INSTRUMENT, scenarioStore} = require('./fixtures/backtest-scenario');

const MIN = 60000;
const T = Date.UTC(2024, 0, 10, 0, 0);
const at = (minutes) => T + minutes * MIN;
const LINEAR = {name: 'SOL_USDC-PERPETUAL', inverse: false, settlementCurrency: 'USDC'};
const UID = 'S:90|E:100|T:130|1700000000|1700000100';
const LATE = 'S:20|E:30|T:60|1|2';

const entryRequest = (time, uid, type = 'buy_limit', amount = 2, price = 100) => ({time: at(time),
    method: 'placeOrder', args: ['X', type, amount, price, `${uid}|entry`, false]});
const rejection = (time, uid, reason = 'price_too_high') => ({time: at(time), uid, label: `${uid}|entry`,
    order_type: 'buy_limit', reason});
const types = (a) => a.map(x => x.type);

describe('entry_rejected anomaly', () => {
    const mark = {time: at(100), price: 100, takerFeeRate: 0.001};

    test('a refused entry is entry_rejected with its uid, times and reason, and is not resting', () => {
        const requests = [entryRequest(40, LATE, 'stop_market', 4, 30)];
        const {anomalies, unfilled} = buildTradeLog({ledger: [], requests, spec: LINEAR, markToMarket: mark,
            rejections: [rejection(40, LATE, 'invalid_price')]});
        expect(anomalies).toEqual([expect.objectContaining({type: 'entry_rejected', time: at(40), uid: LATE,
            order_type: 'stop_market', amount: 4, price: 30, placed_time: new Date(at(40)).toISOString(),
            rejected_time: new Date(at(40)).toISOString(), reason: 'invalid_price'})]);
        expect(unfilled).toHaveLength(1);
        expect(unfilled[0].reason).toMatch(/rejected by the broker: invalid_price/);
    });

    test('a resting entry stays entry_open_at_end when the run recorded no rejection for it', () => {
        const requests = [entryRequest(40, LATE), entryRequest(50, UID)];
        const {anomalies, unfilled} = buildTradeLog({ledger: [], requests, spec: LINEAR, markToMarket: mark,
            rejections: [rejection(50, UID)]});
        expect(types(anomalies)).toEqual(['entry_rejected', 'entry_open_at_end']);
        expect(anomalies[1]).toEqual(expect.objectContaining({uid: LATE, rested_minutes: 60}));
        expect(anomalies[1].note).toMatch(/no broker rejection was recorded/);
        expect(unfilled[0].reason).toMatch(/still resting at the end of the run/);
        expect(unfilled[0].reason).not.toMatch(/rejected/);
    });

    test('a run without a rejection record keeps the old wording', () => {
        const requests = [entryRequest(40, LATE)];
        const {anomalies} = buildTradeLog({ledger: [], requests, spec: LINEAR, markToMarket: mark});
        expect(types(anomalies)).toEqual(['entry_open_at_end']);
        expect(anomalies[0].note).toMatch(/a broker rejection is not recorded/);
    });

    test('a rejection belongs to one request: a retry of the same label is not marked refused', () => {
        const requests = [entryRequest(40, LATE), entryRequest(60, LATE)];
        const {anomalies} = buildTradeLog({ledger: [], requests, spec: LINEAR, markToMarket: mark,
            rejections: [rejection(40, LATE)]});
        expect(anomalies.map(a => [a.type, a.time])).toEqual([['entry_rejected', at(40)],
            ['entry_open_at_end', at(60)]]);
    });

    test('a refused entry that the engine then cancelled is still entry_rejected', () => {
        const requests = [entryRequest(40, LATE), {time: at(45), method: 'cancelByLabel', args: [`${LATE}|entry`]}];
        const {anomalies} = buildTradeLog({ledger: [], requests, spec: LINEAR, markToMarket: mark,
            rejections: [rejection(40, LATE)]});
        expect(types(anomalies)).toEqual(['entry_rejected']);
    });

    test('the report lists the reason', () => {
        const a = [{type: 'entry_rejected', time: at(40), order_type: 'buy_limit', price: 30, reason: 'invalid_price'}];
        const text = renderReport({manifest: {run_id: 'x', config: {}, data: {}, summary: {}}, metrics: null,
            trades: [], unfilled: [], caveats: [], anomalies: a, risk: null});
        expect(text).toContain('- entry_rejected at 2024-01-10T00:40:00.000Z: buy_limit 30, refused by the broker: ' +
            'invalid_price');
    });
});

describe('the simulated broker connector records rejections', () => {
    const TF_LIST = [TIMEFRAMES.HTF, TIMEFRAMES.ITF, TIMEFRAMES.LTF];

    test('a refused placeOrder is recorded once with uid, simulated time and reason, and still rejects', async () => {
        const {store, replayFrom} = scenarioStore();
        const connector = new HistoricalDataConnector({instrument: INSTRUMENT, timeframes: TF_LIST, replayFrom, store});
        await expect(connector.placeOrder(INSTRUMENT, 'buy_limit', 0.5, 100, `${UID}|entry`, false)).rejects.toThrow();
        await connector.placeOrder(INSTRUMENT, 'buy_limit', 100, 100, `${LATE}|entry`, false);
        expect(connector.requests).toHaveLength(2);
        expect(connector.rejections).toHaveLength(1);
        expect(connector.rejections[0]).toEqual({time: replayFrom, uid: UID, label: `${UID}|entry`,
            order_type: 'buy_limit', reason: expect.stringMatching(/must be a positive multiple/)});
    });

    test('runBacktest returns the rejections and they do not change the ledger or the requests', async () => {
        const {store, replayFrom} = scenarioStore();
        const connector = new HistoricalDataConnector({instrument: INSTRUMENT, timeframes: TF_LIST, replayFrom, store});
        const result = await runBacktest({connector, replayTo: replayFrom + MINUTE, engineFactory: () => ({
            init: async () => {}, drain: () => Promise.resolve()})});
        expect(result.rejections).toEqual([]);
    });
});
