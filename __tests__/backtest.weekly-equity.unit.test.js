const {weeklyEquity, compoundJudgedDaily} = require('../src/backtest/weekly-equity');

const ms = (value) => Date.parse(value);
const window = {from_ms: ms('2024-01-03T00:00Z'), to_ms: ms('2024-01-16T00:00Z')};

test('weekly BTC return marks the open inverse position at each clipped Monday boundary', () => {
    const ledger = [
        {time: null, type: 'deposit', equity: 1},
        {time: window.from_ms, type: 'fill', equity: 1, position: 100, price: 100},
        {time: window.to_ms, type: 'funding', equity: 4},
    ];
    const bars = {
        time: ['2024-01-07T23:59Z', '2024-01-08T00:00Z', '2024-01-14T23:59Z', '2024-01-15T23:59Z'].map(ms),
        close: [200, 500, 100, 125],
    };
    const spec = {settlementCurrency: 'BTC', inverse: true};
    const series = weeklyEquity({ledger, bars, spec, window});
    expect(series).toMatchObject({basis: 'btc_equity', week_start: '2024-01-01'});
    // Equity 1 -> 1.5 -> 1 -> 1.2 BTC.
    expect(series.values).toEqual([0.5, expect.closeTo(-1 / 3, 12), expect.closeTo(0.2, 12)]);
});

test('judged carry compounds daily factors by week, including a return ending at the Monday boundary', () => {
    const points = [
        {time: '2024-01-07T08:00:00.000Z', r: 0.1},
        {time: '2024-01-08T00:00:00.000Z', r: -0.05},
        {time: '2024-01-09T08:00:00.000Z', r: 0.2},
        {time: '2024-01-13T08:00:00.000Z', r: -0.1},
        {time: '2024-01-16T00:00:00.000Z', r: 0.03},
    ];
    const series = compoundJudgedDaily({run_id: 'carry', ledger_sha256: 'a'.repeat(64), points},
        {run_id: 'carry', ledger_sha256: 'a'.repeat(64), from: new Date(window.from_ms).toISOString(),
            to: new Date(window.to_ms).toISOString()});
    expect(series).toMatchObject({basis: 'btc_equity', source: 'judged_carry', week_start: '2024-01-01'});
    expect(series.values).toEqual([expect.closeTo(0.045, 12), expect.closeTo(0.08, 12), expect.closeTo(0.03, 12)]);
});

test('weekly BTC return is unavailable if the starting mark has zero equity', () => {
    const ledger = [{time: null, equity: 0}];
    const bars = {time: [], close: []};
    expect(weeklyEquity({ledger, bars, spec: {settlementCurrency: 'BTC', inverse: true}, window})).toBeNull();
});

test.each([
    {points: null},
    {points: [null]},
    {points: [{time: 0, r: 0}]},
    {points: [{time: '2024-01-16T00:00:00.000Z', r: '0'}]},
    {points: [{time: '2024-01-03T00:00:00.000Z', r: 0}]},
    {points: [{time: '2024-01-17T00:00:00.000Z', r: 0}]},
    {points: [{time: '2024-01-15T00:00:00.000Z', r: 0}]},
    {ledger_sha256: 'b'.repeat(64)},
])('rejects an unusable judged sidecar (%j)', (bad) => {
    const row = {run_id: 'carry', ledger_sha256: 'a'.repeat(64), from: new Date(window.from_ms).toISOString(),
        to: new Date(window.to_ms).toISOString()};
    expect(compoundJudgedDaily({...row, points: [{time: row.to, r: 0}], ...bad}, row)).toBeNull();
});
