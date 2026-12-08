/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const fx = require('./fixtures/dashboard/inputs');
const sim = require('./fixtures/forward/carry-sim');
const ledgerLib = require('../src/forward/ledger');
const pa = require('../src/forward/paperaccount');
const {run, parseArgs, readInput} = require('../scripts/dashboard/export');
const {buildDashboard, nextUpdate, safeText} = require('../src/dashboard/build');
const {validateDashboard} = require('../src/dashboard/schema');
const {sha256, findLeaks} = require('../src/dashboard/leak');
const {T28_TITLES} = require('../src/dashboard/t28titles');

const {P0, DAY, MIN} = fx;
const ROOT = path.resolve(__dirname, '..');
const SAMPLE = path.join(ROOT, 'site', 'data', 'dashboard.sample.json');
const scratch = [];
afterAll(() => scratch.forEach((dir) => fs.rmSync(dir, {recursive: true, force: true})));
const tmp = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-test-'));
    scratch.push(dir);
    return dir;
};

/** Run the exporter on `files` and return its exit code, its log lines and the written object (or null). */
function exportOf(files, extraArgs = []) {
    const out = path.join(path.dirname(files.watchStatus), 'out', 'dashboard.json');
    fs.mkdirSync(path.dirname(out), {recursive: true});
    const log = [];
    const code = run(fx.argsFor(files, out).concat(extraArgs), {log: (l) => log.push(l)});
    return {code, log, doc: fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null, out};
}

const ledgerLines = (file) => fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const card = (doc, id) => doc.tests.find((t) => t.id === id);

describe('the dashboard exporter (#531)', () => {
    test('every section from the synthetic inputs, faithful to the ledger and the paper-account module', () => {
        const files = fx.writeInputs(tmp(), {days: 12});
        const {code, doc} = exportOf(files);
        expect(code).toBe(0);
        expect(validateDashboard(doc)).toEqual([]);
        const lines = ledgerLines(files.paperLedger);
        const of = (kind) => lines.filter((l) => l.kind === kind);
        const snaps = of('snapshot');
        const fills = of('paperFill');
        const cp = doc.carry_paper;
        expect(doc.generated_at).toBe('2026-12-20T08:35:00Z');
        expect(doc.next_update).toBe('2026-12-20T20:35:00Z');
        expect(cp).toMatchObject({point0: '2026-12-09T08:00:00Z', min_days: 56, earliest_end: '2027-02-03',
            cap: '2027-06-09', days_run: 11, days_decided: 12, days_missed: 0, ledger_check: 'agrees',
            note: 'Judged once at the end; no early stop for success.'});
        // The figures are the ledger's, valued through the paper-account module.
        expect(cp.equity).toHaveLength(snaps.length);
        cp.equity.forEach((e, i) => {
            expect(e.t).toBe(new Date(snaps[i].pointMs).toISOString().replace('.000', ''));
            expect(e.btc).toBeCloseTo(snaps[i].equityBtc, 12);
            expect(e.usd).toBeCloseTo(snaps[i].equityUsd, 6);
        });
        expect(fills.length).toBeGreaterThan(0);
        expect(cp.totals.fills).toBe(fills.length);
        expect(cp.totals.fees_btc).toBeCloseTo(fills.reduce((s, f) => s + f.feeBtc, 0), 15);
        expect(cp.totals.funding_btc).toBe(snaps[snaps.length - 1].fundingBtcCum);
        expect(cp.position).toEqual({state: 'short', usd: fills[fills.length - 1].positionAfter});
        const lastDecision = of('decision').pop();
        expect(cp.signal).toEqual({annualised: lastDecision.annualisedFunding, entry_threshold: 0.05,
            exit_threshold: 0, coverage: lastDecision.coverage, at: iso(lastDecision.pointMs)});
        expect(cp.watcher).toMatchObject({unit_active: true, inactive_reason: null, stopped: null, failing_checks: []});
        expect(cp.watcher).not.toHaveProperty('unit');
        expect(cp.watcher).not.toHaveProperty('journal_cursor');
        expect(card(doc, 'carry-paper')).toMatchObject({judged: true, status: 'running',
            next_event: {at: '2026-12-21T08:00:00Z', what: 'next daily decision'}});
        // The testnet account: unjudged, its newest STATUS line and its fill.
        expect(doc.carry_testnet).toMatchObject({unjudged: true, note: 'Tests the order path, not the strategy.',
            last_status: {at: '2026-12-20T08:01:40Z', mode: 'orders', outcome: 'hold', position_usd: -120,
                target_usd: -120, equity_btc: 0.004},
            orders: [{at: '2026-12-12T08:01:11Z', side: 'sell', amount_usd: 120, state: 'filled', reason: null}],
            alerts_24h: 0});
        expect(card(doc, 'carry-testnet')).toMatchObject({judged: false, status: 'running'});
        // T28: the checklist only, markdown removed, and never a result.
        // The fixture's lines are not the frozen titles, so only their issue numbers show.
        expect(doc.futures_t28).toMatchObject({issue: 418, results_published: false, checklist: [
            {item: '#419', done: true}, {item: '#420', done: false}, {item: '#425', done: false}]});
        expect(card(doc, 'futures-t28').status_note)
            .toBe('1 of 3 checklist items done; the test runs after its freeze.');
        expect(doc.past_results.every((r) => r.link.startsWith('https://github.com/gitchrisqueen/trading-app/')))
            .toBe(true);
    });

    test('the committed sample (shared with the site, #532) passes the schema check and is marked as a sample', () => {
        const sample = JSON.parse(fs.readFileSync(SAMPLE, 'utf8'));
        expect(validateDashboard(sample)).toEqual([]);
        expect(sample.sample).toBe(true);
    });

    test('the site renders the exporter output: full, before point 0 and with every input missing', () => {
        const site = require('../site/app.js');
        const full = exportOf(fx.writeInputs(tmp(), {days: 12})).doc;
        const empty = buildDashboard({nowMs: P0 - DAY, paperLedger: {missing: true}, watchStatus: {missing: true},
            testnetLog: {missing: true}, issue418: {missing: true}});
        for (const doc of [full, empty]) {
            const out = site.render(doc);
            expect(Object.keys(out).sort()).toEqual(['freshness', 'futures-body', 'overview-body', 'paper-body',
                'past-body', 'testnet-body']);
        }
        expect(site.render(full)['paper-body']).toContain('Judged once at the end; no early stop for success.');
    });

    test('the output is deterministic for a given --now', () => {
        const files = fx.writeInputs(tmp(), {days: 4});
        const a = exportOf(files);
        const first = fs.readFileSync(a.out, 'utf8');
        expect(exportOf(files).code).toBe(0);
        expect(fs.readFileSync(a.out, 'utf8')).toBe(first);
        expect(fs.readdirSync(path.dirname(a.out))).toEqual(['dashboard.json']);
    });

    test('each missing input is an explained empty state, and the file is still written', () => {
        const dir = tmp();
        const files = {paperLedger: path.join(dir, 'none', 'ledger.jsonl'), watchStatus: path.join(dir, 'w.json'),
            testnetLog: path.join(dir, 'o.jsonl'), issue418: path.join(dir, 'i.json'), denylist: path.join(dir, 'd'),
            nowMs: P0 + 3 * DAY};
        fs.writeFileSync(files.denylist, `${sha256('opsbrain')}\n`);
        fs.mkdirSync(path.join(dir, 'out'));
        const out = path.join(dir, 'out', 'dashboard.json');
        expect(run(fx.argsFor(files, out), {log: () => {}})).toBe(0);
        const doc = JSON.parse(fs.readFileSync(out, 'utf8'));
        expect(validateDashboard(doc)).toEqual([]);
        expect(doc.tests.map((t) => [t.status, t.status_note])).toEqual([
            ['unknown', 'The paper ledger does not exist yet.'],
            ['unknown', 'The testnet order log does not exist yet.'],
            ['unknown', 'The issue 418 file does not exist yet.']]);
        expect(doc.carry_paper).toMatchObject({point0: null, earliest_end: null, cap: null, equity: [],
            ledger_check: 'not run'});
        expect(doc.carry_paper.watcher).toMatchObject({unit_active: null,
            note: 'The watcher status file does not exist yet.'});
        expect(doc.carry_testnet.last_status).toBeNull();
        expect(doc.futures_t28.checklist).toEqual([]);
    });

    test('each unreadable input is explained by a code, never a path', () => {
        const files = fx.writeInputs(tmp(), {days: 2});
        fs.chmodSync(path.dirname(files.paperLedger), 0o755);
        fs.writeFileSync(files.watchStatus, '{not json');
        fs.writeFileSync(files.issue418, JSON.stringify({title: 'no body'}));
        fs.rmSync(files.testnetLog);
        fs.mkdirSync(files.testnetLog);
        const {code, doc} = exportOf(files);
        expect(code).toBe(0);
        expect(doc.tests.map((t) => t.status_note)).toEqual([
            'The paper ledger could not be read (BAD_DIR).',
            'The testnet order log could not be read (EISDIR).',
            'The issue 418 file could not be read (NO_BODY).']);
        expect(doc.carry_paper.watcher.note).toBe('The watcher status file could not be read (NOT_JSON).');
        fs.writeFileSync(files.watchStatus, JSON.stringify(fx.watchStatus(files.nowMs, {unit: '/home/x'})));
        expect(exportOf(files).doc.carry_paper.watcher.note)
            .toBe('The watcher status file could not be read (BAD_SCHEMA).');
    });

    test('an empty ledger folder, a too large input, and an order log line cut short (skipped)', () => {
        const files = fx.writeInputs(tmp(), {days: 2});
        fs.rmSync(files.paperLedger);
        fs.appendFileSync(files.testnetLog, '{"atMs": 1, "kind": "fi');
        fs.writeFileSync(files.issue418, Buffer.alloc(64 * 1024 * 1024 + 1, 32));
        const {doc} = exportOf(files, []);
        expect(card(doc, 'carry-paper').status_note).toBe('The paper ledger does not exist yet.');
        expect(card(doc, 'futures-t28').status_note).toBe('The issue 418 file could not be read (TOO_LARGE).');
        expect(card(doc, 'carry-testnet').status).toBe('running');
    });

    test('before point 0 the test is waiting, with point 0 as its next event', () => {
        const dir = tmp();
        ledgerLib.createLedger({dir: path.join(dir, 'paper'), point0: fx.POINT0});
        const doc = buildDashboard({nowMs: P0 - 3600000, paperLedger: {value: {point0: fx.POINT0, lines: []}},
            watchStatus: {missing: true}, testnetLog: {value: []}, issue418: {missing: true}});
        expect(card(doc, 'carry-paper')).toMatchObject({status: 'waiting', last_update: null,
            next_event: {at: '2026-12-09T08:00:00Z', what: 'point 0, the first daily decision'}});
        expect(doc.carry_paper).toMatchObject({days_run: 0, ledger_check: 'no snapshot yet',
            position: {state: 'flat', usd: 0}});
        expect(card(doc, 'carry-testnet')).toMatchObject({status: 'waiting', next_event: {at: '2026-12-09T08:00:00Z'}});
        expect(validateDashboard(doc)).toEqual([]);
    });

    /** The records of a whole synthetic attempt, in memory, in seq order. */
    function attemptLines(simOptions) {
        const days = 6;
        const data = sim.makeData({startMs: P0 - 8 * DAY, endMs: P0 + days * DAY, price: sim.wave,
            rate: (h) => ((h - P0) / DAY > 2 ? 0.00002 : 0)});
        const led = sim.memoryLedger();
        sim.simulate(Object.assign({append: led.append, data, days}, simOptions));
        return Object.values(led.records).reduce((a, b) => a.concat(b), []).sort((x, y) => x.seq - y.seq);
    }
    const paperDoc = (lines, nowMs, watch = {missing: true}) => buildDashboard({nowMs,
        paperLedger: {value: {point0: fx.POINT0, lines}}, watchStatus: watch, testnetLog: {missing: true},
        issue418: {missing: true}});

    test('an attempt that reached its end point is ended; a stopped one is stopped; neither is judged here', () => {
        const ended = paperDoc(attemptLines({}), P0 + 10 * DAY);
        expect(card(ended, 'carry-paper')).toMatchObject({status: 'ended', next_event: null,
            status_note: 'The test reached its end point; the evaluation gives the verdict.'});
        expect(ended.carry_paper.days_run).toBe(6);
        expect(ended.carry_paper.position).toEqual({state: 'flat', usd: 0});
        const stopped = paperDoc(attemptLines({stop: {cause: 'RL1', afterDays: 4}}), P0 + 10 * DAY);
        expect(card(stopped, 'carry-paper')).toMatchObject({status: 'stopped',
            status_note: 'The runner stopped (cause RL1); the attempt is over and is not judged here.'});
        const verdictWords = /\b(pass|passes|passed|fail|fails|failed)\b/i;
        [ended, stopped].forEach((doc) => {
            expect(JSON.stringify([doc.tests, doc.carry_paper])).not.toMatch(verdictWords);
        });
    });

    test('a missed day is counted; a failing watcher check is named', () => {
        const lines = attemptLines({stop: {cause: null, afterDays: 5}, skipDecisions: new Set([2])});
        lines.push({seq: 999, kind: 'alert', atMs: P0 + 2 * DAY + 120000, code: 'read-failed', pointMs: P0 + 2 * DAY,
            positionUsd: 0, values: []});
        const watch = {value: fx.watchStatus(P0 + 4 * DAY, {failing_checks: ['snapshot-stale']})};
        const doc = paperDoc(lines, P0 + 4 * DAY + 35 * MIN, watch);
        expect(doc.carry_paper).toMatchObject({days_decided: 4, days_missed: 1});
        expect(card(doc, 'carry-paper').status_note)
            .toBe('Running; the watcher reports a failing check (snapshot-stale).');
    });

    test('a snapshot the paper-account module does not reproduce is reported; a fill it refuses is reported', () => {
        const lines = attemptLines({stop: {cause: null, afterDays: 5}});
        const snap = lines.filter((l) => l.kind === 'snapshot')[3];
        snap.equityBtc += 0.001;
        expect(paperDoc(lines, P0 + 4 * DAY).carry_paper.ledger_check)
            .toBe('1 snapshot(s) differ from the paper-account module');
        lines.find((l) => l.kind === 'paperFill').amount = 15;
        expect(paperDoc(lines, P0 + 4 * DAY).carry_paper).toMatchObject({
            ledger_check: 'could not be recomputed: paperaccount: amountUsd must be a positive multiple of 10',
            position: {state: null, usd: null}, totals: {fees_btc: null}});
    });

    test('testnet orders: refused and cancelled, alerts in 24 hours, outside text withheld, a stale STATUS', () => {
        const now = P0 + 5 * DAY;
        const log = fx.orderLog(5).concat([
            {atMs: now - 3600000, kind: 'order_refused', side: 'buy', amount: 10, reason: '10004 rejected at box.lan'},
            {atMs: now - 1800000, kind: 'cancel', side: 'sell', amount: 20, reason: 'user_cancel'},
            {atMs: now - 1700000, kind: 'status', mode: 'orders', point_ms: now - DAY, outcome: 'halted', position: 0,
                target: 0, equity_btc: 1},
            {kind: 'fill'}]);
        const doc = buildDashboard({nowMs: now, paperLedger: {missing: true}, watchStatus: {missing: true},
            testnetLog: {value: log}, issue418: {value: {body: '- [ ] reach box.example.lan\n- [X] done'}}});
        expect(doc.carry_testnet.orders.slice(-2)).toEqual([
            {at: iso(now - 3600000), side: 'buy', amount_usd: 10, state: 'refused', reason: '(withheld)'},
            {at: iso(now - 1800000), side: 'sell', amount_usd: 20, state: 'cancelled', reason: 'user_cancel'}]);
        expect(doc.carry_testnet.alerts_24h).toBe(2);
        expect(doc.futures_t28.checklist)
            .toEqual([{item: '(withheld)', done: false}, {item: '(withheld)', done: true}]);
        const stale = buildDashboard({nowMs: now + 3 * DAY, paperLedger: {missing: true}, watchStatus: {missing: true},
            testnetLog: {value: log}, issue418: {missing: true}});
        expect(card(stale, 'carry-testnet')).toMatchObject({status: 'unknown', next_event: null,
            status_note: 'No daily STATUS line in the last 26 hours.'});
        expect(safeText('opsbrain here', 50, [sha256('opsbrain')])).toBe('(withheld)');
    });

    test('a leak anywhere refuses the export and writes nothing', () => {
        const files = fx.writeInputs(tmp(), {days: 2});
        fs.writeFileSync(files.denylist, `${sha256('carry')}\n`);
        const {code, log, doc} = exportOf(files);
        expect(code).toBe(1);
        expect(doc).toBeNull();
        expect(log[0]).toMatch(/^dashboard export: refused, nothing written: not public-safe: denied at /);
    });

    test('a build that throws is one log line with no message or stack, exit 1, nothing written', () => {
        jest.isolateModules(() => {
            jest.doMock('../src/dashboard/build', () => ({buildDashboard: () => {
                throw new Error('at /home/someone/secret-path');
            }}));
            const files = fx.writeInputs(tmp(), {days: 2});
            const log = [];
            const out = path.join(tmp(), 'd.json');
            expect(require('../scripts/dashboard/export').run(fx.argsFor(files, out), {log: (l) => log.push(l)}))
                .toBe(1);
            expect(log).toEqual(['dashboard export: build failed, nothing written']);
            expect(fs.existsSync(out)).toBe(false);
        });
    });

    test('T28: only titles frozen in the repo are shown; any other line shows its issue numbers or nothing', () => {
        const body = ['- [x] T28 result: net +12.4%', '- [x] #425 T28g: holdout failed', '- [x] net +12 bps',
            '- [x] no-go', '- [ ] Sharpe 1.3 on the holdout', '- [x] passed the bar, profitable',
            '- [ ] #441 futures holdout command with a committed record of the one read',
            '- [x] #420 T28b: **pre-registration** of the futures test (docs; must merge before any data after the ' +
                'boundary is read)'].join('\n');
        const doc = buildDashboard({nowMs: P0, paperLedger: {missing: true}, watchStatus: {missing: true},
            testnetLog: {missing: true}, issue418: {value: {body}}});
        expect(doc.futures_t28.checklist).toEqual([{item: '(withheld)', done: true}, {item: '#425', done: true},
            {item: '(withheld)', done: true}, {item: '(withheld)', done: true}, {item: '(withheld)', done: false},
            {item: '(withheld)', done: true},
            {item: '#441 futures holdout command with a committed record of the one read', done: false},
            {item: '#420 T28b: pre-registration of the futures test (docs; must merge before any data after the ' +
                'boundary is read)', done: true}]);
        expect(doc.futures_t28.results_published).toBe(false);
        expect(JSON.stringify([doc.futures_t28, doc.tests])).not.toMatch(/12\.4|1\.3|bps|no-go|fail|passed|profitable/);
    });

    test('every frozen T28 title is public-safe and holds no figure', () => {
        expect(T28_TITLES.length).toBeGreaterThan(20);
        T28_TITLES.forEach((t) => {
            expect(findLeaks(t)).toEqual([]);
            expect(t).not.toMatch(/\d\s*%|\d\.\d|\b(pass|passed|fail|failed|profit|sharpe|pnl)\b/i);
        });
    });

    test('a schema problem refuses the export', () => {
        jest.isolateModules(() => {
            jest.doMock('../src/dashboard/build', () => ({buildDashboard: () => ({schema: 'x'})}));
            const files = fx.writeInputs(tmp(), {days: 2});
            const log = [];
            const out = path.join(tmp(), 'd.json');
            expect(require('../scripts/dashboard/export').run(fx.argsFor(files, out), {log: (l) => log.push(l)}))
                .toBe(1);
            expect(log[0]).toMatch(/refused, nothing written: schema: \$\.schema: wrong type or value/);
            expect(fs.existsSync(out)).toBe(false);
        });
    });

    test('usage errors exit 2; a failed write exits 1 and leaves no temporary file', () => {
        const files = fx.writeInputs(tmp(), {days: 2});
        const out = path.join(tmp(), 'd.json');
        const log = [];
        const code = (args) => run(args, {log: (l) => log.push(l)});
        expect(code(['--bogus', 'x'])).toBe(2);
        expect(code(fx.argsFor(files, out).slice(2))).toBe(2);
        expect(log[1]).toBe('dashboard export: --paper-ledger is required');
        expect(code(fx.argsFor(files, out).slice(0, -1).concat('yesterday'))).toBe(2);
        expect(code(fx.argsFor(Object.assign({}, files, {denylist: path.join(tmp(), 'no')}), out))).toBe(2);
        expect(log[3]).toBe('dashboard export: the denylist file does not exist');
        expect(code(fx.argsFor(Object.assign({}, files, {denylist: tmp()}), out))).toBe(2);
        expect(log[4]).toBe('dashboard export: the denylist could not be read (EISDIR)');
        log.splice(4, 1);
        fs.writeFileSync(files.denylist, 'carry\n');
        expect(code(fx.argsFor(files, out))).toBe(2);
        // A denylist with no term would switch off the only guard for account and system names: refused.
        for (const text of ['', '# comments only\n\n']) {
            fs.writeFileSync(files.denylist, text);
            expect(code(fx.argsFor(files, out))).toBe(2);
            expect(log[log.length - 1]).toBe('dashboard export: the denylist has no terms');
            expect(fs.existsSync(out)).toBe(false);
        }
        fs.writeFileSync(files.denylist, `${sha256('opsbrain')}\n`);
        const missingDir = path.join(tmp(), 'gone', 'd.json');
        expect(code(fx.argsFor(files, missingDir))).toBe(1);
        expect(log[log.length - 1]).toBe('dashboard export: write failed (ENOENT)');
        expect(parseArgs(fx.argsFor(files, out).slice(0, -2)).nowMs).toBeGreaterThan(P0 - 400 * DAY);
    });

    test('an input error with no usable code is UNREADABLE', () => {
        const file = fx.writeInputs(tmp(), {days: 1}).watchStatus;
        expect(readInput(file, () => {
            throw new Error('x');
        })).toEqual({error: 'UNREADABLE'});
        expect(readInput(file, () => {
            throw Object.assign(new Error('x'), {code: 'some/thing'});
        })).toEqual({error: 'UNREADABLE'});
    });

    test('a stop or restart snapshot with no point is dated by its time; an odd side and an empty body', () => {
        const lines = attemptLines({stop: {cause: null, afterDays: 3}});
        const snap = Object.assign({}, lines.filter((l) => l.kind === 'snapshot').pop(), {seq: 500, reason: 'restart',
            pointMs: null, atMs: P0 + 2 * DAY + 3600000});
        const doc = paperDoc(lines.concat(snap), P0 + 2 * DAY + 2 * 3600000);
        expect(doc.carry_paper.equity.pop().t).toBe(iso(P0 + 2 * DAY + 3600000));
        const other = buildDashboard({nowMs: P0, paperLedger: {missing: true}, watchStatus: {error: 'EACCES'},
            testnetLog: {value: [{atMs: P0, kind: 'cancel', side: 'x', amount: 10}]}, issue418: {value: {}}});
        expect(other.carry_testnet.orders[0]).toMatchObject({side: null, reason: null});
        expect(other.futures_t28.checklist).toEqual([]);
        expect(other.carry_paper.watcher.note).toBe('The watcher status file could not be read (EACCES).');
    });

    test('the schema check reports each kind of problem', () => {
        const good = JSON.parse(fs.readFileSync(SAMPLE, 'utf8'));
        const bad = (change) => {
            const doc = JSON.parse(JSON.stringify(good));
            change(doc);
            return validateDashboard(doc);
        };
        expect(validateDashboard(null)).toEqual(['$: not an object']);
        expect(bad((d) => delete d.carry_paper.signal)).toEqual(['$.carry_paper.signal: missing']);
        expect(bad((d) => {
            d.tests = {};
        })).toEqual(['$.tests: not a list']);
        expect(bad((d) => {
            d.tests[0].status = 'passed';
            d.carry_paper.days_run = '3';
            d.generated_at = '2026-12-09';
        })).toEqual(['$.generated_at: wrong type or value', '$.tests[0].status: wrong type or value',
            '$.carry_paper.days_run: wrong type or value']);
        expect(bad((d) => {
            d.tests[0].next_event = null;
            d.carry_testnet.last_status = null;
            d.extra = 1;
        })).toEqual([]);
        expect(bad((d) => {
            d.carry_paper.signal = null;
            d.tests[0].next_event = {at: 'soon'};
        })).toEqual(['$.tests[0].next_event.at: wrong type or value', '$.tests[0].next_event.what: missing',
            '$.carry_paper.signal: not an object']);
        expect(bad((d) => {
            d.past_results[0].link = 'https://example.org/x';
        })).toEqual(['$.past_results[0].link: wrong type or value']);
    });

    test('the next export is at 08:35 or 20:35 UTC', () => {
        const d = Date.UTC(2026, 11, 9);
        expect(nextUpdate(d + 3600000)).toBe(d + 8 * 3600000 + 35 * MIN);
        expect(nextUpdate(d + 8 * 3600000 + 35 * MIN)).toBe(d + 20 * 3600000 + 35 * MIN);
        expect(nextUpdate(d + 21 * 3600000)).toBe(d + DAY + 8 * 3600000 + 35 * MIN);
    });

    test('the exporter loads no network module and imports the frozen modules read-only', () => {
        const sources = ['src/dashboard/build.js', 'src/dashboard/leak.js', 'src/dashboard/schema.js',
            'scripts/dashboard/export.js'].map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n');
        expect(sources).not.toMatch(/require\('(https?|http2|net|tls|dgram|child_process)'\)/);
        // No call that writes a test's state: the ledger's writers, the watcher's writer.
        expect(sources).not.toMatch(/\.append\(|createLedger|writeAtomic/);
        expect(pa.newAccount).toBeDefined();
    });
});

function iso(ms) {
    return new Date(ms).toISOString().slice(0, 19) + 'Z';
}
