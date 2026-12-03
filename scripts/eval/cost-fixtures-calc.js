/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Hand-computed cost fixtures for the simulated broker (issue #91).
 *
 * This script is the independent check on src/backtest/simbroker.js. It requires nothing from src/. Each
 * scenario below lists the bars and orders that go into the broker, and, written by hand from the rules in
 * docs/backtest-simbroker.md, the fills and funding payments that must come out (bar, side, amount, price,
 * maker or taker). The script then does only the textbook arithmetic on those hand-derived events:
 *
 *   fee             = rate * amount_usd / fill_price                          (BTC)
 *   pnl (long)      = amount_usd * (1/entry - 1/exit)                         (BTC); a short is the negative
 *   avg entry       = (sum of USD amounts) / (sum of amount_i / price_i)      (harmonic, inverse contract)
 *   funding         = -sign(position) * rate_8h * (|position_usd| / open) * (bar_ms / 8h)   (BTC received)
 *   equity          = deposit + sum(pnl) - sum(fees) + sum(funding)
 *
 * All arithmetic is exact: decimal inputs become fractions of BigInts, so no rounding happens until a figure
 * is written out. The JSON fixtures hold the nearest IEEE double to each exact value; the markdown shows
 * 15 decimal places.
 *
 * Usage:
 *   node scripts/eval/cost-fixtures-calc.js           write __tests__/fixtures/costs/*.json and the doc
 *   node scripts/eval/cost-fixtures-calc.js --check   exit 1 when a committed file differs from a fresh run
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const FIXTURE_DIR = path.join(ROOT, '__tests__', 'fixtures', 'costs');
const DOC_FILE = path.join(ROOT, 'docs', 'eval-cost-fixtures.md');

// ------------------------------------------------------------------------------------ exact fractions

function gcd(a, b) {
    a = a < 0n ? -a : a;
    b = b < 0n ? -b : b;
    while (b) {
        const t = a % b;
        a = b;
        b = t;
    }
    return a;
}

class Q {
    constructor(n, d = 1n) {
        if (d < 0n) {
            n = -n;
            d = -d;
        }
        const g = gcd(n, d) || 1n;
        this.n = n / g;
        this.d = d / g;
    }

    /** Exact value of a decimal string or number such as "0.00015", 9989.5 or "1e-7". */
    static of(x) {
        if (x instanceof Q) {
            return x;
        }
        const m = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(x));
        if (!m) {
            throw new Error(`cannot read ${x} as a decimal`);
        }
        const frac = m[3] || '';
        let n = BigInt(m[2] + frac);
        let d = 10n ** BigInt(frac.length);
        const e = m[4] ? parseInt(m[4], 10) : 0;
        if (e > 0) {
            n *= 10n ** BigInt(e);
        } else if (e < 0) {
            d *= 10n ** BigInt(-e);
        }
        return new Q(m[1] ? -n : n, d);
    }

    add(o) {
        return new Q(this.n * o.d + o.n * this.d, this.d * o.d);
    }

    sub(o) {
        return new Q(this.n * o.d - o.n * this.d, this.d * o.d);
    }

    mul(o) {
        return new Q(this.n * o.n, this.d * o.d);
    }

    div(o) {
        return new Q(this.n * o.d, this.d * o.n);
    }

    neg() {
        return new Q(-this.n, this.d);
    }

    abs() {
        return this.n < 0n ? this.neg() : this;
    }

    sign() {
        return this.n === 0n ? 0 : (this.n < 0n ? -1 : 1);
    }

    isZero() {
        return this.n === 0n;
    }

    eq(o) {
        return this.n === o.n && this.d === o.d;
    }

    /** Decimal string with `places` digits after the point, rounded half away from zero. */
    toFixed(places) {
        const neg = this.n < 0n;
        const scaled = (neg ? -this.n : this.n) * 10n ** BigInt(places);
        const r = (2n * scaled + this.d) / (2n * this.d);
        let s = r.toString().padStart(places + 1, '0');
        s = places > 0 ? `${s.slice(0, s.length - places)}.${s.slice(s.length - places)}` : s;
        return neg && r !== 0n ? `-${s}` : s;
    }

    /** Nearest IEEE double (the 40-digit decimal is parsed with correct rounding). */
    toDouble() {
        return Number(this.toFixed(40));
    }
}

const ZERO = new Q(0n);
const ONE = new Q(1n);
const EIGHT_HOURS_MS = 28800000;

// ------------------------------------------------------------------------------------ scenario data

const T0 = 1700000000000;
const MIN = 60000;
const flat = (p) => [p, p, p, p];

function makeBars(rows, step = MIN) {
    return rows.map((r, i) => ({time: T0 + i * step, open: r[0], high: r[1], low: r[2], close: r[3]}));
}

const order = (afterBar, orderType, amount, price, label, reduceOnly = false) =>
    ({afterBar, orderType, amount, price, label, reduceOnly});
const fill = (bar, side, amount, price, liquidity, why) => ({kind: 'fill', bar, side, amount, price, liquidity, why});
const fund = (bar, rate, why) => ({kind: 'funding', bar, rate, why});

// Shared opening bars and entry wording. Bar 0 is flat at 10000 (it only sets the last close); bar 1 trades
// down through 9990 (long entry) or up through 10010 (short entry).
const LONG_OPEN_BARS = [flat(10000), [10000, 10005, 9985, 9995]];
const SHORT_OPEN_BARS = [flat(10000), [10000, 10020, 9998, 10005]];
const LONG_ENTRY_WHY = 'Limit buy 9990 placed after bar 0 (close 10000 > 9990, so not marketable). Bar 1 low 9985 <= ' +
    '9990 - 0.5 = 9989.5 (trade_through needs one tick beyond the limit); bar 1 opens at 10000, above 9989.5, so no ' +
    'gap. It rested, so it fills at its own price 9990 as maker.';
const SHORT_ENTRY_WHY = 'Limit sell 10010 placed after bar 0 (close 10000 < 10010, so not marketable). Bar 1 high ' +
    '10020 >= 10010 + 0.5 = 10010.5; bar 1 opens at 10000, below 10010.5, so no gap. It fills at its own price ' +
    '10010 as maker.';

function fundingScenario(id, title, side, rates) {
    const long = side === 'long';
    const entryType = long ? 'buy_market' : 'sell_market';
    const exitType = long ? 'sell_market' : 'buy_market';
    const rows = [flat(10000), flat(10000), flat(10500), flat(9500), flat(10000)];
    const bars = makeBars(rows, EIGHT_HOURS_MS);
    const sign = rates[0] > 0 ? 'positive' : 'negative';
    const payer = (rates[0] > 0) === long ? 'pays' : 'receives';
    const entryPrice = long ? 10001 : 9999;
    const exitPrice = long ? 9999 : 10001;
    const pay = (bar) => `Bar ${bar}: the position is held at the bar open, the rate is ${rates[bar - 2]} (8-hour ` +
        `rate), the bar is exactly 8 hours, so the full rate applies; the ${side} ${payer} funding.`;
    return {
        id,
        title,
        covers: `a ${side} held across three funding times with a ${sign} rate`,
        description: `A ${side} of 1000 USD is opened with a market order and closed with a market order, held at ` +
            `the open of three 8-hour bars (bars 2, 3 and 4) with a ${sign} funding rate that differs per bar. ` +
            `A positive rate means longs pay shorts; here the ${side} ${payer}. Bars are 8 hours long ` +
            '(`barMs` = 28800000) so that one bar is one funding period.',
        options: {
            barMs: EIGHT_HOURS_MS,
            fundingSeries: [2, 3, 4].map((b, i) => ({time_ms: bars[b].time, rate: Number(rates[i])})),
        },
        bars,
        orders: [order(0, entryType, 1000, 0, 'e1|entry'), order(3, exitType, 1000, 0, 'x1|exit')],
        events: [
            fill(1, long ? 'buy' : 'sell', 1000, entryPrice, 'taker', `Market ${long ? 'buy' : 'sell'} placed ` +
                `after bar 0 fills at bar 1's open 10000 ${long ? 'plus' : 'minus'} 2 ticks (1.0) = ${entryPrice}, ` +
                'taker. No funding applies on bar 1: the position is opened during the bar, and the series starts ' +
                'at bar 2.'),
            fund(2, rates[0], pay(2) + ' Bar 2 opens at 10500.'),
            fund(3, rates[1], pay(3) + ' Bar 3 opens at 9500.'),
            fund(4, rates[2], pay(4) + ' Bar 4 opens at 10000. Funding is applied before the exit fills.'),
            fill(4, long ? 'sell' : 'buy', 1000, exitPrice, 'taker', `Market ${long ? 'sell' : 'buy'} placed after ` +
                `bar 3 fills at bar 4's open 10000 ${long ? 'minus' : 'plus'} 1.0 = ${exitPrice}, taker.`),
        ],
    };
}

const SCENARIOS = [
    {
        id: '01-long-target',
        title: 'Long hits its target',
        covers: 'a long that hits its target (maker entry, maker target)',
        description: 'Limit buy entry, reduce-only limit sell target. Both legs are maker fills.',
        options: {},
        bars: makeBars([...LONG_OPEN_BARS, [9995, 10000, 9990, 9998], [9998, 10025, 9995, 10020]]),
        orders: [
            order(0, 'buy_limit', 1000, 9990, 'e1|entry'),
            order(1, 'sell_limit', 1000, 10020, 'x1|target', true),
        ],
        events: [
            fill(1, 'buy', 1000, 9990, 'maker', LONG_ENTRY_WHY),
            fill(3, 'sell', 1000, 10020, 'maker', 'Target sell 10020 placed after bar 1. Bar 2 high 10000 < ' +
                '10020.5, no fill. Bar 3 high 10025 >= 10020 + 0.5 = 10020.5 and bar 3 opens at 9998, below the ' +
                'level, so no gap. It fills at 10020 as maker.'),
        ],
    },
    {
        id: '02-long-stop',
        title: 'Long stopped out',
        covers: 'a long stopped out (stop-market, taker fee, slippage ticks)',
        description: 'Limit buy entry, reduce-only sell stop-market. The stop fills 2 ticks (1.0 USD) below its ' +
            'trigger as taker.',
        options: {},
        bars: makeBars([...LONG_OPEN_BARS, [9995, 10000, 9940, 9945]]),
        orders: [
            order(0, 'buy_limit', 1000, 9990, 'e1|entry'),
            order(1, 'sell_stop_market', 1000, 9950, 'x1|stop', true),
        ],
        events: [
            fill(1, 'buy', 1000, 9990, 'maker', LONG_ENTRY_WHY),
            fill(2, 'sell', 1000, 9949, 'taker', 'Sell stop 9950 placed after bar 1. Bar 2 low 9940 <= 9950 ' +
                'triggers it; bar 2 opens at 9995, above the stop, so no gap. Fill = stop - 2 ticks = 9950 - 1.0 = ' +
                '9949, taker.'),
        ],
    },
    {
        id: '03-short-target',
        title: 'Short hits its target',
        covers: 'a short that hits its target (maker entry, maker target)',
        description: 'Limit sell entry, reduce-only limit buy target. Both legs are maker fills.',
        options: {},
        bars: makeBars([...SHORT_OPEN_BARS, [10005, 10006, 9990, 9995], [9995, 9996, 9970, 9975]]),
        orders: [
            order(0, 'sell_limit', 1000, 10010, 'e1|entry'),
            order(1, 'buy_limit', 1000, 9980, 'x1|target', true),
        ],
        events: [
            fill(1, 'sell', 1000, 10010, 'maker', SHORT_ENTRY_WHY),
            fill(3, 'buy', 1000, 9980, 'maker', 'Target buy 9980 placed after bar 1. Bar 2 low 9990 > ' +
                '9980 - 0.5 = 9979.5, no fill. Bar 3 low 9970 <= 9979.5 and bar 3 opens at 9995, above the level, ' +
                'so no gap. It fills at 9980 as maker.'),
        ],
    },
    {
        id: '04-short-stop',
        title: 'Short stopped out',
        covers: 'a short stopped out (stop-market, taker fee, slippage ticks)',
        description: 'Limit sell entry, reduce-only buy stop-market. The stop fills 2 ticks (1.0 USD) above its ' +
            'trigger as taker.',
        options: {},
        bars: makeBars([...SHORT_OPEN_BARS, [10005, 10060, 10000, 10055]]),
        orders: [
            order(0, 'sell_limit', 1000, 10010, 'e1|entry'),
            order(1, 'buy_stop_market', 1000, 10050, 'x1|stop', true),
        ],
        events: [
            fill(1, 'sell', 1000, 10010, 'maker', SHORT_ENTRY_WHY),
            fill(2, 'buy', 1000, 10051, 'taker', 'Buy stop 10050 placed after bar 1. Bar 2 high 10060 >= 10050 ' +
                'triggers it; bar 2 opens at 10005, below the stop, so no gap. Fill = stop + 2 ticks = 10050 + 1.0 ' +
                '= 10051, taker.'),
        ],
    },
    {
        id: '05a-long-stop-gap',
        title: 'Gap through a long stop',
        covers: 'a gap through a stop (fill at the open, then slippage), long',
        description: 'The bar after the entry opens below the sell stop. The stop fills at the open, not the ' +
            'stop price, then 2 ticks worse.',
        options: {},
        bars: makeBars([...LONG_OPEN_BARS, [9900, 9910, 9890, 9905]]),
        orders: [
            order(0, 'buy_limit', 1000, 9990, 'e1|entry'),
            order(1, 'sell_stop_market', 1000, 9950, 'x1|stop', true),
        ],
        events: [
            fill(1, 'buy', 1000, 9990, 'maker', LONG_ENTRY_WHY),
            fill(2, 'sell', 1000, 9899, 'taker', 'Sell stop 9950 placed after bar 1. Bar 2 opens at 9900 <= 9950, ' +
                'a gap through the stop. Fill = min(stop, open) - 2 ticks = min(9950, 9900) - 1.0 = 9899, taker.'),
        ],
    },
    {
        id: '05b-short-stop-gap',
        title: 'Gap through a short stop',
        covers: 'a gap through a stop (fill at the open, then slippage), short',
        description: 'The bar after the entry opens above the buy stop. The stop fills at the open, not the stop ' +
            'price, then 2 ticks worse.',
        options: {},
        bars: makeBars([...SHORT_OPEN_BARS, [10100, 10110, 10090, 10105]]),
        orders: [
            order(0, 'sell_limit', 1000, 10010, 'e1|entry'),
            order(1, 'buy_stop_market', 1000, 10050, 'x1|stop', true),
        ],
        events: [
            fill(1, 'sell', 1000, 10010, 'maker', SHORT_ENTRY_WHY),
            fill(2, 'buy', 1000, 10101, 'taker', 'Buy stop 10050 placed after bar 1. Bar 2 opens at 10100 >= ' +
                '10050, a gap through the stop. Fill = max(stop, open) + 2 ticks = max(10050, 10100) + 1.0 = ' +
                '10101, taker.'),
        ],
    },
    {
        id: '06a-long-limit-gap-resting',
        title: 'Gap through a resting limit entry, long',
        covers: 'a gap through a limit entry (resting order: fills at its own price)',
        description: 'A buy limit that was resting when the market gapped down through it fills at its own price ' +
            'as maker. A market sell then closes the position.',
        options: {},
        bars: makeBars([flat(10000), [9970, 9980, 9960, 9975], flat(9980)]),
        orders: [
            order(0, 'buy_limit', 1000, 9990, 'e1|entry'),
            order(1, 'sell_market', 1000, 0, 'x1|exit'),
        ],
        events: [
            fill(1, 'buy', 1000, 9990, 'maker', 'Limit buy 9990 placed after bar 0, whose close 10000 is above ' +
                'the limit, so it is not marketable on arrival: it was resting. Bar 1 opens at 9970 <= 9990 - ' +
                '0.5 = 9989.5, a gap through it. A resting order fills at its own price, never better: 9990, ' +
                'maker.'),
            fill(2, 'sell', 1000, 9979, 'taker', 'Market sell placed after bar 1 fills at bar 2 open 9980 - 1.0 = ' +
                '9979, taker.'),
        ],
    },
    {
        id: '06b-long-limit-gap-marketable',
        title: 'Gap through a marketable limit entry, long',
        covers: 'a gap through a limit entry (marketable on arrival: taker at the open plus slippage)',
        description: 'A buy limit placed when the last close was already at or below it takes liquidity at the ' +
            'next open plus 2 ticks as taker. A market sell then closes the position.',
        options: {},
        bars: makeBars([[9990, 9995, 9985, 9985], [9970, 9980, 9960, 9975], flat(9980)]),
        orders: [
            order(0, 'buy_limit', 1000, 9990, 'e1|entry'),
            order(1, 'sell_market', 1000, 0, 'x1|exit'),
        ],
        events: [
            fill(1, 'buy', 1000, 9971, 'taker', 'Limit buy 9990 placed after bar 0, whose close 9985 is at or ' +
                'below the limit: marketable on arrival. Bar 1 opens at 9970 <= 9989.5. Fill = min(limit, open + ' +
                '2 ticks) = min(9990, 9970 + 1.0) = 9971, taker.'),
            fill(2, 'sell', 1000, 9979, 'taker', 'Market sell placed after bar 1 fills at bar 2 open 9980 - 1.0 = ' +
                '9979, taker.'),
        ],
    },
    {
        id: '06c-long-limit-gap-capped',
        title: 'Marketable limit entry capped at the limit price, long',
        covers: 'a gap through a limit entry (marketable on arrival, slippage capped by the limit)',
        description: 'As 06b, but the open is so close to the limit that open plus slippage is worse than the ' +
            'limit. The fill is capped at the limit price, still as taker.',
        options: {},
        bars: makeBars([[9990, 9995, 9985, 9985], [9989.5, 9990, 9988, 9989], flat(9980)]),
        orders: [
            order(0, 'buy_limit', 1000, 9990, 'e1|entry'),
            order(1, 'sell_market', 1000, 0, 'x1|exit'),
        ],
        events: [
            fill(1, 'buy', 1000, 9990, 'taker', 'Limit buy 9990 placed after bar 0 (close 9985 <= 9990, ' +
                'marketable). Bar 1 opens at 9989.5 <= 9989.5, a gap by exactly one tick. Fill = min(9990, 9989.5 ' +
                '+ 1.0) = min(9990, 9990.5) = 9990, taker.'),
            fill(2, 'sell', 1000, 9979, 'taker', 'Market sell placed after bar 1 fills at bar 2 open 9980 - 1.0 = ' +
                '9979, taker.'),
        ],
    },
    {
        id: '06d-short-limit-gap-marketable',
        title: 'Gap through a marketable limit entry, short',
        covers: 'a gap through a limit entry (marketable on arrival), short',
        description: 'A sell limit placed when the last close was already at or above it takes liquidity at the ' +
            'next open minus 2 ticks as taker. A market buy then closes the position.',
        options: {},
        bars: makeBars([[10010, 10015, 10005, 10015], [10030, 10040, 10025, 10035], flat(10020)]),
        orders: [
            order(0, 'sell_limit', 1000, 10010, 'e1|entry'),
            order(1, 'buy_market', 1000, 0, 'x1|exit'),
        ],
        events: [
            fill(1, 'sell', 1000, 10029, 'taker', 'Limit sell 10010 placed after bar 0, whose close 10015 is at ' +
                'or above the limit: marketable on arrival. Bar 1 opens at 10030 >= 10010.5. Fill = max(limit, ' +
                'open - 2 ticks) = max(10010, 10030 - 1.0) = 10029, taker.'),
            fill(2, 'buy', 1000, 10021, 'taker', 'Market buy placed after bar 1 fills at bar 2 open 10020 + 1.0 ' +
                '= 10021, taker.'),
        ],
    },
    {
        id: '07a-long-target-and-stop-same-bar',
        title: 'Long: target and stop in one bar',
        covers: 'a target and a stop both inside one bar in pessimistic mode, long',
        description: 'Bar 2 trades through both the stop and the target. In pessimistic mode the stop fills and ' +
            'the target is cancelled with nothing to reduce: the ledger has no target fill.',
        options: {},
        bars: makeBars([...LONG_OPEN_BARS, [9995, 10030, 9940, 10000]]),
        orders: [
            order(0, 'buy_limit', 1000, 9990, 'e1|entry'),
            order(1, 'sell_stop_market', 1000, 9950, 'x1|stop', true),
            order(1, 'sell_limit', 1000, 10020, 'x2|target', true),
        ],
        events: [
            fill(1, 'buy', 1000, 9990, 'maker', LONG_ENTRY_WHY),
            fill(2, 'sell', 1000, 9949, 'taker', 'Stop 9950 and target 10020 placed after bar 1. Bar 2 (low ' +
                '9940, high 10030) reaches both. Pessimistic mode: the stop fills first at 9950 - 1.0 = 9949, ' +
                'taker; the position is then flat, so the target is cancelled and never fills.'),
        ],
    },
    {
        id: '07b-short-target-and-stop-same-bar',
        title: 'Short: target and stop in one bar',
        covers: 'a target and a stop both inside one bar in pessimistic mode, short',
        description: 'Bar 2 trades through both the stop and the target. In pessimistic mode the stop fills and ' +
            'the target is cancelled with nothing to reduce: the ledger has no target fill.',
        options: {},
        bars: makeBars([...SHORT_OPEN_BARS, [10005, 10060, 9970, 10000]]),
        orders: [
            order(0, 'sell_limit', 1000, 10010, 'e1|entry'),
            order(1, 'buy_stop_market', 1000, 10050, 'x1|stop', true),
            order(1, 'buy_limit', 1000, 9980, 'x2|target', true),
        ],
        events: [
            fill(1, 'sell', 1000, 10010, 'maker', SHORT_ENTRY_WHY),
            fill(2, 'buy', 1000, 10051, 'taker', 'Stop 10050 and target 9980 placed after bar 1. Bar 2 (low ' +
                '9970, high 10060) reaches both. Pessimistic mode: the stop fills first at 10050 + 1.0 = 10051, ' +
                'taker; the target is then cancelled and never fills.'),
        ],
    },
    fundingScenario('08a-funding-long-positive', 'Long, positive funding', 'long', ['0.0001', '0.00025', '0.00005']),
    fundingScenario('08b-funding-long-negative', 'Long, negative funding', 'long', ['-0.0002', '-0.0001', '-0.00035']),
    fundingScenario('08c-funding-short-positive', 'Short, positive funding', 'short',
        ['0.0001', '0.00025', '0.00005']),
    fundingScenario('08d-funding-short-negative', 'Short, negative funding', 'short',
        ['-0.0002', '-0.0001', '-0.00035']),
    {
        id: '08e-funding-published-example',
        title: 'Funding, the published Deribit example',
        covers: 'funding with 1-minute bars and the constant `fundingRate8h` option',
        description: 'Deribit\'s own example: a 1 BTC long (10000 USD at 10000) for one minute at a rate of ' +
            '0.05% pays 0.000001041667 BTC. Here the rate comes from the constant `fundingRate8h` option and ' +
            'the bars are 1 minute long.',
        options: {fundingRate8h: 0.0005},
        bars: makeBars([flat(10000), flat(10000), flat(10000)]),
        orders: [
            order(0, 'buy_market', 10000, 0, 'e1|entry'),
            order(1, 'sell_market', 10000, 0, 'x1|exit'),
        ],
        events: [
            fill(1, 'buy', 10000, 10001, 'taker', 'Market buy placed after bar 0 fills at bar 1 open 10000 + 1.0 = ' +
                '10001, taker. No funding on bar 1: the position did not exist at its open.'),
            fund(2, '0.0005', 'Bar 2: position 10000 USD held at the open, open 10000, so |size| / open = 1 BTC; ' +
                'the bar is 1 minute = 1/480 of 8 hours; a positive rate, so the long pays.'),
            fill(2, 'sell', 10000, 9999, 'taker', 'Market sell placed after bar 1 fills at bar 2 open 10000 - 1.0 = ' +
                '9999, taker. Funding is applied before the exit fills.'),
        ],
    },
    {
        id: '09a-long-reduce-only-limit-oversize',
        title: 'Reduce-only limit larger than a long position',
        covers: 'a reduce-only order larger than the position (limit)',
        description: 'The position is 500 USD but the reduce-only target asks for 1000 USD. It is cut to the ' +
            'position size when placed, so it closes 500 and never flips the position short.',
        options: {},
        bars: makeBars([...LONG_OPEN_BARS, [9995, 10000, 9990, 9998], [9998, 10025, 9995, 10020]]),
        orders: [
            order(0, 'buy_limit', 500, 9990, 'e1|entry'),
            order(1, 'sell_limit', 1000, 10020, 'x1|target', true),
        ],
        events: [
            fill(1, 'buy', 500, 9990, 'maker', LONG_ENTRY_WHY.replace('Limit buy 9990', 'Limit buy 500 USD at 9990')),
            fill(3, 'sell', 500, 10020, 'maker', 'Reduce-only sell 1000 at 10020 placed after bar 1 with a 500 USD ' +
                'position: its amount is cut to 500 (Deribit clamps a reduce-only limit to the position). Bar 3 ' +
                'high 10025 >= 10020.5 fills it: 500 USD at 10020, maker. The position is flat, not short.'),
        ],
    },
    {
        id: '09b-long-reduce-only-stop-oversize',
        title: 'Reduce-only stop larger than a long position',
        covers: 'a reduce-only order larger than the position (stop)',
        description: 'The position is 500 USD but the reduce-only stop asks for 1000 USD. A stop is not cut ' +
            'while it waits; when it triggers it fills at most the position size.',
        options: {},
        bars: makeBars([...LONG_OPEN_BARS, [9995, 10000, 9940, 9945]]),
        orders: [
            order(0, 'buy_limit', 500, 9990, 'e1|entry'),
            order(1, 'sell_stop_market', 1000, 9950, 'x1|stop', true),
        ],
        events: [
            fill(1, 'buy', 500, 9990, 'maker', LONG_ENTRY_WHY.replace('Limit buy 9990', 'Limit buy 500 USD at 9990')),
            fill(2, 'sell', 500, 9949, 'taker', 'Reduce-only sell stop 1000 at 9950 placed after bar 1. Bar 2 low ' +
                '9940 <= 9950 triggers it. It may trade at most the 500 USD position: 500 USD at 9950 - 1.0 = ' +
                '9949, taker. The position is flat, not short.'),
        ],
    },
    {
        id: '09c-short-reduce-only-limit-oversize',
        title: 'Reduce-only limit larger than a short position',
        covers: 'a reduce-only order larger than the position (limit), short',
        description: 'The position is -500 USD but the reduce-only target asks to buy 1000 USD. It is cut to 500, ' +
            'so the position ends flat, not long.',
        options: {},
        bars: makeBars([...SHORT_OPEN_BARS, [10005, 10006, 9990, 9995], [9995, 9996, 9970, 9975]]),
        orders: [
            order(0, 'sell_limit', 500, 10010, 'e1|entry'),
            order(1, 'buy_limit', 1000, 9980, 'x1|target', true),
        ],
        events: [
            fill(1, 'sell', 500, 10010, 'maker', SHORT_ENTRY_WHY.replace('Limit sell 10010', 'Limit sell 500 USD at ' +
                '10010')),
            fill(3, 'buy', 500, 9980, 'maker', 'Reduce-only buy 1000 at 9980 placed after bar 1 with a -500 USD ' +
                'position: cut to 500. Bar 3 low 9970 <= 9979.5 fills it: 500 USD at 9980, maker. Flat, not long.'),
        ],
    },
    {
        id: '10a-long-two-entries-average',
        title: 'Two long entries at different prices',
        covers: 'two entries at different prices (average entry of an inverse contract), long',
        description: 'Two 1000 USD buy limits at 9990 and 9940 build a 2000 USD long. Its average entry is the ' +
            'harmonic mean, not 9965. A market sell closes all 2000 USD.',
        options: {},
        bars: makeBars([...LONG_OPEN_BARS, [9995, 9996, 9930, 9935], flat(9980)]),
        orders: [
            order(0, 'buy_limit', 1000, 9990, 'e1|entry'),
            order(1, 'buy_limit', 1000, 9940, 'e2|entry'),
            order(2, 'sell_market', 2000, 0, 'x1|exit'),
        ],
        probes: [{afterBar: 1}, {afterBar: 2}],
        events: [
            fill(1, 'buy', 1000, 9990, 'maker', LONG_ENTRY_WHY),
            fill(2, 'buy', 1000, 9940, 'maker', 'Second limit buy 9940 placed after bar 1 (close 9995 > 9940, ' +
                'resting). Bar 2 low 9930 <= 9939.5, and bar 2 opens at 9995, above that level: no gap. Fills at ' +
                '9940, maker.'),
            fill(3, 'sell', 2000, 9979, 'taker', 'Market sell 2000 placed after bar 2 fills at bar 3 open 9980 - ' +
                '1.0 = 9979, taker.'),
        ],
    },
    {
        id: '10b-short-two-entries-average',
        title: 'Two short entries at different prices',
        covers: 'two entries at different prices (average entry of an inverse contract), short',
        description: 'Two 1000 USD sell limits at 10010 and 10060 build a -2000 USD short. A market buy closes ' +
            'all 2000 USD.',
        options: {},
        bars: makeBars([...SHORT_OPEN_BARS, [10005, 10070, 10004, 10065], flat(10020)]),
        orders: [
            order(0, 'sell_limit', 1000, 10010, 'e1|entry'),
            order(1, 'sell_limit', 1000, 10060, 'e2|entry'),
            order(2, 'buy_market', 2000, 0, 'x1|exit'),
        ],
        probes: [{afterBar: 1}, {afterBar: 2}],
        events: [
            fill(1, 'sell', 1000, 10010, 'maker', SHORT_ENTRY_WHY),
            fill(2, 'sell', 1000, 10060, 'maker', 'Second limit sell 10060 placed after bar 1 (close 10005 < ' +
                '10060, resting). Bar 2 high 10070 >= 10060.5, and bar 2 opens at 10005, below that level: no ' +
                'gap. Fills at 10060, maker.'),
            fill(3, 'buy', 2000, 10021, 'taker', 'Market buy 2000 placed after bar 2 fills at bar 3 open 10020 + ' +
                '1.0 = 10021, taker.'),
        ],
    },
    {
        id: '11a-zero-cost-round-trip-long',
        title: 'Zero-cost round trip, long',
        covers: 'a zero-fee, zero-slippage round trip at the same price (equity exactly unchanged)',
        description: 'makerFee = takerFee = 0 and slippageTicks = 0. A market buy and a market sell at the same ' +
            'price 10000 must leave equity exactly at the deposit, 1 BTC.',
        options: {makerFee: 0, takerFee: 0, slippageTicks: 0},
        bars: makeBars([flat(10000), flat(10000), flat(10000)]),
        orders: [
            order(0, 'buy_market', 1000, 0, 'e1|entry'),
            order(1, 'sell_market', 1000, 0, 'x1|exit'),
        ],
        exactEquity: true,
        events: [
            fill(1, 'buy', 1000, 10000, 'taker', 'Market buy fills at bar 1 open 10000 with no slippage; the fee ' +
                'rate is 0.'),
            fill(2, 'sell', 1000, 10000, 'taker', 'Market sell fills at bar 2 open 10000 with no slippage; the fee ' +
                'rate is 0.'),
        ],
    },
    {
        id: '11b-zero-cost-round-trip-short',
        title: 'Zero-cost round trip, short, limit orders',
        covers: 'a zero-fee, zero-slippage round trip at the same price (equity exactly unchanged), short',
        description: 'makerFee = takerFee = 0. A limit sell and a reduce-only limit buy at the same price 10010 ' +
            'must leave equity exactly at the deposit, 1 BTC. Bar 1 closes at 10015, above the buy limit, so the ' +
            'exit is not marketable on arrival.',
        options: {makerFee: 0, takerFee: 0, slippageTicks: 0},
        bars: makeBars([flat(10000), [10000, 10020, 9998, 10015], [10015, 10016, 10000, 10003]]),
        orders: [
            order(0, 'sell_limit', 1000, 10010, 'e1|entry'),
            order(1, 'buy_limit', 1000, 10010, 'x1|target', true),
        ],
        exactEquity: true,
        events: [
            fill(1, 'sell', 1000, 10010, 'maker', SHORT_ENTRY_WHY),
            fill(2, 'buy', 1000, 10010, 'maker', 'Reduce-only buy 10010 placed after bar 1, whose close 10015 is ' +
                'above the limit: resting. Bar 2 low 10000 <= 10010 - 0.5 = 10009.5, and bar 2 opens at 10015, ' +
                'above 10009.5: no gap. Fills at 10010, maker.'),
        ],
    },
];

// ------------------------------------------------------------------------------------ the arithmetic

const f15 = (q) => q.toFixed(15);
const px = (q) => q.toFixed(1).replace(/\.0$/, '');
const num = (q) => q.toDouble();

function compute(sc) {
    const opts = sc.options;
    const makerStr = String(opts.makerFee !== undefined ? opts.makerFee : '0.00015');
    const takerStr = String(opts.takerFee !== undefined ? opts.takerFee : '0.00035');
    const rates = {maker: Q.of(makerStr), taker: Q.of(takerStr)};
    const rateStr = {maker: makerStr, taker: takerStr};
    const barMs = opts.barMs !== undefined ? opts.barMs : MIN;
    const timeFrac = new Q(BigInt(barMs), BigInt(EIGHT_HOURS_MS));

    let pos = ZERO;
    let avg = null;
    let lots = [];
    let eq = ONE;
    let realized = ZERO;
    let fees = ZERO;
    let funding = ZERO;
    const ledger = [{type: 'deposit', time: null, amount: 1, position: 0, equity: 1}];
    const steps = [];
    const snaps = {};

    for (const ev of sc.events) {
        const bar = sc.bars[ev.bar];
        const lines = [];
        if (ev.kind === 'funding') {
            const sgn = pos.sign();
            if (sgn === 0) {
                throw new Error(`${sc.id}: funding on bar ${ev.bar} with no position`);
            }
            const rate = Q.of(ev.rate);
            const open = Q.of(bar.open);
            const pay = Q.of(-sgn).mul(rate).mul(pos.abs().div(open)).mul(timeFrac);
            funding = funding.add(pay);
            eq = eq.add(pay);
            lines.push(`received = -(${sgn > 0 ? '+1' : '-1'}) × ${ev.rate} × (${pos.abs().toFixed(0)} / ` +
                `${bar.open}) × (${barMs} / ${EIGHT_HOURS_MS}) = ${f15(pay)} BTC`);
            ledger.push({
                type: 'funding', time: bar.time, price: bar.open, amount: num(pay), rate_8h: num(rate),
                position: num(pos), equity: num(eq),
            });
            steps.push({ev, head: `Bar ${ev.bar}, funding`, lines});
            continue;
        }

        const amt = Q.of(ev.amount);
        const price = Q.of(ev.price);
        const signed = ev.side === 'buy' ? amt : amt.neg();
        const fee = rates[ev.liquidity].mul(amt).div(price);
        let pnl = ZERO;
        if (pos.isZero() || pos.sign() === signed.sign()) {
            lots.push({amt, price});
            if (pos.isZero()) {
                avg = price;
            } else {
                const sumAmt = lots.reduce((s, l) => s.add(l.amt), ZERO);
                const sumInv = lots.reduce((s, l) => s.add(l.amt.div(l.price)), ZERO);
                avg = sumAmt.div(sumInv);
                lines.push(`avg_entry = (${lots.map(l => l.amt.toFixed(0)).join(' + ')}) / ` +
                    `(${lots.map(l => `${l.amt.toFixed(0)}/${px(l.price)}`).join(' + ')})` +
                    ` = ${avg.toFixed(10)}`);
            }
            pos = pos.add(signed);
        } else {
            if (!amt.eq(pos.abs())) {
                throw new Error(`${sc.id}: only full closes are supported`);
            }
            const sgn = pos.sign();
            pnl = Q.of(sgn).mul(amt).mul(ONE.div(avg).sub(ONE.div(price)));
            // Cross-check: lot by lot, each lot's own entry price, must give the same exact figure.
            const byLot = lots.reduce((s, l) => s.add(Q.of(sgn).mul(l.amt).mul(ONE.div(l.price).sub(ONE.div(price)))),
                ZERO);
            if (!byLot.eq(pnl)) {
                throw new Error(`${sc.id}: average-entry P&L and lot-by-lot P&L disagree`);
            }
            const entryText = lots.length === 1 ? px(lots[0].price) : avg.toFixed(10);
            lines.push(`pnl = ${sgn < 0 ? '-' : ''}${amt.toFixed(0)} × (1/${entryText} - ` +
                `1/${px(price)}) = ${f15(pnl)} BTC`);
            if (lots.length > 1) {
                lines.push(`lot check: ${lots.map(l => `${sgn < 0 ? '-' : ''}${l.amt.toFixed(0)} × (1/` +
                    `${px(l.price)} - 1/${px(price)})`)
                    .join(' + ')} = ${f15(byLot)} BTC (identical)`);
            }
            pos = pos.add(signed);
            avg = null;
            lots = [];
        }
        lines.unshift(`fee = ${rateStr[ev.liquidity]} × ${amt.toFixed(0)} / ${px(price)} = ` +
            `${f15(fee)} BTC`);
        realized = realized.add(pnl);
        fees = fees.add(fee);
        eq = eq.add(pnl).sub(fee);
        ledger.push({
            type: 'fill', time: bar.time, direction: ev.side, price: num(price), amount: num(amt),
            liquidity: ev.liquidity, fee: num(fee), realized_pnl: num(pnl), position: num(pos),
        });
        ledger.push({
            type: 'fee', time: bar.time, price: num(price), amount: num(amt), liquidity: ev.liquidity,
            fee: num(fee), position: num(pos), equity: num(eq),
        });
        snaps[ev.bar] = {avg: avg === null ? ZERO : avg};
        steps.push({ev, head: `Bar ${ev.bar}, ${ev.side} ${amt.toFixed(0)} USD at ` +
            `${px(price)} (${ev.liquidity})`, lines});
    }

    const probes = (sc.probes || []).map((p) => {
        if (!snaps[p.afterBar]) {
            throw new Error(`${sc.id}: probe after bar ${p.afterBar} has no fill on that bar`);
        }
        return {afterBar: p.afterBar, averagePrice: num(snaps[p.afterBar].avg)};
    });
    const totals = {realized, fees, funding, equity: eq, position: pos};
    const fixture = {
        name: sc.id,
        title: sc.title,
        covers: sc.covers,
        description: sc.description,
        instrument: 'BTC-PERPETUAL',
        options: sc.options,
        bars: sc.bars,
        orders: sc.orders,
        probes: probes,
        exactEquity: !!sc.exactEquity,
        expected: {
            ledger: ledger,
            finalPosition: num(pos),
            realizedPnlBtc: num(realized),
            feesBtc: num(fees),
            fundingBtc: num(funding),
            finalEquityBtc: num(eq),
        },
    };
    return {sc, fixture, steps, totals, probes, snaps};
}

// ------------------------------------------------------------------------------------ the document

const FORMULA_ROWS = [
    '| F1 Fee | `fee = rate × amount_usd / fill_price` (BTC). Maker rate 0.00015, taker rate 0.00035 unless a ' +
        'scenario overrides them | Deribit fees page: a percentage of the underlying; instrument commissions |',
    '| F2 Realised P&L | long: `pnl = amount_usd × (1/entry − 1/exit)`; short: the negative | Deribit ' +
        'inverse-future P&L calculator |',
    '| F3 Average entry | `avg = Σ amount_i / Σ (amount_i / price_i)` (harmonic mean weighted by USD) | Deribit ' +
        '"Multiple orders average entry price" calculator |',
    '| F4 Funding | `received = −sign(position) × rate_8h × (abs(position_usd) / open) × (bar_ms / 8 h)`, BTC ' +
        'received (a negative figure is a payment). Positive rate: longs pay shorts | Deribit funding ' +
        'specifications |',
    '| F5 Equity | `equity = deposit + Σ pnl − Σ fees + Σ funding`, deposit 1 BTC | the broker\'s account rules |',
].join('\n');

const DOC_HEAD = `# Hand-computed cost fixtures for the simulated broker

A backtest's profit figure is only as good as its accounting. The simulated broker
(\`src/backtest/simbroker.js\`, rules in [backtest-simbroker.md](backtest-simbroker.md)) has unit tests written
alongside it. This is the independent check: trade scenarios whose every fill price, fee, funding payment and final
equity was worked out by hand from the broker's written rules, with no run of the broker, and then compared with what
the broker produces. If the two ever disagree, \`npm run eval:costs\` fails.

This file is generated by \`scripts/eval/cost-fixtures-calc.js\` together with the fixtures in
\`__tests__/fixtures/costs/\`. Do not edit it by hand: edit the scenario table in the script and run

\`\`\`bash
node scripts/eval/cost-fixtures-calc.js           # rewrite the fixtures and this file
node scripts/eval/cost-fixtures-calc.js --check   # exit 1 if a committed file differs from a fresh run
npm run eval:costs                                # run every scenario through the broker and compare
\`\`\`

## How the expected values were made

1. For each scenario, the bars and orders were chosen first. Then, reading only the fill rules in
   \`backtest-simbroker.md\`, each fill (bar, side, amount, price, maker or taker) and each funding bar was derived by
   hand. The reasoning for each is written under the scenario below.
2. The script \`scripts/eval/cost-fixtures-calc.js\` takes those hand-derived events and does only the textbook
   arithmetic of the formulas below. It requires nothing from \`src/\` and shares no code with the broker.
3. No figure was copied from the broker's output. The test then runs the same bars and orders through the broker and
   compares.

Precision: all arithmetic in the script is exact. Decimal inputs (for example 0.00015) become fractions of
arbitrary-size integers, so there is no rounding until a figure is written out. The fixtures hold the nearest IEEE
double to each exact value, and this document shows 15 decimal places (1e-15 BTC), rounded half away from zero. To
check a figure by hand, use a calculator or spreadsheet with at least 16 significant digits; the last digit shown can
differ by one from rounding in your tool.

Prerequisites: run \`npm ci\` (or \`npm install\`) first, because the test mocks the Deribit client package. The script
needs Node 10.4 or later for BigInt, but \`npm run eval:costs\` runs Jest 29, which needs Node 14.15 or later (its
\`engines\` field; the CI workflow uses Node 22). Nothing here needs credentials, a network or Deribit testnet access.

## Formulas

Inverse contract BTC-PERPETUAL: contract size 10 USD, tick 0.5 USD. Amounts are in USD, P&L, fees and funding in BTC.

| | Formula | Source |
|---|---|---|
${FORMULA_ROWS}

Slippage is not a formula but a price shift: stop-market and market fills move 2 ticks (1.0 USD) against the order
(buy: plus, sell: minus) unless a scenario sets \`slippageTicks\`.

## Conventions

- Bars are 1-minute bars (time = T0 + index × 60000 ms, T0 = 1700000000000) except in the funding scenarios 08a to
  08d, which use 8-hour bars (\`barMs\` = 28800000) so that one bar is exactly one funding period.
- "After bar k" means the order is placed after \`process(bar k)\` and is first eligible on bar k + 1.
- Entry orders use the label \`e<n>|entry\` and exit orders \`x<n>|…\` with a different id from the entry, so the
  same-bar entry-and-stop rule does not apply and every exit is eligible only from the bar after it was placed.
- Defaults: \`trade_through\` fills, \`pessimistic\` same-bar mode, 2 ticks of slippage, deposit 1 BTC, funding off
  unless a scenario supplies a series or a constant rate.
- Only the public interface is used: \`placeOrder\`, \`process\`, \`flushUpdates\`, \`getLedger\`, \`getAccount\`,
  \`getEquityBTC\`, \`getAccountTotalBTC\` and \`getPosition\`.
- Scope: only the default fill rule (\`trade_through\`), \`pessimistic\` same-bar mode and the default resting-gap rule
  are covered. \`ohlc_path\`, \`touch\`, \`penetrate_n\`, \`restingGapFill: 'open'\`, position flips, partial closes and
  the stop-and-entry same-bar rule have no hand-computed scenario yet.

## What the test compares

For every scenario \`__tests__/eval.costs.unit.test.js\` compares the whole ledger, entry by entry and in order:
type, time, direction, liquidity, price, amount, position, fee, realised P&L, funding amount and funding rate. It
also compares the final position, the account totals (realised P&L, fees, funding) and final equity.

- Prices, USD amounts, positions, times and rates are compared exactly: they are integers or multiples of 0.5, which
  a double holds exactly.
- BTC figures (fees, P&L, funding, equity) are compared to within 1e-12 BTC. The expected values are the doubles
  nearest the exact result; the broker works in doubles, where each operation errs by at most half a unit in the
  last place. The largest figure is equity, near 1 BTC, whose last place is 2.2e-16, so a sum of a few terms stays
  within about 1e-15 of exact. 1e-12 leaves a wide margin and is still 1e-6 of the smallest figure checked (the
  published funding example, about 1e-6 BTC). A difference above 1e-12 BTC is caught; the last three of the 15
  decimals shown here are not compared.
- The ledger entry of type \`fill\` also carries an \`equity\` field. Its value sits before the fill's own fee is
  deducted, and the broker's document does not define it, so it is not compared. The \`fee\` entry that follows
  carries the equity after the fee and is compared.
- Scenarios 11a and 11b (zero fees, zero slippage, same price) also require final equity to be exactly 1, with no
  tolerance.

## Debugging a failing scenario

1. Run one scenario with its full id, because \`-t\` is a pattern over test titles:
   \`npx jest --runInBand --coverage=false __tests__/eval.costs.unit.test.js -t "08a-funding-long-positive"\`.
2. A figure that differs reads \`<id> ledger[<index>] <type>.<field>: broker gave X, hand-computed Y, difference D,
   tolerance T\` (T is 0 for exact comparisons). \`<index>\` is the position in the ledger: entry 0 is the deposit, then
   each fill is followed by its fee entry. If the broker produced a different sequence of entry types, the failure is
   instead a Jest diff of the two lists of types, or of \`{where, type}\`, naming the first entry that differs.
3. Find that scenario below. Its numbered steps are the reference: re-derive the disputed fill or payment by hand from
   [backtest-simbroker.md](backtest-simbroker.md) and the Deribit sources, with a calculator.
4. If the hand derivation is wrong, fix the scenario table in the script and regenerate. If the broker is wrong,
   keep the correct fixture, add the scenario id to the \`KNOWN_BROKER_BUGS\` array at the top of
   \`__tests__/eval.costs.unit.test.js\` (that scenario then runs as \`test.failing\`: the suite stays green, and
   fails loudly once the broker is fixed), and open an issue labelled \`bug\` with the worked numbers. Never change an
   expected value to the broker's output.

## Adding a scenario

1. Add an entry to \`SCENARIOS\` in \`scripts/eval/cost-fixtures-calc.js\`: bars, orders, and the fills and funding
   payments derived by hand, each with its reasoning in \`why\`.
2. Run \`node scripts/eval/cost-fixtures-calc.js\`, then \`npm run eval:costs:check\` and \`npm run eval:costs\`.
3. Commit the new JSON file and this document together.

Limits: the script supports only full closes (a partial close throws), and a funding event needs an open position.
Set \`exactEquity: true\` on a scenario only if its final equity must equal the deposit exactly.

## Scenario index

| Scenario | Covers |
|---|---|
`;

const SOURCES = [
    ['Inverse perpetual specification (contract size, tick size, funding)',
        'https://support.deribit.com/hc/en-us/articles/31424954847133-Inverse-Perpetual'],
    ['Funding specifications (sign convention, payment formula, no fee on funding)',
        'https://support.deribit.com/hc/en-us/articles/31424939178397-Funding-Specifications'],
    ['Fees (a percentage of the underlying)',
        'https://support.deribit.com/hc/en-us/articles/25944746248989-Fees'],
    ['Calculators (inverse future P&L, multiple orders average entry price)',
        'https://support.deribit.com/hc/en-us/articles/25944757787805-Google-Sheets-Calculators-and-Formulas'],
    ['Reduce-only rules',
        'https://insights.deribit.com/exchange-updates/introduction-to-reduce-only-on-deribit/'],
    ['Instrument commissions',
        'https://www.deribit.com/api/v2/public/get_instrument?instrument_name=BTC-PERPETUAL'],
];

const SOURCES_NOTE = "Deribit's support pages can answer an automated fetch with HTTP 403; open them in a browser.";
const DOC_TAIL = `\n## Sources\n\n${SOURCES_NOTE}\n\n` +
    `${SOURCES.map(([label, url]) => `- ${label}: ${url}`).join('\n')}\n`;

function barsTable(sc) {
    const rows = sc.bars.map((b, i) => `| ${i} | ${b.open} | ${b.high} | ${b.low} | ${b.close} |`);
    return ['| Bar | Open | High | Low | Close |', '|---|---|---|---|---|', ...rows].join('\n');
}

function ordersTable(sc) {
    const rows = sc.orders.map(o => `| ${o.afterBar} | \`${o.orderType}\` | ${o.amount} | ` +
        `${o.orderType.endsWith('_market') ? '-' : o.price} | \`${o.label.replace(/[\\|]/g, '\\$&')}\` | ` +
        `${o.reduceOnly ? 'yes' : 'no'} |`);
    const head = ['| After bar | Type | USD | Price | Label | Reduce-only |', '|---|---|---|---|---|---|'];
    return [...head, ...rows].join('\n');
}

function scenarioDoc(r) {
    const {sc, steps, totals, probes} = r;
    const out = [];
    out.push(`### ${sc.id}: ${sc.title}`, '', sc.description, '');
    const optKeys = Object.keys(sc.options);
    out.push(optKeys.length ? `Options: \`${JSON.stringify(sc.options)}\`` : 'Options: defaults.', '');
    out.push(barsTable(sc), '', ordersTable(sc), '');
    steps.forEach((s, i) => {
        out.push(`${i + 1}. **${s.head}.** ${s.ev.why}`);
        s.lines.forEach(l => out.push(`   - \`${l}\``));
    });
    out.push('');
    probes.forEach(p => out.push(`Average entry after bar ${p.afterBar}: checked against ` +
        `\`getPosition().average_price\` to 1e-9 USD (value in the fixture: ${p.averagePrice}).`, ''));
    out.push(`Totals: realised P&L ${f15(totals.realized)} BTC, fees ${f15(totals.fees)} BTC, funding ` +
        `${f15(totals.funding)} BTC.`, '');
    out.push(`\`equity = 1 + (${f15(totals.realized)}) − ${f15(totals.fees)} + (${f15(totals.funding)}) = ` +
        `${f15(totals.equity)} BTC\``, '');
    return out.join('\n');
}

function buildDoc(results) {
    const index = results.map(r => `| ${r.sc.id} | ${r.sc.covers} |`).join('\n');
    return `${DOC_HEAD}${index}\n\n## Scenarios\n\n${results.map(scenarioDoc).join('\n')}${DOC_TAIL}`;
}

// ------------------------------------------------------------------------------------ main

function build() {
    const results = SCENARIOS.map(compute);
    const files = new Map();
    for (const r of results) {
        files.set(path.join(FIXTURE_DIR, `${r.sc.id}.json`), `${JSON.stringify(r.fixture, null, 2)}\n`);
    }
    files.set(DOC_FILE, buildDoc(results));
    return files;
}

function main() {
    const files = build();
    if (process.argv.includes('--check')) {
        let bad = 0;
        for (const [file, content] of files) {
            const same = fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content;
            if (!same) {
                bad++;
                console.error(`differs: ${path.relative(ROOT, file)}`);
            }
        }
        const known = new Set([...files.keys()].map(f => path.basename(f)));
        for (const f of fs.existsSync(FIXTURE_DIR) ? fs.readdirSync(FIXTURE_DIR) : []) {
            if (!known.has(f)) {
                bad++;
                console.error(`not generated by the script: __tests__/fixtures/costs/${f}`);
            }
        }
        console.log(bad ? `${bad} file(s) out of date` : `all ${files.size} files match`);
        process.exit(bad ? 1 : 0);
    }
    fs.mkdirSync(FIXTURE_DIR, {recursive: true});
    for (const [file, content] of files) {
        fs.writeFileSync(file, content);
    }
    console.log(`wrote ${files.size} files`);
}

if (require.main === module) {
    main();
}

module.exports = {SCENARIOS, compute, build, ordersTable};
