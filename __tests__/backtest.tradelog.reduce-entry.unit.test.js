/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Issue #300: an entry fill that reduces an open position without flipping it filled, so its entry request is matched
 * and is neither in `unfilled` nor an `entry_open_at_end` anomaly. Trades, R and equity do not depend on the match.
 * Ledgers and requests are built by hand.
 */

const {buildTradeLog} = require('../src/backtest/tradelog');

const MIN = 60000;
const T = Date.UTC(2024, 0, 10, 0, 0);
const at = (minutes) => T + minutes * MIN;
const LINEAR = {name: 'SOL_USDC-PERPETUAL', inverse: false, settlementCurrency: 'USDC'};

const LONG_UID = 'S:90|E:100|T:130|1700000000|1700000100';
const SHORT_UID = 'S:110|E:105|T:70|1700000000|1700000100';
const NEVER_UID = 'S:20|E:30|T:60|1|2';

const request = (time, uid, type, amount, price) => ({time: at(time), method: 'placeOrder',
    args: ['X', type, amount, price, `${uid}|entry`, false]});
const fill = (time, label, direction, price, amount, realized, position) => ({type: 'fill', time: at(time), label,
    order_id: 'SIM-1', direction, price, amount, liquidity: 'maker', fee: 0, realized_pnl: realized, instrument: 'X',
    currency: 'USDC', position, equity: 0});

// A long of 2 opens, a short bracket's entry fills for 1 (position 2 to 1: a reduce, no flip), the target takes
// the rest
const openLong = fill(1, `${LONG_UID}|entry`, 'buy', 100, 2, 0, 2);
const reduce = fill(3, `${SHORT_UID}|entry`, 'sell', 105, 1, 5, 1);
const target = fill(6, `${LONG_UID}|target`, 'sell', 130, 1, 30, 0);
const longRequest = request(0, LONG_UID, 'buy_limit', 2, 100);
const shortRequest = request(2, SHORT_UID, 'sell_limit', 1, 105);
const open = (a) => a.filter(x => x.type === 'entry_open_at_end');

describe('an entry fill that reduces without flipping', () => {
    test('is matched to its request: not unfilled and not an anomaly, with the trade closed', () => {
        const {trades, unfilled, anomalies} = buildTradeLog({ledger: [openLong, reduce, target],
            requests: [longRequest, shortRequest], spec: LINEAR});
        expect(trades).toHaveLength(1);
        expect(unfilled).toEqual([]);
        expect(open(anomalies)).toEqual([]);
    });

    test('is matched when the position is still open at the end of the run', () => {
        const {trades, unfilled, anomalies} = buildTradeLog({ledger: [openLong, reduce],
            requests: [longRequest, shortRequest], spec: LINEAR,
            markToMarket: {time: at(20), price: 110, takerFeeRate: 0.001}});
        expect(trades[0].open_at_end).toBe(true);
        expect(unfilled).toEqual([]);
        expect(open(anomalies)).toEqual([]);
    });

    test('the trades are the same with and without the reducing request: only the match changes', () => {
        const ledger = [openLong, reduce, target];
        const withIt = buildTradeLog({ledger, requests: [longRequest, shortRequest], spec: LINEAR});
        const without = buildTradeLog({ledger, requests: [longRequest], spec: LINEAR});
        expect(withIt.trades).toEqual(without.trades);
        expect(withIt.trades[0]).toMatchObject({uid: LONG_UID, entry_amount: 2, exit_reason: 'target'});
    });

    test('an entry that never filled is still listed, beside the one that reduced', () => {
        const {unfilled, anomalies} = buildTradeLog({ledger: [openLong, reduce, target],
            requests: [longRequest, shortRequest, request(10, NEVER_UID, 'buy_limit', 2, 30)], spec: LINEAR,
            markToMarket: {time: at(40), price: 110, takerFeeRate: 0.001}});
        expect(unfilled.map(u => u.uid)).toEqual([NEVER_UID]);
        expect(open(anomalies).map(a => a.uid)).toEqual([NEVER_UID]);
    });

    test('a reduce by an exit order is not mistaken for an entry', () => {
        const {unfilled} = buildTradeLog({ledger: [openLong, target], requests: [longRequest], spec: LINEAR});
        expect(unfilled).toEqual([]);
    });
});
