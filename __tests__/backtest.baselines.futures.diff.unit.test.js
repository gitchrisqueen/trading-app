/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The futures random-entry scan against the futures run's own broker (issue #493). The inverse scan has a differential
 * test against SimBroker; the linear scan of `simulateTrade` had hand-worked trades and rolls only. Here a few hundred
 * random linear trades on synthetic CME-like minute bars, with rolls inside many of them, go through the scan and
 * through `FuturesBroker` (the run's broker, with the run's roll booking `bookRoll` and the resting-order shift
 * `shiftResting`), driven the way the run loop and the engine drive it. Exit reason, exit bar, both fill prices, R and
 * fees in R must agree. Synthetic data only; no network and no real CME data.
 *
 * The test also covers the whole-contract sizing of the baseline (a draw that sizes to zero contracts is skipped and
 * counted).
 */

const B = require('../src/backtest/baselines');
const {FuturesBroker, runSpec} = require('../src/backtest/futuresrun');
const {seededRandom} = require('../src/backtest/metrics');

const MINUTE = 60000;
const T0 = Date.UTC(2024, 0, 8, 15, 0);

const futuresConfig = (root, fee, slippageTicks, broker = {}) => ({instrument: `${root}-DATED`, venue: 'cme',
    cmeFutures: {dataset: 'data/cme', root, feePerSideUsd: fee},
    broker: Object.assign({fillRule: 'trade_through', slippageTicks}, broker)});

function gaussian(random) {
    return Math.sqrt(-2 * Math.log(Math.max(random(), 1e-12))) * Math.cos(2 * Math.PI * random());
}

/**
 * Seeded raw 1-minute bars of a root with `rollAt` as the first bar of each next contract: a random walk with
 * occasional gaps, and at a roll a raw price gap between the contracts (a whole number of ticks). Returns the bars as
 * columns and the rolls as the baseline context takes them (`loadRunBars`).
 */
function futuresBars({n, seed, start, tick, vol, rollAt, jumpProb = 0.01}) {
    const random = seededRandom(seed);
    const snap = (x) => Math.round(x / tick) * tick;
    const cols = {time: new Float64Array(n), open: new Float64Array(n), high: new Float64Array(n),
        low: new Float64Array(n), close: new Float64Array(n), volume: new Float64Array(n)};
    const rolls = [];
    let price = start;
    for (let i = 0; i < n; i++) {
        let o = price;
        if (jumpProb > 0 && random() < jumpProb) o = price * (1 + (random() < 0.5 ? -1 : 1) * 0.003 * (0.5 + random()));
        if (rollAt.includes(i)) {
            const oldPrice = snap(price + (random() - 0.5) * 4 * tick);
            o = snap(price + (random() < 0.5 ? -1 : 1) * (2 + Math.floor(random() * 40)) * tick);
            rolls.push({index: i, shift: snap(o - oldPrice), oldPrice: oldPrice, newPrice: o});
        }
        o = snap(o);
        const c = snap(o * (1 + vol * gaussian(random)));
        cols.time[i] = T0 + i * MINUTE;
        cols.open[i] = o;
        cols.close[i] = c;
        cols.high[i] = snap(Math.max(o, c) + Math.abs(gaussian(random)) * vol * o * 0.5);
        cols.low[i] = snap(Math.min(o, c) - Math.abs(gaussian(random)) * vol * o * 0.5);
        cols.volume[i] = 1;
        price = c;
    }
    return {bars: Object.assign({length: n}, cols), rolls};
}

/**
 * One trade through the run's own broker: the market entry after the decision bar, the stop and target when the entry's
 * fill update arrives, the roll booked and the resting orders shifted at the first bar of each new contract before that
 * bar is processed (DatedConnector `_roll`, then `processBar`), an optional market close at the time-limit bar.
 */
async function viaFuturesBroker({bars, rolls, settings: st, root, fast, contracts, capMs}) {
    const spec = runSpec(root);
    const name = spec.name;
    const amount = contracts * spec.contractSize;
    const broker = new FuturesBroker({instruments: [spec], deposits: {USD: 1e9}, feePerSideUsd: st.feePerSideUsd, root,
        fillRule: st.fillRule, penetrateTicks: st.penetrateTicks, slippageTicks: st.slippageTicks,
        restingGapFill: st.restingGapFill});
    const long = fast.long;
    let placed = false;
    await broker.subscribeOrderUpdates(name, async (orders) => {
        for (const o of orders) {
            if (o.label === 'x|entry' && o.order_state === 'filled' && !placed) {
                placed = true;
                await broker.placeOrder(name, long ? 'sell_stop_market' : 'buy_stop_market', amount,
                    fast.plannedStop, 'x|stop');
                await broker.placeOrder(name, long ? 'sell_limit' : 'buy_limit', amount, fast.plannedTarget,
                    'x|target');
            }
        }
    });
    const rollAt = new Map(rolls.map((r) => [r.index, r]));
    const months = ['H', 'M', 'U', 'Z', 'H', 'M', 'U', 'Z'];
    const contractName = (k) => `${root}${months[k % months.length]}${4 + Math.floor(k / months.length)}`;
    const decisionBar = fast.e - 1;
    let capBar = Infinity;
    if (capMs !== null) {
        capBar = fast.e + 1;
        while (capBar < bars.length && bars.time[capBar] < bars.time[fast.e] + capMs) capBar++;
    }
    const fills = () => broker.getLedger().filter((x) => x.type === 'fill' && !x.roll);
    const rollOrdinal = rolls.map((r) => r.index);
    broker.heldContract = contractName(rollOrdinal.filter((i) => i <= decisionBar).length);
    for (let i = decisionBar; i < bars.length; i++) {
        const roll = rollAt.get(i);
        if (roll && i > decisionBar) {
            const k = rollOrdinal.indexOf(i);
            broker.bookRoll({time: bars.time[i], instrument: name, oldPrice: roll.oldPrice, newPrice: roll.newPrice,
                from: contractName(k), to: contractName(k + 1)});
            broker.shiftResting(name, roll.shift);
            broker.heldContract = contractName(k + 1);
        }
        if (i === capBar && fills().length === 1) await broker.closeOpenPosition(name);
        broker.process({time: bars.time[i], open: bars.open[i], high: bars.high[i], low: bars.low[i],
            close: bars.close[i]});
        await broker.flushUpdates();
        if (i === decisionBar) await broker.placeOrder(name, long ? 'buy_market' : 'sell_market', amount, 0, 'x|entry');
        if (fills().length >= 2) break;
    }
    const ledger = broker.getLedger();
    const all = ledger.filter((x) => x.type === 'fill');
    const own = fills();
    let net = all.reduce((a, f) => a + f.realized_pnl, 0);
    let fees = all.reduce((a, f) => a + f.fee, 0);
    let reason;
    let exitPrice;
    let exitBar;
    if (own.length > 1) {
        reason = {'x|stop': 'stop', 'x|target': 'target', close_position: 'time_limit'}[own[1].label];
        exitPrice = own[1].price;
        exitBar = Math.round((own[1].time - bars.time[0]) / MINUTE);
    } else {
        // Still open when the data ends: the trade log's mark, the last close with a pretend exit fee
        reason = 'end_of_run';
        exitBar = bars.length - 1;
        exitPrice = bars.close[exitBar];
        net += (long ? 1 : -1) * amount * (exitPrice - broker.getPositionFor(name).average_price);
        fees += st.feePerSideUsd * contracts;
    }
    const risk = amount * Math.abs(fast.plannedEntry - fast.plannedStop);
    return {reason, exitPrice, exitBar, entryPrice: own[0].price, r: (net - fees) / risk, feesR: fees / risk,
        rollFills: all.length - own.length};
}

const MAKE = [
    // label, root, fee, slippage, broker extras, time limit in minutes, bars seed, start price, tick, volatility
    ['ES defaults', 'ES', 2.30, 2, {}, null, 11, 4000, 0.25, 0.0004],
    ['ES touch fills, no slippage, no fee', 'ES', 0, 0, {fillRule: 'touch'}, null, 12, 4000, 0.25, 0.0004],
    ['NQ penetrate_n, 5 ticks of slippage, resting gap fill at the open',
        'NQ', 2.30, 5, {fillRule: 'penetrate_n', penetrateTicks: 3, restingGapFill: 'open'}, null, 13, 16000, 0.25,
        0.0005],
    ['GC with a time limit', 'GC', 2.55, 2, {}, 90, 14, 2000, 0.1, 0.0003],
    ['ES doubled costs and a time limit', 'ES', 4.60, 4, {}, 150, 15, 4000, 0.25, 0.0004],
];

describe('the linear bar scan equals the futures run\'s broker', () => {
    const N = 4000;
    const ROLL_AT = [900, 2100, 3300];

    test.each(MAKE)('%s: 60 random trades give the same exit, prices, R and fees', async (label, root, fee, slip,
        extra, capMinutes, seed, start, tick, vol) => {
        const st = B.costSettings(futuresConfig(root, fee, slip, extra));
        const {bars, rolls} = futuresBars({n: N, seed, start, tick, vol, rollAt: ROLL_AT});
        const ctx = B.buildContext({bars, settings: st, maxHoldMinutes: capMinutes, rolls});
        const random = seededRandom(seed * 7);
        const stats = {stop: 0, target: 0, time_limit: 0, end_of_run: 0, acrossRoll: 0, gapStop: 0, takerTarget: 0};
        for (let i = 0; i < 60; i++) {
            let d;
            if (i < 25) d = ctx.eligible[Math.floor(random() * ctx.eligible.length)];
            else if (i < 50) {
                // Starts in the 20 bars before a roll, with a wider stop, so the roll falls inside the trade
                const roll = ROLL_AT[Math.floor(random() * ROLL_AT.length)];
                d = roll - 2 - Math.floor(random() * 18);
            } else d = N - 2 - Math.floor(random() * 25);
            if (!ctx.eligible.includes(d)) d = ctx.eligible[Math.floor(random() * ctx.eligible.length)];
            const long = random() < 0.5;
            const stopFrac = i >= 25 && i < 50 ? 0.001 + random() * 0.004 : 0.0003 + random() * 0.003;
            const targetR = [1, 1.5, 2, 3, 4][Math.floor(random() * 5)];
            const contracts = 1 + Math.floor(random() * 30);
            const fast = B.simulateTrade(ctx, d, long, stopFrac, targetR);
            const ref = await viaFuturesBroker({bars, rolls, settings: st, root, fast, contracts,
                capMs: capMinutes === null ? null : capMinutes * MINUTE});
            const where = `${label} trade ${i} (d ${d}, ${long ? 'long' : 'short'})`;
            expect([where, ref.reason, ref.exitBar]).toEqual([where, fast.reason, fast.x]);
            expect([where, ref.entryPrice]).toEqual([where, fast.entryPrice]);
            expect([where, ref.exitPrice]).toEqual([where, fast.exitPrice]);
            expect(ref.r).toBeCloseTo(fast.r, 8);
            expect(ref.feesR).toBeCloseTo(fast.feesR, 8);
            const crossed = rolls.filter((r) => r.index > fast.e && r.index <= fast.x).length;
            expect([where, ref.rollFills]).toEqual([where, 2 * crossed]);
            stats[fast.reason]++;
            stats.acrossRoll += crossed > 0 ? 1 : 0;
            if (fast.reason === 'stop' && Math.abs(fast.exitPrice - fast.plannedStop) > slip * tick + 1e-9) {
                stats.gapStop++;
            }
        }
        expect(stats.stop + stats.target + stats.time_limit + stats.end_of_run).toBe(60);
        expect(stats.stop).toBeGreaterThan(0);
        expect(stats.target).toBeGreaterThan(0);
        expect(stats.end_of_run).toBeGreaterThan(0);
        expect(stats.acrossRoll).toBeGreaterThan(12);
        if (capMinutes !== null) expect(stats.time_limit).toBeGreaterThan(0);
    }, 120000);
});

describe('whole-contract sizing of a random futures trade', () => {
    const ES = B.costSettings(futuresConfig('ES', 2.30, 2));
    // Decision close 4000, stop 0.00125 x 4000 = 5 points away: a long stop at 3995, filled at 3994.5 with the slippage
    const FLAT = [4000, 4000.25, 3999.75, 4000];
    const bars = () => {
        const rows = [FLAT, [4000, 4002, 3999, 4001], [4005, 4012, 4004, 4011]];
        const col = (i) => Float64Array.from(rows.map((r) => r[i]));
        return {length: rows.length, time: Float64Array.from(rows.map((_, i) => T0 + i * MINUTE)), open: col(0),
            high: col(1), low: col(2), close: col(3)};
    };
    const contractsAt = (equityUsd, stopFrac = 0.00125) => {
        const ctx = B.buildContext({bars: bars(), settings: ES, sizing: {equityUsd, riskPct: 0.01}});
        return B.simulateTrade(ctx, 0, true, stopFrac, 2);
    };

    test('the run\'s engine sizing, rounded down to whole contracts: the leverage cap, or the risk share', () => {
        // Loss at the stop of one unit: 5.5 points to the stop fill plus the fee as a share of the notional
        // (2.30 / (50 x 4000) x 3994.5 = 0.0459) = 5.5459 USD a unit; ES is 50 units a contract
        // 1,000,000: 1% risk gives 10000 / 5.5459 / 50 = 36.06 contracts, but the 3x leverage cap, 3,000,000 / 4000 =
        // 750 units = 15 contracts
        expect(contractsAt(1000000).contracts).toBe(15);
        expect(contractsAt(200000).contracts).toBe(3);           // the cap 150 units = 3 contracts (the risk share 7)
        expect(contractsAt(100000).contracts).toBe(1);           // the cap 75 units = 1.5, rounded down
        // A stop of 40 points (0.01): 10000 / (40.5 + 0.046) / 50 = 4.93, under the cap of 15
        expect(contractsAt(1000000, 0.01).contracts).toBe(4);
    });

    test('a draw under one contract is not simulated: the scan says so; without sizing it never does', () => {
        expect(contractsAt(50000)).toEqual({contracts: 0});      // the cap 37.5 units is under one contract of 50
        expect(contractsAt(100000, 0.01)).toEqual({contracts: 0});    // 1000 / 40.55 = 24 units
        const plain = B.buildContext({bars: bars(), settings: ES});
        expect(B.simulateTrade(plain, 0, true, 0.00125, 2).contracts).toBeUndefined();
    });

    test('R is the same with or without sizing: it does not depend on the number of contracts', () => {
        const sized = contractsAt(1000000);
        const plain = B.simulateTrade(B.buildContext({bars: bars(), settings: ES}), 0, true, 0.00125, 2);
        const {contracts, ...rest} = sized;
        expect(contracts).toBe(15);
        expect(rest).toEqual(plain);
    });

    test('sizing belongs to a futures run only', () => {
        const btc = B.costSettings({instrument: 'BTC-PERPETUAL', venue: 'deribit', broker: {}});
        expect(() => B.buildContext({bars: bars(), settings: btc, sizing: {equityUsd: 1, riskPct: 0.01}}))
            .toThrow(/belongs to a futures run/);
    });

    test('a deposit that is missing or not above 0, or a risk share of 0, is refused, not sized as NaN', () => {
        for (const sizing of [{equityUsd: undefined, riskPct: 0.01}, {equityUsd: 0, riskPct: 0.01},
            {equityUsd: 1e6, riskPct: 0}]) {
            expect(() => B.buildContext({bars: bars(), settings: ES, sizing}))
                .toThrow(/needs the run's startingEquity/);
        }
    });

    const profile = {longs: 6, shorts: 6, pools: {long: [{stopFrac: 0.001, targetR: 2}, {stopFrac: 0.01, targetR: 2}],
        short: [{stopFrac: 0.001, targetR: 2}, {stopFrac: 0.01, targetR: 2}]}};
    const market = () => futuresBars({n: 6000, seed: 21, start: 4000, tick: 0.25, vol: 0.0003, rollAt: [2000, 4000]});

    test('a seed skips and redraws the draws that size to zero, and counts them', () => {
        const {bars: b, rolls} = market();
        // 100,000 USD at 1%: a 4-point stop sizes to a contract or more, a 40-point stop (0.01) to none
        const ctx = B.buildContext({bars: b, settings: ES, rolls, sizing: {equityUsd: 100000, riskPct: 0.01}});
        const made = B.generateSeedTrades(ctx, profile, 5);
        expect(made.trades).toHaveLength(12);
        expect(made.skipped).toBeGreaterThan(0);
        expect(made.draws).toBeGreaterThanOrEqual(12 + made.skipped);
        for (const t of made.trades) {
            expect(t.contracts).toBeGreaterThanOrEqual(1);
            expect(Math.abs(t.plannedEntry - t.plannedStop) / t.plannedEntry).toBeLessThan(0.002);
        }
        // Without sizing every draw stands and none is counted
        const free = B.generateSeedTrades(B.buildContext({bars: b, settings: ES, rolls}), profile, 5);
        expect(free.skipped).toBe(0);
        expect(free.trades).toHaveLength(12);
    });

    test('an account too small for one contract places nothing, and the error says why', () => {
        const {bars: b} = market();
        const ctx = B.buildContext({bars: b, settings: ES, sizing: {equityUsd: 50000, riskPct: 0.01}});
        expect(() => B.generateSeedTrades(ctx, profile, 5)).toThrow(/sized to zero contracts/);
    });

    test('the distribution reports the skipped draws, in the diagnostics and as a warning', () => {
        const {bars: b, rolls} = market();
        const rows = [];
        for (let i = 0; i < 12; i++) {
            rows.push({side: i < 6 ? 'long' : 'short', r_multiple: 0, planned_entry: 4000,
                planned_stop: i < 6 ? 3996 : 4004, planned_target: i < 6 ? 4008 : 3992, open_at_end: false,
                holding_minutes: 30, entry_ms: T0 + i, exit_ms: T0 + i + 1, exit_reason: 'target', trade_id: i + 1});
        }
        rows[0].planned_stop = 3960;                       // one 40-point stop in the pool of the longs
        rows[6].planned_stop = 4040;
        const input = {bars: b, settings: ES, trades: rows};
        const sized = B.runRandomEntry(input, {seeds: 20, masterSeed: 3, rolls,
            sizing: {equityUsd: 100000, riskPct: 0.01}});
        expect(sized.diagnostics.zero_contract_draws).toBeGreaterThan(0);
        expect(sized.diagnostics.zero_contract_draws_share).toBeGreaterThan(0);
        expect(sized.warnings.join(' ')).toMatch(/sized to zero whole contracts on a fixed account of USD 100000/);
        const roomy = B.runRandomEntry(input, {seeds: 20, masterSeed: 3, rolls,
            sizing: {equityUsd: 1000000, riskPct: 0.01}});
        expect(roomy.diagnostics).toMatchObject({zero_contract_draws: 0, zero_contract_draws_share: 0});
        expect(roomy.warnings.join(' ')).not.toMatch(/zero whole contracts/);
        // R is size-free: the same seeds give the same trades when nothing is skipped
        const plain = B.runRandomEntry(input, {seeds: 20, masterSeed: 3, rolls});
        expect(plain.diagnostics.zero_contract_draws).toBeUndefined();
        expect(roomy.expectancy_r.distribution).toEqual(plain.expectancy_r.distribution);
    });
});
