/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Variant V03 (docs/variant-zone-break.md) end to end: the real TradingLogic replayed on synthetic 1-minute bars
// through the simulated broker (src/backtest/runner.js), and the `zoneTradeMode` config key of the backtest command.
// Timeframes HTF 15, ITF 5, LTF 1 minutes, as in the runner tests. No network, no real data.

const fs = require('fs');
const os = require('os');
const path = require('path');

const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {runBacktest, hashJson} = require('../src/backtest/runner');
const {normaliseConfig, engineParams, trialInput} = require('../scripts/backtest/run');
const {MINUTE, TIMEFRAMES, INSTRUMENT, PathBuilder, warmupSentinel, toStore} = require('./fixtures/backtest-scenario');

const TF_LIST = [TIMEFRAMES.HTF, TIMEFRAMES.ITF, TIMEFRAMES.LTF];
const BREAK = Object.freeze({zoneTradeMode: 'break_retest'});

/**
 * Warm-up as in the runner scenario: on the LTF a supply base 107-108 (wicks 106.5-108.5: supply, proximal 107,
 * distal 108.5), a drop, a demand base 100-101 and a small rally to 103. The replay climbs to 106 without touching
 * the supply zone, then one bar closes at 110, beyond its distal line: the break. `after` adds the bars after it.
 * Every bar after the warm-up is a ramp (exciting), so no new zone forms. The trade: buy limit 108.5, stop 106 (107
 * minus a 2-tick buffer; 0.1 ATR is smaller), target 116 (3R, plan1).
 */
function breakScenario(after) {
    const p = new PathBuilder();
    p.ramp(130, 15);
    p.ramp(134, 5).ramp(126, 5).ramp(131, 5);
    p.ramp(135, 5).ramp(127, 5).ramp(130, 5);
    p.ramp(80, 15);
    p.ramp(84, 5).ramp(76, 5).ramp(81, 5);
    p.ramp(85, 5).ramp(77, 5).ramp(80, 5);
    p.ramp(95, 15).ramp(90, 10).ramp(102, 15).ramp(97, 10).ramp(106, 13);
    p.base(2, 107, 108);
    p.ramp(100, 6);
    p.base(2, 100, 101);
    p.ramp(103, 3);
    const replayFrom = p.t;
    p.ramp(106, 3);
    const breakTime = p.t;
    p.bar(106, 110, 106, 110);
    after(p);
    // A few quiet bars so every event of the last scenario bar is replayed
    p.ramp(p.price + 0.5, 1).ramp(p.price - 0.5, 1);
    return {bars: p.bars, replayFrom: replayFrom, breakTime: breakTime, end: p.t};
}

async function replay(s, params = BREAK) {
    const store = toStore([warmupSentinel(s.replayFrom)].concat(s.bars));
    const c = new HistoricalDataConnector({instrument: INSTRUMENT, timeframes: TF_LIST, replayFrom: s.replayFrom,
        store: store});
    return runBacktest({connector: c, timeframes: TIMEFRAMES, params: params});
}

const placements = (result) => result.requests.filter((r) => r.method === 'placeOrder');
const fills = (result) => result.ledger.filter((e) => e.type === 'fill');
const entryLabel = (result) => result.decisions[0].uid + '|entry';

// Retest: one bar up to 110.5 (the limit is placed at its close), one down to 108 (fills 108.5), then the target
const RETEST = (p) => p.ramp(110.5, 1).ramp(108, 1).ramp(117, 6);

describe('break and retest, replayed', () => {
    test('supply break then retest long: decided at the break close, filled at the line, target hit', async () => {
        const s = breakScenario(RETEST);
        const result = await replay(s);
        expect(result.decisions).toHaveLength(1);
        const d = result.decisions[0];
        expect(d.time).toBe(s.breakTime + MINUTE);
        expect(d.direction).toBe('buy');
        expect(d.breakRetest).toEqual(expect.objectContaining({zoneType: 'supply', proximal: 107, distal: 108.5,
            breakTime: s.breakTime, breakClose: 110}));
        expect(d.uid).toBe(`S:106|E:108.5|T:116|${s.breakTime / 1000}|${d.breakRetest.zoneTime / 1000}`);
        // The limit goes out at the close of the next LTF bar (the queue is placed before the new decisions)
        const entry = placements(result).find((r) => r.args[4] === entryLabel(result));
        expect(entry.time).toBe(s.breakTime + 2 * MINUTE);
        expect(entry.args.slice(0, 2)).toEqual([INSTRUMENT, 'buy_limit']);
        expect(entry.args[3]).toBe(108.5);
        const f = fills(result);
        expect(f.map((x) => [x.label.split('|').pop(), x.price])).toEqual([['entry', 108.5], ['target', 116]]);
        // The bar that filled the entry closed back below the line: the trade stands. The only cancels are the
        // bracket's clean-up after the target filled
        const cancels = result.requests.filter((r) => r.method === 'cancelByLabel');
        expect(cancels.length).toBeGreaterThan(0);
        expect(cancels.every((r) => r.time >= f[1].time)).toBe(true);
    });

    test('no retest inside the window: the resting entry is cancelled after 8 closed bars, never filled', async () => {
        const s = breakScenario((p) => {
            p.ramp(110.5, 1);
            for (let i = 0; i < 4; i++) {
                p.ramp(109.5, 1).ramp(110.5, 1);
            }
            // Price comes back to the line after the window
            p.ramp(108, 1).ramp(107.5, 1);
        });
        const result = await replay(s);
        const cancel = result.requests.find((r) => r.method === 'cancelByLabel' && r.args[0] === entryLabel(result));
        expect(cancel.time).toBe(s.breakTime + 9 * MINUTE);
        expect(fills(result)).toEqual([]);
    });

    test('a close back inside the zone before the fill removes the bracket before it is ever placed', async () => {
        const s = breakScenario((p) => p.ramp(108, 1).ramp(112, 2).ramp(108, 2));
        const result = await replay(s);
        expect(result.decisions).toHaveLength(1);
        expect(placements(result)).toEqual([]);
        expect(fills(result)).toEqual([]);
    });

    test('a gap through the entry fills the resting limit at its price; the stop then closes the trade', async () => {
        const s = breakScenario((p) => p.ramp(110.5, 1).bar(107, 108.4, 106.5, 108.2).ramp(105, 2));
        const result = await replay(s);
        const f = fills(result);
        expect(f[0].label).toBe(entryLabel(result));
        expect(f[0].price).toBe(108.5);
        expect(f[0].time).toBe(s.breakTime + 2 * MINUTE);
        // The stop (106) is sold through with the broker's slippage
        expect(f[1].label.split('|').pop()).toBe('stop');
        expect(f[1].price).toBeLessThanOrEqual(106);
    });

    test('the reversal rules on the same bars never trade the break', async () => {
        for (const params of [{}, {zoneTradeMode: 'reversal'}]) {
            const result = await replay(breakScenario(RETEST), params);
            expect(result.decisions.some((d) => d.breakRetest)).toBe(false);
            expect(placements(result).some((r) => r.args[3] === 108.5 && r.args[1] === 'buy_limit')).toBe(false);
        }
    });

    test('no lookahead: different bars after the order went out change no earlier decision or request', async () => {
        const a = breakScenario(RETEST);
        const b = breakScenario((p) => p.ramp(110.5, 1).ramp(100, 3).ramp(95, 3));
        const t = a.breakTime + 2 * MINUTE;
        expect(b.bars.filter((x) => x.time < t)).toEqual(a.bars.filter((x) => x.time < t));
        const ra = await replay(a);
        const rb = await replay(b);
        const upTo = (list) => list.filter((x) => x.time <= t);
        expect(upTo(rb.decisions)).toEqual(upTo(ra.decisions));
        expect(upTo(rb.requests)).toEqual(upTo(ra.requests));
        expect(upTo(ra.requests).length).toBeGreaterThan(0);
        // ... and the runs do differ later
        expect(rb.ledger).not.toEqual(ra.ledger);
    });
});

describe('the zoneTradeMode config key', () => {
    let dir;
    let manifest;
    beforeAll(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zonebreak-config-'));
        manifest = path.join(dir, 'manifest.json');
        fs.writeFileSync(manifest, JSON.stringify({files: {}}));
    });
    afterAll(() => fs.rmSync(dir, {recursive: true, force: true}));

    // The pre-registered baseline config (docs/variant-zone-break.md) without the funding file
    const raw = (extra) => Object.assign({family: 'zone-baseline', purpose: 'pin', instrument: 'BTC-PERPETUAL',
        data: {manifest: manifest}, from: '2019-05-01', to: '2025-12-01', timeframes: 'daily',
        startingEquityBTC: 1}, extra);
    const input = (cfg) => trialInput(cfg, hashJson(cfg), 'x', {family: 'f', purpose: 'p', dataRoot: dir});

    // trialInput(...).paramHash of `raw()` measured on master at 54363d7, before this variant
    const MASTER_PARAM_HASH = '383fcc92c8b9249c431c5d34061684007be0275a532dfa6bb05cf633c5cb2558';

    test('absent or reversal: the normalised config, its hash and the parameter hash are master\'s', () => {
        const base = normaliseConfig(raw());
        expect(normaliseConfig(raw({zoneTradeMode: 'reversal'}))).toEqual(base);
        expect(hashJson(normaliseConfig(raw({zoneTradeMode: 'reversal'})))).toBe(hashJson(base));
        expect(Object.prototype.hasOwnProperty.call(base, 'zoneTradeMode')).toBe(false);
        expect(Object.prototype.hasOwnProperty.call(engineParams(base), 'zoneTradeMode')).toBe(false);
        expect(input(base).paramHash).toBe(MASTER_PARAM_HASH);
        expect(input(normaliseConfig(raw({zoneTradeMode: 'reversal'}))).paramHash).toBe(MASTER_PARAM_HASH);
    });

    test('break_retest reaches the normalised config, the engine parameters and the trial record', () => {
        const cfg = normaliseConfig(raw(BREAK));
        expect(cfg.zoneTradeMode).toBe('break_retest');
        expect(engineParams(cfg).zoneTradeMode).toBe('break_retest');
        const rec = input(cfg);
        expect(rec.params.zoneTradeMode).toBe('break_retest');
        expect(rec.paramHash).not.toBe(MASTER_PARAM_HASH);
        // Only the mode differs from the baseline
        const base = normaliseConfig(raw());
        expect(Object.assign({}, cfg, {zoneTradeMode: undefined})).toEqual(Object.assign({}, base,
            {zoneTradeMode: undefined}));
    });

    test.each([
        [{zoneTradeMode: 'breakout'}, 'Config zoneTradeMode must be one of reversal, break_retest; got breakout'],
        [{zoneTradeMode: 'break_retest', exitPlan: 'zone_target'},
            'Config zoneTradeMode break_retest needs an exit plan with an R target (plan1 or plan2)'],
        [{zoneTradeMode: 'break_retest', sizingMode: 'legacy'},
            'Config zoneTradeMode break_retest needs sizingMode spec'],
        [{zoneTradeMode: 'break_retest', strategy: 'tsmom'}, 'Config zoneTradeMode applies to the zones strategy only'],
        [{zoneTradeMode: 'reversal', strategy: 'carry'}, 'Config zoneTradeMode applies to the zones strategy only'],
    ])('%p is refused', (extra, message) => {
        expect(() => normaliseConfig(raw(extra))).toThrow(message);
    });

    test('strategy zones may name the mode', () => {
        expect(normaliseConfig(raw({strategy: 'zones', zoneTradeMode: 'break_retest'})).zoneTradeMode)
            .toBe('break_retest');
    });
});
