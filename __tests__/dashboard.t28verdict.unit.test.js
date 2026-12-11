/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

'use strict';

// The T28 verdict word on the dashboard: one reviewed constant, the exporter's ended card, the schema field and the
// site's ended view. The futures test's numbers stay private; only `passed` or `failed` may ever reach the page.

const fs = require('fs');
const os = require('os');
const path = require('path');
const fx = require('./fixtures/dashboard/inputs');
const {T28_VERDICT, VERDICT_WORDS, verdictWord} = require('../src/dashboard/t28verdict');
const {buildDashboard, T28_NOTE} = require('../src/dashboard/build');
const {validateDashboard} = require('../src/dashboard/schema');
const {run} = require('../scripts/dashboard/export');
const D = require('../site/app.js');

const {P0, DAY} = fx;
const SAMPLE = path.join(__dirname, '..', 'site', 'data', 'dashboard.sample.json');
const BEFORE = require('./fixtures/dashboard/site-before-verdict.json');
const sample = () => JSON.parse(fs.readFileSync(SAMPLE, 'utf8'));
const LINE = 'This test uses licensed market data, so its numbers stay private.';
const scratch = [];
afterAll(() => scratch.forEach((dir) => fs.rmSync(dir, {recursive: true, force: true})));
const tmp = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-verdict-'));
    scratch.push(dir);
    return dir;
};
const BODY = ['- [x] #419 T28a: rules spec',
    '- [x] #441 futures holdout command with a committed record of the one read',
    '- [ ] #425 T28g: run and report'].join('\n');
const build = (t28Verdict) => buildDashboard(Object.assign({nowMs: P0 + DAY, paperLedger: {missing: true},
    watchStatus: {missing: true}, testnetLog: {missing: true}, issue418: {value: {body: BODY}}},
t28Verdict === undefined ? {} : {t28Verdict}));
const card = (doc) => doc.tests.find((t) => t.id === 'futures-t28');
// The visible text of an HTML string: tags dropped, entities left as they are.
const text = (html) => html.replace(/<[^>]*>/g, ' ');

describe('the committed verdict constant', () => {
    test('is failed, set by its own reviewed pull request after results PR #608 merged', () => {
        expect(T28_VERDICT).toEqual({word: 'failed', results_pr: 608});
        expect(Object.isFrozen(T28_VERDICT)).toBe(true);
        expect(VERDICT_WORDS).toEqual(['passed', 'failed']);
    });

    test('verdictWord allows null, passed and failed and refuses anything else', () => {
        expect(verdictWord({word: null})).toBeNull();
        expect(verdictWord({word: 'passed', results_pr: 700})).toBe('passed');
        expect(verdictWord({word: 'failed'})).toBe('failed');
        for (const bad of [{word: 'Failed'}, {word: 'pass'}, {word: ''}, {word: 1}, {}, null, undefined, 'failed',
            {word: 'failed: net -3%'}]) {
            expect(() => verdictWord(bad)).toThrow('the T28 verdict must be null, passed or failed');
        }
    });
});

describe('the exporter with a verdict (#533 follow-up)', () => {
    test('unset: the futures card and section are what they were before the verdict field', () => {
        for (const doc of [build({word: null})]) {
            expect(card(doc)).toEqual({id: 'futures-t28', title: 'Futures supply-and-demand test (T28)', judged: true,
                status: 'waiting', status_note: '2 of 3 checklist items done; the test runs after its freeze.',
                last_update: null, next_event: null});
            expect(doc.futures_t28).toEqual({issue: 418, verdict: null, results_published: false, note: T28_NOTE,
                checklist: [{item: 'Write down the strategy rules', done: true},
                    {item: 'Build the one-time read of the unseen data', done: true},
                    {item: 'Run the test and report', done: false}]});
            expect(validateDashboard(doc)).toEqual([]);
        }
    });

    test.each(['failed', 'passed'])('%s: status ended, the verdict field, the fixed note and no next event', (w) => {
        const doc = build({word: w, results_pr: 999});
        expect(card(doc)).toEqual({id: 'futures-t28', title: 'Futures supply-and-demand test (T28)', judged: true,
            status: 'ended', status_note: `The test has ended. Verdict: ${w}.`, last_update: null, next_event: null});
        expect(doc.futures_t28).toEqual({issue: 418, verdict: w, results_published: true, note: LINE,
            checklist: [{item: 'Write down the strategy rules', done: true},
                {item: 'Build the one-time read of the unseen data', done: true},
                {item: 'Not run: the test ended', done: false}]});
        expect(JSON.stringify(doc)).not.toMatch(/999|results_pr/);
        expect(validateDashboard(doc)).toEqual([]);
    });

    test('a verdict with an unread #418 file still ends the card', () => {
        const doc = buildDashboard({nowMs: P0, paperLedger: {missing: true}, watchStatus: {missing: true},
            testnetLog: {missing: true}, issue418: {missing: true}, t28Verdict: {word: 'failed'}});
        expect(card(doc)).toMatchObject({status: 'ended', status_note: 'The test has ended. Verdict: failed.'});
        expect(doc.futures_t28.checklist).toEqual([]);
    });

    test('buildDashboard throws on a word that is not allowed', () => {
        expect(() => build({word: 'inconclusive'})).toThrow('the T28 verdict must be null, passed or failed');
    });

    test('the command refuses any other word: exit 1, nothing written, the word never logged', () => {
        const files = fx.writeInputs(tmp(), {days: 2});
        const out = path.join(tmp(), 'dashboard.json');
        for (const verdict of [{word: 'inconclusive'}, {word: 'PASSED'}, {}, null]) {
            const log = [];
            expect(run(fx.argsFor(files, out), {log: (l) => log.push(l), verdict})).toBe(1);
            expect(log).toEqual(['dashboard export: refused, nothing written: ' +
                'the T28 verdict must be null, passed or failed']);
            expect(fs.existsSync(out)).toBe(false);
        }
        const log = [];
        expect(run(fx.argsFor(files, out), {log: (l) => log.push(l), verdict: {word: 'failed'}})).toBe(0);
        const doc = JSON.parse(fs.readFileSync(out, 'utf8'));
        expect(doc.futures_t28.verdict).toBe('failed');
        expect(log.pop()).toMatch(/futures-t28 ended$/);
        expect(run(fx.argsFor(files, out), {log: () => {}, verdict: {word: null}})).toBe(0);
        expect(JSON.parse(fs.readFileSync(out, 'utf8')).futures_t28).toMatchObject({verdict: null,
            results_published: false});
    });
});

describe('the schema field', () => {
    const doc = () => sample();

    test('verdict is null, passed or failed; a file written before the field still passes', () => {
        const d = doc();
        expect(d.futures_t28.verdict).toBeNull();
        expect(validateDashboard(d)).toEqual([]);
        delete d.futures_t28.verdict;
        expect(validateDashboard(d)).toEqual([]);
        for (const w of ['passed', 'failed']) {
            expect(validateDashboard(Object.assign(doc(), {futures_t28: {...doc().futures_t28, verdict: w}})))
                .toEqual([]);
        }
        for (const w of ['maybe', '', 0, false, {}]) {
            expect(validateDashboard(Object.assign(doc(), {futures_t28: {...doc().futures_t28, verdict: w}})))
                .toEqual(['$.futures_t28.verdict: wrong type or value']);
        }
    });
});

describe('the site with a verdict', () => {
    const ended = (w, extra = {}) => Object.assign({issue: 418, verdict: w, results_published: true, note: LINE,
        checklist: [{item: 'Write down the strategy rules', done: true}, {item: 'Not run: the test ended', done: false},
            {item: 'Read the unseen data once', done: false}]}, extra);

    test('unset (no field, or null): the futures and overview sections are exactly what they were', () => {
        const withNull = sample();
        const noField = sample();
        delete noField.futures_t28.verdict;
        for (const d of [withNull, noField]) {
            for (const [key, fold] of [['open', false], ['folded', true]]) {
                const out = D.render(d, null, {foldSteps: fold});
                expect(out['futures-body']).toBe(BEFORE[key]['futures-body']);
                expect(out['overview-body']).toBe(BEFORE[key]['overview-body']);
            }
        }
        // A word the site does not know is treated as unset, never shown.
        const odd = D.renderFutures({...sample().futures_t28, verdict: 'inconclusive'});
        expect(odd).toBe(BEFORE.open['futures-body']);
        expect(odd).not.toContain('inconclusive');
    });

    test.each([['failed', 'Failed'], ['passed', 'Passed']])('%s: the Ended pill, the word and the line', (w, W) => {
        for (const folded of [false, true]) {
            const f = D.renderFutures(ended(w), folded);
            expect(f).toContain('<span class="pill pill-done">');
            expect(f).toContain('Ended</span>');
            expect(f).toContain(`<p class="verdict-word" id="t28-verdict"><span class="verdict-label">Verdict</span>`
                + `<strong>${W}</strong></p>`);
            expect(f).toContain(`<p class="fixed-note">${LINE}</p>`);
            expect(f.split(LINE)).toHaveLength(2);
            // No progress bar, no count, no issue link, no digit anywhere a reader sees.
            expect(f).not.toMatch(/<progress|steps done|issues\/418|When it ends/);
            expect(text(f)).not.toMatch(/\d/);
        }
    });

    test('the steps sit behind a collapsed toggle; unfinished steps read as not run, never by their label', () => {
        const f = D.renderFutures(ended('failed'));
        expect(f).toContain('<button type="button" class="fold" id="t28-steps-toggle" aria-expanded="false" '
            + 'aria-controls="t28-steps">Show the test\'s steps</button>');
        expect(f).toContain('<ol class="steps" id="t28-steps" hidden>');
        expect(f).toContain('<span>Write down the strategy rules</span><span class="visually-hidden">, done</span>');
        expect(f).not.toContain('Read the unseen data once');
        expect(f.match(/<span>Not run: the test ended<\/span>/g)).toHaveLength(2);
        // No checklist: no toggle and no list.
        const none = D.renderFutures(ended('passed', {checklist: []}));
        expect(none).not.toContain('<button');
        expect(none).not.toContain('<ol');
    });

    // A stand-in for the page: the toggle and the list it controls.
    const fakeDoc = () => {
        const btn = {attrs: {'aria-expanded': 'false'}, textContent: 'Show the test\'s steps', handlers: [],
            setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; },
            addEventListener(type, fn) { this.handlers.push([type, fn]); }};
        const els = {'t28-steps-toggle': btn, 't28-steps': {hidden: true}, 'sample-banner': {hidden: true},
            'load-error': {hidden: true}};
        return {btn, els, getElementById: (id) => (id in els ? els[id] : (els[id] = {hidden: true, innerHTML: ''})),
            querySelectorAll: () => []};
    };

    test('setSteps flips aria-expanded, the label and the list; boot wires the click', async () => {
        const doc = fakeDoc();
        expect(D.setSteps(doc, true)).toBe(true);
        expect(doc.btn.attrs['aria-expanded']).toBe('true');
        expect(doc.btn.textContent).toBe('Hide the test\'s steps');
        expect(doc.els['t28-steps'].hidden).toBe(false);
        D.setSteps(doc, false);
        expect(doc.btn.attrs['aria-expanded']).toBe('false');
        expect(doc.btn.textContent).toBe('Show the test\'s steps');
        expect(doc.els['t28-steps'].hidden).toBe(true);
        expect(D.setSteps({getElementById: () => null}, true)).toBe(false);

        const d = {...sample(), futures_t28: ended('failed')};
        const page = fakeDoc();
        await D.boot(page, async () => ({ok: true, json: async () => d}), true);
        expect(page.els['futures-body'].innerHTML).toBe(D.render(d, null, {foldSteps: true})['futures-body']);
        expect(page.btn.handlers.map(([type]) => type)).toEqual(['click']);
        page.btn.handlers[0][1]();
        expect(page.btn.attrs['aria-expanded']).toBe('true');
        expect(page.els['t28-steps'].hidden).toBe(false);
    });

    test('the overview shows the ended card with no next event', () => {
        const doc = build({word: 'failed'});
        const o = D.renderOverview(doc.tests);
        expect(o).toContain('The test has ended. Verdict: failed.');
        expect(D.render(doc)['futures-body']).toContain('<strong>Failed</strong>');
    });
});
