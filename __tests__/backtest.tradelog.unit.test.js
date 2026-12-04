/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Tests for the trade log (src/backtest/tradelog.js, issue #58). The ledgers are built by hand so every answer can be
 * checked with a pencil; the arithmetic is in the comments.
 */

const {buildTradeLog, toCsv, parseUid, splitLabel, CSV_COLUMNS} = require('../src/backtest/tradelog');

const MIN = 60000;
const T = Date.UTC(2024, 0, 10, 0, 0);
const at = (minutes) => T + minutes * MIN;

const LINEAR = {name: 'SOL_USDC-PERPETUAL', inverse: false, settlementCurrency: 'USDC'};
const INVERSE = {name: 'BTC-PERPETUAL', inverse: true, settlementCurrency: 'BTC'};

/** A fill row as SimBroker writes it. `position` is the position after the fill. */
function fill(time, label, direction, price, amount, fee, realized, position, orderId = 'SIM-1') {
    return {type: 'fill', time: at(time), label: label, order_id: orderId, direction: direction, price: price,
        amount: amount, liquidity: 'maker', fee: fee, realized_pnl: realized, instrument: 'X', currency: 'USDC',
        position: position, equity: 0};
}

const feeRow = (f) => Object.assign({}, f, {type: 'fee'});
const funding = (time, amount) => ({type: 'funding', time: at(time), label: null, amount: amount, fee: 0,
    instrument: 'X', currency: 'USDC'});

function entryRequest(time, uid, amount, price, label = `${uid}|entry`) {
    return {time: at(time), method: 'placeOrder', args: ['X', 'buy_limit', amount, price, label, false]};
}

const sellRequest = (time, amount, price) => ({time: at(time), method: 'placeOrder',
    args: ['X', 'sell_limit', amount, price, `${SELL_UID}|entry`, false]});

const UID = 'S:90|E:100|T:130|1700000000|1700000100';
const SELL_UID = 'S:110|E:100|T:70|1700000000|1700000100';

describe('uid and label parsing', () => {
    test('the planned prices come from the uid', () => {
        expect(parseUid(UID)).toEqual({stop: 90, entry: 100, target: 130});
        expect(parseUid('garbage')).toEqual({stop: null, entry: null, target: null});
        expect(parseUid(null)).toEqual({stop: null, entry: null, target: null});
    });

    test('the role is the last part of a label', () => {
        expect(splitLabel(`${UID}|stop`)).toEqual({uid: UID, role: 'stop'});
        expect(splitLabel('close_position')).toEqual({uid: '', role: 'close_position'});
    });

    test('buildTradeLog refuses a spec without a contract type', () => {
        expect(() => buildTradeLog({ledger: [], requests: [], spec: {}})).toThrow(/inverse/);
    });
});

describe('R multiple', () => {
    // Linear long, 2 SOL, planned entry 100, stop 90, target 130.
    // Planned risk = 2 * |100 - 90| = 20 USDC.
    const entry = fill(1, `${UID}|entry`, 'buy', 100, 2, 0.5, 0, 2);
    const requests = [entryRequest(0, UID, 2, 100)];

    test('target hit: R = (gross - fees + funding) / planned risk', () => {
        // gross = 2 * (130 - 100) = 60; fees = 0.5 + 0.5 = 1; funding = -0.25 (paid)
        // net = 60 - 1 - 0.25 = 58.75; R = 58.75 / 20 = 2.9375; fees in R = 1 / 20 = 0.05; funding in R = -0.0125
        const exit = fill(10, `${UID}|target`, 'sell', 130, 2, 0.5, 60, 0, 'SIM-3');
        const ledger = [entry, feeRow(entry), funding(5, -0.25), exit, feeRow(exit)];
        const {trades, unfilled, anomalies} = buildTradeLog({ledger, requests, spec: LINEAR});
        expect(unfilled).toEqual([]);
        expect(anomalies).toEqual([]);
        expect(trades).toHaveLength(1);
        const t = trades[0];
        expect(t).toMatchObject({side: 'long', uid: UID, planned_entry: 100, planned_stop: 90, planned_target: 130,
            risk_price: 10, risk_ccy: 20, entry_price: 100, exit_price: 130, exit_reason: 'target',
            holding_minutes: 9, open_at_end: false, r_null_reason: null});
        expect(t.gross_pnl_ccy).toBeCloseTo(60, 10);
        expect(t.fees_ccy).toBeCloseTo(1, 10);
        expect(t.funding_ccy).toBeCloseTo(-0.25, 10);
        expect(t.net_pnl_ccy).toBeCloseTo(58.75, 10);
        expect(t.r_multiple).toBeCloseTo(2.9375, 10);
        expect(t.fees_r).toBeCloseTo(0.05, 10);
        expect(t.funding_r).toBeCloseTo(-0.0125, 10);
        expect(t.net_pnl_usd).toBeCloseTo(58.75, 10);          // USDC converts at 1
    });

    test('stop with slippage loses more than 1R: the denominator is the planned risk, not the filled one', () => {
        // exit 89.5 (stop 90 minus slippage): gross = 2 * (89.5 - 100) = -21; fees 1; net -22; R = -22 / 20 = -1.1
        const exit = fill(4, `${UID}|stop`, 'sell', 89.5, 2, 0.5, -21, 0, 'SIM-4');
        const {trades} = buildTradeLog({ledger: [entry, exit], requests, spec: LINEAR});
        expect(trades[0].exit_reason).toBe('stop');
        expect(trades[0].r_multiple).toBeCloseTo(-1.1, 10);
    });

    test('inverse short: amounts and P&L are in BTC, risk is amount * |1/entry - 1/stop|', () => {
        // Short 100 USD, planned entry 100, stop 110, target 70. Risk = 100 * (1/100 - 1/110) = 0.0909090909 BTC.
        // Exit at 70: gross = -100 * (1/100 - 1/70) = 0.4285714286 * 0.1... compute: 1/70 - 1/100 = 0.0042857143;
        // times 100 = 0.4285714286 BTC. Fees 0.002 total. net = 0.4265714286; R = 0.4265714286 / 0.0909090909 = 4.69228
        const e = fill(1, `${SELL_UID}|entry`, 'sell', 100, 100, 0.001, 0, -100);
        const x = fill(8, `${SELL_UID}|target`, 'buy', 70, 100, 0.001, 100 * (1 / 70 - 1 / 100), 0, 'SIM-5');
        const req = [sellRequest(0, 100, 100)];
        const {trades} = buildTradeLog({ledger: [e, x], requests: req, spec: INVERSE});
        const t = trades[0];
        expect(t.side).toBe('short');
        expect(t.risk_ccy).toBeCloseTo(100 * (1 / 100 - 1 / 110), 12);
        expect(t.net_pnl_ccy).toBeCloseTo(100 * (1 / 70 - 1 / 100) - 0.002, 12);
        expect(t.r_multiple).toBeCloseTo((100 * (1 / 70 - 1 / 100) - 0.002) / (100 * (1 / 100 - 1 / 110)), 10);
        expect(t.r_multiple).toBeCloseTo(4.6923, 3);
        expect(t.net_pnl_usd).toBeCloseTo(t.net_pnl_ccy * 70, 10);        // BTC converts at the exit price
    });

    test('zero planned risk gives null with a reason, never 0', () => {
        const flatUid = 'S:100|E:100|T:130|1|2';
        const e = fill(1, `${flatUid}|entry`, 'buy', 100, 2, 0, 0, 2);
        const x = fill(3, `${flatUid}|target`, 'sell', 130, 2, 0, 60, 0, 'SIM-6');
        const {trades} = buildTradeLog({ledger: [e, x], requests: [entryRequest(0, flatUid, 2, 100)], spec: LINEAR});
        expect(trades[0].r_multiple).toBeNull();
        expect(trades[0].r_null_reason).toMatch(/zero/);
        expect(trades[0].net_pnl_ccy).toBeCloseTo(60, 10);
    });

    test('an entry fill with no recorded bracket has no R and says why', () => {
        const e = fill(1, 'S:90|E:100|T:130|1|2|entry', 'buy', 100, 2, 0, 0, 2);
        const x = fill(3, 'close_position', 'sell', 101, 2, 0, 2, 0, 'SIM-7');
        const {trades} = buildTradeLog({ledger: [e, x], requests: [], spec: LINEAR});
        expect(trades[0].uid).toBeNull();
        expect(trades[0].r_multiple).toBeNull();
        expect(trades[0].r_null_reason).toMatch(/no recorded bracket/);
    });

    test('an unreadable uid has no R', () => {
        const e = fill(1, 'weird|entry', 'buy', 100, 2, 0, 0, 2);
        const x = fill(3, 'weird|target', 'sell', 101, 2, 0, 2, 0, 'SIM-7');
        const {trades} = buildTradeLog({ledger: [e, x], requests: [entryRequest(0, 'weird', 2, 100)], spec: LINEAR});
        expect(trades[0].r_null_reason).toMatch(/unreadable/);
        expect(trades[0].r_multiple).toBeNull();
    });
});

describe('exit reasons', () => {
    const entry = fill(1, `${UID}|entry`, 'buy', 100, 2, 0, 0, 2);
    const requests = (extra = []) => [entryRequest(0, UID, 2, 100)].concat(extra);

    test('market flatten', () => {
        const x = fill(6, 'close_position', 'sell', 99, 2, 0, -2, 0, 'SIM-9');
        const {trades} = buildTradeLog({ledger: [entry, x], requests: requests(), spec: LINEAR});
        expect(trades[0].exit_reason).toBe('market_flatten');
        expect(trades[0].r_multiple).toBeCloseTo(-2 / 20, 10);
    });

    test('a stop moved to the planned entry is a breakeven stop; any other move is a trail stop', () => {
        const x = fill(6, `${UID}|stop`, 'sell', 100, 2, 0, 0, 0, 'SIM-2');
        const be = {time: at(4), method: 'editStopOrder', args: ['SIM-2', 2, 100]};
        const trail = {time: at(4), method: 'editStopOrder', args: ['SIM-2', 2, 110]};
        expect(buildTradeLog({ledger: [entry, x], requests: requests([be]), spec: LINEAR}).trades[0].exit_reason)
            .toBe('breakeven_stop');
        expect(buildTradeLog({ledger: [entry, x], requests: requests([trail]), spec: LINEAR}).trades[0].exit_reason)
            .toBe('trail_stop');
        // an edit after the exit does not count
        const late = {time: at(9), method: 'editStopOrder', args: ['SIM-2', 2, 110]};
        expect(buildTradeLog({ledger: [entry, x], requests: requests([late]), spec: LINEAR}).trades[0].exit_reason)
            .toBe('stop');
    });

    test('an exit label the log does not know is other', () => {
        const x = fill(6, 'manual', 'sell', 101, 2, 0, 2, 0, 'SIM-2');
        expect(buildTradeLog({ledger: [entry, x], requests: requests(), spec: LINEAR}).trades[0].exit_reason)
            .toBe('other');
    });

    test('a partial exit then the rest: one trade, exits averaged, exit time is the last', () => {
        // long 2 at 100; sell 1 at 110 (target leg shrunk), sell 1 at 90 (stop). gross = 10 - 10 = 0
        const x1 = fill(5, `${UID}|target`, 'sell', 110, 1, 0, 10, 1, 'SIM-3');
        const x2 = fill(7, `${UID}|stop`, 'sell', 90, 1, 0, -10, 0, 'SIM-2');
        const {trades} = buildTradeLog({ledger: [entry, x1, x2], requests: requests(), spec: LINEAR});
        expect(trades).toHaveLength(1);
        expect(trades[0].exit_price).toBeCloseTo(100, 10);          // (1*110 + 1*90) / 2
        expect(trades[0].exit_reason).toBe('stop');
        expect(trades[0].r_multiple).toBeCloseTo(0, 10);             // a real zero, not a null
        expect(trades[0].r_null_reason).toBeNull();
    });
});

describe('trades still open, unfilled brackets, odd ledgers', () => {
    const entry = fill(1, `${UID}|entry`, 'buy', 100, 2, 0.5, 0, 2);
    const requests = [entryRequest(0, UID, 2, 100)];

    test('open at the end of the run: marked at the last close with a pretend taker fee', () => {
        // mark 105 at the end: gross = 2 * 5 = 10; fees = 0.5 (entry) + 0.001 * 2 * 105 (pretend exit) = 0.71
        // net = 9.29; R = 9.29 / 20 = 0.4645
        const mark = {time: at(30), price: 105, takerFeeRate: 0.001};
        const {trades} = buildTradeLog({ledger: [entry], requests, spec: LINEAR, markToMarket: mark});
        expect(trades[0]).toMatchObject({open_at_end: true, exit_reason: 'end_of_run', exit_price: 105});
        expect(trades[0].fees_ccy).toBeCloseTo(0.71, 10);
        expect(trades[0].r_multiple).toBeCloseTo(0.4645, 10);
        expect(trades[0].fees_note).toMatch(/pretend/);
    });

    test('open at the end with no mark: kept, with no R and the reason', () => {
        const {trades} = buildTradeLog({ledger: [entry], requests, spec: LINEAR});
        expect(trades).toHaveLength(1);
        expect(trades[0]).toMatchObject({open_at_end: true, exit_price: null, r_multiple: null});
        expect(trades[0].r_null_reason).toMatch(/open at the end/);
    });

    test('an inverse trade open at the end pays the pretend fee as rate * amount / price', () => {
        const e = fill(1, `${SELL_UID}|entry`, 'sell', 100, 100, 0, 0, -100);
        const req = [sellRequest(0, 100, 100)];
        const {trades} = buildTradeLog({ledger: [e], requests: req, spec: INVERSE,
            markToMarket: {time: at(9), price: 80, takerFeeRate: 0.001}});
        expect(trades[0].fees_ccy).toBeCloseTo(0.001 * 100 / 80, 12);
        expect(trades[0].gross_pnl_ccy).toBeCloseTo(-100 * (1 / 100 - 1 / 80), 12);
    });

    test('an entry that never filled goes in the unfilled list with its reason', () => {
        const other = 'S:50|E:60|T:90|1|2';
        const cancelled = {time: at(20), method: 'cancelByLabel', args: [`${other}|entry`]};
        const dangling = 'S:20|E:30|T:60|1|2';
        const reqs = requests.concat([entryRequest(10, other, 2, 60), cancelled, entryRequest(40, dangling, 2, 30)]);
        const {trades, unfilled} = buildTradeLog({ledger: [entry], requests: reqs, spec: LINEAR,
            decisions: [{uid: other, time: at(9), zone: 'demand', timeframe: 15}]});
        expect(trades).toHaveLength(1);
        expect(unfilled.map(u => u.uid)).toEqual([other, dangling]);
        expect(unfilled[0].reason).toMatch(/cancelled/);
        expect(unfilled[0].zone).toBe('demand');
        expect(unfilled[1].reason).toMatch(/no fill and no cancel/);
    });

    test('the same uid placed twice: each fill matches the request it came after', () => {
        const x = fill(3, `${UID}|target`, 'sell', 130, 2, 0, 60, 0, 'SIM-3');
        const again = fill(30, `${UID}|entry`, 'buy', 100, 2, 0, 0, 2, 'SIM-8');
        const x2 = fill(33, `${UID}|stop`, 'sell', 90, 2, 0, -20, 0, 'SIM-9');
        const reqs = [entryRequest(0, UID, 2, 100), entryRequest(25, UID, 2, 100)];
        const {trades, unfilled} = buildTradeLog({ledger: [entry, x, again, x2], requests: reqs, spec: LINEAR});
        expect(trades.map(t => t.exit_reason)).toEqual(['target', 'stop']);
        expect(unfilled).toEqual([]);
    });

    test('a scale-in is one trade with an average entry; its planned risk uses the whole entered amount', () => {
        const add = fill(2, `${UID}|entry`, 'buy', 102, 2, 0, 0, 4, 'SIM-10');
        const x = fill(5, `${UID}|target`, 'sell', 130, 4, 0, 4 * (130 - 101), 0, 'SIM-3');
        const {trades} = buildTradeLog({ledger: [entry, add, x], requests, spec: LINEAR});
        expect(trades).toHaveLength(1);
        expect(trades[0].entry_amount).toBe(4);
        expect(trades[0].entry_price).toBeCloseTo(101, 10);
        expect(trades[0].risk_ccy).toBeCloseTo(40, 10);
    });

    test('a flip closes one trade, opens the next and is reported as an anomaly', () => {
        // long 2 at 100, then a sell of 5 at 110 closes 2 (P&L 20) and opens a short of 3
        const flip = fill(4, 'manual|entry', 'sell', 110, 5, 0.5, 20, -3, 'SIM-11');
        const cover = fill(8, 'close_position', 'buy', 108, 3, 0, 6, 0, 'SIM-12');
        const {trades, anomalies} = buildTradeLog({ledger: [entry, flip, cover], requests, spec: LINEAR});
        expect(trades.map(t => t.side)).toEqual(['long', 'short']);
        expect(trades[0].exit_reason).toBe('other');
        expect(trades[0].fees_ccy).toBeCloseTo(0.5 + 0.2, 10);         // 2/5 of the flip fee belongs to the long
        expect(trades[1].fees_ccy).toBeCloseTo(0.3, 10);
        // the flip fill is labelled `|entry`, so it also nets against the open position (#307)
        expect(anomalies.map(a => a.type)).toEqual(['netted_entry', 'position_flipped']);
    });

    test('funding booked while flat is reported, not dropped', () => {
        const {trades, anomalies} = buildTradeLog({ledger: [funding(0, 1)], requests: [], spec: LINEAR});
        expect(trades).toEqual([]);
        expect(anomalies).toEqual([{type: 'funding_without_position', time: at(0), amount: 1}]);
    });

    test('decision facts are attached when recorded and null when not', () => {
        const decision = {uid: UID, time: at(0), zone: 'demand', role: 'LTF', timeframe: 15, curve: 'EQUAL',
            trend: 'UP', oddsEnhancer: {freshness: 3, strength: 0, time: 2, profitZone: 3}, oddsEnhancerScore: 8};
        const x = fill(3, `${UID}|target`, 'sell', 130, 2, 0, 60, 0, 'SIM-3');
        const withFacts = buildTradeLog({ledger: [entry, x], requests, spec: LINEAR, decisions: [decision]}).trades[0];
        expect(withFacts).toMatchObject({decision_recorded: true, zone: 'demand', timeframe_role: 'LTF', timeframe: 15,
            curve: 'EQUAL', trend: 'UP', oe_freshness: 3, oe_strength: 0, oe_time: 2, oe_profit_zone: 3, oe_score: 8});
        const without = buildTradeLog({ledger: [entry, x], requests, spec: LINEAR}).trades[0];
        expect(without).toMatchObject({decision_recorded: false, zone: null, oe_score: null, curve: null});
    });

    test('zone features (V10) are columns after the old ones, and null when the decision has none', () => {
        const zoneFeatures = {fvgPresent: true, fvgSizeRatio: 1.5, orderBlock: false, sweep: true,
            legOutVolumeRatio: 2.5, baseVolumeRatio: 0.5, nested: null};
        const x = fill(3, `${UID}|target`, 'sell', 130, 2, 0, 60, 0, 'SIM-3');
        const log = (decision) => buildTradeLog({ledger: [entry, x], requests, spec: LINEAR,
            decisions: [decision]}).trades[0];
        expect(log({uid: UID, time: at(0), zoneFeatures})).toMatchObject({zf_fvg_present: true,
            zf_fvg_size_ratio: 1.5, zf_order_block: false, zf_sweep: true, zf_legout_volume_ratio: 2.5,
            zf_base_volume_ratio: 0.5, zf_nested: null});
        for (const decision of [{uid: UID, time: at(0)}, {uid: UID, time: at(0), zoneFeatures: null}]) {
            expect(log(decision)).toMatchObject({zf_fvg_present: null, zf_fvg_size_ratio: null,
                zf_order_block: null, zf_sweep: null, zf_legout_volume_ratio: null, zf_base_volume_ratio: null,
                zf_nested: null});
        }
        expect(CSV_COLUMNS.slice(-7)).toEqual(['zf_fvg_present', 'zf_fvg_size_ratio', 'zf_order_block', 'zf_sweep',
            'zf_legout_volume_ratio', 'zf_base_volume_ratio', 'zf_nested']);
        const row = toCsv([log({uid: UID, time: at(0), zoneFeatures})]).split('\n')[1];
        expect(row).toMatch(/,true,1\.5,false,true,2\.5,0\.5,$/);
    });
});

describe('excursions in R from the 1-minute bars', () => {
    // Long entry 100 at minute 1, exit 130 at minute 6 (inverse not needed: linear). Risk in price = 10.
    const entry = fill(1, `${UID}|entry`, 'buy', 100, 2, 0, 0, 2);
    const exit = fill(6, `${UID}|target`, 'sell', 130, 2, 0, 60, 0, 'SIM-3');
    const requests = [entryRequest(0, UID, 2, 100)];

    function bars(rows) {
        return {time: rows.map(r => at(r[0])), high: rows.map(r => r[1]), low: rows.map(r => r[2])};
    }

    test('MAE counts the entry bar and the exit bar; MFE only the bars between them', () => {
        // minute: 1 (entry bar) high 140 low 95; 2 high 112 low 98; 3 high 120 low 92; 4 high 118 low 101;
        //         6 (exit bar) high 150 low 60
        // MAE: lowest low over minutes 1..6 = 60 -> (60 - 100) / 10 = -4 R. That includes the exit bar's low,
        //      which may have come after the exit: MAE is an overstatement by design.
        // MFE: highest high over minutes 2..4 = 120 -> (120 - 100) / 10 = +2 R, but the exit price 130 is itself a
        //      price the trade reached, so MFE = max(2, (130 - 100) / 10) = 3 R. The 140 and 150 highs are not counted.
        const b = bars([[1, 140, 95], [2, 112, 98], [3, 120, 92], [4, 118, 101], [6, 150, 60]]);
        const t = buildTradeLog({ledger: [entry, exit], requests, spec: LINEAR, bars: b}).trades[0];
        expect(t.mae_r).toBeCloseTo(-4, 10);
        expect(t.mfe_r).toBeCloseTo(3, 10);
        expect(t.excursion_reason).toBeNull();
    });

    test('a short trade is mirrored: adverse is the highest high', () => {
        const e = fill(1, `${SELL_UID}|entry`, 'sell', 100, 2, 0, 0, -2);
        const x = fill(4, `${SELL_UID}|target`, 'buy', 70, 2, 0, 60, 0, 'SIM-5');
        const req = [sellRequest(0, 2, 100)];
        // risk in price 10; highs: minute 2 = 104, so MAE = -(104 - 100) / 10 = -0.4; lows: minute 2 = 90 -> +1 R,
        // exit 70 -> +3 R
        const b = bars([[1, 100, 99], [2, 104, 90], [3, 101, 95], [4, 100, 70]]);
        const t = buildTradeLog({ledger: [e, x], requests: req, spec: LINEAR, bars: b}).trades[0];
        expect(t.mae_r).toBeCloseTo(-0.4, 10);
        expect(t.mfe_r).toBeCloseTo(3, 10);
    });

    test('MAE and MFE are never positive and negative the wrong way round', () => {
        const b = bars([[1, 101, 100], [6, 131, 129]]);
        const t = buildTradeLog({ledger: [entry, exit], requests, spec: LINEAR, bars: b}).trades[0];
        expect(t.mae_r).toBeLessThanOrEqual(0);
        expect(t.mfe_r).toBeGreaterThanOrEqual(0);
    });

    test('missing bars, zero risk and a gap in the bars give null with a reason', () => {
        const none = buildTradeLog({ledger: [entry, exit], requests, spec: LINEAR}).trades[0];
        expect(none.mae_r).toBeNull();
        expect(none.excursion_reason).toMatch(/no 1-minute bars/);
        const empty = buildTradeLog({ledger: [entry, exit], requests, spec: LINEAR,
            bars: bars([[40, 100, 99]])}).trades[0];
        expect(empty.excursion_reason).toMatch(/no 1-minute bar between/);
        const flatUid = 'S:100|E:100|T:130|1|2';
        const e = fill(1, `${flatUid}|entry`, 'buy', 100, 2, 0, 0, 2);
        const x = fill(6, `${flatUid}|target`, 'sell', 130, 2, 0, 60, 0, 'SIM-3');
        const zero = buildTradeLog({ledger: [e, x], requests: [entryRequest(0, flatUid, 2, 100)], spec: LINEAR,
            bars: bars([[1, 101, 100]])}).trades[0];
        expect(zero.excursion_reason).toMatch(/no planned risk/);
    });

    test('an open trade has no excursion', () => {
        const t = buildTradeLog({ledger: [entry], requests, spec: LINEAR, bars: bars([[1, 101, 99]])}).trades[0];
        expect(t.excursion_reason).toMatch(/no exit/);
    });
});

describe('CSV', () => {
    test('one header, one line per trade, nulls empty, quotes escaped', () => {
        const entry = fill(1, `${UID}|entry`, 'buy', 100, 2, 0, 0, 2);
        const exit = fill(6, `${UID}|target`, 'sell', 130, 2, 0, 60, 0, 'SIM-3');
        const {trades} = buildTradeLog({ledger: [entry, exit], requests: [entryRequest(0, UID, 2, 100)],
            spec: LINEAR});
        const lines = toCsv(trades).trimEnd().split('\n');
        expect(lines).toHaveLength(2);
        expect(lines[0].split(',')).toEqual(CSV_COLUMNS.slice());
        const tricky = Object.assign({}, trades[0], {r_null_reason: 'say "hi", then\nleave', zone: null});
        const text = toCsv([tricky]);
        expect(text).toContain('"say ""hi"", then\nleave"');
        expect(toCsv([])).toBe(CSV_COLUMNS.join(',') + '\n');
    });
});
