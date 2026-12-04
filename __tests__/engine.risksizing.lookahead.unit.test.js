/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * V09 (issue #104): the end-to-end lookahead test (eval.lookahead.unit.test.js, issue #88) run again with
 * `riskSizing` on. Changing bars that lie in the future of a cut T must not change anything the run emitted before
 * T: with the vol target and the Kelly estimate in the size, the order sizes before T are part of that.
 *
 * The scenario is the zones one of the main test (seeded 1-minute bars, hourly preset, two trades), with short
 * windows so the vol target is warmed up from the first entry (6 closed hourly bars). It also checks that the
 * setting reaches the orders: the sizes differ from the same run without it, or the comparison proves nothing.
 */

const {syntheticBars} = require('./fixtures/replay-synthetic');
const {warmupSentinel} = require('./fixtures/backtest-scenario');
const {HOUR, DAY, KINDS, Workspace, runOriginal, runChanged, firstDifference, activityBefore} =
    require('./fixtures/lookahead');

jest.setTimeout(180000);

const utc = (day, hour, minute = 0) => Date.UTC(2024, 1, day, hour, minute);

const replayFrom = utc(2, 0);
const BARS = [warmupSentinel(replayFrom, {HTF: 60, ITF: 15, LTF: 5})].concat(syntheticBars(8, 2 * 1440));
const RISK_SIZING = {volTarget: {shortBars: 3, longBars: 6, maxScale: 2}, kelly: {minTrades: 2, lookbackTrades: 5}};
const scenario = (riskSizing) => ({name: 'zones with riskSizing', strategy: 'zones', bars: BARS, funding: null,
    from: replayFrom, to: replayFrom + DAY, tail: 6 * HOUR,
    config: Object.assign({timeframes: 'hourly'}, riskSizing ? {riskSizing} : {})});
const ON = scenario(RISK_SIZING);
const CUTS = [
    {name: 'near the start, after the first fill', T: utc(2, 5, 44), held: true},
    {name: 'hour boundary (HTF, ITF and LTF bars all start)', T: utc(2, 12, 0), held: true},
    {name: 'inside a 5-minute and a 15-minute bar', T: utc(2, 12, 7), held: true},
];

let ws;
let spies;
let original;
let plain;

beforeAll(async () => {
    ws = new Workspace();
    spies = ['log', 'error', 'warn'].map(m => jest.spyOn(console, m).mockImplementation(() => {}));
    original = await runOriginal(ws, ON);
    plain = await runOriginal(ws, scenario(null));
});

afterAll(() => {
    spies.forEach(spy => spy.mockRestore());
    ws.cleanup();
});

const sizes = (run) => run.requests.filter(r => r.method === 'placeOrder').map(r => JSON.stringify(r.args));

test('the setting reaches the orders: the run trades, and its order sizes differ from the run without it', () => {
    expect(original.requests.filter(r => r.method === 'placeOrder').length).toBeGreaterThanOrEqual(2);
    expect(original.trades.length).toBeGreaterThanOrEqual(1);
    expect(sizes(original)).not.toEqual(sizes(plain));
});

test.each(CUTS.map(c => [`${c.name} (${new Date(c.T).toISOString()})`, c]))('cut: %s', async (_, cut) => {
    const T = cut.T;
    const before = activityBefore(original, T);
    expect(before.placeOrders).toBeGreaterThanOrEqual(1);
    expect(before.heldAtCut).toBe(cut.held);
    const trunc = await runChanged(ws, ON, T, 'truncate', {tail: ON.tail});
    const failures = [firstDifference(trunc, original, T)];
    for (const kind of KINDS.filter(k => k !== 'truncate')) {
        failures.push(firstDifference(trunc, await runChanged(ws, ON, T, kind, {tail: ON.tail}), T));
    }
    const real = failures.filter(Boolean);
    if (real.length) {
        throw new Error(`Lookahead with riskSizing: ${real.length} run(s) differ before the cut.\n` +
            real.join('\n\n'));
    }
});
