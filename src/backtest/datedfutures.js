/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Deribit dated BTC futures: contract names, expiry, the roll rule, the expiry refusal and the cost of a roll.
 * Pure functions, no data and no network. See docs/dated-futures.md.
 *
 * The rule (decided once, here):
 *   - The traded contract is the nearest quarterly (last Friday of March, June, September and December, 08:00 UTC).
 *   - It is held until `ROLL_DAYS` days before its expiry, then rolled into the next quarterly: the position is
 *     closed on the old contract and opened on the new one at the same minute.
 *   - A contract inside its last `ROLL_DAYS` days is never traded (`assertTradable` refuses it).
 *   - A roll costs the taker fee and the slippage of both legs. The basis between the two contracts is not a cost
 *     of the roll: it is in the prices of the two legs (and in the adjusted series, docs/dated-futures.md).
 */
'use strict';

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const EXPIRY_HOUR_UTC = 8;
/** Days before expiry at which the held contract is rolled and after which it is refused (docs/dated-futures.md). */
const ROLL_DAYS = 7;
const MONTHS = Object.freeze(['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']);
const QUARTER_MONTHS = Object.freeze([2, 5, 8, 11]);
const NAME_PATTERN = new RegExp(`^([A-Z]+)-(\\d{1,2})(${MONTHS.join('|')})(\\d{2})$`);

/**
 * What Deribit's public `get_instruments` listed for every BTC dated future on 2026-12-07 (tick 2.5, contract size
 * 10 USD, inverse, settled in BTC, maker 0.00015, taker 0.00035). Not versioned by the API, so an old period uses
 * today's values, as the perpetual's instrument.json does (docs/data.md).
 */
const BTC_DATED = Object.freeze({
    underlying: 'BTC', tickSize: 2.5, contractSize: 10, makerFee: 0.00015, takerFee: 0.00035,
});

class ExpiryError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'ExpiryError';
        this.code = code;
    }
}

/** A time or a day count that is not a finite number refuses, so a bad bar can never read as tradable. */
function finite(value, label) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new ExpiryError(`${label} must be a finite number, got ${JSON.stringify(value)}`, 'BAD_TIME');
    }
    return value;
}

/** Last Friday of the month, 08:00 UTC, as epoch ms. `month` is 0-based. */
function lastFriday(year, month) {
    const d = new Date(Date.UTC(year, month + 1, 0, EXPIRY_HOUR_UTC));
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 2) % 7));
    return d.getTime();
}

/** The quarterly expiries (epoch ms, ascending) from `fromMs` to `toMs`, both inclusive. */
function quarterlyExpiries(fromMs, toMs) {
    const out = [];
    for (let y = new Date(fromMs).getUTCFullYear(); y <= new Date(toMs).getUTCFullYear(); y++) {
        for (const m of QUARTER_MONTHS) {
            const e = lastFriday(y, m);
            if (e >= fromMs && e <= toMs) out.push(e);
        }
    }
    return out;
}

/** Deribit's name for the contract that expires at `expiryMs`: `BTC-26DEC25` (no zero padding on the day). */
function contractName(expiryMs, underlying = BTC_DATED.underlying) {
    const d = new Date(expiryMs);
    return `${underlying}-${d.getUTCDate()}${MONTHS[d.getUTCMonth()]}${String(d.getUTCFullYear()).slice(2)}`;
}

/**
 * Read a dated contract name. Refused: a perpetual, a bad shape, an impossible date (`31FEB25`) and an expiry that
 * is not 08:00 UTC by construction (the name carries a date only, so the hour is fixed here).
 * @returns {{name: string, underlying: string, expiryMs: number, quarterly: boolean}}
 */
function parseContractName(name) {
    const m = NAME_PATTERN.exec(String(name));
    if (!m || (m[2].length === 2 && m[2][0] === '0')) throw new Error(`dated contract name must look like BTC-26DEC25, got ${JSON.stringify(name)}`);
    const [day, month, year] = [Number(m[2]), MONTHS.indexOf(m[3]), 2000 + Number(m[4])];
    const expiryMs = Date.UTC(year, month, day, EXPIRY_HOUR_UTC);
    if (new Date(expiryMs).getUTCDate() !== day) {
        throw new Error(`dated contract name ${name} is not a real date`);
    }
    return {name: String(name), underlying: m[1], expiryMs, quarterly: lastFriday(year, month) === expiryMs &&
        QUARTER_MONTHS.includes(month)};
}

/** The spec of a dated BTC contract, in the shape of instruments.js (camelCase) plus `expiryMs`. Frozen. */
function datedSpec(name) {
    const c = parseContractName(name);
    if (c.underlying !== BTC_DATED.underlying) {
        throw new Error(`dated contract ${name}: only ${BTC_DATED.underlying} contracts have a known spec`);
    }
    return Object.freeze({
        name: c.name, kind: 'future', inverse: true, tickSize: BTC_DATED.tickSize,
        contractSize: BTC_DATED.contractSize, baseCurrency: 'BTC', quoteCurrency: 'USD', settlementCurrency: 'BTC',
        makerFee: BTC_DATED.makerFee, takerFee: BTC_DATED.takerFee, expiryMs: c.expiryMs,
    });
}

/** Days from `timeMs` to the contract's expiry (negative after it). */
function daysToExpiry(name, timeMs) {
    return (parseContractName(name).expiryMs - finite(timeMs, 'timeMs')) / DAY_MS;
}

/**
 * Refuse a contract that is inside its last `rollDays` days, or expired. Returns the contract when it may be traded.
 * @throws {ExpiryError} code CONTRACT_EXPIRED or CONTRACT_EXPIRING
 */
function assertTradable(name, timeMs, rollDays = ROLL_DAYS) {
    finite(rollDays, 'rollDays');
    const left = daysToExpiry(name, timeMs);
    if (left <= 0) {
        throw new ExpiryError(`${name} expired at ${new Date(timeMs + left * DAY_MS).toISOString()}`,
            'CONTRACT_EXPIRED');
    }
    if (left <= rollDays) {
        throw new ExpiryError(`${name} is inside its last ${rollDays} days (${left.toFixed(2)} days to expiry) ` +
            'and is not traded', 'CONTRACT_EXPIRING');
    }
    return parseContractName(name);
}

/** The contract to hold at `timeMs`: the nearest quarterly that is not inside its last `rollDays` days. */
function heldContract(timeMs, rollDays = ROLL_DAYS) {
    finite(timeMs, 'timeMs');
    finite(rollDays, 'rollDays');
    const horizon = timeMs + (rollDays + 366) * DAY_MS;
    const next = quarterlyExpiries(timeMs, horizon).find((e) => e - rollDays * DAY_MS > timeMs);
    return contractName(next);
}

/**
 * The rolls between `fromMs` and `toMs` (both inclusive): one per quarterly whose roll time (expiry minus
 * `rollDays`) falls in the range, with the contract rolled out of and into.
 * @returns {Array<{timeMs: number, from: string, to: string}>}
 */
function rollSchedule(fromMs, toMs, rollDays = ROLL_DAYS) {
    [finite(fromMs, 'fromMs'), finite(toMs, 'toMs'), finite(rollDays, 'rollDays')];
    const expiries = quarterlyExpiries(fromMs, toMs + (rollDays + 100) * DAY_MS);
    const rolls = [];
    for (let i = 0; i < expiries.length - 1; i++) {
        const timeMs = expiries[i] - rollDays * DAY_MS;
        if (timeMs >= fromMs && timeMs <= toMs) {
            rolls.push({timeMs, from: contractName(expiries[i]), to: contractName(expiries[i + 1])});
        }
    }
    return rolls;
}

/** Cost in BTC of trading `amountUsd` at `price` when the fill is `slip` USD worse than the price. Inverse form. */
function slippageBtc(side, amountUsd, price, slip) {
    return side === 'buy' ? amountUsd * (1 / price - 1 / (price + slip)) : amountUsd * (1 / (price - slip) - 1 / price);
}

/**
 * The cost of one roll: the old position closed on the old contract and the same size opened on the new one, both
 * legs as taker orders that slip `slippageTicks` ticks against the trader. Inverse contracts, BTC.
 * @param {{size: number, oldPrice: number, newPrice: number, slippageTicks?: number, takerFee?: number,
 *          tickSize?: number}} p  `size` is signed USD (long positive)
 * @returns {{legs: Array<Object>, fee: number, slippage: number, cost: number, gap: number, currency: string}}
 *          `gap` is oldPrice - newPrice in USD: the basis the adjusted series removes. It is not in `cost`.
 */
function rollCost({size, oldPrice, newPrice, slippageTicks = 2, takerFee = BTC_DATED.takerFee,
    tickSize = BTC_DATED.tickSize}) {
    if (!(Number.isFinite(size) && size !== 0)) throw new Error('rollCost: size must be a non-zero number');
    if (!(Number.isFinite(oldPrice) && Number.isFinite(newPrice) && oldPrice > 0 && newPrice > 0)) throw new Error('rollCost: both prices must be above 0');
    const amount = Math.abs(size);
    const slip = slippageTicks * tickSize;
    const closeSide = size > 0 ? 'sell' : 'buy';
    const openSide = size > 0 ? 'buy' : 'sell';
    const legs = [['close', closeSide, oldPrice], ['open', openSide, newPrice]].map(([role, side, price]) => ({
        role, side, price, amount, fee: takerFee * amount / price, slippage: slippageBtc(side, amount, price, slip),
    }));
    const fee = legs[0].fee + legs[1].fee;
    const slippage = legs[0].slippage + legs[1].slippage;
    return {legs, fee, slippage, cost: fee + slippage, gap: oldPrice - newPrice, currency: 'BTC'};
}

module.exports = {ROLL_DAYS, EXPIRY_HOUR_UTC, BTC_DATED, ExpiryError, lastFriday, quarterlyExpiries, contractName,
    parseContractName, datedSpec, daysToExpiry, assertTradable, heldContract, rollSchedule, rollCost};
