/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Dated-futures fixtures for the run tests (issue #410): the end-to-end scenario of backtest-scenario.js, five times
// its prices, written as the fetcher writes dated contracts (one folder per contract, 1-minute CSV files and a
// manifest). The older contract holds only the warm-up sentinel and the last minute before its roll; the newer one
// holds the scenario, shifted up by a basis that is NOT a whole number of ticks. The engine's prices (the adjusted
// series, cut to ticks) are then exactly five times the perpetual scenario's, and the broker's are 12.5 USD higher.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {CSV_HEADER} = require('../../src/backtest/barstore');
const {datedPlan, contractManifestPath} = require('../../src/backtest/dateddata');
const {warmupStart} = require('../../src/backtest/runner');
const {scenario, warmupSentinel, TIMEFRAMES} = require('./backtest-scenario');

const MINUTE = 60000;
const SCALE = 5;
// The old contract's close in the last minute before the roll, and the new one's: a gap of -13.7 USD, which the run
// cuts to -12.5 (five ticks of 2.5)
const OLD_REFERENCE = 500;
const NEW_REFERENCE = 513.7;
const TICK_OFFSET = -12.5;

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** Write one contract folder (`<root>/<name>/1/`): a CSV and a manifest, in the fetcher's layout. */
function writeContract(root, name, bars) {
    const manifestPath = contractManifestPath(root, name);
    fs.mkdirSync(path.dirname(manifestPath), {recursive: true});
    const csv = [CSV_HEADER].concat(bars.map(b => [b.time, b.open, b.high, b.low, b.close, b.volume].join(',')))
        .join('\n') + '\n';
    fs.writeFileSync(path.join(path.dirname(manifestPath), 'bars.csv'), csv);
    fs.writeFileSync(manifestPath, JSON.stringify({
        instrument: name, resolution: '1', first_bar_ms: bars[0].time,
        files: {'bars.csv': {rows: bars.length, sha256: sha256(csv), from_ms: bars[0].time,
            to_ms: bars[bars.length - 1].time}},
        summary: {gaps: 0},
    }));
    return manifestPath;
}

const scaled = (bar, shift = 0) => ({time: bar.time, open: bar.open * SCALE + shift, high: bar.high * SCALE + shift,
    low: bar.low * SCALE + shift, close: bar.close * SCALE + shift, volume: bar.volume});

/**
 * Write the two contracts a run of the scenario reads and return what a test needs.
 * @returns {{scenario: Object, plan: Object, loadFrom: number, rollMs: number, from: string, to: string,
 *   names: string[]}}
 */
function writeDatedScenario(root, {timeframes = TIMEFRAMES} = {}) {
    const s = scenario();
    const loadFrom = warmupStart(s.replayFrom, timeframes);
    const plan = datedPlan(loadFrom, s.end);
    if (plan.rolls.length !== 1) {
        throw new Error(`the fixture expects one roll in the warm-up, got ${plan.rolls.length}`);
    }
    const rollMs = plan.rolls[0].atMs;
    const [oldName, newName] = [plan.initial, plan.rolls[0].to];
    const sentinel = scaled(warmupSentinel(s.replayFrom, timeframes));
    const ref = (price) => ({time: rollMs - MINUTE, open: price, high: price + 5, low: price - 5, close: price,
        volume: 1});
    const after = {time: rollMs + MINUTE, open: OLD_REFERENCE, high: OLD_REFERENCE + 5, low: OLD_REFERENCE - 5,
        close: OLD_REFERENCE, volume: 1};
    // The old contract: the sentinel, the reference minute and one bar after the roll (it must go on past it)
    writeContract(root, oldName, [sentinel, ref(OLD_REFERENCE), after]);
    // The new contract: its reference minute, then the scenario at the scenario's prices times five, plus the basis
    // that makes the engine's (adjusted, cut to ticks) prices the scenario's
    const basis = -TICK_OFFSET;
    writeContract(root, newName, [ref(NEW_REFERENCE)].concat(s.bars.map(b => scaled(b, basis))));
    return {scenario: s, plan, loadFrom, rollMs, names: [oldName, newName], basis,
        from: new Date(s.replayFrom).toISOString(), to: new Date(s.end).toISOString()};
}

module.exports = {SCALE, OLD_REFERENCE, NEW_REFERENCE, TICK_OFFSET, writeContract, writeDatedScenario, scaled};
