/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The carry shadow's decision core (src/testnet/carryshadow.js, issue #405): the frozen carry rule, imported from
 * carry.js and tsmom.js with the parameters of backtests/go-no-go/g2-carry.run.json, on main-market funding. On
 * recorded inputs its decisions equal CarryStrategy's.
 *
 * Recorded inputs: __tests__/fixtures/carry-paper-parity.json (main-market hourly funding and daily closes, 2020-04-23
 * to 2020-07-03; its header says where they were cut from). No network.
 */

const fs = require('fs');
const path = require('path');

const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {runBacktest} = require('../src/backtest/runner');
const SimBroker = require('../src/backtest/simbroker');
const carry = require('../src/strategies/carry');
const tsmom = require('../src/strategies/tsmom');
const {dailyBars, toStore} = require('./fixtures/daily-path');
const shadow = require('../src/testnet/carryshadow');

const ROOT = path.join(__dirname, '..');
const FIXTURE = require('./fixtures/carry-paper-parity.json');
const G2_CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, 'backtests/go-no-go/g2-carry.run.json'), 'utf8'));
const {DAY_MS: DAY, HOUR_MS: HOUR} = carry;

const rows = FIXTURE.funding.map(([t, r]) => ({time_ms: t, interest_1h: r}));

describe('the frozen rule, imported not copied', () => {
    test('the core holds the very function objects of carry.js and tsmom.js', () => {
        expect(shadow.FROZEN.signal).toBe(carry.signal);
        expect(shadow.FROZEN.direction).toBe(carry.direction);
        expect(shadow.FROZEN.targetPosition).toBe(tsmom.targetPosition);
        expect(shadow.FROZEN.oneTimesEquity).toBe(tsmom.oneTimesEquity);
        expect(shadow.FROZEN.rebalanceDecision).toBe(tsmom.rebalanceDecision);
    });

    test('its source defines none of them', () => {
        const src = fs.readFileSync(path.join(ROOT, 'src/testnet/carryshadow.js'), 'utf8');
        for (const name of ['signal', 'direction', 'targetPosition', 'oneTimesEquity', 'rebalanceDecision']) {
            expect(src).not.toMatch(new RegExp(`function\\s+${name}\\b`));
        }
    });

    test('the parameters and instrument are the frozen config\'s', () => {
        expect(shadow.PARAMS).toEqual(carry.resolveParams(G2_CONFIG.carry));
        expect(shadow.INSTRUMENT).toBe(G2_CONFIG.instrument);
    });

    test('the contract spec is the backtest connector\'s for BTC-PERPETUAL', () => {
        const spec = new SimBroker().getInstrumentSpec('BTC-PERPETUAL');
        expect(shadow.SPEC).toEqual({inverse: spec.inverse, contractSize: spec.contractSize,
            settlementCurrency: spec.settlementCurrency});
    });
});

describe('decisionPoint and decide inputs', () => {
    const p = Date.UTC(2026, 11, 9, 8);

    test('decisionPoint is the latest 08:00 UTC at or before a time', () => {
        expect(shadow.decisionPoint(p)).toBe(p);
        expect(shadow.decisionPoint(p - 1)).toBe(p - DAY);
        expect(shadow.decisionPoint(p + DAY - 1)).toBe(p);
    });

    test('decide refuses a time that is not 08:00 UTC, and bad equity, price or position', () => {
        const ok = {now: p, fundingRows: [], equity: 1, price: 50000, position: 0};
        expect(() => shadow.decide(Object.assign({}, ok, {now: p + HOUR}))).toThrow(/08:00:00 UTC/);
        for (const [k, v] of [['equity', 0], ['equity', NaN], ['price', -1], ['price', '5'], ['position', NaN],
            ['position', '0']]) {
            expect(() => shadow.decide(Object.assign({}, ok, {[k]: v}))).toThrow(new RegExp(k));
        }
        expect(() => shadow.decide(Object.assign({}, ok, {fundingRows: null}))).toThrow(/funding rows/);
    });

    test('too few rows: skip, holding the position', () => {
        const d = shadow.decide({now: p, fundingRows: [], equity: 1, price: 50000, position: -500});
        expect(d).toMatchObject({action: 'skip', target_position: -500, funding_rows: 0});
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

    test('the replay holds two trades and holds', () => {
        expect(decisions.length).toBe(63);
        expect(decisions.filter(d => d.action === 'trade').length).toBe(2);
        expect(decisions.some(d => d.action === 'hold')).toBe(true);
    });

    test('on every day, decide on the same inputs returns CarryStrategy\'s record, field for field', () => {
        for (const d of decisions) {
            expect(shadow.decide({now: d.time, fundingRows: rows, equity: d.equity, price: d.close,
                position: d.current_position})).toEqual(d);
        }
    });
});

/**
 * CarryStrategy.onDailyBar on chosen inputs: a stand-in for the backtest connector that answers the clock, equity,
 * position and price, and records orders. CarryStrategy itself is unchanged.
 */
async function strategyRecord({now, equity, price, position, fundingRows}) {
    const spec = new SimBroker().getInstrumentSpec('BTC-PERPETUAL');
    const connector = Object.assign(Object.create(HistoricalDataConnector.prototype), {instrument: 'BTC-PERPETUAL',
        clock: {now: () => now}, getInstrumentSpec: () => spec, getPosition: () => ({size: position}),
        getAccountTotal: () => equity, getCurrentPriceStored: () => price,
        getOrderTypes: () => ({buymarket: 'buy', sellmarket: 'sell'}), placeOrder: async () => {}});
    const out = [];
    const s = new carry.CarryStrategy(connector, {params: G2_CONFIG.carry, fundingRows,
        onDecision: (r) => out.push(r)});
    await s.onDailyBar({tick: now - DAY, close: price});
    return out[0];
}

describe('parity with CarryStrategy on chosen inputs: every reason the rule can give', () => {
    const p = FIXTURE.replay_from_ms + 32 * DAY;
    const cases = [];
    for (const equity of [0.5, 1, 1.07]) {
        for (const position of [0, -10120, -10000, -9000, -11500, 500]) {
            for (const price of [9000.5, 10125.5]) {
                cases.push({equity, position, price});
            }
        }
    }

    test('decide equals onDailyBar on each of the cases, and the cases hold every reason', async () => {
        const reasons = new Set();
        for (const c of cases) {
            for (const now of [p, p + 31 * DAY, FIXTURE.replay_from_ms - 2 * DAY]) {
                const input = Object.assign({now, fundingRows: rows}, c);
                const mine = shadow.decide(input);
                expect(mine).toEqual(await strategyRecord(input));
                reasons.add(mine.action === 'skip' ? 'skip' : mine.reason);
            }
        }
        expect([...reasons].sort()).toEqual(['at target', 'direction change', 'inside band', 'outside band',
            'skip']);
    });
});

describe('the decision and STATUS lines', () => {
    const p = FIXTURE.replay_from_ms + 32 * DAY;
    const d = shadow.decide({now: p, fundingRows: rows, equity: 1, price: 10125.5, position: 0});

    test('a trade day: one decision line with the rule\'s record and the side', () => {
        const line = shadow.decisionLine(d, {mode: 'dry-run', lastRowMs: p});
        expect(line).toMatchObject({source: 'carry-shadow', mode: 'dry-run', point_ms: p, last_row_ms: p,
            action: 'trade', side: 'sell', target_position: -10120});
        // Every field is one the order log keeps for a decision line (src/orderlog.js)
        const {FIELDS} = require('../src/orderlog');
        expect(Object.keys(line).filter(k => !FIELDS.decision.includes(k))).toEqual([]);
    });

    test('a buy and a hold: the side follows the target, a hold has none', () => {
        const buy = shadow.decide({now: p, fundingRows: rows, equity: 1, price: 10125.5, position: -11500});
        expect(shadow.decisionLine(buy, {mode: 'dry-run', atMs: p, lastRowMs: p})).toMatchObject({action: 'trade',
            reason: 'outside band', side: 'buy', order_amount: 1380});
        const hold = shadow.decide({now: p, fundingRows: rows, equity: 1, price: 10125.5, position: -10120});
        expect(shadow.decisionLine(hold, {mode: 'dry-run', atMs: p, lastRowMs: p})).toMatchObject({action: 'hold',
            side: null});
    });

    test('a STATUS line for a decided day and for a missed day', () => {
        const s = shadow.statusLine({mode: 'dry-run', pointMs: p, decision: d});
        expect(s).toMatchObject({source: 'carry-shadow', point_ms: p, outcome: 'trade',
            position: 0, target: -10120, equity_btc: 1});
        expect(shadow.statusText(s)).toBe('STATUS carry-shadow 2020-06-02T08:00:00.000Z mode=dry-run outcome=trade' +
            ' position=0 target=-10120 equity_btc=1');
        const m = shadow.statusLine({mode: 'dry-run', pointMs: p, error: 'no 07:59 bar'});
        expect(m).toMatchObject({outcome: 'missed', detail: 'no 07:59 bar', position: null});
        expect(shadow.statusText(m)).toMatch(/outcome=missed .*detail="no 07:59 bar"$/);
        // Issue #406: the order mode names the order's outcome and the confirmed position
        const o = shadow.statusLine({mode: 'orders', pointMs: p, decision: d, outcome: 'filled', position: -10120,
            detail: 'confirmed'});
        expect(o).toMatchObject({outcome: 'filled', position: -10120, target: -10120, detail: 'confirmed'});
        const {FIELDS} = require('../src/orderlog');
        expect(Object.keys(o).filter(k => !FIELDS.status.includes(k))).toEqual([]);
    });
});
