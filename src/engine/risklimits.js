/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Risk limits (task T24, docs/risk-limits.md). Hard limits that fail closed: a daily loss limit, a drawdown stop,
// a ceiling on open positions and on total open risk, a loss-streak pause, engine-health limits (handler errors,
// a stuck handler, failed closes and cancels) and a kill switch.
//
// The rules here are pure and read time only through the injected clock. The only I/O is the state store (a
// memory store by default; `fileStore` for a live run) and the optional kill-switch check, both injected, so a
// test or a replay controls them. The TradeManager asks `entryRefusal` before every entry it places; nothing here
// ever blocks a protective order (stop, target, close).
//
// Two responses:
//   pause - no new brackets are queued or placed; resting (unfilled) entries are cancelled; open positions keep
//           their protective orders and are managed as normal. Ends by itself (next trading day, or after the
//           loss-streak pause).
//   halt  - a pause that does not end by itself: it is written to the state file and survives a restart until an
//           operator clears it (`clearHalt`, scripts/risk/clear-halt.js). Open positions keep their protective
//           orders and stay managed; `flattenOnHalt` (default off) also closes them at market.

const fs = require('fs');
const path = require('path');
const {performance} = require('perf_hooks');

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const STATE_VERSION = 1;

/**
 * The default monotonic clock, in ms: performance.now(). Setting or stepping the host's wall clock does not move it,
 * so the clock-jump check (#168) compares the wall clock with it.
 */
const MONOTONIC_CLOCK = Object.freeze({now: () => performance.now()});
/** The default for `maxClockJumpMs`: one hour. */
const DEFAULT_MAX_CLOCK_JUMP_MS = HOUR_MS;

/** Lock files this process holds (fileStore with `lock`). */
const HELD_LOCKS = new Set();

/**
 * Release a store's lock when the process stops: on 'exit', and on SIGINT and SIGTERM (then exit with the usual
 * 128 + signal code). A store without a lock is left alone.
 * @param {Object} store
 * @param {Object} [proc] - process (injected for tests)
 */
function releaseOnExit(store, proc = process) {
    if (!store || typeof store.release !== 'function') {
        return;
    }
    proc.on('exit', () => store.release());
    for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
        proc.on(signal, () => {
            store.release();
            proc.exit(code);
        });
    }
}

/** The repository root. The state file must never be inside it. */
const REPO_ROOT = path.resolve(__dirname, '..', '..');

/**
 * Allowed range of each risk parameter. Every value is checked at construction, at `init` and before every entry,
 * so a parameter changed after start-up to something out of range stops entries instead of loosening a limit.
 * Defaults live in src/engine/params.js and are research defaults, untested (docs/risk-limits.md).
 */
const RISK_PARAM_RULES = Object.freeze({
    maxDailyLossPct: {min: 0, max: 0.2, exclusiveMin: true},
    dayStartHourUtc: {min: 0, max: 23, integer: true},
    maxDrawdownPct: {min: 0, max: 0.5, exclusiveMin: true},
    maxOpenPositions: {min: 0, max: 10, integer: true},
    maxOpenRiskPct: {min: 0, max: 0.1, exclusiveMin: true},
    lossStreakLimit: {min: 1, max: 100, integer: true},
    lossStreakPauseMs: {min: MINUTE_MS, max: 7 * DAY_MS},
    maxHandlerErrors: {min: 1, max: 1000, integer: true},
    handlerErrorWindowMs: {min: 1000, max: DAY_MS},
    maxHandlerStuckMs: {min: 1000, max: HOUR_MS},
    maxFailedCloses: {min: 1, max: 100, integer: true},
    closeRetryBaseMs: {min: 0, max: 10 * MINUTE_MS},
    closeRetryMaxMs: {min: 0, max: HOUR_MS},
    maxEquityAgeMs: {min: 1000, max: HOUR_MS},
    flattenOnHalt: {boolean: true}
});

/**
 * Throws naming the first risk parameter that is missing or out of its range.
 * @param {Object} params
 */
function assertRiskParams(params) {
    for (const [name, rule] of Object.entries(RISK_PARAM_RULES)) {
        const value = params ? params[name] : undefined;
        if (rule.boolean) {
            if (typeof value !== 'boolean') {
                throw new Error(`risk limit ${name} must be true or false; got ${JSON.stringify(value)}`);
            }
            continue;
        }
        const ok = typeof value === 'number' && Number.isFinite(value) && value <= rule.max &&
            (rule.exclusiveMin ? value > rule.min : value >= rule.min) && (!rule.integer || Number.isInteger(value));
        if (!ok) {
            throw new Error(`risk limit ${name} must be ${rule.integer ? 'an integer ' : 'a number '}` +
                `${rule.exclusiveMin ? 'above' : 'from'} ${rule.min} to ${rule.max}; got ${JSON.stringify(value)}`);
        }
    }
    if (params.closeRetryMaxMs < params.closeRetryBaseMs) {
        throw new Error('risk limit closeRetryMaxMs must not be below closeRetryBaseMs');
    }
}

/**
 * Start of the trading day that holds `time`: the last `hourUtc`:00 UTC at or before it. Deribit's daily candle
 * opens at 08:00 UTC, the default.
 * @param {number} time - epoch ms
 * @param {number} hourUtc
 * @returns {number}
 */
function tradingDayStart(time, hourUtc) {
    const offset = hourUtc * HOUR_MS;
    return Math.floor((time - offset) / DAY_MS) * DAY_MS + offset;
}

/** A state with no history: no halt, no pause, no high-water mark. */
function freshState() {
    return {
        version: STATE_VERSION, halt: null, highWater: null, dayStart: null, dayStartEquity: null,
        dailyPausedDay: null, lossStreak: 0, streakPausedUntil: null, clearedAt: null, clearedBy: null
    };
}

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const isNumOrNull = (x) => x === null || isNum(x);

/**
 * A state read from the store, checked field by field. Anything unexpected is an error: the caller then halts,
 * because a state it cannot read may be hiding a halt or a lower high-water mark.
 * @param {*} raw
 * @returns {Object}
 */
function validateState(raw) {
    if (!raw || typeof raw !== 'object' || raw.version !== STATE_VERSION) {
        throw new Error(`unknown risk state version ${raw && raw.version}`);
    }
    const s = Object.assign(freshState(), raw);
    if (!isNumOrNull(s.highWater) || !isNumOrNull(s.dayStart) || !isNumOrNull(s.dayStartEquity) ||
        !isNumOrNull(s.dailyPausedDay) || !isNumOrNull(s.streakPausedUntil) || !(Number.isInteger(s.lossStreak) &&
            s.lossStreak >= 0)) {
        throw new Error('risk state has a field that is not a number');
    }
    if (s.halt !== null && (typeof s.halt !== 'object' || typeof s.halt.limit !== 'string')) {
        throw new Error('risk state has a halt record without a limit');
    }
    return s;
}

/** A store kept in memory (backtests and tests). Nothing survives the process. */
function memoryStore(initial = null) {
    let data = initial ? JSON.parse(JSON.stringify(initial)) : null;
    return {
        kind: 'memory',
        load: () => (data ? JSON.parse(JSON.stringify(data)) : null),
        save: (state) => {
            data = JSON.parse(JSON.stringify(state));
        }
    };
}

/**
 * Throws unless `file` is an absolute path outside the repository (so the state is never committed, and a
 * fresh checkout or a `git clean` cannot reset a limit).
 * @param {string} file
 * @param {string} [repoRoot]
 * @returns {string} the resolved path
 */
function assertStatePath(file, repoRoot = REPO_ROOT) {
    if (typeof file !== 'string' || !file || !path.isAbsolute(file)) {
        throw new Error(`the risk state file must be an absolute path; got ${JSON.stringify(file)}`);
    }
    const resolved = path.resolve(file);
    const relative = path.relative(path.resolve(repoRoot), resolved);
    if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
        throw new Error(`the risk state file ${resolved} is inside the repository; put it outside it`);
    }
    return resolved;
}

/**
 * A store in a JSON file outside the repository. A missing file is a first run (no state). A file that exists
 * but cannot be read or parsed throws, and the RiskLimits that loads it halts. Writes go to a temporary file
 * first and are renamed into place, so a crash mid-write leaves the old state.
 * @param {string} file - absolute path, outside the repository
 * @param {Object} [io] - {fs, repoRoot}: injected for tests
 */
function fileStore(file, io = {}) {
    const fsys = io.fs || fs;
    const resolved = assertStatePath(file, io.repoRoot);
    const lockPath = `${resolved}.lock`;
    const held = io.heldLocks || HELD_LOCKS;
    let locked = false;
    let token = null;
    if (io.lock) {
        // One engine per state file: a second one would overwrite the first one's halt. The lock file holds the pid
        // and a token unique to this store (`<pid>:<tag>`), so a lock is told apart from a later one with the same pid.
        // A second store in this process is refused from the in-process set. A lock left by a process that no
        // longer runs is taken over, and so is one holding this process's own pid that this process does not hold
        // (a container restarted with the same pid).
        if (held.has(lockPath)) {
            throw new Error(`the risk state file ${resolved} is already in use in this process` +
                ` (lock ${lockPath}); run one engine per state file`);
        }
        const pid = io.pid || process.pid;
        const alive = io.isAlive || ((p) => {
            try {
                process.kill(p, 0);
                return true;
            } catch (e) {
                return e.code === 'EPERM';
            }
        });
        const sleep = io.wait || ((ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
        const tag = `${pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
        token = `${pid}:${tag}`;
        const removeQuietly = (target) => {
            try {
                fsys.unlinkSync(target);
            } catch (e) {
                // already gone
            }
        };
        // Creates `target` holding this store's token, or returns false when it exists. The token is written to a
        // private file first and hard-linked to `target`; link fails with EEXIST when `target` exists, so exactly one
        // process creates it, and it is never seen empty or half written.
        const publish = (target) => {
            const tmp = `${target}.${tag}.tmp`;
            try {
                fsys.writeFileSync(tmp, token, {flag: 'wx', mode: 0o600});
                try {
                    fsys.linkSync(tmp, target);
                    return true;
                } catch (e) {
                    if (e.code === 'EEXIST') {
                        return false;
                    }
                    throw e;
                }
            } finally {
                removeQuietly(tmp);
            }
        };
        const readRaw = (target) => {
            try {
                return String(fsys.readFileSync(target, 'utf8')).trim();
            } catch (e) {
                if (e.code === 'ENOENT') {
                    return null;
                }
                throw e;
            }
        };
        // An empty or unparsable lock may be a writer between its create and its write (versions before #167 wrote
        // in two steps): read it again after a short bounded wait before judging it.
        const readSettled = () => {
            let raw = readRaw(lockPath);
            for (let i = 0; raw !== null && !(parseInt(raw, 10) > 0) && i < 3; i += 1) {
                sleep(10);
                raw = readRaw(lockPath);
            }
            return raw;
        };
        const takeoverPath = `${lockPath}.takeover`;
        let acquired = false;
        for (let attempt = 0; !acquired && attempt < 4; attempt += 1) {
            if (publish(lockPath)) {
                acquired = true;
                break;
            }
            const seen = readSettled();
            if (seen === null) {
                continue; // released meanwhile: try to create it again
            }
            const holder = parseInt(seen, 10);
            if (Number.isInteger(holder) && holder > 0 && holder !== pid && alive(holder)) {
                throw new Error(`the risk state file ${resolved} is in use by process ${holder}` +
                    ` (lock ${lockPath}); run one engine per state file`);
            }
            // A stale lock is removed only by the process that holds `<lock>.takeover`, and only while it still
            // holds what was judged stale: the same content, and every lock this version writes carries a unique
            // token, so a lock created meanwhile by a process with the stale pid differs. A lock is never replaced
            // in place: a fresh one appears only through publish, which fails if any lock exists. So two takers
            // cannot both win, and a live lock created meanwhile is never removed.
            if (!publish(takeoverPath)) {
                sleep(10);
                continue;
            }
            try {
                if (readRaw(lockPath) === seen) {
                    fsys.unlinkSync(lockPath);
                    acquired = publish(lockPath); // false: another process created it after the unlink
                }
            } finally {
                try {
                    fsys.unlinkSync(takeoverPath);
                } catch (e) {
                    // Left behind, it makes every later start that finds a stale lock refuse: say why
                    console.error(`[risklimits] could not remove the takeover file ${takeoverPath}: ${e.message};` +
                        ' remove it by hand once no other engine is starting');
                }
            }
        }
        if (!acquired) {
            const taker = readRaw(takeoverPath);
            throw new Error(`could not take the lock ${lockPath} of the risk state file ${resolved}` +
                (taker === null ? '; try again' : `: a takeover is in progress or was interrupted (${takeoverPath}` +
                    ` names process ${parseInt(taker, 10) || taker}); if no engine runs, remove that file by hand`));
        }
        locked = true;
        held.add(lockPath);
    }
    return {
        kind: 'file',
        path: resolved,
        /** Remove the lock (a clean stop), only while it still holds this store's token. */
        release: () => {
            if (locked) {
                locked = false;
                held.delete(lockPath);
                try {
                    if (String(fsys.readFileSync(lockPath, 'utf8')).trim() === token) {
                        fsys.unlinkSync(lockPath);
                    }
                } catch (e) {
                    // already gone, or unreadable: never remove a lock that may not be ours
                }
            }
        },
        load: () => {
            if (!fsys.existsSync(resolved)) {
                return null;
            }
            return JSON.parse(fsys.readFileSync(resolved, 'utf8'));
        },
        save: (state) => {
            const tmp = `${resolved}.tmp`;
            fsys.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', {mode: 0o600});
            fsys.renameSync(tmp, resolved);
        }
    };
}

/**
 * The kill switch: set when the environment variable `envName` holds a value other than '', '0', 'false' or 'no',
 * or when the file `file` exists. Never throws; an error reading either counts as set (fail closed).
 * @param {{env: Object, envName: string, file: (string|null), fs: Object}} o
 * @returns {function(): (string|null)} what tripped it, or null
 */
function killSwitchCheck({env = process.env, envName = 'TRADING_KILL_SWITCH', file = null, fs: fsys = fs} = {}) {
    return () => {
        try {
            const value = env ? env[envName] : undefined;
            if (value !== undefined && !['', '0', 'false', 'no'].includes(String(value).trim().toLowerCase())) {
                return `environment variable ${envName} is set`;
            }
            if (file && fsys.existsSync(file)) {
                return `kill-switch file ${file} exists`;
            }
            return null;
        } catch (e) {
            return `kill switch could not be read (${e && e.message})`;
        }
    };
}

const pct = (x) => `${(x * 100).toFixed(2)}%`;

class RiskLimits {

    /**
     * @param {Object} o
     * @param {{now: function(): number}} o.clock
     * @param {Object} o.params - the engine parameters (src/engine/params.js); read on every call
     * @param {Object} [o.store] - {load(), save(state)}; default memoryStore()
     * @param {function(): (string|null)} [o.killSwitch] - default: never set
     * @param {function(Object): void} [o.onAlert] - called with every alert; errors in it are ignored
     * @param {{now: function(): number}} [o.monotonicClock] - a clock in ms that changes to the host's wall clock do
     *     not move; default performance.now(). A backtest passes its simulated clock, which then never disagrees
     * @param {number} [o.maxClockJumpMs] - the most, in ms, that `clock` and `monotonicClock` may move apart between
     *     two checks before the engine halts with `clock-skew`; above 0 and at most one day; default one hour
     */
    constructor({clock, params, store = memoryStore(), killSwitch = () => null, onAlert = null,
        monotonicClock = MONOTONIC_CLOCK, maxClockJumpMs = DEFAULT_MAX_CLOCK_JUMP_MS} = {}) {
        if (!clock || typeof clock.now !== 'function') {
            throw new TypeError('RiskLimits: clock must have a now() method');
        }
        if (onAlert !== null && typeof onAlert !== 'function') {
            throw new TypeError('RiskLimits: onAlert must be a function');
        }
        // The clock-jump check fails closed: no way to turn it off, and a bad setting stops the start
        const mono = monotonicClock && typeof monotonicClock.now === 'function' ? monotonicClock.now() : undefined;
        if (!isNum(mono)) {
            throw new TypeError('RiskLimits: monotonicClock must have a now() method that returns a finite number' +
                ' of ms');
        }
        if (!(isNum(maxClockJumpMs) && maxClockJumpMs > 0 && maxClockJumpMs <= DAY_MS)) {
            throw new TypeError(`RiskLimits: maxClockJumpMs must be a number of ms above 0 and at most ${DAY_MS}` +
                ` (one day); got ${String(maxClockJumpMs)}`);
        }
        this.clock = clock;
        this.monotonicClock = monotonicClock;
        this.maxClockJumpMs = maxClockJumpMs;
        // Both clocks at the last check; moved to every check (see _checkClock)
        this._clockAnchor = {wall: clock.now(), mono: mono};
        this.params = params;
        this.store = store;
        this.killSwitch = killSwitch;
        this.onAlert = onAlert;
        this.equity = NaN;
        this._handlerErrors = [];
        this._retry = {
            close: {failed: 0, nextAt: -Infinity, lastAt: -Infinity},
            cancel: {failed: 0, nextAt: -Infinity, lastAt: -Infinity}
        };
        this._loadState();
    }

    _loadState() {
        let raw;
        try {
            raw = this.store.load();
            this.state = raw === null || raw === undefined ? freshState() : validateState(raw);
        } catch (e) {
            // A state that cannot be read may hold a halt: halt (fail closed). Not saved, so the file is kept as is
            // for the operator to inspect.
            this.state = freshState();
            this.state.halt = {limit: 'state-file', reason: `risk state could not be read: ${e && e.message}`,
                at: this.clock.now()};
            this._readOnly = true;
            this._alert('state-file', 'unreadable', 'readable', 'halt (refusing every entry until cleared)',
                this.state.halt.reason);
            return;
        }
        if (this.state.halt) {
            this._alert(this.state.halt.limit, this.state.halt.measured, this.state.halt.threshold,
                'halt carried over from the state file (refusing every entry until an operator clears it)',
                this.state.halt.reason);
        }
    }

    _save() {
        if (this._readOnly) {
            // The file could not be read: never overwrite it, so the operator sees what was there
            return;
        }
        try {
            // A halt already on disk (another writer, or an earlier run's) is never overwritten by a state without
            // one: it is adopted. An unreadable file here counts as a failed write (below).
            const disk = this.store.load();
            if (disk && disk.halt && !this.state.halt) {
                const adopted = validateState(disk).halt;
                this.state.halt = adopted;
                this._alert(adopted.limit, adopted.measured, adopted.threshold,
                    'halt found in the state file and adopted (refusing every entry until an operator clears it)',
                    adopted.reason);
            }
            this.store.save(this.state);
        } catch (e) {
            // A limit or halt that cannot be written could be lost on a restart: halt in memory and say so, every
            // time a write fails (a halt that is not on disk is the case the operator most needs to see)
            let reason = `risk state could not be written: ${e && e.message}`;
            if (!this.state.halt) {
                this.state.halt = {limit: 'state-file', reason: reason, at: this.clock.now()};
            }
            this._alert('state-file', 'write failed', 'writable', 'halt (in memory only: a restart would not see' +
                ' it; fix the state file before restarting)', reason);
        }
    }

    /**
     * One unmistakable stderr line (printed whatever the debug setting) and the optional onAlert callback.
     */
    _alert(limit, measured, threshold, action, reason) {
        const line = `[TradingLogic.js] RISK LIMIT | ${limit} | measured: ${measured} | threshold: ${threshold}` +
            ` | action: ${action}${reason ? ` | ${reason}` : ''}`;
        try {
            console.error(line);
        } catch (e) {
            // nothing else can report it
        }
        if (this.onAlert) {
            try {
                this.onAlert({limit, measured, threshold, action, reason: reason || null, time: this.clock.now()});
            } catch (e) {
                // a notifier must never stop the engine
            }
        }
    }

    /** True while halted (until an operator clears the halt). */
    isHalted() {
        return this.state.halt !== null;
    }

    /** The halt record, or null. */
    getHalt() {
        return this.state.halt ? Object.assign({}, this.state.halt) : null;
    }

    /** A copy of the persisted state. */
    getState() {
        return JSON.parse(JSON.stringify(this.state));
    }

    /**
     * Halt: refuse every entry until an operator clears it, across restarts. Returns false if already halted.
     */
    halt(limit, measured, threshold, reason) {
        if (this.state.halt) {
            return false;
        }
        this.state.halt = {limit: limit, measured: measured, threshold: threshold, reason: reason || null,
            at: this.clock.now()};
        this._save();
        this._alert(limit, measured, threshold, this.params.flattenOnHalt ?
            'halt (entries refused, resting entries cancelled, positions closed at market: flattenOnHalt)' :
            'halt (entries refused, resting entries cancelled, open positions keep their stops)', reason);
        return true;
    }

    /**
     * The clock-jump check (#168), run before the trading day or a pause is read. Compares how far the wall clock
     * and the monotonic clock moved since the last check. When they differ by more than `maxClockJumpMs`, either
     * way, the wall clock jumped (or the host was suspended), so the trading day and the pauses cannot be trusted:
     * halt with `clock-skew`. A reading that is not a finite number also halts. The anchor moves to every check, so
     * slow drift between the two clocks never adds up, and a halt does not trip again on the next check. A halt
     * already in force is kept and not alerted again (`halt`). Returns true when the clocks disagree.
     * @returns {boolean}
     */
    _checkClock() {
        const wall = this.clock.now();
        let mono;
        try {
            mono = this.monotonicClock.now();
        } catch (e) {
            mono = NaN;
        }
        const wallMoved = wall - this._clockAnchor.wall;
        const monoMoved = mono - this._clockAnchor.mono;
        const drift = wallMoved - monoMoved;
        const threshold = `${this.maxClockJumpMs} ms either way`;
        if (!isNum(drift)) {
            // A reading that is not a finite number: the anchor stays, and the clocks cannot be trusted (fail closed)
            this.halt('clock-skew', 'not a number', threshold, 'a clock reading is not a finite number');
            return true;
        }
        this._clockAnchor = {wall: wall, mono: mono};
        if (Math.abs(drift) <= this.maxClockJumpMs) {
            return false;
        }
        const direction = drift > 0 ? 'forward' : 'back';
        this.halt('clock-skew', `${drift} ms`, threshold, `the wall clock moved ${direction} ${Math.abs(drift)} ms` +
            ' against the monotonic clock since the last check (a clock jump, or a suspended host)');
        return true;
    }

    /** Check the kill switch; set means halt. Returns true when it is set. */
    checkKillSwitch() {
        let tripped = this.killSwitch();
        if (tripped) {
            this.halt('kill-switch', 'set', 'not set', tripped);
            return true;
        }
        return false;
    }

    /**
     * Feed the current equity (settlement currency, realised plus unrealised). Rolls the trading day, raises the
     * high-water mark, and trips the drawdown halt and the daily-loss pause. An equity that is not a positive
     * number is remembered as unknown, and entries are refused until a known one arrives.
     * @param {number} equity
     */
    observeEquity(equity) {
        if (!(isNum(equity) && equity > 0)) {
            this.equity = NaN;
            return;
        }
        this.equity = equity;
        const now = this.clock.now();
        const p = this.params;
        const s = this.state;
        let changed = false;
        if (this._checkClock()) {
            // The wall clock cannot be trusted: do not roll the trading day on it
            return;
        }
        const day = tradingDayStart(now, p.dayStartHourUtc);
        if (s.dayStart !== null && s.dayStart - day > DAY_MS) {
            // The saved trading day is more than a day ahead of the clock: the clock jumped forward once (and the
            // day's baseline was taken then) or is now wrong. Either way the daily limit cannot be trusted
            this.halt('clock-skew', new Date(now).toISOString(), `trading day ${new Date(s.dayStart).toISOString()}`,
                'the saved trading day is more than one day ahead of the clock');
        }
        // A new trading day starts only when the clock passes the next boundary. A clock that moves back never
        // starts a new day, so it cannot reset the day's loss or lift the day's pause.
        if (s.dayStart === null || day > s.dayStart) {
            s.dayStart = day;
            s.dayStartEquity = equity;
            changed = true;
        }
        if (s.highWater === null || equity > s.highWater) {
            s.highWater = equity;
            changed = true;
        }
        if (changed) {
            this._save();
        }
        const drawdown = (s.highWater - equity) / s.highWater;
        if (drawdown >= p.maxDrawdownPct - 1e-12) {
            this.halt('drawdown', pct(drawdown), pct(p.maxDrawdownPct),
                `equity ${equity} is below the high-water mark ${s.highWater}`);
        }
        const dayLoss = (s.dayStartEquity - equity) / s.dayStartEquity;
        if (dayLoss >= p.maxDailyLossPct - 1e-12 && s.dailyPausedDay !== s.dayStart) {
            s.dailyPausedDay = s.dayStart;
            this._save();
            this._alert('daily-loss', pct(dayLoss), pct(p.maxDailyLossPct),
                `pause entries until ${new Date(s.dayStart + DAY_MS).toISOString()} (next trading day)`,
                `equity ${equity}, start of day ${s.dayStartEquity}`);
        }
    }

    /**
     * Record the result of one finished trade (equity change, fees included). A loss adds to the streak; any
     * other result ends it. At `lossStreakLimit` losses in a row, entries pause for `lossStreakPauseMs`.
     * @param {number} pnl
     */
    recordTradeResult(pnl) {
        if (!isNum(pnl)) {
            return;
        }
        const s = this.state;
        s.lossStreak = pnl < 0 ? s.lossStreak + 1 : 0;
        if (s.lossStreak >= this.params.lossStreakLimit) {
            s.streakPausedUntil = this.clock.now() + this.params.lossStreakPauseMs;
            const count = s.lossStreak;
            s.lossStreak = 0;
            this._save();
            this._alert('loss-streak', `${count} losing trades in a row`, `${this.params.lossStreakLimit}`,
                `pause entries until ${new Date(s.streakPausedUntil).toISOString()}`);
            return;
        }
        this._save();
    }

    /** An event handler failed. `maxHandlerErrors` within `handlerErrorWindowMs` halts. */
    recordHandlerError(type) {
        const now = this.clock.now();
        const windowMs = this.params.handlerErrorWindowMs;
        this._handlerErrors.push(now);
        // A clock that moved back keeps the newer entries (they count longer, never shorter)
        this._handlerErrors = this._handlerErrors.filter((t) => t > now - windowMs);
        if (this._handlerErrors.length >= this.params.maxHandlerErrors) {
            this.halt('handler-errors', `${this._handlerErrors.length} errors within ${windowMs} ms`,
                `${this.params.maxHandlerErrors}`, `last failed event: ${type}`);
        }
    }

    /** One event handler has run for `elapsedMs` (real time) without finishing. */
    recordHandlerStuck(type, elapsedMs) {
        this.halt('stuck-handler', `${elapsedMs} ms`, `${this.params.maxHandlerStuckMs} ms`,
            `event ${type} has not finished; every later event waits behind it`);
    }

    /**
     * Record one market close (`kind` 'close') or order cancel ('cancel') attempt. Each kind keeps its own count,
     * so a cancel that works does not hide a close that keeps failing. A success resets that kind's count.
     * `maxFailedCloses` failures in a row of either kind halt. After each failure the next attempt waits: the first
     * retry is immediate (the next poll), then `closeRetryBaseMs`, doubling, at most `closeRetryMaxMs`.
     * @param {boolean} ok
     * @param {string} what - for the alert
     * @param {'close'|'cancel'} [kind]
     */
    recordCloseResult(ok, what, kind = 'cancel') {
        const r = this._retry[kind === 'close' ? 'close' : 'cancel'];
        if (ok) {
            r.failed = 0;
            r.nextAt = -Infinity;
            r.lastAt = -Infinity;
            return;
        }
        r.failed++;
        const delay = r.failed < 2 ? 0 : Math.min(
            this.params.closeRetryBaseMs * Math.pow(2, r.failed - 2), this.params.closeRetryMaxMs);
        r.lastAt = this.clock.now();
        r.nextAt = r.lastAt + delay;
        if (r.failed >= this.params.maxFailedCloses) {
            this.halt('failed-closes', `${r.failed} ${kind === 'close' ? 'market closes' : 'cancels'} failed in a row`,
                `${this.params.maxFailedCloses}`,
                `last: ${what}. Retries continue, at most ${this.params.closeRetryMaxMs} ms apart`);
        }
    }

    /**
     * False while a close or cancel retry must still wait (backoff after failures). A clock that moved back past
     * the last failure allows the retry, so a clock change can never stop the engine retrying a close.
     */
    closeRetryAllowed() {
        const now = this.clock.now();
        return Object.values(this._retry).every((r) => now >= r.nextAt || now < r.lastAt);
    }

    /** Failed attempts in a row: {close, cancel}. */
    getFailedCloses() {
        return {close: this._retry.close.failed, cancel: this._retry.cancel.failed};
    }

    /**
     * The pause or halt in force now, or null: a halt (kill switch included), the daily-loss pause, or the
     * loss-streak pause. A trip cancels resting entries; the other refusals of `blockReason` do not.
     * @returns {string|null}
     */
    activeTrip() {
        this.checkKillSwitch();
        this._checkClock();
        const s = this.state;
        if (s.halt) {
            return `halted (${s.halt.limit}${s.halt.reason ? `: ${s.halt.reason}` : ''})`;
        }
        const now = this.clock.now();
        if (s.dailyPausedDay !== null && s.dailyPausedDay >= tradingDayStart(now, this.params.dayStartHourUtc)) {
            return 'daily loss limit reached: entries paused until the next trading day';
        }
        if (s.streakPausedUntil !== null && now < s.streakPausedUntil) {
            return `loss streak: entries paused until ${new Date(s.streakPausedUntil).toISOString()}`;
        }
        return null;
    }

    /**
     * Why no entry may be placed now whatever its size, or null: invalid risk parameters, a trip (activeTrip), or
     * an unknown equity.
     * @returns {string|null}
     */
    blockReason() {
        try {
            assertRiskParams(this.params);
        } catch (e) {
            return e.message;
        }
        const trip = this.activeTrip();
        if (trip) {
            return trip;
        }
        if (!(this.equity > 0)) {
            return 'equity unknown: the loss limits cannot be checked';
        }
        return null;
    }

    /**
     * The one question asked before every entry: why this entry may not be placed, or null when it may.
     * @param {Object} o
     * @param {number} o.openPositions - positions and active brackets now
     * @param {number} o.openRisk - loss at the stop of the open trades, as a fraction of equity
     * @param {number} o.newRisk - loss at the stop of this entry, as a fraction of equity
     * @returns {string|null}
     */
    entryRefusal({openPositions, openRisk, newRisk}) {
        const blocked = this.blockReason();
        if (blocked) {
            return blocked;
        }
        const p = this.params;
        if (!(Number.isInteger(openPositions) && openPositions >= 0) || openPositions >= p.maxOpenPositions) {
            return `open positions ${openPositions} at the limit of ${p.maxOpenPositions}`;
        }
        const total = openRisk + newRisk;
        if (!isNum(total) || total < 0 || total > p.maxOpenRiskPct + 1e-12) {
            return `open risk ${isNum(total) ? pct(total) : total} would exceed ${pct(p.maxOpenRiskPct)}`;
        }
        return null;
    }
}

/**
 * Clear a halt in a saved state (the operator's deliberate step; scripts/risk/clear-halt.js). Keeps the
 * high-water mark and the day's start equity unless `resetHighWater` is given: without it a drawdown halt trips
 * again on the next equity reading.
 * @param {Object} state
 * @param {{by: string, now: number, resetHighWater: boolean}} o
 * @returns {Object} the new state
 */
function clearHalt(state, {by, now, resetHighWater = false}) {
    if (typeof by !== 'string' || by.trim().length < 2) {
        throw new Error('say who clears the halt (--by "<name>")');
    }
    const s = validateState(state);
    if (!s.halt) {
        throw new Error('the state is not halted: nothing to clear');
    }
    s.lastHalt = s.halt;
    s.halt = null;
    s.clearedAt = now;
    s.clearedBy = by.trim();
    if (resetHighWater) {
        s.highWater = null;
    }
    if (s.lastHalt.limit === 'clock-skew') {
        // The saved trading day is the one that cannot be trusted: start the day again from the next equity reading
        // (the high-water mark stays, so the drawdown stop still measures from it)
        s.dayStart = null;
        s.dayStartEquity = null;
        s.dailyPausedDay = null;
    }
    return s;
}

module.exports = {
    RiskLimits, RISK_PARAM_RULES, assertRiskParams, tradingDayStart, freshState, validateState, memoryStore,
    fileStore, assertStatePath, killSwitchCheck, clearHalt, releaseOnExit, REPO_ROOT, DAY_MS, MONOTONIC_CLOCK,
    DEFAULT_MAX_CLOCK_JUMP_MS
};
