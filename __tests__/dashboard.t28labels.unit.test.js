/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

'use strict';

// These tests pin the exporter with the T28 verdict unset, whatever word the committed constant holds, so setting
// the word later changes only the constant and its own pin (docs/dashboard.md).
jest.mock('../src/dashboard/t28verdict', () => Object.assign({}, jest.requireActual('../src/dashboard/t28verdict'),
    {T28_VERDICT: Object.freeze({word: null})}));

const fs = require('fs');
const os = require('os');
const path = require('path');
const fx = require('./fixtures/dashboard/inputs');
const {run} = require('../scripts/dashboard/export');
const {check} = require('../scripts/dashboard/t28-labels-check');
const {buildDashboard, T28_NOTE} = require('../src/dashboard/build');
const {findLeaks} = require('../src/dashboard/leak');
const {T28_LABELS, PENDING_LABEL, labelKey, labelOf, checklistLines} = require('../src/dashboard/t28titles');
/** The #418 checklist lines as they read on 2026-12-09 (refresh it, with the labels, when a step is added). */
const SNAPSHOT = require('./fixtures/dashboard/issue418-checklist.json');

const PENDING = 'New step (label pending)';
const BANNED = new RegExp('\\d|#|\\b(pass|passed|passes|fail|failed|fails|profit|profits|profitable|loss|losses|' +
    'return|returns|win|wins|won)\\b', 'i');
const t28Of = (body) => buildDashboard({nowMs: fx.P0, paperLedger: {missing: true}, watchStatus: {missing: true},
    testnetLog: {missing: true}, issue418: {value: {body}}}).futures_t28;

describe('dashboard T28 step labels', () => {
    test('every label is plain words: no digit, no issue number, no result word, public-safe', () => {
        expect(T28_LABELS.length).toBe(SNAPSHOT.length);
        T28_LABELS.forEach(([, label]) => {
            expect(label).not.toMatch(BANNED);
            expect(findLeaks(label)).toEqual([]);
            expect(label.length).toBeLessThanOrEqual(70);
        });
        expect(new Set(T28_LABELS.map(([, label]) => label)).size).toBe(T28_LABELS.length);
    });

    test('every line of the committed #418 snapshot has a label', () => {
        const items = t28Of(SNAPSHOT.join('\n')).checklist;
        expect(items).toHaveLength(SNAPSHOT.length);
        expect(items.filter((c) => c.item === PENDING)).toEqual([]);
        expect(items.map((c) => c.item)).toEqual(T28_LABELS.map(([, label]) => label));
        expect(items.map((c) => c.done)).toEqual(SNAPSHOT.map((l) => /^- \[[xX]\]/.test(l)));
        expect(JSON.stringify(items)).not.toMatch(/\d/);
    });

    test('a line is keyed by its lead: the text before its first colon or " (", whichever comes first', () => {
        expect(labelKey('#419 T28a: OTA rules (docs) (closed)')).toBe('#419 T28a');
        expect(labelKey('#442 futures read guard (prerequisite: the freeze)')).toBe('#442 futures read guard');
        expect(labelKey('Re-timed run within the 24 h cap (#528; walk-forward 3:17:58)')).toBe(
            'Re-timed run within the 24 h cap');
        expect(labelKey('**Private** `records`  store: rest')).toBe('Private records store');
        expect(labelKey('#420 freeze PR')).toBe('#420 freeze PR');
        expect(labelKey('#463:not reachable (x)')).toBe('#463');
        expect(labelOf('#420 freeze PR : moved')).toBe('Lock the test plan');
        expect(labelKey('Step one(a) then: b')).toBe('Step one(a) then');
        expect(labelKey(': no lead')).toBe('');
        expect(labelOf(': no lead')).toBe(PENDING);
        expect(labelOf(' (PR #999 merged abc1234)')).toBe(PENDING);
        const keys = checklistLines(SNAPSHOT.join('\n')).map((l) => labelKey(l.text));
        expect(T28_LABELS.map(([key]) => key)).toEqual(keys);
        expect(keys.filter((k) => k === '')).toEqual([]);
    });

    test('no two snapshot lines, and no two label entries, share a key', () => {
        const keys = checklistLines(SNAPSHOT.join('\n')).map((l) => labelKey(l.text));
        expect(new Set(keys).size).toBe(SNAPSHOT.length);
        expect(new Set(T28_LABELS.map(([key]) => key)).size).toBe(T28_LABELS.length);
    });

    test('a line with a note appended after its lead keeps its label', () => {
        const noted = SNAPSHOT.map((l) => `${l} (PR #999 merged abc1234)`);
        const items = t28Of(noted.join('\n')).checklist;
        expect(items.map((c) => c.item)).toEqual(T28_LABELS.map(([, label]) => label));
        const tail = SNAPSHOT.map((l) => l.replace(/^(- \[[ xX]\] [^:(]*?)( \(|:)/, '$1$2 edited later;'));
        expect(t28Of(tail.join('\n')).checklist.map((c) => c.item)).toEqual(T28_LABELS.map(([, label]) => label));
    });

    test('an edited lead shows "New step (label pending)"', () => {
        const edited = SNAPSHOT.map((l) => l.replace(/^(- \[[ xX]\] )/, '$1Renamed '));
        const items = t28Of(edited.join('\n')).checklist;
        expect(items).toHaveLength(SNAPSHOT.length);
        expect(items.filter((c) => c.item !== PENDING)).toEqual([]);
        expect(labelOf('#419 T28a2: OTA Core Strategy rules spec')).toBe(PENDING);
        expect(labelOf('#419: OTA Core Strategy rules spec')).toBe(PENDING);
    });

    test('an unknown or edited line shows "New step (label pending)", never its text or issue numbers', () => {
        expect(PENDING_LABEL).toBe(PENDING);
        const edited = SNAPSHOT[0].replace('T28a:', 'T28a, edited:');
        const items = t28Of(['- [ ] #999 T28 result: net +12.4%, passed', '- [x] no-go, a loss', edited,
            '- [ ] box.example.lan step', SNAPSHOT[1]].join('\n')).checklist;
        expect(items).toEqual([{item: PENDING, done: false}, {item: PENDING, done: true},
            {item: PENDING, done: true}, {item: PENDING, done: false},
            {item: 'Write the test plan before reading new data', done: true}]);
        expect(JSON.stringify(items)).not.toMatch(/withheld|#|\d|passed|loss|no-go|box/);
    });

    test('the futures note carries the licensed-data copy', () => {
        expect(t28Of('').note).toBe('This test uses licensed market data, so its numbers stay private. When it ends, ' +
            'this page shows only the verdict: passed or failed.');
        expect(T28_NOTE).toBe(t28Of('').note);
    });

    test('the exporter logs how many #418 steps have no label, the count only', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-labels-'));
        try {
            const files = fx.writeInputs(dir, {days: 2});
            const out = path.join(dir, 'd.json');
            const logOf = (body) => {
                fs.writeFileSync(files.issue418, JSON.stringify({body}));
                const log = [];
                expect(run(fx.argsFor(files, out), {log: (l) => log.push(l)})).toBe(0);
                return log;
            };
            const gap = logOf(['- [ ] secret step one', '- [x] second new step', SNAPSHOT[0]].join('\n'));
            expect(gap).toContain('dashboard export: 2 of the #418 steps have no label; add them to ' +
                'src/dashboard/t28titles.js');
            expect(gap.join('\n')).not.toMatch(/secret step|second new/);
            expect(logOf(SNAPSHOT.join('\n')).filter((l) => /no label/.test(l))).toEqual([]);
        } finally {
            fs.rmSync(dir, {recursive: true, force: true});
        }
    });

    test('the live check lists lines with no label and exits 1; 0 when all have one; 2 on bad input', () => {
        const log = [];
        const body = SNAPSHOT.concat('- [ ] a brand new step').join('\n');
        expect(check(JSON.stringify({body}), {log: (l) => log.push(l)})).toBe(1);
        expect(log).toEqual([`t28 labels: ${SNAPSHOT.length} of ${SNAPSHOT.length + 1} checklist lines have a label`,
            'no label: a brand new step']);
        const ok = [];
        expect(check(JSON.stringify({body: SNAPSHOT.join('\n')}), {log: (l) => ok.push(l)})).toBe(0);
        expect(ok).toEqual([`t28 labels: ${SNAPSHOT.length} of ${SNAPSHOT.length} checklist lines have a label`]);
        const noted = [];
        const notedBody = SNAPSHOT.map((l) => `${l} (PR #999 merged abc1234)`).join('\n');
        expect(check(JSON.stringify({body: notedBody}), {log: (l) => noted.push(l)})).toBe(0);
        expect(noted).toEqual(ok);
        const twin = [];
        const twinBody = SNAPSHOT.concat('- [ ] #420 freeze PR: a second line with the same lead').join('\n');
        expect(check(JSON.stringify({body: twinBody}), {log: (l) => twin.push(l)})).toBe(1);
        expect(twin).toEqual([`t28 labels: ${SNAPSHOT.length + 1} of ${SNAPSHOT.length + 1} checklist lines have a ` +
            'label', 'same key as another line: #420 freeze PR: a second line with the same lead']);
        const bad = [];
        expect(check('not json', {log: (l) => bad.push(l)})).toBe(2);
        expect(check('{"title": "x"}', {log: (l) => bad.push(l)})).toBe(2);
        expect(bad).toEqual(['t28 labels: the input is not an issue JSON with a body',
            't28 labels: the input is not an issue JSON with a body']);
        const spy = jest.spyOn(console, 'log').mockImplementation(() => {});
        try {
            expect(check('[]')).toBe(2);
            expect(spy).toHaveBeenCalledWith('t28 labels: the input is not an issue JSON with a body');
        } finally {
            spy.mockRestore();
        }
    });
});
