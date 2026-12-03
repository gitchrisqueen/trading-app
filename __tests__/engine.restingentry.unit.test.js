/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Issue #192: an entry order that never fills and is never cancelled stops all trading in silence, because the engine
// opens one bracket per instrument (`canOpenNewBracket`). Before #184 a spec-rules stop-market entry did exactly that:
// the spec missed-entry rule (`specHandleMissedEntries`) cancels only when price moves toward the target, so a
// stop-market entry that price moved away from rested for 7.5 months of a backtest. #184 stopped the spec rules from
// sending a stop-market entry, and the legacy missed-entry rule cancels in either direction.
//
// The invariant these tests pin: under both exit rule sets, an entry the engine sends ends in a fill or a cancel once
// price moves past the fill depth of the broker (it is crossed) or past the missed-entry line, so the instrument is
// free again. It is bounded by price movement, not by time: there is no time-based expiry, and a spec limit entry
// rests for as long as price stays between the entry and the missedEntryFraction line. The 7-day bound in the replays
// is an empirical check on seeds 4, 5 and 7, not a rule. No rule is added here; a change to an entry type, the
// missed-entry rule or the order types must keep the invariant, or update the guard test on purpose.
//
// Not covered here: a cancel that races a fill, a cancel that times out, a partial fill followed by a missed-entry
// move (engine.exits.unit.test.js has a partial fill with a failed missed-entry cancel), a bracket cancelled by a zone
// invalidation while its entry rests, and live queue position (the `touch` fill rule is optimistic: a touch at the
// limit price may not fill on an exchange). A cancel that fails or is rejected once is covered in section 1.
//
// Buy bracket: stop 9900, entry 10000, target 10300 (risk 100, reward 300). Sell bracket: stop 10100, entry 10000,
// target 9700. The spec missed-entry line is 1/3 of the reward toward the target (10100 / 9900); the legacy line is
// 2/3 of the reward away in either direction (a price beyond 9800 or 10200 for either bracket).

const TradingLogic = require('../src/tradinglogic');
const SimBroker = require('../src/backtest/simbroker');
const exits = require('../src/engine/exits');
const {runBacktest} = require('../src/backtest/runner');
const {buildTradeLog} = require('../src/backtest/tradelog');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {syntheticReplay, mulberry32} = require('./fixtures/replay-synthetic');

const ORDER_TYPES = {
    buylimit: 'buy_limit', buystopmarket: 'buy_stop_market', selllimit: 'sell_limit',
    sellstopmarket: 'sell_stop_market', buymarket: 'buy_market', sellmarket: 'sell_market'
};
const INSTRUMENT = 'BTC-TEST';
const LTF = '1';
const OE = {freshness: 3, strength: 2, time: 2, profitZone: 3};
const SIZE = 30;

const SIDES = {
    buy: {uid: 'S:9900|E:10000|T:10300|1700000000|1700000100', stop: 9900, entry: 10000, target: 10300, sign: 1},
    sell: {uid: 'S:10100|E:10000|T:9700|1700000000|1700000100', stop: 10100, entry: 10000, target: 9700, sign: -1}
};
// A price `d` points from the entry toward the target (positive) or toward the stop (negative)
const at = (side, d) => SIDES[side].entry + SIDES[side].sign * d;

/** An exchange fake: resting orders by label, a position, a settable price. A resting order fills only when told. */
function exchange() {
    const x = {
        price: 10000,
        position: {size: 0, leverage: 1, floating_profit_loss: 0},
        live: new Map(),
        getOrderTypes: jest.fn(() => ORDER_TYPES),
        placeOrder: jest.fn((instrument, orderType, amount, price, label) => {
            const o = {label, direction: orderType.split('_')[0], amount, order_id: label, price,
                order_type: orderType};
            if (/stop_market$/.test(orderType)) {
                o.stop_price = price;
            }
            if (!/_market$/.test(orderType) || /stop_market$/.test(orderType)) {
                x.live.set(label, o);
            }
            return Promise.resolve();
        }),
        failCancels: 0,
        cancelByLabel: jest.fn((label) => {
            if (x.failCancels > 0) {
                x.failCancels--;
                return Promise.resolve(false);
            }
            x.live.delete(label);
            return Promise.resolve(true);
        }),
        editStopOrder: jest.fn(() => Promise.resolve()),
        getOpenOrders: jest.fn(() => Promise.resolve({result: [...x.live.values()]})),
        getPosition: jest.fn(() => x.position),
        closeOpenPosition: jest.fn(() => {
            x.position = {size: 0, leverage: 1, floating_profit_loss: 0};
            return Promise.resolve(true);
        }),
        getCurrentPriceStored: jest.fn(() => x.price),
        isLoggedIn: jest.fn(() => true),
        getAccountTotalBTC: jest.fn(() => 1)
    };
    return x;
}

function engine(x, rules) {
    const options = rules === 'legacy' ? {backtest: true, params: {exitRules: 'legacy'}} : {};
    const tl = new TradingLogic(x, false, options);
    tl.LTF = LTF;
    tl.insturmentTimeframeMap = new Map([[LTF, INSTRUMENT]]);
    tl.bracketReleaseGraceMs = 0;
    jest.spyOn(tl, 'getBracketTradeSize').mockReturnValue({size: SIZE, reason: null});
    return tl;
}

function bracket(tl, side) {
    const s = SIDES[side];
    const blank = tl.getBracketOrderBlank();
    return tl.createCompleteBracketOrder(side === 'buy' ? blank.BUY : blank.SELL, s.stop, s.entry, s.target, OE);
}

/** Queue the bracket at `price` and run one placement pass. Returns the entry orders the engine sent. */
async function queueAt(tl, x, side, price) {
    x.price = price;
    tl.ordersQueue.set(SIDES[side].uid, bracket(tl, side));
    await tl.placeQueuedBracketOrders();
    return x.placeOrder.mock.calls.filter((c) => /\|entry$/.test(c[4])).map((c) => ({type: c[1], price: c[3]}));
}

const entryLabel = (side) => SIDES[side].uid + '|entry';

/** Price at p, then `n` polls of the open orders (the cancel, the release of the bracket and a late update). */
async function poll(tl, x, price, n = 1) {
    x.price = price;
    for (let i = 0; i < n; i++) {
        await tl.handleOpenOrders();
    }
}

/** The exchange fills the whole entry: the position opens and the update reaches the engine. */
async function fillEntry(tl, x, side) {
    x.live.delete(entryLabel(side));
    x.position = {size: SIZE * SIDES[side].sign, leverage: 1, floating_profit_loss: 0};
    await tl.handleOrderUpdates([{label: entryLabel(side), order_state: 'filled', filled_amount: SIZE, amount: SIZE,
        direction: side}]);
}

/** The target fills: the position is flat, the exchange drops the other leg, and the update reaches the engine. */
async function fillTarget(tl, x, side) {
    const uid = SIDES[side].uid;
    x.live.delete(uid + '|target');
    x.live.delete(uid + '|stop');
    x.position = {size: 0, leverage: 1, floating_profit_loss: 0};
    await tl.handleOrderUpdates([{label: uid + '|target', order_state: 'filled', filled_amount: SIZE, amount: SIZE,
        direction: side === 'buy' ? 'sell' : 'buy'}]);
}

const entryResting = (x, side) => x.live.has(entryLabel(side));

afterEach(() => jest.restoreAllMocks());

// ---------------------------------------------------------------------------------------------------------------
// 1. Spec rules
// ---------------------------------------------------------------------------------------------------------------

describe.each(['buy', 'sell'])('spec exit rules, %s bracket', (side) => {
    const s = SIDES[side];

    test('every entry the engine sends is a limit at the proximal line, over a sweep of prices', async () => {
        const sent = [];
        const ready = [];
        // From 200 points beyond the stop side to 200 beyond the target side, in steps of 10
        for (let d = -200; d <= 400; d += 10) {
            const x = exchange();
            const tl = engine(x, 'spec');
            const orders = await queueAt(tl, x, side, at(side, d));
            sent.push(...orders);
            // A price at the entry or past it toward the stop sends nothing and leaves the queue (#179). A price
            // within queuedEntryReadyFraction of the reward from the entry sends a limit. Further out it waits.
            const reward = Math.abs(s.target - s.entry);
            const expectSent = d > 0 && d <= reward * tl.params.queuedEntryReadyFraction;
            ready.push([d, orders.length === 1]);
            expect([d, orders.length]).toEqual([d, expectSent ? 1 : 0]);
            expect(tl.getQueuedOrders().has(s.uid)).toBe(d > 0 && !expectSent);
        }
        expect(ready.filter(([, yes]) => yes).length).toBeGreaterThan(5);
        expect(new Set(sent.map((o) => o.type))).toEqual(new Set([side + '_limit']));
        expect(new Set(sent.map((o) => o.price))).toEqual(new Set([s.entry]));
    });

    test('a resting limit that price leaves toward the target is cancelled at missedEntryFraction, and the ' +
        'instrument is free again', async () => {
        const x = exchange();
        const tl = engine(x, 'spec');
        expect(await queueAt(tl, x, side, at(side, 20))).toEqual([{type: side + '_limit', price: s.entry}]);
        const line = Math.abs(s.target - s.entry) * tl.params.missedEntryFraction;
        expect(line).toBe(100);
        // On the line and just inside it: the entry keeps resting, and the instrument is still reserved
        for (const d of [0, 50, line]) {
            await poll(tl, x, at(side, d));
            expect(entryResting(x, side)).toBe(true);
            expect(tl.canOpenNewBracket()).toBe(false);
        }
        // Past the line: cancelled
        await poll(tl, x, at(side, line + 0.5));
        expect(x.cancelByLabel.mock.calls.map((c) => c[0])).toEqual([entryLabel(side)]);
        expect(entryResting(x, side)).toBe(false);
        await poll(tl, x, at(side, line + 0.5), 2);
        expect(tl.canOpenNewBracket()).toBe(true);
    });

    test('a cancel that fails once is retried on the next poll, and the instrument is free after it succeeds',
        async () => {
            const x = exchange();
            const tl = engine(x, 'spec');
            await queueAt(tl, x, side, at(side, 20));
            x.failCancels = 1;
            await poll(tl, x, at(side, 150));
            expect(x.cancelByLabel).toHaveBeenCalledTimes(1);
            expect(entryResting(x, side)).toBe(true);
            expect(tl.canOpenNewBracket()).toBe(false);
            await poll(tl, x, at(side, 150), 3);
            expect(x.cancelByLabel.mock.calls.map((c) => c[0])).toEqual([entryLabel(side), entryLabel(side)]);
            expect(entryResting(x, side)).toBe(false);
            expect(tl.canOpenNewBracket()).toBe(true);
        });

    test('a resting limit that price leaves toward the stop is never cancelled by the engine: the exchange fills ' +
        'it, and the instrument is free once the bracket ends', async () => {
        const x = exchange();
        const tl = engine(x, 'spec');
        await queueAt(tl, x, side, at(side, 20));
        // Price runs through the entry, to the stop and beyond it. A limit is crossed on the way (see section 3
        // for the simulated broker's rule), so the engine has nothing to cancel and cancels nothing
        for (const d of [-1, -50, -100, -150, -400]) {
            await poll(tl, x, at(side, d));
            expect(x.cancelByLabel).not.toHaveBeenCalled();
        }
        // The fill arrives, the legs are armed, and the target later fills: the bracket is finished
        await fillEntry(tl, x, side);
        expect(x.live.has(s.uid + '|stop')).toBe(true);
        expect(x.live.has(s.uid + '|target')).toBe(true);
        expect(tl.canOpenNewBracket()).toBe(false);
        await fillTarget(tl, x, side);
        await poll(tl, x, s.target, 2);
        expect(tl.canOpenNewBracket()).toBe(true);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// 2. Legacy rules
// ---------------------------------------------------------------------------------------------------------------

describe.each(['buy', 'sell'])('legacy exit rules, %s bracket (backtest comparison only)', (side) => {
    const s = SIDES[side];
    // 2/3 of the reward of 300
    const LINE = 200;

    test('the stop-market entry from inside the zone is cancelled once price is past the line on the side away ' +
        'from the target', async () => {
        const x = exchange();
        const tl = engine(x, 'legacy');
        expect(tl.params.missedEntryCancelFraction * Math.abs(s.target - s.entry)).toBeCloseTo(LINE, 9);
        // Price between the stop and the entry: the legacy conversion to a stop-market entry at the entry price
        expect(await queueAt(tl, x, side, at(side, -50))).toEqual([{type: side + '_stop_market', price: s.entry}]);
        // Price now leaves on the side away from the target (the case of the issue). Up to the line it rests
        for (const d of [-60, -100, -150, -LINE]) {
            await poll(tl, x, at(side, d));
            expect(entryResting(x, side)).toBe(true);
            expect(tl.canOpenNewBracket()).toBe(false);
        }
        // The first poll past the line cancels it, well beyond the stop
        await poll(tl, x, at(side, -(LINE + 0.5)));
        expect(x.cancelByLabel.mock.calls.map((c) => c[0])).toEqual([entryLabel(side)]);
        expect(entryResting(x, side)).toBe(false);
        await poll(tl, x, at(side, -(LINE + 0.5)), 2);
        expect(tl.canOpenNewBracket()).toBe(true);
    });

    test('a stop-market entry whose cancel fails once is cancelled on a later poll', async () => {
        const x = exchange();
        const tl = engine(x, 'legacy');
        await queueAt(tl, x, side, at(side, -50));
        x.failCancels = 1;
        await poll(tl, x, at(side, -(LINE + 50)));
        expect(entryResting(x, side)).toBe(true);
        expect(tl.canOpenNewBracket()).toBe(false);
        await poll(tl, x, at(side, -(LINE + 50)), 3);
        expect(entryResting(x, side)).toBe(false);
        expect(tl.canOpenNewBracket()).toBe(true);
    });

    test('a gap through the stop and the zone cancels the stop-market entry on the first poll', async () => {
        const x = exchange();
        const tl = engine(x, 'legacy');
        await queueAt(tl, x, side, at(side, -50));
        await poll(tl, x, at(side, -1000));
        expect(entryResting(x, side)).toBe(false);
        await poll(tl, x, at(side, -1000), 2);
        expect(tl.canOpenNewBracket()).toBe(true);
    });

    test('the stop-market entry that price leaves toward the target is cancelled by the same rule', async () => {
        const x = exchange();
        const tl = engine(x, 'legacy');
        await queueAt(tl, x, side, at(side, -50));
        await poll(tl, x, at(side, LINE));
        expect(entryResting(x, side)).toBe(true);
        await poll(tl, x, at(side, LINE + 0.5));
        expect(entryResting(x, side)).toBe(false);
    });

    test('a limit entry is cancelled in either direction too', async () => {
        for (const d of [LINE + 0.5, -(LINE + 0.5)]) {
            const x = exchange();
            const tl = engine(x, 'legacy');
            expect(await queueAt(tl, x, side, at(side, 20))).toEqual([{type: side + '_limit', price: s.entry}]);
            await poll(tl, x, at(side, d));
            expect([d, entryResting(x, side)]).toEqual([d, false]);
            await poll(tl, x, at(side, d), 2);
            expect(tl.canOpenNewBracket()).toBe(true);
        }
    });

    test('the legacy rules send only limit and stop-market entries, over a sweep of prices', async () => {
        const types = new Set();
        for (let d = -200; d <= 400; d += 10) {
            const x = exchange();
            const tl = engine(x, 'legacy');
            (await queueAt(tl, x, side, at(side, d))).forEach((o) => types.add(o.type));
        }
        expect(types).toEqual(new Set([side + '_limit', side + '_stop_market']));
    });
});

// ---------------------------------------------------------------------------------------------------------------
// 3. Guard: the combination that stalled
// ---------------------------------------------------------------------------------------------------------------

describe('guard: spec entries and the spec missed-entry rule', () => {
    const TYPES = new Set(Object.values(ORDER_TYPES));
    const isLimit = (type) => /_limit$/.test(type);
    const isMarket = (type) => /_market$/.test(type) && !/stop_market$/.test(type);

    async function specEntryTypes() {
        const sent = new Set();
        for (const side of ['buy', 'sell']) {
            for (let d = -400; d <= 600; d += 5) {
                const x = exchange();
                const tl = engine(x, 'spec');
                (await queueAt(tl, x, side, at(side, d))).forEach((o) => sent.add(o.type));
            }
        }
        return sent;
    }

    test('the spec rules send only limit or market entries, because specHandleMissedEntries cancels only toward ' +
        'the target', async () => {
        const sent = await specEntryTypes();
        const resting = [...sent].filter((t) => !isLimit(t) && !isMarket(t));
        // The failure message is the explanation: read it before changing this test
        const why = `GUARD for issue #192. The spec rules now send an entry of type ${JSON.stringify(resting)}, ` +
            `which is neither a limit nor a market order. specHandleMissedEntries cancels an entry only when price ` +
            `moves toward the target, so a resting entry of that type that price leaves on the stop side is ` +
            `never filled and never cancelled, and canOpenNewBracket stays false for the rest of the run ` +
            `(the 7.5-month stall of issue #192). Add a cancel rule for that entry type, test it in this file, ` +
            `and only then update this guard.`;
        if (resting.length > 0) {
            throw new Error(why);
        }
        expect(sent).toEqual(new Set(['buy_limit', 'sell_limit']));
        expect([...sent].every((t) => TYPES.has(t))).toBe(true);
    });

    test('the premise of the guard: the spec missed-entry rule cancels toward the target and never the other way',
        async () => {
            const target = (d) => exits.isMissedEntry('buy', 10000, 10300, 10000 + d, {missedEntryFraction: 1 / 3});
            expect(target(100.5)).toBe(true);
            // A move of any size toward the stop is not a missed entry under the spec rule
            expect([-1, -100, -1000, -9999].map(target)).toEqual([false, false, false, false]);
            const sell = (d) => exits.isMissedEntry('sell', 10000, 9700, 10000 + d, {missedEntryFraction: 1 / 3});
            expect(sell(-100.5)).toBe(true);
            expect([1, 100, 1000, 9999].map(sell)).toEqual([false, false, false, false]);
        });

    test('the guard would catch the old combination: a stop-market entry under the spec missed-entry rule rests',
        async () => {
            // Put a resting buy stop-market entry (what the spec rules sent before #184) in front of the spec
            // handler, and price far on the stop side. Nothing cancels it, and the instrument stays reserved.
            const x = exchange();
            const tl = engine(x, 'spec');
            const orders = await queueAt(tl, x, 'buy', 10050);
            expect(orders).toEqual([{type: 'buy_limit', price: 10000}]);
            const label = entryLabel('buy');
            x.live.set(label, Object.assign({}, x.live.get(label), {order_type: 'buy_stop_market',
                stop_price: 10000}));
            await poll(tl, x, 9000, 3);
            expect(x.cancelByLabel).not.toHaveBeenCalled();
            expect(entryResting(x, 'buy')).toBe(true);
            expect(tl.canOpenNewBracket()).toBe(false);
        });
});

// ---------------------------------------------------------------------------------------------------------------
// 4. The simulated broker: when does a resting limit fill?
// ---------------------------------------------------------------------------------------------------------------

describe('simulated broker: a resting spec limit entry', () => {
    const I = 'BTC-PERPETUAL';
    const T0 = 1700000000000;
    const MIN = 60000;
    const TICK = 0.5;
    const bar = (i, open, high, low, close) => ({time: T0 + i * MIN, open, high, low, close, volume: 1});

    // A resting limit is placed after bar 0 (close 10100 for a buy, 9900 for a sell: it is not marketable).
    async function resting(side, options) {
        const b = new SimBroker(Object.assign({depositBTC: 1}, options));
        const start = side === 'buy' ? 10100 : 9900;
        b.process(bar(0, start, start, start, start));
        await b.placeOrder(I, side + '_limit', SIZE, 10000, 'u|entry');
        return b;
    }
    const isOpen = async (b) => (await b.getOpenOrders(I)).result.some((o) => o.label === 'u|entry');
    const entryFills = (b) => b.getLedger().filter((e) => e.type === 'fill' && e.label === 'u|entry');

    // Mirror a buy-side price d points above the entry onto the sell side
    const px = (side, d) => 10000 + (side === 'buy' ? d : -d);
    const bars = (side, i, open, high, low, close) => side === 'buy' ?
        bar(i, px(side, open), px(side, high), px(side, low), px(side, close)) :
        bar(i, px(side, open), px(side, low), px(side, high), px(side, close));

    test.each([
        ['buy', 'trade_through', {}, 0, -TICK], ['sell', 'trade_through', {}, 0, -TICK],
        ['buy', 'touch', {fillRule: 'touch'}, TICK, 0], ['sell', 'touch', {fillRule: 'touch'}, TICK, 0]
    ])('%s, %s: a bar that stops short of the depth leaves it resting, and one that reaches it fills at the ' +
        'limit as a maker', async (side, rule, options, shortOffset, fillOffset) => {
        const b = await resting(side, options);
        // The bar's low is `shortOffset` points above the entry on the buy frame (mirrored for a sell)
        b.process(bars(side, 1, 50, 60, shortOffset, 20));
        expect(await isOpen(b)).toBe(true);
        b.process(bars(side, 2, 20, 30, fillOffset, 10));
        expect(await isOpen(b)).toBe(false);
        expect(entryFills(b)).toHaveLength(1);
        expect(entryFills(b)[0]).toMatchObject({price: 10000, liquidity: 'maker'});
    });

    test.each(['buy', 'sell'])('%s: a gap through the zone fills the resting limit at its own price, maker, on ' +
        'the first bar', async (side) => {
        const b = await resting(side, {});
        // The next bar opens 200 points beyond the entry, past the stop at 100 points: the order is crossed
        b.process(bars(side, 1, -200, -150, -250, -220));
        expect(await isOpen(b)).toBe(false);
        expect(entryFills(b)).toHaveLength(1);
        expect(entryFills(b)[0]).toMatchObject({price: 10000, liquidity: 'maker', time: T0 + MIN});
    });

    test.each(['buy', 'sell'])('%s, penetrate_n 2: it rests while price stays within one tick of the entry on ' +
        'the stop side, and fills at two ticks; this is the only band where it can rest beyond the entry',
    async (side) => {
        const b = await resting(side, {fillRule: 'penetrate_n', penetrateTicks: 2});
        // 30 bars that close one tick beyond the entry: still resting (price is beyond the entry, unfilled)
        for (let i = 1; i <= 30; i++) {
            b.process(bars(side, i, -TICK, 5, -TICK, -TICK));
            expect(await isOpen(b)).toBe(true);
            expect(b.getCurrentPriceStored(I)).toBe(px(side, -TICK));
        }
        // One more tick and it fills: the rest is bounded by penetrateTicks, not by how far price goes
        b.process(bars(side, 31, -TICK, -TICK, -2 * TICK, -2 * TICK));
        expect(await isOpen(b)).toBe(false);
        expect(entryFills(b)).toHaveLength(1);
    });

    test.each([
        ['trade_through', {}, 1], ['touch', {fillRule: 'touch'}, 0],
        ['penetrate_n 2', {fillRule: 'penetrate_n', penetrateTicks: 2}, 2],
        ['penetrate_n 3', {fillRule: 'penetrate_n', penetrateTicks: 3}, 3]
    ])('%s, seeded random walks with gaps: no bar ends with the order resting once its extreme reached the ' +
        'depth of the fill rule', async (name, options, depth) => {
        for (const side of ['buy', 'sell']) {
            for (const seed of [1, 2, 3, 4, 5, 6]) {
                const rnd = mulberry32(seed * 7919);
                const b = await resting(side, options);
                let price = px(side, 100);
                let filledAt = null;
                for (let i = 1; i <= 400 && filledAt === null; i++) {
                    // Gap up to 40 points from the last close, then a random range, all on the 0.5 grid
                    const open = Math.round((price + (rnd() - 0.5) * 80) * 2) / 2;
                    const high = open + Math.round(rnd() * 40) / 2;
                    const low = open - Math.round(rnd() * 40) / 2;
                    const close = Math.round((low + rnd() * (high - low)) * 2) / 2;
                    // Buy side: price in the walk's own direction; the sell side mirrors it about the entry
                    const raw = side === 'buy' ? bar(i, open, high, low, close) :
                        bar(i, 20000 - open, 20000 - low, 20000 - high, 20000 - close);
                    b.process(raw);
                    price = close;
                    const penetrated = side === 'buy' ? raw.low <= 10000 - depth * TICK :
                        raw.high >= 10000 + depth * TICK;
                    if (!(await isOpen(b))) {
                        filledAt = i;
                    }
                    // The invariant: a bar that reached the depth leaves no resting order
                    expect([side, seed, i, penetrated && filledAt === null]).toEqual([side, seed, i, false]);
                }
                if (filledAt !== null) {
                    expect(entryFills(b)[0]).toMatchObject({price: 10000, liquidity: 'maker'});
                }
            }
        }
    });
});

// ---------------------------------------------------------------------------------------------------------------
// 5. Seeded replays: every entry ends in a fill or a cancel
// ---------------------------------------------------------------------------------------------------------------

describe('seeded replays: every entry order ends in a fill or a cancel', () => {
    // Bound on how long an entry may rest, in minutes: 7 days. The replays are 12 days long; the stall of issue #192
    // rested for 7.5 months. The longest rest measured on seeds 4, 5 and 7 on 2026-12-03 (not reproduced by CI) is
    // 5148 minutes (3.6 days) under the legacy rules and 13 minutes under the spec rules.
    const MAX_REST_MIN = 7 * 24 * 60;
    const WIDE_LIMITS = {maxDailyLossPct: 0.2, maxDrawdownPct: 0.5, lossStreakLimit: 100};

    async function replay(seed, exitRules, broker) {
        const s = syntheticReplay({seed: seed, replayDays: 12});
        const c = new HistoricalDataConnector({instrument: s.instrument,
            timeframes: [s.timeframes.HTF, s.timeframes.ITF, s.timeframes.LTF], replayFrom: s.replayFrom,
            store: s.store, broker: broker});
        const spies = ['log', 'error', 'warn'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
        let result;
        try {
            result = await runBacktest({connector: c, timeframes: s.timeframes,
                params: Object.assign({exitRules}, WIDE_LIMITS)});
        } finally {
            spies.forEach((spy) => spy.mockRestore());
        }
        expect(c.fatalError).toBeNull();
        const stillOpen = (await c.broker.getOpenOrders(s.instrument)).result.filter((o) => /\|entry$/.test(o.label));
        return {result, stillOpen, end: s.replayFrom + 12 * 24 * 60 * 60000};
    }

    /** For each entry order sent: the order type and how it ended ('fill' or 'cancel') after how many minutes. */
    function outcomes(result) {
        const sent = result.requests.filter((r) => r.method === 'placeOrder' && /\|entry$/.test(r.args[4]) &&
            !r.args[5]);
        return sent.map((r) => {
            const label = r.args[4];
            const fill = result.ledger.find((e) => e.type === 'fill' && e.label === label && e.time >= r.time);
            const cancel = result.requests.find((q) => q.method === 'cancelByLabel' && q.args[0] === label &&
                q.time >= r.time);
            const ended = [fill && {how: 'fill', time: fill.time}, cancel && {how: 'cancel', time: cancel.time}]
                .filter(Boolean).sort((a, b) => a.time - b.time)[0];
            return {type: r.args[1], how: ended ? ended.how : 'open', minutes: ended ? (ended.time - r.time) / 60000 :
                Infinity};
        });
    }

    test.each([
        ['spec', 4], ['spec', 5], ['spec', 7], ['legacy', 4], ['legacy', 5], ['legacy', 7]
    ])('%s rules, seed %d: each entry is filled or cancelled within the bound, and none rests at the end',
        async (exitRules, seed) => {
            const {result, stillOpen} = await replay(seed, exitRules);
            const done = outcomes(result);
            // Many entries, so the check means something
            expect(done.length).toBeGreaterThanOrEqual(10);
            expect(done.filter((o) => o.how === 'open')).toEqual([]);
            expect(Math.max(...done.map((o) => o.minutes))).toBeLessThanOrEqual(MAX_REST_MIN);
            expect(stillOpen).toEqual([]);
            // The trade log agrees: every entry with no fill was cancelled by the engine, none left resting
            const log = buildTradeLog({ledger: result.ledger, requests: result.requests,
                spec: {inverse: true, settlementCurrency: 'BTC'}});
            expect(log.unfilled.filter((u) => u.reason !== 'cancelled by the engine before it filled')).toEqual([]);
            if (exitRules === 'spec') {
                expect(new Set(done.map((o) => o.type))).toEqual(new Set(['buy_limit', 'sell_limit']));
            }
        }, 120000);

    test.each(['spec', 'legacy'])('%s rules under the penetrate_n 2 fill rule, seed 5: the same holds',
        async (rules) => {
        const {result, stillOpen} = await replay(5, rules, {fillRule: 'penetrate_n', penetrateTicks: 2});
        const done = outcomes(result);
        expect(done.length).toBeGreaterThanOrEqual(10);
        expect(done.filter((o) => o.how === 'open')).toEqual([]);
        expect(Math.max(...done.map((o) => o.minutes))).toBeLessThanOrEqual(MAX_REST_MIN);
        expect(stillOpen).toEqual([]);
    }, 120000);

    test('the stop-market entry of the legacy rules is exercised: at least one is sent, and it ends', async () => {
        // Seed 5 and 6 each send one or more stop-market entries under the legacy rules (measured 2026-12-03)
        let stops = [];
        for (const seed of [5, 6]) {
            const {result} = await replay(seed, 'legacy');
            stops = stops.concat(outcomes(result).filter((o) => /stop_market$/.test(o.type)));
        }
        expect(stops.length).toBeGreaterThan(0);
        expect(stops.map((o) => o.how).filter((h) => h === 'open')).toEqual([]);
    }, 120000);
});
