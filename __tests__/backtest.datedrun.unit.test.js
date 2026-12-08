/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The dated-futures connector and broker (issue #410, #432): the engine's prices are the adjusted series cut to ticks,
 * the broker's are the held contract's own. Synthetic series, driven bar by bar; no engine, no files, no network.
 */

const {backAdjust} = require('../src/backtest/backadjust');
const {rollCost, BTC_DATED} = require('../src/backtest/datedfutures');
const {buildTradeLog} = require('../src/backtest/tradelog');
const datedRun = require('../src/backtest/datedrun');

const {DatedConnector, DatedRunError, alignToTicks, datedRunSpec, offsetAtFrom, summarise} = datedRun;

const MIN = 60000;
const T0 = Date.UTC(2024, 0, 10, 0, 0);
const ROLL_BAR = 6;
const ROLL_AT = T0 + ROLL_BAR * MIN;
const OLD = 'BTC-29MAR24';
const NEW = 'BTC-28JUN24';
const I = 'BTC-DATED';

/** A flat contract: every bar opens and closes at `level`, 5 each way for the high and the low. */
function flat(level, n = 12, edit = () => ({})) {
    const bars = [];
    for (let i = 0; i < n; i++) {
        bars.push(Object.assign({time: T0 + i * MIN, open: level, high: level + 5, low: level - 5, close: level,
            volume: 1}, edit(i)));
    }
    return {
        length: n, time: Float64Array.from(bars.map(b => b.time)), open: Float64Array.from(bars.map(b => b.open)),
        high: Float64Array.from(bars.map(b => b.high)), low: Float64Array.from(bars.map(b => b.low)),
        close: Float64Array.from(bars.map(b => b.close)), volume: Float64Array.from(bars.map(b => b.volume)),
    };
}

/**
 * The old contract at 1000 and the new one 12.5 higher, with a reference close of 1013.7 on the last minute before the
 * roll: a gap of -13.7 that the run cuts to -12.5. Adjusted, both contracts read 1000. `later` edits the bars at or
 * after the roll (both contracts).
 */
function series({later = () => ({}), oldLevel = 1000, newLevel = 1012.5, bars = 12, ref = 1013.7} = {}) {
    const edit = (isNew) => (i) => (i === ROLL_BAR - 1 && isNew ? {close: ref, high: Math.max(ref, newLevel + 5)} :
        (i >= ROLL_BAR ? later(i, isNew) : {}));
    const adjusted = backAdjust({
        bars: {[OLD]: flat(oldLevel, bars, edit(false)), [NEW]: flat(newLevel, bars, edit(true))},
        rolls: [{atMs: ROLL_AT, from: OLD, to: NEW}], initial: OLD,
    });
    return alignToTicks(adjusted, BTC_DATED.tickSize);
}

function connector(s, broker = {}) {
    return new DatedConnector({instrument: I, instrumentSpec: datedRunSpec(), timeframes: [15], replayFrom: T0,
        series: s, broker: Object.assign({depositBTC: 1, fillRule: 'trade_through', slippageTicks: 2}, broker)});
}

/** One 1-minute step in the runner's order: process, deliver, close the bar, fire the callbacks, deliver. */
async function step(c, i) {
    const bar = c.barAt(i);
    c.processBar(bar);
    await c.deliverOrderUpdates();
    await c.fireClosedBars(c.closeBar(bar));
    await c.deliverOrderUpdates();
}

const ledgerOf = (c) => c.broker.getLedger();
const fillsOf = (c) => ledgerOf(c).filter(e => e.type === 'fill');

describe('the series cut to ticks', () => {
    const s = series();

    test('prices are raw plus a whole number of ticks, within half a tick of the back-adjusted series', () => {
        expect(s.tick).toBe(2.5);
        for (let i = 0; i < s.length; i++) {
            expect(Math.abs(s.tickOffset[i] % 2.5)).toBe(0);
            expect(Math.abs(s.tickOffset[i] - s.offset[i])).toBeLessThanOrEqual(1.25);
            expect(s.close[i]).toBe(s.rawClose[i] + s.tickOffset[i]);
            expect(s.high[i]).toBe(s.rawHigh[i] + s.tickOffset[i]);
        }
        expect(s.offset[ROLL_BAR]).toBeCloseTo(-13.7, 9);
        expect(s.tickOffset[ROLL_BAR]).toBe(-12.5);
        expect(Object.is(s.tickOffset[0], 0)).toBe(true);
    });

    test('the roll carries its cut gap and the offset after it; the raw columns are untouched', () => {
        expect(s.rolls).toHaveLength(1);
        expect(s.rolls[0]).toMatchObject({tickGap: -12.5, tickOffsetAfter: -12.5, fromPrice: 1000, toPrice: 1013.7});
        expect(s.rawOpen[ROLL_BAR]).toBe(1012.5);
        expect(s.rawOpen[ROLL_BAR - 1]).toBe(1000);
    });

    test('an adjusted price on the grid stays on the grid, so an engine rounding is exact in both spaces', () => {
        expect(s.open[ROLL_BAR] % 2.5).toBe(0);
        expect(s.low[ROLL_BAR]).toBe(995);
    });
});

describe('the engine\'s prices and the broker\'s', () => {
    test('an order goes to the broker at its raw price and comes back at the engine\'s', async () => {
        const c = connector(series());
        for (let i = 0; i < ROLL_BAR; i++) await step(c, i);
        await c.placeOrder(I, 'buy_limit', 100, 987.5, 'a|entry');
        expect(c.requests[0].args.slice(0, 4)).toEqual([I, 'buy_limit', 100, 987.5]);
        await step(c, ROLL_BAR);
        // After the roll the offset is -12.5: the order moved to 1000 on the new contract, the engine still sees 987.5
        const raw = c.broker._orders.get('SIM-1');
        expect(raw.price).toBe(1000);
        const open = (await c.getOpenOrders(I)).result;
        expect(open.map(o => o.price)).toEqual([987.5]);
        await c.placeOrder(I, 'buy_limit', 100, 990, 'b|entry');
        expect(c.requests[1].args[3]).toBe(1002.5);
        expect(c.toFillPrice(990)).toBe(1002.5);
    });

    test('a price off the raw grid is refused by the broker, never rounded (#432)', async () => {
        const c = connector(series());
        for (let i = 0; i <= ROLL_BAR; i++) await step(c, i);
        await expect(c.placeOrder(I, 'buy_limit', 100, 990.1, 'x|entry')).rejects.toThrow(/multiple of tick 2.5/);
        expect(c.requests[0].args[3]).toBeCloseTo(1002.6, 9);
        expect(c.rejections).toHaveLength(1);
        await expect(c.editStopOrder('SIM-9', 100, 990)).resolves.toBe(false);
    });

    test('a fill reaches the engine at the engine\'s price, and the position average too', async () => {
        const c = connector(series());
        const seen = [];
        await c.subscribeOrderUpdates(I, (orders) => seen.push(...orders));
        for (let i = 0; i < ROLL_BAR; i++) await step(c, i);
        await c.placeOrder(I, 'buy_limit', 100, 997.5, 'a|entry');
        await step(c, ROLL_BAR);
        // The roll bar: the order sits at 1010 raw (997.5 + 12.5) and the bar's low is 1007.5, so it trades through
        const filled = seen.filter(o => o.order_state === 'filled');
        expect(filled).toHaveLength(1);
        expect(filled[0].average_price).toBe(997.5);
        expect(c.broker.getPositionFor(I).average_price).toBe(1010);
        expect(c.getPosition().average_price).toBe(997.5);
        expect(c.getPosition().size).toBe(100);
    });

    test('the account is marked at the held contract\'s price, not the adjusted one', async () => {
        const c = connector(series());
        await step(c, 0);
        await c.placeOrder(I, 'buy_market', 100, 0, 'a|entry');
        for (let i = 1; i <= ROLL_BAR; i++) await step(c, i);
        const p = c.broker.getPositionFor(I);
        const expected = c.broker.getEquityBTC() + 100 * (1 / p.average_price - 1 / 1012.5);
        expect(c.getAccountTotalBTC()).toBeCloseTo(expected, 12);
        expect(c.getPosition().floating_profit_loss).toBeCloseTo(100 * (1 / p.average_price - 1 / 1012.5), 12);
        expect(c.getCurrentPriceStored(I)).toBe(1000);
    });

    test('a bad series, a bar outside it and a change of contract with no roll are refused', async () => {
        expect(() => new DatedConnector({instrument: I, instrumentSpec: datedRunSpec(), timeframes: [15],
            replayFrom: T0, series: {}})).toThrow(expect.objectContaining({code: 'NO_SERIES'}));
        const c = connector(series());
        c.barAt(0);
        expect(() => c.processBar({time: T0 + 10})).toThrow(expect.objectContaining({code: 'BAD_BAR'}));
        const lost = series();
        lost.rolls = [];
        const d = connector(lost);
        for (let i = 0; i < ROLL_BAR; i++) await step(d, i);
        expect(() => d.processBar(d.barAt(ROLL_BAR))).toThrow(expect.objectContaining({code: 'NO_ROLL'}));
        expect(DatedRunError.name).toBe('DatedRunError');
    });
});

describe('a roll with a position', () => {
    /** Open a position at bar 1, rest a stop and a target, run through the roll bar. */
    async function longAcrossRoll({side = 'buy', later} = {}) {
        const c = connector(series({later}));
        await step(c, 0);
        await c.placeOrder(I, `${side}_market`, 100, 0, 'a|entry');
        await step(c, 1);
        const long = side === 'buy';
        await c.placeOrder(I, long ? 'sell_stop_market' : 'buy_stop_market', 100, long ? 990 : 1010, 'a|stop', true);
        await c.placeOrder(I, long ? 'sell_limit' : 'buy_limit', 100, long ? 1015 : 985, 'a|target', true);
        for (let i = 2; i <= ROLL_BAR; i++) await step(c, i);
        return c;
    }

    test('a long is closed on the old contract and opened on the new at the reference prices', async () => {
        const c = await longAcrossRoll();
        const fills = fillsOf(c).filter(f => f.roll);
        expect(fills.map(f => f.label)).toEqual([`roll:${OLD}>${NEW}|rollclose`, `roll:${OLD}>${NEW}|rollopen`]);
        const cost = rollCost({size: 100, oldPrice: 1000, newPrice: 1013.7, slippageTicks: 2});
        // Two taker fills, each two ticks (5 USD) against the trader, at the closes of the last common minute
        expect(fills.map(f => [f.direction, f.price, f.liquidity])).toEqual([['sell', 995, 'taker'],
            ['buy', 1018.7, 'taker']]);
        expect(fills[0].fee + fills[1].fee).toBeCloseTo(cost.fee, 15);
        const entry = 1005;
        // The slippage of the close leg is the gap between closing at the reference price and at the filled one
        expect(100 * (1 / entry - 1 / 1000) - fills[0].realized_pnl).toBeCloseTo(cost.legs[0].slippage, 15);
        expect(fills[0].realized_pnl).toBeCloseTo(100 * (1 / entry - 1 / 995), 15);
        expect(fills[1].realized_pnl).toBe(0);
        expect(fills.map(f => f.position)).toEqual([0, 100]);
        expect(fills.map(f => f.contract)).toEqual([OLD, NEW]);
        expect(c.broker.getPositionFor(I)).toMatchObject({size: 100, average_price: 1018.7});
    });

    test('what the roll cost is booked once, and the log says so', async () => {
        const c = await longAcrossRoll();
        const cost = rollCost({size: 100, oldPrice: 1000, newPrice: 1013.7, slippageTicks: 2});
        expect(c.rollLog).toHaveLength(1);
        expect(c.rollLog[0]).toMatchObject({from: OLD, to: NEW, effective_ms: ROLL_AT, at_ms: ROLL_AT,
            from_price: 1000, to_price: 1013.7, tick_gap: -12.5, offset_after: -12.5});
        expect(c.rollLog[0].booked).toMatchObject({size: 100, fee: cost.fee, slippage: cost.slippage,
            cost: cost.cost});
        const dated = summarise(c);
        expect(dated).toMatchObject({instrument: I, rolls_booked: 1, rolls_before_replay: 0, offset_at_replay_start: 0,
            contracts: [OLD, NEW]});
        expect(dated.roll_cost_btc).toBeCloseTo(cost.cost, 15);
        expect(dated.rolls[0]).toMatchObject({position: 100, from: OLD, to: NEW, effective_ms: ROLL_AT});
        // No funding on a dated future, however long the position is held
        expect(ledgerOf(c).some(e => e.type === 'funding')).toBe(false);
        expect(c.broker.getAccount().funding_btc).toBe(0);
    });

    test('resting orders keep their prices in the engine\'s space and move to the new contract', async () => {
        const c = await longAcrossRoll();
        const orders = [...c.broker._orders.values()].filter(o => ['untriggered', 'open'].includes(o.order_state));
        const stop = orders.find(o => o.label === 'a|stop');
        const target = orders.find(o => o.label === 'a|target');
        expect([stop.stop_price, target.price]).toEqual([1002.5, 1027.5]);
        const open = (await c.getOpenOrders(I)).result;
        expect(open.map(o => o.stop_price || o.price).sort()).toEqual([1015, 990]);
    });

    test('a short rolls the same way, the other way round', async () => {
        const c = await longAcrossRoll({side: 'sell'});
        const fills = fillsOf(c).filter(f => f.roll);
        expect(fills.map(f => [f.direction, f.price])).toEqual([['buy', 1005], ['sell', 1008.7]]);
        expect(fills.map(f => f.position)).toEqual([0, -100]);
        const cost = rollCost({size: -100, oldPrice: 1000, newPrice: 1013.7, slippageTicks: 2});
        expect(fills[0].fee + fills[1].fee).toBeCloseTo(cost.fee, 15);
        expect(c.rollLog[0].booked.size).toBe(-100);
    });

    test('the roll cost follows the broker\'s taker fee and slippage settings', async () => {
        const c = connector(series(), {takerFee: 0.001, slippageTicks: 0});
        await step(c, 0);
        await c.placeOrder(I, 'buy_market', 100, 0, 'a|entry');
        for (let i = 1; i <= ROLL_BAR; i++) await step(c, i);
        const fills = fillsOf(c).filter(f => f.roll);
        expect(fills.map(f => f.price)).toEqual([1000, 1013.7]);
        expect(fills[0].fee).toBeCloseTo(0.001 * 100 / 1000, 15);
    });

    test('flat at the roll: nothing is booked, only the offset and the resting orders move', async () => {
        const c = connector(series());
        for (let i = 0; i < ROLL_BAR; i++) await step(c, i);
        await c.placeOrder(I, 'buy_limit', 100, 980, 'a|entry');
        await step(c, ROLL_BAR);
        expect(fillsOf(c)).toEqual([]);
        expect(c.rollLog[0].booked).toBeNull();
        expect(summarise(c)).toMatchObject({rolls_booked: 0, roll_cost_btc: 0});
        expect(c.broker._orders.get('SIM-1').price).toBe(992.5);
    });

    test('a gap that is under half a tick cuts to no shift at all: the resting orders stay where they are', async () => {
        const c = connector(series({newLevel: 1001, ref: 1001}));
        for (let i = 0; i < ROLL_BAR; i++) await step(c, i);
        await c.placeOrder(I, 'buy_limit', 100, 980, 'a|entry');
        await step(c, ROLL_BAR);
        expect(c.rollLog[0]).toMatchObject({tick_gap: 0, offset_after: 0});
        expect(c.broker._orders.get('SIM-1').price).toBe(980);
        expect(c.broker.shiftResting(I, 0)).toBe(0);
    });

    test('a bar handed over without its barAt call is found by its time', async () => {
        const c = connector(series());
        await step(c, 0);
        c.processBar({time: T0 + 3 * MIN});
        expect(c.broker.getLedger().length).toBe(1);
        expect(c._indexOf({time: T0 + 4 * MIN})).toBe(4);
    });

    test('the roll uses only bars before it: changing every later bar changes none of its fills', async () => {
        const a = await longAcrossRoll();
        const b = await longAcrossRoll({later: (i, isNew) => ({high: (isNew ? 1012.5 : 1000) + 20 + i,
            low: (isNew ? 1012.5 : 1000) - 1, close: (isNew ? 1012.5 : 1000) + 2})});
        const roll = (c) => fillsOf(c).filter(f => f.roll).map(f => [f.price, f.amount, f.fee, f.realized_pnl]);
        expect(roll(b)).toEqual(roll(a));
        expect(b.rollLog[0].booked.cost).toBe(a.rollLog[0].booked.cost);
    });

    test('a roll before the first replayed bar is only an offset', () => {
        const s = series();
        const c = new DatedConnector({instrument: I, instrumentSpec: datedRunSpec(), timeframes: [15],
            replayFrom: ROLL_AT + 2 * MIN, series: s, broker: {depositBTC: 1}});
        expect(c.offsetAtStart).toBe(-12.5);
        expect(c.rollLog).toEqual([]);
        expect(summarise(c)).toMatchObject({rolls_before_replay: 1, rolls: [], offset_at_replay_start: -12.5});
    });
});

describe('the offset at a time', () => {
    test('a roll counts from the first bar of the new contract, strictly after the minute before it', () => {
        const at = offsetAtFrom({offset_at_replay_start: -5, rolls: [{effective_ms: 100, offset_after: -12.5},
            {effective_ms: 50, offset_after: -7.5}]});
        expect([at(10), at(50), at(51), at(100), at(101)]).toEqual([-5, -5, -7.5, -7.5, -12.5]);
    });
});

describe('a trade that spans a roll', () => {
    const spec = {inverse: true, settlementCurrency: 'BTC'};
    const uid = 'S:497.5|E:505|T:535|1';
    const row = (extra) => Object.assign({type: 'fill', order_id: 'x', liquidity: 'taker', currency: 'BTC'}, extra);

    function ledger({roll = true} = {}) {
        const rows = [
            row({time: 100, label: `${uid}|entry`, direction: 'buy', price: 517.5, amount: 100, fee: 0.001,
                realized_pnl: 0, position: 100, equity: 0.999}),
        ];
        if (roll) {
            rows.push(row({time: 200, label: 'roll:A>B|rollclose', direction: 'sell', price: 520, amount: 100,
                fee: 0.002, realized_pnl: 0.01, position: 0, equity: 1.007, roll: true}),
            row({time: 200, label: 'roll:A>B|rollopen', direction: 'buy', price: 530, amount: 100, fee: 0.003,
                realized_pnl: 0, position: 100, equity: 1.004, roll: true}));
        }
        rows.push(row({time: 300, label: `${uid}|target`, direction: 'sell', price: 547.5, amount: 100, fee: 0.004,
            realized_pnl: 0.02, position: 0, equity: 1.02}));
        return rows;
    }
    const requests = [{time: 60, method: 'placeOrder',
        args: [I, 'buy_limit', 100, 517.5, `${uid}|entry`, false]}];

    test('is one trade: the roll fills are neither an exit nor an entry, and their P&L and fees count', () => {
        const log = buildTradeLog({ledger: ledger(), requests, spec, offsetAt: () => -12.5});
        expect(log.trades).toHaveLength(1);
        const t = log.trades[0];
        expect(t.exit_reason).toBe('target');
        expect(t.entry_amount).toBe(100);
        expect(t.fees_ccy).toBeCloseTo(0.001 + 0.002 + 0.003 + 0.004, 15);
        expect(t.net_pnl_ccy).toBeCloseTo(0.01 + 0.02 - 0.01, 15);
        expect(log.anomalies).toEqual([]);
    });

    test('its planned prices are the contract\'s: the engine\'s uid prices less the offset', () => {
        const withOffset = buildTradeLog({ledger: ledger(), requests, spec, offsetAt: () => -12.5}).trades[0];
        expect([withOffset.planned_entry, withOffset.planned_stop, withOffset.planned_target])
            .toEqual([517.5, 510, 547.5]);
        expect(withOffset.risk_ccy).toBeCloseTo(100 * (1 / 510 - 1 / 517.5), 15);
        const without = buildTradeLog({ledger: ledger(), requests, spec}).trades[0];
        expect(without.planned_entry).toBe(505);
    });

    test('a roll row with no open trade is an anomaly, not a crash', () => {
        const rows = ledger({roll: true}).filter(e => e.roll);
        const log = buildTradeLog({ledger: rows, requests: [], spec});
        expect(log.anomalies).toEqual([expect.objectContaining({type: 'roll_without_position'}),
            expect.objectContaining({type: 'roll_without_position'})]);
    });
});

describe('the spec and the holdout check', () => {
    test('the continuous instrument carries a dated BTC contract\'s tick, size and fees', () => {
        expect(datedRun.datedRunSpec()).toMatchObject({name: 'BTC-DATED', inverse: true, tickSize: 2.5,
            contractSize: 10, takerFee: 0.00035, makerFee: 0.00015, settlementCurrency: 'BTC'});
    });

    test('a range that touches the holdout is refused with the real holdout config', () => {
        expect(() => datedRun.assertResearchRange(Date.UTC(2025, 10, 30), Date.UTC(2025, 11, 2)))
            .toThrow(expect.objectContaining({name: 'HoldoutError'}));
        expect(() => datedRun.assertResearchRange(Date.UTC(2025, 10, 1), Date.UTC(2025, 11, 1))).not.toThrow();
    });
});
