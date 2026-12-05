/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The paper account of the carry forward test: fills, fees, funding and equity of BTC-PERPETUAL (inverse: size in
 * USD; margin, profit, fees and funding in BTC) as one pure function of the logged fills and the public data. It
 * implements section 1.5 of docs/go-no-go/forward-test-carry-testnet.md and nothing else; section 5.3 ("The
 * paper-account module") gives its exports. The runner and the evaluation both call it.
 *
 * Pure: no I/O, no clock, no network, no `require`. Every call returns new values and changes none of its arguments.
 * The data it takes are plain arrays, shaped as the data reader returns them:
 *   bars         `{time_ms, open, close}`, 1-minute bars, named by start time, oldest first
 *   fundingRows  `{time_ms, interest_1h}`, hourly, oldest first; a row stamped T covers the hour [T - 1 h, T)
 *
 * Each rule copies the frozen backtest (src/backtest/simbroker.js unless another file is named); the parity test
 * (__tests__/forward.paperaccount.unit.test.js) runs that code on the same bars and compares.
 */

const TICK = 0.5;                       // historicalconnector.js:43
const SLIPPAGE_TICKS = 2;               // g2-carry.run.json:15
const TAKER_FEE = 0.00035;              // g2-carry.run.json:19
const CONTRACT_USD = 10;                // historicalconnector.js:43
const MINUTE_MS = 60000;
const HOUR_MS = 3600000;
const DAY_MS = 86400000;
const EIGHT_HOURS_MS = 8 * HOUR_MS;     // simbroker.js:29
const EPS = 1e-9;                       // simbroker.js:30
const MAX_DAYS = 400;                   // a bound on rebuild's daily loop; the test runs far fewer days

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

function need(ok, message) {
    if (!ok) {
        throw new Error(`paperaccount: ${message}`);
    }
}

/** Deposits plus realised profit minus fees plus funding, in BTC (simbroker.js:570-573). */
function balanceOf(account) {
    return account.startingEquityBtc + account.realizedBtcCum - account.feesBtcCum + account.fundingBtcCum;
}

/**
 * The account at point 0: balance `startingEquityBtc`, no position, `fundingThroughMs` null, no pending hours.
 * `segments` is the position timeline funding reads: `positionUsd` held at every bar from `fromMs` on.
 */
function newAccount(startingEquityBtc) {
    need(isNum(startingEquityBtc) && startingEquityBtc > 0, 'startingEquityBtc must be a positive number');
    return {
        startingEquityBtc, realizedBtcCum: 0, feesBtcCum: 0, fundingBtcCum: 0, positionUsd: 0, averagePrice: 0,
        fundingThroughMs: null, pendingFundingHours: [], lastFundingRow: null, segments: [{fromMs: 0, positionUsd: 0}],
    };
}

/**
 * Book one market fill at the open of `bar`, worsened by 2 ticks (1.0 USD): a sell fills at open - 1.0, a buy at
 * open + 1.0 (simbroker.js:743, :753). The fee is `0.00035 x amountUsd / fillPrice` in BTC, unrounded
 * (simbroker.js:928-937). The average price of an added position is the USD-weighted harmonic mean, and closing
 * realises `closedUsd x (1 / entry - 1 / exit)` for a long and the negative for a short (simbroker.js:920-922,
 * :943-968). A fill is whole and has no volume limit. From the bar after `bar`, funding is charged on the new
 * position; the fill's own bar is charged on the position before it (simbroker.js:514, :523).
 * @param {Object} account
 * @param {{side: string, amountUsd: number, bar: {time_ms: number, open: number}, cause: string}} fill
 * @returns {{account: Object, fill: Object}} the new account and the values of a `paperFill` record that this module
 *          decides: cause, barMs, side, amount, open, fillPrice, slippageTicks, tickSize, feeRate, feeBtc,
 *          realizedBtc, positionAfter, averagePriceAfter
 */
function applyFill(account, {side, amountUsd, bar, cause}) {
    need(side === 'buy' || side === 'sell', 'side must be buy or sell');
    need(['rebalance', 'end', 'stop'].includes(cause), 'cause must be rebalance, end or stop');
    const contracts = amountUsd / CONTRACT_USD;
    need(isNum(amountUsd) && amountUsd > 0 && Math.abs(contracts - Math.round(contracts)) < EPS,
        'amountUsd must be a positive multiple of 10');
    need(bar && Number.isSafeInteger(bar.time_ms) && isNum(bar.open) && bar.open > 0, 'bar needs time_ms and open');
    need(account.fundingThroughMs === null || bar.time_ms + MINUTE_MS >= account.fundingThroughMs,
        'the fill is on a bar whose funding is already charged');
    const price = side === 'buy' ? bar.open + SLIPPAGE_TICKS * TICK : bar.open - SLIPPAGE_TICKS * TICK;
    const fee = TAKER_FEE * amountUsd / price;
    const q = side === 'buy' ? amountUsd : -amountUsd;
    let size = account.positionUsd;
    let average = account.averagePrice;
    let realized = 0;
    if (size === 0 || Math.sign(size) === Math.sign(q)) {
        const abs = Math.abs(size);
        average = abs === 0 ? price : (abs + amountUsd) / (abs / average + amountUsd / price);
        size += q;
    } else {
        const closing = Math.min(amountUsd, Math.abs(size));
        realized = Math.sign(size) * closing * (1 / average - 1 / price);
        const rest = amountUsd - closing;
        size += q;
        if (Math.abs(size) < EPS) {
            size = 0;
            average = 0;
        } else if (rest > 0) {
            average = price;
        }
    }
    const next = Object.assign({}, account, {
        realizedBtcCum: account.realizedBtcCum + realized, feesBtcCum: account.feesBtcCum + fee, positionUsd: size,
        averagePrice: average,
        segments: account.segments.concat([{fromMs: bar.time_ms + MINUTE_MS, positionUsd: size}]),
    });
    return {account: next, fill: {cause, barMs: bar.time_ms, side, amount: amountUsd, open: bar.open,
        fillPrice: price, slippageTicks: SLIPPAGE_TICKS, tickSize: TICK, feeRate: TAKER_FEE, feeBtc: fee,
        realizedBtc: realized, positionAfter: size, averagePriceAfter: average}};
}

function checkSorted(list, what) {
    need(Array.isArray(list), `${what} must be an array`);
    for (let i = 1; i < list.length; i++) {
        need(list[i].time_ms > list[i - 1].time_ms, `${what} must be in strictly increasing time order`);
    }
}

/**
 * Charge funding for every whole hour in `[fundingThroughMs, toMs)`, bar by bar, on the position held at the bar
 * before that bar's fills, valued at the bar's open (simbroker.js:1024-1037):
 *   received_btc = -sign(size) x rate_8h x (|size_usd| / open) x (60,000 ms / 8 h)   (rate_8h = 8 x interest_1h)
 * A bar that does not exist gets no funding. The hour a bar belongs to is covered by the row stamped at the hour's
 * end (fundinghistory.js:6-14, :78-83). An hour with no row is charged at the last earlier row's rate
 * (simbroker.js:1011-1015), but only once a later row exists; until then it is pending, charging stops there, and
 * `fundingThroughMs` stays at its start. `fundingThroughMs` moves over whole hours only, so a partly elapsed hour is
 * charged by the call that completes it: pass every bar from `fundingThroughMs` each time.
 * A null `fundingThroughMs` (point 0) starts at the hour that contains `toMs`: nothing was held before.
 * An hour with no earlier row at all is charged at rate 0 once a later row exists, as the broker's constant default.
 * @param {Object} account
 * @param {{fundingRows: Array, bars: Array, toMs: number}} data
 * @returns {Object} the new account; `pendingFundingHours` lists the hour starts that could not be charged yet
 */
function advance(account, {fundingRows, bars, toMs}) {
    need(Number.isSafeInteger(toMs), 'toMs must be an integer');
    checkSorted(fundingRows, 'fundingRows');
    checkSorted(bars, 'bars');
    fundingRows.forEach((r) => need(r.time_ms % HOUR_MS === 0 && isNum(r.interest_1h), 'a funding row is malformed'));
    bars.forEach((b) => need(isNum(b.open) && b.open > 0, 'a bar has no positive open'));
    const hourEnd = Math.floor(toMs / HOUR_MS) * HOUR_MS;
    let hour = account.fundingThroughMs === null ? hourEnd : account.fundingThroughMs;
    need(hour % HOUR_MS === 0, 'fundingThroughMs must be a whole hour');
    const lastStamp = fundingRows.length ? fundingRows[fundingRows.length - 1].time_ms : -Infinity;
    let funding = account.fundingBtcCum;
    let carried = account.lastFundingRow;
    let r = 0;
    let b = 0;
    let s = 0;
    const segments = account.segments;
    while (hour + HOUR_MS <= toMs) {
        const stamp = hour + HOUR_MS;
        while (r < fundingRows.length && fundingRows[r].time_ms < stamp) {
            carried = fundingRows[r++];
        }
        let row = r < fundingRows.length && fundingRows[r].time_ms === stamp ? fundingRows[r] : null;
        if (row === null && lastStamp <= stamp) {
            break;
        }
        row = row || carried;
        const rate = row ? 8 * row.interest_1h : 0;
        if (row) {
            carried = row;
        }
        while (b < bars.length && bars[b].time_ms < hour) {
            b++;
        }
        for (; b < bars.length && bars[b].time_ms < stamp; b++) {
            while (s + 1 < segments.length && segments[s + 1].fromMs <= bars[b].time_ms) {
                s++;
            }
            const size = segments[s].positionUsd;
            if (size !== 0 && rate !== 0) {
                funding += -Math.sign(size) * rate * (Math.abs(size) / bars[b].open) * (MINUTE_MS / EIGHT_HOURS_MS);
            }
        }
        hour = stamp;
    }
    const pending = [];
    for (let h = hour; h + HOUR_MS <= toMs; h += HOUR_MS) {
        pending.push(h);
    }
    return Object.assign({}, account, {fundingBtcCum: funding, fundingThroughMs: hour, pendingFundingHours: pending,
        lastFundingRow: carried});
}

/**
 * The `snapshot` fields this module decides (section 5.3). `equityBtc` is the balance plus the unrealised profit at
 * `markPrice` (the 07:59 close), `size x (1 / averagePrice - 1 / price)` (historicalconnector.js:423-429);
 * `equityUsd` is `equityBtc x markPrice`. The peaks and drawdowns need the account's history, so the caller passes the
 * previous snapshot's peaks (`peaks`, else this point is the first peak); a drawdown is `(peak - equity) / peak`, a
 * fraction, in USD and in BTC.
 * @returns {Object} balanceBtc, equityBtc, equityUsd, unrealizedBtc, positionUsd, averagePrice, realizedBtcCum,
 *          feesBtcCum, fundingBtcCum, fundingThroughMs, pendingFundingHours, markBarMs, markPrice, peakEquityUsd,
 *          peakEquityBtc, drawdownUsd, drawdownBtc
 */
function snapshotOf(account, {markPrice, markBarMs, peaks}) {
    need(isNum(markPrice) && markPrice > 0 && Number.isSafeInteger(markBarMs), 'markPrice and markBarMs are required');
    const size = account.positionUsd;
    const unrealized = size === 0 ? 0 : size * (1 / account.averagePrice - 1 / markPrice);
    const balance = balanceOf(account);
    const equityBtc = balance + unrealized;
    const equityUsd = equityBtc * markPrice;
    const peakUsd = Math.max(equityUsd, peaks ? peaks.peakEquityUsd : -Infinity);
    const peakBtc = Math.max(equityBtc, peaks ? peaks.peakEquityBtc : -Infinity);
    return {markBarMs, markPrice, balanceBtc: balance, equityBtc, equityUsd, unrealizedBtc: unrealized,
        positionUsd: size, averagePrice: account.averagePrice, realizedBtcCum: account.realizedBtcCum,
        feesBtcCum: account.feesBtcCum, fundingBtcCum: account.fundingBtcCum,
        fundingThroughMs: account.fundingThroughMs, pendingFundingHours: account.pendingFundingHours.slice(),
        peakEquityUsd: peakUsd, peakEquityBtc: peakBtc, drawdownUsd: peakUsd > 0 ? (peakUsd - equityUsd) / peakUsd : 0,
        drawdownBtc: peakBtc > 0 ? (peakBtc - equityBtc) / peakBtc : 0};
}

/**
 * The account and the daily series from the ledger's POINT0 line and `paperFill` records and the final public data.
 * Fill prices, fees and funding are recomputed (section 1.5), never read from the ledger.
 * At every daily point P (`point0Ms` + k days, up to `endMs`) the account is advanced to P and a snapshot is taken
 * at the 07:59 close, before any fill at P; the fills are then booked in time order. Funding is charged through the
 * last whole hour before `endMs`. A point whose 07:59 bar is absent is marked at the latest earlier bar.
 * @param {{point0: {point0Ms: number, startingEquityBtc: number}, paperFills: Array<{side: string, amount: number,
 *        barMs: number, cause: string}>, fundingRows: Array, bars: Array, endMs: number}} input
 * @returns {{account: Object, series: Array<Object>, fills: Array<Object>}} the account after every fill, one
 *          snapshot per daily point (with `pointMs`), and the recomputed fill values (as `applyFill` returns them)
 */
function rebuild({point0, paperFills, fundingRows, bars, endMs}) {
    need(point0 && Number.isSafeInteger(point0.point0Ms), 'point0 needs point0Ms');
    need(Number.isSafeInteger(endMs) && endMs >= point0.point0Ms && endMs - point0.point0Ms <= MAX_DAYS * DAY_MS,
        `endMs must be an integer from point0Ms to ${MAX_DAYS} days after it`);
    need(Array.isArray(paperFills) && Array.isArray(fundingRows), 'paperFills and fundingRows must be arrays');
    checkSorted(bars, 'bars');
    const byTime = new Map(bars.map((bar) => [bar.time_ms, bar]));
    const fills = paperFills.map((f, i) => ({f, i})).sort((x, y) => x.f.barMs - y.f.barMs || x.i - y.i);
    let account = newAccount(point0.startingEquityBtc);
    const series = [];
    const booked = [];
    let next = 0;
    const bookUntil = (limit) => {
        for (; next < fills.length && fills[next].f.barMs < limit; next++) {
            const {f} = fills[next];
            const bar = byTime.get(f.barMs);
            need(bar, `no bar starts at the fill bar ${f.barMs}`);
            account = advance(account, {fundingRows, bars, toMs: f.barMs});
            const done = applyFill(account, {side: f.side, amountUsd: f.amount, bar, cause: f.cause});
            account = done.account;
            booked.push(done.fill);
        }
    };
    let peaks = null;
    for (let p = point0.point0Ms; p <= endMs; p += DAY_MS) {
        bookUntil(p);
        account = advance(account, {fundingRows, bars, toMs: p});
        let mark = byTime.get(p - MINUTE_MS);
        for (let t = p - 2 * MINUTE_MS; !mark && t >= p - DAY_MS; t -= MINUTE_MS) {
            mark = byTime.get(t);
        }
        need(mark && isNum(mark.close), `no bar to mark the point ${p}`);
        const snap = snapshotOf(account, {markPrice: mark.close, markBarMs: mark.time_ms, peaks});
        peaks = {peakEquityUsd: snap.peakEquityUsd, peakEquityBtc: snap.peakEquityBtc};
        series.push(Object.assign({pointMs: p}, snap));
    }
    bookUntil(Infinity);
    account = advance(account, {fundingRows, bars, toMs: endMs});
    return {account, series, fills: booked};
}

module.exports = {
    newAccount, applyFill, advance, snapshotOf, rebuild, balanceOf,
    TICK, SLIPPAGE_TICKS, TAKER_FEE, CONTRACT_USD, MINUTE_MS, HOUR_MS, DAY_MS,
};
