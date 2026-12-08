/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Contract facts the simulated broker needs for ES, NQ and GC (issue #424, docs/cme-sessions.md): tick size, point
 * value, and the per-contract fee table.
 *
 * The authority is the contract's `definition` record. `readContractFacts` reads the minimal shape this module needs
 * (below); `checkFacts` compares it with the specification values kept here and names every mismatch, so a run can
 * stop on one (docs/research/futures-session-model.md, "Tick check"). The specification values are CME's published
 * contract specifications (`SPEC_PAGES`, below). Issue #435 checked them against the definition records of the
 * research window (every row of an ES, NQ or GC contract that expired before 2025-12-01: tick size, point value,
 * unit, currency; method in docs/research/cme-calendar-check.md, result kept privately under the Databento
 * licence), and Databento's public worked example for its definition schema shows the same ES and GC tick values.
 * CME's own pages answered HTTP 403 and timed out on 2026-12-08, so `source` is the page to compare, not one that
 * was read. `verified` covers tick size, tick value and point value only. `rollAnchorVerified` (issue #499) is true
 * for ES and NQ, whose anchor rule (the third Friday) was checked against each expiration and last bar. It stays
 * false for gold: the first notice day (the anchor) is in no definition field and no CME page could be read, so it
 * is checked only against its own rule and a secondary source that states the same rule.
 */
'use strict';

const SYMBOL_PATTERN = /^(ES|NQ|GC)([FGHJKMNQUVXZ])(\d{4}|\d{1,2})$/;
const MONTH_CODES = Object.freeze({F: 1, G: 2, H: 3, J: 4, K: 5, M: 6, N: 7, Q: 8, U: 9, V: 10, X: 11, Z: 12});

const SPEC_PAGES = Object.freeze({
    ES: 'https://www.cmegroup.com/markets/equities/sp/e-mini-sandp500.contractSpecs.html',
    NQ: 'https://www.cmegroup.com/markets/equities/nasdaq/nasdaq-100.contractSpecs.html',
    GC: 'https://www.cmegroup.com/markets/metals/precious/gold.contractSpecs.html',
});

/**
 * Specification values by root. `rollAnchor` says which date the "last N trading days" refusal counts back from:
 * the last trading day for the index futures, first notice day for gold (physically delivered; the rule is checked,
 * the CME date is not read: see the header). `maxMissingMinutes` is how many minutes of a day's RTH may lack a bar
 * before that day gives no prior close (issue #513). Rule: the smallest value that keeps 95% of the research
 * window's full-calendar days, with 15 minutes as the ceiling (method in docs/research/cme-calendar-check.md; the
 * counts are kept privately under the Databento licence). It is 0 for every root. GC has no gap setups (P14); its
 * value is recorded for the freeze text.
 */
const PRODUCTS = Object.freeze({
    ES: Object.freeze({root: 'ES', name: 'E-mini S&P 500', tickSize: 0.25, tickValue: 12.5, pointValue: 50,
        rollAnchor: 'lastTradeDate', verified: true, rollAnchorVerified: true, maxMissingMinutes: 0,
        source: SPEC_PAGES.ES}),
    NQ: Object.freeze({root: 'NQ', name: 'E-mini Nasdaq-100', tickSize: 0.25, tickValue: 5, pointValue: 20,
        rollAnchor: 'lastTradeDate', verified: true, rollAnchorVerified: true, maxMissingMinutes: 0,
        source: SPEC_PAGES.NQ}),
    GC: Object.freeze({root: 'GC', name: 'Gold (100 troy ounces)', tickSize: 0.1, tickValue: 10, pointValue: 100,
        rollAnchor: 'firstNoticeDate', verified: true, rollAnchorVerified: false, maxMissingMinutes: 0,
        source: SPEC_PAGES.GC}),
});

const FEE_SOURCES = Object.freeze({
    schedule: 'https://www.discounttrading.com/commission-rates.html',
    corroboration: 'https://www.interactivebrokers.com/en/pricing/commissions-futures.php',
    cme: 'https://www.cmegroup.com/trading/fees.html',
});

/**
 * Fee table, USD per contract per side (issue #436). Each figure was read on 2026-12-08 from the public page in
 * `FEE_SOURCES.schedule` (a retail futures broker's commission table, standard-size contracts, no exchange
 * membership): `exchangeUsd` is the CME exchange fee (non-member), `nfaUsd` the NFA regulatory fee and `brokerUsd`
 * that broker's commission (its 0 to 2,999 contracts a month tier), which is the stated commission assumption, not a
 * quote from CME. `clearingUsd` is 0.40, the top of the 0.05 to 0.40 per side range that page lists for clearing,
 * which varies with the platform chosen: a deliberately high assumption so modelled costs are not a floor.
 * `usdPerSide` is the sum of the four. Not included: exchange market-data fees and any other platform fee. The
 * page's conditions: its
 * schedule is for accounts opened after 25 March 2026 and for self-directed online traders, and it says it was
 * believed current as of 10/09/2026. CME's own fee pages and schedule PDFs answered HTTP 403 to a plain request on
 * 2026-12-08, so the exchange fees come from this secondary source: `verified` stays false until someone compares
 * them with CME's schedule and NFA's fee page. A second broker's page (`FEE_SOURCES.corroboration`, read the same day
 * with a browser user agent; its worked example reads "1 ES Futures Contract = IBKR Execution Fee USD 0.85 + Exchange
 * Fee USD 1.38") agrees on the ES exchange fee; that page answers 403 to some clients. Fees change; the date read is
 * part of the record.
 */
function feeRow(exchangeUsd, nfaUsd, brokerUsd, clearingUsd) {
    return Object.freeze({exchangeUsd, nfaUsd, brokerUsd, clearingUsd,
        usdPerSide: Math.round((exchangeUsd + nfaUsd + brokerUsd + clearingUsd) * 1e6) / 1e6, verified: false,
        readOn: '2026-12-08', source: FEE_SOURCES.schedule});
}
const FEES = Object.freeze({ES: feeRow(1.38, 0.01, 0.49, 0.40), NQ: feeRow(1.38, 0.01, 0.49, 0.40),
    GC: feeRow(1.65, 0.01, 0.49, 0.40)});

class FactsError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'FactsError';
        this.code = code;
    }
}

/** Parse an outright futures symbol such as `ESH5` or `GCZ25`. The year text is kept as written. */
function parseSymbol(symbol) {
    const m = SYMBOL_PATTERN.exec(String(symbol));
    if (!m) throw new FactsError(`symbol must look like ESH5, got ${JSON.stringify(symbol)}`, 'BAD_SYMBOL');
    return {symbol: m[0], root: m[1], monthCode: m[2], month: MONTH_CODES[m[2]], yearText: m[3]};
}

/**
 * Read the facts the broker needs from a definition record, in the minimal shape this module asks of the data part
 * (#423): `{symbol, tickSize, tickValue}`, `tickValue` being the USD value of one tick. A value that is not a
 * positive finite number refuses. Point value is derived: `tickValue / tickSize`.
 * @returns {{symbol: string, root: string, tickSize: number, tickValue: number, pointValue: number}}
 */
function readContractFacts(definition) {
    const d = definition || {};
    const {root} = parseSymbol(d.symbol);
    for (const key of ['tickSize', 'tickValue']) {
        if (typeof d[key] !== 'number' || !Number.isFinite(d[key]) || d[key] <= 0) {
            throw new FactsError(`definition ${d.symbol}: ${key} must be a positive number, ` +
                `got ${JSON.stringify(d[key])}`, 'BAD_DEFINITION');
        }
    }
    return {symbol: d.symbol, root, tickSize: d.tickSize, tickValue: d.tickValue,
        pointValue: d.tickValue / d.tickSize};
}

/**
 * Compare a definition's facts with the specification values kept here.
 * @returns {{ok: boolean, mismatches: Array<{field: string, definition: number, specification: number}>}}
 */
function checkFacts(definition) {
    const facts = readContractFacts(definition);
    const spec = PRODUCTS[facts.root];
    const mismatches = [];
    for (const field of ['tickSize', 'tickValue', 'pointValue']) {
        if (Math.abs(facts[field] - spec[field]) > 1e-9 * Math.max(1, spec[field])) {
            mismatches.push({field, definition: facts[field], specification: spec[field]});
        }
    }
    return {ok: mismatches.length === 0, mismatches};
}

/** Like `checkFacts`, but a mismatch throws, because a run must not start on one. */
function assertFacts(definition) {
    const result = checkFacts(definition);
    if (!result.ok) {
        const text = result.mismatches.map((m) => `${m.field} ${m.definition} != ${m.specification}`).join(', ');
        throw new FactsError(`definition ${definition.symbol} disagrees with the specification: ${text}`, 'MISMATCH');
    }
    return readContractFacts(definition);
}

/** USD fee per contract per side for a root; refuses while the table holds no value. */
function perSideFee(root, table = FEES) {
    const fee = table[root];
    if (!fee) throw new FactsError(`no fee entry for ${JSON.stringify(root)}`, 'NO_FEE');
    if (fee.usdPerSide === null) {
        throw new FactsError(`fee for ${root} is not filled in: read it from ${fee.source}`, 'NO_FEE');
    }
    if (typeof fee.usdPerSide !== 'number' || !Number.isFinite(fee.usdPerSide) || fee.usdPerSide < 0) {
        throw new FactsError(`fee for ${root} must be a number of USD, 0 or more, got ` +
            `${JSON.stringify(fee.usdPerSide)}`, 'BAD_FEE');
    }
    return fee.usdPerSide;
}

module.exports = {PRODUCTS, FEES, FEE_SOURCES, SPEC_PAGES, FactsError, parseSymbol, readContractFacts, checkFacts,
    assertFacts, perSideFee};
