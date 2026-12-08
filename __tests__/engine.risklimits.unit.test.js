/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// T24 (issue #69): risk limits, the kill switch and the live-trading gate. docs/risk-limits.md describes each.

jest.mock('deribit-v2-ws-gitchrisqueen');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Connection = require('deribit-v2-ws-gitchrisqueen');
const Deribit = require('../src/deribit');
const TradingLogic = require('../src/tradinglogic');
const TradeManager = require('../src/engine/trademanager');
const rl = require('../src/engine/risklimits');
const liveGate = require('../src/engine/livegate');
const {createParams, DEFAULT_PARAMS} = require('../src/engine/params');
const clearHaltScript = require('../scripts/risk/clear-halt');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {runBacktest} = require('../src/backtest/runner');
const {syntheticReplay} = require('./fixtures/replay-synthetic');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
// 2024-03-01 12:00 UTC: inside the trading day that started at 08:00 UTC
const T = Date.UTC(2024, 2, 1, 12, 0);

function clockAt(t = T) {
    return {t: t, now() { return this.t; }};
}

// The fake clock is also the monotonic clock unless a test gives one: moving it is time passing, not a jump (#168)
function limits(overrides = {}, o = {}) {
    const clock = o.clock || clockAt();
    const r = new rl.RiskLimits({clock: clock, params: createParams(overrides), store: o.store,
        killSwitch: o.killSwitch, onAlert: o.onAlert, monotonicClock: o.monotonicClock || clock,
        maxClockJumpMs: o.maxClockJumpMs});
    return {r, clock};
}

const OPEN = {openPositions: 0, openRisk: 0, newRisk: 0.01};

let errorSpy;
let warnSpy;
beforeEach(() => {
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
});

const riskLines = () => errorSpy.mock.calls.map((c) => c[0] + '').filter((m) => m.includes('RISK LIMIT'));

// The content of a lock that fileStore wrote for `pid`: the pid and a token unique to that store
const lockToken = (pid) => new RegExp(`^${pid}:${pid}\\.\\d+\\.[a-z0-9]*$`);

function tmpDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 't24-risk-'));
}

describe('parameters', () => {
    test('the defaults are valid and documented values', () => {
        expect(() => rl.assertRiskParams(DEFAULT_PARAMS)).not.toThrow();
        expect(DEFAULT_PARAMS).toMatchObject({maxDailyLossPct: 0.03, dayStartHourUtc: 8, maxDrawdownPct: 0.15,
            maxOpenPositions: 1, maxOpenRiskPct: 0.02, lossStreakLimit: 5, flattenOnHalt: false});
    });

    test.each([
        ['maxDailyLossPct', 0], ['maxDailyLossPct', 0.5], ['maxDailyLossPct', NaN], ['maxDailyLossPct', '0.03'],
        ['dayStartHourUtc', 24], ['dayStartHourUtc', 7.5], ['maxDrawdownPct', 0], ['maxDrawdownPct', 0.9],
        ['maxOpenPositions', -1], ['maxOpenPositions', 1.5], ['maxOpenRiskPct', 0], ['maxOpenRiskPct', 1],
        ['lossStreakLimit', 0], ['lossStreakPauseMs', 1], ['maxHandlerErrors', 0], ['handlerErrorWindowMs', 0],
        ['maxHandlerStuckMs', 0], ['maxFailedCloses', 0], ['closeRetryBaseMs', -1], ['flattenOnHalt', 'yes'],
        ['flattenOnHalt', undefined]
    ])('%s = %p is refused', (name, value) => {
        expect(() => rl.assertRiskParams(createParams({[name]: value}))).toThrow(name);
    });

    test('closeRetryMaxMs below closeRetryBaseMs is refused', () => {
        expect(() => rl.assertRiskParams(createParams({closeRetryBaseMs: 5000, closeRetryMaxMs: 1000})))
            .toThrow(/closeRetryMaxMs/);
    });

    test('TradingLogic refuses a bad limit at construction and at init', async () => {
        expect(() => new TradingLogic(exchange(), false, {params: {maxDailyLossPct: 2}})).toThrow(/maxDailyLossPct/);
        const tl = new TradingLogic(exchange(), false);
        tl.params.maxOpenRiskPct = 0;
        await expect(tl.init()).rejects.toThrow(/maxOpenRiskPct/);
    });

    test('a limit set out of range after start-up refuses every entry (it never loosens a limit)', () => {
        const {r} = limits();
        r.observeEquity(1);
        expect(r.entryRefusal(OPEN)).toBeNull();
        r.params.maxDrawdownPct = 0.9;
        expect(r.entryRefusal(OPEN)).toMatch(/maxDrawdownPct/);
    });
});

describe('the trading day', () => {
    test('starts at 08:00 UTC (Deribit daily candle): 07:59:59.999 is the day before', () => {
        expect(rl.tradingDayStart(Date.UTC(2024, 2, 1, 8, 0), 8)).toBe(Date.UTC(2024, 2, 1, 8, 0));
        expect(rl.tradingDayStart(Date.UTC(2024, 2, 1, 8, 0) - 1, 8)).toBe(Date.UTC(2024, 1, 29, 8, 0));
        expect(rl.tradingDayStart(Date.UTC(2024, 2, 1, 23, 59), 8)).toBe(Date.UTC(2024, 2, 1, 8, 0));
        expect(rl.tradingDayStart(Date.UTC(2024, 2, 1, 3, 0), 0)).toBe(Date.UTC(2024, 2, 1, 0, 0));
    });

    test('the day start equity is the first reading of the day; a new day takes a new one', () => {
        const {r, clock} = limits();
        r.observeEquity(100);
        r.observeEquity(110);
        expect(r.getState()).toMatchObject({dayStart: Date.UTC(2024, 2, 1, 8), dayStartEquity: 100});
        clock.t = Date.UTC(2024, 2, 2, 8);
        r.observeEquity(90);
        expect(r.getState()).toMatchObject({dayStart: Date.UTC(2024, 2, 2, 8), dayStartEquity: 90, highWater: 110});
    });
});

describe('daily loss limit (pause)', () => {
    test.each([
        ['just under', 97.0001, false],
        ['at', 97, true],
        ['just over', 96.9999, true]
    ])('%s 3%% of start-of-day equity: paused = %p', (name, equity, paused) => {
        const {r} = limits();
        r.observeEquity(100);
        r.observeEquity(equity);
        expect(r.entryRefusal(OPEN) !== null).toBe(paused);
        if (paused) {
            expect(r.entryRefusal(OPEN)).toMatch(/daily loss limit/);
            expect(r.isHalted()).toBe(false);
        }
    });

    test('the pause lasts until the next trading day, even if equity recovers', () => {
        const {r, clock} = limits();
        r.observeEquity(100);
        r.observeEquity(96);
        r.observeEquity(100);
        expect(r.entryRefusal(OPEN)).toMatch(/daily loss/);
        clock.t = Date.UTC(2024, 2, 2, 8) - 1;
        r.observeEquity(100);
        expect(r.entryRefusal(OPEN)).toMatch(/daily loss/);
        clock.t = Date.UTC(2024, 2, 2, 8);
        r.observeEquity(100);
        expect(r.entryRefusal(OPEN)).toBeNull();
    });

    test('a clock moved back never starts a new day, so it cannot reset the loss or lift the pause', () => {
        const {r, clock} = limits();
        r.observeEquity(100);
        r.observeEquity(96);
        clock.t -= HOUR;
        r.observeEquity(96);
        expect(r.getState().dayStartEquity).toBe(100);
        expect(r.entryRefusal(OPEN)).toMatch(/daily loss/);
        expect(r.isHalted()).toBe(false);
    });

    test('a saved trading day over a day ahead of the clock halts (clock-skew); one day back does not', () => {
        const {r, clock} = limits();
        r.observeEquity(100);
        clock.t -= DAY;
        r.observeEquity(100);
        expect(r.isHalted()).toBe(false);
        clock.t -= DAY;
        r.observeEquity(100);
        expect(r.getHalt()).toMatchObject({limit: 'clock-skew'});
        expect(r.getState().dayStartEquity).toBe(100);
    });

    test('a far-future trading day in the state file (a forward jump, then corrected) halts', () => {
        const state = Object.assign(rl.freshState(), {dayStart: T + 10 * DAY, dayStartEquity: 50, highWater: 100});
        const {r} = limits({}, {store: rl.memoryStore(state)});
        r.observeEquity(100);
        expect(r.getHalt()).toMatchObject({limit: 'clock-skew'});
    });

    test('one stderr line with the limit, the measured value, the threshold and the action, debug off', () => {
        const onAlert = jest.fn();
        const {r} = limits({}, {onAlert});
        r.observeEquity(100);
        r.observeEquity(96);
        r.observeEquity(95);
        expect(riskLines()).toEqual([expect.stringMatching(
            /^\[TradingLogic\.js] RISK LIMIT \| daily-loss \| measured: 4\.00% \| threshold: 3\.00% \| action: pau/)]);
        expect(onAlert).toHaveBeenCalledTimes(1);
        expect(onAlert.mock.calls[0][0]).toMatchObject({limit: 'daily-loss', measured: '4.00%', threshold: '3.00%',
            time: T});
    });

    test('a notifier that throws never stops the limit', () => {
        const {r} = limits({}, {onAlert: () => { throw new Error('notifier down'); }});
        r.observeEquity(100);
        expect(() => r.observeEquity(90)).not.toThrow();
        expect(r.isHalted()).toBe(false);
        expect(r.entryRefusal(OPEN)).toMatch(/daily loss/);
    });
});

describe('drawdown stop (halt)', () => {
    test.each([
        ['just under', 85.0001, false],
        ['at', 85, true],
        ['just over', 84.9999, true]
    ])('%s 15%% below the high-water mark: halted = %p', (name, equity, halted) => {
        const {r, clock} = limits({maxDailyLossPct: 0.2});
        r.observeEquity(90);
        r.observeEquity(100);
        clock.t += DAY;
        r.observeEquity(equity);
        expect(r.isHalted()).toBe(halted);
        if (halted) {
            expect(r.getHalt()).toMatchObject({limit: 'drawdown'});
            expect(r.entryRefusal(OPEN)).toMatch(/halted \(drawdown/);
        }
    });

    test('a halt does not end with a new day or a recovery', () => {
        const {r, clock} = limits({maxDailyLossPct: 0.2});
        r.observeEquity(100);
        r.observeEquity(80);
        clock.t += 10 * DAY;
        r.observeEquity(200);
        expect(r.isHalted()).toBe(true);
    });
});

describe('open positions and open risk', () => {
    test.each([
        [2, 1, null], [2, 2, /open positions 2 at the limit of 2/], [2, 3, /open positions 3/], [0, 0, /limit of 0/]
    ])('maxOpenPositions %p with %p open', (max, open, expected) => {
        const {r} = limits({maxOpenPositions: max});
        r.observeEquity(1);
        const refusal = r.entryRefusal(Object.assign({}, OPEN, {openPositions: open}));
        expected === null ? expect(refusal).toBeNull() : expect(refusal).toMatch(expected);
    });

    test.each([
        ['just under', 0.0099, null],
        ['at', 0.01, null],
        ['just over', 0.0101, /open risk 2\.01% would exceed 2\.00%/],
        ['not a number', NaN, /open risk/]
    ])('total open risk %s 2%%', (name, newRisk, expected) => {
        const {r} = limits({maxOpenPositions: 2});
        r.observeEquity(1);
        const refusal = r.entryRefusal({openPositions: 1, openRisk: 0.01, newRisk: newRisk});
        expected === null ? expect(refusal).toBeNull() : expect(refusal).toMatch(expected);
    });

    test('an unknown equity refuses entries: the loss limits cannot be checked', () => {
        const {r} = limits();
        expect(r.entryRefusal(OPEN)).toMatch(/equity unknown/);
        r.observeEquity(1);
        r.observeEquity(NaN);
        expect(r.entryRefusal(OPEN)).toMatch(/equity unknown/);
        r.observeEquity(0);
        expect(r.entryRefusal(OPEN)).toMatch(/equity unknown/);
    });
});

describe('loss-streak pause', () => {
    test.each([[4, false], [5, true], [6, true]])('%p losing trades in a row: paused = %p', (losses, paused) => {
        const {r} = limits({lossStreakLimit: 5});
        r.observeEquity(1);
        for (let i = 0; i < losses; i++) {
            r.recordTradeResult(-0.001);
        }
        expect(r.entryRefusal(OPEN) !== null).toBe(paused);
        if (paused) {
            expect(r.entryRefusal(OPEN)).toMatch(/loss streak/);
        }
    });

    test('a winning or flat trade ends the streak; a non-number records nothing', () => {
        const {r} = limits();
        r.observeEquity(1);
        [-1, -1, -1, -1, 0, -1, -1, -1, -1, NaN].forEach((p) => r.recordTradeResult(p));
        expect(r.entryRefusal(OPEN)).toBeNull();
        expect(r.getState().lossStreak).toBe(4);
    });

    test('the pause ends after lossStreakPauseMs', () => {
        const {r, clock} = limits({maxDailyLossPct: 0.2});
        r.observeEquity(1);
        for (let i = 0; i < 5; i++) {
            r.recordTradeResult(-1);
        }
        clock.t += DEFAULT_PARAMS.lossStreakPauseMs - 1;
        expect(r.entryRefusal(OPEN)).toMatch(/loss streak/);
        clock.t += 1;
        expect(r.entryRefusal(OPEN)).toBeNull();
    });
});

describe('engine health limits', () => {
    test.each([[4, false], [5, true]])('%p handler errors within the window: halted = %p', (n, halted) => {
        const {r} = limits();
        for (let i = 0; i < n; i++) {
            r.recordHandlerError('bar:1');
        }
        expect(r.isHalted()).toBe(halted);
    });

    test('errors spread wider than the window do not halt', () => {
        const {r, clock} = limits();
        for (let i = 0; i < 10; i++) {
            r.recordHandlerError('bar:1');
            clock.t += DEFAULT_PARAMS.handlerErrorWindowMs / 4;
        }
        expect(r.isHalted()).toBe(false);
    });

    test('closes and cancels count apart: a working cancel never hides failing closes', () => {
        const {r} = limits();
        for (let i = 0; i < 4; i++) {
            r.recordCloseResult(true, 'cancel', 'cancel');
            r.recordCloseResult(false, 'close', 'close');
        }
        expect(r.getFailedCloses()).toEqual({close: 4, cancel: 0});
        expect(r.isHalted()).toBe(false);
        r.recordCloseResult(false, 'close', 'close');
        expect(r.getHalt()).toMatchObject({limit: 'failed-closes'});
    });

    test('a success resets the count; backoff: first retry at once, then base, doubling, capped', () => {
        const {r, clock} = limits({closeRetryBaseMs: 1000, closeRetryMaxMs: 3000, maxFailedCloses: 10});
        r.recordCloseResult(false, 'x');
        expect(r.closeRetryAllowed()).toBe(true);
        r.recordCloseResult(false, 'x');
        expect(r.closeRetryAllowed()).toBe(false);
        clock.t += 1000;
        expect(r.closeRetryAllowed()).toBe(true);
        r.recordCloseResult(false, 'x');
        clock.t += 1999;
        expect(r.closeRetryAllowed()).toBe(false);
        clock.t += 1;
        r.recordCloseResult(false, 'x');
        clock.t += 2999;
        expect(r.closeRetryAllowed()).toBe(false);
        clock.t += 1;
        expect(r.closeRetryAllowed()).toBe(true);
        r.recordCloseResult(true, 'x');
        expect(r.getFailedCloses()).toEqual({close: 0, cancel: 0});
    });

    test('a clock moved back behind the last failure never blocks a retry', () => {
        const {r, clock} = limits();
        r.recordCloseResult(false, 'x', 'close');
        r.recordCloseResult(false, 'x', 'close');
        expect(r.closeRetryAllowed()).toBe(false);
        clock.t -= HOUR;
        expect(r.closeRetryAllowed()).toBe(true);
    });
});

describe('kill switch', () => {
    test.each([
        ['1', true], ['yes', true], ['true', true], ['', false], ['0', false], ['false', false], ['no', false]
    ])('environment value %p: set = %p', (value, set) => {
        const check = rl.killSwitchCheck({env: {TRADING_KILL_SWITCH: value}});
        expect(check() !== null).toBe(set);
    });

    test('a file that exists sets it; an fs error counts as set (fail closed)', () => {
        const dir = tmpDir();
        const file = path.join(dir, 'KILL');
        const check = rl.killSwitchCheck({env: {}, file: file});
        expect(check()).toBeNull();
        fs.writeFileSync(file, '');
        expect(check()).toMatch(/KILL exists/);
        const broken = rl.killSwitchCheck({env: {}, file: file, fs: {existsSync: () => { throw new Error('io'); }}});
        expect(broken()).toMatch(/could not be read/);
    });

    test('set means halt, and the halt stays after the switch is cleared', () => {
        let on = false;
        const {r} = limits({}, {killSwitch: () => (on ? 'test switch' : null)});
        r.observeEquity(1);
        expect(r.entryRefusal(OPEN)).toBeNull();
        on = true;
        expect(r.entryRefusal(OPEN)).toMatch(/halted \(kill-switch: test switch\)/);
        on = false;
        expect(r.entryRefusal(OPEN)).toMatch(/kill-switch/);
        expect(riskLines().filter((l) => l.includes('kill-switch'))).toHaveLength(1);
    });
});

describe('persistence across a restart', () => {
    test('a halt, the high-water mark and the day start equity survive a restart', () => {
        const file = path.join(tmpDir(), 'risk-state.json');
        const clock = clockAt();
        const first = limits({maxDailyLossPct: 0.2}, {clock, store: rl.fileStore(file)}).r;
        first.observeEquity(100);
        first.observeEquity(84);
        expect(first.isHalted()).toBe(true);
        const second = limits({}, {clock, store: rl.fileStore(file)}).r;
        expect(second.isHalted()).toBe(true);
        expect(second.getState()).toMatchObject({highWater: 100, dayStartEquity: 100});
        expect(riskLines().some((l) => /halt carried over from the state file/.test(l))).toBe(true);
    });

    test('a restart does not reset the day: the loss since the day start still trips', () => {
        const file = path.join(tmpDir(), 'risk-state.json');
        const clock = clockAt();
        limits({}, {clock, store: rl.fileStore(file)}).r.observeEquity(100);
        const after = limits({}, {clock, store: rl.fileStore(file)}).r;
        after.observeEquity(96);
        expect(after.entryRefusal(OPEN)).toMatch(/daily loss/);
    });

    test('a restart keeps the daily pause and the loss streak', () => {
        const file = path.join(tmpDir(), 'risk-state.json');
        const clock = clockAt();
        const first = limits({}, {clock, store: rl.fileStore(file)}).r;
        first.observeEquity(100);
        first.observeEquity(96);
        [-1, -1, -1].forEach((p) => first.recordTradeResult(p));
        const after = limits({}, {clock, store: rl.fileStore(file)}).r;
        after.observeEquity(100);
        expect(after.entryRefusal(OPEN)).toMatch(/daily loss/);
        expect(after.getState().lossStreak).toBe(3);
    });

    test('a state file that cannot be read halts and is left untouched', () => {
        const file = path.join(tmpDir(), 'risk-state.json');
        fs.writeFileSync(file, '{not json');
        const {r} = limits({}, {store: rl.fileStore(file)});
        expect(r.getHalt()).toMatchObject({limit: 'state-file'});
        r.observeEquity(1);
        expect(fs.readFileSync(file, 'utf8')).toBe('{not json');
    });

    test.each([
        ['a wrong version', {version: 9}],
        ['a field that is not a number', Object.assign(rl.freshState(), {highWater: 'x'})],
        ['a halt without a limit', Object.assign(rl.freshState(), {halt: {}})]
    ])('a state with %s halts', (name, state) => {
        const {r} = limits({}, {store: rl.memoryStore(state)});
        expect(r.isHalted()).toBe(true);
    });

    test('a state that cannot be written halts in memory and says so', () => {
        const store = {load: () => null, save: () => { throw new Error('disk full'); }};
        const {r} = limits({}, {store});
        r.observeEquity(1);
        expect(r.getHalt()).toMatchObject({limit: 'state-file'});
        expect(riskLines().some((l) => /write failed.*disk full/.test(l))).toBe(true);
    });

    test('the state file must be absolute and outside the repository', () => {
        expect(() => rl.assertStatePath('risk.json')).toThrow(/absolute/);
        expect(() => rl.assertStatePath(path.join(rl.REPO_ROOT, 'risk.json'))).toThrow(/inside the repository/);
        expect(() => rl.assertStatePath(rl.REPO_ROOT)).toThrow(/inside the repository/);
        expect(rl.assertStatePath('/var/lib/bot/risk.json')).toBe('/var/lib/bot/risk.json');
        expect(() => rl.fileStore(path.join(rl.REPO_ROOT, 'data', 'x.json'))).toThrow(/inside/);
    });

    test('writes go through a temporary file, mode 0600', () => {
        const file = path.join(tmpDir(), 'risk-state.json');
        rl.fileStore(file).save(rl.freshState());
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).version).toBe(1);
        expect(fs.existsSync(file + '.tmp')).toBe(false);
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    });
});

describe('clearing a halt (the operator step)', () => {
    function haltedFile(limit = 'drawdown') {
        const file = path.join(tmpDir(), 'risk-state.json');
        const store = rl.fileStore(file);
        const state = Object.assign(rl.freshState(), {highWater: 100,
            halt: {limit: limit, measured: '16%', threshold: '15%', at: T}});
        store.save(state);
        return file;
    }

    function run(args) {
        const out = [];
        const code = clearHaltScript.main(args, {now: () => T + HOUR, print: (l) => out.push(l)});
        return {code, out: out.join('\n')};
    }

    test('show prints the state and the exact clear command; nothing changes', () => {
        const file = haltedFile();
        const {code, out} = run(['--state', file]);
        expect(code).toBe(0);
        expect(out).toMatch(/HALTED by drawdown\. To clear: --clear --by "<name>" --confirm "drawdown"/);
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).halt).not.toBeNull();
    });

    test.each([
        ['no --by', ['--clear', '--confirm', 'drawdown'], /who clears/],
        ['a wrong --confirm', ['--clear', '--by', 'Owner', '--confirm', 'kill-switch'], /--confirm must name/],
        ['no --confirm', ['--clear', '--by', 'Owner'], /--confirm must name/]
    ])('clear refuses with %s and leaves the halt', (name, extra, message) => {
        const file = haltedFile();
        const {code, out} = run(['--state', file].concat(extra));
        expect(code).toBe(1);
        expect(out).toMatch(message);
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).halt).not.toBeNull();
    });

    test('clear with --by and --confirm clears it, keeps the record and the high-water mark', () => {
        const file = haltedFile();
        const {code} = run(['--state', file, '--clear', '--by', 'Owner', '--confirm', 'drawdown']);
        expect(code).toBe(0);
        const state = JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(state).toMatchObject({halt: null, clearedBy: 'Owner', clearedAt: T + HOUR, highWater: 100,
            lastHalt: {limit: 'drawdown'}});
        const {r} = limits({}, {store: rl.fileStore(file)});
        expect(r.isHalted()).toBe(false);
    });

    test('--reset-high-water starts the mark again from the next equity reading', () => {
        const file = haltedFile();
        run(['--state', file, '--clear', '--by', 'Owner', '--confirm', 'drawdown', '--reset-high-water']);
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).highWater).toBeNull();
    });

    test.each([
        ['no state argument', [], /--state/],
        ['an unknown argument', ['--force'], /unknown argument/],
        ['a missing file', ['--state', '/nonexistent-t24/risk.json'], /no state file/],
        ['a path inside the repository', ['--state', path.join(rl.REPO_ROOT, 'x.json')], /inside the repository/]
    ])('refuses %s', (name, args, message) => {
        const {code, out} = run(args);
        expect(code).toBe(1);
        expect(out).toMatch(message);
    });

    test('clearing a state that is not halted is refused', () => {
        expect(() => rl.clearHalt(rl.freshState(), {by: 'Owner', now: T})).toThrow(/not halted/);
        const file = path.join(tmpDir(), 'risk-state.json');
        rl.fileStore(file).save(rl.freshState());
        expect(run(['--state', file]).out).toMatch(/Not halted/);
        expect(run(['--state', file, '--clear', '--by', 'Owner', '--confirm', 'x']).code).toBe(1);
    });
});

describe('the live gate', () => {
    const ENV_OK = {ALLOW_LIVE_TRADING: 'yes-i-understand', LIVE_TRADING_HOST: 'www.deribit.com'};

    test.each([
        ['test.deribit.com', {}, true],
        ['wss://test.deribit.com:443/', {}, true],
        ['test.deribit.com:443', {}, true],
        ['wss://test.deribit.com:443/ws/api/v2', {}, false],
        ['test.deribit.com/x', {}, false],
        ['www.deribit.com\\@test.deribit.com', {}, false],
        ['test.deribit.com@www.deribit.com', {}, false],
        ['test.deribit.com?@www.deribit.com', {}, false],
        ['user:pw@test.deribit.com', {}, false],
        ['test.deribit.com #', {}, false],
        ['test..deribit.com', {}, false],
        ['TEST.DERIBIT.COM.', {}, true],
        ['www.deribit.com', {}, false],
        ['www.deribit.com', {ALLOW_LIVE_TRADING: 'yes-i-understand'}, false],
        ['www.deribit.com', {LIVE_TRADING_HOST: 'www.deribit.com'}, false],
        ['www.deribit.com', {ALLOW_LIVE_TRADING: 'yes', LIVE_TRADING_HOST: 'www.deribit.com'}, false],
        ['www.deribit.com', {ALLOW_LIVE_TRADING: 'yes-i-understand', LIVE_TRADING_HOST: 'test.deribit.com'}, false],
        ['test.deribit.com.evil.example', ENV_OK, false],
        ['www.deribit.com', ENV_OK, true],
        ['', ENV_OK, false],
        [undefined, {}, false]
    ])('host %p with %p: allowed = %p', (url, env, allowed) => {
        expect(liveGate.checkLiveGate(url, env).allowed).toBe(allowed);
    });

    test('the messages name the host and the settings, never a key or secret', () => {
        const env = Object.assign({DERIBIT_API_KEY: 'key-123', DERIBIT_API_SECRET: 'secret-456'}, ENV_OK);
        for (const url of ['www.deribit.com', 'test.deribit.com', 'other.example']) {
            const m = liveGate.checkLiveGate(url, env).message;
            expect(m).not.toMatch(/key-123|secret-456/);
        }
        expect(liveGate.checkLiveGate('www.deribit.com', {}).message).toMatch(/ALLOW_LIVE_TRADING/);
        expect(liveGate.checkLiveGate('www.deribit.com', {ALLOW_LIVE_TRADING: 'yes-i-understand',
            LIVE_TRADING_HOST: 'x.example'}).message).toMatch(/different host \(x\.example\)/);
        expect(() => liveGate.assertLiveGate('www.deribit.com', {})).toThrow(/Refusing to trade/);
        expect(liveGate.assertLiveGate('test.deribit.com', {}).testnet).toBe(true);
    });

    test('start-up refuses a closed gate, a missing risk state file, and one inside the repository', () => {
        const assertStatePath = rl.assertStatePath;
        const ok = path.join(tmpDir(), 'x.json');
        expect(liveGate.startupRefusal({apiUrl: 'www.deribit.com', riskStateFile: ok, env: {},
            assertStatePath}).refusal).toMatch(/not Deribit's test network/);
        expect(liveGate.startupRefusal({apiUrl: 'test.deribit.com', env: {}, assertStatePath}).refusal)
            .toMatch(/RISK_STATE_FILE is not set: every Deribit start, the test network included/);
        expect(liveGate.startupRefusal({apiUrl: 'test.deribit.com', riskStateFile: path.join(rl.REPO_ROOT, 'r.json'),
            env: {}, assertStatePath}).refusal).toMatch(/inside the repository/);
        expect(liveGate.startupRefusal({apiUrl: 'test.deribit.com', riskStateFile: ok, env: {},
            assertStatePath}).refusal).toBeNull();
    });

    test('start-up refuses a state directory that is missing or not writable, before connecting', () => {
        const dir = tmpDir();
        expect(liveGate.startupRefusal({apiUrl: 'test.deribit.com', riskStateFile: path.join(dir, 'no', 'x.json'),
            env: {}}).refusal).toMatch(/RISK_STATE_FILE: ENOENT/);
        const file = path.join(dir, 'plain');
        fs.writeFileSync(file, '');
        expect(liveGate.startupRefusal({apiUrl: 'test.deribit.com', riskStateFile: path.join(file, 'x.json'),
            env: {}}).refusal).toMatch(/is not a directory/);
        const deny = () => { throw new Error('EACCES: permission denied'); };
        expect(liveGate.startupRefusal({apiUrl: 'test.deribit.com', riskStateFile: path.join(dir, 'x.json'),
            env: {}, checkWritableDir: deny}).refusal).toMatch(/EACCES/);
    });

    test('start-up refuses a kill-switch path that is not absolute, and says whether the switch is armed', () => {
        const ok = path.join(tmpDir(), 'x.json');
        expect(liveGate.startupRefusal({apiUrl: 'test.deribit.com', riskStateFile: ok, killSwitchFile: 'KILL',
            env: {}}).refusal).toMatch(/TRADING_KILL_SWITCH_FILE must be an absolute path/);
        expect(liveGate.startupRefusal({apiUrl: 'test.deribit.com', riskStateFile: ok, killSwitchFile: '/run/KILL',
            env: {}}).refusal).toBeNull();
        expect(liveGate.killSwitchStatus('/run/KILL')).toBe(
            'Kill switch file: /run/KILL (create it to halt the running bot)');
        expect(liveGate.killSwitchStatus(undefined)).toMatch(/NOT SET .* a running bot cannot be halted by a file/);
    });

    test('the real WebSocket client: the gate reads the host it connects to, and its default is real funds', () => {
        const RealConnection = jest.requireActual('deribit-v2-ws-gitchrisqueen');
        const test = new Deribit(new RealConnection({key: 'k', secret: 's', domain: 'test.deribit.com'}), false,
            {env: {}});
        expect(test.getLiveGate()).toMatchObject({allowed: true, testnet: true, host: 'test.deribit.com'});
        const def = new Deribit(new RealConnection({key: 'k', secret: 's'}), false, {env: {}});
        expect(def.getLiveGate()).toMatchObject({allowed: false, host: 'www.deribit.com'});
    });

    test('the Deribit connector refuses every order to a host the gate does not allow', async () => {
        const api = new Connection();
        api.WSdomain = 'www.deribit.com';
        api.buy = jest.fn(() => Promise.resolve({}));
        const d = new Deribit(api, false, {env: {}});
        expect(d.getLiveGate().allowed).toBe(false);
        await expect(d.placeOrder('BTC-PERPETUAL', 'buy_limit', 10, 100, 'u|entry')).rejects.toThrow(/Refusing/);
        await expect(d.placeOrder('BTC-PERPETUAL', 'sell_stop_market', 10, 90, 'u|stop', true))
            .rejects.toThrow(/Refusing/);
        expect(api.buy).not.toHaveBeenCalled();
    });

    test('the connector gate is fixed at construction: a later environment change does not move it', async () => {
        const api = new Connection();
        api.WSdomain = 'test.deribit.com';
        api.buy = jest.fn(() => Promise.resolve({}));
        const env = {};
        const d = new Deribit(api, false, {env});
        await d.loadChalk();
        env.ALLOW_LIVE_TRADING = 'no';
        await d.placeOrder('BTC-PERPETUAL', 'buy_limit', 10, 100, 'u|entry');
        expect(api.buy).toHaveBeenCalledTimes(1);
        const unset = new Deribit(Object.assign(new Connection(), {WSdomain: undefined}), false, {env: {}});
        expect(unset.getLiveGate().allowed).toBe(false);
    });

    test('nothing in the repository sets the live-trading settings', () => {
        const root = rl.REPO_ROOT;
        const skip = new Set(['node_modules', '.git', 'lib', 'coverage', 'data', 'tradingview']);
        const hits = [];
        const walk = (dir) => {
            for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
                if (skip.has(entry.name)) {
                    continue;
                }
                const p = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    walk(p);
                } else if (/\.(js|json|ya?ml|sh|env|md)$|^Dockerfile$|^\.env/.test(entry.name) &&
                    p !== __filename) {
                    // An assignment (=, not == or ===) or a key (yaml, JSON, an object literal) of either setting
                    const text = fs.readFileSync(p, 'utf8');
                    if (/(ALLOW_LIVE_TRADING|LIVE_TRADING_HOST)['"]?\s*(=(?!=)|:\s*\S)/.test(text)) {
                        hits.push(path.relative(root, p));
                    }
                }
            }
        };
        walk(root);
        expect(hits).toEqual([]);
    });
});

// ------------------------------------------------------------------------------------------------------------
// The engine: the choke point, the two responses, protective orders, health limits
// ------------------------------------------------------------------------------------------------------------

const ORDER_TYPES = {
    buylimit: 'buy_limit', buystopmarket: 'buy_stop_market', selllimit: 'sell_limit',
    sellstopmarket: 'sell_stop_market', buymarket: 'buy_market', sellmarket: 'sell_market'
};
const INSTRUMENT = 'BTC-TEST';
const LTF = '1';
const UID = 'S:9900|E:10000|T:10300|1700000000|1700000100';
const UID2 = 'S:9900|E:10000|T:10300|1600000000|1600000100';

/** An exchange fake: resting orders by label, a position, a price and an account total. */
function exchange() {
    const x = {
        price: 10000,
        equity: 1,
        position: {size: 0, leverage: 1, floating_profit_loss: 0},
        live: new Map(),
        closeOk: true,
        getOrderTypes: jest.fn(() => ORDER_TYPES),
        placeOrder: jest.fn((instrument, orderType, amount, price, label) => {
            const o = {label, direction: orderType.split('_')[0], amount, order_id: label, price};
            if (/stop_market$/.test(orderType)) {
                o.stop_price = price;
            }
            if (!/_market$/.test(orderType) || /stop_market$/.test(orderType)) {
                x.live.set(label, o);
            }
            return Promise.resolve();
        }),
        cancelByLabel: jest.fn((label) => {
            x.live.delete(label);
            return Promise.resolve(true);
        }),
        editStopOrder: jest.fn(() => Promise.resolve()),
        getOpenOrders: jest.fn(() => Promise.resolve({result: [...x.live.values()]})),
        getPosition: jest.fn(() => x.position),
        closeOpenPosition: jest.fn(() => {
            if (!x.closeOk) {
                return Promise.resolve(false);
            }
            x.position = {size: 0, leverage: 1, floating_profit_loss: 0};
            return Promise.resolve(true);
        }),
        getCurrentPriceStored: jest.fn(() => x.price),
        isLoggedIn: jest.fn(() => true),
        getAccountTotalBTC: jest.fn(() => x.equity)
    };
    return x;
}

function engine(x, params = {}, options = {}) {
    const tl = new TradingLogic(x, false, Object.assign({params, killSwitch: () => null}, options));
    tl.LTF = LTF;
    tl.insturmentTimeframeMap = new Map([[LTF, INSTRUMENT]]);
    tl.bracketReleaseGraceMs = 0;
    jest.spyOn(tl, 'getBracketTradeSize').mockReturnValue({size: 30, reason: null});
    return tl;
}

function buyBracket(tl, entryType) {
    const bo = tl.createCompleteBracketOrder(tl.getBracketOrderBlank().BUY, 9900, 10000, 10300,
        {freshness: 3, strength: 2, time: 2, profitZone: 3});
    if (entryType) {
        bo.entry.orderType = entryType;
    }
    return bo;
}

const fill = (amount, state = 'filled') =>
    ({label: UID + '|entry', order_state: state, filled_amount: amount, amount: 30, direction: 'buy'});
const entriesPlaced = (x) => x.placeOrder.mock.calls.filter((c) => c[4].endsWith('|entry'));
const legsPlaced = (x) => x.placeOrder.mock.calls.filter((c) => /\|(stop|target)$/.test(c[4]));

/** Place the entry, fill it, so the position is open with its stop and target resting. */
async function openProtected(tl, x) {
    expect(await tl.placeBracketOrder(UID, buyBracket(tl))).toBe(true);
    x.position = {size: 30, leverage: 1, floating_profit_loss: 0};
    x.live.delete(UID + '|entry');
    await tl.handleOrderUpdates([fill(30)]);
    expect(x.live.has(UID + '|stop')).toBe(true);
}

describe('the choke point: every placement path asks the risk limits first', () => {
    test('the engine calls broker.placeOrder in one place, and only placeBracketOrder sends an opening order', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'engine', 'trademanager.js'), 'utf8');
        expect(src.match(/broker\.placeOrder\(/g)).toHaveLength(1);
        const body = src.slice(src.indexOf('    getOrderPromise('));
        expect(body.indexOf('if (!reduceOnly)')).toBeLessThan(body.indexOf('broker.placeOrder('));
        // Calls without reduceOnly = true: only the entry in placeBracketOrder
        const opening = src.match(/getOrderPromise\([^)]*\)/g).filter((c) => !/,\s*true\)$/.test(c) &&
            !/reduceOnly/.test(c));
        expect(opening).toEqual(["getOrderPromise(bracketOrder.entry, uid, 'entry', bracketOrder.tradeSize)"]);
        const tl = fs.readFileSync(path.join(__dirname, '..', 'src', 'tradinglogic.js'), 'utf8');
        expect(tl.match(/\.placeOrder\(/g)).toBeNull();
    });

    // Each path, with a halt in force: nothing is placed
    const PATHS = [
        ['queued limit entry', async (tl, x) => {
            // Above the entry: price exactly on it is a missed limit entry (#179)
            x.price = 10050;
            tl.ordersQueue.set(UID, buyBracket(tl));
            await tl.placeQueuedBracketOrders();
        }],
        ['queued stop-market entry (legacy exit rules, price between stop and entry)', async (tl, x) => {
            // Only exitRules 'legacy' (backtest comparison) still converts an entry inside the zone (#179)
            tl.params.exitRules = 'legacy';
            x.price = 9950;
            tl.ordersQueue.set(UID, buyBracket(tl));
            await tl.placeQueuedBracketOrders();
        }],
        ['confirmation (market) entry', async (tl, x) => {
            x.price = 10010;
            tl.ordersQueue.set(UID, buyBracket(tl, ORDER_TYPES.buymarket));
            await tl.placeQueuedBracketOrders();
        }],
        ['direct placeBracketOrder', async (tl) => {
            await tl.placeBracketOrder(UID, buyBracket(tl));
        }],
        ['a direct non-reduce_only getOrderPromise', async (tl) => {
            await tl.tradeManager.getOrderPromise(buyBracket(tl).entry, UID, 'entry', 30).catch(() => {});
        }],
        ['queueOrder after a missed entry was cancelled', async (tl, x) => {
            // An earlier bracket's entry is cancelled by the missed-entry rule, then a new signal is queued
            await tl.placeBracketOrder(UID2, buyBracket(tl));
            x.price = 10200;
            await tl.handleOpenOrders();
            expect(x.cancelByLabel).toHaveBeenCalledWith(UID2 + '|entry');
            await tl.handleOrderUpdates([{label: UID2 + '|entry', order_state: 'cancelled', filled_amount: 0,
                direction: 'buy'}]);
            expect(tl.activeBracket).toBeNull();
            x.price = 10050;
            x.placeOrder.mockClear();
            tl.queueOrder(buyBracket(tl), 1700000000, 1700000100);
            await tl.placeQueuedBracketOrders();
        }]
    ];

    test.each(PATHS)('%s: placed when no limit trips', async (name, run) => {
        const x = exchange();
        const tl = engine(x, {missedEntryFraction: 1 / 3});
        await run(tl, x);
        expect(entriesPlaced(x)).toHaveLength(1);
    });

    test.each([false, true])('a limit entry missed in the zone (#179) sends nothing, halted: %s', async (halted) => {
        const x = exchange();
        const tl = engine(x);
        if (halted) {
            tl.riskLimits.halt('test', 'x', 'y');
        }
        x.price = 9950;
        tl.ordersQueue.set(UID, buyBracket(tl));
        await tl.placeQueuedBracketOrders();
        expect(x.placeOrder).not.toHaveBeenCalled();
        expect(tl.ordersQueue.has(UID)).toBe(false);
        expect(tl.activeBracket).toBeNull();
        expect(tl.riskLimits.isHalted()).toBe(halted);
    });

    test.each(PATHS)('%s: nothing placed while halted', async (name, run) => {
        const x = exchange();
        const tl = engine(x);
        if (name.startsWith('queueOrder')) {
            // Place the first bracket before the halt, so the missed-entry path runs
            const halt = () => tl.riskLimits.halt('test', 'x', 'y');
            const original = tl.placeQueuedBracketOrders.bind(tl);
            jest.spyOn(tl, 'placeQueuedBracketOrders').mockImplementation(() => {
                halt();
                return original();
            });
        } else {
            tl.riskLimits.halt('test', 'x', 'y');
        }
        await run(tl, x);
        expect(entriesPlaced(x)).toHaveLength(0);
        expect(tl.activeBracket).toBeNull();
    });

    test.each([
        ['the daily-loss pause', (tl, x) => {
            tl.riskTick();
            x.equity = 0.96;
        }],
        ['the loss-streak pause', (tl) => {
            for (let i = 0; i < 5; i++) {
                tl.riskLimits.recordTradeResult(-0.01);
            }
        }],
        ['an unknown equity', (tl, x) => {
            x.isLoggedIn.mockReturnValue(false);
        }],
        ['the open-risk limit', (tl) => {
            tl.getBracketTradeSize.mockReturnValue({size: 30, reason: null, riskFraction: 0.021});
        }],
        ['the kill switch', (tl) => {
            tl.riskLimits.killSwitch = () => 'test switch';
        }]
    ])('%s refuses the entry before the instrument is reserved', async (name, trip) => {
        const x = exchange();
        const tl = engine(x);
        trip(tl, x);
        expect(await tl.placeBracketOrder(UID, buyBracket(tl))).toBe(false);
        expect(x.placeOrder).not.toHaveBeenCalled();
        expect(tl.activeBracket).toBeNull();
        expect(warnSpy.mock.calls.some((c) => /Entry refused by the risk limits/.test(c[0]))).toBe(true);
    });

    test('a refused entry is printed once per reason, not once per bar', async () => {
        const x = exchange();
        const tl = engine(x);
        tl.riskLimits.halt('test', 'x', 'y');
        for (let i = 0; i < 5; i++) {
            await tl.placeBracketOrder(UID, buyBracket(tl));
        }
        expect(warnSpy.mock.calls.filter((c) => /Entry refused/.test(c[0]))).toHaveLength(1);
    });

    test('no bracket is queued during a pause; the queue empties on the next poll', async () => {
        const x = exchange();
        const tl = engine(x);
        tl.ordersQueue.set('waiting', buyBracket(tl));
        tl.riskLimits.halt('test', 'x', 'y');
        tl.queueOrder(buyBracket(tl), 1, 2);
        expect(tl.getQueuedOrders().size).toBe(1);
        await tl.handleOpenOrders();
        expect(tl.getQueuedOrders().size).toBe(0);
    });

    test('the open risk counts each placed bracket until it is released; an adopted one counts as a full trade', () => {
        const x = exchange();
        const tl = engine(x);
        expect(tl.openRiskFraction()).toBe(0);
        tl.activeBracket = {uid: 'adopted', direction: 'buy', tradeSize: 30, state: 'armed', idleSince: null};
        expect(tl.openRiskFraction()).toBe(0.01);
        expect(tl.openPositionCount()).toBe(1);
        tl.activeBracket = null;
        x.position = {size: null};
        expect(tl.openPositionCount()).toBe(1);
        tl.tradeManager.host = Object.assign(Object.create(tl), {getRiskShare: () => NaN});
        expect(tl.tradeManager.defaultRiskShare()).toBe(0.02);
    });

    test('without risk limits no entry is placed (fail closed)', async () => {
        const x = exchange();
        const tl = engine(x);
        tl.riskLimits = null;
        tl.queueOrder(buyBracket(tl), 1, 2);
        expect(tl.getQueuedOrders().size).toBe(0);
        expect(tl.entryRiskRefusal()).toMatch(/no risk limits/);
        await tl.tradeManager.getOrderPromise(buyBracket(tl).entry, UID, 'entry', 30).catch(() => {});
        await tl.enforceRiskLimits();
        tl.observeRiskEquity();
        expect(x.placeOrder).not.toHaveBeenCalled();
    });
});

describe('protective orders are never blocked', () => {
    test('an entry filled after a halt still gets its reduce_only stop and target', async () => {
        const x = exchange();
        const tl = engine(x);
        expect(await tl.placeBracketOrder(UID, buyBracket(tl))).toBe(true);
        tl.riskLimits.halt('test', 'x', 'y');
        x.position = {size: 30, leverage: 1, floating_profit_loss: 0};
        await tl.handleOrderUpdates([fill(30, 'open')]);
        expect(legsPlaced(x).map((c) => [c[4], c[5]])).toEqual([[UID + '|stop', true], [UID + '|target', true]]);
    });

    test('halting with an open position keeps its stop and target and closes nothing', async () => {
        const x = exchange();
        const tl = engine(x);
        await openProtected(tl, x);
        x.cancelByLabel.mockClear();
        tl.riskLimits.halt('drawdown', '16%', '15%');
        for (let i = 0; i < 3; i++) {
            await tl.handleOpenOrders();
        }
        expect(x.cancelByLabel).not.toHaveBeenCalled();
        expect(x.closeOpenPosition).not.toHaveBeenCalled();
        expect(x.live.has(UID + '|stop')).toBe(true);
        expect(x.live.has(UID + '|target')).toBe(true);
    });

    test('a halt cancels a resting entry; a partial fill keeps its legs', async () => {
        const x = exchange();
        const tl = engine(x);
        expect(await tl.placeBracketOrder(UID, buyBracket(tl))).toBe(true);
        x.position = {size: 10, leverage: 1, floating_profit_loss: 0};
        await tl.handleOrderUpdates([fill(10, 'open')]);
        x.cancelByLabel.mockClear();
        tl.riskLimits.halt('test', 'x', 'y');
        await tl.handleOpenOrders();
        expect(x.cancelByLabel.mock.calls.map((c) => c[0])).toEqual([UID + '|entry']);
        expect(x.live.has(UID + '|stop')).toBe(true);
        expect(x.closeOpenPosition).not.toHaveBeenCalled();
    });

    test('a pause (daily loss) cancels a resting entry too, and is not a halt', async () => {
        const x = exchange();
        const tl = engine(x);
        expect(await tl.placeBracketOrder(UID, buyBracket(tl))).toBe(true);
        x.equity = 0.95;
        await tl.handleOpenOrders();
        expect(x.cancelByLabel).toHaveBeenCalledWith(UID + '|entry');
        expect(tl.riskLimits.isHalted()).toBe(false);
    });

    test('flattenOnHalt: the position is closed at market once per halt', async () => {
        const x = exchange();
        const tl = engine(x, {flattenOnHalt: true});
        await openProtected(tl, x);
        tl.riskLimits.halt('test', 'x', 'y');
        await tl.handleOpenOrders();
        expect(x.closeOpenPosition).toHaveBeenCalledTimes(1);
        expect(x.position.size).toBe(0);
        await tl.handleOpenOrders();
        expect(x.closeOpenPosition).toHaveBeenCalledTimes(1);
    });

    test('flattenOnHalt with a position no bracket owns: it is taken and closed', async () => {
        const x = exchange();
        const tl = engine(x, {flattenOnHalt: true});
        x.position = {size: -20, leverage: 1, floating_profit_loss: 0};
        tl.riskLimits.halt('test', 'x', 'y');
        await tl.tradeManager.enforceRiskLimits();
        expect(x.closeOpenPosition).toHaveBeenCalledTimes(1);
    });

    test('flattenOnHalt with no position closes nothing', async () => {
        const x = exchange();
        const tl = engine(x, {flattenOnHalt: true});
        tl.riskLimits.halt('test', 'x', 'y');
        await tl.handleOpenOrders();
        expect(x.closeOpenPosition).not.toHaveBeenCalled();
    });

    test('an error while enforcing is logged and the poll goes on', async () => {
        const x = exchange();
        const tl = engine(x);
        jest.spyOn(tl.tradeManager, 'enforceRiskLimits').mockRejectedValue(new Error('boom'));
        await expect(tl.handleOpenOrders()).resolves.toBeUndefined();
    });
});

describe('bounded retries', () => {
    test('a market close that keeps failing backs off and halts after maxFailedCloses', async () => {
        const x = exchange();
        const clock = clockAt();
        const tl = engine(x, {maxFailedCloses: 3, closeRetryBaseMs: 1000, closeRetryMaxMs: 4000}, {clock});
        await openProtected(tl, x);
        x.closeOk = false;
        x.live.clear(); // the legs vanished: the poll tries to re-arm, a leg placement fails, then it flattens
        x.placeOrder.mockImplementation(() => Promise.reject(new Error('exchange down')));
        await tl.handleOpenOrders();
        expect(x.closeOpenPosition).toHaveBeenCalledTimes(1);
        expect(tl.activeBracket.state).toBe('unprotected');
        // Polls with no time passing: one immediate retry, then the backoff holds
        for (let i = 0; i < 20; i++) {
            await tl.handleOpenOrders();
        }
        expect(x.closeOpenPosition).toHaveBeenCalledTimes(2);
        expect(tl.riskLimits.isHalted()).toBe(false);
        clock.t += 1000;
        await tl.handleOpenOrders();
        expect(x.closeOpenPosition).toHaveBeenCalledTimes(3);
        expect(tl.riskLimits.getHalt()).toMatchObject({limit: 'failed-closes'});
        expect(riskLines().some((l) => /failed-closes \| measured: 3 market closes failed in a row/.test(l)))
            .toBe(true);
        // Retries go on after the halt, at most closeRetryMaxMs apart: the position is still unprotected
        clock.t += 4000;
        await tl.handleOpenOrders();
        expect(x.closeOpenPosition).toHaveBeenCalledTimes(4);
    });

    test('a missed-entry cancel that keeps failing is retried with backoff, then halts', async () => {
        const x = exchange();
        const clock = clockAt();
        const tl = engine(x, {maxFailedCloses: 3}, {clock});
        await tl.placeBracketOrder(UID, buyBracket(tl));
        x.cancelByLabel.mockImplementation(() => Promise.resolve(false));
        x.price = 10200;
        for (let i = 0; i < 10; i++) {
            await tl.handleOpenOrders();
        }
        expect(x.cancelByLabel).toHaveBeenCalledTimes(2);
        clock.t += 1000;
        await tl.handleOpenOrders();
        expect(tl.riskLimits.getHalt()).toMatchObject({limit: 'failed-closes'});
        // While halted the enforcement cancel waits for the backoff too
        const before = x.cancelByLabel.mock.calls.length;
        await tl.handleOpenOrders();
        expect(x.cancelByLabel.mock.calls.length).toBe(before);
    });
});

describe('the event queue: kill switch per event, handler errors, a stuck handler', () => {
    test('the kill switch file is checked at each event', async () => {
        const file = path.join(tmpDir(), 'KILL');
        const x = exchange();
        const tl = new TradingLogic(x, false, {killSwitchFile: file, env: {}});
        await tl.enqueueEvent('a', () => {});
        expect(tl.riskLimits.isHalted()).toBe(false);
        fs.writeFileSync(file, '');
        await tl.enqueueEvent('b', () => {});
        expect(tl.riskLimits.getHalt()).toMatchObject({limit: 'kill-switch'});
    });

    test('the kill switch environment variable halts from the first event', async () => {
        const tl = new TradingLogic(exchange(), false, {env: {TRADING_KILL_SWITCH: '1'}});
        await tl.enqueueEvent('a', () => {});
        expect(tl.riskLimits.isHalted()).toBe(true);
    });

    test('maxHandlerErrors failed events within the window halt; fewer do not', async () => {
        const tl = new TradingLogic(exchange(), false, {params: {maxHandlerErrors: 3}, killSwitch: () => null});
        const boom = () => { throw new Error('boom'); };
        await tl.enqueueEvent('bar:1', boom);
        await tl.enqueueEvent('bar:1', boom);
        expect(tl.riskLimits.isHalted()).toBe(false);
        await tl.enqueueEvent('bar:1', boom);
        expect(tl.riskLimits.getHalt()).toMatchObject({limit: 'handler-errors'});
    });

    test('a handler stuck longer than maxHandlerStuckMs halts; one that finishes in time does not', async () => {
        jest.useFakeTimers({doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask']});
        const tl = new TradingLogic(exchange(), false, {params: {maxHandlerStuckMs: 5000}, killSwitch: () => null});
        let release;
        const stuck = tl.enqueueEvent('stuck', () => new Promise((resolve) => { release = resolve; }));
        await Promise.resolve();
        jest.advanceTimersByTime(4999);
        expect(tl.riskLimits.isHalted()).toBe(false);
        jest.advanceTimersByTime(1);
        expect(tl.riskLimits.getHalt()).toMatchObject({limit: 'stuck-handler'});
        release();
        await stuck;
        const quick = new TradingLogic(exchange(), false, {params: {maxHandlerStuckMs: 5000},
            killSwitch: () => null});
        await quick.enqueueEvent('quick', () => {});
        jest.advanceTimersByTime(10000);
        expect(quick.riskLimits.isHalted()).toBe(false);
    });

    test('a risk check that throws is logged and the event still runs', async () => {
        const tl = new TradingLogic(exchange(), false, {killSwitch: () => null});
        jest.spyOn(tl.riskLimits, 'checkKillSwitch').mockImplementation(() => { throw new Error('bad'); });
        const handler = jest.fn();
        expect(await tl.enqueueEvent('a', handler)).toBe(true);
        expect(handler).toHaveBeenCalled();
        expect(errorSpy.mock.calls.some((c) => /Risk limits check failed/.test(c[0]))).toBe(true);
    });
});

describe('persistence through the engine', () => {
    test('a halt written by one engine refuses entries in the next (a restart)', async () => {
        const file = path.join(tmpDir(), 'risk-state.json');
        const first = engine(exchange(), {}, {riskStateFile: file});
        first.riskLimits.halt('drawdown', '16%', '15%');
        // A second engine on the same file is refused while the first holds the lock
        expect(() => engine(exchange(), {}, {riskStateFile: file})).toThrow(/already in use/);
        first.riskLimits.store.release();
        const x = exchange();
        const second = engine(x, {}, {riskStateFile: file});
        expect(await second.placeBracketOrder(UID, buyBracket(second))).toBe(false);
        expect(x.placeOrder).not.toHaveBeenCalled();
    });

    test('risk equity: unknown when logged out or the spec throws; another currency reads its own total', () => {
        const x = exchange();
        const tl = engine(x);
        expect(tl.getRiskEquity()).toBe(1);
        x.getInstrumentSpec = () => ({name: 'SOL', inverse: false, tickSize: 0.01, contractSize: 1,
            settlementCurrency: 'USDC', takerFee: 0});
        expect(tl.getRiskEquity()).toBeNaN();
        x.getAccountTotal = (currency) => (currency === 'USDC' ? 500 : NaN);
        expect(tl.getRiskEquity()).toBe(500);
        x.getInstrumentSpec = () => { throw new Error('bad spec'); };
        expect(tl.getRiskEquity()).toBeNaN();
        x.isLoggedIn.mockReturnValue(false);
        expect(tl.getRiskEquity()).toBeNaN();
        tl.getRiskEquity = () => { throw new Error('x'); };
        tl.observeRiskEquity();
        expect(tl.riskLimits.equity).toBeNaN();
    });

    test('a finished trade records its result for the loss streak', async () => {
        const x = exchange();
        const tl = engine(x);
        await openProtected(tl, x);
        x.equity = 0.99;
        x.position = {size: 0, leverage: 1, floating_profit_loss: 0};
        await tl.handleOrderUpdates([{label: UID + '|stop', order_state: 'filled', filled_amount: 30}]);
        expect(tl.activeBracket).toBeNull();
        expect(tl.riskLimits.getState().lossStreak).toBe(1);
        // A release with no armed legs records nothing
        tl.recordTradeResult('never-armed');
        expect(tl.riskLimits.getState().lossStreak).toBe(1);
    });
});

// ------------------------------------------------------------------------------------------------------------
// Backtest replays (synthetic, through the runner and the simulated broker)
// ------------------------------------------------------------------------------------------------------------

async function replay(params) {
    const s = syntheticReplay();
    const connector = new HistoricalDataConnector({instrument: s.instrument,
        timeframes: [s.timeframes.HTF, s.timeframes.ITF, s.timeframes.LTF], replayFrom: s.replayFrom,
        store: s.store});
    const alerts = [];
    const engineParams = Object.assign({instrument: connector.instrument, timeframePreset: s.timeframes}, params);
    const result = await runBacktest({connector: connector, timeframes: s.timeframes,
        engineFactory: (c, {onDecision}) => new TradingLogic(c, false, {clock: c.clock, backtest: true,
            params: engineParams, onDecision: onDecision, onAlert: (a) => alerts.push(a), killSwitch: () => null})});
    expect(connector.fatalError).toBeNull();
    const entryOrders = result.requests.filter((r) => r.method === 'placeOrder' && /\|entry$/.test(r.args[4]));
    const entryFills = result.ledger.filter((e) => e.type === 'fill' && /\|entry$/.test(e.label || ''));
    return {result, alerts, entryOrders, entryFills};
}

describe('backtest replays', () => {
    test('the daily loss limit trips and no entry is placed for the rest of that trading day', async () => {
        // A 1% daily limit, so it trips in this replay under the default rules (T21 scoring trades less)
        const {result, alerts, entryOrders, entryFills} = await replay({maxDailyLossPct: 0.01, lossStreakLimit: 100});
        const trip = alerts.find((a) => a.limit === 'daily-loss');
        expect(trip).toBeDefined();
        const dayEnd = rl.tradingDayStart(trip.time, 8) + DAY;
        expect(entryOrders.filter((r) => r.time < trip.time).length).toBeGreaterThan(0);
        expect(entryOrders.filter((r) => r.time >= trip.time && r.time < dayEnd)).toEqual([]);
        // An entry fill after the trip belongs to an order placed before it
        const placedBefore = new Set(entryOrders.filter((r) => r.time < trip.time).map((r) => r.args[4]));
        for (const f of entryFills.filter((e) => e.time >= trip.time && e.time < dayEnd)) {
            expect(placedBefore.has(f.label)).toBe(true);
        }
        expect(result.engine.riskLimits.isHalted()).toBe(false);
    }, 120000);

    test('the drawdown stop halts and no entry is placed after it, to the end of the replay', async () => {
        // 2%: since #179 (no stop-market entries from inside the zone) this replay's drawdown stays under 3%
        const {result, alerts, entryOrders, entryFills} = await replay({maxDrawdownPct: 0.02,
            maxDailyLossPct: 0.2, lossStreakLimit: 100});
        const trip = alerts.find((a) => a.limit === 'drawdown');
        expect(trip).toBeDefined();
        expect(result.engine.riskLimits.getHalt()).toMatchObject({limit: 'drawdown'});
        expect(entryOrders.filter((r) => r.time < trip.time).length).toBeGreaterThan(0);
        expect(entryOrders.filter((r) => r.time >= trip.time)).toEqual([]);
        const placedBefore = new Set(entryOrders.map((r) => r.args[4]));
        for (const f of entryFills.filter((e) => e.time >= trip.time)) {
            expect(placedBefore.has(f.label)).toBe(true);
        }
        // Every entry fill still got its stop
        const places = result.requests.filter((r) => r.method === 'placeOrder');
        for (const f of entryFills) {
            expect(places.some((r) => r.args[4] === f.label.replace(/entry$/, 'stop'))).toBe(true);
        }
    }, 120000);
});

describe('edges', () => {
    test('a placed bracket counts its own loss at the stop once, until it is released', async () => {
        const x = exchange();
        const tl = engine(x);
        tl.getBracketTradeSize.mockReturnValue({size: 30, reason: null, riskFraction: 0.004});
        expect(await tl.placeBracketOrder(UID, buyBracket(tl))).toBe(true);
        expect(tl.openRiskFraction()).toBe(0.004);
        tl.tradeManager.releaseBracket(UID);
        expect(tl.openRiskFraction()).toBe(0);
    });

    test('RiskLimits needs a clock with now() and a function (or nothing) for onAlert', () => {
        expect(() => new rl.RiskLimits({params: createParams()})).toThrow(/clock/);
        expect(() => new rl.RiskLimits({clock: clockAt(), params: createParams(), onAlert: 'x'})).toThrow(/onAlert/);
        expect(() => new rl.RiskLimits()).toThrow(/clock/);
    });

    test('the gate and the start-up check work with no environment and no path check', () => {
        expect(liveGate.normalizeHost('https://Test.Deribit.com:8443/')).toBe('test.deribit.com');
        expect(liveGate.normalizeHost('https://user:pw@Test.Deribit.com:8443/x?y#z')).toBe('');
        expect(liveGate.normalizeHost(42)).toBe('');
        expect(liveGate.checkLiveGate('www.deribit.com', null).allowed).toBe(false);
        expect(liveGate.checkLiveGate('test.deribit.com').allowed).toBe(true);
        const ok = path.join(tmpDir(), 'x.json');
        expect(liveGate.startupRefusal({apiUrl: 'test.deribit.com', riskStateFile: ok}).refusal).toBeNull();
        expect(liveGate.startupRefusal({apiUrl: 'test.deribit.com', riskStateFile: ok, env: {},
            checkWritableDir: () => {}}).refusal).toBeNull();
        expect(() => liveGate.assertLiveGate('www.deribit.com')).toThrow(/Refusing/);
    });

    test('a kill switch with no environment and no file is never set', () => {
        expect(rl.killSwitchCheck({env: null})()).toBeNull();
        // The default reads process.env, which the test runner does not set it in
        const saved = process.env.TRADING_KILL_SWITCH;
        delete process.env.TRADING_KILL_SWITCH;
        try {
            expect(rl.killSwitchCheck()()).toBeNull();
        } finally {
            if (saved !== undefined) {
                process.env.TRADING_KILL_SWITCH = saved;
            }
        }
    });
});

describe('round 1 fixes: equity, the state file, the engine layer', () => {
    test('a halt on disk is adopted, never overwritten, by an engine whose memory has none', () => {
        const file = path.join(tmpDir(), 'risk-state.json');
        const clock = clockAt();
        const a = limits({}, {clock, store: rl.fileStore(file)}).r;
        const b = limits({}, {clock, store: rl.fileStore(file)}).r;
        a.observeEquity(100);
        b.observeEquity(100);
        a.halt('drawdown', '16%', '15%');
        b.observeEquity(101);
        expect(b.isHalted()).toBe(true);
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).halt).toMatchObject({limit: 'drawdown'});
        expect(riskLines().some((l) => /halt found in the state file and adopted/.test(l))).toBe(true);
    });

    test('the lock: a live holder refuses, a dead holder is taken over, release removes it', () => {
        const file = path.join(tmpDir(), 'risk-state.json');
        const first = rl.fileStore(file, {lock: true, pid: 111, isAlive: () => true, heldLocks: new Set()});
        expect(fs.readFileSync(file + '.lock', 'utf8')).toMatch(lockToken(111));
        expect(() => rl.fileStore(file, {lock: true, pid: 222, isAlive: () => true, heldLocks: new Set()}))
            .toThrow(/process 111/);
        const taker = rl.fileStore(file, {lock: true, pid: 222, isAlive: () => false, heldLocks: new Set()});
        expect(fs.readFileSync(file + '.lock', 'utf8')).toMatch(lockToken(222));
        taker.release();
        taker.release();
        expect(fs.existsSync(file + '.lock')).toBe(false);
        first.release();
        const own = rl.fileStore(file, {lock: true});
        expect(() => rl.fileStore(file, {lock: true})).toThrow(/already in use in this process/);
        own.release();
        // A lock file holding this process's own pid that this process does not hold (a container restarted with
        // the same pid): taken over
        fs.writeFileSync(file + '.lock', String(process.pid));
        const again = rl.fileStore(file, {lock: true});
        expect(fs.readFileSync(file + '.lock', 'utf8')).toMatch(lockToken(process.pid));
        again.release();
        expect(fs.existsSync(file + '.lock')).toBe(false);
        const io = {lock: true, fs: Object.assign({}, fs, {writeFileSync: () => { throw new Error('EROFS'); }})};
        expect(() => rl.fileStore(file, io)).toThrow(/EROFS/);
    });

    test('clear-halt refuses while a running engine holds the lock', () => {
        const file = path.join(tmpDir(), 'risk-state.json');
        rl.fileStore(file).save(Object.assign(rl.freshState(), {halt: {limit: 'drawdown'}}));
        const running = rl.fileStore(file, {lock: true, pid: 999999, isAlive: () => true, heldLocks: new Set()});
        const out = [];
        const code = clearHaltScript.main(['--state', file, '--clear', '--by', 'Owner', '--confirm', 'drawdown'],
            {print: (l) => out.push(l), isAlive: () => true});
        expect(code).toBe(1);
        expect(out.join('\n')).toMatch(/in use by process 999999/);
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).halt).not.toBeNull();
        running.release();
    });

    function snapExchange(snap) {
        const x = exchange();
        x.getEquitySnapshot = jest.fn(() => snap);
        x.getInstrumentSpec = () => ({name: 'BTC-PERPETUAL', inverse: true, tickSize: 0.5, contractSize: 10,
            settlementCurrency: 'BTC', takerFee: 0.0005});
        return x;
    }

    test('an exchange equity snapshot is used as is, and refused once older than maxEquityAgeMs', () => {
        const clock = clockAt();
        const snap = {equity: 2, currency: 'BTC', time: T - 60000};
        const x = snapExchange(snap);
        const tl = engine(x, {}, {clock});
        expect(tl.getRiskEquity()).toBe(2);
        snap.time = T - 60001;
        expect(tl.getRiskEquity()).toBeNaN();
        snap.time = null;
        expect(tl.getRiskEquity()).toBeNaN();
        snap.time = T + 10 * 60000; // from a clock far ahead
        expect(tl.getRiskEquity()).toBeNaN();
        snap.time = T;
        snap.currency = 'ETH';
        expect(tl.getRiskEquity()).toBeNaN();
        snap.currency = 'BTC';
        snap.equity = undefined;
        expect(tl.getRiskEquity()).toBeNaN();
        x.getInstrumentSpec = () => { throw new Error('bad'); };
        expect(tl.getRiskEquity()).toBeNaN();
        x.getEquitySnapshot.mockReturnValue(null);
        expect(tl.getRiskEquity()).toBeNaN();
    });

    test('a stale equity refuses entries; a refresh before the entry makes it fresh again', async () => {
        const clock = clockAt();
        const snap = {equity: 1, currency: 'BTC', time: T - 10 * 60000};
        const x = snapExchange(snap);
        x.refreshAccountIfOlderThan = jest.fn(async (ms) => {
            expect(ms).toBe(30000);
            snap.time = clock.t;
        });
        const tl = engine(x, {}, {clock});
        expect(await tl.placeBracketOrder(UID, buyBracket(tl))).toBe(false);
        expect(x.placeOrder).not.toHaveBeenCalled();
        // Above the entry: price exactly on it is a missed limit entry (#179)
        x.price = 10050;
        tl.ordersQueue.set(UID, buyBracket(tl));
        await tl.placeQueuedBracketOrders();
        expect(x.refreshAccountIfOlderThan).toHaveBeenCalled();
        expect(entriesPlaced(x)).toHaveLength(1);
    });

    test('a failed refresh is logged and the poll goes on', async () => {
        const x = exchange();
        x.refreshAccountIfOlderThan = jest.fn(() => Promise.reject(new Error('down')));
        const tl = engine(x);
        await expect(tl.handleOpenOrders()).resolves.toBeUndefined();
        expect(x.refreshAccountIfOlderThan).toHaveBeenCalled();
    });

    test('Deribit: the risk equity is the equity field alone (it holds the open P&L), with its time', async () => {
        const api = new Connection();
        api.WSdomain = 'test.deribit.com';
        api.get_account_summary = jest.fn(() => Promise.resolve({result: {equity: 1.2, total_pl: 0.2, balance: 1}}));
        const d = new Deribit(api, false, {env: {}});
        expect(d.getEquitySnapshot().time).toBeNull();
        const before = Date.now();
        await d.refreshAccountIfOlderThan(1000);
        expect(d.getEquitySnapshot()).toMatchObject({equity: 1.2, currency: 'BTC'});
        expect(d.getEquitySnapshot().time).toBeGreaterThanOrEqual(before);
        // Fresh: no second request
        await d.refreshAccountIfOlderThan(60000);
        expect(api.get_account_summary).toHaveBeenCalledTimes(1);
        // The sizing total uses equity alone (equity already includes total_pl)
        expect(d.getAccountTotalBTC()).toBeCloseTo(1.2, 10);
        d.portfolio = null;
        expect(d.getEquitySnapshot().equity).toBeNaN();
        // A portfolio pushed on the channel is stamped too
        api.subscribe = jest.fn((scope, channel) => Promise.resolve({result: [channel]}));
        api.on = jest.fn((channel, callback) => callback({equity: 3}));
        d._portfolioUpdatedAt = 0;
        await d.subscribePortfolioUpdates();
        expect(api.on.mock.calls[0][0]).toBe('user.portfolio.btc');
        expect(d.getEquitySnapshot().equity).toBe(3);
        expect(d.getEquitySnapshot().time).toBeGreaterThanOrEqual(before);
    });

    test('an exchange connector that is not on the test network needs a risk state file', () => {
        const live = Object.assign(exchange(), {getLiveGate: () => ({allowed: true, testnet: false})});
        expect(() => new TradingLogic(live, false, {killSwitch: () => null})).toThrow(/needs riskStateFile/);
        expect(() => new TradingLogic(live, false, {riskStore: rl.memoryStore(), killSwitch: () => null}))
            .not.toThrow();
        expect(() => new TradingLogic(live, false, {backtest: true, killSwitch: () => null})).not.toThrow();
        const testnet = Object.assign(exchange(), {getLiveGate: () => ({allowed: true, testnet: true})});
        expect(() => new TradingLogic(testnet, false, {killSwitch: () => null})).not.toThrow();
    });
});

describe('#284: the risk equity per settlement currency on Deribit', () => {
    const ETH_SPEC = {name: 'ETH-PERPETUAL', inverse: true, tickSize: 0.05, contractSize: 1,
        settlementCurrency: 'ETH', takerFee: 0.0005};
    const BTC_SPEC = {name: 'BTC-PERPETUAL', inverse: true, tickSize: 0.5, contractSize: 10,
        settlementCurrency: 'BTC', takerFee: 0.0005};
    let api, handlers, summaries, now;

    beforeEach(() => {
        now = T;
        jest.spyOn(Date, 'now').mockImplementation(() => now);
        handlers = {};
        summaries = {BTC: {currency: 'BTC', equity: 2}, ETH: {currency: 'ETH', equity: 30}};
        api = new Connection();
        api.WSdomain = 'test.deribit.com';
        api.authenticated = true;
        api.connect = jest.fn(() => Promise.resolve());
        api.disable_cancel_on_disconnect = jest.fn(() => Promise.resolve());
        api.get_instruments = jest.fn(() => Promise.resolve({result: []}));
        api.get_account_summary = jest.fn((currency) => Promise.resolve({result: summaries[currency]}));
        api.subscribe = jest.fn((scope, channel) => Promise.resolve({result: [channel]}));
        api.on = jest.fn((channel, callback) => {
            handlers[channel] = callback;
        });
    });

    async function connector(currencies) {
        const d = new Deribit(api, false, {env: {}, accountCurrencies: currencies});
        await d.init();
        return d;
    }

    const riskEngine = (d, spec) => new TradingLogic(d, false, {instrumentSpec: spec, killSwitch: () => null,
        riskStore: rl.memoryStore(), clock: {now: () => now}});

    test('a Deribit tracking ETH gives the ETH equity for an ETH-settled spec, NaN once older than maxEquityAgeMs',
        async () => {
            const d = await connector(['ETH']);
            const tl = riskEngine(d, ETH_SPEC);
            expect(tl.getRiskEquity()).toBe(30);
            now = T + 60000;
            expect(tl.getRiskEquity()).toBe(30);
            now = T + 60001;
            expect(tl.getRiskEquity()).toBeNaN();
            // A push on the ETH channel is stamped, so the equity is fresh again
            handlers['user.portfolio.eth']({currency: 'ETH', equity: 31});
            expect(tl.getRiskEquity()).toBe(31);
        });

    test('the BTC risk equity is unchanged when ETH is tracked', async () => {
        const d = await connector(['ETH']);
        expect(riskEngine(d, BTC_SPEC).getRiskEquity()).toBe(2);
        expect(d.getEquitySnapshot()).toEqual({equity: 2, currency: 'BTC', time: T});
    });

    test('a currency that is not tracked is NaN, never 0 and never the BTC figure', async () => {
        const d = await connector([]);
        expect(riskEngine(d, ETH_SPEC).getRiskEquity()).toBeNaN();
        expect(d.getEquitySnapshot('ETH')).toEqual({equity: NaN, currency: 'ETH', time: null});
        expect(d.getEquitySnapshot('BTC')).toEqual({equity: 2, currency: 'BTC', time: T});
    });

    test('each snapshot carries its own currency and receive time; the code is case-blind', async () => {
        const d = await connector(['ETH']);
        now = T + 5000;
        handlers['user.portfolio.btc']({currency: 'BTC', equity: 2.5});
        expect(d.getEquitySnapshot('eth')).toEqual({equity: 30, currency: 'ETH', time: T});
        expect(d.getEquitySnapshot('BTC')).toEqual({equity: 2.5, currency: 'BTC', time: T + 5000});
        handlers['user.portfolio.eth']({currency: 'ETH'});
        expect(d.getEquitySnapshot('ETH')).toEqual({equity: NaN, currency: 'ETH', time: T + 5000});
    });

    test('an ETH summary that failed leaves no time, and a failed ETH subscription drops the snapshot', async () => {
        summaries.ETH = undefined;
        let d = await connector(['ETH']);
        expect(d.getEquitySnapshot('ETH')).toEqual({equity: NaN, currency: 'ETH', time: null});
        summaries.ETH = {currency: 'ETH', equity: 30};
        // Its channel is subscribed, so the refresh fills it
        await d.refreshAccountIfOlderThan(1000);
        expect(d.getEquitySnapshot('ETH')).toEqual({equity: 30, currency: 'ETH', time: T});
        api.subscribe = jest.fn((scope, channel) => Promise.resolve(channel === 'user.portfolio.eth' ?
            {error: {message: 'refused'}} : {result: [channel]}));
        d = await connector(['ETH']);
        expect(d.getEquitySnapshot('ETH')).toEqual({equity: NaN, currency: 'ETH', time: null});
        expect(riskEngine(d, ETH_SPEC).getRiskEquity()).toBeNaN();
    });

    test('the refresh re-reads each tracked currency that is older than the age, and only those', async () => {
        const d = await connector(['ETH']);
        api.get_account_summary.mockClear();
        now = T + 1000;
        await d.refreshAccountIfOlderThan(1000);
        expect(api.get_account_summary).not.toHaveBeenCalled();
        now = T + 1001;
        summaries.ETH = {currency: 'ETH', equity: 33};
        await d.refreshAccountIfOlderThan(1000);
        expect(api.get_account_summary.mock.calls).toEqual([['BTC', true], ['ETH', true]]);
        expect(d.getEquitySnapshot('ETH')).toEqual({equity: 33, currency: 'ETH', time: T + 1001});
        // Only ETH is old: BTC was just pushed
        now = T + 3000;
        handlers['user.portfolio.btc']({currency: 'BTC', equity: 2});
        api.get_account_summary.mockClear();
        await d.refreshAccountIfOlderThan(1000);
        expect(api.get_account_summary.mock.calls).toEqual([['ETH', true]]);
    });

    test('a failed refresh never rejects and keeps the old time, so the stale equity stays NaN', async () => {
        const d = await connector(['ETH']);
        const tl = riskEngine(d, ETH_SPEC);
        now = T + 60001;
        summaries.ETH = {currency: 'ETH', equity: null};
        await expect(d.refreshAccountIfOlderThan(30000)).resolves.toBeUndefined();
        api.get_account_summary = jest.fn((currency) => (currency === 'ETH' ?
            Promise.reject(new Error('down')) : Promise.resolve({result: summaries[currency]})));
        await expect(d.refreshAccountIfOlderThan(30000)).resolves.toBeUndefined();
        api.get_account_summary = jest.fn(() => Promise.resolve({error: {message: 'too many requests'}}));
        await expect(d.refreshAccountIfOlderThan(30000)).resolves.toBeUndefined();
        expect(d.getEquitySnapshot('ETH')).toEqual({equity: 30, currency: 'ETH', time: T});
        expect(tl.getRiskEquity()).toBeNaN();
    });

    test('a currency whose subscription failed is not re-read', async () => {
        api.subscribe = jest.fn((scope, channel) => (channel === 'user.portfolio.eth' ?
            Promise.reject(new Error('refused')) : Promise.resolve({result: [channel]})));
        const d = await connector(['ETH']);
        api.get_account_summary.mockClear();
        now = T + 60001;
        await d.refreshAccountIfOlderThan(1000);
        expect(api.get_account_summary.mock.calls).toEqual([['BTC', true]]);
        expect(d.getEquitySnapshot('ETH').equity).toBeNaN();
    });
});

describe('round 2 fixes: clearing a clock-skew halt, releasing the lock on exit', () => {
    test('clearing a clock-skew halt starts the trading day again and keeps the high-water mark', () => {
        const file = path.join(tmpDir(), 'risk-state.json');
        const state = Object.assign(rl.freshState(), {dayStart: T + 10 * DAY, dayStartEquity: 50, highWater: 120,
            dailyPausedDay: T + 10 * DAY});
        rl.fileStore(file).save(state);
        const clock = clockAt();
        const first = limits({maxDrawdownPct: 0.5}, {clock, store: rl.fileStore(file)}).r;
        first.observeEquity(100);
        expect(first.getHalt()).toMatchObject({limit: 'clock-skew'});
        const out = [];
        expect(clearHaltScript.main(['--state', file, '--clear', '--by', 'Owner', '--confirm', 'clock-skew'],
            {now: () => T, print: (l) => out.push(l)})).toBe(0);
        expect(out.join('\n')).toMatch(/trading day and its start equity reset/);
        const after = limits({maxDrawdownPct: 0.5}, {clock, store: rl.fileStore(file)}).r;
        after.observeEquity(100);
        expect(after.isHalted()).toBe(false);
        expect(after.getState()).toMatchObject({dayStart: Date.UTC(2024, 2, 1, 8), dayStartEquity: 100,
            highWater: 120, dailyPausedDay: null});
        expect(after.entryRefusal(OPEN)).toBeNull();
    });

    test('releaseOnExit removes the lock on exit, SIGINT and SIGTERM; a store without a lock is left alone', () => {
        const file = path.join(tmpDir(), 'risk-state.json');
        const handlers = {};
        const proc = {on: (event, fn) => { handlers[event] = fn; }, exit: jest.fn()};
        const store = rl.fileStore(file, {lock: true});
        rl.releaseOnExit(store, proc);
        expect(Object.keys(handlers).sort()).toEqual(['SIGINT', 'SIGTERM', 'exit']);
        handlers.SIGTERM();
        expect(fs.existsSync(file + '.lock')).toBe(false);
        expect(proc.exit).toHaveBeenCalledWith(143);
        handlers.SIGINT();
        expect(proc.exit).toHaveBeenCalledWith(130);
        handlers.exit();
        const again = rl.fileStore(file, {lock: true});
        again.release();
        // The default liveness check: process 1 always runs (refused); a process id far above any in use does not
        fs.writeFileSync(file + '.lock', '1');
        expect(() => rl.fileStore(file, {lock: true})).toThrow(/in use by process 1 /);
        fs.writeFileSync(file + '.lock', '2147483646');
        rl.fileStore(file, {lock: true}).release();
        const quiet = {on: jest.fn()};
        rl.releaseOnExit(rl.memoryStore(), quiet);
        rl.releaseOnExit(null, quiet);
        expect(quiet.on).not.toHaveBeenCalled();
    });
});

describe('TradeManager host contract', () => {
    test('the risk-limit methods are on the TradeManager and delegated by TradingLogic', () => {
        for (const name of ['entryRiskRefusal', 'enforceRiskLimits', 'openRiskFraction', 'openPositionCount']) {
            expect(typeof TradeManager.prototype[name]).toBe('function');
            expect(typeof TradingLogic.prototype[name]).toBe('function');
        }
    });
});

describe('in-process forward clock jump detection (#168)', () => {
    test('halts with clock-skew when wall clock jumps forward relative to monotonic clock across a day boundary',
        () => {
        let wall = T;
        let mono = 1000;
        const clock = {now: () => wall};
        const monotonicClock = {now: () => mono};
        const r = new rl.RiskLimits({clock, monotonicClock,
            params: {dayStartHourUtc: 8, maxDailyLossPct: 0.03, maxDrawdownPct: 0.15}, store: rl.memoryStore()});
        r.observeEquity(100);
        r.observeEquity(96); // triggers 3% daily loss pause
        expect(r.state.dailyPausedDay).not.toBeNull();
        // Host wall clock jumps forward by 12 hours while only 5 seconds elapsed monotonically
        wall += 12 * 3600 * 1000;
        mono += 5000;
        r.observeEquity(96);
        expect(r.state.halt).not.toBeNull();
        expect(r.state.halt.limit).toBe('clock-skew');
    });

    test('does not halt when wall clock and monotonic clock advance together', () => {
        let wall = T;
        let mono = 1000;
        const clock = {now: () => wall};
        const monotonicClock = {now: () => mono};
        const r = new rl.RiskLimits({clock, monotonicClock,
            params: {dayStartHourUtc: 8, maxDailyLossPct: 0.03, maxDrawdownPct: 0.15}, store: rl.memoryStore()});
        r.observeEquity(100);
        wall += 24 * 3600 * 1000;
        mono += 24 * 3600 * 1000;
        r.observeEquity(100);
        expect(r.state.halt).toBeNull();
    });
});

describe('clock jumps inside a running process (#168)', () => {
    const MIN = 60 * 1000;

    // A wall clock and a monotonic clock the test moves apart; the alerts are collected
    function jumpLimits(overrides = {}, o = {}) {
        const clock = clockAt();
        const mono = {t: 5000, now() { return this.t; }};
        const alerts = [];
        const {r} = limits(overrides, Object.assign({clock, monotonicClock: mono, onAlert: (a) => alerts.push(a)}, o));
        const pass = (ms) => { clock.t += ms; mono.t += ms; };
        return {r, clock, mono, alerts, pass};
    }

    test('on by default: built with only a clock and params, a wall jump of 2 h halts with clock-skew', () => {
        const clock = clockAt();
        const r = new rl.RiskLimits({clock, params: createParams()});
        expect(r.monotonicClock).toBe(rl.MONOTONIC_CLOCK);
        expect(r.maxClockJumpMs).toBe(HOUR);
        r.observeEquity(100);
        expect(r.isHalted()).toBe(false);
        clock.t += 2 * HOUR;
        r.observeEquity(100);
        expect(r.getHalt()).toMatchObject({limit: 'clock-skew'});
    });

    test('the live construction site gets the default monotonic clock; a backtest uses its simulated clock', () => {
        const live = new TradingLogic(exchange(), false, {params: {}, killSwitch: () => null});
        expect(live.riskLimits.monotonicClock).toBe(rl.MONOTONIC_CLOCK);
        const clock = clockAt();
        const backtest = new TradingLogic(exchange(), false, {params: {}, killSwitch: () => null, clock,
            backtest: true});
        expect(backtest.riskLimits.monotonicClock).toBe(clock);
    });

    test('a jump forward across the day boundary halts and does not start the next day or end the pause', () => {
        const {r, clock, mono} = jumpLimits();
        r.observeEquity(100);
        r.observeEquity(96);
        const day = r.getState().dayStart;
        expect(r.entryRefusal(OPEN)).toMatch(/daily loss/);
        clock.t += 21 * HOUR;
        mono.t += 5000;
        r.observeEquity(96);
        expect(r.getHalt()).toMatchObject({limit: 'clock-skew'});
        expect(r.getState().dayStart).toBe(day);
        expect(r.entryRefusal(OPEN)).toMatch(/halted \(clock-skew/);
    });

    test('a jump back of 20 h across the day boundary halts; the pause holds and the day is unchanged', () => {
        const {r, clock, mono} = jumpLimits();
        r.observeEquity(100);
        r.observeEquity(96);
        const day = r.getState().dayStart;
        clock.t -= 20 * HOUR;
        mono.t += 5000;
        r.observeEquity(96);
        expect(r.getHalt()).toMatchObject({limit: 'clock-skew'});
        expect(r.getHalt().reason).toMatch(/moved back/);
        expect(r.getState()).toMatchObject({dayStart: day, dailyPausedDay: day});
        expect(r.entryRefusal(OPEN)).not.toBeNull();
    });

    test('a suspended host (the wall clock moves 3 h, the monotonic clock does not) halts', () => {
        const {r, clock} = jumpLimits();
        r.observeEquity(100);
        clock.t += 3 * HOUR;
        r.observeEquity(100);
        expect(r.getHalt()).toMatchObject({limit: 'clock-skew'});
    });

    test('a forward jump during a loss-streak pause halts at the next check; the pause does not end early', () => {
        const {r, clock} = jumpLimits({maxDailyLossPct: 0.2});
        r.observeEquity(1);
        for (let i = 0; i < 5; i++) {
            r.recordTradeResult(-1);
        }
        clock.t += DEFAULT_PARAMS.lossStreakPauseMs;
        expect(r.activeTrip()).toMatch(/halted \(clock-skew/);
    });

    test('a jump of exactly maxClockJumpMs does not halt; 1 ms more does, either way', () => {
        for (const sign of [1, -1]) {
            const under = jumpLimits({}, {maxClockJumpMs: 10 * MIN});
            under.r.observeEquity(100);
            under.clock.t += sign * 10 * MIN;
            under.r.observeEquity(100);
            expect(under.r.isHalted()).toBe(false);
            const over = jumpLimits({}, {maxClockJumpMs: 10 * MIN});
            over.r.observeEquity(100);
            over.clock.t += sign * (10 * MIN + 1);
            over.r.observeEquity(100);
            expect(over.r.getHalt()).toMatchObject({limit: 'clock-skew'});
        }
    });

    test('both clocks moving together for days never halts, and the trading day still rolls', () => {
        const {r, pass} = jumpLimits();
        r.observeEquity(100);
        const day = r.getState().dayStart;
        for (let i = 0; i < 3 * 24; i++) {
            pass(HOUR);
            r.observeEquity(100);
            r.activeTrip();
        }
        expect(r.isHalted()).toBe(false);
        expect(r.getState().dayStart).toBe(day + 3 * DAY);
    });

    test('drift is measured between checks only: 59 min a check, 10 checks, no halt', () => {
        const {r, clock, mono} = jumpLimits();
        r.observeEquity(100);
        for (let i = 0; i < 10; i++) {
            clock.t += 2 * HOUR;
            mono.t += HOUR + MIN;
            r.observeEquity(100);
        }
        expect(r.isHalted()).toBe(false);
    });

    test('a halt in force is kept: a clock jump neither replaces it nor alerts again', () => {
        const {r, clock, alerts} = jumpLimits();
        r.observeEquity(100);
        r.observeEquity(80);
        expect(r.getHalt()).toMatchObject({limit: 'drawdown'});
        const count = alerts.length;
        clock.t += 5 * HOUR;
        r.observeEquity(80);
        r.activeTrip();
        expect(r.getHalt()).toMatchObject({limit: 'drawdown'});
        expect(alerts).toHaveLength(count);
    });

    test('after a clock-skew halt the anchor moves: equity is tracked again and nothing alerts again', () => {
        const {r, clock, alerts, pass} = jumpLimits();
        r.observeEquity(100);
        clock.t += 2 * HOUR;
        r.observeEquity(100);
        expect(alerts.filter((a) => a.limit === 'clock-skew')).toHaveLength(1);
        pass(HOUR);
        r.observeEquity(120);
        r.activeTrip();
        // The check passed (both clocks moved together), so the reading reached the high-water mark
        expect(r.getState().highWater).toBe(120);
        expect(alerts.filter((a) => a.limit === 'clock-skew')).toHaveLength(1);
        expect(r.getHalt()).toMatchObject({limit: 'clock-skew'});
    });

    test('a clock-skew halt cleared with the clear-halt script does not trip again after the restart', () => {
        const file = path.join(tmpDir(), 'risk-state.json');
        const clock = clockAt();
        const mono = {t: 5000, now() { return this.t; }};
        const r = new rl.RiskLimits({clock, monotonicClock: mono, params: createParams(), store: rl.fileStore(file)});
        r.observeEquity(100);
        clock.t += 2 * HOUR;
        r.observeEquity(100);
        expect(r.getHalt()).toMatchObject({limit: 'clock-skew'});
        expect(clearHaltScript.main(['--state', file, '--clear', '--by', 'Owner', '--confirm', 'clock-skew'],
            {now: () => clock.t, print: () => {}})).toBe(0);
        // The restart: a new process, so a new monotonic clock that starts again
        const mono2 = {t: 0, now() { return this.t; }};
        const r2 = new rl.RiskLimits({clock, monotonicClock: mono2, params: createParams(),
            store: rl.fileStore(file)});
        r2.observeEquity(100);
        for (let i = 0; i < 48; i++) {
            clock.t += HOUR;
            mono2.t += HOUR;
            r2.observeEquity(100);
        }
        expect(r2.isHalted()).toBe(false);
    });

    test.each([
        ['NaN', NaN], ['null', null], ['a string', '3600000'], ['0', 0], ['a negative number', -1],
        ['more than a day', DAY + 1], ['Infinity', Infinity]
    ])('maxClockJumpMs of %s is refused', (name, value) => {
        expect(() => new rl.RiskLimits({clock: clockAt(), params: createParams(), maxClockJumpMs: value}))
            .toThrow(/maxClockJumpMs/);
    });

    test.each([
        ['null', null], ['an object without now()', {}], ['a now() that returns NaN', {now: () => NaN}],
        ['a now() that returns a string', {now: () => '5'}], ['a now() that returns a bigint', {now: () => 5n}]
    ])('a monotonicClock of %s is refused', (name, value) => {
        expect(() => new rl.RiskLimits({clock: clockAt(), params: createParams(), monotonicClock: value}))
            .toThrow(/monotonicClock/);
    });

    test.each([
        ['returns NaN', (m) => { m.now = () => NaN; }],
        ['returns Infinity', (m) => { m.now = () => Infinity; }],
        ['throws', (m) => { m.now = () => { throw new Error('clock gone'); }; }]
    ])('a monotonic reading that later %s halts (fail closed)', (name, breakIt) => {
        const {r, mono} = jumpLimits();
        r.observeEquity(100);
        breakIt(mono);
        expect(r.activeTrip()).toMatch(/halted \(clock-skew: a clock reading is not a finite number/);
    });

    test('a wall reading that is not a finite number halts (fail closed)', () => {
        const {r, clock} = jumpLimits();
        r.observeEquity(100);
        clock.t = NaN;
        expect(r.activeTrip()).toMatch(/halted \(clock-skew/);
    });
});

describe('atomic stale-lock takeover (#167)', () => {
    function makeMemFs(initial = {}) {
        const files = new Map(Object.entries(initial));
        return {
            files,
            existsSync: (f) => files.has(f),
            readFileSync: (f) => {
                if (!files.has(f)) {
                    const err = new Error(`ENOENT: ${f}`);
                    err.code = 'ENOENT';
                    throw err;
                }
                return files.get(f);
            },
            writeFileSync: (f, data, opts = {}) => {
                if (opts && opts.flag === 'wx' && files.has(f)) {
                    const err = new Error(`EEXIST: ${f}`);
                    err.code = 'EEXIST';
                    throw err;
                }
                files.set(f, String(data));
            },
            linkSync: (from, to) => {
                if (!files.has(from)) {
                    const err = new Error(`ENOENT: ${from}`);
                    err.code = 'ENOENT';
                    throw err;
                }
                if (files.has(to)) {
                    const err = new Error(`EEXIST: ${to}`);
                    err.code = 'EEXIST';
                    throw err;
                }
                files.set(to, files.get(from));
            },
            renameSync: (from, to) => {
                if (!files.has(from)) {
                    const err = new Error(`ENOENT: ${from}`);
                    err.code = 'ENOENT';
                    throw err;
                }
                files.set(to, files.get(from));
                files.delete(from);
            },
            unlinkSync: (f) => {
                if (!files.has(f)) {
                    const err = new Error(`ENOENT: ${f}`);
                    err.code = 'ENOENT';
                    throw err;
                }
                files.delete(f);
            }
        };
    }

    test('concurrent stale-lock takeover allows only one winner', () => {
        const file = path.join(tmpDir(), 'risk-state.json');
        const lockPath = `${file}.lock`;
        const memFs = makeMemFs({[lockPath]: '99999'});
        let reads = 0;
        const origRead = memFs.readFileSync;
        memFs.readFileSync = (f, enc) => {
            const val = origRead(f, enc);
            reads += 1;
            // Interleave: right after process A reads the stale pid, process B completes its takeover
            if (reads === 1) {
                rl.fileStore(file, {
                    lock: true,
                    pid: 222,
                    isAlive: (p) => p === 222,
                    heldLocks: new Set(),
                    fs: memFs,
                    wait: () => {}
                });
            }
            return val;
        };
        // Process A saw the stale pid before process B took over; A must not overwrite B's live lock
        expect(() => rl.fileStore(file, {
            lock: true,
            pid: 111,
            isAlive: (p) => p === 222,
            heldLocks: new Set(),
            fs: memFs,
            wait: () => {}
        })).toThrow(/in use|already/i);
        expect(memFs.files.get(lockPath)).toMatch(lockToken(222));
    });

    test('an initially empty lock file populated by a live creator during bounded re-reads refuses takeover', () => {
        const file = path.join(tmpDir(), 'risk-state.json');
        const lockPath = `${file}.lock`;
        const memFs = makeMemFs({[lockPath]: ''});
        let waits = 0;
        expect(() => rl.fileStore(file, {
            lock: true,
            pid: 333,
            isAlive: (p) => p === 444,
            heldLocks: new Set(),
            fs: memFs,
            wait: () => {
                waits += 1;
                if (waits === 2) {
                    memFs.files.set(lockPath, '444');
                }
            }
        })).toThrow(/in use by process 444/);
        expect(waits).toBeGreaterThanOrEqual(2);
        expect(memFs.files.get(lockPath)).toBe('444');
    });

    test('an empty lock file that stays empty after bounded re-reads is taken over atomically', () => {
        const file = path.join(tmpDir(), 'risk-state.json');
        const lockPath = `${file}.lock`;
        const memFs = makeMemFs({[lockPath]: ''});
        let waits = 0;
        const store = rl.fileStore(file, {
            lock: true,
            pid: 555,
            isAlive: () => false,
            heldLocks: new Set(),
            fs: memFs,
            wait: () => { waits += 1; }
        });
        expect(waits).toBeGreaterThan(0);
        expect(memFs.files.get(lockPath)).toMatch(lockToken(555));
        store.release();
    });

    // A copy of `fsys` that runs `preempt` just before its `at`-th file system call (another process running then)
    function preemptAt(fsys, at, preempt) {
        let calls = 0;
        const hooked = {};
        Object.keys(fsys).filter((k) => typeof fsys[k] === 'function').forEach((k) => {
            hooked[k] = (...args) => {
                calls += 1;
                if (calls === at) {
                    preempt();
                }
                return fsys[k](...args);
            };
        });
        return hooked;
    }

    test('every nested interleaving of three stores taking over one stale lock leaves exactly one holder', () => {
        const file = '/state/risk-state.json';
        const lockPath = `${file}.lock`;
        const live = (p) => [111, 222, 333].includes(p);
        const failures = [];
        // Store 111 starts; store 222 starts just before 111's k-th file system call; store 333 starts just before
        // 222's j-th call and runs whole. So 111 is preempted by 222, and 222 by 333, at every pair of points: each
        // loop stops only once its preemption point is past the preempted store's last call.
        let runs = 0;
        for (let k = 1, kFired = true; kFired; k += 1) {
            kFired = false;
            for (let j = 1, jFired = true; jFired; j += 1) {
                jFired = false;
                runs += 1;
                const memFs = makeMemFs({[lockPath]: '99999'});
                const holders = [];
                const errors = [];
                const run = (pid, fsys) => {
                    try {
                        rl.fileStore(file, {lock: true, pid, isAlive: live, heldLocks: new Set(), fs: fsys,
                            wait: () => {}});
                        holders.push(pid);
                    } catch (e) {
                        errors.push(e.message);
                    }
                };
                const fs222 = preemptAt(memFs, j, () => {
                    jFired = true;
                    run(333, memFs);
                });
                run(111, preemptAt(memFs, k, () => {
                    kFired = true;
                    run(222, fs222);
                }));
                const ok = holders.length === 1 && parseInt(memFs.files.get(lockPath), 10) === holders[0] &&
                    memFs.files.size === 1 && errors.every((m) => /in use by process|takeover is in progress/.test(m));
                if (!ok) {
                    failures.push({k, j, holders, files: [...memFs.files.entries()], errors});
                }
            }
        }
        expect(failures).toEqual([]);
        expect(runs).toBeGreaterThan(50);
    });

    test('a store started with the pid of a stale lock keeps its lock when a paused taker resumes', () => {
        // The stale lock names pid 99999. Store A (pid 111) judges it stale; before A goes on, store C starts with pid
        // 99999 (a container restarted with the same pid), runs whole and takes the lock. Then A resumes. A must not
        // remove C's lock. Pause point 0 is right after A's liveness check; n > 0 is just before A's n-th call, up to
        // the first point past A's last call.
        const file = '/state/risk-state.json';
        const lockPath = `${file}.lock`;
        const failures = [];
        let fired = true;
        let at = 0;
        for (; fired; at += 1) {
            fired = false;
            const memFs = makeMemFs({[lockPath]: '99999'});
            const running = new Set([111]);
            const holders = [];
            const errors = [];
            let cLock = null;
            const runC = () => {
                fired = true;
                running.add(99999);
                try {
                    rl.fileStore(file, {lock: true, pid: 99999, isAlive: (p) => running.has(p), heldLocks: new Set(),
                        fs: memFs, wait: () => {}});
                    holders.push(99999);
                    cLock = memFs.files.get(lockPath);
                } catch (e) {
                    errors.push(e.message);
                }
            };
            const aliveForA = (p) => {
                const alive = running.has(p);
                if (at === 0 && p === 99999 && !running.has(99999)) {
                    runC(); // A has its answer (not alive); C starts before A acts on it
                }
                return alive;
            };
            try {
                rl.fileStore(file, {lock: true, pid: 111, isAlive: aliveForA, heldLocks: new Set(), wait: () => {},
                    fs: at === 0 ? memFs : preemptAt(memFs, at, runC)});
                holders.push(111);
            } catch (e) {
                errors.push(e.message);
            }
            const lock = memFs.files.get(lockPath);
            const ok = holders.length === 1 && parseInt(lock, 10) === holders[0] && memFs.files.size === 1 &&
                (holders[0] !== 99999 || lock === cLock) &&
                errors.every((m) => /in use by process|takeover is in progress/.test(m));
            if (!ok) {
                failures.push({at, holders, files: [...memFs.files.entries()], errors});
            }
        }
        expect(failures).toEqual([]);
        expect(at).toBeGreaterThan(6);
    });

    test('an interrupted takeover refuses the start until its file is removed by hand', () => {
        const file = path.join(tmpDir(), 'risk-state.json');
        fs.writeFileSync(file + '.lock', '99999');
        fs.writeFileSync(file + '.lock.takeover', '777');
        let waits = 0;
        const io = {lock: true, pid: 222, isAlive: () => false, heldLocks: new Set(), wait: () => { waits += 1; }};
        expect(() => rl.fileStore(file, io)).toThrow(/takeover is in progress or was interrupted .*process 777/);
        expect(waits).toBe(4);
        expect(fs.readFileSync(file + '.lock', 'utf8')).toBe('99999');
        fs.unlinkSync(file + '.lock.takeover');
        const store = rl.fileStore(file, io);
        expect(fs.readFileSync(file + '.lock', 'utf8')).toMatch(lockToken(222));
        expect(fs.readdirSync(path.dirname(file)).sort()).toEqual(['risk-state.json.lock']);
        store.release();
    });

    test('a lock released between the failed create and the read is created again', () => {
        const file = '/state/risk-state.json';
        const lockPath = `${file}.lock`;
        const memFs = makeMemFs({[lockPath]: '111'});
        const read = memFs.readFileSync;
        memFs.readFileSync = (f, enc) => {
            memFs.files.delete(lockPath); // the holder stops cleanly
            return read(f, enc);
        };
        rl.fileStore(file, {lock: true, pid: 222, isAlive: () => true, heldLocks: new Set(), fs: memFs});
        expect(memFs.files.get(lockPath)).toMatch(lockToken(222));
    });

    test('a lock whose content keeps changing is refused after a bounded number of attempts', () => {
        const file = '/state/risk-state.json';
        const lockPath = `${file}.lock`;
        const memFs = makeMemFs({[lockPath]: '90000'});
        let n = 90000;
        const read = memFs.readFileSync;
        memFs.readFileSync = (f, enc) => {
            const val = read(f, enc);
            if (f === lockPath) {
                n += 1;
                memFs.files.set(lockPath, String(n)); // another dead pid each time
            }
            return val;
        };
        expect(() => rl.fileStore(file, {lock: true, pid: 222, isAlive: () => false, heldLocks: new Set(),
            fs: memFs})).toThrow(/could not take the lock .*; try again$/);
        expect([...memFs.files.keys()]).toEqual([lockPath]);
    });

    test('a file system without hard links, or an unreadable lock, refuses the start and leaves no lock', () => {
        const file = '/state/risk-state.json';
        const lockPath = `${file}.lock`;
        const noLinks = makeMemFs();
        noLinks.linkSync = () => {
            const err = new Error('EPERM: operation not permitted, link');
            err.code = 'EPERM';
            throw err;
        };
        expect(() => rl.fileStore(file, {lock: true, pid: 222, heldLocks: new Set(), fs: noLinks})).toThrow(/EPERM/);
        expect(noLinks.files.size).toBe(0);
        const unreadable = makeMemFs({[lockPath]: '111'});
        unreadable.readFileSync = () => {
            const err = new Error('EACCES: permission denied');
            err.code = 'EACCES';
            throw err;
        };
        expect(() => rl.fileStore(file, {lock: true, pid: 222, heldLocks: new Set(), fs: unreadable}))
            .toThrow(/EACCES/);
        expect([...unreadable.files.keys()]).toEqual([lockPath]);
    });

    test('release removes the lock only while it holds this store\'s token', () => {
        const file = '/state/risk-state.json';
        const lockPath = `${file}.lock`;
        const memFs = makeMemFs();
        const store = rl.fileStore(file, {lock: true, pid: 111, heldLocks: new Set(), fs: memFs});
        memFs.files.set(lockPath, '111:111.0.other'); // another store with the same pid took it over meanwhile
        store.release();
        expect(memFs.files.get(lockPath)).toBe('111:111.0.other');
        const unreadable = makeMemFs();
        const held = rl.fileStore(file, {lock: true, pid: 222, heldLocks: new Set(), fs: unreadable});
        unreadable.readFileSync = () => {
            const err = new Error('EACCES: permission denied');
            err.code = 'EACCES';
            throw err;
        };
        held.release();
        expect(unreadable.files.get(lockPath)).toMatch(lockToken(222));
        const own = rl.fileStore(file, {lock: true, pid: 333, heldLocks: new Set(), fs: makeMemFs()});
        own.release();
        own.release();
    });

    test('a takeover file that cannot be removed is logged, and the lock is still taken', () => {
        const file = '/state/risk-state.json';
        const lockPath = `${file}.lock`;
        const memFs = makeMemFs({[lockPath]: '99999'});
        const unlink = memFs.unlinkSync;
        memFs.unlinkSync = (f) => {
            if (f === `${lockPath}.takeover`) {
                const err = new Error('EIO: i/o error, unlink');
                err.code = 'EIO';
                throw err;
            }
            return unlink(f);
        };
        rl.fileStore(file, {lock: true, pid: 222, isAlive: () => false, heldLocks: new Set(), fs: memFs});
        expect(memFs.files.get(lockPath)).toMatch(lockToken(222));
        expect(errorSpy.mock.calls.map((c) => c[0] + '')).toContainEqual(expect.stringMatching(
            /could not remove the takeover file .*risk-state\.json\.lock\.takeover: EIO/));
    });

    test('a temporary lock file whose write fails is removed', () => {
        const file = '/state/risk-state.json';
        const memFs = makeMemFs();
        memFs.writeFileSync = (f) => {
            memFs.files.set(f, '2'); // a partial write, then the disk is full
            const err = new Error('ENOSPC: no space left on device, write');
            err.code = 'ENOSPC';
            throw err;
        };
        expect(() => rl.fileStore(file, {lock: true, pid: 222, heldLocks: new Set(), fs: memFs})).toThrow(/ENOSPC/);
        expect(memFs.files.size).toBe(0);
    });

    test('an empty lock is re-read after a real bounded wait before it is taken over', () => {
        const file = path.join(tmpDir(), 'risk-state.json');
        fs.writeFileSync(file + '.lock', '');
        const started = Date.now();
        const store = rl.fileStore(file, {lock: true, pid: 222, isAlive: () => false, heldLocks: new Set()});
        expect(Date.now() - started).toBeGreaterThanOrEqual(25);
        expect(fs.readFileSync(file + '.lock', 'utf8')).toMatch(lockToken(222));
        store.release();
    });
});
