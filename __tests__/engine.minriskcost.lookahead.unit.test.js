/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The end-to-end lookahead test (E06b, docs/eval-code.md, "Lookahead test") with the cost-aware minimum risk on
 * (variant V13, issue #180). The filter reads only the bracket's planned entry, stop and entry order type, the tick
 * size and its parameters, all known when the bracket is queued. This checks it the way E06b checks every strategy:
 * changing the bars from a cut time T on must not change anything the run emitted before T.
 *
 * Scenario: E06b's zones scenario (seeded 1-minute bars, hourly preset, seed 8) with minRiskCostMultiple 6 at the
 * default costs. The bracket decided at 04:30 risks 5.7 round-trip costs and is blocked; two brackets are queued (one
 * bracket per zone pair since issue #193), and both trades of the scenario still happen (05:43 to 05:48, and 11:33 to
 * 13:53).
 */

const {syntheticBars} = require('./fixtures/replay-synthetic');
const {warmupSentinel} = require('./fixtures/backtest-scenario');
const {HOUR, DAY, KINDS, Workspace, runOriginal, runChanged, firstDifference, activityBefore} =
    require('./fixtures/lookahead');

jest.setTimeout(180000);

const utc = (day, hour, minute = 0) => Date.UTC(2024, 1, day, hour, minute);
const replayFrom = utc(2, 0);
const SCENARIO = {name: 'zones with minRiskCostMultiple 6', strategy: 'zones', funding: null, from: replayFrom,
    to: replayFrom + DAY, tail: 6 * HOUR, config: {timeframes: 'hourly', minRiskCostMultiple: 6},
    bars: [warmupSentinel(replayFrom, {HTF: 60, ITF: 15, LTF: 5})].concat(syntheticBars(8, 2 * 1440))};
const CUTS = [
    {name: 'the minute of the blocked decision', T: utc(2, 4, 30), held: false, fills: 0},
    {name: 'one minute after the first fill', T: utc(2, 5, 44), held: true, fills: 1},
    {name: 'hour boundary, short held', T: utc(2, 12, 0), held: true, fills: 3},
];

let ws;
let spies;
let original;

beforeAll(async () => {
    ws = new Workspace();
    spies = ['log', 'error', 'warn'].map(m => jest.spyOn(console, m).mockImplementation(() => {}));
    original = await runOriginal(ws, SCENARIO);
});

afterAll(() => {
    spies.forEach(spy => spy.mockRestore());
    ws.cleanup();
});

const blockedBefore = (run, T) => run.decisions.filter(d => d.uid === null && d.time <= T).length;

test('the filter is on in the run: one bracket blocked, two queued, both trades made', () => {
    const blocked = original.decisions.filter(d => d.uid === null);
    expect(blocked.map(d => d.time)).toEqual([utc(2, 4, 30)]);
    expect(blocked[0].blocked).toMatch(/is under 6 x the round-trip cost/);
    expect(original.decisions.filter(d => d.uid !== null).length).toBe(2);
    expect(original.decisions.every(d => d.minRiskCost && d.minRiskCost.multiple === 6)).toBe(true);
    expect(original.trades.map(t => [t.side, t.entry_time, t.exit_time])).toEqual([
        ['long', '2024-02-02T05:43:00.000Z', '2024-02-02T05:48:00.000Z'],
        ['short', '2024-02-02T11:33:00.000Z', '2024-02-02T13:53:00.000Z']]);
});

test.each(CUTS.map(c => [c.name, c]))('cut: %s', async (_, cut) => {
    const T = cut.T;
    const before = activityBefore(original, T);
    expect(before.decisions).toBeGreaterThanOrEqual(2);
    expect(before.fills).toBe(cut.fills);
    expect(before.heldAtCut).toBe(cut.held);
    expect(blockedBefore(original, T)).toBe(1);
    const trunc = await runChanged(ws, SCENARIO, T, 'truncate', {tail: SCENARIO.tail});
    const failures = [firstDifference(trunc, original, T)];
    for (const kind of KINDS.filter(k => k !== 'truncate')) {
        const other = await runChanged(ws, SCENARIO, T, kind, {tail: SCENARIO.tail});
        failures.push(firstDifference(trunc, other, T));
    }
    const found = failures.filter(Boolean);
    if (found.length) {
        throw new Error(`Lookahead: ${found.length} run(s) differ before the cut.\n${found.join('\n\n')}`);
    }
    // The truncated run made the blocked decision too, by T
    expect(blockedBefore(trunc, T)).toBe(1);
});
