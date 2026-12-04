/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Issue #307: an entry fill that reduces, closes or flips an open opposite position (the broker nets) is a
 * `netted_entry` anomaly with both uids, the time, the amount netted and the outcome. Ledgers are built by hand.
 */

const {buildTradeLog} = require('../src/backtest/tradelog');
const {renderReport} = require('../src/backtest/report');
const {computeMetrics} = require('../src/backtest/metrics');

const MIN = 60000;
const T = Date.UTC(2024, 0, 10, 0, 0);
const at = (minutes) => T + minutes * MIN;
const LINEAR = {name: 'SOL_USDC-PERPETUAL', inverse: false, settlementCurrency: 'USDC'};

const LONG_UID = 'S:90|E:100|T:130|1700000000|1700000100';
const SHORT_UID = 'S:110|E:105|T:70|1700000000|1700000100';

const fill = (time, label, direction, price, amount, realized, position) => ({type: 'fill', time: at(time), label,
    order_id: 'SIM-1', direction, price, amount, liquidity: 'maker', fee: 0, realized_pnl: realized, instrument: 'X',
    currency: 'USDC', position, equity: 0});
const request = (time, uid, type, amount, price) => ({time: at(time), method: 'placeOrder',
    args: ['X', type, amount, price, `${uid}|entry`, false]});

const openLong = fill(1, `${LONG_UID}|entry`, 'buy', 100, 2, 0, 2);
const requests = [request(0, LONG_UID, 'buy_limit', 2, 100), request(2, SHORT_UID, 'sell_limit', 5, 105)];
const netted = (anomalies) => anomalies.filter(a => a.type === 'netted_entry');

describe('netted_entry anomaly', () => {
    test('a reducing entry fill: both uids, time, amount netted and the outcome', () => {
        const reduce = fill(3, `${SHORT_UID}|entry`, 'sell', 105, 1, 5, 1);
        const {anomalies} = buildTradeLog({ledger: [openLong, reduce], requests, spec: LINEAR});
        expect(netted(anomalies)).toEqual([{type: 'netted_entry', time: at(3), uid: SHORT_UID, open_uid: LONG_UID,
            amount: 1, outcome: 'reduced'}]);
    });

    test('an entry fill that closes the position exactly', () => {
        const close = fill(3, `${SHORT_UID}|entry`, 'sell', 105, 2, 10, 0);
        const {anomalies, trades} = buildTradeLog({ledger: [openLong, close], requests, spec: LINEAR});
        expect(netted(anomalies)).toEqual([expect.objectContaining({amount: 2, outcome: 'closed', uid: SHORT_UID,
            open_uid: LONG_UID})]);
        expect(trades[0].exit_reason).toBe('other');
    });

    test('an entry fill that flips the position nets the open amount, and the flip is still reported', () => {
        const flip = fill(3, `${SHORT_UID}|entry`, 'sell', 105, 5, 10, -3);
        const {anomalies, trades} = buildTradeLog({ledger: [openLong, flip], requests, spec: LINEAR,
            markToMarket: {time: at(10), price: 100, takerFeeRate: 0.001}});
        expect(netted(anomalies)).toEqual([expect.objectContaining({amount: 2, outcome: 'flipped'})]);
        expect(anomalies.map(a => a.type)).toEqual(['netted_entry', 'position_flipped']);
        expect(trades).toHaveLength(2);
    });

    test('the open trade is named by its first entry fill, also after a scale-in', () => {
        const addOn = fill(2, `${LONG_UID}|entry`, 'buy', 101, 2, 0, 4);
        const reduce = fill(3, `${SHORT_UID}|entry`, 'sell', 105, 3, 12, 1);
        const {anomalies} = buildTradeLog({ledger: [openLong, addOn, reduce], requests, spec: LINEAR});
        expect(netted(anomalies)).toEqual([expect.objectContaining({amount: 3, open_uid: LONG_UID,
            outcome: 'reduced'})]);
    });

    test('a target, a stop or a close_position fill is not a netted entry', () => {
        for (const label of [`${LONG_UID}|target`, `${LONG_UID}|stop`, 'close_position']) {
            const exit = fill(3, label, 'sell', 105, 2, 10, 0);
            expect(netted(buildTradeLog({ledger: [openLong, exit], requests, spec: LINEAR}).anomalies)).toEqual([]);
        }
    });

    test('an entry fill in the same direction (a scale-in) or from flat is not a netted entry', () => {
        const addOn = fill(2, `${LONG_UID}|entry`, 'buy', 101, 2, 0, 4);
        expect(netted(buildTradeLog({ledger: [openLong, addOn], requests, spec: LINEAR}).anomalies)).toEqual([]);
        expect(netted(buildTradeLog({ledger: [openLong], requests, spec: LINEAR}).anomalies)).toEqual([]);
    });

    test('trades are unchanged by the anomaly: the netting fill still ends the trade as before', () => {
        const reduce = fill(3, `${SHORT_UID}|entry`, 'sell', 105, 1, 5, 1);
        const rest = fill(6, `${LONG_UID}|target`, 'sell', 130, 1, 30, 0);
        const {trades} = buildTradeLog({ledger: [openLong, reduce, rest], requests, spec: LINEAR});
        expect(trades).toHaveLength(1);
        expect(trades[0]).toMatchObject({uid: LONG_UID, entry_amount: 2, exit_reason: 'target'});
    });
});

describe('report text for netted_entry', () => {
    test('the Ledger anomalies section names both uids, the amount and the outcome', () => {
        const manifest = {run_id: 'r', config_sha256: 'c', ledger_sha256: 'l', git: {}, data: {loaded_from: 'x',
            manifest_sha256: 'm'}, summary: {bars_replayed: 1, account: {funding_modelled: true}},
        config: {instrument: 'X', venue: 'v', from: 'a', to: 'b', timeframes: {HTF: 1, ITF: 1, LTF: 1},
            broker: {}, startingEquityBTC: 1}};
        const anomalies = [{type: 'netted_entry', time: at(3), uid: 'U1', open_uid: 'U0', amount: 1,
            outcome: 'reduced'}];
        const text = renderReport({manifest, metrics: computeMetrics([], {}), trades: [], unfilled: [], caveats: [],
            anomalies});
        expect(text).toMatch(/- netted_entry at 2024-01-10T00:03:00.000Z: U1 reduced 1 of the open position U0/);
    });
});
