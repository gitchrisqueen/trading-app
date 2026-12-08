/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The random-entry baselines on a CME futures run (issue #466): the cost settings of ES, NQ and GC, a random trade
 * priced in USD per contract on hand-worked bars (a target, a stop, a roll), the roll bookkeeping of a real series,
 * and a finished futures run folder through the baselines command's code. Synthetic fixtures only; no network and no
 * real CME data. The BTC baselines are pinned elsewhere (backtest.baselines*.unit.test.js) and must not move.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const B = require('../src/backtest/baselines');
const {normaliseConfig, runFromConfig} = require('../scripts/backtest/run');
const {TIMEFRAMES} = require('./fixtures/backtest-scenario');
const {ZONE_LINE_EXITS} = require('./fixtures/harness');
const {writeCmeScenario, BASIS} = require('./fixtures/cme-scenario');

const MINUTE = 60000;
const T0 = Date.UTC(2024, 0, 8, 15, 0);
const CLEAN_GIT = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};

const futuresConfig = (root = 'ES', fee = 2.30, slippageTicks = 2, broker = {}) => ({instrument: `${root}-DATED`,
    venue: 'cme', cmeFutures: {dataset: 'data/cme', root, feePerSideUsd: fee},
    broker: Object.assign({fillRule: 'trade_through', slippageTicks}, broker)});

describe('the cost settings of a futures run', () => {
    test.each([['ES', 0.25, 50, 2.30], ['NQ', 0.25, 20, 2.30], ['GC', 0.1, 100, 2.55]])(
        '%s: tick %s, %s USD a point, %s USD a contract a side, the stated slippage', (root, tick, point, fee) => {
            expect(B.costSettings(futuresConfig(root, fee))).toEqual({instrument: `${root}-DATED`, linear: true,
                settlementCurrency: 'USD', tickSize: tick, contractSize: point, feePerSideUsd: fee,
                slippageTicks: 2, fillRule: 'trade_through', penetrateTicks: 2, restingGapFill: 'limit',
                sameBarMode: 'pessimistic', fundingRate8h: 0});
        });

    test('the doubled costs of the pre-registration are read as they are stated', () => {
        expect(B.costSettings(futuresConfig('GC', 5.10, 4))).toMatchObject({feePerSideUsd: 5.10, slippageTicks: 4});
    });

    test('the fee and the slippage are stated, never defaulted', () => {
        const noFee = futuresConfig();
        delete noFee.cmeFutures.feePerSideUsd;
        expect(() => B.costSettings(noFee)).toThrow(/states cmeFutures.feePerSideUsd/);
        expect(() => B.costSettings(futuresConfig('ES', -1))).toThrow(/states cmeFutures.feePerSideUsd/);
        const noSlip = futuresConfig();
        delete noSlip.broker.slippageTicks;
        expect(() => B.costSettings(noSlip)).toThrow(/states broker.slippageTicks/);
    });

    test('the fill rules the scan does not implement are refused, as for any run', () => {
        expect(() => B.costSettings(futuresConfig('ES', 2.3, 2, {fillRule: 'wish'}))).toThrow(/Unknown fillRule/);
        expect(() => B.costSettings(futuresConfig('ES', 2.3, 2, {restingGapFill: 'wish'})))
            .toThrow(/Unknown restingGapFill/);
        expect(() => B.costSettings(futuresConfig('ES', 2.3, 2, {sameBarMode: 'optimistic'})))
            .toThrow(/sameBarMode optimistic is not supported/);
    });

    test('a BTC run has no linear flag and keeps its rate fees', () => {
        const btc = B.costSettings({instrument: 'BTC-PERPETUAL', venue: 'deribit', broker: {}});
        expect(btc.linear).toBeUndefined();
        expect(btc).toMatchObject({settlementCurrency: 'BTC', takerFee: expect.any(Number)});
        expect(btc.feePerSideUsd).toBeUndefined();
    });
});

/** Minute bars from `[open, high, low, close]` rows, from T0. */
function barsOf(rows) {
    const col = (i) => Float64Array.from(rows.map(r => r[i]));
    return {length: rows.length, time: Float64Array.from(rows.map((_, i) => T0 + i * MINUTE)), open: col(0),
        high: col(1), low: col(2), close: col(3)};
}

const ES = B.costSettings(futuresConfig());
// ES: one point is 50 USD, the tick 0.25, the fee 2.30 a side, the slippage 2 ticks = 0.5 points.
// Decision on bar 0's close 4000; stop 20 ticks = 5 points away (stopFrac 0.00125), target 2R = 10 points away.
const STOP_FRAC = 0.00125;
const run = (rows, long, rolls = [], settings = ES, entryFill = 'market', maxHoldMinutes = null) => {
    const ctx = B.buildContext({bars: barsOf(rows), settings, entryFill, maxHoldMinutes, rolls});
    return B.simulateTrade(ctx, 0, long, STOP_FRAC, 2);
};
const FLAT = [4000, 4000.25, 3999.75, 4000];

describe('a random trade on a futures contract, priced in USD per contract', () => {
    test('a long that reaches its target: points times 50, two fees, risk of 250 USD', () => {
        // Entry bar 1 opens 4000 (fills 4000.5); bar 2 trades through 4010.25 and fills the target at 4010
        const t = run([FLAT, [4000, 4002, 3999, 4001], [4005, 4012, 4004, 4011]], true);
        expect(t).toMatchObject({reason: 'target', long: true, plannedEntry: 4000, plannedStop: 3995,
            plannedTarget: 4010, entryPrice: 4000.5, exitPrice: 4010, openAtEnd: false});
        expect(t.r).toBeCloseTo(((4010 - 4000.5) * 50 - 2 * 2.30) / 250, 12);       // 1.8816
        expect(t.feesR).toBeCloseTo(4.6 / 250, 12);
        expect(t.fundingR).toBe(0);
    });

    test('a long that is stopped out: the stop less the slippage', () => {
        const t = run([FLAT, [4000, 4002, 3999, 4001], [4001, 4002, 3994, 3996]], true);
        expect(t).toMatchObject({reason: 'stop', exitPrice: 3994.5});
        expect(t.r).toBeCloseTo(((3994.5 - 4000.5) * 50 - 4.6) / 250, 12);          // -1.2184
    });

    test('a short mirrors it: entry less the slippage, target below, stop above plus the slippage', () => {
        const win = run([FLAT, [4000, 4001, 3998, 3999], [3995, 3996, 3988, 3990]], false);
        expect(win).toMatchObject({reason: 'target', long: false, plannedStop: 4005, plannedTarget: 3990,
            entryPrice: 3999.5, exitPrice: 3990});
        expect(win.r).toBeCloseTo(((3999.5 - 3990) * 50 - 4.6) / 250, 12);          // 1.8816
        const loss = run([FLAT, [4000, 4001, 3998, 3999], [3999, 4006, 3998, 4004]], false);
        expect(loss).toMatchObject({reason: 'stop', exitPrice: 4005.5});
        expect(loss.r).toBeCloseTo(((3999.5 - 4005.5) * 50 - 4.6) / 250, 12);       // -1.2184
    });

    test('a fee is charged on the entry bar stop too, and the maker-open bound pays the fee but no slippage', () => {
        const stopped = run([FLAT, [4000, 4002, 3994, 3996]], true);
        expect(stopped).toMatchObject({reason: 'stop', exitPrice: 3994.5});
        const bound = run([FLAT, [4000, 4002, 3999, 4001], [4005, 4012, 4004, 4011]], true, [], ES, 'maker_open');
        expect(bound.entryPrice).toBe(4000);
        expect(bound.r).toBeCloseTo(((4010 - 4000) * 50 - 4.6) / 250, 12);          // 1.9816
    });

    test('a trade open at the end is marked at the last close with its exit fee', () => {
        const t = run([FLAT, [4000, 4002, 3999, 4001], [4001, 4003, 4000, 4002]], true);
        expect(t).toMatchObject({reason: 'end_of_run', openAtEnd: true, exitPrice: 4002});
        expect(t.r).toBeCloseTo(((4002 - 4000.5) * 50 - 4.6) / 250, 12);
    });

    test('the time limit closes a trade at the next open less the slippage', () => {
        const rows = [FLAT, [4000, 4002, 3999, 4001], [4001, 4003, 4000, 4002], [4002, 4003, 4001, 4002],
            [4003, 4004, 4002, 4003]];
        const t = run(rows, true, [], ES, 'market', 2);
        expect(t).toMatchObject({reason: 'time_limit', exitPrice: 4001.5});
    });

    test('gold: 100 USD a point, tick 0.1, a different fee', () => {
        const gc = B.costSettings(futuresConfig('GC', 2.55));
        const rows = [[2000, 2000.1, 1999.9, 2000], [2000, 2001, 1999.5, 2000.5], [2001, 2011, 2000, 2008]];
        const ctx = B.buildContext({bars: barsOf(rows), settings: gc});
        const t = B.simulateTrade(ctx, 0, true, 0.0025, 2);     // stop 5 points, target 10 points
        expect(t).toMatchObject({reason: 'target', plannedStop: 1995, plannedTarget: 2010, entryPrice: 2000.2});
        expect(t.r).toBeCloseTo(((2010 - 2000.2) * 100 - 5.10) / 500, 12);
    });
});

describe('a roll inside a random trade', () => {
    // Bar 3 is the first bar of the next contract. The old contract's roll price is 4004, the new one's 4006 (a raw
    // gap of 2): both fills are moved 0.5 against the long, and the stop and the target move up by the gap.
    const ROLL = {index: 3, shift: 2, oldPrice: 4004, newPrice: 4006};
    const rows = [FLAT, [4000, 4002, 3999, 4001], [4001, 4004, 4000, 4003], [4006, 4008, 4005, 4007],
        [4008, 4013, 4007, 4012]];

    test('the old leg is closed, the new one opened, each with the slippage and the fee; the target moves', () => {
        const t = run(rows, true, [ROLL]);
        // 3.0 points on the first contract (4003.5 - 4000.5), then 4012 - 4006.5 = 5.5 on the second; four fills
        expect(t).toMatchObject({reason: 'target', exitPrice: 4012, plannedStop: 3995, plannedTarget: 4010});
        expect(t.r).toBeCloseTo(((3.0 + 5.5) * 50 - 4 * 2.30) / 250, 12);           // 1.6632
        expect(t.feesR).toBeCloseTo(9.2 / 250, 12);
    });

    test('the stop moves by the same gap: a bar that would not have stopped the old level does', () => {
        // The raw stop is 3997 after the roll; bar 3 trades down to 3996.5
        const low = rows.map(r => r.slice());
        low[3] = [4006, 4008, 3996.5, 4007];
        const t = run(low, true, [ROLL]);
        expect(t).toMatchObject({reason: 'stop', exitPrice: 3996.5});
        expect(t.r).toBeCloseTo(((3.0 + (3996.5 - 4006.5)) * 50 - 9.2) / 250, 12);
        // without the roll's shift the same bar stays above the original stop of 3995
        const noShift = run(low, true, [{index: 3, shift: 0, oldPrice: 4004, newPrice: 4006}]);
        expect(noShift.reason).not.toBe('stop');
    });

    test('a short pays the fills the other way', () => {
        const t = run([FLAT, [4000, 4001, 3998, 3999], [3999, 4000, 3996, 3997], [3999, 4000, 3997, 3998],
            [3996, 3998, 3987, 3988]], false, [{index: 3, shift: 2, oldPrice: 3998, newPrice: 4000}]);
        // 3999.5 - 3998.5 = 1.0 on the first contract, then 3999.5 - 3992 = 7.5: the target 3990 moved to 3992
        expect(t).toMatchObject({reason: 'target', exitPrice: 3992});
        expect(t.r).toBeCloseTo(((1.0 + 7.5) * 50 - 9.2) / 250, 12);
    });

    test('a roll after the trade closed, or before it entered, changes nothing', () => {
        const base = run(rows.slice(0, 3).concat([[4005, 4012, 4004, 4011]]), true);
        const before = run(rows.slice(0, 3).concat([[4005, 4012, 4004, 4011]]), true, [{index: 1, shift: 2,
            oldPrice: 1, newPrice: 1}]);
        const after = run(rows.slice(0, 3).concat([[4005, 4012, 4004, 4011]]), true, [{index: 9, shift: 2,
            oldPrice: 1, newPrice: 1}]);
        expect(before).toEqual(base);
        expect(after).toEqual(base);
    });

    test('a decision on the bar before a roll is never drawn, and rolls are for a linear contract only', () => {
        const ctx = B.buildContext({bars: barsOf(rows), settings: ES, rolls: [ROLL]});
        expect(Array.from(ctx.eligible)).toEqual([0, 1, 3]);
        const plain = B.buildContext({bars: barsOf(rows), settings: ES});
        expect(Array.from(plain.eligible)).toEqual([0, 1, 2, 3]);
        expect(() => B.buildContext({bars: barsOf(rows), settings: B.costSettings({instrument: 'BTC-PERPETUAL',
            venue: 'deribit', broker: {}}), rolls: [ROLL]})).toThrow(/inverse contract has none/);
    });
});

describe('the baselines of a finished futures run', () => {
    let dir;
    let fixture;
    let result;
    let doc;

    const config = (extra = {}) => Object.assign({cmeFutures: {dataset: fixture.dataset, root: 'ES',
        feePerSideUsd: 2.30}, from: fixture.from, to: fixture.to, timeframes: TIMEFRAMES,
    broker: {fillRule: 'trade_through', slippageTicks: 2}, startingEquity: 1000000, contextRules: 'legacy'},
    ZONE_LINE_EXITS, extra);

    beforeAll(async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baselines-futures-'));
        fixture = writeCmeScenario(path.join(dir, 'cme'));
        result = await runFromConfig(normaliseConfig(config()), {out: path.join(dir, 'runs'), runId: 'es',
            trial: {family: 'f', purpose: 'baselines futures test', writer: 'w', trialsDir: path.join(dir, 'trials'),
                git: CLEAN_GIT}});
        doc = B.computeBaselines(result.dir, {seeds: 30});
    }, 120000);

    afterAll(() => {
        console.warn.mockRestore();
        fs.rmSync(dir, {recursive: true, force: true});
    });

    test('random entry applies, with the futures settings of the run and USD results', () => {
        expect(doc).toMatchObject({random_entry_applies: true, run_id: 'es', settings: {linear: true,
            feePerSideUsd: 2.30, slippageTicks: 2, contractSize: 50, tickSize: 0.25, settlementCurrency: 'USD'}});
        expect(doc.strategy).toMatchObject({trades: 1});
        expect(doc.random_entry).toMatchObject({trades_per_seed: 1, seeds_count: 30, entry_fill: 'market'});
        expect(doc.random_entry_entry_cost_bound.entry_fill).toBe('maker_open');
        expect(doc.random_entry.expectancy_r.distribution.n).toBe(30);
        expect(doc.random_entry.weekly_mean_r.values.length).toBeGreaterThan(0);
    });

    test('the draws are sized in whole contracts on the run\'s deposit; skipped ones are counted (#493)', () => {
        // USD 1,000,000 at 1% risk is far above one ES contract: no draw sizes to zero
        expect(doc.random_entry.diagnostics).toMatchObject({zero_contract_draws: 0, zero_contract_draws_share: 0});
        expect(doc.random_entry_entry_cost_bound.diagnostics.zero_contract_draws).toBe(0);
        expect(B.renderBaselinesSection(doc))
            .toMatch(/Draws skipped for sizing to zero whole contracts: 0 \(0\.0% of the draws\)/);
        expect(doc.warnings.join(' ')).toMatch(/rounds each draw's size down to whole contracts as the run does/);
        expect(doc.warnings.join(' ')).not.toMatch(/riskSizing/);
    });

    test('a run that sized with riskSizing is told its zero-contract skips are only approximate', () => {
        const w = B.runWarnings({exitMix: {}, trades: 3, config: {riskSizing: {}}, fundingModelled: false,
            futures: true, rolls: 1});
        expect(w.join(' ')).toMatch(/sized with riskSizing .* fixed risk share/);
    });

    test('the perpetual holds are not made for a futures run, and the document says so', () => {
        expect(doc.buy_and_hold).toBeNull();
        expect(doc.strategy_beside).toBeNull();
        expect(doc.buy_and_hold_reason).toMatch(/coin-margined perpetual/);
        expect(doc.warnings.join(' ')).toMatch(/A futures run: the random trades are priced in USD per contract/);
        expect(doc.warnings.join(' ')).not.toMatch(/Funding was not modelled/);
    });

    test('the profit score reads the same futures run: its bars load and its trade is the run trade', () => {
        const {runTrades} = require('../src/backtest/score');
        const read = runTrades(result.dir, {});
        expect(read.check).toMatchObject({name: 'bars_loaded', ok: true});
        expect(read.trades).toHaveLength(1);
        expect(read.trades[0].r_multiple).toBeCloseTo(result.trades[0].r_multiple, 9);
    });

    test('the same run gives the same baselines twice', () => {
        expect(B.computeBaselines(result.dir, {seeds: 30})).toEqual(doc);
    });

    test('the file and the report section are written, and the console line is the usual one', () => {
        const out = fs.mkdtempSync(path.join(dir, 'copy-'));
        for (const f of fs.readdirSync(result.dir)) fs.copyFileSync(path.join(result.dir, f), path.join(out, f));
        B.writeBaselines(out, doc);
        expect(JSON.parse(fs.readFileSync(path.join(out, 'baselines.json'), 'utf8')).settings.linear).toBe(true);
        const report = fs.readFileSync(path.join(out, 'report.md'), 'utf8');
        expect(report).toMatch(/## Random entry/);
        expect(report).toMatch(/a futures run has none/);
        expect(report).not.toMatch(/Hold the coin/);
        expect(B.summarise(doc)).toMatch(/\[baselines\] es: expectancy .* R against random-entry 95th percentile/);
    });

    test('a data folder that changed since the run is refused, as for any run', () => {
        const manifest = path.join(fixture.dataset, 'manifest.json');
        const original = fs.readFileSync(manifest, 'utf8');
        fs.writeFileSync(manifest, `${original}\n`);
        try {
            expect(() => B.computeBaselines(result.dir, {seeds: 5})).toThrow(/data manifest does not match the run/);
        } finally {
            fs.writeFileSync(manifest, original);
        }
    });

    test('the rolls of a window that holds one: the first bar of the new contract, its prices and the shift', () => {
        const manifest = JSON.parse(fs.readFileSync(path.join(result.dir, 'manifest.json'), 'utf8'));
        const from = Date.parse('2023-12-01T00:00:00Z');
        const to = fixture.scenario.replayFrom;
        const loaded = B.loadRunBars({config: manifest.config, manifest, window: {from_ms: from, to_ms: to}});
        expect(loaded.rolls).toHaveLength(1);
        const [roll] = loaded.rolls;
        // The old contract's reference close is 100 and the new one's 102.5: a gap of 2.5 moves a resting level up
        expect(roll).toMatchObject({shift: BASIS, oldPrice: 100, newPrice: 100 + BASIS});
        expect(loaded.bars.time[roll.index]).toBeGreaterThan(Date.parse('2023-12-06T23:00:00Z'));
        expect(loaded.bars.time[roll.index - 1]).toBeLessThan(loaded.bars.time[roll.index]);
        // A window that starts after the roll has none
        expect(B.loadRunBars({config: manifest.config, manifest, window: {from_ms: to - MINUTE * 3, to_ms: to}})
            .rolls).toEqual([]);
    });

    test('a run manifest that does not say where its data was loaded from cannot rebuild the series', () => {
        const manifest = JSON.parse(fs.readFileSync(path.join(result.dir, 'manifest.json'), 'utf8'));
        delete manifest.data.loaded_from;
        expect(() => B.loadRunBars({config: manifest.config, manifest, window: {from_ms: 0, to_ms: 1}}))
            .toThrow(/no data.loaded_from/);
    });

    test('the rolls are kept in bar order whatever order they come in', () => {
        const rows = [FLAT, [4000, 4002, 3999, 4001], [4001, 4004, 4000, 4003], [4006, 4008, 4005, 4007],
            [4008, 4013, 4007, 4012], [4012, 4014, 4010, 4013]];
        const a = {index: 3, shift: 2, oldPrice: 4004, newPrice: 4006};
        const b = {index: 5, shift: 1, oldPrice: 4012, newPrice: 4013};
        const ctx = B.buildContext({bars: barsOf(rows), settings: ES, rolls: [b, a]});
        expect(ctx.rolls.map(r => r.index)).toEqual([3, 5]);
    });

    test('a run with no trade has no random entry and no hold: it says why', async () => {
        const quiet = await runFromConfig(normaliseConfig(config({to: new Date(Date.parse(fixture.from) + 2 * MINUTE)
            .toISOString()})), {out: path.join(dir, 'runs'), runId: 'es-quiet', trial: {family: 'f',
            purpose: 'baselines futures quiet', writer: 'w', trialsDir: path.join(dir, 'trials'), git: CLEAN_GIT}});
        const none = B.computeBaselines(quiet.dir, {seeds: 5});
        expect(none).toMatchObject({random_entry_applies: false, random_entry_reason_code: 'no_trades',
            random_entry: null, risk_based: null, settings: {linear: true}});
        expect(none.buy_and_hold_reason).toMatch(/coin-margined perpetual/);
        expect(B.renderBaselinesSection(none)).toMatch(/\*\*Does not apply\.\*\* The run took no trade/);
        expect(B.summarise(none)).toMatch(/the random-entry baseline does not apply\. The run took no trade/);
    });
});
