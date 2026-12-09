/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// A synthetic CME ES dataset across the futures holdout boundary (2025-12-01 00:00 UTC), for the holdout command's
// tests (issue #441). Synthetic prices only; no real CME data and no network. One contract of the held cycle, ESH6,
// has one boring bar at 15:59 CT on every weekday the calendar table does not list as a holiday, from before the
// engine's warm-up to 2025-12-01, so the calendar reconciles. Then the trade of backtest-scenario.js is played from
// 2025-12-02 00:00 UTC (Monday 18:00 CT), after the boundary: its warm-up path, then the replay, in which the engine
// buys at 101 and exits at the 107 target. The test window is the scenario's replay (a test seam of the command).

const {writeDataset} = require('../../src/backtest/futuresdata');
const {writeSyntheticOverlay} = require('./calendar-overlay');
const {expectedDayTable} = require('../../src/backtest/cmecalendar');
const {ctToUtc, isoDate} = require('../../src/backtest/cmesessions');
const {warmupStart} = require('../../src/backtest/runner');
const HistoricalDataConnector = require('../../src/backtest/historicalconnector');
const {PathBuilder, TIMEFRAMES} = require('./backtest-scenario');

const DAY = 86400000;
const START = Date.UTC(2025, 11, 2);

/** The path of backtest-scenario.js `scenario()`, from `start`. */
function scenarioFrom(start) {
    const p = new PathBuilder(start);
    p.ramp(130, 15);
    p.ramp(134, 5).ramp(126, 5).ramp(131, 5);
    p.ramp(135, 5).ramp(127, 5).ramp(130, 5);
    p.ramp(80, 15);
    p.ramp(84, 5).ramp(76, 5).ramp(81, 5);
    p.ramp(85, 5).ramp(77, 5).ramp(80, 5);
    p.ramp(95, 15).ramp(90, 10).ramp(102, 15).ramp(97, 10).ramp(106, 13);
    p.base(2, 107, 108);
    p.ramp(100, 6);
    p.base(2, 100, 101);
    p.ramp(103, 3);
    const replayFrom = p.t;
    p.ramp(102, 2).ramp(100.5, 2).ramp(108, 1);
    return {bars: p.bars, replayFrom, end: p.t};
}

function closeBar(date, price) {
    const d = new Date(Date.parse(`${date}T00:00:00Z`));
    return {time: ctToUtc(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 15 * 60 + 59), open: price,
        high: price + 1, low: price - 1, close: price, volume: 10};
}

/**
 * Write the dataset into `outDir` and return the window to replay and the dataset folder. `extraBars` (epoch ms) adds
 * one boring bar at 100 at each of those minutes, wherever it falls (issue #593: a minute that belongs to no session);
 * the default is none, and then nothing else changes.
 * @returns {{dataset: string, window: {from: number, to: number}, scenario: Object}}
 */
function writeHoldoutScenario(outDir, {timeframes = TIMEFRAMES, extraBars = []} = {}) {
    const s = scenarioFrom(START);
    const need = warmupStart(s.replayFrom, timeframes, HistoricalDataConnector.VENUES.cme);
    const holidays = new Set(expectedDayTable(2025, 2026).filter((e) => e.kind === 'holiday').map((e) => e.date));
    const bars = [];
    for (let ms = Math.floor((need - 5 * DAY) / DAY) * DAY; ms < START; ms += DAY) {
        const date = isoDate(ms);
        const dow = new Date(ms).getUTCDay();
        if (dow === 0 || dow === 6 || holidays.has(date)) continue;
        bars.push(closeBar(date, 100));
    }
    bars.push(...s.bars);
    if (extraBars.length) {
        for (const time of extraBars) bars.push({time, open: 100, high: 101, low: 99, close: 100, volume: 1});
        bars.sort((a, b) => a.time - b.time);
    }
    const defs = new Map([['201', {symbol: 'ESH6', instrumentId: '201', root: 'ES',
        expirationMs: Date.UTC(2026, 2, 20, 13, 30), tickSize: '0.25', pointValue: '50', unitOfMeasure: 'IPNT',
        currency: 'USD'}]]);
    const row = (b) => `${b.time},${b.open},${b.high},${b.low},${b.close},${b.volume}`;
    const store = new Map([['ESH6', {rows: bars.map(row), fromMs: bars[0].time, toMs: bars[bars.length - 1].time}]]);
    writeDataset({outDir, defs, bars: store, settlements: [], source: 'synthetic fixture (tests only)'});
    writeSyntheticOverlay(outDir);
    return {dataset: outDir, window: {from: s.replayFrom, to: s.end}, scenario: s};
}

module.exports = {writeHoldoutScenario, scenarioFrom, START};
