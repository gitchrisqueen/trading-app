/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Issue #313: the order-event log for test-network runs (docs/order-log.md). One JSON line per order event, appended to
// ORDER_LOG_FILE (absolute, outside the repository, mode 0600) and fsynced before record() returns. ORDER_LOG_ACCOUNT
// names the account (a short label such as `hourly`). With ORDER_LOG_FILE unset the log is inert: it writes nothing.
// A failed write prints one ALERT line and never throws, so it never stops trading. Issue #406 adds the carry shadow's
// own kinds (decision, status, position), the reader readOrderLog and endPartialLine.

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const ACCOUNT_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_TEXT = 200;
// Orders whose last channel state is kept, to drop repeated messages; the oldest is forgotten first
const MAX_TRACKED = 2000;

const BASE = ['atMs', 'account', 'kind', 'source', 'action', 'instrument', 'label', 'order_id', 'side', 'type',
    'amount', 'price'];
const OUTCOME = ['state', 'filled_amount', 'average_price', 'reason'];
// The only keys each kind may carry. Anything else is dropped before the line is written.
const FIELDS = {
    order_sent: BASE,
    order_accepted: BASE.concat(OUTCOME),
    order_refused: BASE.concat(OUTCOME),
    order_update: BASE.concat(OUTCOME),
    fill: BASE.concat(OUTCOME),
    cancel: BASE.concat(OUTCOME)
};
// The carry shadow's lines (issue #406): its daily decision, its STATUS line and the position it confirmed
const SHADOW = ['atMs', 'account', 'kind', 'source', 'mode', 'point_ms'];
FIELDS.decision = SHADOW.concat(['last_row_ms', 'strategy', 'time', 'bar_time', 'close', 'funding_rows', 'coverage',
    'annualised_funding', 'equity', 'current_position', 'direction', 'target_position', 'action', 'reason',
    'order_amount', 'side']);
FIELDS.status = SHADOW.concat(['outcome', 'position', 'target', 'equity_btc', 'detail']);
FIELDS.position = SHADOW.concat(['instrument', 'position', 'target', 'reason']);
const NUMBERS = new Set(['atMs', 'amount', 'price', 'filled_amount', 'average_price', 'point_ms', 'last_row_ms', 'time',
    'bar_time', 'close', 'funding_rows', 'coverage', 'annualised_funding', 'equity', 'current_position', 'direction',
    'target_position', 'order_amount', 'position', 'target', 'equity_btc']);

/**
 * The reason of an error, a Deribit error object or its JSON text: only its code, message and data.reason/param, so
 * nothing else the exchange or the client put in it (an account id, a request) can reach the log.
 */
function reasonText(error) {
    let e = error instanceof Error ? error.message : error;
    if (typeof e === 'string') {
        try {
            e = JSON.parse(e);
        } catch (notJson) {
            return e;
        }
    }
    if (!e || typeof e !== 'object') {
        return String(e);
    }
    const data = e.data && typeof e.data === 'object' ? e.data : {};
    return [e.code, e.message, data.reason, data.param].filter((x) => typeof x === 'string' || typeof x === 'number')
        .join(' ');
}

class OrderLog {
    /**
     * The log the environment asks for: inert when ORDER_LOG_FILE is unset. Throws on a bad setting (a relative path,
     * a path inside the repository, also through a linked directory, a bad account label) and on a path that cannot be
     * opened for append, so a run that asked for a log never starts without one. The file is opened once here.
     * @param {Object} env
     * @param {Object} [options] {fs, now, secrets: strings to redact wherever they appear}
     * @returns {OrderLog}
     */
    static fromEnv(env, options = {}) {
        const file = env && env.ORDER_LOG_FILE;
        if (!file) {
            return new OrderLog(Object.assign({}, options, {file: null}));
        }
        const outside = 'ORDER_LOG_FILE must be an absolute path outside the repository';
        if (!path.isAbsolute(String(file))) {
            throw new Error(outside);
        }
        if (!ACCOUNT_PATTERN.test(env.ORDER_LOG_ACCOUNT || '')) {
            throw new Error('ORDER_LOG_ACCOUNT must be a short label: lower-case letters, digits, - or _');
        }
        const fileSystem = options.fs || fs;
        const log = new OrderLog(Object.assign({}, options, {file: String(file), account: env.ORDER_LOG_ACCOUNT}));
        let dir;
        try {
            dir = fileSystem.realpathSync(path.dirname(path.resolve(String(file))));
        } catch (error) {
            throw new Error(`ORDER_LOG_FILE is not writable: ${error.message}`);
        }
        const fromRoot = path.relative(fs.realpathSync(REPO_ROOT), dir);
        if (fromRoot !== '..' && !fromRoot.startsWith('..' + path.sep)) {
            throw new Error(outside);
        }
        try {
            fileSystem.closeSync(log._open());
        } catch (error) {
            throw new Error(`ORDER_LOG_FILE is not writable: ${error.message}`);
        }
        return log;
    }

    constructor({file = null, account = null, fs: fileSystem = fs, now = Date.now, secrets = []}) {
        this._file = file;
        this._account = account;
        this._fs = fileSystem;
        this._now = now;
        this._secrets = secrets.filter((s) => typeof s === 'string' && s.length >= 4);
        this._seen = new Map();
        this._dirSynced = false;
    }

    get enabled() {
        return this._file !== null;
    }

    /**
     * Append one event. Never throws.
     * @param {string} kind - a key of FIELDS
     * @param {Object} fields
     */
    record(kind, fields) {
        if (!this.enabled) {
            return;
        }
        try {
            const allowed = FIELDS[kind];
            if (!allowed) {
                throw new Error(`unknown kind ${kind}`);
            }
            const line = {};
            const all = Object.assign({}, fields, {atMs: this._now(), account: this._account, kind: kind});
            for (const key of allowed) {
                const value = this._clean(key, all[key]);
                if (value !== undefined) {
                    line[key] = value;
                }
            }
            this._append(JSON.stringify(line) + '\n');
        } catch (error) {
            const reason = this._text((error && error.message) || error);
            console.error(error && error.written ?
                `[OrderLog] ALERT | Order event (${kind}): the line is written and the directory sync failed: ` +
                `${reason}. Trading continues.` :
                `[OrderLog] ALERT | Could not write an order event (${kind}): ${reason}. ` +
                'Trading continues; this event is not on disk.');
        }
    }

    /**
     * Record one `user.orders` channel message: an order or a list of orders. Each order gives a `fill` line when its
     * filled amount rose, a `cancel` or `order_refused` line when it reached the `cancelled` or `rejected` state,
     * and an `order_update` line otherwise. A message identical to the order's last one is dropped. Never throws.
     * Order states per the Deribit API: open, filled, rejected, cancelled, untriggered.
     */
    recordChannel(data) {
        if (!this.enabled) {
            return;
        }
        for (const order of (Array.isArray(data) ? data : [data])) {
            if (order && typeof order === 'object') {
                this._recordOrder(order);
            }
        }
    }

    _recordOrder(o) {
        const state = o.order_state;
        const filled = typeof o.filled_amount === 'number' ? o.filled_amount : 0;
        const snapshot = JSON.stringify([state, o.filled_amount, o.amount, o.price, o.trigger_price,
            o.cancel_reason]);
        const id = o.order_id === undefined ? null : String(o.order_id);
        const prev = id === null ? undefined : this._seen.get(id);
        if (prev && prev.snapshot === snapshot) {
            return;
        }
        if (id !== null) {
            this._seen.delete(id);
            this._seen.set(id, {snapshot: snapshot, state: state, filled: filled});
            if (this._seen.size > MAX_TRACKED) {
                this._seen.delete(this._seen.keys().next().value);
            }
        }
        const fields = {source: 'channel', instrument: o.instrument_name, label: o.label, order_id: o.order_id,
            side: o.direction, type: o.order_type, amount: o.amount,
            price: typeof o.price === 'number' ? o.price : o.trigger_price, state: state,
            filled_amount: o.filled_amount, average_price: o.average_price, reason: o.cancel_reason};
        const filledMore = filled > (prev ? prev.filled : 0);
        const newState = !prev || prev.state !== state;
        if (filledMore) {
            this.record('fill', fields);
        }
        if (newState && state === 'cancelled') {
            this.record('cancel', fields);
        } else if (newState && state === 'rejected') {
            this.record('order_refused', fields);
        } else if (!filledMore) {
            this.record('order_update', fields);
        }
    }

    _clean(key, value) {
        if (value === undefined || value === null) {
            return undefined;
        }
        if (key === 'reason') {
            return this._text(reasonText(value));
        }
        if (NUMBERS.has(key)) {
            return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
        }
        return this._text(value);
    }

    /** One line, at most MAX_TEXT characters, with addresses, long tokens and the given secrets redacted. */
    _text(value) {
        let text = String(value);
        for (const secret of this._secrets) {
            text = text.split(secret).join('[redacted]');
        }
        // Bounded first, so no pattern below runs on a long input
        text = text.slice(0, 4 * MAX_TEXT).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
            .replace(/[\w.+-]{0,64}@[\w.-]{1,255}/g, '[redacted]')
            .replace(/[A-Za-z0-9_\-+/=.]{32,}/g, '[redacted]');
        return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
    }

    _open() {
        const c = fs.constants;
        // O_NOFOLLOW: never write through a link planted at the path
        return this._fs.openSync(this._file, c.O_WRONLY | c.O_APPEND | c.O_CREAT | c.O_NOFOLLOW, 0o600);
    }

    /**
     * Ends a last line left without its newline (a writer killed mid-line, issue #406), so the next line starts on
     * its own. Throws when the file cannot be read.
     */
    endPartialLine() {
        if (!this.enabled) {
            return;
        }
        const fd = this._fs.openSync(this._file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        const last = Buffer.alloc(1);
        try {
            const size = this._fs.fstatSync(fd).size;
            if (size === 0 || (this._fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] === 0x0a)) {
                return;
            }
        } finally {
            this._fs.closeSync(fd);
        }
        this._append('\n');
    }

    _append(line) {
        const fd = this._open();
        try {
            this._fs.fchmodSync(fd, 0o600);
            const bytes = Buffer.from(line);
            // Issue #406: a short write is continued until the whole line, newline included, is written
            for (let offset = 0; offset < bytes.length;) {
                const n = this._fs.writeSync(fd, bytes, offset, bytes.length - offset);
                if (!(n > 0)) {
                    throw new Error('a write made no progress');
                }
                offset += n;
            }
            this._fs.fsyncSync(fd);
        } finally {
            this._fs.closeSync(fd);
        }
        if (!this._dirSynced) {
            // The first line may have created the file: make its directory entry durable too
            try {
                const dir = this._fs.openSync(path.dirname(this._file), fs.constants.O_RDONLY);
                try {
                    this._fs.fsyncSync(dir);
                } finally {
                    this._fs.closeSync(dir);
                }
            } catch (error) {
                throw Object.assign(new Error(error.message), {written: true});
            }
            this._dirSynced = true;
        }
    }
}

/**
 * Every complete line of an order log, oldest first (issue #406). A line that is not a JSON object is skipped with
 * one ALERT; so is a last line without its newline (the writer was killed mid-line). A missing file is no line.
 * @param {string} file
 * @param {Object} [options] {alert: receives each ALERT line (default console.error), fs}
 * @returns {Array<Object>}
 */
function readOrderLog(file, {alert = console.error, fs: fileSystem = fs} = {}) {
    let text;
    try {
        text = fileSystem.readFileSync(file, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') {
            return [];
        }
        throw error;
    }
    const parts = text.split('\n');
    if (parts.pop() !== '') {
        alert('[OrderLog] ALERT | The last line of the order log has no newline (the writer stopped mid-line); ' +
            'it is skipped.');
    }
    const lines = [];
    parts.forEach((part, i) => {
        let value = null;
        try {
            value = JSON.parse(part);
        } catch (notJson) {
            // reported below
        }
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            lines.push(value);
        } else {
            alert(`[OrderLog] ALERT | Line ${i + 1} of the order log is not JSON (a writer killed mid-line leaves ` +
                'such a line); it is skipped.');
        }
    });
    return lines;
}

module.exports = {OrderLog, FIELDS, readOrderLog};
