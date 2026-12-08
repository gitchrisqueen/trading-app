/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const fx = require('./fixtures/dashboard/inputs');
const {run} = require('../scripts/dashboard/export');
const {check} = require('../scripts/dashboard/t28-labels-check');
const {buildDashboard, T28_NOTE} = require('../src/dashboard/build');
const {findLeaks} = require('../src/dashboard/leak');
const {T28_LABELS, PENDING_LABEL} = require('../src/dashboard/t28titles');
/** The #418 checklist lines as they read on 2026-12-08 (refresh it, with the labels, when a step is added). */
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

    test('an unknown or edited line shows "New step (label pending)", never its text or issue numbers', () => {
        expect(PENDING_LABEL).toBe(PENDING);
        const edited = SNAPSHOT[0].replace('(docs)', '(docs, edited)');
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
