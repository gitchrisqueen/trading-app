/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The carry paper runner's decision core (scripts/forward/carry-paper-core.js, issue #338): a pure function of the
 * main market's hourly funding rows, the paper equity, the price and the paper position. It calls the frozen
 * functions as imported (carry.js and tsmom.js), and on recorded inputs its decisions equal CarryStrategy's.
 *
 * Recorded inputs: __tests__/fixtures/carry-paper-parity.json holds the main market's hourly funding
 * (interest_1h) and the daily closes (close of the 07:59 1-minute bar) from 2020-04-23 to 2020-07-03, cut from the
 * funding file and 1-minute files whose sha256 the G2 run's manifest records
 * (docs/reports/2026-12-05-go-no-go-results/outputs/runs/gng-g2-carry-a1/manifest.json). No network.
 */

const fs = require('fs');
const path = require('path');

const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {runBacktest} = require('../src/backtest/runner');
const carry = require('../src/strategies/carry');
const tsmom = require('../src/strategies/tsmom');
const {dailyBars, toStore} = require('./fixtures/daily-path');
const core = require('../scripts/forward/carry-paper-core');

const ROOT = path.join(__dirname, '..');
const FIXTURE = require('./fixtures/carry-paper-parity.json');
const G2_FILLS = JSON.parse(fs.readFileSync(path.join(ROOT,
    'docs/reports/2026-12-05-go-no-go-results/outputs/runs/gng-g2-carry-a1/fills.json'), 'utf8'));
const G2_CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, 'backtests/go-no-go/g2-carry.run.json'), 'utf8'));
const {DAY_MS: DAY, HOUR_MS: HOUR} = carry;
const SPEC = {inverse: true, contractSize: 10, settlementCurrency: 'BTC'};

const rows = FIXTURE.funding.map(([t, r]) => ({time_ms: t, interest_1h: r}));

describe('frozen functions, imported not copied', () => {
    test('the core uses the very function objects of carry.js and tsmom.js', () => {
        expect(core.FROZEN.signal).toBe(carry.signal);
        expect(core.FROZEN.direction).toBe(carry.direction);
        expect(core.FROZEN.targetPosition).toBe(tsmom.targetPosition);
        expect(core.FROZEN.oneTimesEquity).toBe(tsmom.oneTimesEquity);
        expect(core.FROZEN.rebalanceDecision).toBe(tsmom.rebalanceDecision);
    });

    test('its source defines none of them and requires both frozen files', () => {
        const src = fs.readFileSync(path.join(ROOT, 'scripts/forward/carry-paper-core.js'), 'utf8');
        for (const name of ['signal', 'direction', 'targetPosition', 'oneTimesEquity', 'rebalanceDecision']) {
            expect(src).not.toMatch(new RegExp(`function\\s+${name}\\b`));
            expect(src).not.toMatch(new RegExp(`\\b${name}\\s*=\\s*(\\(|function|async)`));
        }
        expect(src).toMatch(/require\('\.\.\/\.\.\/src\/strategies\/carry'\)/);
        expect(src).toMatch(/require\('\.\.\/\.\.\/src\/strategies\/tsmom'\)/);
    });

    test('the parameters are the frozen config\'s: carry {} resolved to the defaults', () => {
        expect(G2_CONFIG.carry).toEqual({});
        expect(core.PARAMS).toEqual(carry.resolveParams({}));
        expect(Object.isFrozen(core.PARAMS)).toBe(true);
    });
});

describe('decide: a pure function', () => {
    const now = FIXTURE.replay_from_ms + 32 * DAY; // 2020-06-02 08:00 UTC: G2's first entry

    test('flat with the signal above 5%: short one equity in USD, rounded down to 10 USD contracts', () => {
        const d = core.decide({now, fundingRows: rows, equity: 1, price: 10125.5, position: 0});
        expect(d).toMatchObject({strategy: 'carry', time: now, bar_time: now - DAY, close: 10125.5, equity: 1,
            current_position: 0, funding_rows: 168, coverage: 1, direction: -1, target_position: -10120,
            action: 'trade', reason: 'direction change', order_amount: 10120});
        expect(d.annualised_funding).toBeGreaterThan(0.05);
    });

    test('it records exactly the funding rows it used: (now - 7 days, now], oldest first', () => {
        const d = core.decide({now, fundingRows: rows, equity: 1, price: 10125.5, position: 0});
        expect(d.funding_used.length).toBe(168);
        expect(d.funding_used[0][0]).toBe(now - 7 * DAY + HOUR);
        expect(d.funding_used[167][0]).toBe(now);
        const expected = rows.filter(r => r.time_ms > now - 7 * DAY && r.time_ms <= now)
            .map(r => [r.time_ms, r.interest_1h]);
        expect(d.funding_used).toEqual(expected);
    });

    test('rows after now are never read: adding later rows changes nothing', () => {
        const cut = rows.filter(r => r.time_ms <= now);
        const later = cut.concat([{time_ms: now + HOUR, interest_1h: 1}]);
        expect(core.decide({now, fundingRows: later, equity: 1, price: 10125.5, position: 0}))
            .toEqual(core.decide({now, fundingRows: cut, equity: 1, price: 10125.5, position: 0}));
    });

    test('under 90% of the hours known: skip and keep the position', () => {
        const sparse = rows.filter((r, i) => i % 5 !== 0);
        const d = core.decide({now, fundingRows: sparse, equity: 1, price: 10125.5, position: -10120});
        expect(d).toMatchObject({action: 'skip', target_position: -10120, current_position: -10120,
            annualised_funding: null});
        expect(d.reason).toMatch(/below minCoverage/);
        expect(d.direction).toBeUndefined();
    });

    test('never long, and it does not mutate its inputs', () => {
        const copy = JSON.parse(JSON.stringify(rows));
        const neg = rows.map(r => ({time_ms: r.time_ms, interest_1h: -Math.abs(r.interest_1h)}));
        const d = core.decide({now, fundingRows: neg, equity: 1, price: 10125.5, position: -10120});
        expect(d).toMatchObject({direction: 0, target_position: 0, action: 'trade', order_amount: 10120});
        expect(rows).toEqual(copy);
    });

    test('bad inputs are refused, not guessed', () => {
        const ok = {now, fundingRows: rows, equity: 1, price: 10125.5, position: 0};
        expect(() => core.decide(Object.assign({}, ok, {now: now + 1}))).toThrow(/08:00:00 UTC/);
        expect(() => core.decide(Object.assign({}, ok, {fundingRows: null}))).toThrow(/funding rows/);
        expect(() => core.decide(Object.assign({}, ok, {fundingRows: rows.slice().reverse()})))
            .toThrow(/oldest first/);
        for (const bad of [0, -1, NaN, '1', undefined]) {
            expect(() => core.decide(Object.assign({}, ok, {equity: bad}))).toThrow(/equity/);
            expect(() => core.decide(Object.assign({}, ok, {price: bad}))).toThrow(/price/);
        }
        expect(() => core.decide(Object.assign({}, ok, {position: 5}))).toThrow(/position/);
        expect(() => core.decide(Object.assign({}, ok, {position: 10}))).toThrow(/never long/);
        expect(() => core.decide(Object.assign({}, ok, {position: NaN}))).toThrow(/position/);
    });
});

describe('decisionRecord: the ledger\'s decision fields (section 5.3)', () => {
    const now = FIXTURE.replay_from_ms + 32 * DAY;
    const live = {barMs: now - 60000, balanceBtc: 1, retries: 2, clockSkewMs: -12, atMs: now + 40000};
    const KEYS = ['pointMs', 'barMs', 'price', 'rowsUsed', 'coverage', 'annualisedFunding', 'equityBtc',
        'positionBefore', 'direction', 'target', 'action', 'reason', 'orderAmount', 'side', 'fundingRows',
        'lastRowMs', 'balanceBtc', 'retries', 'clockSkewMs', 'atMs'];

    test('a trade: every field of section 5.3, and nothing else', () => {
        const d = core.decide({now, fundingRows: rows, equity: 1, price: 10125.5, position: 0});
        const r = core.decisionRecord(d, live);
        expect(Object.keys(r).sort()).toEqual(KEYS.slice().sort());
        expect(r).toMatchObject({pointMs: now, barMs: now - 60000, price: 10125.5, rowsUsed: 168, coverage: 1,
            equityBtc: 1, positionBefore: 0, direction: -1, target: -10120, action: 'trade',
            reason: 'direction change', orderAmount: 10120, side: 'sell', lastRowMs: now, balanceBtc: 1, retries: 2,
            clockSkewMs: -12, atMs: now + 40000});
        expect(r.annualisedFunding).toBe(d.annualised_funding);
        expect(r.fundingRows).toEqual(d.funding_used.map(([t, x]) => ({time_ms: t, interest_1h: x})));
    });

    test('an exit is a buy; a hold has no side and order amount 0', () => {
        const neg = rows.map(r => ({time_ms: r.time_ms, interest_1h: -Math.abs(r.interest_1h)}));
        const exit = core.decisionRecord(core.decide({now, fundingRows: neg, equity: 1, price: 10125.5,
            position: -10120}), live);
        expect(exit).toMatchObject({action: 'trade', side: 'buy', target: 0, direction: 0, orderAmount: 10120});
        const hold = core.decisionRecord(core.decide({now, fundingRows: rows, equity: 1, price: 10125.5,
            position: -10120}), live);
        expect(hold).toMatchObject({action: 'hold', side: null, orderAmount: 0, reason: 'at target'});
    });

    test('a skipped day stores reason coverage, direction null, and keeps the position', () => {
        const sparse = rows.filter((r, i) => i % 5 !== 0);
        const r = core.decisionRecord(core.decide({now, fundingRows: sparse, equity: 1, price: 10125.5,
            position: -10120}), live);
        expect(r).toMatchObject({action: 'skip', reason: 'coverage', direction: null, side: null, orderAmount: 0,
            target: -10120, annualisedFunding: null});
        expect(r.rowsUsed).toBeLessThan(0.9 * 168);
        const none = core.decisionRecord(core.decide({now, fundingRows: [], equity: 1, price: 10125.5,
            position: 0}), live);
        expect(none).toMatchObject({rowsUsed: 0, lastRowMs: null, fundingRows: []});
    });

    test('a reason outside the closed enum is refused', () => {
        const d = core.decide({now, fundingRows: rows, equity: 1, price: 10125.5, position: 0});
        expect(() => core.decisionRecord(Object.assign({}, d, {reason: 'because'}), live)).toThrow(/decision reason/);
        expect(() => core.decisionRecord(Object.assign({}, d, {action: 'skip', reason: 'x'}), live))
            .toThrow(/coverage text/);
        expect(core.DECISION_REASONS).toEqual(['at target', 'direction change', 'outside band', 'inside band',
            'coverage']);
    });

    // Each reason of decide() maps onto one of the five strings the ledger allows, and the record passes the real
    // ledger's allowlist (src/forward/ledger.js, KINDS.decision): every field present, none extra
    const {KINDS} = require('../src/forward/ledger');
    const allowed = (record) => Object.keys(KINDS.decision).every(k => KINDS.decision[k](record[k])) &&
        Object.keys(record).length === Object.keys(KINDS.decision).length;
    const sparse = rows.filter((r, i) => i % 5 !== 0);
    test.each([
        ['direction change', rows, 0, 'trade', 'sell'],
        ['at target', rows, -10120, 'hold', null],
        ['outside band', rows, -5000, 'trade', 'sell'],
        ['inside band', rows, -10000, 'hold', null],
        ['coverage', sparse, -10120, 'skip', null],
    ])('reason %p: action and side as the ledger requires', (reason, fundingRows, position, action, side) => {
        const d = core.decide({now, fundingRows, equity: 1, price: 10125.5, position});
        const r = core.decisionRecord(d, live);
        expect(r).toMatchObject({reason, action, side, orderAmount: action === 'trade' ? Math.abs(r.target -
            position) : 0});
        expect(core.DECISION_REASONS).toContain(r.reason);
        expect(allowed(r)).toBe(true);
    });

    test('the core has no paper fill of its own: that is the paper-account module\'s', () => {
        expect(core.paperFill).toBeUndefined();
    });
});

/** Replay CarryStrategy on the recorded data, as a backtest drives it. */
async function replayCarry() {
    const replayFrom = FIXTURE.replay_from_ms;
    const store = toStore(dailyBars(FIXTURE.daily_closes, {start: FIXTURE.first_day_open_ms}));
    const connector = new HistoricalDataConnector({instrument: 'BTC-PERPETUAL', timeframes: ['1D'], replayFrom,
        store, broker: {depositBTC: G2_CONFIG.startingEquityBTC, takerFee: G2_CONFIG.broker.takerFee,
            makerFee: G2_CONFIG.broker.makerFee,
            fundingSeries: rows.filter(r => r.time_ms > replayFrom).map(r => ({time_ms: r.time_ms - HOUR,
                rate: 8 * r.interest_1h}))}});
    const result = await runBacktest({connector, replayTo: Infinity,
        engineFactory: (c, {onDecision}) => new carry.CarryStrategy(c, {params: G2_CONFIG.carry, onDecision,
            fundingRows: rows})});
    return result.decisions;
}

describe('parity with CarryStrategy on recorded main-market inputs', () => {
    let decisions;
    beforeAll(async () => {
        decisions = await replayCarry();
    });

    test('the replay covers 2020-05-02 to 2020-07-03 and holds G2\'s entry and exit', () => {
        expect(decisions.length).toBe(63);
        expect(decisions.filter(d => d.action === 'trade').length).toBe(2);
    });

    test('on every day, decide on the same inputs returns CarryStrategy\'s record', () => {
        for (const d of decisions) {
            const mine = core.decide({now: d.time, fundingRows: rows, equity: d.equity, price: d.close,
                position: d.current_position});
            const {funding_used: used, ...rest} = mine;
            expect(rest).toEqual(d);
            expect(used.length).toBe(d.funding_rows);
        }
    });

    test('the trade days and amounts equal the committed G2 fills in the same window', () => {
        const trades = decisions.filter(d => d.action === 'trade');
        const g2 = G2_FILLS.filter(f => f.time < FIXTURE.replay_from_ms + 64 * DAY);
        expect(g2.length).toBe(2);
        expect(trades.map(d => [d.time, d.order_amount, d.target_position < d.current_position ? 'sell' : 'buy']))
            .toEqual(g2.map(f => [f.time, f.amount, f.direction]));
    });
});
