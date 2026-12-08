/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Issue #313: the order-event log. A real Deribit connector on a faked client (`_deribitApi`): no network, no key.

const fs = require('fs');
const os = require('os');
const path = require('path');
const Deribit = require('../src/deribit');
const {OrderLog, FIELDS, readOrderLog} = require('../src/orderlog');

const INSTRUMENT = 'BTC-PERPETUAL';
const CHANNEL = `user.orders.${INSTRUMENT}.100ms`;
const SECRET = 'fake-client-secret-not-a-key';

let dir;
let file;

function makeApi() {
    const handlers = new Map();
    return {
        WSdomain: 'test.deribit.com', authenticated: true, key: 'fakeid', secret: SECRET,
        buy: jest.fn(() => Promise.resolve({result: {order: {order_id: 'B1', order_state: 'open', filled_amount: 0}}})),
        sell: jest.fn(() => Promise.resolve({result: {order: {order_id: 'S1', order_state: 'open'}}})),
        editOrder: jest.fn(() => Promise.resolve({result: {order: {order_id: 'T1', order_state: 'untriggered'}}})),
        cancel_order_by_label: jest.fn(() => Promise.resolve({result: 2})),
        close_position: jest.fn(() => Promise.resolve({result: {order: {order_id: 'C1', order_state: 'filled'}}})),
        subscribe: jest.fn(() => Promise.resolve({result: [CHANNEL]})),
        on: jest.fn((channel, cb) => handlers.set(channel, cb)),
        deliver: (data) => handlers.get(CHANNEL)(data)
    };
}

async function connector(api, env = {ORDER_LOG_FILE: file, ORDER_LOG_ACCOUNT: 'hourly'}, extra = {}) {
    const d = new Deribit(api, false, Object.assign({env: env}, extra));
    await d.loadChalk();
    return d;
}

function lines() {
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
}

const kinds = () => lines().map((l) => l.kind);

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orderlog-'));
    file = path.join(dir, 'orders.jsonl');
});

afterEach(() => {
    // Every line of every test carries only its kind's allowlisted keys
    for (const line of lines()) {
        expect(Object.keys(line).filter((k) => !FIELDS[line.kind].includes(k))).toEqual([]);
    }
    fs.rmSync(dir, {recursive: true, force: true});
    jest.restoreAllMocks();
});

describe('the synchronous path', () => {
    test('a refusal by the exchange: order_sent then order_refused with the reason, once each', async () => {
        const api = makeApi();
        api.buy.mockResolvedValue({error: {code: 10009, message: 'not_enough_funds'}});
        const d = await connector(api);
        await expect(d.placeOrder(INSTRUMENT, 'buy_limit', 100, 90000, 'u1|entry')).rejects.toThrow();
        expect(lines()).toEqual([
            {atMs: expect.any(Number), account: 'hourly', kind: 'order_sent', source: 'call', action: 'place',
                instrument: INSTRUMENT, label: 'u1|entry', side: 'buy', type: 'limit', amount: 100, price: 90000},
            expect.objectContaining({kind: 'order_refused', source: 'call', label: 'u1|entry',
                reason: expect.stringContaining('not_enough_funds')})
        ]);
        expect(d.getRejections()).toHaveLength(1);
    });

    test('a live-gate refusal sends nothing, logs only order_refused, and leaves the gate as it was', async () => {
        const api = makeApi();
        api.WSdomain = 'www.deribit.com';
        const d = await connector(api);
        const gate = d.getLiveGate();
        await expect(d.placeOrder(INSTRUMENT, 'sell_market', 100, 0, 'u2|entry')).rejects.toThrow();
        expect(api.sell).not.toHaveBeenCalled();
        expect(kinds()).toEqual(['order_refused']);
        expect(gate.allowed).toBe(false);
        expect(d.getLiveGate()).toEqual(gate);
    });

    test('an accepted order the exchange later cancels: one line per event, repeats dropped', async () => {
        const api = makeApi();
        const d = await connector(api);
        const seen = [];
        await d.subscribeOrderUpdates(INSTRUMENT, (data) => seen.push(data));
        await d.placeOrder(INSTRUMENT, 'buy_limit', 100, 90000, 'u3|entry');
        const open = {order_id: 'B1', label: 'u3|entry', order_state: 'open', direction: 'buy', order_type: 'limit',
            amount: 100, price: 90000, filled_amount: 0, instrument_name: INSTRUMENT};
        const cancelled = Object.assign({}, open, {order_state: 'cancelled', cancel_reason: 'cancel_on_disconnect'});
        await api.deliver([open]);
        await api.deliver([cancelled]);
        await api.deliver([cancelled]);
        expect(kinds()).toEqual(['order_sent', 'order_accepted', 'order_update', 'cancel']);
        expect(lines()[1]).toEqual(expect.objectContaining({order_id: 'B1', state: 'open', source: 'call'}));
        expect(lines()[3]).toEqual(expect.objectContaining({order_id: 'B1', state: 'cancelled', source: 'channel',
            reason: 'cancel_on_disconnect', side: 'buy', type: 'limit'}));
        // The engine still receives every message
        expect(seen).toHaveLength(3);
    });

    test('an edit, a cancel by label and a close each log what was sent and how it ended', async () => {
        const api = makeApi();
        const d = await connector(api);
        expect(await d.editStopOrder('T1', 100, 85000)).toBe(true);
        api.editOrder.mockResolvedValue({error: {code: 11044, message: 'not_open_order'}});
        expect(await d.editStopOrder('T1', 100, 84000)).toBe(false);
        expect(await d.cancelByLabel('u4|stop')).toBe(true);
        api.close_position.mockRejectedValue(new Error('Not connected.'));
        expect(await d.closeOpenPosition(INSTRUMENT)).toBe(false);
        const got = lines().map((l) => [l.kind, l.action, l.order_id || l.label || l.instrument, l.price || l.reason]);
        expect(got).toEqual([
            ['order_sent', 'edit', 'T1', 85000], ['order_accepted', 'edit', 'T1', 85000],
            ['order_sent', 'edit', 'T1', 84000], ['order_refused', 'edit', 'T1', 84000],
            ['order_sent', 'cancel_by_label', 'u4|stop', undefined], ['order_accepted', 'cancel_by_label', 'u4|stop',
                undefined],
            ['order_sent', 'close_position', INSTRUMENT, undefined],
            ['order_refused', 'close_position', INSTRUMENT, 'Not connected.']
        ]);
        expect(lines()[3].reason).toContain('not_open_order');
    });
});

describe('the asynchronous path', () => {
    test('fills: one line per rise in the filled amount, a refusal by the exchange as order_refused', async () => {
        const api = makeApi();
        const d = await connector(api);
        await d.subscribeOrderUpdates(INSTRUMENT, () => {});
        const o = {order_id: 'B2', order_state: 'open', amount: 100, filled_amount: 40, average_price: 90010};
        await api.deliver(o);
        await api.deliver(o);
        await api.deliver(Object.assign({}, o, {order_state: 'filled', filled_amount: 100}));
        await api.deliver([{order_id: 'B3', order_state: 'rejected', label: 'u5|entry'}, null, 'junk']);
        expect(lines().map((l) => [l.kind, l.order_id, l.filled_amount])).toEqual([
            ['fill', 'B2', 40], ['fill', 'B2', 100], ['order_refused', 'B3', undefined]
        ]);
    });

    test('a partial fill that is then cancelled in one message logs the fill and the cancel', async () => {
        const log = new OrderLog({file: file, account: 'daily'});
        log.recordChannel({order_id: 'B4', order_state: 'cancelled', filled_amount: 10});
        log.recordChannel({order_state: 'open'});
        log.recordChannel({order_state: 'open'});
        expect(kinds()).toEqual(['fill', 'cancel', 'order_update', 'order_update']);
    });

    test('a stop order logs its trigger price; long text is cut to one bounded line', () => {
        const log = new OrderLog({file: file, account: 'daily'});
        log.recordChannel({order_id: 'T2', order_state: 'untriggered', order_type: 'stop_market', price: 'market_price',
            trigger_price: 85000, label: 'x '.repeat(300)});
        expect(lines()[0]).toEqual(expect.objectContaining({price: 85000, state: 'untriggered'}));
        expect(lines()[0].label).toHaveLength(200);
    });

    test('a reason keeps only the code, message and data reason and param of an exchange error', () => {
        const log = new OrderLog({file: file, account: 'daily'});
        log.record('order_refused', {reason: new Error(JSON.stringify({code: 11050, message: 'bad_request',
            data: {reason: 'must be a multiple of tick size', param: 'price', user_id: 7}, usIn: 99}))});
        log.record('order_refused', {reason: '42'});
        log.record('order_refused', {reason: {message: 'timeout', data: 'raw'}});
        expect(lines().map((l) => l.reason)).toEqual(['11050 bad_request must be a multiple of tick size price', '42',
            'timeout']);
    });

    test('the repeat filter forgets the oldest order first and stays bounded', () => {
        const log = new OrderLog({file: file, account: 'carry', fs: {openSync: () => 3, fchmodSync: () => {},
            writeSync: (fd, b) => b.length, fsyncSync: () => {}, closeSync: () => {}}});
        for (let i = 0; i < 2001; i++) {
            log.recordChannel({order_id: `X${i}`, order_state: 'open'});
        }
        expect(log._seen.size).toBe(2000);
        expect(log._seen.has('X0')).toBe(false);
    });
});

describe('safety of the log', () => {
    test('no identity, token, key or unknown field reaches a line', async () => {
        const api = makeApi();
        api.buy.mockResolvedValue({error: {message: `bad ${SECRET} for someone@example.com token ${'Ab9'.repeat(12)}`,
            data: {user_id: 12345}}});
        const d = await connector(api);
        await d.subscribeOrderUpdates(INSTRUMENT, () => {});
        await expect(d.placeOrder(INSTRUMENT, 'buy_limit', 100, 90000, 'u6|entry')).rejects.toThrow();
        await api.deliver({order_id: 'B5', order_state: 'open', user_id: 12345, email: 'someone@example.com',
            api: true, web: false, label: 'line\nbreak'});
        const text = fs.readFileSync(file, 'utf8');
        for (const bad of [SECRET, 'someone@example.com', 'Ab9Ab9Ab9', '12345', 'user_id', 'email']) {
            expect(text).not.toContain(bad);
        }
        expect(text.trim().split('\n')).toHaveLength(3);
        expect(lines()[2].label).toBe('line break');
        // An unknown kind is refused with an ALERT, not written
        const alert = jest.spyOn(console, 'error').mockImplementation(() => {});
        d._orderLog.record('withdraw', {amount: 1});
        expect(lines()).toHaveLength(3);
        expect(alert).toHaveBeenCalledTimes(1);
    });

    test('each line is opened 0600, written, fsynced and closed before the call returns', async () => {
        const calls = [];
        const fake = {
            openSync: (p, flags, mode) => calls.push(['open', p, mode, (flags & fs.constants.O_APPEND) !== 0]) && 7,
            fchmodSync: (fd, mode) => calls.push(['fchmod', mode]),
            writeSync: (fd, b) => calls.push(['write']) && b.length,
            fsyncSync: (fd) => calls.push(['fsync', fd]),
            closeSync: () => calls.push(['close'])};
        const log = new OrderLog({file: file, account: 'hourly', fs: fake});
        log.record('order_sent', {label: 'a|entry'});
        log.record('order_sent', {label: 'b|entry'});
        expect(calls.map((c) => c[0])).toEqual(['open', 'fchmod', 'write', 'fsync', 'close', 'open', 'fsync', 'close',
            'open', 'fchmod', 'write', 'fsync', 'close']);
        expect(calls[0]).toEqual(['open', file, 0o600, true]);
        expect(calls[1]).toEqual(['fchmod', 0o600]);
        // The real file is created 0600
        new OrderLog({file: file, account: 'hourly'}).record('order_sent', {label: 'c|entry'});
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    });

    test('a failed write prints one ALERT line per event and trading goes on', async () => {
        const alert = jest.spyOn(console, 'error').mockImplementation(() => {});
        const broken = new OrderLog({file: file, account: 'hourly', fs: {
            openSync: () => { throw new Error('ENOSPC: no space left on device'); }}});
        const api = makeApi();
        const d = await connector(api, {}, {orderLog: broken});
        const seen = [];
        await d.subscribeOrderUpdates(INSTRUMENT, (data) => seen.push(data));
        await d.placeOrder(INSTRUMENT, 'buy_limit', 100, 90000, 'u7|entry');
        expect(await d.editStopOrder('T1', 100, 85000)).toBe(true);
        await api.deliver({order_id: 'B1', order_state: 'filled', filled_amount: 100});
        expect(api.buy).toHaveBeenCalledTimes(1);
        expect(seen).toHaveLength(1);
        expect(alert).toHaveBeenCalledTimes(5);
        expect(alert.mock.calls.every((c) => /^\[OrderLog\] ALERT \| .*ENOSPC/.test(c[0]))).toBe(true);
        // A write that makes no progress is a failed write too (issue #406)
        const stuck = new OrderLog({file: file, account: 'hourly', fs: {openSync: () => 3,
            fchmodSync: () => {}, writeSync: () => 0, closeSync: () => {}}});
        stuck.record('order_sent', {});
        expect(alert.mock.calls[5][0]).toContain('no progress');
    });

    test('unset: inert, nothing opened; the engine still gets every message', async () => {
        const open = jest.spyOn(fs, 'openSync');
        const api = makeApi();
        const d = await connector(api, {});
        const seen = [];
        await d.subscribeOrderUpdates(INSTRUMENT, (data) => seen.push(data));
        await d.placeOrder(INSTRUMENT, 'buy_limit', 100, 90000, 'u8|entry');
        await d.cancelByLabel('u8|entry');
        await api.deliver({order_id: 'B1', order_state: 'cancelled'});
        expect(d._orderLog.enabled).toBe(false);
        expect(open).not.toHaveBeenCalled();
        expect(seen).toHaveLength(1);
        expect(fs.readdirSync(dir)).toEqual([]);
    });

    test('a bad setting stops the start, before any order', () => {
        const repoFile = path.join(__dirname, 'orders.jsonl');
        expect(() => OrderLog.fromEnv({ORDER_LOG_FILE: 'orders.jsonl', ORDER_LOG_ACCOUNT: 'hourly'}))
            .toThrow(/absolute/);
        expect(() => OrderLog.fromEnv({ORDER_LOG_FILE: repoFile, ORDER_LOG_ACCOUNT: 'hourly'})).toThrow(/outside/);
        expect(() => OrderLog.fromEnv({ORDER_LOG_FILE: file})).toThrow(/ORDER_LOG_ACCOUNT/);
        expect(() => OrderLog.fromEnv({ORDER_LOG_FILE: file, ORDER_LOG_ACCOUNT: 'me@example.com'}))
            .toThrow(/ORDER_LOG_ACCOUNT/);
        expect(() => new Deribit(makeApi(), false, {env: {ORDER_LOG_FILE: 'x.jsonl', ORDER_LOG_ACCOUNT: 'a'}}))
            .toThrow(/ORDER_LOG_FILE/);
        expect(OrderLog.fromEnv({ORDER_LOG_FILE: file, ORDER_LOG_ACCOUNT: 'carry'}).enabled).toBe(true);
    });

    test('a set but unusable path stops the start: missing directory, refused open', () => {
        const env = (f) => ({ORDER_LOG_FILE: f, ORDER_LOG_ACCOUNT: 'hourly'});
        expect(() => OrderLog.fromEnv(env(path.join(dir, 'missing', 'orders.jsonl')))).toThrow(/not writable/);
        const refused = Object.assign({}, fs, {openSync: () => { throw new Error('EACCES: permission denied'); }});
        expect(() => OrderLog.fromEnv(env(file), {fs: refused})).toThrow(/not writable: EACCES/);
        expect(() => new Deribit(makeApi(), false, {env: env(path.join(dir, 'no', 'x.jsonl'))}))
            .toThrow(/not writable/);
        // A usable path is opened once at start, 0600, empty
        OrderLog.fromEnv(env(file));
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        expect(fs.statSync(file).size).toBe(0);
    });

    test('inside the repository through a linked directory or a name starting with .. is refused', () => {
        const link = path.join(dir, 'link');
        fs.symlinkSync(__dirname, link);
        const env = (f) => ({ORDER_LOG_FILE: f, ORDER_LOG_ACCOUNT: 'hourly'});
        expect(() => OrderLog.fromEnv(env(path.join(link, 'orders.jsonl')))).toThrow(/outside/);
        const dotted = Object.assign({}, fs, {realpathSync: () => path.join(__dirname, '..', '..x')});
        expect(() => OrderLog.fromEnv(env(file), {fs: dotted})).toThrow(/outside/);
        expect(fs.existsSync(path.join(__dirname, 'orders.jsonl'))).toBe(false);
    });
});

// Issue #406: the carry shadow is this log's first user (scope from the review of #313)
describe('the carry shadow\'s needs', () => {
    test('a short write is continued until the whole line, newline included, is written', () => {
        const out = [];
        const log = new OrderLog({file: file, account: 'carry', fs: {openSync: () => 3, fchmodSync: () => {},
            fsyncSync: () => {}, closeSync: () => {},
            // At most 5 bytes a call, from the offset asked for
            writeSync: (fd, b, off = 0, len = b.length - off) => out.push(b.subarray(off, off + Math.min(5, len))) &&
                Math.min(5, len)}});
        log.record('order_sent', {label: 'carry-shadow|rebalance'});
        log.record('order_sent', {label: 'carry-shadow|complete'});
        const text = Buffer.concat(out).toString();
        expect(text.split('\n')).toHaveLength(3);
        expect(text.endsWith('\n')).toBe(true);
        expect(text.split('\n').slice(0, 2).map((l) => JSON.parse(l).label)).toEqual(['carry-shadow|rebalance',
            'carry-shadow|complete']);
    });

    test('a failed directory sync after a written line says the line is written', () => {
        const alert = jest.spyOn(console, 'error').mockImplementation(() => {});
        let opens = 0;
        const log = new OrderLog({file: file, account: 'carry', fs: {fchmodSync: () => {}, closeSync: () => {},
            fsyncSync: () => {}, writeSync: (fd, b) => b.length, openSync: () => {
                if (++opens === 2) {
                    throw new Error('EIO: i/o error');
                }
                return 3;
            }}});
        log.record('order_sent', {label: 'carry-shadow|rebalance'});
        expect(alert).toHaveBeenCalledTimes(1);
        expect(alert.mock.calls[0][0]).toMatch(/^\[OrderLog\] ALERT \| .*the line is written.*directory sync failed/);
        expect(alert.mock.calls[0][0]).not.toMatch(/not on disk/);
    });

    test('the shadow\'s labels are never redacted; its decision, status and position lines keep their numbers', () => {
        const log = new OrderLog({file: file, account: 'carry'});
        for (const label of ['carry-shadow|rebalance', 'carry-shadow|complete', 'carry-shadow|close']) {
            log.record('order_sent', {source: 'carry-shadow', label: label});
        }
        log.record('decision', {source: 'carry-shadow', mode: 'orders', point_ms: 5, last_row_ms: 5, close: 50010,
            funding_rows: 168, coverage: 1, annualised_funding: 0.175, equity: 2, current_position: 0, direction: -1,
            target_position: -100020, order_amount: 100020, side: 'sell', action: 'trade', reason: 'outside band',
            strategy: 'carry'});
        log.record('status', {source: 'carry-shadow', mode: 'orders', point_ms: 5, outcome: 'filled', position: -10,
            target: -10, equity_btc: 2, detail: 'outside band'});
        log.record('position', {source: 'carry-shadow', mode: 'orders', point_ms: 5, instrument: INSTRUMENT,
            position: -100020, target: -100020, reason: 'confirmed'});
        const l = lines();
        expect(l.slice(0, 3).map((x) => x.label)).toEqual(['carry-shadow|rebalance', 'carry-shadow|complete',
            'carry-shadow|close']);
        expect(l[3]).toMatchObject({kind: 'decision', point_ms: 5, current_position: 0, target_position: -100020,
            direction: -1, annualised_funding: 0.175});
        expect(l[4]).toMatchObject({kind: 'status', outcome: 'filled', position: -10, equity_btc: 2});
        expect(l[5]).toMatchObject({kind: 'position', position: -100020, reason: 'confirmed'});
    });

    test('reading: every complete line, a final partial line skipped with one ALERT; no file is no line', () => {
        const alert = jest.fn();
        expect(readOrderLog(file, {alert})).toEqual([]);
        fs.writeFileSync(file, '{"kind":"decision","point_ms":1}\nnot json\n{"kind":"position","position":-1');
        expect(readOrderLog(file, {alert})).toEqual([{kind: 'decision', point_ms: 1}]);
        expect(alert.mock.calls.map((c) => c[0])).toEqual([
            '[OrderLog] ALERT | The last line of the order log has no newline (the writer stopped mid-line); ' +
            'it is skipped.',
            '[OrderLog] ALERT | Line 2 of the order log is not JSON (a writer killed mid-line leaves such a line); ' +
            'it is skipped.']);
        expect(() => readOrderLog(dir, {alert})).toThrow(/EISDIR/);
        fs.writeFileSync(file, '');
    });

    test('endPartialLine ends a partial last line, so the next line starts on its own', () => {
        const alert = jest.fn();
        fs.writeFileSync(file, '{"kind":"decision","point_ms":1}\n{"kind":"posi');
        const log = new OrderLog({file: file, account: 'carry'});
        log.endPartialLine();
        log.endPartialLine();
        log.record('position', {source: 'carry-shadow', position: -10});
        expect(readOrderLog(file, {alert}).map((x) => x.kind)).toEqual(['decision', 'position']);
        expect(alert).toHaveBeenCalledTimes(1);
        fs.writeFileSync(file, '');
    });

    test('endPartialLine leaves an empty or whole file as it is, and does nothing on an inert log', () => {
        fs.writeFileSync(file, '');
        new OrderLog({file: file, account: 'carry'}).endPartialLine();
        expect(fs.readFileSync(file, 'utf8')).toBe('');
        fs.writeFileSync(file, '{"kind":"status"}\n');
        new OrderLog({file: file, account: 'carry'}).endPartialLine();
        expect(fs.readFileSync(file, 'utf8')).toBe('{"kind":"status"}\n');
        const open = jest.spyOn(fs, 'openSync');
        new OrderLog({}).endPartialLine();
        expect(open).not.toHaveBeenCalled();
    });

    test('reading: a JSON line that is not an object is skipped too; the default alert is stderr', () => {
        const alert = jest.spyOn(console, 'error').mockImplementation(() => {});
        fs.writeFileSync(file, '5\n[1]\nnull\n{"kind":"status"}\n');
        expect(readOrderLog(file)).toEqual([{kind: 'status'}]);
        expect(alert).toHaveBeenCalledTimes(3);
        fs.writeFileSync(file, '');
    });
});
