/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Tests for the random-entry and buy-and-hold baselines (issue #59). The bars are synthetic and seeded, so each
 * expected answer is known: a pure random walk, a strongly trending series, hand-built bars. No network.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {seededRandom} = require('../src/backtest/metrics');
const SimBroker = require('../src/backtest/simbroker');
const {CSV_HEADER} = require('../src/backtest/barstore');
const {normaliseConfig, runFromConfig} = require('../scripts/backtest/run');
const {main, parseArgs} = require('../scripts/backtest/baselines');
const B = require('../src/backtest/baselines');
const {scenario, warmupSentinel, TIMEFRAMES, INSTRUMENT} = require('./fixtures/backtest-scenario');
const {ZONE_LINE_EXITS} = require('./fixtures/harness');

const MINUTE = 60000;
const T0 = Date.UTC(2024, 0, 10);
const NAME = 'BTC-PERPETUAL';
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

// ---------------------------------------------------------------------------------------------------------
// Synthetic data
// ---------------------------------------------------------------------------------------------------------

const tickRound = (x) => Math.round(x * 2) / 2;                       // BTC-PERPETUAL: tick 0.5

function gaussian(random) {
    return Math.sqrt(-2 * Math.log(Math.max(random(), 1e-12))) * Math.cos(2 * Math.PI * random());
}

/**
 * Seeded 1-minute bars as columns: a geometric random walk (per-minute volatility `vol`, a constant `drift`), wicks
 * from the same volatility, and optional gaps (`jumpProb`: the open jumps by up to 1.5 x `jumpSize`).
 */
function walkBars(n, seed, {start = 10000, vol = 0.0006, drift = 0, jumpProb = 0, jumpSize = 0.004} = {}) {
    const random = seededRandom(seed);
    const cols = {time: new Float64Array(n), open: new Float64Array(n), high: new Float64Array(n),
        low: new Float64Array(n), close: new Float64Array(n), volume: new Float64Array(n)};
    let price = start;
    for (let i = 0; i < n; i++) {
        let o = price;
        if (jumpProb > 0 && random() < jumpProb) {
            o = price * (1 + (random() < 0.5 ? -1 : 1) * jumpSize * (0.5 + random()));
        }
        o = tickRound(o);
        const c = tickRound(o * (1 + drift + vol * gaussian(random)));
        cols.time[i] = T0 + i * MINUTE;
        cols.open[i] = o;
        cols.close[i] = c;
        cols.high[i] = tickRound(Math.max(o, c) + Math.abs(gaussian(random)) * vol * o * 0.5);
        cols.low[i] = tickRound(Math.min(o, c) - Math.abs(gaussian(random)) * vol * o * 0.5);
        cols.volume[i] = 1;
        price = c;
    }
    return Object.assign({length: n, meta: {files: [], manifestGaps: 0}}, cols);
}

/** Bars from literal [open, high, low, close] rows. */
function literalBars(rows, start = T0) {
    const cols = {time: new Float64Array(rows.length), open: new Float64Array(rows.length),
        high: new Float64Array(rows.length), low: new Float64Array(rows.length),
        close: new Float64Array(rows.length), volume: new Float64Array(rows.length)};
    rows.forEach(([o, h, l, c], i) => {
        cols.time[i] = start + i * MINUTE;
        cols.open[i] = o;
        cols.high[i] = h;
        cols.low[i] = l;
        cols.close[i] = c;
        cols.volume[i] = 1;
    });
    return Object.assign({length: rows.length, meta: {files: [], manifestGaps: 0}}, cols);
}

const SETTINGS = Object.freeze({
    instrument: NAME, settlementCurrency: 'BTC', tickSize: 0.5, contractSize: 10, makerFee: 0.00015,
    takerFee: 0.00035, slippageTicks: 2, fillRule: 'trade_through', penetrateTicks: 2, restingGapFill: 'limit',
    sameBarMode: 'pessimistic', fundingRate8h: 0,
});
const settings = (extra = {}) => Object.assign({}, SETTINGS, extra);

/** One strategy trade row (the fields of the trade log the baselines read). */
function strategyRow(i, o = {}) {
    const E = o.E || 10000;
    const risk = E * (o.stopFrac || 0.005);
    const long = (o.side || 'long') === 'long';
    return {
        trade_id: i + 1, side: o.side || 'long', r_multiple: o.r === undefined ? 0 : o.r,
        planned_entry: E, planned_stop: long ? E - risk : E + risk,
        planned_target: long ? E + risk * (o.targetR || 1) : E - risk * (o.targetR || 1),
        open_at_end: !!o.openAtEnd, holding_minutes: o.hold === undefined ? 60 : o.hold,
        entry_ms: T0 + i * 100 * MINUTE, exit_ms: T0 + i * 100 * MINUTE + 60 * MINUTE, exit_reason: o.exit || 'target',
    };
}

/** The rows of a strategy trade log made from simulated trades. */
function rowsFromTrades(trades) {
    return trades.map((t, i) => ({
        trade_id: i + 1, side: t.long ? 'long' : 'short', r_multiple: t.r, planned_entry: t.plannedEntry,
        planned_stop: t.plannedStop, planned_target: t.plannedTarget, open_at_end: t.openAtEnd,
        holding_minutes: (t.exitMs - t.entryMs) / MINUTE, entry_ms: t.entryMs, exit_ms: t.exitMs,
        exit_reason: t.reason,
    }));
}

const profileOf = (rows, extra) => B.strategyProfile(rows, extra);
const contextOf = (bars, st, maxHold, entryFill) => B.buildContext({bars, settings: st || settings(),
    maxHoldMinutes: maxHold === undefined ? null : maxHold, entryFill});

// ---------------------------------------------------------------------------------------------------------
// The bar scan against hand-computed trades
// ---------------------------------------------------------------------------------------------------------

describe('simulateTrade, by hand', () => {
    // Decision at the close of bar 0 (10000). Stop 0.5% = 100 ticks = 50 USD, so S = 9950; targetR 2 gives T = 10100.
    // Entry on bar 1 at its open 10000 plus 2 ticks (1 USD) = 10001, taker. Planned risk per USD: 1/9950 - 1/10000.
    const risk = 1 / 9950 - 1 / 10000;
    const flat = [10000, 10000, 10000, 10000];

    test('a long that reaches its target: stop and target levels, maker exit, R after fees and slippage', () => {
        const bars = literalBars([flat, [10000, 10010, 9990, 10005], [10005, 10101, 10000, 10100], flat]);
        const t = B.simulateTrade(contextOf(bars), 0, true, 0.005, 2);
        expect([t.plannedEntry, t.plannedStop, t.plannedTarget]).toEqual([10000, 9950, 10100]);
        expect(t).toMatchObject({e: 1, x: 2, reason: 'target', openAtEnd: false, entryPrice: 10001,
            exitPrice: 10100, entryMs: T0 + MINUTE, exitMs: T0 + 2 * MINUTE});
        const gross = 1 / 10001 - 1 / 10100;
        const fees = 0.00035 / 10001 + 0.00015 / 10100;
        expect(t.r).toBeCloseTo((gross - fees) / risk, 10);
        expect(t.feesR).toBeCloseTo(fees / risk, 10);
    });

    test('the stop comes before the target when one bar reaches both', () => {
        const bars = literalBars([flat, [10000, 10010, 9990, 10005], [10005, 10200, 9900, 10000], flat]);
        const t = B.simulateTrade(contextOf(bars), 0, true, 0.005, 2);
        expect(t).toMatchObject({x: 2, reason: 'stop', exitPrice: 9949});
        const gross = 1 / 10001 - 1 / 9949;
        const fees = 0.00035 / 10001 + 0.00035 / 9949;
        expect(t.r).toBeCloseTo((gross - fees) / risk, 10);
    });

    test('a bar that opens through the stop fills at its open less the slippage', () => {
        const bars = literalBars([flat, [10000, 10010, 9990, 10005], [9900, 9910, 9890, 9900], flat]);
        const t = B.simulateTrade(contextOf(bars), 0, true, 0.005, 2);
        expect(t).toMatchObject({x: 2, reason: 'stop', exitPrice: 9899});
    });

    test('on the entry bar only the stop can fill, at the stop less the slippage, and a target cannot', () => {
        const stopped = literalBars([flat, [10000, 10010, 9940, 9945], flat]);
        expect(B.simulateTrade(contextOf(stopped), 0, true, 0.005, 2)).toMatchObject({x: 1, reason: 'stop',
            exitPrice: 9949, exitMs: T0 + MINUTE});
        // The entry bar trades through the target (10100) but not the stop: the target waits for the next bar
        const wick = literalBars([flat, [10000, 10150, 9990, 10050], [10050, 10101, 10040, 10060], flat]);
        const t = B.simulateTrade(contextOf(wick), 0, true, 0.005, 2);
        expect(t).toMatchObject({x: 2, reason: 'target', exitPrice: 10100});
    });

    test('an entry bar that opens through the stop fills the stop at the open, never at the stop (issue #197)', () => {
        // Long: entry at 9900 + 1 = 9901, stop 9950 is above the open. The stop fills at 9900 - 1 = 9899, a loss;
        // filling at 9950 - 1 would book the gap as profit
        const gapDown = literalBars([flat, [9900, 9910, 9890, 9905], flat]);
        const t = B.simulateTrade(contextOf(gapDown), 0, true, 0.005, 2);
        expect(t).toMatchObject({x: 1, reason: 'stop', entryPrice: 9901, exitPrice: 9899});
        expect(t.r).toBeLessThan(0);
        // Short: stop 10050, the entry bar opens at 10100. Entry 10099, the stop fills at 10101, a loss
        const gapUp = literalBars([flat, [10100, 10110, 10090, 10095], flat]);
        const s = B.simulateTrade(contextOf(gapUp), 0, false, 0.005, 2);
        expect(s).toMatchObject({x: 1, reason: 'stop', entryPrice: 10099, exitPrice: 10101});
        expect(s.r).toBeLessThan(0);
    });

    test('a target limit that was marketable on arrival takes liquidity at the open less the slippage', () => {
        // The entry bar closes at 10120, beyond the target 10100; the next bar opens at 10130: the limit sells at
        // max(10100, 10130 - 1) = 10129 as a taker. A resting limit would fill at 10100 as a maker
        const bars = literalBars([flat, [10000, 10125, 9990, 10120], [10130, 10140, 10120, 10135], flat]);
        const t = B.simulateTrade(contextOf(bars), 0, true, 0.005, 2);
        expect(t).toMatchObject({x: 2, reason: 'target', exitPrice: 10129});
        const gross = 1 / 10001 - 1 / 10129;
        const fees = 0.00035 / 10001 + 0.00035 / 10129;
        expect(t.r).toBeCloseTo((gross - fees) / risk, 10);
        // Not marketable (the entry bar closed below the target): a gap through it fills at the limit, or at the open
        const resting = literalBars([flat, [10000, 10010, 9990, 10005], [10130, 10140, 10120, 10135], flat]);
        expect(B.simulateTrade(contextOf(resting), 0, true, 0.005, 2)).toMatchObject({exitPrice: 10100});
        const atOpen = contextOf(resting, settings({restingGapFill: 'open'}));
        expect(B.simulateTrade(atOpen, 0, true, 0.005, 2)).toMatchObject({exitPrice: 10130});
    });

    test('the fill rule sets how far past the target the bar must trade', () => {
        // Bar 2 reaches 10100 exactly: it fills under `touch` and not under `trade_through` (needs 10100.5)
        const bars = literalBars([flat, [10000, 10010, 9990, 10005], [10005, 10100, 10000, 10050], [10050, 10101, 10040,
            10090]]);
        expect(B.simulateTrade(contextOf(bars, settings({fillRule: 'touch'})), 0, true, 0.005, 2))
            .toMatchObject({x: 2, reason: 'target'});
        expect(B.simulateTrade(contextOf(bars), 0, true, 0.005, 2)).toMatchObject({x: 3, reason: 'target'});
        // penetrate_n with 4 ticks needs 10102
        const deep = settings({fillRule: 'penetrate_n', penetrateTicks: 4});
        expect(B.simulateTrade(contextOf(bars, deep), 0, true, 0.005, 2)).toMatchObject({x: 3, reason: 'end_of_run'});
    });

    test('a short mirrors the long: buy stop above, buy limit below, entry sold at the open less the slippage', () => {
        const bars = literalBars([flat, [10000, 10010, 9990, 9995], [9995, 10000, 9899, 9900], flat]);
        const t = B.simulateTrade(contextOf(bars), 0, false, 0.005, 2);
        expect([t.plannedStop, t.plannedTarget]).toEqual([10050, 9900]);
        expect(t).toMatchObject({x: 2, reason: 'target', entryPrice: 9999, exitPrice: 9900});
        const gross = -(1 / 9999 - 1 / 9900);
        const fees = 0.00035 / 9999 + 0.00015 / 9900;
        expect(t.r).toBeCloseTo((gross - fees) / (1 / 10000 - 1 / 10050), 10);
        const stopped = literalBars([flat, [10000, 10010, 9990, 9995], [10060, 10070, 10055, 10060], flat]);
        expect(B.simulateTrade(contextOf(stopped), 0, false, 0.005, 2)).toMatchObject({reason: 'stop',
            exitPrice: 10061});
    });

    test('the time limit sends a market close that fills first on the bar at entry time + the limit', () => {
        // Entry on bar 1. With a 3 minute limit the close fills on bar 4 at its open less the slippage, even though
        // that bar also trades through the stop
        const quiet = [10000, 10020, 9980, 10000];
        const bars = literalBars([flat, quiet, quiet, quiet, [10010, 10020, 9900, 9950], quiet]);
        const t = B.simulateTrade(contextOf(bars, settings(), 3), 0, true, 0.005, 2);
        expect(t).toMatchObject({x: 4, reason: 'time_limit', exitPrice: 10009, exitMs: T0 + 4 * MINUTE});
        expect(B.simulateTrade(contextOf(bars), 0, true, 0.005, 2)).toMatchObject({x: 4, reason: 'stop'});
        // A limit of 0 or less is a minute: the close goes out after the entry bar and fills on the next bar
        expect(B.simulateTrade(contextOf(bars, settings(), 0.2), 0, true, 0.005, 2)).toMatchObject({x: 2,
            reason: 'time_limit'});
    });

    test('a trade open after the last bar is marked at the last close with a taker fee and flagged', () => {
        const bars = literalBars([flat, [10000, 10010, 9990, 10005], [10005, 10030, 9990, 10020]]);
        const t = B.simulateTrade(contextOf(bars), 0, true, 0.005, 2);
        expect(t).toMatchObject({x: 2, reason: 'end_of_run', openAtEnd: true, exitPrice: 10020,
            exitMs: T0 + 3 * MINUTE});
        const gross = 1 / 10001 - 1 / 10020;
        const fees = 0.00035 / 10001 + 0.00035 / 10020;
        expect(t.r).toBeCloseTo((gross - fees) / risk, 10);
    });

    test('funding is charged on each bar after the entry bar through the exit bar, at the bar open', () => {
        const rate = 0.0001;
        const bars = literalBars([flat, [10000, 10010, 9990, 10005], [10005, 10010, 10000, 10005],
            [10005, 10101, 10000, 10100]]);
        const t = B.simulateTrade(contextOf(bars, settings({fundingRate8h: rate})), 0, true, 0.005, 2);
        // Bars 2 and 3 (opens 10005 and 10005): a long pays rate x (1 / open) x (1 minute / 8 hours) per bar
        const funding = -rate * (1 / 10005 + 1 / 10005) / 480;
        expect(t.fundingR).toBeCloseTo(funding / risk, 12);
        const gross = 1 / 10001 - 1 / 10100;
        const fees = 0.00035 / 10001 + 0.00015 / 10100;
        expect(t.r).toBeCloseTo((gross - fees + funding) / risk, 10);
        // A short receives it
        const short = B.simulateTrade(contextOf(bars, settings({fundingRate8h: rate})), 0, false, 0.005, 2);
        expect(short.fundingR).toBeGreaterThan(0);
    });

    test('the maker_open entry bound: the open itself at the maker rate, no slippage', () => {
        const bars = literalBars([flat, [10000, 10010, 9990, 10005], [10005, 10101, 10000, 10100], flat]);
        const t = B.simulateTrade(contextOf(bars, settings(), null, 'maker_open'), 0, true, 0.005, 2);
        expect(t.entryPrice).toBe(10000);
        const gross = 1 / 10000 - 1 / 10100;
        const fees = 0.00015 / 10000 + 0.00015 / 10100;
        expect(t.r).toBeCloseTo((gross - fees) / risk, 10);
        expect(() => B.buildContext({bars, settings: settings(), entryFill: 'at_the_low'})).toThrow(/entryFill/);
    });

    test('levels are rounded to the tick, a stop is at least one tick away, and invalid levels give null', () => {
        const fine = settings({tickSize: 0.05, contractSize: 1});
        const bars = literalBars([[2000.05, 2000.05, 2000.05, 2000.05], [2000.05, 2001, 1999, 2000],
            [2000, 2001, 1999, 2000]]);
        // 0.1% of 2000.05 = 2.00005 USD = 40.001 ticks -> 40 ticks; target R 1.5 -> 60 ticks
        const t = B.simulateTrade(contextOf(bars, fine), 0, true, 0.001, 1.5);
        expect([t.plannedStop, t.plannedTarget]).toEqual([1998.05, 2003.05]);
        expect(B.simulateTrade(contextOf(bars, fine), 0, true, 0.00000001, 1)).toMatchObject({plannedStop: 2000});
        // A stop below zero, or a short target at or below zero, is not a trade
        const cheap = literalBars([[10, 10, 10, 10], [10, 10, 10, 10], [10, 10, 10, 10]]);
        expect(B.simulateTrade(contextOf(cheap), 0, true, 2, 1)).toBeNull();
        expect(B.simulateTrade(contextOf(cheap), 0, false, 0.5, 5)).toBeNull();
    });
});

// ---------------------------------------------------------------------------------------------------------
// The bar scan against the simulated broker
// ---------------------------------------------------------------------------------------------------------

/**
 * The same trade through the real SimBroker, driven the way the run loop and the engine drive it: the market entry
 * is sent after the decision bar; the stop and target are sent when the entry's fill update arrives; an optional
 * market close is sent after the bar before the time-limit bar.
 */
async function viaBroker(bars, st, fast, amount, capMs) {
    const long = fast.long;
    const broker = new SimBroker({
        instruments: [{name: NAME, tickSize: 0.5, contractSize: 10}], depositBTC: 1000, fillRule: st.fillRule,
        penetrateTicks: st.penetrateTicks, slippageTicks: st.slippageTicks, restingGapFill: st.restingGapFill,
        makerFee: st.makerFee, takerFee: st.takerFee, fundingRate8h: st.fundingRate8h,
    });
    let placed = false;
    await broker.subscribeOrderUpdates(NAME, async (orders) => {
        for (const o of orders) {
            if (o.label === 'x|entry' && o.order_state === 'filled' && !placed) {
                placed = true;
                await broker.placeOrder(NAME, long ? 'sell_stop_market' : 'buy_stop_market', amount,
                    fast.plannedStop, 'x|stop');
                await broker.placeOrder(NAME, long ? 'sell_limit' : 'buy_limit', amount, fast.plannedTarget,
                    'x|target');
            }
        }
    });
    const decisionBar = fast.e - 1;
    let capBar = Infinity;
    if (capMs !== null) {
        capBar = fast.e + 1;
        while (capBar < bars.length && bars.time[capBar] < bars.time[fast.e] + capMs) {
            capBar++;
        }
    }
    const fillsOf = () => broker.getLedger().filter(x => x.type === 'fill');
    for (let i = decisionBar; i < bars.length; i++) {
        if (i === capBar && fillsOf().length === 1) {
            await broker.closeOpenPosition(NAME);
        }
        broker.process({time: bars.time[i], open: bars.open[i], high: bars.high[i], low: bars.low[i],
            close: bars.close[i]});
        await broker.flushUpdates();
        if (i === decisionBar) {
            await broker.placeOrder(NAME, long ? 'buy_market' : 'sell_market', amount, 0, 'x|entry');
        }
        if (fillsOf().length >= 2) {
            break;
        }
    }
    const ledger = broker.getLedger();
    const fills = ledger.filter(x => x.type === 'fill');
    let realised = fills.length > 1 ? fills[1].realized_pnl : 0;
    let fees = fills.reduce((a, f) => a + f.fee, 0);
    const funding = ledger.filter(x => x.type === 'funding').reduce((a, f) => a + f.amount, 0);
    let reason;
    let exitPrice;
    let exitBar;
    if (fills.length > 1) {
        reason = {'x|stop': 'stop', 'x|target': 'target', close_position: 'time_limit'}[fills[1].label];
        exitPrice = fills[1].price;
        exitBar = Math.round((fills[1].time - bars.time[0]) / MINUTE);
    } else {
        // Still open at the end of the data: the trade log's mark (last close, pretend taker fee)
        reason = 'end_of_run';
        exitBar = bars.length - 1;
        exitPrice = bars.close[exitBar];
        realised += (long ? 1 : -1) * amount * (1 / fills[0].price - 1 / exitPrice);
        fees += st.takerFee * amount / exitPrice;
    }
    const risk = amount * Math.abs(1 / fast.plannedEntry - 1 / fast.plannedStop);
    return {reason, exitPrice, exitBar, entryPrice: fills[0].price, r: (realised - fees + funding) / risk,
        feesR: fees / risk, fundingR: funding / risk};
}

describe('the bar scan equals the simulated broker', () => {
    const variants = [
        ['defaults', settings(), null, 0],
        ['touch fills, no slippage', settings({fillRule: 'touch', slippageTicks: 0}), null, 0],
        ['penetrate_n, 5 ticks of slippage, other fees', settings({fillRule: 'penetrate_n', penetrateTicks: 3,
            slippageTicks: 5, makerFee: 0.0002, takerFee: 0.0005}), null, 0],
        ['resting gap fill at the open, positive funding', settings({restingGapFill: 'open',
            fundingRate8h: 0.0001}), null, 0.0001],
        ['a time limit and negative funding', settings({fundingRate8h: -0.0002}), 90 * MINUTE, -0.0002],
    ];

    test.each(variants)('%s: 60 random trades give the same exit, prices and R', async (label, st, capMs) => {
        const bars = walkBars(6000, 11, {vol: 0.0008, jumpProb: 0.02});
        const ctx = B.buildContext({bars, settings: st, maxHoldMinutes: capMs === null ? null : capMs / MINUTE});
        const random = seededRandom(77);
        const stats = {stop: 0, target: 0, time_limit: 0, end_of_run: 0, gapStop: 0, takerTarget: 0};
        for (let i = 0; i < 60; i++) {
            // The last 15 trades start near the end of the data so that some are still open when it ends
            const d = i < 45 ? Math.floor(random() * (bars.length - 2)) : bars.length - 2 - Math.floor(random() * 25);
            const long = random() < 0.5;
            const stopFrac = 0.0005 + random() * 0.0095;
            const targetR = [1, 1.5, 2, 3, 4][Math.floor(random() * 5)];
            const amount = 10 * (50 + Math.floor(random() * 5000));
            const fast = B.simulateTrade(ctx, d, long, stopFrac, targetR);
            const ref = await viaBroker(bars, st, fast, amount, capMs);
            const where = `${label} trade ${i} (d ${d}, ${long ? 'long' : 'short'})`;
            expect([where, ref.reason, ref.exitBar]).toEqual([where, fast.reason, fast.x]);
            expect(ref.entryPrice).toBeCloseTo(fast.entryPrice, 9);
            expect(ref.exitPrice).toBeCloseTo(fast.exitPrice, 9);
            expect(ref.r).toBeCloseTo(fast.r, 8);
            expect(ref.feesR).toBeCloseTo(fast.feesR, 8);
            expect(ref.fundingR).toBeCloseTo(fast.fundingR, 8);
            stats[fast.reason]++;
            if (fast.reason === 'stop') {
                const worse = Math.abs(fast.exitPrice - fast.plannedStop) > st.slippageTicks * 0.5 + 1e-9;
                stats.gapStop += worse ? 1 : 0;
            }
            if (fast.reason === 'target' && fast.exitPrice !== fast.plannedTarget) {
                stats.takerTarget++;
            }
        }
        expect(stats.stop + stats.target + stats.time_limit + stats.end_of_run).toBe(60);
        expect(stats.stop).toBeGreaterThan(0);
        expect(stats.target).toBeGreaterThan(0);
        expect(stats.end_of_run).toBeGreaterThan(0);
        if (capMs !== null) {
            expect(stats.time_limit).toBeGreaterThan(0);
        }
    }, 60000);

    test('the random series used above does produce gaps through stops and marketable targets', () => {
        const bars = walkBars(6000, 11, {vol: 0.0008, jumpProb: 0.02});
        const ctx = B.buildContext({bars, settings: settings()});
        const random = seededRandom(5);
        let gapStops = 0;
        let takerTargets = 0;
        for (let i = 0; i < 400; i++) {
            const d = Math.floor(random() * (bars.length - 2));
            const t = B.simulateTrade(ctx, d, random() < 0.5, 0.0005 + random() * 0.0095, 1 + random() * 3);
            if (t.reason === 'stop' && Math.abs(t.exitPrice - t.plannedStop) > 1 + 1e-9) {
                gapStops++;
            }
            if (t.reason === 'target' && t.exitPrice !== t.plannedTarget) {
                takerTargets++;
            }
        }
        expect(gapStops).toBeGreaterThan(0);
        expect(takerTargets).toBeGreaterThan(0);
    });

    test('R does not depend on the amount: planned risk scales with the size entered', async () => {
        const bars = walkBars(3000, 4, {vol: 0.0008});
        const ctx = B.buildContext({bars, settings: settings()});
        const fast = B.simulateTrade(ctx, 100, true, 0.004, 2);
        const small = await viaBroker(bars, settings(), fast, 100, null);
        const large = await viaBroker(bars, settings(), fast, 987650, null);
        expect(small.r).toBeCloseTo(large.r, 8);
        expect(small.r).toBeCloseTo(fast.r, 8);
    });
});

// ---------------------------------------------------------------------------------------------------------
// Settings and the strategy profile
// ---------------------------------------------------------------------------------------------------------

describe('costSettings', () => {
    const base = (broker) => normaliseConfig({data: {manifest: 'm.json'}, from: '2024-01-01', to: '2024-02-01',
        broker: broker || {}});

    test('defaults: tick 0.5, contract 10, SimBroker defaults for fees, slippage and fill rules', () => {
        expect(B.costSettings(base())).toEqual({
            instrument: NAME, settlementCurrency: 'BTC', tickSize: 0.5, contractSize: 10, makerFee: 0.00015,
            takerFee: 0.00035, slippageTicks: 2, fillRule: 'trade_through', penetrateTicks: 2,
            restingGapFill: 'limit', sameBarMode: 'pessimistic', fundingRate8h: 0,
        });
    });

    test('the run\'s own broker settings, a number or an object keyed by instrument', () => {
        const st = B.costSettings(base({makerFee: 0.0001, takerFee: {'BTC-PERPETUAL': 0.0004}, slippageTicks: 0,
            fillRule: 'penetrate_n', penetrateTicks: 5, restingGapFill: 'open', fundingRate8h: 0.0002}));
        expect(st).toMatchObject({makerFee: 0.0001, takerFee: 0.0004, slippageTicks: 0, fillRule: 'penetrate_n',
            penetrateTicks: 5, restingGapFill: 'open', fundingRate8h: 0.0002});
        expect(B.costSettings(base({fundingRate8h: {'ETH-PERPETUAL': 1}})).fundingRate8h).toBe(0);
        expect(B.costSettings(base({makerFee: {'BTC-PERPETUAL': 0.0002}})).makerFee).toBe(0.0002);
        const bare = base();
        delete bare.broker;
        expect(B.costSettings(bare)).toMatchObject({makerFee: 0.00015, slippageTicks: 2});
    });

    test('refuses what the scan does not implement', () => {
        expect(() => B.costSettings(base({sameBarMode: 'ohlc_path'})))
            .toThrow(/sameBarMode ohlc_path is not supported/);
        expect(() => B.costSettings(base({fillRule: 'sometimes'}))).toThrow(/Unknown fillRule/);
        expect(() => B.costSettings(base({restingGapFill: 'never'}))).toThrow(/Unknown restingGapFill/);
        const venue = (inst) => ({deribit: {name: 'deribit', instruments: [Object.assign({name: NAME}, inst)]}});
        expect(() => B.costSettings(base(), venue({tickSize: 0.5, contractSize: 10, inverse: false,
            settlementCurrency: 'USDC'}))).toThrow(/linear contract/);
        expect(() => B.costSettings(base(), venue({tickSize: 0, contractSize: 10, inverse: true,
            settlementCurrency: 'BTC'}))).toThrow(/tick size/);
        // A spec-form instrument carries its own maker fee
        expect(B.costSettings(base(), venue({tickSize: 0.5, contractSize: 10, inverse: true,
            settlementCurrency: 'BTC', makerFee: 0.0001, takerFee: 0.0003}))).toMatchObject({makerFee: 0.0001,
            takerFee: 0.0003});
    });
});

describe('strategyProfile', () => {
    test('counts per side, resampling pools of stop share and target R, and the time limit', () => {
        const rows = [strategyRow(0, {side: 'long', stopFrac: 0.005, targetR: 3, hold: 40}),
            strategyRow(1, {side: 'long', stopFrac: 0.01, targetR: 4, hold: 300}),
            strategyRow(2, {side: 'short', stopFrac: 0.002, targetR: 3, hold: 120}),
            strategyRow(3, {side: 'long', r: NaN})];                       // no R: not a trade of the metrics
        const p = profileOf(rows);
        expect([p.n, p.longs, p.shorts]).toEqual([3, 2, 1]);
        expect(p.pools.long).toHaveLength(2);
        expect(p.pools.long[0].stopFrac).toBeCloseTo(0.005, 12);
        expect(p.pools.long[0].targetR).toBeCloseTo(3, 12);
        expect(p.pools.short[0].stopFrac).toBeCloseTo(0.002, 12);
        expect(p.maxHoldMinutes).toBe(300);
        expect(p.warnings.join(' ')).toMatch(/Only 3 trades to resample/);
    });

    test('the time limit skips a trade open at the end, can be set or removed, and is at least 1', () => {
        const rows = [strategyRow(0, {hold: 50}), strategyRow(1, {hold: 99999, openAtEnd: true})];
        expect(profileOf(rows).maxHoldMinutes).toBe(50);
        expect(profileOf(rows, {maxHoldMinutes: 10}).maxHoldMinutes).toBe(10);
        expect(profileOf(rows, {maxHoldMinutes: null}).maxHoldMinutes).toBeNull();
        expect(profileOf([strategyRow(0, {hold: 0})]).maxHoldMinutes).toBe(1);
        expect(profileOf([strategyRow(0, {openAtEnd: true})]).maxHoldMinutes).toBeNull();
    });

    test('a side with no usable trade borrows the other side\'s pool, and unplanned trades are counted', () => {
        const noPlan = Object.assign(strategyRow(2, {side: 'short'}), {planned_stop: null});
        const rows = [strategyRow(0, {side: 'long'}), strategyRow(1, {side: 'long'}), noPlan];
        const p = profileOf(rows);
        expect([p.longs, p.shorts, p.pools.short.length]).toEqual([2, 1, 2]);
        const text = p.warnings.join(' ');
        expect(text).toMatch(/None of the 1 short trades has a planned stop and target/);
        expect(text).toMatch(/1 of 3 trades have no planned entry, stop and target/);
        const bare = [Object.assign(strategyRow(0), {planned_stop: null})];
        expect(() => profileOf(bare)).toThrow(/nothing to resample/);
    });

    test('a strategy with no trades gives an empty profile', () => {
        expect(profileOf([]).n).toBe(0);
        expect(() => B.runRandomEntry({bars: walkBars(50, 1), settings: settings(), trades: []}, {seeds: 2}))
            .toThrow(/no trades with an R multiple/);
    });
});

// ---------------------------------------------------------------------------------------------------------
// Placement, quantiles and the distribution
// ---------------------------------------------------------------------------------------------------------

describe('the percentile and its uncertainty', () => {
    test('beaten share, Monte Carlo error and p-value, by hand', () => {
        // Values 1..5, strategy 3.5: it beats 1, 2, 3 -> 3 of 5. Runs at least as good: 4 and 5 -> (1 + 2) / 6
        const p = B.placement(3.5, [1, 2, 3, 4, 5], 'higher_is_better');
        expect(p.beaten_fraction).toBeCloseTo(0.6, 12);
        expect(p.percentile).toBeCloseTo(60, 10);
        expect(p.mc_se).toBeCloseTo(Math.sqrt(0.6 * 0.4 / 5), 12);
        expect(p.p_value).toBeCloseTo(3 / 6, 12);
        // Wilson 95% interval for 3 of 5 (the centre (p + z^2/2n)/(1 + z^2/n), half-width as in metrics.js)
        const z2 = 1.959963984540054 ** 2;
        const centre = (0.6 + z2 / 10) / (1 + z2 / 5);
        const half = 1.959963984540054 * Math.sqrt(0.6 * 0.4 / 5 + z2 / 100) / (1 + z2 / 5);
        expect(p.ci95[0]).toBeCloseTo(centre - half, 12);
        expect(p.ci95[1]).toBeCloseTo(centre + half, 12);
    });

    test('a tie counts half; a lower-is-better figure beats the runs above it', () => {
        const tie = B.placement(3, [1, 2, 3, 4, 5], 'higher_is_better');
        expect(tie).toMatchObject({tied: 1, beaten_fraction: 0.5});
        expect(tie.p_value).toBeCloseTo((1 + 3) / 6, 12);                 // 3, 4, 5 are at least as good
        const low = B.placement(2.5, [1, 2, 3, 4, 5], 'lower_is_better');
        expect(low.beaten_fraction).toBeCloseTo(0.6, 12);                  // beats 3, 4, 5
        expect(low.p_value).toBeCloseTo((1 + 2) / 6, 12);                  // 1 and 2 are at least as good
    });

    test('the p-value is never zero and the share can reach 1', () => {
        const p = B.placement(100, [1, 2, 3, 4], 'higher_is_better');
        expect(p.beaten_fraction).toBe(1);
        expect(p.p_value).toBeCloseTo(1 / 5, 12);
        expect(p.mc_se).toBe(0);
        expect(p.ci95[1]).toBeCloseTo(1, 12);
        expect(p.ci95[0]).toBeLessThan(1);
    });

    test('no placement without a strategy value or without runs', () => {
        expect(B.placement(null, [1, 2], 'higher_is_better')).toBeNull();
        expect(B.placement(undefined, [1, 2], 'higher_is_better')).toBeNull();
        expect(B.placement(NaN, [1, 2], 'higher_is_better')).toBeNull();
        expect(B.placement(1, [], 'higher_is_better')).toBeNull();
    });

    test('the order-statistic interval on a percentile: 1..1000, q = 0.95', () => {
        const sorted = Array.from({length: 1000}, (_, i) => i + 1);
        // half-width 1.96 x sqrt(1000 x 0.95 x 0.05) = 13.51: ranks floor(936.49) and ceil(963.51), 0-based
        expect(B.quantileInterval(sorted, 0.95)).toEqual([937, 965]);
        expect(B.quantileInterval([5], 0.95)).toEqual([5, 5]);
    });

    test('mean, standard deviation and percentiles of 0..100', () => {
        const d = B.summariseDistribution(Array.from({length: 101}, (_, i) => 100 - i));
        expect(d).toMatchObject({n: 101, mean: 50, p5: 5, p50: 50, p95: 95, p99: 99});
        expect(d.sd).toBeCloseTo(Math.sqrt(101 * 102 / 12), 10);
        expect(B.summariseDistribution([])).toMatchObject({n: 0, mean: null, p95: null, p95_ci95: null});
    });

    test('seeds are derived from the master seed: reproducible, distinct per master', () => {
        expect(B.deriveSeeds(7, 5)).toEqual(B.deriveSeeds(7, 5));
        expect(B.deriveSeeds(7, 5)).not.toEqual(B.deriveSeeds(8, 5));
        expect(new Set(B.deriveSeeds(1, 1000)).size).toBe(1000);
        B.deriveSeeds(1, 3).forEach(s => expect(Number.isInteger(s) && s >= 0 && s < 2 ** 32).toBe(true));
    });
});

describe('the random-entry distribution', () => {
    const walk = walkBars(30000, 2024);

    // Strategy-like trades: a 0.5% stop and a 1R target on a driftless price, 100 trades, 50 of each side
    const flatRows = Array.from({length: 100}, (_, i) => strategyRow(i, {side: i < 50 ? 'long' : 'short',
        stopFrac: 0.005, targetR: 1, r: 0}));

    test('pure random walk: mean expectancy sits at the cost drag, and at about zero with no costs', () => {
        const free = settings({makerFee: 0, takerFee: 0, slippageTicks: 0});
        const costed = B.runRandomEntry({bars: walk, settings: settings(), trades: flatRows}, {seeds: 200,
            masterSeed: 3, maxHoldMinutes: null});
        const noCost = B.runRandomEntry({bars: walk, settings: free, trades: flatRows}, {seeds: 200,
            masterSeed: 3, maxHoldMinutes: null});
        // Per trade, with a 50 USD stop and target at a price near 10000 and a fair coin for target or stop:
        //   fees:      entry taker 0.00035 x 10000 / 50 = 0.07 R; exit 0.07 R on a stop, 0.03 R on a target -> 0.05
        //   slippage:  2 ticks = 1 USD = 0.02 R on the entry and on a stop exit -> 0.02 + 0.5 x 0.02 = 0.03 R
        // Drag 0.15 R. Gross, an inverse long wins (1 - d) / (1 + d) = 0.99 R and loses 1 R (d = 0.005): -0.005 R
        // The mean of 200 seeds of 100 trades has a standard error of about 1 / sqrt(20000) = 0.007 R. The
        // tolerance of 0.04 R is five of those plus the allowance for the entry price not being exactly 10000
        const drag = 0.15;
        expect(noCost.expectancy_r.distribution.mean).toBeGreaterThan(-0.04);
        expect(noCost.expectancy_r.distribution.mean).toBeLessThan(0.04);
        const mean = costed.expectancy_r.distribution.mean;
        expect(mean).toBeGreaterThan(-drag - 0.005 - 0.04);
        expect(mean).toBeLessThan(-drag - 0.005 + 0.04);
        // The costed distribution sits below the cost-free one by about the drag
        expect(noCost.expectancy_r.distribution.mean - mean).toBeGreaterThan(0.1);
        expect(noCost.expectancy_r.distribution.mean - mean).toBeLessThan(0.2);
        expect(costed.trades_per_seed).toBe(100);
        expect(costed.expectancy_r.distribution.n).toBe(200);
        // Fees in R per trade, as the report's fees_r: about 0.12 R
        expect(costed.diagnostics.mean_fees_r_per_trade).toBeGreaterThan(0.1);
        expect(costed.diagnostics.mean_fees_r_per_trade).toBeLessThan(0.14);
    }, 60000);

    test('a strategy that is itself random lands in the middle of the distribution, across master seeds', () => {
        const pool = [0.003, 0.005, 0.008].map((f, i) => strategyRow(i, {side: 'long', stopFrac: f, targetR: 3}))
            .concat([0.003, 0.005, 0.008].map((f, i) => strategyRow(3 + i, {side: 'short', stopFrac: f, targetR: 3})));
        const counts = {long: 40, short: 40};
        const ctx = contextOf(walk);
        const profile = profileOf(pool.slice(0, 3).concat(pool.slice(3)));
        const shares = [];
        for (let k = 0; k < 8; k++) {
            // One random run (its own seed, never one of the baseline's) stands in for the strategy. With the same
            // rules and no time limit it is exchangeable with the baseline runs, so its percentile is uniform
            const own = B.generateSeedTrades(ctx, Object.assign({}, profile, {longs: counts.long,
                shorts: counts.short}), 900000 + k);
            const rows = rowsFromTrades(own.trades);
            for (const master of [1, 2]) {
                const r = B.runRandomEntry({bars: walk, settings: settings(), trades: rows},
                    {seeds: 100, masterSeed: master, maxHoldMinutes: null});
                // The pool is the stop and target of this run's trades, not the three values above: the null draws
                // from what the strategy did
                expect(r.resampling_pool_size).toBe(80);
                shares.push(r.expectancy_r.placement.beaten_fraction);
            }
        }
        // A uniform percentile: never in the extreme 0.5% of either tail, and the mean of the 16 near 0.5
        // (standard deviation of the mean of 8 independent uniform draws is 0.10; the 2 master seeds only
        // re-estimate the same strategy's percentile, so the tolerance is 3 x 0.10)
        shares.forEach(s => {
            expect(s).toBeGreaterThan(0.005);
            expect(s).toBeLessThan(0.995);
        });
        const mean = shares.reduce((a, b) => a + b, 0) / shares.length;
        expect(mean).toBeGreaterThan(0.2);
        expect(mean).toBeLessThan(0.8);
    }, 120000);

    test('perfect foresight on a trending series sits at the top, the worst foresight at the bottom', () => {
        const trend = walkBars(20000, 99, {drift: 0.00003});
        const ctx = contextOf(trend);
        // For a 0.5% stop and a 1.5% target, a fair random long wins about 58% of the time on this drift
        // (a Brownian motion with drift 3e-5 and volatility 6e-4 per minute). The oracle picks only entries it
        // knows reach the target; the anti-oracle only entries that reach the stop
        const random = seededRandom(5);
        const oracle = [];
        const anti = [];
        const overlaps = (list, t) => list.some(o => o.e <= t.x && t.e <= o.x);
        for (let tries = 0; tries < 20000 && (oracle.length < 50 || anti.length < 50); tries++) {
            const t = B.simulateTrade(ctx, Math.floor(random() * (trend.length - 2)), true, 0.005, 3);
            if (t.reason === 'target' && oracle.length < 50 && !overlaps(oracle, t)) {
                oracle.push(t);
            }
            if (t.reason === 'stop' && anti.length < 50 && !overlaps(anti, t)) {
                anti.push(t);
            }
        }
        expect([oracle.length, anti.length]).toEqual([50, 50]);
        const input = (list) => ({bars: trend, settings: settings(), trades: rowsFromTrades(list)});
        const top = B.runRandomEntry(input(oracle), {seeds: 200, masterSeed: 1, maxHoldMinutes: null});
        expect(top.expectancy_r.strategy).toBeGreaterThan(2.5);
        expect(top.expectancy_r.placement.beaten_fraction).toBeGreaterThanOrEqual(0.99);
        expect(top.expectancy_r.placement.p_value).toBeLessThanOrEqual(0.01);
        expect(top.passes_p95).toBe(true);
        expect(top.passes_p95_upper_ci).toBe(true);
        // Random longs on this series still win often: the random mean is clearly positive and below the oracle
        expect(top.expectancy_r.distribution.mean).toBeGreaterThan(0.8);
        expect(top.expectancy_r.distribution.mean).toBeLessThan(top.expectancy_r.strategy - 1);
        const bottom = B.runRandomEntry(input(anti), {seeds: 200, masterSeed: 1, maxHoldMinutes: null});
        expect(bottom.expectancy_r.placement.beaten_fraction).toBeLessThanOrEqual(0.01);
        expect(bottom.passes_p95).toBe(false);
    }, 120000);

    test('deterministic for a master seed; another master seed gives other seeds and another distribution', () => {
        const input = {bars: walkBars(8000, 6), settings: settings(), trades: flatRows.slice(0, 20)};
        const a = B.runRandomEntry(input, {seeds: 30, masterSeed: 5});
        const b = B.runRandomEntry(input, {seeds: 30, masterSeed: 5});
        const c = B.runRandomEntry(input, {seeds: 30, masterSeed: 6});
        expect(JSON.stringify(a)).toBe(JSON.stringify(b));
        expect(a.seeds).toHaveLength(30);
        expect(c.seeds).not.toEqual(a.seeds);
        expect(c.expectancy_r.distribution.mean).not.toBe(a.expectancy_r.distribution.mean);
        expect(a.master_seed).toBe(5);
        expect(B.runRandomEntry(input, {seeds: 5}).master_seed).toBe(B.DEFAULT_MASTER_SEED);
    });

    test('the BTC random-entry output is byte for byte what master gave before #493 (hash from master)', () => {
        const input = {bars: walkBars(8000, 6), settings: settings(), trades: flatRows.slice(0, 20)};
        const out = B.runRandomEntry(input, {seeds: 30, masterSeed: 5});
        expect(out.diagnostics.zero_contract_draws).toBeUndefined();
        expect(sha256(JSON.stringify(out))).toBe('ab7a07b3c07c2f47d8fc42576b3b47651146b65e3bd99276bcdf7b0bf71d7939');
    });

    test('with a window, the mean net R per week over the seeds, bucketed as the trial ledger buckets (SPA input)',
        () => {
            const bars = walkBars(8000, 6);
            const input = {bars, settings: settings(), trades: flatRows.slice(0, 20)};
            const window = {from_ms: bars.time[0], to_ms: bars.time[bars.length - 1] + MINUTE};
            const r = B.runRandomEntry(input, {seeds: 6, masterSeed: 5, window});
            expect(B.runRandomEntry(input, {seeds: 6, masterSeed: 5}).weekly_mean_r).toBeUndefined();
            // Re-derive it: every seed's closed trades through the ledger's own weekly bucketing, then the mean
            const trials = require('../src/backtest/trials');
            const ctx = B.buildContext({bars, settings: settings(), maxHoldMinutes: r.max_hold_minutes});
            const profile = B.strategyProfile(input.trades);
            const sums = [];
            let start = null;
            for (const seed of r.seeds) {
                const closed = B.generateSeedTrades(ctx, profile, seed).trades.filter(t => !t.openAtEnd)
                    .map(t => ({r_multiple: t.r, exit_ms: t.exitMs}));
                const w = trials.summariseReturns(closed, window).weekly_r;
                start = w.week_start;
                w.values.forEach((v, i) => { sums[i] = (sums[i] || 0) + v; });
            }
            expect(r.weekly_mean_r.week_start).toBe(start);
            expect(r.weekly_mean_r.values).toHaveLength(sums.length);
            r.weekly_mean_r.values.forEach((v, i) => expect(v).toBeCloseTo(sums[i] / 6, 5));
        });

    test('trades never overlap, the side counts hold, and entry bars come after a decision bar with no gap', () => {
        const bars = walkBars(8000, 8, {vol: 0.001});
        const rows = Array.from({length: 60}, (_, i) => strategyRow(i, {side: i % 3 === 0 ? 'short' : 'long',
            stopFrac: 0.004, targetR: 2}));
        const profile = profileOf(rows);
        const ctx = contextOf(bars, settings(), 240);
        for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
            const {trades, draws} = B.generateSeedTrades(ctx, profile, seed);
            expect(trades).toHaveLength(60);
            expect(trades.filter(t => t.long)).toHaveLength(40);
            expect(trades.filter(t => !t.long)).toHaveLength(20);
            for (let i = 1; i < trades.length; i++) {
                expect(trades[i].e).toBeGreaterThan(trades[i - 1].x);       // disjoint bars, in time order
            }
            expect(draws).toBeGreaterThanOrEqual(60);
            trades.forEach(t => {
                expect(t.x).toBeGreaterThanOrEqual(t.e);
                expect(t.exitMs - t.entryMs).toBeLessThanOrEqual(240 * MINUTE + MINUTE);
            });
        }
        // At 30%+ exposure some draws are rejected for overlap
        const crowded = B.generateSeedTrades(ctx, profile, 1);
        expect(crowded.draws).toBeGreaterThan(60);
    });

    test('a draw whose levels are not prices is redrawn, not counted', () => {
        // Closes alternate 0.5 and 5: a stop of one tick below 0.5 is a price of 0, so every other decision bar
        // cannot start a trade
        const rows = [];
        for (let i = 0; i < 400; i++) {
            const c = i % 2 ? 5 : 0.5;
            const o = i % 2 ? 0.5 : 5;
            rows.push([o, Math.max(o, c), Math.min(o, c), c]);
        }
        const bars = literalBars(rows);
        const profile = profileOf(Array.from({length: 5}, (_, i) => strategyRow(i, {E: 10, stopFrac: 0.1})));
        const made = B.generateSeedTrades(contextOf(bars), profile, 4);
        expect(made.trades).toHaveLength(5);
        made.trades.forEach(t => expect(t.plannedStop).toBeGreaterThan(0));
        expect(made.draws).toBeGreaterThan(5);
    });

    test('a window that cannot hold the trades without overlap is refused, not silently thinned', () => {
        const rows = Array.from({length: 40}, (_, i) => strategyRow(i, {stopFrac: 0.01, targetR: 3}));
        expect(() => B.runRandomEntry({bars: walkBars(60, 1), settings: settings(), trades: rows}, {seeds: 1,
            maxHoldMinutes: null})).toThrow(/Could not place trade \d+ of 40 without overlap/);
        const two = literalBars([[10000, 10000, 10000, 10000]]);
        expect(() => B.generateSeedTrades(contextOf(two), profileOf(rows.slice(0, 1)), 1))
            .toThrow(/no two consecutive/);
        expect(() => B.runRandomEntry({bars: walk, settings: settings(), trades: rows}, {seeds: 0})).toThrow(/seeds/);
    });

    test('no entry is drawn across a gap in the data, and funding off means no funding in R', () => {
        const bars = walkBars(500, 3);
        const gappy = Object.assign({}, bars, {time: bars.time.map((t, i) => t + (i >= 250 ? 5 * MINUTE : 0))});
        const ctx = contextOf(gappy);
        expect(ctx.eligible).toHaveLength(498);                       // bar 249 -> 250 is a gap, so d = 249 is out
        expect(Array.from(ctx.eligible)).not.toContain(249);
        const t = B.simulateTrade(ctx, 10, true, 0.005, 1);
        expect(t.fundingR).toBe(0);
    });

    test('the entry-cost bound is never worse for the random runs than the broker fill, run for run', () => {
        const input = {bars: walkBars(8000, 6), settings: settings(), trades: flatRows.slice(0, 20)};
        const market = B.runRandomEntry(input, {seeds: 40, masterSeed: 2, maxHoldMinutes: null});
        const bound = B.runRandomEntry(input, {seeds: 40, masterSeed: 2, maxHoldMinutes: null,
            entryFill: 'maker_open'});
        expect(bound.entry_fill).toBe('maker_open');
        expect(bound.seeds).toEqual(market.seeds);                     // paired: the same seeds, the same draws
        expect(bound.expectancy_r.distribution.mean).toBeGreaterThan(market.expectancy_r.distribution.mean + 0.05);
        expect(bound.diagnostics.mean_fees_r_per_trade).toBeLessThan(market.diagnostics.mean_fees_r_per_trade);
    });

    test('the output holds the figures the brief asks for, for expectancy, profit factor and drawdown', () => {
        const rows = flatRows.slice(0, 30).map((r, i) => Object.assign({}, r, {r_multiple: i % 2 ? 1 : -1}));
        const r = B.runRandomEntry({bars: walkBars(8000, 6), settings: settings(), trades: rows},
            {seeds: 50, masterSeed: 4});
        for (const key of ['expectancy_r', 'profit_factor', 'max_drawdown_r']) {
            expect(Object.keys(r[key].distribution)).toEqual(['n', 'mean', 'sd', 'p5', 'p50', 'p95', 'p99',
                'p95_ci95', 'p99_ci95']);
            expect(r[key].placement).toMatchObject({n: expect.any(Number), beaten_fraction: expect.any(Number),
                mc_se: expect.any(Number), ci95: expect.any(Array), p_value: expect.any(Number)});
        }
        // The strategy's figures come from metrics.js: mean R 0, profit factor 15 / 15 = 1, drawdown 1 R
        expect(r.expectancy_r.strategy).toBe(0);
        expect(r.profit_factor.strategy).toBe(1);
        expect(r.max_drawdown_r.strategy).toBe(1);
        expect(r.max_drawdown_r.orientation).toBe('lower_is_better');
        expect(r.max_hold_minutes).toBe(60);
        expect(r.seeds).toHaveLength(50);
        expect(Object.keys(r.diagnostics.exit_mix).length).toBeGreaterThan(0);
        expect(Object.values(r.diagnostics.exit_mix).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
    });

    test('a profit factor that is undefined in a run (no loser) is dropped from its distribution and counted', () => {
        // A sample of trades that all hit a 1R target on a rising series: some seeds have no losing trade
        const rising = walkBars(4000, 12, {drift: 0.0004, vol: 0.0002});
        const rows = Array.from({length: 3}, (_, i) => strategyRow(i, {stopFrac: 0.01, targetR: 1, r: 1}));
        const r = B.runRandomEntry({bars: rising, settings: settings(), trades: rows}, {seeds: 40, masterSeed: 1,
            maxHoldMinutes: null});
        expect(r.profit_factor.runs_without_value).toBeGreaterThan(0);
        expect(r.profit_factor.runs_with_value + r.profit_factor.runs_without_value).toBe(40);
        // The strategy's own profit factor has no loser either: no placement for it
        expect(r.profit_factor.strategy).toBeNull();
        expect(r.profit_factor.placement).toBeNull();
    });
});

// ---------------------------------------------------------------------------------------------------------
// Buy and hold
// ---------------------------------------------------------------------------------------------------------

describe('buy and hold, an inverse perpetual, by hand', () => {
    // Opens and closes: 10000 -> 10000 -> 8000 -> 12500
    const bars = literalBars([[10000, 10000, 10000, 10000], [10000, 10000, 8000, 8000], [8000, 12500, 8000, 12500]]);

    test('holding the coin: USD follows the price, the coin return and drawdown are zero', () => {
        const h = B.buyAndHold({bars, settings: settings(), equity: 1}).hold_coin;
        expect(h.total_return_usd).toBeCloseTo(0.25, 12);              // 12500 / 10000 - 1
        expect(h.max_drawdown_usd).toBeCloseTo(0.2, 12);               // (10000 - 8000) / 10000
        expect(h.return_to_drawdown_usd).toBeCloseTo(1.25, 12);
        expect([h.total_return_coin, h.max_drawdown_coin, h.return_to_drawdown_coin]).toEqual([0, 0, null]);
    });

    test('a constant coin-margined long of fixed USD size, net of fees', () => {
        // Notional 1 coin x 10000 = 10000 USD, entry 10000 + 2 ticks = 10001, taker fee 0.00035 x 10000 / 10001 in
        // coin. Coin equity at a close c: 1 + 10000 x (1/10001 - 1/c) - fee
        const r = B.buyAndHold({bars, settings: settings(), equity: 1}).perpetual_long;
        const feeIn = 0.00035 * 10000 / 10001;
        const feeOut = 0.00035 * 10000 / 12500;
        const atClose = (c) => 1 + 10000 * (1 / 10001 - 1 / c) - feeIn;
        expect(r.notional_usd).toBe(10000);
        expect(r.entry_price).toBe(10001);
        expect(r.fees_coin).toBeCloseTo(feeIn + feeOut, 14);
        const final = atClose(12500) - feeOut;                          // 1.19927...
        expect(r.final_equity_coin).toBeCloseTo(final, 12);
        expect(final).toBeCloseTo(1.19927, 4);
        expect(r.total_return_coin).toBeCloseTo(final - 1, 12);
        // The lowest close, 8000, is the trough: from the opening peak of 1 coin
        expect(r.max_drawdown_coin).toBeCloseTo(1 - atClose(8000), 12);
        expect(r.return_to_drawdown_coin).toBeCloseTo((final - 1) / (1 - atClose(8000)), 10);
        // USD: the coin equity valued at the close, from 1 coin x 10000
        expect(r.total_return_usd).toBeCloseTo(final * 12500 / 10000 - 1, 12);
        const usd = [atClose(10000) * 10000, atClose(8000) * 8000, atClose(12500) * 12500];
        expect(r.max_drawdown_usd).toBeCloseTo((10000 - Math.min(...usd)) / 10000, 12);
        expect(r.funding_modelled).toBe(false);
    });

    test('the notional is rounded down to the contract size, funding is charged from the second bar', () => {
        const rate = 0.0001;
        const r = B.buyAndHold({bars, settings: settings({fundingRate8h: rate}), equity: 0.55555}).perpetual_long;
        expect(r.notional_usd).toBe(5550);                              // floor(5555.5 / 10) x 10
        // Bars 1 and 2, opens 10000 and 8000: a long pays rate x (notional / open) x (1 / 480) per bar
        const funding = -rate * (5550 / 10000 + 5550 / 8000) / 480;
        expect(r.funding_coin).toBeCloseTo(funding, 14);
        expect(r.funding_modelled).toBe(true);
    });

    test('a window with no bar is refused, and a rise with no fall has no return-to-drawdown ratio', () => {
        expect(() => B.buyAndHold({bars: literalBars([]), settings: settings(), equity: 1})).toThrow(/no bars/);
        const up = literalBars([[100, 101, 100, 101], [101, 103, 101, 103]]);
        const h = B.buyAndHold({bars: up, settings: settings(), equity: 1}).hold_coin;
        expect([h.max_drawdown_usd, h.return_to_drawdown_usd]).toEqual([0, null]);
    });
});

describe('the strategy beside buy-and-hold', () => {
    const bars = literalBars([[10000, 10000, 10000, 10000], [10000, 10000, 8000, 8000], [8000, 12500, 8000, 12500]]);
    const trade = (i, r, exit) => ({trade_id: i, r_multiple: r, exit_ms: T0 + exit * MINUTE, entry_ms: T0});

    test('a fixed risk fraction compounds R in coin and is valued in USD at each exit bar', () => {
        const trades = [trade(1, 2, 1), trade(2, -1, 2)];
        const s = B.strategyBeside({trades, riskFraction: 0.01, bars, account: null, currency: 'BTC'});
        // Coin equity 1 -> 1.02 -> 1.0098; USD: 1.02 x 8000 = 8160 at bar 1's close, then 1.0098 x 12500 at bar 2
        expect(s.fixed_fraction.total_return_coin).toBeCloseTo(1.02 * 0.99 - 1, 12);
        expect(s.fixed_fraction.max_drawdown_coin).toBeCloseTo(0.01, 12);          // 1.02 -> 1.0098 is 1% of equity
        expect(s.fixed_fraction.total_return_usd).toBeCloseTo(1.02 * 0.99 * 12500 / 10000 - 1, 12);
        // USD path: start 10000, 8160, 12622.5: the trough is 8160, an 18.4% fall from the opening 10000
        expect(s.fixed_fraction.max_drawdown_usd).toBeCloseTo((10000 - 8160) / 10000, 12);
        expect(s.actual_account).toBeNull();
        expect(s.trades).toBe(2);
        expect(s.fixed_fraction.ruined).toBe(false);
    });

    test('the run\'s own account, a ruin, and a trade whose exit is after the last bar', () => {
        const account = {accounts: {BTC: {deposits: 2, total: 2.5}}};
        const s = B.strategyBeside({trades: [trade(1, 0.5, 99)], riskFraction: 0.02, bars, account, currency: 'BTC'});
        expect(s.actual_account.total_return_coin).toBeCloseTo(0.25, 12);
        expect(s.actual_account.total_return_usd).toBeCloseTo(2.5 * 12500 / (2 * 10000) - 1, 12);
        const ruined = B.strategyBeside({trades: [trade(1, -60, 1)], riskFraction: 0.02, bars, account: {accounts: {}},
            currency: 'BTC'});
        expect(ruined.fixed_fraction.ruined).toBe(true);
        expect(ruined.fixed_fraction.total_return_coin).toBe(-1);
        expect(ruined.actual_account).toBeNull();
    });
});

// ---------------------------------------------------------------------------------------------------------
// The run folder, the command and the report
// ---------------------------------------------------------------------------------------------------------

describe('a run folder', () => {
    let dir;
    let manifestPath;
    let s;
    let counter = 0;

    beforeAll(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backtest-baselines-'));
        s = scenario();
        const bars = [warmupSentinel(s.replayFrom)].concat(s.bars);
        const csv = [CSV_HEADER].concat(bars.map(b => [b.time, b.open, b.high, b.low, b.close, b.volume].join(',')))
            .join('\n') + '\n';
        fs.writeFileSync(path.join(dir, 'scenario.csv'), csv);
        manifestPath = path.join(dir, 'manifest.json');
        fs.writeFileSync(manifestPath, JSON.stringify({
            resolution: '1',
            files: {'scenario.csv': {rows: bars.length, sha256: sha256(csv), from_ms: bars[0].time,
                to_ms: bars[bars.length - 1].time}},
        }));
    });

    afterAll(() => {
        fs.rmSync(dir, {recursive: true, force: true});
    });

    function config(extra = {}) {
        return normaliseConfig(Object.assign({
            instrument: INSTRUMENT, data: {manifest: manifestPath}, from: new Date(s.replayFrom).toISOString(),
            to: new Date(s.end).toISOString(), timeframes: TIMEFRAMES,
            broker: {fillRule: 'trade_through', slippageTicks: 2}, startingEquityBTC: 1,
            // The scenario was built under the pre-T22 context rules (a sell bracket follows the exit), with its
            // brackets on the zone lines (T23 ZONE_LINE_EXITS)
            contextRules: 'legacy',
        }, ZONE_LINE_EXITS, extra));
    }

    // Each run is a trial (docs/eval-trials.md): the ledger goes to a temporary folder, and the run does not build its
    // own report, because these tests build the report themselves.
    async function makeRun(extra) {
        const trial = {family: 'baselines-test', purpose: 'unit test', writer: 'w', trialsDir: path.join(dir, 'trials'),
            git: {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null}};
        const run = await runFromConfig(config(extra), {out: path.join(dir, 'runs'), runId: `r${++counter}`,
            trial: trial, report: false});
        return run.dir;
    }

    const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

    test('writes baselines.json and a baselines section in report.md, from a verified run', async () => {
        const runDir = await makeRun();
        const out = [];
        expect(main([runDir, '--seeds', '25', '--seed', '3', '--risk-fraction', '0.005'], (m) => out.push(m))).toBe(0);
        expect(out[0]).toMatch(/^\[baselines\] r\d+: expectancy .* R against random-entry 95th percentile .* over 25 /);
        const b = readJson(path.join(runDir, 'baselines.json'));
        expect(b).toMatchObject({version: 1, window: {bars: 5}});
        expect(b.strategy).toMatchObject({trades: 1, longs: 1, shorts: 0});
        expect(b.strategy.exit_mix).toEqual({target: 1});
        expect(b.random_entry).toMatchObject({seeds_count: 25, master_seed: 3, trades_per_seed: 1,
            entry_fill: 'market'});
        expect(b.random_entry.seeds).toHaveLength(25);
        expect(b.random_entry.weekly_mean_r).toMatchObject({week_start: expect.any(String)});
        expect(b.random_entry.weekly_mean_r.values.length).toBeGreaterThan(0);
        expect(b.random_entry_entry_cost_bound).toMatchObject({entry_fill: 'maker_open', seeds_count: 25});
        expect(b.random_entry_entry_cost_bound.seeds).toBeUndefined();
        expect(b.buy_and_hold.bars).toBe(5);
        expect(b.strategy_beside.risk_fraction).toBe(0.005);
        expect(b.strategy_beside.actual_account).toMatchObject({deposit_coin: 1});
        const manifest = readJson(path.join(runDir, 'manifest.json'));
        expect([b.run_id, b.config_sha256, b.ledger_sha256]).toEqual([manifest.run_id, manifest.config_sha256,
            manifest.ledger_sha256]);
        const report = fs.readFileSync(path.join(runDir, 'report.md'), 'utf8');
        expect(report).toContain(B.SECTION_START);
        expect(report).toContain('## Baselines');
        expect(report).toContain('### Random entry, broker fills');
        expect(report).toContain('## Buy and hold');
        expect(report).toContain('Share of random runs beaten');
        // A one-trade run is small: the warning from the metrics reaches the report
        expect(report).toMatch(/Very small sample: 1 trade/);
    }, 60000);

    test('reruns replace the section, keep the rest of report.md, and repeat for the same seed', async () => {
        const runDir = await makeRun();
        fs.writeFileSync(path.join(runDir, 'report.md'), '# Backtest report: x\n\nBody text.\n');
        main([runDir, '--seeds', '10'], () => {});
        const first = fs.readFileSync(path.join(runDir, 'report.md'), 'utf8');
        const json = fs.readFileSync(path.join(runDir, 'baselines.json'), 'utf8');
        main([runDir, '--seeds', '10'], () => {});
        expect(fs.readFileSync(path.join(runDir, 'report.md'), 'utf8')).toBe(first);
        expect(fs.readFileSync(path.join(runDir, 'baselines.json'), 'utf8')).toBe(json);
        expect(first.startsWith('# Backtest report: x\n\nBody text.\n\n' + B.SECTION_START)).toBe(true);
        expect(first.split(B.SECTION_START)).toHaveLength(2);
        main([runDir, '--seeds', '10', '--seed', '2'], () => {});
        const second = fs.readFileSync(path.join(runDir, 'report.md'), 'utf8');
        expect(second.split(B.SECTION_START)).toHaveLength(2);
        expect(second).toContain('master seed 2');
        expect(second).not.toBe(first);
    }, 60000);

    test('without a report.md the section is written under a heading of its own', async () => {
        const runDir = await makeRun();
        main([runDir, '--seeds', '5'], () => {});
        expect(fs.readFileSync(path.join(runDir, 'report.md'), 'utf8')).toMatch(/^# Backtest report: r\d+\n\n<!-- b/);
    });

    test('refuses a run whose ledger, orders, decisions, config or data manifest were changed', async () => {
        const edit = (runDir, file, change) => {
            const p = path.join(runDir, file);
            const value = readJson(p);
            fs.writeFileSync(p, JSON.stringify(change(value)) + '\n');
        };
        for (const [file, change, message] of [
            ['ledger.json', (v) => v.slice(1), /ledger\.json does not match the manifest/],
            ['requests.json', (v) => v.slice(1), /requests\.json does not match the manifest/],
            ['decisions.json', (v) => v.concat([{uid: 'x'}]), /decisions\.json does not match the manifest/],
        ]) {
            const runDir = await makeRun();
            edit(runDir, file, change);
            expect(() => main([runDir, '--seeds', '3'], () => {})).toThrow(message);
            expect(fs.existsSync(path.join(runDir, 'baselines.json'))).toBe(false);
        }
        const runDir = await makeRun();
        edit(runDir, 'manifest.json', (m) => Object.assign(m,
            {config: Object.assign({}, m.config, {to: '2030-01-01'})}));
        expect(() => main([runDir, '--seeds', '3'], () => {})).toThrow(/config does not match the manifest/);
    });

    test('refuses a manifest that lacks a hash, a missing file, other data, and an unfinished run', async () => {
        const cases = [
            ['config_sha256', /no config_sha256/], ['ledger_sha256', /no ledger_sha256/],
            ['requests_sha256', /no requests_sha256/], ['decisions_sha256', /no decisions_sha256/],
        ];
        for (const [key, message] of cases) {
            const runDir = await makeRun();
            const p = path.join(runDir, 'manifest.json');
            const m = readJson(p);
            delete m[key];
            fs.writeFileSync(p, JSON.stringify(m));
            expect(() => B.verifyRunHashes(runDir)).toThrow(message);
        }
        const gone = await makeRun();
        fs.rmSync(path.join(gone, 'decisions.json'));
        expect(() => B.verifyRunHashes(gone)).toThrow(/decisions_sha256|decisions\.json/);
        // A run from before the decision record has neither the file nor its hash and is still read
        const old = await makeRun();
        const op = path.join(old, 'manifest.json');
        const om = readJson(op);
        delete om.decisions_sha256;
        fs.writeFileSync(op, JSON.stringify(om));
        fs.rmSync(path.join(old, 'decisions.json'));
        expect(B.verifyRunHashes(old).decisions).toEqual([]);

        const other = await makeRun();
        const mp = path.join(other, 'manifest.json');
        const m2 = readJson(mp);
        m2.data.manifest_sha256 = '0'.repeat(64);
        fs.writeFileSync(mp, JSON.stringify(m2));
        expect(() => B.verifyRunHashes(other)).toThrow(/data manifest does not match the run/);
        const moved = await makeRun();
        const vp = path.join(moved, 'manifest.json');
        const m3 = readJson(vp);
        m3.config.data.manifest = path.join(dir, 'nowhere.json');
        m3.config_sha256 = require('../src/backtest/runner').hashJson(m3.config);
        fs.writeFileSync(vp, JSON.stringify(m3));
        expect(() => B.verifyRunHashes(moved)).toThrow(/Cannot read the data manifest/);
        const unfinished = path.join(dir, 'unfinished');
        fs.mkdirSync(unfinished);
        fs.writeFileSync(path.join(unfinished, 'manifest.json'), '{}');
        expect(() => B.verifyRunHashes(unfinished)).toThrow(/not a finished run/);
        expect(() => B.verifyRunHashes(path.join(dir, 'missing'))).toThrow(/Cannot read the run manifest/);
    });

    test('a window under two bars and an unsupported setting are refused', async () => {
        // (A run with no trade, or none with an R multiple, is no longer refused: it gets the hold-only comparison,
        // tested in backtest.baselines-benchmarks.unit.test.js, issue #146.)
        const sparse = await makeRun();
        expect(() => B.computeBaselines(sparse, {seeds: 2, loadHistory: () => ({length: 1})}))
            .toThrow(/fewer than 2 bars/);
        expect(() => B.computeBaselines(sparse, {seeds: 2, loadHistory: () => null})).toThrow(/fewer than 2 bars/);
        const ohlc = await makeRun({broker: {sameBarMode: 'ohlc_path'}});
        expect(() => main([ohlc, '--seeds', '3'], () => {})).toThrow(/sameBarMode ohlc_path is not supported/);
    });

    test('warnings: legacy sizing, funding not modelled, trades open at the end, moved stops', async () => {
        const runDir = await makeRun({sizingMode: 'legacy'});
        const b = B.computeBaselines(runDir, {seeds: 4});
        const text = b.warnings.join(' | ');
        expect(text).toMatch(/legacy sizing/);
        expect(text).toMatch(/Funding was not modelled/);
        // Moved stops and an open trade are warnings that depend on the trade log: exercised on a log edit
        const funded = await makeRun({broker: {fundingRate8h: 0.0001}});
        expect(B.computeBaselines(funded, {seeds: 4}).warnings.join(' ')).not.toMatch(/Funding was not modelled/);
    }, 60000);

    test('the section renders the exit-bound sentence, the verdict and the buy-and-hold rows', async () => {
        const runDir = await makeRun();
        const b = B.computeBaselines(runDir, {seeds: 12});
        const text = B.renderBaselinesSection(b);
        expect(text.startsWith(B.SECTION_START)).toBe(true);
        expect(text.endsWith(B.SECTION_END)).toBe(true);
        expect(text).toMatch(/Expectancy 95th percentile of the random runs: .* The strategy's .* R is (ABOVE|NOT)/);
        expect(text).toContain('| Hold the coin |');
        expect(text).toContain('| Constant coin-margined long, fixed USD size |');
        expect(text).toContain('| Strategy at a fixed 1.00% risk per trade (drawdown on closed trades only: ' +
            'understated, so the ratio is an upper bound) |');
        expect(b.strategy_beside.fixed_fraction.drawdown_basis).toMatch(/^closed trades only/);
        expect(text).toMatch(/Exposure \(share of the window in a position\): strategy .*%, random runs .*% on/);
        expect(text).toContain('| Strategy, the run\'s own account (open trades marked) |');
        expect(text).toContain('a bound: better than any broker fill');
        expect(text.split('\n').filter(l => l.length > 0)).not.toContain(undefined);
        // No local path or host in the text
        expect(text).not.toMatch(/\/home\/|\/Users\/|localhost/);
        // Variants: no time limit, no warning, no account row, funding modelled, no verdict
        const v = JSON.parse(JSON.stringify(b));
        v.random_entry.max_hold_minutes = null;
        v.warnings = [];
        v.strategy_beside.actual_account = null;
        v.buy_and_hold.perpetual_long.funding_modelled = true;
        v.random_entry_entry_cost_bound.expectancy_r.placement = null;
        const other = B.renderBaselinesSection(v);
        expect(other).toContain('Time limit: none.');
        expect(other).not.toContain('### Read this first');
        expect(other).not.toContain('the run\'s own account');
        expect(other).toContain('Funding modelled: yes.');
        expect(other).toContain('No verdict: the strategy\'s expectancy is not defined.');
        // A verdict that is above the 95th percentile but not above the top of its interval says so
        v.random_entry.passes_p95 = true;
        v.random_entry.passes_p95_upper_ci = false;
        expect(B.renderBaselinesSection(v)).toContain('ABOVE it, but not above the top of that interval');
    });
});

describe('warnings and the rendered section', () => {
    test('moved stops, trades open at the end, legacy sizing and unmodelled funding are named', () => {
        const none = B.runWarnings({exitMix: {target: 3}, trades: 3, config: {sizingMode: 'spec'},
            fundingModelled: true});
        expect(none).toEqual([]);
        const all = B.runWarnings({exitMix: {trail_stop: 2, breakeven_stop: 1, end_of_run: 1, target: 1}, trades: 5,
            config: {sizingMode: 'legacy'}, fundingModelled: false}).join(' | ');
        expect(all).toMatch(/3 of the strategy's 5 trades exited on a stop the engine moved/);
        expect(all).toMatch(/1 strategy trade\(s\) were open at the end of the run/);
        expect(all).toMatch(/legacy sizing/);
        expect(all).toMatch(/Funding was not modelled/);
    });

    test('exposure that differs by more than a factor of 1.5 is warned about, in the report too', () => {
        const base = {exitMix: {target: 1}, trades: 1, config: {sizingMode: 'spec'}, fundingModelled: true};
        const warn = (strategyExposure, randomExposure) => B.runWarnings(Object.assign({}, base,
            {strategyExposure, randomExposure})).join(' ');
        expect(warn(0.1, 0.3)).toMatch(/Exposure is not matched: the strategy was in a position 10.0% of the/);
        expect(warn(0.3, 0.1)).toMatch(/random runs 10.0% on average/);
        expect(warn(0.1, 0.14)).toBe('');
        expect(warn(0.1, 0.07)).toBe('');
        expect(warn(0, 0.5)).toBe('');
        expect(warn(null, 0.5)).toBe('');
    });

    test('an undefined strategy expectancy gives no verdict and no placement', () => {
        const input = {bars: walkBars(3000, 2), settings: settings(), trades: [strategyRow(0, {r: 1})],
            strategy: {expectancy_r: null, profit_factor: null, max_drawdown_r: 0}};
        const r = B.runRandomEntry(input, {seeds: 5});
        expect(r.expectancy_r.strategy).toBeNull();
        expect([r.expectancy_r.placement, r.passes_p95, r.passes_p95_upper_ci]).toEqual([null, null, null]);
        expect(r.max_drawdown_r.placement).not.toBeNull();
        const loose = B.runRandomEntry(Object.assign({}, input, {strategy: {}}), {seeds: 5});
        expect(loose.expectancy_r.strategy).toBeNull();
        expect(B.summarise({run_id: 'x', random_entry: r})).toBe('[baselines] x: strategy expectancy not defined');
    });
});

describe('the command line', () => {
    test('arguments', () => {
        expect(parseArgs(['runs/a', '--seeds', '500', '--seed', '9', '--risk-fraction', '0.01']))
            .toEqual({runDir: 'runs/a', seeds: 500, seed: 9, riskFraction: 0.01});
        expect(parseArgs(['--help']).help).toBe(true);
        expect(parseArgs(['r']).seeds).toBeUndefined();
    });

    test.each([
        [['r', '--seeds', '0'], /--seeds must be an integer of at least 1/],
        [['r', '--seeds'], /--seeds must be an integer/],
        [['r', '--seed', '-1'], /--seed must be an integer of at least 0/],
        [['r', '--seed', '1.5'], /--seed must be an integer/],
        [['r', '--risk-fraction', '0.5'], /--risk-fraction must be above 0 and at most 0.02/],
        [['r', '--risk-fraction', 'x'], /--risk-fraction/],
        [['r', '--bogus'], /Unknown argument --bogus/],
        [['a', 'b'], /Only one run folder/],
    ])('refuses %j', (argv, message) => {
        expect(() => parseArgs(argv)).toThrow(message);
    });

    test('help prints the usage, and no folder is an error', () => {
        const out = [];
        expect(main(['--help'], (m) => out.push(m))).toBe(0);
        expect(out[0]).toMatch(/^Usage: npm run backtest:baselines/);
        expect(() => main([], () => {})).toThrow(/Usage/);
    });
});
