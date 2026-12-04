/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// The market setup (task T25): which instrument the engine reads and trades, and which three timeframes (HTF, ITF,
// LTF) it uses. One definition: TradingLogic, the backtest runner and the backtest command all read it from here.
//
// 'spec' (the default): one instrument for zones and orders (decision D1) and the Daily Income Trader set as the
// default (decision D3). 'legacy': the setup before T25, kept for backtest comparison only: zones from the
// instrument, orders to the most liquid dated future, and the Daily / 180 / 60 set. A live start-up refuses it.
//
// A timeframe is a number of minutes (60) or a Deribit resolution string ('1D', '1W', '1M').

const MARKET_SETUPS = Object.freeze(['spec', 'legacy']);

const MINUTE = 1;
const DAY = 24 * 60 * MINUTE;
const WEEK = 7 * DAY;
const MONTH = 30 * DAY; // nominal; a month bar is a calendar month (issue #155), 28 to 31 days

/**
 * How many days of history init() loads for each timeframe role. The rule of thumb is enough bars for several zones
 * on each role. The daily and hourly values are the ones the engine used before T25 (3 months, 31 days, 3 days).
 * The weekly and monthly values are research defaults, untested in a run (issue #155): 52 weeks and 24 months of HTF
 * bars.
 */
const HISTORY_DAYS_DEFAULT = Object.freeze({HTF: 93, ITF: 31, LTF: 3});

/** Timeframe presets (spec section 2). `weekly` takes its LTF from the `weeklyLtfMinutes` parameter. */
const TIMEFRAME_PRESETS = Object.freeze({
    daily: Object.freeze({HTF: '1D', ITF: 60, LTF: 15, historyDays: HISTORY_DAYS_DEFAULT}),
    hourly: Object.freeze({HTF: 60, ITF: 15, LTF: 5, historyDays: HISTORY_DAYS_DEFAULT}),
    weekly: Object.freeze({HTF: '1W', ITF: '1D', LTF: 240,
        historyDays: Object.freeze({HTF: 364, ITF: 93, LTF: 31})}),
    monthly: Object.freeze({HTF: '1M', ITF: '1W', LTF: '1D',
        historyDays: Object.freeze({HTF: 730, ITF: 364, LTF: 93})}),
});

/** The sets before T25 (`marketSetup: 'legacy'`): its Daily set is 1D / 180 / 60. Weekly and monthly did not exist. */
const LEGACY_TIMEFRAME_PRESETS = Object.freeze({
    intraday: Object.freeze({HTF: 30, ITF: 5, LTF: 1}),
    hourly: Object.freeze({HTF: 60, ITF: 15, LTF: 5}),
    daily: Object.freeze({HTF: '1D', ITF: 180, LTF: 60}),
});

/** Deribit's chart resolutions in minutes (get_tradingview_chart_data), with 1D as 1440. It has no 240 and no 1W. */
const DERIBIT_MINUTES = Object.freeze([1, 3, 5, 10, 15, 30, 60, 120, 180, 360, 720, DAY]);

const ROLES = Object.freeze(['HTF', 'ITF', 'LTF']);

/**
 * Minutes in a timeframe value: minutes (15, '15'), hours ('1H'), days ('1D'), weeks ('1W') or months ('1M', nominal).
 * @returns {number} NaN when the value is not a timeframe
 */
function timeframeMinutes(timeframe) {
    const m = /^(\d+)([HDWM]?)$/.exec(String(timeframe).trim().toUpperCase());
    if (!m || Number(m[1]) <= 0) {
        return NaN;
    }
    const unit = {'': MINUTE, H: 60, D: DAY, W: WEEK, M: MONTH}[m[2]];
    return Number(m[1]) * unit;
}

/**
 * Why a timeframe cannot be supplied, or null when it can. Live, Deribit's history and chart subscription must offer
 * the resolution. In a backtest the aggregator builds any whole number of minutes up to one day from 1-minute bars.
 * Above one day only one week ('1W') and one calendar month ('1M') are supplied (issue #155): the aggregator builds
 * them, and the Deribit connector builds them from its daily bars.
 * @param {number|string} timeframe
 * @param {boolean} isBacktest
 * @returns {string|null}
 */
function supplyProblem(timeframe, isBacktest) {
    const minutes = timeframeMinutes(timeframe);
    if (!Number.isFinite(minutes)) {
        return `timeframe ${JSON.stringify(timeframe)} is not minutes or a number followed by H, D, W or M`;
    }
    if (minutes > DAY) {
        if (/^1[WM]$/.test(String(timeframe).trim().toUpperCase())) {
            return null;
        }
        return `${timeframe} bars are not supplied: above one day only 1W and 1M are built (from Deribit's 1D bars ` +
            'live, by the aggregator in a backtest)';
    }
    if (!isBacktest && !DERIBIT_MINUTES.includes(minutes)) {
        return `Deribit has no ${timeframe} resolution (it offers ${DERIBIT_MINUTES.join(', ')} minutes) and the ` +
            'connector does not build it from smaller bars yet';
    }
    return null;
}

/**
 * The three timeframes a parameters object names, not yet checked for supply.
 * `timeframePreset` is a preset name (see TIMEFRAME_PRESETS; 'legacy' setup: LEGACY_TIMEFRAME_PRESETS) or a custom
 * `{HTF, ITF, LTF}` object.
 * @param {Object} params
 * @returns {{HTF: (number|string), ITF: (number|string), LTF: (number|string)}}
 * @throws {Error} on an unknown preset, a triple that is incomplete, or one that is not HTF > ITF > LTF
 */
function resolveTimeframes(params) {
    const legacy = params.marketSetup === 'legacy';
    const presets = legacy ? LEGACY_TIMEFRAME_PRESETS : TIMEFRAME_PRESETS;
    const named = params.timeframePreset;
    let triple = typeof named === 'string' ? presets[named] : named;
    if (!triple || typeof triple !== 'object' || ROLES.some(r => triple[r] === undefined)) {
        throw new Error(`Unknown timeframePreset ${JSON.stringify(named)}: use ${Object.keys(presets).join(', ')} ` +
            'or {HTF, ITF, LTF}');
    }
    triple = {HTF: triple.HTF, ITF: triple.ITF, LTF: triple.LTF};
    if (!legacy && named === 'weekly') {
        if (![240, 60].includes(params.weeklyLtfMinutes)) {
            throw new Error(`weeklyLtfMinutes must be 240 or 60; got ${params.weeklyLtfMinutes}`);
        }
        triple.LTF = params.weeklyLtfMinutes;
    }
    const minutes = ROLES.map(r => timeframeMinutes(triple[r]));
    if (minutes.some(m => !Number.isFinite(m))) {
        throw new Error(`Timeframes must be minutes or a number followed by H, D, W or M; got ` +
            `${JSON.stringify(triple)}`);
    }
    if (!(minutes[0] > minutes[1] && minutes[1] > minutes[2])) {
        throw new Error(`Timeframes must satisfy HTF > ITF > LTF; got ${JSON.stringify(triple)}`);
    }
    return triple;
}

/**
 * Refuse a timeframe set that cannot be supplied. Names the first role that fails and why.
 * @param {{HTF, ITF, LTF}} timeframes
 * @param {boolean} isBacktest
 * @throws {Error}
 */
function assertTimeframesSupplied(timeframes, isBacktest) {
    for (const role of ROLES) {
        const problem = supplyProblem(timeframes[role], isBacktest);
        if (problem) {
            throw new Error(`Timeframe set ${JSON.stringify(timeframes)} cannot start: ${role}: ${problem}`);
        }
    }
}

/**
 * Days of history init() loads per role. A set equal to a named preset (the weekly one with either LTF) uses that
 * preset's windows; any other set (a custom triple) uses `fallbackDays`.
 * @param {{HTF, ITF, LTF}} timeframes
 * @param {{HTF: number, ITF: number, LTF: number}} [fallbackDays]
 * @returns {{HTF: number, ITF: number, LTF: number}}
 */
function historyDaysFor(timeframes, fallbackDays = HISTORY_DAYS_DEFAULT) {
    const same = (preset) => ROLES.every(r => timeframeMinutes(preset[r]) === timeframeMinutes(timeframes[r]));
    // The weekly preset with `weeklyLtfMinutes: 60` is still the weekly preset (issue #155)
    const presets = Object.values(TIMEFRAME_PRESETS).concat([Object.assign({}, TIMEFRAME_PRESETS.weekly, {LTF: 60})]);
    const match = presets.find(same);
    return match ? match.historyDays : fallbackDays;
}

/**
 * Refuse a market setup that is unknown, 'legacy' outside a backtest, has no instrument, or names timeframes that
 * cannot be supplied. Called at construction and at the live start-up (`init`), so a bot cannot start on a setup that
 * would silently approximate. Whether the connector lists the instrument is checked in `assertInstrumentListed`.
 * @param {Object} params
 * @param {boolean} isBacktest
 * @returns {{HTF, ITF, LTF}} the resolved timeframes
 * @throws {Error}
 */
function assertMarketSetup(params, isBacktest) {
    if (!MARKET_SETUPS.includes(params.marketSetup)) {
        throw new Error(`marketSetup must be one of ${MARKET_SETUPS.join(', ')}; got ${params.marketSetup}`);
    }
    if (params.marketSetup === 'legacy' && !isBacktest) {
        throw new Error("marketSetup 'legacy' is for backtest comparison only: refused outside a backtest");
    }
    if (typeof params.instrument !== 'string' || params.instrument === '') {
        throw new Error('instrument must be the name of an instrument, for example BTC-PERPETUAL');
    }
    const timeframes = resolveTimeframes(params);
    assertTimeframesSupplied(timeframes, isBacktest);
    return timeframes;
}

/**
 * Refuse an instrument the connector does not list.
 * @param {Map<string, Object>} listed - what the connector's `getInstruments()` returned
 * @param {string} instrument
 * @throws {Error}
 */
function assertInstrumentListed(listed, instrument) {
    if (!listed || typeof listed.has !== 'function' || !listed.has(instrument)) {
        const names = listed && typeof listed.keys === 'function' ? [...listed.keys()] : [];
        throw new Error(`Instrument ${instrument} is not listed by the connector (it lists ` +
            `${names.length ? names.join(', ') : 'none'}); refusing to start`);
    }
}

module.exports = {
    MARKET_SETUPS, TIMEFRAME_PRESETS, LEGACY_TIMEFRAME_PRESETS, HISTORY_DAYS_DEFAULT, DERIBIT_MINUTES,
    timeframeMinutes, supplyProblem, resolveTimeframes, assertTimeframesSupplied, historyDaysFor,
    assertMarketSetup, assertInstrumentListed,
};
