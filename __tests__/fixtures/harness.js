/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Shared set-up for the TradingLogic characterisation tests: the real TradingLogic class driven
// through the in-memory fake connector, with Jest fake timers so Date.now() is fixed at NOW.

const TradingLogic = require('../../src/tradinglogic');
const FakeDataConnector = require('../../__mocks__/fakeDataConnector');
const {NOW, toBarMap} = require('./candles');

const HTF = 15;
const ITF = 5;
const LTF = 1;
const INSTRUMENT = 'BTC-PERPETUAL';

/** Fix Date.now() at NOW. Promises, nextTick and setImmediate stay real. */
function useFixedClock() {
    jest.useFakeTimers({now: NOW, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask']});
}

/** TradingLogic options for the pre-T22 curve, trend and decision-table rules, allowed in a backtest only. */
const LEGACY_RULES = Object.freeze({backtest: true, params: Object.freeze({contextRules: 'legacy'})});
// The pre-T19 zone detection (backtest comparison only, so the engine is built as a backtest)
const LEGACY_ZONES = Object.freeze({backtest: true, params: Object.freeze({zoneDetection: 'legacy'})});

// The pre-T21 odds-enhancer scoring (backtest comparison only, so the engine is built as a backtest)
const LEGACY_SCORING = Object.freeze({backtest: true, params: Object.freeze({scoringRules: 'legacy'})});

/**
 * Spec exit parameters that keep a bracket on the zone lines (T23): target at the opposing zone, no stop buffer. For
 * tests of zone, trade-selection and backtest machinery written before T23, so their prices keep their meaning. The
 * T23 rules themselves are tested in engine.exits.unit.test.js.
 */
const ZONE_LINE_EXITS = Object.freeze({exitPlan: 'zone_target', stopBufferTicks: 0, stopBufferAtr: 0});

/**
 * Build a TradingLogic on the fake connector.
 * @param {Object} [options]
 * @param {Object} [options.bars]       timeframe -> array of bars, loaded into barMap
 * @param {number} [options.price]      current price for every timeframe
 * @param {Object} [options.connector]  options passed to FakeDataConnector
 * @param {Object} [options.logic]      options passed to TradingLogic (for example `LEGACY_RULES`, or params,
 *                                      backtest, instrumentSpec)
 */
function makeLogic(options = {}) {
    const connector = new FakeDataConnector(options.connector || {});
    const tl = new TradingLogic(connector, false, options.logic);
    tl.HTF = HTF;
    tl.ITF = ITF;
    tl.LTF = LTF;
    tl.insturmentTimeframeMap = new Map([[HTF, INSTRUMENT], [ITF, INSTRUMENT], [LTF, INSTRUMENT]]);
    const bars = options.bars || {};
    for (const tf of Object.keys(bars)) {
        tl.barMap.set(Number(tf), toBarMap(bars[tf]));
    }
    if (options.price !== undefined) {
        connector.setPrice(INSTRUMENT, options.price);
    }
    return {tl, connector};
}

module.exports = {HTF, ITF, LTF, INSTRUMENT, LEGACY_RULES, LEGACY_ZONES, LEGACY_SCORING, ZONE_LINE_EXITS,
    useFixedClock, makeLogic};
