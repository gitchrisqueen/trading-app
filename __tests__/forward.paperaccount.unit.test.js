/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

const fs = require('fs');
const path = require('path');
const SimBroker = require('../src/backtest/simbroker');
const pa = require('../src/forward/paperaccount');

const H = 3600000;
const MIN = 60000;
const ROOT = path.join(__dirname, '..');
const G2_FILLS = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/reports/2026-12-05-go-no-go-results/outputs/runs/' +
    'gng-g2-carry-a1/fills.json'), 'utf8'));
const SLICE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/forward/g2-carry-2023-04-hold.json'), 'utf8'));

// Committed G2 fills 26 and 27: the short opened at 2023-04-15 08:00 and closed at 2023-04-21 08:00, 18,060 USD.
const OPEN_FILL = G2_FILLS[26];
const CLOSE_FILL = G2_FILLS[27];
// A committed fill's `equity` is the balance at that moment, before the fill's own fee (the first fill shows 1 for
// a 1 BTC account). The balance before the entry fee of fill 26 is the account's balance at the start of the hold.
const START_EQUITY = OPEN_FILL.equity;

const sliceBars = () => SLICE.opens.map((open, i) => ({time_ms: SLICE.fromMs + i * MIN, open, close: open}));

/** The frozen broker on the slice, driven as the harness does: process a bar, then place the order. */
async function runFrozenBroker() {
    const broker = new SimBroker({depositBTC: START_EQUITY, slippageTicks: 2, takerFee: 0.00035, makerFee: 0.00015,
        fundingSeries: SLICE.funding.map((r) => ({time_ms: r.time_ms - H, rate: 8 * r.interest_1h}))});
    const closeIndex = (CLOSE_FILL.time - MIN - SLICE.fromMs) / MIN;
    const bars = sliceBars();
    for (let i = 0; i < bars.length; i++) {
        broker.process({time: bars[i].time_ms, open: bars[i].open, high: bars[i].open, low: bars[i].open,
            close: bars[i].open});
        if (i === 0) {
            await broker.placeOrder('BTC-PERPETUAL', 'sell_market', OPEN_FILL.amount, undefined, 'carry|rebalance');
        } else if (i === closeIndex) {
            await broker.placeOrder('BTC-PERPETUAL', 'buy_market', CLOSE_FILL.amount, undefined, 'carry|rebalance');
        }
    }
    return broker;
}

/** The paper account over the same slice, called as the runner calls it: advance to the point, fill, advance. */
function runPaperAccount(toMs) {
    const bars = sliceBars();
    const byTime = new Map(bars.map((b) => [b.time_ms, b]));
    const data = (to) => ({fundingRows: SLICE.funding, bars, toMs: to});
    let account = pa.newAccount(START_EQUITY);
    account = pa.advance(account, data(OPEN_FILL.time));
    const opened = pa.applyFill(account, {side: 'sell', amountUsd: OPEN_FILL.amount, bar: byTime.get(OPEN_FILL.time),
        cause: 'rebalance'});
    account = pa.advance(opened.account, data(CLOSE_FILL.time));
    const closed = pa.applyFill(account, {side: 'buy', amountUsd: CLOSE_FILL.amount, bar: byTime.get(CLOSE_FILL.time),
        cause: 'rebalance'});
    account = pa.advance(closed.account, data(toMs));
    return {account, opened: opened.fill, closed: closed.fill};
}

describe('parity with the committed G2 carry run (gng-g2-carry-a1)', () => {
    test('the 42 committed fills: price, fee, realised profit and position, from the open of the fill bar', () => {
        expect(G2_FILLS).toHaveLength(42);
        let account = pa.newAccount(1);
        for (const f of G2_FILLS) {
            const side = f.direction;
            const open = side === 'sell' ? f.price + 1 : f.price - 1;
            const done = pa.applyFill(account, {side, amountUsd: f.amount, bar: {time_ms: f.time, open},
                cause: 'rebalance'});
            account = done.account;
            expect(done.fill.fillPrice).toBe(f.price);
            expect(done.fill.feeBtc).toBe(f.fee);
            expect(done.fill.realizedBtc).toBe(f.realized_pnl);
            expect(done.fill.positionAfter).toBe(f.position);
            expect(done.fill.barMs).toBe(f.time);
        }
        expect(account.positionUsd).toBe(G2_FILLS[41].position);
    });

    test('the first entry: 0.00035 x 10120 / 10124 = the committed fee', () => {
        const done = pa.applyFill(pa.newAccount(1), {side: 'sell', amountUsd: 10120, bar: {time_ms: 1591084800000,
            open: 10125}, cause: 'rebalance'});
        expect(done.fill).toMatchObject({fillPrice: 10124, feeBtc: 0.00034986171473725796, positionAfter: -10120,
            slippageTicks: 2, tickSize: 0.5, feeRate: 0.00035, realizedBtc: 0});
    });

    test('the slice: bars from 07:59 to 08:59, no missing bar, the opens match the fills', () => {
        expect(SLICE.missingBarsAtMs).toEqual([]);
        const bars = sliceBars();
        expect(bars).toHaveLength(8701);
        const byTime = new Map(bars.map((b) => [b.time_ms, b]));
        expect(byTime.get(OPEN_FILL.time).open - 1).toBe(OPEN_FILL.price);
        expect(byTime.get(CLOSE_FILL.time).open + 1).toBe(CLOSE_FILL.price);
    });

    test('fills 26 and 27 on the slice: price, fee, realised profit and position equal the committed fills', () => {
        const {opened, closed} = runPaperAccount(CLOSE_FILL.time + H);
        expect(opened).toMatchObject({fillPrice: OPEN_FILL.price, feeBtc: OPEN_FILL.fee, realizedBtc: 0,
            positionAfter: OPEN_FILL.position});
        expect(closed).toMatchObject({fillPrice: CLOSE_FILL.price, feeBtc: CLOSE_FILL.fee,
            realizedBtc: CLOSE_FILL.realized_pnl, positionAfter: 0});
    });

    test('funding over the hold equals the frozen broker on the same bars and rows, to the last bit', async () => {
        const broker = await runFrozenBroker();
        const frozen = broker.getAccount();
        const {account} = runPaperAccount(CLOSE_FILL.time + H);
        expect(frozen.funding_btc).not.toBe(0);
        expect(account.fundingBtcCum).toBe(frozen.funding_btc);
        expect(account.feesBtcCum).toBe(frozen.fees_btc);
        expect(account.realizedBtcCum).toBe(frozen.realized_pnl_btc);
        expect(pa.balanceOf(account)).toBe(frozen.equity_btc);
        expect(account.pendingFundingHours).toEqual([]);
        expect(account.fundingThroughMs).toBe(CLOSE_FILL.time + H);
    });

    test('funding over the hold equals what the committed equities imply (to 1e-12 BTC)', () => {
        const {account} = runPaperAccount(CLOSE_FILL.time + H);
        const implied = CLOSE_FILL.equity - OPEN_FILL.equity + OPEN_FILL.fee - CLOSE_FILL.realized_pnl;
        expect(implied).toBeLessThan(0);
        expect(Math.abs(account.fundingBtcCum - implied)).toBeLessThan(1e-12);
        expect(Math.abs(pa.balanceOf(account) - (CLOSE_FILL.equity - CLOSE_FILL.fee))).toBeLessThan(1e-12);
    });

    test('rebuild from the two paperFill records and the slice gives the same account', async () => {
        const broker = await runFrozenBroker();
        const fills = [{side: 'sell', amount: OPEN_FILL.amount, barMs: OPEN_FILL.time, cause: 'rebalance'},
            {side: 'buy', amount: CLOSE_FILL.amount, barMs: CLOSE_FILL.time, cause: 'rebalance'}];
        const out = pa.rebuild({point0: {point0Ms: OPEN_FILL.time, startingEquityBtc: START_EQUITY}, paperFills: fills,
            fundingRows: SLICE.funding, bars: sliceBars(), endMs: CLOSE_FILL.time + H});
        expect(out.account.fundingBtcCum).toBe(broker.getAccount().funding_btc);
        expect(out.fills.map((f) => f.fillPrice)).toEqual([OPEN_FILL.price, CLOSE_FILL.price]);
        expect(out.series).toHaveLength(7);
        expect(out.series.map((s) => s.pointMs)).toEqual([0, 1, 2, 3, 4, 5, 6].map((d) => OPEN_FILL.time + d * 864e5));
        expect(out.series[0]).toMatchObject({positionUsd: 0, equityBtc: START_EQUITY, markBarMs: OPEN_FILL.time - MIN});
        expect(out.series[1].positionUsd).toBe(OPEN_FILL.position);
        expect(out.series[6].positionUsd).toBe(OPEN_FILL.position);
        expect(out.account.positionUsd).toBe(0);
    });
});

describe('funding edge cases', () => {
    const T0 = Date.UTC(2026, 11, 7, 8);                       // 08:00, a whole hour
    const flatBars = (from, count, open = 10000) =>
        Array.from({length: count}, (_, i) => ({time_ms: from + i * MIN, open, close: open}));
    const row = (stampHours, rate) => ({time_ms: T0 + stampHours * H, interest_1h: rate});
    const perBar = (rate, size = -1000, open = 10000) =>
        -Math.sign(size) * (8 * rate) * (Math.abs(size) / open) * (MIN / (8 * H));
    const shorted = (fillBarMs = T0) => {
        const account = pa.advance(pa.newAccount(1), {fundingRows: [], bars: [], toMs: fillBarMs});
        return pa.applyFill(account, {side: 'sell', amountUsd: 1000, bar: {time_ms: fillBarMs, open: 10000},
            cause: 'rebalance'}).account;
    };

    test('a fill is charged funding from the next bar: 59 bars of the fill hour, not 60', () => {
        const account = pa.advance(shorted(), {fundingRows: [row(1, 0.00001)], bars: flatBars(T0, 60), toMs: T0 + H});
        let want = 0;
        for (let i = 0; i < 59; i++) {
            want += perBar(0.00001);
        }
        expect(account.fundingBtcCum).toBe(want);
        expect(account.fundingBtcCum).toBeGreaterThan(0);
        expect(account.fundingThroughMs).toBe(T0 + H);
    });

    test('the fill bar itself is charged on the position before the fill (the closing fill bar still pays)', () => {
        const opened = shorted();
        const bars = flatBars(T0, 60);
        const closed = pa.applyFill(pa.advance(opened, {fundingRows: [row(1, 0.00001)], bars, toMs: T0 + 30 * MIN}),
            {side: 'buy', amountUsd: 1000, bar: bars[30], cause: 'end'}).account;
        const account = pa.advance(closed, {fundingRows: [row(1, 0.00001)], bars, toMs: T0 + H});
        let want = 0;
        for (let i = 1; i <= 30; i++) {
            want += perBar(0.00001);
        }
        expect(account.fundingBtcCum).toBe(want);
    });

    test('an hour with no row is pending until a later row exists, then it is charged at the last earlier rate', () => {
        const bars = flatBars(T0, 180);
        const rowsA = [row(1, 0.00001)];                     // the hour 08:00-09:00 only
        const first = pa.advance(shorted(), {fundingRows: rowsA, bars, toMs: T0 + 3 * H});
        expect(first.pendingFundingHours).toEqual([T0 + H, T0 + 2 * H]);
        expect(first.fundingThroughMs).toBe(T0 + H);
        let hour0 = 0;
        for (let i = 0; i < 59; i++) {
            hour0 += perBar(0.00001);
        }
        expect(first.fundingBtcCum).toBe(hour0);
        // The row stamped 11:00 arrives: hour 09:00-10:00 still has none, but a later row now closes it.
        const rowsB = rowsA.concat([row(3, 0.00002)]);              // stamped 11:00
        const second = pa.advance(first, {fundingRows: rowsB, bars, toMs: T0 + 3 * H});
        expect(second.pendingFundingHours).toEqual([]);
        expect(second.fundingThroughMs).toBe(T0 + 3 * H);
        let want = hour0;
        for (let i = 0; i < 60; i++) {
            want += perBar(0.00001);                         // 09:00-10:00 carried from the 09:00 row
        }
        for (let i = 0; i < 60; i++) {
            want += perBar(0.00002);                         // 10:00-11:00 has its own row, stamped 11:00
        }
        expect(second.fundingBtcCum).toBe(want);
    });

    test('only the missing hour is carried: a row after the gap is used for its own hour', () => {
        const bars = flatBars(T0, 180);
        const rows = [row(1, 0.00001), row(3, 0.00002)];     // no row for 09:00-10:00 and none stamped 10:00
        const out = pa.advance(shorted(), {fundingRows: rows, bars, toMs: T0 + 3 * H});
        let want = 0;
        for (let i = 0; i < 59; i++) {
            want += perBar(0.00001);
        }
        for (let i = 0; i < 60; i++) {
            want += perBar(0.00001);
        }
        for (let i = 0; i < 60; i++) {
            want += perBar(0.00002);
        }
        expect(out.fundingBtcCum).toBe(want);
        expect(out.pendingFundingHours).toEqual([]);
    });

    test('the carry reads the account\'s last row when the new rows start later', () => {
        const bars = flatBars(T0, 180);
        const first = pa.advance(shorted(), {fundingRows: [row(1, 0.00001)], bars, toMs: T0 + H});
        const out = pa.advance(first, {fundingRows: [row(3, 0.00002)], bars, toMs: T0 + 3 * H});
        let want = first.fundingBtcCum;
        for (let i = 0; i < 60; i++) {
            want += perBar(0.00001);
        }
        for (let i = 0; i < 60; i++) {
            want += perBar(0.00002);
        }
        expect(out.fundingBtcCum).toBe(want);
    });

    test('a missing bar gets no funding, a partly elapsed hour waits, a repeated call charges once', () => {
        const bars = flatBars(T0, 60).filter((b, i) => i < 10 || i >= 15);
        const rows = [row(1, 0.00001)];
        const partway = pa.advance(shorted(), {fundingRows: rows, bars, toMs: T0 + 30 * MIN});
        expect(partway.fundingBtcCum).toBe(0);
        expect(partway.fundingThroughMs).toBe(T0);
        expect(partway.pendingFundingHours).toEqual([]);
        const done = pa.advance(partway, {fundingRows: rows, bars, toMs: T0 + H});
        let want = 0;
        for (let i = 1; i < 55; i++) {
            want += perBar(0.00001);                         // 55 bars exist, the first of them is the fill bar
        }
        expect(done.fundingBtcCum).toBe(want);
        expect(pa.advance(done, {fundingRows: rows, bars, toMs: T0 + H}).fundingBtcCum).toBe(want);
    });

    test('a zero rate or a flat position charges nothing; a long pays a positive rate; each bar at its open', () => {
        const bars = flatBars(T0, 60);
        expect(pa.advance(shorted(), {fundingRows: [row(1, 0)], bars, toMs: T0 + H}).fundingBtcCum).toBe(0);
        const flat = pa.advance(pa.newAccount(1), {fundingRows: [row(1, 0.00001)], bars, toMs: T0 + H});
        expect(flat.fundingBtcCum).toBe(0);
        const long = pa.applyFill(pa.advance(pa.newAccount(1), {fundingRows: [], bars: [], toMs: T0}),
            {side: 'buy', amountUsd: 1000, bar: bars[0], cause: 'rebalance'}).account;
        expect(pa.advance(long, {fundingRows: [row(1, 0.00001)], bars, toMs: T0 + H}).fundingBtcCum).toBeLessThan(0);
        const moving = bars.map((b, i) => ({time_ms: b.time_ms, open: 10000 + i, close: 10000 + i}));
        const out = pa.advance(shorted(), {fundingRows: [row(1, 0.00001)], bars: moving, toMs: T0 + H});
        let want = 0;
        for (let i = 1; i < 60; i++) {
            want += perBar(0.00001, -1000, 10000 + i);
        }
        expect(out.fundingBtcCum).toBe(want);
    });

    test('the first advance at point 0 starts at the hour of toMs and charges nothing before it', () => {
        const account = pa.advance(pa.newAccount(1), {fundingRows: [row(1, 0.00001)], bars: flatBars(T0 - H, 60),
            toMs: T0});
        expect(account.fundingThroughMs).toBe(T0);
        expect(account.fundingBtcCum).toBe(0);
    });

    test('a fill on a bar whose funding is already charged is refused', () => {
        const account = pa.advance(pa.newAccount(1), {fundingRows: [], bars: [], toMs: T0 + H});
        expect(() => pa.applyFill(account, {side: 'sell', amountUsd: 10, bar: {time_ms: T0, open: 10000},
            cause: 'rebalance'})).toThrow(/already charged/);
    });
});

describe('fills, positions and snapshots', () => {
    const bar = (time_ms, open) => ({time_ms, open, close: open});
    const sell = (account, amountUsd, open, time_ms = 1000 * 60) => pa.applyFill(account, {side: 'sell', amountUsd,
        bar: bar(time_ms, open), cause: 'rebalance'});

    test('adding to a short sets the USD-weighted harmonic mean; a partial close realises 1/entry - 1/exit', () => {
        const a = sell(pa.newAccount(1), 1000, 10001).account;
        const b = sell(a, 3000, 20001, 120000);
        expect(b.account.averagePrice).toBe(4000 / (1000 / 10000 + 3000 / 20000));
        expect(b.fill.positionAfter).toBe(-4000);
        const close = pa.applyFill(b.account, {side: 'buy', amountUsd: 1000, bar: bar(180000, 14999),
            cause: 'rebalance'});
        expect(close.fill.fillPrice).toBe(15000);
        expect(close.fill.realizedBtc).toBe(-1 * 1000 * (1 / b.account.averagePrice - 1 / 15000));
        expect(close.fill.positionAfter).toBe(-3000);
        expect(close.fill.averagePriceAfter).toBe(b.account.averagePrice);
    });

    test('a buy that is larger than the short flips the position at the fill price', () => {
        const a = sell(pa.newAccount(1), 1000, 10001).account;
        const flip = pa.applyFill(a, {side: 'buy', amountUsd: 3000, bar: bar(120000, 9999), cause: 'stop'});
        expect(flip.fill).toMatchObject({fillPrice: 10000, positionAfter: 2000, averagePriceAfter: 10000,
            cause: 'stop'});
        expect(flip.fill.realizedBtc).toBe(-1 * 1000 * (1 / 10000 - 1 / 10000));
        expect(flip.fill.feeBtc).toBe(0.00035 * 3000 / 10000);
    });

    test('closing the whole position leaves a flat account with no average price', () => {
        const a = sell(pa.newAccount(1), 1000, 10001).account;
        const closed = pa.applyFill(a, {side: 'buy', amountUsd: 1000, bar: bar(120000, 9999), cause: 'end'});
        expect(closed.fill).toMatchObject({positionAfter: 0, averagePriceAfter: 0});
        expect(closed.account.positionUsd).toBe(0);
    });

    test('a fill is refused for a bad side, cause, amount or bar', () => {
        const acc = pa.newAccount(1);
        const ok = {side: 'sell', amountUsd: 10, bar: bar(0, 1000), cause: 'rebalance'};
        expect(pa.applyFill(acc, ok).fill.amount).toBe(10);
        for (const patch of [{side: 'long'}, {cause: 'other'}, {amountUsd: 15}, {amountUsd: 0}, {amountUsd: -10},
            {amountUsd: NaN}, {bar: {time_ms: 0, open: 0}}, {bar: {time_ms: 1.5, open: 10}}, {bar: null}]) {
            expect(() => pa.applyFill(acc, Object.assign({}, ok, patch))).toThrow(/paperaccount/);
        }
        expect(() => pa.newAccount(0)).toThrow(/paperaccount/);
    });

    test('snapshotOf: unrealised profit at the mark, equity in BTC and USD, peaks and drawdown fractions', () => {
        const account = sell(pa.newAccount(1), 10000, 10001).account;    // short 10,000 USD at 10,000
        const fee = 0.00035 * 10000 / 10000;
        const first = pa.snapshotOf(account, {markPrice: 8000, markBarMs: 5});
        const unrealized = -10000 * (1 / 10000 - 1 / 8000);
        expect(first).toMatchObject({balanceBtc: 1 - fee, unrealizedBtc: unrealized, positionUsd: -10000,
            averagePrice: 10000, markPrice: 8000, markBarMs: 5, fundingThroughMs: null, pendingFundingHours: [],
            realizedBtcCum: 0, feesBtcCum: fee, fundingBtcCum: 0});
        expect(first.equityBtc).toBe(1 - fee + unrealized);
        expect(first.equityUsd).toBe(first.equityBtc * 8000);
        expect(first).toMatchObject({peakEquityUsd: first.equityUsd, peakEquityBtc: first.equityBtc, drawdownUsd: 0,
            drawdownBtc: 0});
        const lower = pa.snapshotOf(account, {markPrice: 12000, markBarMs: 6,
            peaks: {peakEquityUsd: first.peakEquityUsd, peakEquityBtc: first.peakEquityBtc}});
        expect(lower.peakEquityBtc).toBe(first.equityBtc);
        expect(lower.drawdownBtc).toBe((first.equityBtc - lower.equityBtc) / first.equityBtc);
        expect(lower.drawdownUsd).toBe((first.equityUsd - lower.equityUsd) / first.equityUsd);
        expect(lower.drawdownBtc).toBeGreaterThan(0);
        const flat = pa.snapshotOf(pa.newAccount(1), {markPrice: 9000, markBarMs: 1});
        expect(flat).toMatchObject({unrealizedBtc: 0, equityBtc: 1, equityUsd: 9000, averagePrice: 0});
        expect(() => pa.snapshotOf(account, {markPrice: 0, markBarMs: 1})).toThrow(/paperaccount/);
    });

    test('equity counts only accrued hours: pending hours add nothing', () => {
        const T0 = Date.UTC(2026, 11, 7, 8);
        const start = pa.applyFill(pa.advance(pa.newAccount(1), {fundingRows: [], bars: [], toMs: T0}),
            {side: 'sell', amountUsd: 1000, bar: bar(T0, 10000), cause: 'rebalance'}).account;
        const bars = Array.from({length: 120}, (_, i) => bar(T0 + i * MIN, 10000));
        const out = pa.advance(start, {fundingRows: [{time_ms: T0 + H, interest_1h: 0.00001}], bars, toMs: T0 + 2 * H});
        const snap = pa.snapshotOf(out, {markPrice: 10000, markBarMs: T0 + 2 * H - MIN});
        expect(snap.pendingFundingHours).toEqual([T0 + H]);
        expect(snap.fundingThroughMs).toBe(T0 + H);
        expect(snap.fundingBtcCum).toBe(out.fundingBtcCum);
        expect(snap.fundingBtcCum).toBeGreaterThan(0);
    });
});

describe('rebuild', () => {
    const DAY = 86400000;
    const P0 = Date.UTC(2026, 11, 7, 8);
    const BARS = Array.from({length: 3 * 1440 + 120}, (_, i) => ({time_ms: P0 - 60 * MIN + i * MIN,
        open: 10000 + (i % 7), close: 10000 + (i % 5)}));
    const ROWS = Array.from({length: 3 * 24 + 4}, (_, i) => ({time_ms: P0 - 59 * MIN + (i + 1) * H - H + 59 * MIN,
        interest_1h: 0.000005 * (1 + (i % 3))}));
    const fills = [{side: 'sell', amount: 1000, barMs: P0 + DAY, cause: 'rebalance'},
        {side: 'buy', amount: 1000, barMs: P0 + 2 * DAY + 7 * MIN, cause: 'rebalance'}];

    test('one snapshot per daily point, taken before that point\'s fill; fills and funding recomputed', () => {
        const out = pa.rebuild({point0: {point0Ms: P0, startingEquityBtc: 1}, paperFills: fills, fundingRows: ROWS,
            bars: BARS, endMs: P0 + 3 * DAY});
        expect(out.series.map((s) => s.pointMs)).toEqual([P0, P0 + DAY, P0 + 2 * DAY, P0 + 3 * DAY]);
        expect(out.series.map((s) => s.positionUsd)).toEqual([0, 0, -1000, 0]);
        expect(out.series[0].markBarMs).toBe(P0 - MIN);
        expect(out.series[0].markPrice).toBe(BARS.find((b) => b.time_ms === P0 - MIN).close);
        expect(out.fills.map((f) => f.barMs)).toEqual([P0 + DAY, P0 + 2 * DAY + 7 * MIN]);
        expect(out.fills[0].fillPrice).toBe(BARS.find((b) => b.time_ms === P0 + DAY).open - 1);
        expect(out.account.positionUsd).toBe(0);
        expect(out.series[3].fundingBtcCum).toBeGreaterThan(0);
        expect(out.series[3].peakEquityBtc).toBeGreaterThanOrEqual(out.series[3].equityBtc);
    });

    test('it equals stepping the account by hand, and it is the same whatever order the fills come in', () => {
        const byTime = new Map(BARS.map((b) => [b.time_ms, b]));
        let a = pa.newAccount(1);
        const step = (toMs) => {
            a = pa.advance(a, {fundingRows: ROWS, bars: BARS, toMs});
        };
        step(P0 + DAY);
        a = pa.applyFill(a, {side: 'sell', amountUsd: 1000, bar: byTime.get(P0 + DAY), cause: 'rebalance'}).account;
        step(P0 + 2 * DAY + 7 * MIN);
        a = pa.applyFill(a, {side: 'buy', amountUsd: 1000, bar: byTime.get(P0 + 2 * DAY + 7 * MIN),
            cause: 'rebalance'}).account;
        step(P0 + 3 * DAY);
        const input = {point0: {point0Ms: P0, startingEquityBtc: 1}, fundingRows: ROWS, bars: BARS,
            endMs: P0 + 3 * DAY};
        const out = pa.rebuild(Object.assign({paperFills: fills}, input));
        const reversed = pa.rebuild(Object.assign({paperFills: fills.slice().reverse()}, input));
        expect(out.account.fundingBtcCum).toBe(a.fundingBtcCum);
        expect(out.account.realizedBtcCum).toBe(a.realizedBtcCum);
        expect(out.account.feesBtcCum).toBe(a.feesBtcCum);
        expect(reversed.account).toEqual(out.account);
        expect(reversed.series).toEqual(out.series);
    });

    test('an absent 07:59 bar is marked at the latest earlier bar; a fill without its bar is refused', () => {
        const withoutBar = BARS.filter((b) => b.time_ms !== P0 + DAY - MIN);
        const out = pa.rebuild({point0: {point0Ms: P0, startingEquityBtc: 1}, paperFills: [], fundingRows: ROWS,
            bars: withoutBar, endMs: P0 + DAY});
        expect(out.series[1].markBarMs).toBe(P0 + DAY - 2 * MIN);
        expect(() => pa.rebuild({point0: {point0Ms: P0, startingEquityBtc: 1},
            paperFills: [{side: 'sell', amount: 1000, barMs: P0 + 5, cause: 'rebalance'}], fundingRows: ROWS,
            bars: BARS,
            endMs: P0 + DAY})).toThrow(/no bar starts/);
    });
});

describe('rebuild input bounds', () => {
    const P0 = Date.UTC(2026, 11, 7, 8);
    const call = (patch) => () => pa.rebuild(Object.assign({point0: {point0Ms: P0, startingEquityBtc: 1},
        paperFills: [], fundingRows: [], bars: [{time_ms: P0 - 60000, open: 1, close: 1}], endMs: P0}, patch));

    test('endMs must be an integer from point0Ms to 400 days after it', () => {
        expect(call({})().series).toHaveLength(1);
        for (const endMs of [Infinity, NaN, undefined, null, '5', P0 - 1, P0 + 401 * 86400000, P0 + 0.5]) {
            expect(call({endMs})).toThrow(/paperaccount: endMs/);
        }
    });

    test('paperFills and fundingRows must be arrays', () => {
        expect(call({paperFills: null})).toThrow(/paperaccount/);
        expect(call({fundingRows: {}})).toThrow(/paperaccount/);
    });
});

describe('purity', () => {
    test('no argument is changed, and the same inputs give equal outputs', () => {
        const deepFreeze = (v) => {
            if (v && typeof v === 'object') {
                Object.values(v).forEach(deepFreeze);
                Object.freeze(v);
            }
            return v;
        };
        const T0 = Date.UTC(2026, 11, 7, 8);
        const bars = deepFreeze(Array.from({length: 120}, (_, i) =>
            ({time_ms: T0 + i * MIN, open: 10000, close: 10000})));
        const rows = deepFreeze([{time_ms: T0 + H, interest_1h: 0.00001}, {time_ms: T0 + 2 * H, interest_1h: 0.00002}]);
        const a0 = deepFreeze(pa.newAccount(1));
        const a1 = deepFreeze(pa.applyFill(pa.advance(a0, {fundingRows: [], bars: [], toMs: T0}), {side: 'sell',
            amountUsd: 1000, bar: bars[0], cause: 'rebalance'}).account);
        const x = pa.advance(a1, {fundingRows: rows, bars, toMs: T0 + 2 * H});
        expect(pa.advance(a1, {fundingRows: rows, bars, toMs: T0 + 2 * H})).toEqual(x);
        expect(a1.fundingBtcCum).toBe(0);
        expect(x).not.toBe(a1);
    });

    test('the module requires nothing and reads no clock, no environment and no random source', () => {
        const source = fs.readFileSync(path.join(ROOT, 'src/forward/paperaccount.js'), 'utf8');
        expect(source).not.toMatch(/require\(|\bimport\b|Date\.now|new Date|process\.|Math\.random/);
        expect(source).not.toMatch(/private\/|API_KEY|SECRET/);
    });
});
