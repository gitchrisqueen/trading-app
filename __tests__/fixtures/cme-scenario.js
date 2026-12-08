/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// CME futures fixtures for the run tests (issue #458): a small synthetic ES dataset written by the converter's own
// writer (futuresdata.writeDataset), so the run reads it the way it reads a real fetch. Synthetic prices only; no
// real CME data and no network.
//
// Two contracts of the held cycle, ESZ3 and ESH4 (and ESU3, listed but expired before the range, so never read).
// Every weekday that the calendar table does not list as a holiday has one boring bar at 15:59 CT for each contract,
// so the calendar reconciles. ESH4's volume passes ESZ3's on 2023-12-06, so the run rolls at the next session's open
// (2023-12-06 17:00 CT). The old contract's reference close is 100 and the new one's 102.5: a gap of -2.5 (ten ticks).
// The scenario of backtest-scenario.js then trades on ESH4 at its prices plus 2.5, so the engine's (adjusted) prices
// are exactly the scenario's and the broker's are 2.5 higher.

const {writeDataset} = require('../../src/backtest/futuresdata');
const {expectedDayTable} = require('../../src/backtest/cmecalendar');
const {ctToUtc, isoDate} = require('../../src/backtest/cmesessions');
const {warmupStart} = require('../../src/backtest/runner');
const HistoricalDataConnector = require('../../src/backtest/historicalconnector');
const {scenario, TIMEFRAMES} = require('./backtest-scenario');

const DAY = 86400000;
const BASIS = 2.5;
const ROLL_DECISION = '2023-12-06';
const EXPIRY = {ESU3: Date.UTC(2023, 8, 15, 13, 30), ESZ3: Date.UTC(2023, 11, 15, 14, 30),
    ESH4: Date.UTC(2024, 2, 15, 13, 30), ESF4: Date.UTC(2024, 0, 19, 14, 30), NQH4: Date.UTC(2024, 2, 15, 13, 30)};
// ESF4 is outside the held cycle and NQH4 another root: listed in definitions.csv, never read
const IDS = {ESU3: '101', ESZ3: '102', ESH4: '103', ESF4: '104', NQH4: '105'};

const row = (b) => `${b.time},${b.open},${b.high},${b.low},${b.close},${b.volume}`;

/** One boring bar at 15:59 CT of a trade date. */
function closeBar(date, price, volume) {
    const ms = Date.parse(`${date}T00:00:00Z`);
    const d = new Date(ms);
    return {time: ctToUtc(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 15 * 60 + 59), open: price,
        high: price + 1, low: price - 1, close: price, volume};
}

/**
 * Write the dataset into `outDir` (must not exist or be empty) and return what a test needs. `skipDates` leaves
 * those trade dates without a bar (a data gap). `start` (epoch ms) starts the bars earlier than 5 days before the
 * scenario's warm-up; from before 2023-09-06 ESU3 is held first and rolls into ESZ3 by volume on that date, at the
 * same price (a gap of 0). `closeDates` adds the boring 15:59 CT bar of ESH4 on those trade dates after the scenario
 * (the scenario's own trade date, 2024-01-10, then has its close, so a window can hold that day's daily point).
 * @returns {{dataset: string, scenario: Object, from: string, to: string, need: number}}
 */
function writeCmeScenario(outDir, {timeframes = TIMEFRAMES, skipDates = [], start, closeDates = []} = {}) {
    const s = scenario();
    const need = warmupStart(s.replayFrom, timeframes, HistoricalDataConnector.VENUES.cme);
    const holidays = new Set(expectedDayTable(2023, 2024).filter((e) => e.kind === 'holiday').map((e) => e.date));
    const bars = {ESU3: [], ESZ3: [], ESH4: []};
    const first = start === undefined ? need - 5 * DAY : start;
    // From the start to the trade date before the scenario's
    for (let ms = Date.UTC(2023, 0, 1) + Math.floor((first - Date.UTC(2023, 0, 1)) / DAY) * DAY;
        ms < Date.UTC(2024, 0, 10); ms += DAY) {
        const date = isoDate(ms);
        const dow = new Date(ms).getUTCDay();
        if (dow === 0 || dow === 6 || holidays.has(date) || skipDates.includes(date)) continue;
        if (date < '2023-09-15') bars.ESU3.push(closeBar(date, 100, date >= '2023-09-06' ? 5 : 15));
        if (date < '2023-12-15') bars.ESZ3.push(closeBar(date, 100, 10));
        bars.ESH4.push(closeBar(date, 100 + BASIS, date >= ROLL_DECISION ? 20 : 1));
    }
    for (const b of s.bars) bars.ESH4.push(Object.assign({}, b, {open: b.open + BASIS, high: b.high + BASIS,
        low: b.low + BASIS, close: b.close + BASIS}));
    for (const date of closeDates) bars.ESH4.push(closeBar(date, 100 + BASIS, 20));
    const defs = new Map(Object.keys(IDS).map((symbol) => [IDS[symbol], {symbol, instrumentId: IDS[symbol],
        root: symbol.slice(0, 2), expirationMs: EXPIRY[symbol], tickSize: '0.25',
        pointValue: symbol.startsWith('NQ') ? '20' : '50', unitOfMeasure: 'IPNT',
        currency: 'USD'}]));
    const store = new Map(Object.entries(bars).filter(([, list]) => list.length).map(([symbol, list]) => [symbol,
        {rows: list.map(row),
        fromMs: list[0].time, toMs: list[list.length - 1].time}]));
    writeDataset({outDir, defs, bars: store, settlements: [], source: 'synthetic fixture (tests only)'});
    return {dataset: outDir, scenario: s, need, from: new Date(s.replayFrom).toISOString(),
        to: new Date(s.end).toISOString()};
}

module.exports = {BASIS, writeCmeScenario};
