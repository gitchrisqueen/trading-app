/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * A trade that spans a roll (issue #469), on the BTC dated path (inverse, settled in BTC) and the CME futures path
 * (linear, settled in USD): the risk of a resting entry, the exit reason of a stop the engine edits after the roll,
 * and the trade's excursions. Synthetic series driven bar by bar through the run's own connectors; no engine, no files,
 * no network.
 */

const {backAdjust} = require('../src/backtest/backadjust');
const {buildTradeLog} = require('../src/backtest/tradelog');
const datedRun = require('../src/backtest/datedrun');
const futuresRun = require('../src/backtest/futuresrun');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');

const MIN = 60000;
const T0 = Date.UTC(2024, 0, 10, 0, 0);
const ROLL_BAR = 6;
const ROLL_AT = T0 + ROLL_BAR * MIN;
const N = 12;

/** Bars of one contract at `level`, `wick` each way; `edit(i)` changes bar i. */
function bars(level, wick, edit = () => ({})) {
    const rows = [];
    for (let i = 0; i < N; i++) {
        rows.push(Object.assign({time: T0 + i * MIN, open: level, high: level + wick, low: level - wick,
            close: level, volume: 1}, edit(i)));
    }
    const col = (k) => Float64Array.from(rows.map((b) => b[k]));
    return {store: {length: N, time: col('time'), open: col('open'), high: col('high'), low: col('low'),
        close: col('close'), volume: col('volume')}, rows};
}

/**
 * The two paths. Each holds the old and the new contract's level (the engine reads `level` throughout), the tick, the
 * offset change at the roll, a planned bracket in the engine's prices, and how the connector is built.
 */
const PATHS = {
    'BTC dated': {
        level: 1000, newLevel: 1012.5, wick: 5, tick: 2.5, offset: -12.5, plan: {stop: 990, entry: 1000, target: 1030},
        instrument: 'BTC-DATED', inverse: true, amount: 1000, contracts: ['BTC-29MAR24', 'BTC-28JUN24'],
        series(edit) {
            const [OLD, NEW] = this.contracts;
            // The new contract's reference close on the minute before the roll: a gap of -12.5 (whole ticks)
            const ref = (i) => (i === ROLL_BAR - 1 ? {close: this.newLevel} : {});
            return datedRun.alignToTicks(backAdjust({bars: {[OLD]: bars(this.level, this.wick, edit(false)).store,
                [NEW]: bars(this.newLevel, this.wick, (i) => Object.assign(ref(i), edit(true)(i))).store},
            rolls: [{atMs: ROLL_AT, from: OLD, to: NEW}], initial: OLD}), this.tick);
        },
        connector(s) {
            return new datedRun.DatedConnector({instrument: this.instrument, instrumentSpec: datedRun.datedRunSpec(),
                timeframes: [15], replayFrom: T0, series: s, broker: {depositBTC: 1, fillRule: 'trade_through',
                    slippageTicks: 2}});
        },
        summarise: (c) => datedRun.summarise(c),
        spec: {inverse: true, settlementCurrency: 'BTC'},
    },
    'CME futures (ES)': {
        level: 4000, newLevel: 4010, wick: 1, tick: 0.25, offset: -10, plan: {stop: 3990, entry: 4000, target: 4030},
        instrument: 'ES-DATED', inverse: false, amount: 500, contracts: ['ESH4', 'ESM4'],
        series(edit) {
            const [OLD, NEW] = this.contracts;
            const old = bars(this.level, this.wick, edit(false));
            const neu = bars(this.newLevel, this.wick, edit(true));
            const s = datedRun.alignToTicks(backAdjust({bars: {[OLD]: old.store, [NEW]: neu.store},
                rolls: [{atMs: ROLL_AT, from: OLD, to: NEW}], initial: OLD}), this.tick);
            s.rollOpens = futuresRun.rollOpens(s, {[OLD]: old.rows, [NEW]: neu.rows});
            return s;
        },
        connector(s) {
            return new futuresRun.FuturesConnector({instrument: this.instrument,
                instrumentSpec: futuresRun.runSpec('ES'), timeframes: [15], replayFrom: T0, series: s,
                venue: HistoricalDataConnector.VENUES.cme,
                broker: {deposits: {USD: 1000000}, fillRule: 'trade_through', slippageTicks: 2, feePerSideUsd: 2.30,
                    root: 'ES'}});
        },
        summarise: (c) => futuresRun.summarise(c),
        spec: {inverse: false, settlementCurrency: 'USD'},
    },
};

async function step(c, i) {
    const bar = c.barAt(i);
    c.processBar(bar);
    await c.deliverOrderUpdates();
    await c.fireClosedBars(c.closeBar(bar));
    await c.deliverOrderUpdates();
}

const uidOf = (p) => `S:${p.plan.stop}|E:${p.plan.entry}|T:${p.plan.target}|1`;

describe.each(Object.keys(PATHS))('%s: a trade that spans a roll', (name) => {
    const p = PATHS[name];
    // The new contract trades down through the stop at bar 9: low 2 x the plan's risk under the level
    const risk = p.plan.entry - p.plan.stop;
    const drop = (isNew) => (i) => (isNew && i === 9 ? {low: (isNew ? p.newLevel : p.level) - 2 * risk} : {});

    /** A long filled at bar 1, its stop at the plan, the roll at bar 6, the stop edited to `editTo` at bar 7. */
    async function longAcrossRoll(editTo) {
        const s = p.series(drop);
        const c = p.connector(s);
        const uid = uidOf(p);
        await step(c, 0);
        await c.placeOrder(p.instrument, 'buy_market', p.amount, 0, `${uid}|entry`);
        await step(c, 1);
        await c.placeOrder(p.instrument, 'sell_stop_market', p.amount, p.plan.stop, `${uid}|stop`, true);
        for (let i = 2; i <= 7; i++) await step(c, i);
        const stop = (await c.getOpenOrders(p.instrument)).result.find((o) => o.label === `${uid}|stop`);
        // The engine's prices are the adjusted series: the resting stop still reads the plan in its space
        expect(stop.stop_price).toBe(p.plan.stop);
        if (editTo !== undefined) expect(await c.editStopOrder(stop.order_id, p.amount, editTo)).toBe(true);
        for (let i = 8; i < N; i++) await step(c, i);
        const log = buildTradeLog({ledger: c.broker.getLedger(), requests: c.requests, spec: p.spec,
            bars: datedRun.rawStore(s), offsetAt: datedRun.offsetAtFrom(p.summarise(c))});
        return {c, log, trade: log.trades[0]};
    }

    test('the roll is booked inside the trade, and the trade ends at its stop', async () => {
        const {c, log, trade} = await longAcrossRoll();
        expect(c.rollLog).toHaveLength(1);
        expect(c.rollLog[0].tick_gap).toBe(p.offset);
        expect(log.trades).toHaveLength(1);
        expect(trade.exit_reason).toBe('stop');
    });

    test('a stop edited after the roll to its planned price is a stop, not a trail', async () => {
        const {c, trade} = await longAcrossRoll(p.plan.stop);
        const edit = c.requests.find((r) => r.method === 'editStopOrder');
        // Sent at the new contract's price, the plan less the new offset, and recorded with that offset
        expect(edit.args[2]).toBe(p.plan.stop - p.offset);
        expect(edit.offset).toBe(p.offset);
        expect(trade.planned_stop).toBe(p.plan.stop);
        expect(trade.exit_reason).toBe('stop');
    });

    test('an edit after the roll to the planned entry is a breakeven stop; anywhere else is a trail', async () => {
        expect((await longAcrossRoll(p.plan.entry)).trade.exit_reason).toBe('breakeven_stop');
        expect((await longAcrossRoll(p.plan.stop + p.tick)).trade.exit_reason).toBe('trail_stop');
    });

    test('a run written before the requests held their offset still reads the edit at the time\'s offset', async () => {
        const {c} = await longAcrossRoll(p.plan.stop);
        const requests = c.requests.map(({offset, ...rest}) => rest);
        const log = buildTradeLog({ledger: c.broker.getLedger(), requests, spec: p.spec,
            offsetAt: datedRun.offsetAtFrom(p.summarise(c))});
        expect(log.trades[0].exit_reason).toBe('stop');
    });

    test('the excursions are in one contract\'s prices: the new contract\'s level is not a gain', async () => {
        const {c, trade} = await longAcrossRoll();
        const fills = c.broker.getLedger().filter((e) => e.type === 'fill' && !e.roll);
        const entry = fills[0].price;
        const exit = fills[1].price - p.offset;           // the stop's fill, in the old contract's prices
        // Best: no bar between entry and exit reads above the level + wick in the engine's space
        expect(trade.mfe_r).toBeCloseTo(Math.max(0, p.level + p.wick - entry) / risk, 9);
        // Worst: the drop bar's low, 2 x risk under the level, or the exit fill if that is lower
        expect(trade.mae_r).toBeCloseTo(Math.min(p.level - 2 * risk, exit) / risk - entry / risk, 9);
        // Read in the raw prices, the new contract's high would have counted as a gain of |offset| + wick
        expect(trade.mfe_r).toBeLessThan((p.newLevel + p.wick - entry) / risk);
    });

    test('a resting entry keeps its planned risk across the roll', async () => {
        const s = p.series(() => () => ({}));
        const c = p.connector(s);
        const uid = `S:${p.plan.stop - 20 * p.tick}|E:${p.plan.entry - 20 * p.tick}|T:${p.plan.target}|2`;
        const plan = {entry: p.plan.entry - 20 * p.tick, stop: p.plan.stop - 20 * p.tick};
        await step(c, 0);
        await c.placeOrder(p.instrument, 'buy_limit', p.amount, plan.entry, `${uid}|entry`);
        for (let i = 1; i <= ROLL_BAR; i++) await step(c, i);
        const order = (await c.getOpenOrders(p.instrument)).result.find((o) => o.label === `${uid}|entry`);
        expect(order.price).toBe(plan.entry);
        const raw = (x, off) => x - off;
        const riskAt = (amount, off) => (p.inverse ?
            amount * Math.abs(1 / raw(plan.entry, off) - 1 / raw(plan.stop, off)) :
            amount * Math.abs(plan.entry - plan.stop));
        const before = riskAt(p.amount, 0);
        const after = riskAt(order.amount, p.offset);
        const contract = c.broker.getInstrumentSpec(p.instrument).contractSize;
        if (p.inverse) {
            // Resized to the plan, rounded down to whole contracts: within one contract's risk of it, never above
            expect(order.amount).not.toBe(p.amount);
            expect(after).toBeLessThanOrEqual(before + 1e-15);
            expect(before - after).toBeLessThan(riskAt(contract, p.offset));
            expect(c.rollLog[0].entries_resized).toEqual([{label: `${uid}|entry`, from: p.amount, to: order.amount}]);
            expect(p.summarise(c).rolls[0].entries_resized).toEqual(c.rollLog[0].entries_resized);
            // Left as it was, the risk would have moved by about twice the gap over the price
            expect(Math.abs(riskAt(p.amount, p.offset) / before - 1)).toBeGreaterThan(0.02);
        } else {
            // Linear: a shift keeps amount x distance, so nothing is resized
            expect(order.amount).toBe(p.amount);
            expect(after).toBe(before);
            expect(c.rollLog[0].entries_resized).toEqual([]);
        }
    });

    test('a resting entry filled after the roll: risk and R are read on the contract it filled on', async () => {
        const plan = {entry: p.plan.entry - 20 * p.tick, stop: p.plan.stop - 20 * p.tick};
        const uid = `S:${plan.stop}|E:${plan.entry}|T:${p.plan.target}|7`;
        // The new contract trades through the entry at bar 8 and through the stop at bar 10 (raw = engine - offset)
        const lows = {8: plan.entry - p.tick - p.offset, 10: plan.stop - p.tick - p.offset};
        const s = p.series((isNew) => (i) => (isNew && lows[i] !== undefined ? {low: lows[i]} : {}));
        const c = p.connector(s);
        await step(c, 0);
        await c.placeOrder(p.instrument, 'buy_limit', p.amount, plan.entry, `${uid}|entry`);
        for (let i = 1; i <= 8; i++) await step(c, i);
        const amount = c.broker.getPositionFor(p.instrument).size;
        expect(amount).toBeGreaterThan(0);
        await c.placeOrder(p.instrument, 'sell_stop_market', amount, plan.stop, `${uid}|stop`, true);
        for (let i = 9; i < N; i++) await step(c, i);
        const trade = buildTradeLog({ledger: c.broker.getLedger(), requests: c.requests, spec: p.spec,
            bars: datedRun.rawStore(s), offsetAt: datedRun.offsetAtFrom(p.summarise(c))}).trades[0];
        // The planned prices are the new contract's, where the entry filled
        expect(trade.planned_entry).toBe(plan.entry - p.offset);
        expect(trade.planned_stop).toBe(plan.stop - p.offset);
        // An inverse contract's average price is harmonic: equal up to float noise
        expect(trade.entry_price).toBeCloseTo(plan.entry - p.offset, 9);
        expect(trade.exit_reason).toBe('stop');
        // The risk the engine planned before the roll, on the old contract
        const planned = p.inverse ? p.amount * Math.abs(1 / plan.entry - 1 / plan.stop) :
            p.amount * (plan.entry - plan.stop);
        const contract = c.broker.getInstrumentSpec(p.instrument).contractSize;
        const oneContract = p.inverse ? contract * Math.abs(1 / (plan.entry - p.offset) - 1 / (plan.stop - p.offset)) :
            0;
        expect(trade.risk_ccy).toBeLessThanOrEqual(planned + 1e-12);
        expect(planned - trade.risk_ccy).toBeLessThanOrEqual(oneContract + 1e-12);
        expect(trade.r_multiple).toBeCloseTo(trade.net_pnl_ccy / trade.risk_ccy, 12);
        if (!p.inverse) {
            expect(amount).toBe(p.amount);
            expect(trade.risk_ccy).toBe(planned);
        }
    });
});

describe('the entry resize at a roll', () => {
    const p = PATHS['BTC dated'];

    test('leaves a filled entry, a reduce-only order, another label and an unreadable uid alone', async () => {
        const c = p.connector(p.series(() => () => ({})));
        await step(c, 0);
        await c.placeOrder(p.instrument, 'buy_limit', 1000, 950, 'x|entry');          // no planned prices
        await c.placeOrder(p.instrument, 'buy_limit', 1000, 950, 'S:940|E:950|T:990|3|other');
        await c.placeOrder(p.instrument, 'buy_limit', 1000, 950, 'S:950|E:950|T:990|4|entry');  // no risk
        for (let i = 1; i <= ROLL_BAR; i++) await step(c, i);
        expect(c.rollLog[0].entries_resized).toEqual([]);
        expect([...c.broker._orders.values()].map((o) => o.amount)).toEqual([1000, 1000, 1000]);
    });

    const resting = (label, amount) => ({instrument_name: p.instrument, order_state: 'open', reduce_only: false,
        filled_amount: 0, label, amount});

    test('never goes under one contract', () => {
        const c = p.connector(p.series(() => () => ({})));
        const one = resting('S:100|E:110|T:200|5|entry', 10);
        const ten = resting('S:100|E:110|T:200|6|entry', 100);
        c.broker._orders.set('X', one);
        c.broker._orders.set('Y', ten);
        // Raw prices 110 and 100 falling to 60 and 50: each USD now risks 3.7 times the BTC, so 10 USD scales to 2.7
        // (under one contract: it keeps one contract) and 100 USD to 27.3 (two contracts)
        expect(c._resizeEntries(0, 50)).toEqual([{label: ten.label, from: 100, to: 20}]);
        expect(one.amount).toBe(10);
        expect(c._resizeEntries(0, 0)).toEqual([]);
    });

    test('scales from the amount the engine sized, so floors do not compound over rolls', () => {
        const c = p.connector(p.series(() => () => ({})));
        const twice = resting('S:940|E:950|T:990|8|entry', 1000);
        c.broker._orders.set('X', twice);
        c._resizeEntries(0, -12.5);
        c._resizeEntries(-12.5, -25);
        const once = resting('S:940|E:950|T:990|9|entry', 1000);
        c.broker._orders.set('X', once);
        c._resizeEntries(0, -25);
        expect(twice.amount).toBe(once.amount);
    });

    test('a plan whose risk is not a positive finite number leaves the order alone', () => {
        const c = p.connector(p.series(() => () => ({})));
        const o = resting('S:90|E:100|T:200|10|entry', 100);
        c.broker._orders.set('X', o);
        // At an offset of 100 the raw entry is 0: the risk is not finite
        expect(c._resizeEntries(0, 100)).toEqual([]);
        expect(o.amount).toBe(100);
    });
});
