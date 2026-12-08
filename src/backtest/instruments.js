/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Instrument specs for the simulated broker.
 *
 * `loadInstrumentSpec(file)` reads the `instrument.json` that scripts/data/fetch-deribit-history.js writes
 * (docs/data.md) and returns a frozen spec. Every field the broker needs must be present and valid: there are
 * no defaults for tick size, contract size, contract type, settlement currency or fees. A missing or malformed
 * file is an error that names the file and the field.
 *
 * Spec shape (camelCase): {name, kind, inverse, tickSize, contractSize, baseCurrency, quoteCurrency,
 * settlementCurrency, makerFee, takerFee}. Rules, see docs/backtest-simbroker.md:
 *   - kind is 'future' and the name ends in -PERPETUAL, or in -DATED for the continuous dated-futures series of
 *     datedrun.js (a single dated contract, options and spot are not simulated);
 *   - inverse is a boolean. An inverse contract is sized in USD and settles in its base currency
 *     (ETH-PERPETUAL: ETH). A linear contract is sized in base units and settles in its quote currency
 *     (SOL_USDC-PERPETUAL: USDC).
 */

const fs = require('fs');

const KINDS = Object.freeze(['future']);
const CURRENCY = /^[A-Z][A-Z0-9]{1,9}$/;

function fail(source, message) {
    throw new Error(`instrument spec ${source}: ${message}`);
}

function positive(source, field, value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || !(value > 0)) {
        fail(source, `${field} must be a finite number > 0, got ${JSON.stringify(value)}`);
    }
    return value;
}

function fee(source, field, value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value >= 1) {
        fail(source, `${field} must be a fraction of notional in [0, 1), got ${JSON.stringify(value)}`);
    }
    return value;
}

function currency(source, field, value) {
    if (typeof value !== 'string' || !CURRENCY.test(value)) {
        fail(source, `${field} must be an upper-case currency code such as BTC, ETH or USDC, got ` +
            JSON.stringify(value));
    }
    return value;
}

/**
 * Validate a spec object in the broker's camelCase shape and return a frozen copy.
 * @param {Object} spec
 * @param {string} [source]  Label used in error messages (the file path, or 'object')
 */
function validateSpec(spec, source = 'object') {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
        fail(source, 'must be an object');
    }
    // `-DATED` is the continuous series of Deribit dated futures that src/backtest/datedrun.js replays (one logical
    // instrument; each dated contract by itself is still refused)
    if (typeof spec.name !== 'string' || !/^[A-Za-z0-9_]+-(PERPETUAL|DATED)$/.test(spec.name)) {
        fail(source, `name must be a perpetual such as ETH-PERPETUAL, got ${JSON.stringify(spec.name)}`);
    }
    if (!KINDS.includes(spec.kind)) {
        fail(source, `kind must be one of ${KINDS.join(', ')}, got ${JSON.stringify(spec.kind)}`);
    }
    if (typeof spec.inverse !== 'boolean') {
        fail(source, `inverse must be true or false, got ${JSON.stringify(spec.inverse)}`);
    }
    const out = {
        name: spec.name,
        kind: spec.kind,
        inverse: spec.inverse,
        tickSize: positive(source, 'tickSize', spec.tickSize),
        contractSize: positive(source, 'contractSize', spec.contractSize),
        baseCurrency: currency(source, 'baseCurrency', spec.baseCurrency),
        quoteCurrency: currency(source, 'quoteCurrency', spec.quoteCurrency),
        settlementCurrency: currency(source, 'settlementCurrency', spec.settlementCurrency),
        makerFee: fee(source, 'makerFee', spec.makerFee),
        takerFee: fee(source, 'takerFee', spec.takerFee),
    };
    const expected = out.inverse ? out.baseCurrency : out.quoteCurrency;
    if (out.settlementCurrency !== expected) {
        fail(source, `${out.inverse ? 'an inverse' : 'a linear'} contract settles in its ` +
            `${out.inverse ? 'base' : 'quote'} currency ${expected}, got settlementCurrency ` +
            out.settlementCurrency);
    }
    return Object.freeze(out);
}

/** Map the parsed fetcher `instrument.json` (snake_case) to the spec shape and validate it. */
function specFromInstrumentJson(info, source = 'object') {
    if (!info || typeof info !== 'object' || Array.isArray(info)) {
        fail(source, 'must be a JSON object');
    }
    return validateSpec({
        name: info.instrument_name,
        kind: info.kind,
        inverse: info.inverse,
        tickSize: info.tick_size,
        contractSize: info.contract_size,
        baseCurrency: info.base_currency,
        quoteCurrency: info.quote_currency,
        settlementCurrency: info.settlement_currency,
        makerFee: info.maker_commission,
        takerFee: info.taker_commission,
    }, source);
}

/** Read and validate an `instrument.json` file. */
function loadInstrumentSpec(file) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (e) {
        throw new Error(`instrument spec ${file}: cannot read file (${e.code || e.message})`);
    }
    let info;
    try {
        info = JSON.parse(text);
    } catch (e) {
        throw new Error(`instrument spec ${file}: not valid JSON (${e.message})`);
    }
    return specFromInstrumentJson(info, file);
}

module.exports = {loadInstrumentSpec, specFromInstrumentJson, validateSpec, KINDS};
