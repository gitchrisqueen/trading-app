/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Issue #215: an entry order still resting at the end of a run is an anomaly (`entry_open_at_end`) with its order
 * type, its placement time and how long it rested. Ledgers and requests are built by hand.
 */

const {buildTradeLog} = require('../src/backtest/tradelog');
const {renderReport} = require('../src/backtest/report');
const {computeMetrics} = require('../src/backtest/metrics');

const MIN = 60000;
const T = Date.UTC(2024, 0, 10, 0, 0);
const at = (minutes) => T + minutes * MIN;
const LINEAR = {name: 'SOL_USDC-PERPETUAL', inverse: false, settlementCurrency: 'USDC'};

const UID = 'S:90|E:100|T:130|1700000000|1700000100';
const OTHER = 'S:50|E:60|T:90|1|2';
const LATE = 'S:20|E:30|T:60|1|2';

const entryRequest = (time, uid, type = 'buy_limit', amount = 2, price = 100) => ({time: at(time),
    method: 'placeOrder', args: ['X', type, amount, price, `${uid}|entry`, false]});
const cancel = (time, uid) => ({time: at(time), method: 'cancelByLabel', args: [`${uid}|entry`]});
const fill = (time, uid, direction, price, amount, realized, position) => ({type: 'fill', time: at(time),
    label: `${uid}`, order_id: 'SIM-1', direction, price, amount, liquidity: 'maker', fee: 0, realized_pnl: realized,
    instrument: 'X', currency: 'USDC', position, equity: 0});

const open = (a) => a.filter(x => x.type === 'entry_open_at_end');

describe('entry_open_at_end anomaly', () => {
    test('a placed entry with no fill and no cancel is listed with type, placement time and rest time', () => {
        const mark = {time: at(100), price: 100, takerFeeRate: 0.001};
        const requests = [entryRequest(40, LATE, 'stop_market', 4, 30)];
        const {anomalies, unfilled, trades} = buildTradeLog({ledger: [], requests, spec: LINEAR, markToMarket: mark});
        expect(trades).toEqual([]);
        expect(unfilled).toHaveLength(1);
        expect(anomalies).toEqual([expect.objectContaining({type: 'entry_open_at_end', time: at(40), uid: LATE,
            order_type: 'stop_market', amount: 4, price: 30, placed_time: new Date(at(40)).toISOString(),
            rested_minutes: 60, rest_ends: new Date(at(100)).toISOString(), rest_basis: 'end of the replay'})]);
        expect(anomalies[0].note).toMatch(/rejection/);
    });

    test('without an end mark, the rest is measured to the last recorded event and says so', () => {
        const ledger = [fill(5, `${UID}|entry`, 'buy', 100, 2, 0, 2), fill(9, `${UID}|target`, 'sell', 130, 2, 60, 0)];
        const requests = [entryRequest(0, UID), entryRequest(20, LATE)];
        const {anomalies} = buildTradeLog({ledger, requests, spec: LINEAR});
        expect(open(anomalies)).toEqual([expect.objectContaining({uid: LATE, rested_minutes: 0,
            rest_ends: new Date(at(20)).toISOString(), rest_basis: 'last recorded event'})]);
        const later = buildTradeLog({ledger, requests: requests.concat([cancel(50, OTHER)]), spec: LINEAR});
        expect(open(later.anomalies)[0].rested_minutes).toBe(30);
    });

    test('a very long ledger and request list, with no mark, does not overflow the argument limit', () => {
        const deposits = Array.from({length: 300000}, (_, i) => ({type: 'deposit', time: at(i % 50), label: null,
            price: null, amount: 1, fee: 0}));
        const requests = Array.from({length: 300000}, (_, i) => cancel(i % 70, `${OTHER}${i}`));
        requests.push(entryRequest(10, LATE));
        const {anomalies} = buildTradeLog({ledger: deposits, requests, spec: LINEAR});
        expect(open(anomalies)).toEqual([expect.objectContaining({uid: LATE, rested_minutes: 59,
            rest_basis: 'last recorded event'})]);
    });

    test('a filled entry, and an entry the engine cancelled, are not anomalies', () => {
        const requests = [entryRequest(0, UID), entryRequest(10, OTHER), cancel(20, OTHER)];
        const ledger = [fill(1, `${UID}|entry`, 'buy', 100, 2, 0, 2)];
        const {anomalies, unfilled} = buildTradeLog({ledger, requests, spec: LINEAR,
            markToMarket: {time: at(60), price: 100, takerFeeRate: 0.001}});
        expect(open(anomalies)).toEqual([]);
        expect(unfilled.map(u => u.uid)).toEqual([OTHER]);
    });

    test('the same uid placed twice: a fill answers the first, the second still rests', () => {
        const ledger = [fill(1, `${UID}|entry`, 'buy', 100, 2, 0, 2), fill(5, `${UID}|target`, 'sell', 130, 2, 60, 0)];
        const requests = [entryRequest(0, UID), entryRequest(25, UID)];
        const {anomalies} = buildTradeLog({ledger, requests, spec: LINEAR,
            markToMarket: {time: at(85), price: 100, takerFeeRate: 0.001}});
        expect(open(anomalies)).toEqual([expect.objectContaining({uid: UID, time: at(25), rested_minutes: 60})]);
    });

    test('two resting entries are two anomalies in request order, after the ledger anomalies', () => {
        const flip = [fill(1, `${UID}|entry`, 'buy', 100, 2, 0, 2), fill(2, 'manual|entry', 'sell', 110, 5, 20, -3)];
        const requests = [entryRequest(0, UID), entryRequest(3, OTHER), entryRequest(4, LATE)];
        const {anomalies} = buildTradeLog({ledger: flip, requests, spec: LINEAR,
            markToMarket: {time: at(10), price: 100, takerFeeRate: 0.001}});
        expect(anomalies.map(a => a.type)).toEqual(['position_flipped', 'entry_open_at_end', 'entry_open_at_end']);
        expect(open(anomalies).map(a => a.rested_minutes)).toEqual([7, 6]);
    });

    test('results do not change: trades and unfilled are the same with and without the anomaly', () => {
        const base = buildTradeLog({ledger: [], requests: [], spec: LINEAR});
        expect(base.anomalies).toEqual([]);
        const withEntry = buildTradeLog({ledger: [], requests: [entryRequest(0, LATE)], spec: LINEAR});
        expect(withEntry.trades).toEqual(base.trades);
        expect(withEntry.unfilled).toHaveLength(1);
        expect(withEntry.unfilled[0].reason).toMatch(/no fill and no cancel/);
    });
});

describe('report text for entry_open_at_end', () => {
    test('the Ledger anomalies section shows the order and its rest time', () => {
        const metrics = computeMetrics([], {});
        const manifest = {run_id: 'r', config_sha256: 'c', ledger_sha256: 'l', git: {}, data: {loaded_from: 'x',
            manifest_sha256: 'm'}, summary: {bars_replayed: 1, account: {funding_modelled: true}},
        config: {instrument: 'X', venue: 'v', from: 'a', to: 'b', timeframes: {HTF: 1, ITF: 1, LTF: 1},
            broker: {}, startingEquityBTC: 1}};
        const anomalies = [{type: 'entry_open_at_end', time: at(40), order_type: 'stop_market', price: 30,
            rested_minutes: 60.04999, rest_basis: 'end of the replay', note: 'n'},
        {type: 'position_flipped', time: at(1)}];
        const text = renderReport({manifest, metrics, trades: [], unfilled: [], caveats: [], anomalies});
        expect(text).toMatch(/- entry_open_at_end at 2024-01-10T00:40:00.000Z: stop_market 30, rested 60 minutes/);
        expect(text).toMatch(/to the end of the replay \(n\)/);
        expect(text).toMatch(/- position_flipped at 2024-01-10T00:01:00.000Z\n/);
    });
});
