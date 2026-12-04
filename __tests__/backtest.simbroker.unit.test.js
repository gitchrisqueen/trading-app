/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// SimBroker (issue #54): fill rules, timing, reduce-only, same-bar ambiguity, inverse P&L, fees, funding,
// ledger and determinism. Rules are documented in docs/backtest-simbroker.md.

jest.mock('deribit-v2-ws-gitchrisqueen');
const SimBroker = require('../src/backtest/simbroker');
const iDataConnector = require('../src/interfaces/iDataConnector');
const TradingLogic = require('../src/tradinglogic');
const {specFromInstrumentJson} = require('../src/backtest/instruments');

const I = 'BTC-PERPETUAL';
// ETH-PERPETUAL from a full spec (Deribit public/get_instrument, 2026-12-02); the short form is BTC-only.
const ETH_SPEC = specFromInstrumentJson({
    instrument_name: 'ETH-PERPETUAL', kind: 'future', instrument_type: 'reversed', inverse: true,
    tick_size: 0.05, contract_size: 1, base_currency: 'ETH', quote_currency: 'USD', settlement_currency: 'ETH',
    maker_commission: 0.00015, taker_commission: 0.00035, creation_timestamp: 1552000000000,
});
const T0 = 1700000000000;
const MIN = 60000;

function bar(i, open, high, low, close) {
    return {time: T0 + i * MIN, open, high, low, close};
}

// A flat bar that fills nothing near 10000
function quiet(i, price = 10050) {
    return bar(i, price, price, price, price);
}

function broker(options = {}) {
    return new SimBroker(Object.assign({depositBTC: 1}, options));
}

/** Broker with an open long of `amount` USD at 10000 (filled on bar 1, taker fee at the market open). */
async function longBroker(options = {}, amount = 30) {
    const b = broker(options);
    b.process(quiet(0, 10000));
    await b.placeOrder(I, 'buy_market', amount, 0, 'pos|entry');
    b.process(bar(1, 10000, 10000, 10000, 10000));
    await b.flushUpdates();   // no subscriber yet: the updates are dropped
    return b;
}

async function openOrders(b) {
    return (await b.getOpenOrders(I)).result;
}

describe('construction and interface', () => {
    test('is an iDataConnector and overrides the order and account methods with the same arity', () => {
        const b = broker();
        expect(b).toBeInstanceOf(iDataConnector);
        const methods = ['init', 'getInstruments', 'getOrderTypes', 'setupPositionSubscriptions',
            'subscribeOrderUpdates', 'getCurrentPriceStored', 'isLoggedIn', 'getAccountTotalBTC', 'getPosition',
            'getOpenOrders', 'placeOrder', 'cancelByLabel', 'editStopOrder', 'closeOpenPosition'];
        for (const name of methods) {
            expect(Object.prototype.hasOwnProperty.call(SimBroker.prototype, name)).toBe(true);
            expect(SimBroker.prototype[name].length).toBe(iDataConnector.prototype[name].length);
        }
    });

    test('defaults: BTC-PERPETUAL, tick 0.5, contract 10, trade_through, 2 ticks slippage, pessimistic', async () => {
        const b = new SimBroker();
        await b.init();
        expect(b.isLoggedIn()).toBe(true);
        expect(b.getInstruments().get(I)).toMatchObject({tick_size: 0.5, contract_size: 10});
        expect(b).toMatchObject({
            fillRule: 'trade_through', slippageTicks: 2, sameBarMode: 'pessimistic', makerFee: 0.00015,
            takerFee: 0.00035, restingGapFill: 'limit', fundingRate8h: 0
        });
        expect(b.getEquityBTC()).toBe(1);
        expect(b.getOrderTypes()).toMatchObject({
            buylimit: 'buy_limit', selllimit: 'sell_limit', buystopmarket: 'buy_stop_market',
            sellstopmarket: 'sell_stop_market'
        });
        expect(b.getCurrentPriceStored(I)).toBe(0);
        expect(b.getPosition()).toMatchObject({size: 0, direction: 'zero', average_price: 0, leverage: 50});
    });

    test.each([
        [{fillRule: 'nope'}, /fillRule/],
        [{sameBarMode: 'nope'}, /sameBarMode/],
        [{restingGapFill: 'nope'}, /restingGapFill/],
        [{instruments: []}, /non-empty/],
        [{instruments: [{name: 'X', tickSize: 0, contractSize: 1}]}, /tickSize/],
    ])('rejects bad options %j', (options, message) => {
        expect(() => new SimBroker(options)).toThrow(message);
    });

    test('tick and contract size come from the instrument config', async () => {
        const b = new SimBroker({instruments: [ETH_SPEC]});
        await expect(b.placeOrder('ETH-PERPETUAL', 'buy_limit', 3, 2000.05, 'a|entry')).resolves.toBeUndefined();
        await expect(b.placeOrder(I, 'buy_limit', 30, 10000, 'a|entry')).rejects.toThrow(/unknown instrument/);
    });

    test.each([
        ['buy_limit', 15, 10000, /multiple of 10/],
        ['buy_limit', 0, 10000, /invalid order size 0/],
        ['buy_limit', 30, 10000.25, /multiple of tick/],
        ['sell_stop_market', 30, 0, /invalid order price 0/],
        ['buy_take_limit', 30, 10000, /unsupported order type/],
    ])('placeOrder rejects %s amount %d price %d', async (type, amount, price, message) => {
        await expect(broker().placeOrder(I, type, amount, price, 'x|entry')).rejects.toThrow(message);
    });

    test('bars must be valid and strictly later than the previous bar', () => {
        const b = broker();
        b.process(quiet(1));
        expect(() => b.process(quiet(1))).toThrow(/not after/);
        expect(() => b.process(bar(2, 10, 9, 8, 10))).toThrow(/invalid bar/);
        expect(() => b.process({time: T0 + 3 * MIN, open: 1, high: NaN, low: 1, close: 1})).toThrow(/invalid bar/);
    });
});

describe('limit fill rules', () => {
    // Buy limit at 10000 resting from before bar 1. tick = 0.5.
    test.each([
        // rule,           N, low of bar 1, fills?
        ['trade_through', undefined, 10000, false],   // touch only: no fill
        ['trade_through', undefined, 9999.5, true],   // 1 tick through
        ['touch', undefined, 10000, true],
        ['touch', undefined, 10000.5, false],
        ['penetrate_n', 2, 9999.5, false],            // 1 tick is not enough
        ['penetrate_n', 2, 9999, true],               // 2 ticks
        ['penetrate_n', 3, 9999, false],
    ])('buy limit, %s (N=%s), low %d -> fills %s', async (rule, n, low, fills) => {
        const b = broker({fillRule: rule, penetrateTicks: n});
        b.process(quiet(0));
        await b.placeOrder(I, 'buy_limit', 30, 10000, 'u|entry');
        const out = b.process(bar(1, 10050, 10060, low, 10040));
        expect(out.length).toBe(fills ? 1 : 0);
        if (fills) {
            expect(out[0]).toMatchObject({price: 10000, amount: 30, liquidity: 'maker'});
        }
    });

    test.each([
        ['trade_through', 10000, false],
        ['trade_through', 10000.5, true],
        ['touch', 10000, true],
    ])('sell limit, %s, high %d -> fills %s', async (rule, high, fills) => {
        const b = broker({fillRule: rule});
        b.process(quiet(0, 9950));
        await b.placeOrder(I, 'sell_limit', 30, 10000, 'u|entry');
        const out = b.process(bar(1, 9950, high, 9940, 9960));
        expect(out.length).toBe(fills ? 1 : 0);
    });

    test('a limit marketable on arrival fills at the open plus slippage, capped at the limit, as taker', async () => {
        // Last close 9990 is below the buy limit 10000: the order takes liquidity when it arrives.
        // Open 9980 + 2 ticks = 9981, below the limit: fills at 9981.
        const b = broker();
        b.process(quiet(0, 9990));
        await b.placeOrder(I, 'buy_limit', 30, 10000, 'u|entry');
        const out = b.process(bar(1, 9980, 9995, 9970, 9990));
        expect(out[0]).toMatchObject({price: 9981, liquidity: 'taker'});
    });

    test('a marketable limit never fills worse than its price', async () => {
        // Sell limit 10000, last close 10001 (marketable). Open 10000.5 - 2 ticks = 9999.5 is worse than the
        // limit, so the fill is capped at 10000.
        const b = broker();
        b.process(quiet(0, 10001));
        await b.placeOrder(I, 'sell_limit', 30, 10000, 'u|entry');
        const out = b.process(bar(1, 10000.5, 10002, 9999, 10001));
        expect(out[0]).toMatchObject({price: 10000, liquidity: 'taker'});
    });

    test('a limit resting below the last close and gapped through on its first bar fills at the limit, maker',
        async () => {
            // Last close 10050 is above the buy limit 10000: the order rests. The next bar opens at 9950.
            const b = broker();
            b.process(quiet(0, 10050));
            await b.placeOrder(I, 'buy_limit', 30, 10000, 'u|entry');
            const out = b.process(bar(1, 9950, 9960, 9940, 9955));
            expect(out[0]).toMatchObject({price: 10000, liquidity: 'maker'});
        });

    test('penetrate_n: an open only 1 tick beyond the limit does not count as N ticks', async () => {
        // Buy limit 10000, N = 2: open 9999.5 and low 9999.5 are 1 tick through. No fill.
        const b = broker({fillRule: 'penetrate_n', penetrateTicks: 2});
        b.process(quiet(0, 10050));
        await b.placeOrder(I, 'buy_limit', 30, 10000, 'u|entry');
        expect(b.process(bar(1, 9999.5, 10000, 9999.5, 9999.5))).toHaveLength(0);
        // Open 2 ticks through on a later bar: fills at the limit
        expect(b.process(bar(2, 9999, 9999, 9999, 9999))[0]).toMatchObject({price: 10000, liquidity: 'maker'});
    });

    test('a resting limit gapped through on a later bar fills at its own price as maker (default)', async () => {
        const b = broker();
        b.process(quiet(0));
        await b.placeOrder(I, 'buy_limit', 30, 10000, 'u|entry');
        expect(b.process(bar(1, 10050, 10060, 10010, 10040))).toHaveLength(0);
        const out = b.process(bar(2, 9950, 9960, 9940, 9955));
        expect(out[0]).toMatchObject({price: 10000, liquidity: 'maker'});
    });

    test("restingGapFill 'open' fills a gapped resting limit at the open", async () => {
        const b = broker({restingGapFill: 'open'});
        b.process(quiet(0));
        await b.placeOrder(I, 'sell_limit', 30, 10100, 'u|entry');
        b.process(bar(1, 10050, 10060, 10010, 10040));
        const out = b.process(bar(2, 10150, 10160, 10140, 10155));
        expect(out[0]).toMatchObject({price: 10150, liquidity: 'maker'});
    });
});

describe('stop-market fill rules', () => {
    // Long 30 at 10000, reduce-only sell stop at 9900. Slippage 2 ticks = 1.0.
    test.each([
        // open,  high,  low,    close, fill price (null = no trigger)
        [9950, 9960, 9900.5, 9950, null],   // never reaches the stop
        [9950, 9960, 9900, 9950, 9899],     // touches the stop: triggers, stop - 2 ticks
        [9950, 9960, 9850, 9870, 9899],     // trades through: still the stop price - 2 ticks
        [9850, 9860, 9840, 9845, 9849],     // opens through: the open - 2 ticks
    ])('sell stop 9900, bar O%d H%d L%d C%d -> %s', async (o, h, l, c, price) => {
        const b = await longBroker();
        await b.placeOrder(I, 'sell_stop_market', 30, 9900, 'pos|stop');
        const out = b.process(bar(2, o, h, l, c));
        if (price === null) {
            expect(out).toHaveLength(0);
        } else {
            expect(out[0]).toMatchObject({price: price, liquidity: 'taker', amount: 30});
        }
    });

    test.each([
        [10050, 10100, 10040, 10101],   // touches: stop + 2 ticks
        [10150, 10160, 10140, 10151],   // opens through: open + 2 ticks
    ])('buy stop 10100 (short), open %d high %d low %d -> %d', async (o, h, l, price) => {
        const b = broker();
        b.process(quiet(0, 10000));
        await b.placeOrder(I, 'sell_market', 30, 0, 'pos|entry');
        b.process(quiet(1, 10000));
        await b.placeOrder(I, 'buy_stop_market', 30, 10100, 'pos|stop');
        const out = b.process(bar(2, o, h, l, o));
        expect(out[0]).toMatchObject({price: price, direction: 'buy'});
    });

    test('slippageTicks is configurable', async () => {
        const b = await longBroker({slippageTicks: 0});
        await b.placeOrder(I, 'sell_stop_market', 30, 9900, 'pos|stop');
        expect(b.process(bar(2, 9950, 9960, 9850, 9870))[0].price).toBe(9900);
    });
});

describe('market orders and closeOpenPosition', () => {
    test('a market order fills at the next bar open plus slippage', async () => {
        const b = broker();
        b.process(quiet(0, 10000));
        await b.placeOrder(I, 'buy_market', 30, 0, 'm|entry');
        // Market orders never rest in the book
        expect(await openOrders(b)).toHaveLength(0);
        const out = b.process(bar(1, 10010, 10020, 10000, 10015));
        expect(out[0]).toMatchObject({price: 10011, liquidity: 'taker'});
    });

    test('closeOpenPosition sends a reduce-only market order for the whole position', async () => {
        const b = await longBroker();
        expect(await b.closeOpenPosition(I)).toBe(true);
        const out = b.process(bar(2, 10100, 10110, 10090, 10100));
        expect(out[0]).toMatchObject({direction: 'sell', amount: 30, price: 10099});
        expect(b.getPosition().size).toBe(0);
        // Flat: nothing to close
        expect(await b.closeOpenPosition(I)).toBe(true);
        expect(b.process(quiet(3))).toHaveLength(0);
    });
});

describe('next-bar eligibility', () => {
    test('an order placed after bar t is not filled by bar t, only from bar t+1', async () => {
        const b = broker();
        // Bar 1 trades through 10000, but the order is placed after the broker processed it
        expect(b.process(bar(1, 10050, 10060, 9900, 9950))).toHaveLength(0);
        await b.placeOrder(I, 'buy_limit', 30, 10000, 'u|entry');
        const out = b.process(bar(2, 10010, 10020, 9990, 10000));
        expect(out).toHaveLength(1);
        expect(out[0].time).toBe(T0 + 2 * MIN);
    });

    test('an edited stop takes its new price from the next bar', async () => {
        const b = await longBroker();
        await b.placeOrder(I, 'sell_stop_market', 30, 9900, 'pos|stop');
        const [stop] = await openOrders(b);
        expect(stop.order_state).toBe('untriggered');
        expect(await b.editStopOrder(stop.order_id, 30, 9950)).toBe(true);
        expect((await openOrders(b))[0].stop_price).toBe(9950);
        expect(b.process(bar(2, 9960, 9970, 9940, 9960))[0]).toMatchObject({price: 9949});
    });

    test('editStopOrder resolves false for an unknown order, a limit order or a bad price', async () => {
        const b = await longBroker();
        await b.placeOrder(I, 'sell_limit', 30, 10300, 'pos|target');
        const [target] = await openOrders(b);
        expect(await b.editStopOrder('SIM-999', 30, 9900)).toBe(false);
        expect(await b.editStopOrder(target.order_id, 30, 9900)).toBe(false);
        await b.placeOrder(I, 'sell_stop_market', 30, 9900, 'pos|stop');
        const stop = (await openOrders(b)).find(o => o.label === 'pos|stop');
        expect(await b.editStopOrder(stop.order_id, 30, 9900.2)).toBe(false);
        expect(await b.editStopOrder(stop.order_id, 15, 9900)).toBe(false);
    });
});

describe('reduce_only', () => {
    test('a reduce-only limit larger than the position is clamped to it when placed', async () => {
        const b = await longBroker();
        const updates = [];
        await b.subscribeOrderUpdates(I, (orders) => updates.push(...orders));
        await b.placeOrder(I, 'sell_limit', 50, 10300, 'pos|target');
        await b.flushUpdates();
        expect((await openOrders(b))[0].amount).toBe(30);
        // One update, already clamped: Deribit adjusts the quantity to the open contracts
        expect(updates.map(u => u.amount)).toEqual([30]);
        expect(updates[0]).toMatchObject({reduce_only: true, order_state: 'open'});
    });

    test('a reduce-only limit with nothing to reduce is cancelled', async () => {
        const b = broker();
        b.process(quiet(0));
        await b.placeOrder(I, 'sell_limit', 30, 10300, 'x', true);
        expect(await openOrders(b)).toHaveLength(0);
    });

    test('a reduce-only stop larger than the position fills only the position size', async () => {
        const b = await longBroker();
        await b.placeOrder(I, 'sell_stop_market', 50, 9900, 'pos|stop');
        const out = b.process(bar(2, 9950, 9960, 9850, 9870));
        expect(out[0].amount).toBe(30);
        expect(b.getPosition().size).toBe(0);
    });

    test('a reduce-only stop that triggers with no position executes nothing and is cancelled', async () => {
        const b = broker();
        b.process(quiet(0));
        await b.placeOrder(I, 'sell_stop_market', 30, 9900, 'pos|stop');
        const updates = [];
        await b.subscribeOrderUpdates(I, (orders) => updates.push(...orders));
        expect(b.process(bar(1, 9950, 9960, 9850, 9870))).toHaveLength(0);
        await b.flushUpdates();
        expect(updates.pop()).toMatchObject({order_state: 'cancelled', cancel_reason: 'reduce_only', filled_amount: 0});
        expect(b.getPosition().size).toBe(0);
    });

    test('a reduce-only buy against a long never increases it', async () => {
        const b = await longBroker();
        await b.placeOrder(I, 'buy_stop_market', 30, 10100, 'x', true);
        expect(b.process(bar(2, 10050, 10200, 10040, 10150))).toHaveLength(0);
        expect(b.getPosition().size).toBe(30);
    });

    test('non reduce-only orders can flip the position; the flip opens at the fill price', async () => {
        const b = await longBroker();
        await b.placeOrder(I, 'sell_market', 50, 0, 'flip|entry');
        b.process(bar(2, 10001, 10001, 10001, 10001));
        expect(b.getPosition()).toMatchObject({size: -20, average_price: 10000, direction: 'sell'});
    });
});

describe('same-bar ambiguity', () => {
    // Long 30 at 10000 with stop 9900 and target 10300; bar 2 reaches both.
    async function bracketBroker(options) {
        const b = await longBroker(options);
        await b.placeOrder(I, 'sell_stop_market', 30, 9900, 'pos|stop');
        await b.placeOrder(I, 'sell_limit', 30, 10300, 'pos|target');
        return b;
    }

    test('pessimistic (default): the stop fills and the target is cancelled', async () => {
        const b = await bracketBroker();
        const out = b.process(bar(2, 10000, 10310, 9890, 10200));   // up bar
        expect(out.map(f => f.label)).toEqual(['pos|stop']);
        expect(await openOrders(b)).toHaveLength(0);
    });

    test('ohlc_path, up bar (open-low-high-close): the low comes first, so the stop fills', async () => {
        const b = await bracketBroker({sameBarMode: 'ohlc_path'});
        const out = b.process(bar(2, 10000, 10310, 9890, 10200));
        expect(out.map(f => f.label)).toEqual(['pos|stop']);
    });

    test('ohlc_path, down bar (open-high-low-close): the high comes first, so the target fills', async () => {
        const b = await bracketBroker({sameBarMode: 'ohlc_path'});
        const out = b.process(bar(2, 10000, 10310, 9890, 9950));
        expect(out.map(f => f.label)).toEqual(['pos|target']);
        expect(out[0]).toMatchObject({price: 10300, liquidity: 'maker'});
        expect(await openOrders(b)).toHaveLength(0);
    });

    test('pessimistic: an entry and its stop resting together both fill on the entry bar', async () => {
        const b = broker();
        b.process(quiet(0));
        await b.placeOrder(I, 'buy_limit', 30, 10000, 'u|entry');
        await b.placeOrder(I, 'sell_stop_market', 30, 9900, 'u|stop');
        const out = b.process(bar(1, 10050, 10060, 9890, 10040));
        expect(out.map(f => f.label)).toEqual(['u|entry', 'u|stop']);
        expect(b.getPosition().size).toBe(0);
    });

    test('pessimistic: a reduce-only limit does not fill on a bar where its position was increased', async () => {
        // A reduce-only target placed flat is cancelled at once, so the case is: long 30, resting target,
        // and a second entry that adds to the long on the same bar as the target trades through.
        const b = await longBroker();
        await b.placeOrder(I, 'sell_limit', 30, 10300, 'pos|target');
        await b.placeOrder(I, 'buy_limit', 30, 10000, 'add|entry');
        expect(b.process(bar(2, 10050, 10310, 9990, 10200)).map(f => f.label)).toEqual(['add|entry']);
        expect(b.process(bar(3, 10200, 10310, 10190, 10300)).map(f => f.label)).toEqual(['pos|target']);
    });

    /** Fills a buy-limit entry on bar 1; on the fill update, places its stop and target like TradingLogic. */
    async function legsOnFill(options, bar1) {
        const b = broker(options);
        await b.subscribeOrderUpdates(I, async (orders) => {
            for (const o of orders) {
                if (o.label === 'u|entry' && o.order_state === 'filled') {
                    await b.placeOrder(I, 'sell_stop_market', o.filled_amount, 9900, 'u|stop', true);
                    await b.placeOrder(I, 'sell_limit', o.filled_amount, 10300, 'u|target', true);
                }
            }
        });
        b.process(quiet(0));
        await b.placeOrder(I, 'buy_limit', 30, 10000, 'u|entry');
        const fills = b.process(bar1);
        fills.push(...await b.flushUpdates());
        return {b, fills};
    }

    test('pessimistic: a stop placed after its entry filled is still hit on the entry bar', async () => {
        const {b, fills} = await legsOnFill({}, bar(1, 10050, 10060, 9890, 10040));
        expect(fills.map(f => [f.label, f.price])).toEqual([['u|entry', 10000], ['u|stop', 9899]]);
        expect(b.getPosition().size).toBe(0);
        expect(await openOrders(b)).toHaveLength(0);
    });

    test('pessimistic: a target is never filled on its entry bar', async () => {
        const {b, fills} = await legsOnFill({}, bar(1, 10050, 10310, 9990, 10200));
        expect(fills.map(f => f.label)).toEqual(['u|entry']);
        expect((await openOrders(b)).map(o => o.label).sort()).toEqual(['u|stop', 'u|target']);
    });

    test('ohlc_path: legs are checked on the rest of the path after the entry fill', async () => {
        // Up bar: open 10050, low 9990 (entry fills on the way down), high 10310 (target), close 10200
        const {fills} = await legsOnFill({sameBarMode: 'ohlc_path'}, bar(1, 10050, 10310, 9990, 10200));
        expect(fills.map(f => f.label)).toEqual(['u|entry', 'u|target']);
        // The leg rested in the book after the entry fill, so it is a maker fill
        expect(fills[1]).toMatchObject({price: 10300, liquidity: 'maker'});
    });

    test('ohlc_path: a stop reached after the entry fill on the same bar fills', async () => {
        const {fills} = await legsOnFill({sameBarMode: 'ohlc_path'}, bar(1, 10100, 10150, 9890, 10120));
        expect(fills.map(f => f.label)).toEqual(['u|entry', 'u|stop']);
    });
});

describe('inverse P&L, fees and funding (hand-computed)', () => {
    test('long: pnl_btc = amount_usd * (1/entry - 1/exit)', async () => {
        // Buy 1000 USD at 10000 (market, slippage 0), sell 1000 USD at 11000.
        // pnl = 1000 * (1/10000 - 1/11000) = 0.1 - 0.0909090909 = 0.0090909091 BTC
        const b = broker({slippageTicks: 0, takerFee: 0, makerFee: 0});
        b.process(quiet(0, 10000));
        await b.placeOrder(I, 'buy_market', 1000, 0, 'p|entry');
        b.process(quiet(1, 10000));
        await b.placeOrder(I, 'sell_market', 1000, 0, 'p|target', true);
        const [fill] = b.process(quiet(2, 11000));
        expect(fill.realized_pnl).toBeCloseTo(0.0090909091, 10);
        expect(b.getEquityBTC()).toBeCloseTo(1.0090909091, 10);
    });

    test('short: the negative', async () => {
        // Sell 1000 USD at 10000, buy back at 9000: pnl = -1000 * (1/10000 - 1/9000) = 0.1111111 - 0.1 = 0.0111111
        const b = broker({slippageTicks: 0, takerFee: 0});
        b.process(quiet(0, 10000));
        await b.placeOrder(I, 'sell_market', 1000, 0, 's|entry');
        b.process(quiet(1, 10000));
        await b.placeOrder(I, 'buy_market', 1000, 0, 's|target', true);
        expect(b.process(quiet(2, 9000))[0].realized_pnl).toBeCloseTo(0.0111111111, 10);
    });

    test('average entry is the harmonic mean (Deribit average-entry calculator example)', async () => {
        // 100000 USD at 90000 and 100000 USD at 100000:
        // avg = 200000 / (100000/90000 + 100000/100000) = 200000 / 2.1111111 = 94736.84
        const b = broker({slippageTicks: 0, takerFee: 0, depositBTC: 10});
        b.process(quiet(0, 90000));
        await b.placeOrder(I, 'buy_market', 100000, 0, 'h|entry');
        b.process(quiet(1, 90000));
        await b.placeOrder(I, 'buy_market', 100000, 0, 'h|entry');
        b.process(quiet(2, 100000));
        expect(b.getPosition().average_price).toBeCloseTo(94736.84, 2);
        // Closing at the average price realises zero: 200000 * (1/94736.84 - 1/94736.84) = 0
        await b.placeOrder(I, 'sell_market', 200000, 0, 'h|target', true);
        const [fill] = b.process(quiet(3, 94736.5));
        // At 94736.5: 200000 * (1/94736.8421 - 1/94736.5) = -0.0000076
        expect(fill.realized_pnl).toBeCloseTo(-0.0000076, 7);
    });

    test('unrealised P&L at the bar close, and account total includes it', async () => {
        // Long 30 USD at 10000 (taker fee 0.035% of 30/10000 BTC = 0.00000105), close 10500:
        // unrealised = 30 * (1/10000 - 1/10500) = 0.000142857
        const b = await longBroker({slippageTicks: 0});
        b.process(quiet(2, 10500));
        expect(b.getUnrealizedPnlBTC(I)).toBeCloseTo(0.000142857, 9);
        expect(b.getPosition().floating_profit_loss).toBeCloseTo(0.000142857, 9);
        expect(b.getAccountTotalBTC()).toBeCloseTo(1 - 0.00000105 + 0.000142857, 9);
        expect(b.getCurrentPriceStored(I)).toBe(10500);
    });

    test('fees: maker 0.015% for a rested limit, taker 0.035% for a stop, of notional in BTC', async () => {
        // Entry: buy limit 10000 rests, trades through: maker fee = 0.00015 * 1000 / 10000 = 0.000015 BTC
        // Exit: sell stop 9900 triggers, fill 9899: taker fee = 0.00035 * 1000 / 9899 = 0.0000353571 BTC
        const b = broker();
        b.process(quiet(0));
        await b.placeOrder(I, 'buy_limit', 1000, 10000, 'f|entry');
        const [entry] = b.process(bar(1, 10050, 10060, 9990, 10040));
        expect(entry.fee).toBeCloseTo(0.000015, 12);
        await b.placeOrder(I, 'sell_stop_market', 1000, 9900, 'f|stop');
        const [stop] = b.process(bar(2, 9950, 9960, 9850, 9870));
        expect(stop.fee).toBeCloseTo(0.0000353571, 10);
        // equity = 1 + 1000*(1/10000 - 1/9899) - 0.000015 - 0.0000353571 = 1 - 0.0010203051 - 0.0000503571
        expect(b.getEquityBTC()).toBeCloseTo(1 - 0.0010203051 - 0.0000503571, 9);
        expect(b.getAccount()).toMatchObject({deposits_btc: 1});
    });

    test('funding, constant rate: a long pays when the rate is positive (Deribit funding example)', async () => {
        // Long 10000 USD at 10000 = 1 BTC. Rate 0.05% per 8h, one 1-minute bar:
        // paid = 0.0005 * 1 BTC * (1/480) = 0.000001041667 BTC
        const b = broker({slippageTicks: 0, takerFee: 0, fundingRate8h: 0.0005});
        b.process(quiet(0, 10000));
        await b.placeOrder(I, 'buy_market', 10000, 0, 'f|entry');
        b.process(quiet(1, 10000));   // flat at this bar's open: no funding
        b.process(quiet(2, 10000));
        expect(b.getAccount().funding_btc).toBeCloseTo(-0.000001041667, 12);
        const funding = b.getLedger().filter(e => e.type === 'funding');
        expect(funding).toHaveLength(1);
        expect(funding[0]).toMatchObject({time: T0 + 2 * MIN, position: 10000, rate_8h: 0.0005});
    });

    test('funding, series: each rate applies from its time; a short receives a positive rate', async () => {
        // Short 10000 USD at 10000 = 1 BTC.
        // Bar 2 rate 0.0005: received +0.0005/480 = +0.0000010417. Bar 3 rate -0.0002: paid 0.0002/480 = 0.0000004167
        const series = [{time_ms: T0 + 3 * MIN, rate: -0.0002}, {time_ms: T0, rate: 0.0005}];
        const b = broker({slippageTicks: 0, takerFee: 0, fundingSeries: series});
        b.process(quiet(0, 10000));
        await b.placeOrder(I, 'sell_market', 10000, 0, 'f|entry');
        b.process(quiet(1, 10000));
        b.process(quiet(2, 10000));
        expect(b.getAccount().funding_btc).toBeCloseTo(0.0005 / 480, 12);
        b.process(quiet(3, 10000));
        expect(b.getAccount().funding_btc).toBeCloseTo(0.0005 / 480 - 0.0002 / 480, 12);
    });

    test('getAccount reports whether funding was modelled', async () => {
        // No series and a zero constant rate: funding is not modelled, and the account says so
        const none = broker();
        none.process(quiet(0));
        expect(none.getAccount().funding_modelled).toBe(false);
        // A non-zero constant rate is modelled
        expect(broker({fundingRate8h: 0.0001}).getAccount().funding_modelled).toBe(true);
        // A series counts once one of its entries has applied to a bar
        const series = broker({fundingSeries: [{time_ms: T0 + MIN, rate: 0}]});
        series.process(quiet(0));
        expect(series.getAccount().funding_modelled).toBe(false);
        series.process(quiet(1));
        expect(series.getAccount().funding_modelled).toBe(true);
    });

    test('funding: before the first series entry the constant rate applies', () => {
        const b = broker({fundingSeries: [{time_ms: T0 + 10 * MIN, rate: 0.001}], fundingRate8h: 0.0001});
        expect(b._fundingRateAt(T0)).toBe(0.0001);
        expect(b._fundingRateAt(T0 + 10 * MIN)).toBe(0.001);
    });
});

describe('ledger and determinism', () => {
    async function scenario() {
        const b = broker({fundingRate8h: 0.0001});
        b.process(quiet(0));
        await b.placeOrder(I, 'buy_limit', 30, 10000, 'd|entry');
        b.process(bar(1, 10050, 10060, 9990, 10040));
        await b.placeOrder(I, 'sell_stop_market', 30, 9900, 'd|stop');
        await b.placeOrder(I, 'sell_limit', 30, 10300, 'd|target');
        b.process(bar(2, 10040, 10100, 10000, 10090));
        b.process(bar(3, 10090, 10310, 10080, 10300));
        return b;
    }

    test('every deposit, fill, fee and funding payment is in the ledger with position and equity', async () => {
        const b = await scenario();
        const ledger = b.getLedger();
        expect(ledger.map(e => e.type)).toEqual(['deposit', 'fill', 'fee', 'funding', 'funding', 'fill', 'fee']);
        // The starting deposit is recorded before the first bar, with time null
        expect(ledger[0]).toMatchObject({type: 'deposit', time: null, amount: 1, equity: 1});
        for (const e of ledger.slice(1)) {
            expect(e).toEqual(expect.objectContaining({
                time: expect.anything(), position: expect.any(Number), equity: expect.any(Number),
                fee: expect.any(Number)
            }));
        }
        expect(ledger[1]).toMatchObject({label: 'd|entry', price: 10000, amount: 30, position: 30});
        expect(ledger[5]).toMatchObject({label: 'd|target', price: 10300, position: 0});
        // The ledger is a copy
        ledger[0].amount = 99;
        expect(b.getLedger()[0].amount).toBe(1);
    });

    test('same inputs give an identical ledger', async () => {
        const a = await scenario();
        const b = await scenario();
        expect(a.getLedger()).toEqual(b.getLedger());
        expect(a.getAccount()).toEqual(b.getAccount());
    });

    test('flushUpdates stops a callback that keeps placing orders', async () => {
        const b = broker({maxDeliveries: 5});
        await b.subscribeOrderUpdates(I, () => b.placeOrder(I, 'buy_limit', 10, 9000, 'loop|entry'));
        await b.placeOrder(I, 'buy_limit', 10, 9000, 'loop|entry');
        await expect(b.flushUpdates()).rejects.toThrow(/too many/);
    });

    test('a deposit later in the run is recorded', () => {
        const b = broker();
        b.process(quiet(0));
        b.deposit(0.5);
        expect(b.getEquityBTC()).toBe(1.5);
        expect(b.getLedger().pop()).toMatchObject({type: 'deposit', time: T0, amount: 0.5});
    });

    test('a second instrument keeps its own position and orders', async () => {
        const b = new SimBroker({instruments: [SimBroker.DEFAULT_INSTRUMENT, ETH_SPEC]});
        await b.setupPositionSubscriptions('ETH-PERPETUAL');
        b.process(quiet(0, 2000), 'ETH-PERPETUAL');
        await b.placeOrder('ETH-PERPETUAL', 'buy_market', 5, 0, 'e|entry');
        b.process(quiet(1, 2000), 'ETH-PERPETUAL');
        expect(b.getPosition()).toMatchObject({instrument_name: 'ETH-PERPETUAL', size: 5});
        expect(b.getPositionFor(I).size).toBe(0);
        expect(await openOrders(b)).toHaveLength(0);
    });
});

describe('order updates', () => {
    test('updates arrive after process, in order: open, filled with filled_amount, cancelled', async () => {
        const b = broker();
        const seen = [];
        await b.subscribeOrderUpdates(I, (orders) => {
            seen.push(orders.map(o => [o.label, o.order_state, o.filled_amount]));
        });
        b.process(quiet(0));
        await b.placeOrder(I, 'buy_limit', 30, 10000, 'o|entry');
        await b.placeOrder(I, 'buy_limit', 30, 9000, 'o2|entry');
        expect(seen).toHaveLength(0);
        b.process(bar(1, 10050, 10060, 9990, 10040));
        expect(seen).toHaveLength(0);
        await b.cancelByLabel('o2|entry');
        expect(await b.cancelByLabel('nothing')).toBe(true);
        await b.flushUpdates();
        expect(seen).toEqual([
            [['o|entry', 'open', 0]],
            [['o2|entry', 'open', 0]],
            [['o|entry', 'filled', 30]],
            [['o2|entry', 'cancelled', 0]],
        ]);
    });

    test('order objects carry the fields the logic reads', async () => {
        const b = broker();
        await b.placeOrder(I, 'sell_stop_market', 30, 9900, 'x|stop');
        const [o] = await openOrders(b);
        expect(o).toMatchObject({
            label: 'x|stop', direction: 'sell', amount: 30, stop_price: 9900, order_type: 'stop_market',
            order_state: 'untriggered', reduce_only: true, instrument_name: I, filled_amount: 0
        });
        expect(o.order_id).toMatch(/^SIM-\d+$/);
        expect(Object.keys(o).some(k => k.startsWith('_'))).toBe(false);
    });
});

describe('bracket life cycle with the real TradingLogic', () => {
    const LTF = '1';
    const UID = 'S:9900|E:10000|T:10300|1700000000|1700000100';

    function makeLogic(b) {
        const tl = new TradingLogic(b, false);
        tl.LTF = LTF;
        tl.insturmentTimeframeMap = new Map([[LTF, I]]);
        tl.bracketReleaseGraceMs = 0;
        jest.spyOn(tl, 'getBracketTradeSize').mockReturnValue({size: 30, reason: null});
        return tl;
    }

    test('entry fills, legs are placed reduce_only, target fills, stop is cancelled', async () => {
        const b = broker();
        const tl = makeLogic(b);
        await b.setupPositionSubscriptions(I);
        await b.subscribeOrderUpdates(I, (orders) => tl.handleOrderUpdates(orders));
        b.process(quiet(0, 10050));

        const bo = tl.createCompleteBracketOrder(tl.getBracketOrderBlank().BUY, 9900, 10000, 10300,
            {freshness: 2, strength: 2, time: 2, profitZone: 2});
        expect(await tl.placeBracketOrder(UID, bo)).toBe(true);
        await b.flushUpdates();
        expect((await openOrders(b)).map(o => o.label)).toEqual([UID + '|entry']);

        // Bar 1 trades through the entry. The legs are placed on the fill update.
        expect(b.process(bar(1, 10050, 10060, 9990, 10040)).map(f => f.label)).toEqual([UID + '|entry']);
        await b.flushUpdates();
        const legs = await openOrders(b);
        expect(legs.map(o => [o.label, o.order_type, o.amount, o.reduce_only]).sort()).toEqual([
            [UID + '|stop', 'stop_market', 30, true],
            [UID + '|target', 'limit', 30, true],
        ]);
        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'armed'});
        expect(b.getPosition().size).toBe(30);

        // Bar 2 trades through the target: it fills, the engine cancels the stop
        expect(b.process(bar(2, 10040, 10310, 10030, 10290)).map(f => [f.label, f.price]))
            .toEqual([[UID + '|target', 10300]]);
        await b.flushUpdates();
        expect(await openOrders(b)).toHaveLength(0);
        expect(b.getPosition().size).toBe(0);
        expect(tl.activeBracket).toBeNull();

        // P&L: 30 * (1/10000 - 1/10300) = 0.0000873786; fees maker both: 0.00015*30/10000 + 0.00015*30/10300
        const acct = b.getAccount();
        expect(acct.realized_pnl_btc).toBeCloseTo(0.0000873786, 10);
        expect(acct.fees_btc).toBeCloseTo(0.00000045 + 0.000000436893, 12);
    });

    test('entry and stop on the entry bar (pessimistic): both fill and the engine frees the instrument', async () => {
        const b = broker();
        const tl = makeLogic(b);
        await b.subscribeOrderUpdates(I, (orders) => tl.handleOrderUpdates(orders));
        b.process(quiet(0, 10050));
        await tl.placeBracketOrder(UID, tl.createCompleteBracketOrder(tl.getBracketOrderBlank().BUY, 9900, 10000,
            10300, {freshness: 2, strength: 2, time: 2, profitZone: 2}));
        await b.flushUpdates();

        const fills = b.process(bar(1, 10050, 10060, 9890, 10040));
        fills.push(...await b.flushUpdates());
        expect(fills.map(f => f.label)).toEqual([UID + '|entry', UID + '|stop']);
        expect(await openOrders(b)).toHaveLength(0);
        expect(b.getPosition().size).toBe(0);
        expect(tl.activeBracket).toBeNull();
    });
});

describe('getInstrumentSpec (what the engine sizes from)', () => {
    test('a legacy BTC-PERPETUAL config: inverse, default taker fee, default slippage', () => {
        expect(broker().getInstrumentSpec(I)).toEqual({
            name: I, inverse: true, tickSize: 0.5, contractSize: 10, settlementCurrency: 'BTC', takerFee: 0.00035,
            slippageTicks: 2
        });
    });

    test('a full spec carries its own commission and the broker slippage setting', () => {
        const b = new SimBroker({instruments: [ETH_SPEC], slippageTicks: 5});
        expect(b.getInstrumentSpec('ETH-PERPETUAL')).toEqual({
            name: 'ETH-PERPETUAL', inverse: true, tickSize: 0.05, contractSize: 1, settlementCurrency: 'ETH',
            takerFee: 0.00035, slippageTicks: 5
        });
    });

    test('a taker fee option for the instrument overrides the spec', () => {
        expect(broker({takerFee: 0.001}).getInstrumentSpec(I).takerFee).toBe(0.001);
    });

    test('an unknown instrument is an error', () => {
        expect(() => broker().getInstrumentSpec('XRP-PERPETUAL')).toThrow();
    });
});
