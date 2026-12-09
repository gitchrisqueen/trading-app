/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// The static dashboard (issue #532): page logic against the committed sample, every empty state, and the glossary.
const fs = require('fs');
const path = require('path');
const D = require('../site/app.js');

const SITE = path.join(__dirname, '..', 'site');
const read = (f) => fs.readFileSync(path.join(SITE, f), 'utf8');
const sample = () => JSON.parse(read('data/dashboard.sample.json'));

describe('the committed sample', () => {
    test('has schema v1 and every top-level field of the contract', () => {
        const d = sample();
        expect(d.schema).toBe('trading-app-dashboard/1');
        for (const k of ['generated_at', 'next_update', 'tests', 'carry_paper', 'carry_testnet', 'futures_t28',
            'past_results']) {
            expect(d).toHaveProperty(k);
        }
        for (const k of ['point0', 'min_days', 'earliest_end', 'cap', 'days_run', 'days_decided', 'days_missed',
            'signal', 'position', 'equity', 'totals', 'watcher', 'note']) {
            expect(d.carry_paper).toHaveProperty(k);
        }
        for (const t of d.tests) expect(['running', 'waiting', 'stopped', 'ended', 'unknown']).toContain(t.status);
        expect(d.futures_t28.results_published).toBe(false);
    });

    test('is marked as a sample', () => {
        expect(sample().sample).toBe(true);
    });
});

describe('render with the sample', () => {
    const out = D.render(sample());

    test('fills every section', () => {
        expect(Object.keys(out).sort()).toEqual(['freshness', 'futures-body', 'overview-body', 'paper-body',
            'past-body', 'testnet-body']);
        expect(out.freshness).toBe('Updated 20 Dec 2026, 08:35 UTC. Next update about 20 Dec 2026, 20:35 UTC.');
    });

    test('overview: one row per test with its pill', () => {
        expect(out['overview-body'].match(/<li class="test">/g)).toHaveLength(3);
        expect(out['overview-body']).toContain('Running');
        expect(out['overview-body']).toContain('Waiting');
        expect(out['overview-body']).toContain('glossary.html#unjudged');
    });

    test('carry paper: timeline, signal against the lines, both charts with text alternatives, fixed note', () => {
        const p = out['paper-body'];
        expect(p).toContain('Day 12 of at least 56');
        expect(p).toContain('3 Feb 2027, day 56');
        expect(p).toContain('9 Jun 2027, day 182');
        expect(p).toContain('7.1% a year: above the 5.0% entry line and above the 0.0% exit line.');
        expect(p.match(/role="img"/g)).toHaveLength(2);
        expect(p).toContain('<title id="chart-btc-t">Paper equity in BTC, by day</title>');
        expect(p).toContain('12 daily points from 9 Dec 2026 to 20 Dec 2026.');
        expect(p).toContain('Date (UTC)');
        expect(p).toContain('Judged once at the end; no early stop for success.');
        expect(p).toContain("The test's process is active.");
    });

    test('carry testnet: unjudged flag, status in plain words, orders newest first', () => {
        const t = out['testnet-body'];
        expect(t).toContain('Tests the order path, not the strategy.');
        expect(t).toContain('hold, no order was due.');
        expect(t.indexOf('16 Dec 2026')).toBeLessThan(t.indexOf('13 Dec 2026'));
        expect(t).toContain('Short</a> 46,900 USD');
    });

    test('futures: checklist progress and no result numbers', () => {
        expect(out['futures-body']).toContain('1 of 5 steps done.');
        // The sample's steps keep the test sequence: its one done step, the first in the sequence, comes first.
        expect(out['futures-body'].indexOf('Check what the freeze needs'))
            .toBeLessThan(out['futures-body'].indexOf('Run the research tests'));
        expect(out['futures-body']).toContain('This test uses licensed market data, so its numbers stay private. ' +
            'When it ends, this page shows only the verdict: passed or failed.');
        expect(out['futures-body']).not.toMatch(/until the results are published/);
        expect(out['futures-body']).toContain('issues/418');
    });

    test('past results link only to the project', () => {
        expect(out['past-body']).toContain('href="https://github.com/gitchrisqueen/trading-app/blob/master/docs/');
    });
});

describe('empty states explain themselves', () => {
    const blank = {schema: 'trading-app-dashboard/1', generated_at: null, next_update: null};

    test('every section of an empty file', () => {
        const out = D.render(blank);
        expect(out.freshness).toBe('Updated unknown. No next update is scheduled.');
        expect(out['overview-body']).toContain('No test has reported yet.');
        expect(out['paper-body']).toContain('No data from the carry paper test yet.');
        expect(out['testnet-body']).toContain('No data from the carry testnet account yet.');
        expect(out['futures-body']).toContain('No data on the futures test yet.');
        expect(out['past-body']).toContain('No past result yet.');
    });

    test('carry paper before point 0 and with nothing logged', () => {
        const p = D.renderPaper({point0: '2026-12-09T08:00:00Z', cap: '2027-06-09', min_days: 56, days_run: 0,
            signal: {annualised: null}, position: null, equity: [], totals: {}, watcher: null, note: null},
        new Date('2026-12-08T20:35:00Z'));
        expect(p).toContain('Starts 9 Dec 2026, 08:00 UTC');
        expect(p).toContain('The signal is not known yet.');
        expect(p).toContain('No BTC equity point yet.');
        expect(p).toContain('No USD equity point yet.');
        expect(p).toContain('No report from the watcher yet.');
        expect(p).toContain('Judged once at the end; no early stop for success.');
        expect(D.renderPaper({point0: 'bad', cap: null})).toContain('The test dates are not known yet.');
    });

    test('low coverage, flat position, a stopped or inactive watcher', () => {
        expect(D.signalText({annualised: 0.1, coverage: 0.5, entry_threshold: 0.05, exit_threshold: 0}))
            .toContain('under the 90% the rule needs');
        const p = (w) => D.renderPaper({point0: '2026-12-09T08:00:00Z', cap: '2027-06-09', position: {state: 'flat'},
            equity: [{t: '2026-12-09T08:00:00Z', btc: 1, usd: 47000}], watcher: w}, null);
        expect(p({stopped: 'risk limit'})).toContain('The test stopped: risk limit');
        expect(p({unit_active: false, inactive_reason: null}))
            .toContain("The test's process is not active: no reason given.");
        expect(p(null)).toContain('glossary.html#flat');
        expect(p(null)).toContain('Day 0 of at least unknown');
    });

    test('testnet with no status and no orders; futures with no checklist; a test with no next event', () => {
        const t = D.renderTestnet({orders: [], last_status: null});
        expect(t).toContain('No daily status yet.');
        expect(t).toContain('No order yet.');
        expect(D.renderTestnet({last_status: {at: null, outcome: 'new-word', position_usd: 0, target_usd: null}}))
            .toContain('see the order log');
        expect(D.renderFutures({checklist: [], results_published: true}))
            .toContain('The checklist could not be read');
        expect(D.renderFutures({checklist: [{item: 'freeze', done: true}], results_published: true}))
            .toContain('The verdict is published: see past results below.');
        const o = D.renderOverview([{id: 'x', status: 'nonsense', next_event: null}]);
        expect(o).toContain('Unknown');
        expect(o).toContain('none scheduled');
    });

    test('a wrong schema shows an error, not the data', () => {
        expect(D.render({schema: 'trading-app-dashboard/2'}).error).toContain('"trading-app-dashboard/2"');
        expect(D.render(null).error).toContain('no schema');
    });
});

describe('safety of data strings', () => {
    test('escapes HTML in data and drops links off the project', () => {
        const out = D.renderPast([{title: '<img src=x onerror=1>', summary: 's', link: 'https://example.com/x'}]);
        expect(out).toContain('&lt;img src=x onerror=1&gt;');
        expect(out).not.toContain('<a href');
        expect(D.safeLink('javascript:alert(1)')).toBeNull();
    });

    test('a flat chart line still gets a range', () => {
        expect(D.chart([{t: '2026-12-09T08:00:00Z', usd: 0}], 'usd', 'USD', 0)).toContain('role="img"');
    });
});

describe('load and boot', () => {
    const doc = () => {
        const els = {'sample-banner': {hidden: true}, 'load-error': {hidden: true, textContent: ''}};
        return {els, getElementById: (id) => (els[id] = els[id] || {hidden: true, innerHTML: '', textContent: ''})};
    };
    const res = (body) => ({ok: true, json: async () => body});

    test('live data first, with no SAMPLE banner', async () => {
        const d = doc();
        const live = {...sample(), sample: undefined};
        await D.boot(d, async (url) => (url === 'data/dashboard.json' ? res(live) : res(sample())));
        expect(d.els['sample-banner'].hidden).toBe(true);
        expect(d.els['overview-body'].innerHTML).toContain('Carry paper test');
    });

    test('falls back to the sample, and shows the SAMPLE banner', async () => {
        const d = doc();
        const fetchFn = async (url) => {
            if (url === 'data/dashboard.json') return {ok: false};
            return res(sample());
        };
        expect((await D.load(fetchFn)).sample).toBe(true);
        await D.boot(d, fetchFn);
        expect(d.els['sample-banner'].hidden).toBe(false);
        expect(d.els['paper-body'].innerHTML).toContain('Day 12 of at least 56');
    });

    test('no file at all, or a wrong schema, shows the error line', async () => {
        const d = doc();
        await D.boot(d, async () => { throw new Error('offline'); });
        expect(d.els['load-error'].hidden).toBe(false);
        expect(d.els['load-error'].textContent).toContain('could not be loaded');
        const d2 = doc();
        await D.boot(d2, async () => res({schema: 'other'}));
        expect(d2.els['load-error'].textContent).toContain('"other"');
    });
});

describe('round 1 review fixes', () => {
    const base = () => ({...sample()});

    test('a schema-valid file with null items gives an error result, not a throw', () => {
        const d = base();
        d.futures_t28 = {checklist: [null], results_published: false};
        d.carry_paper = {...d.carry_paper, equity: [null]};
        d.past_results = [null];
        let out;
        expect(() => { out = D.render(d); }).not.toThrow();
        expect(out.error).toContain('could not be read');
    });

    test('boot shows the error line when rendering throws or boot rejects', async () => {
        const els = {'sample-banner': {hidden: true}, 'load-error': {hidden: true, textContent: ''},
            freshness: {textContent: '', innerHTML: ''}};
        const doc = {getElementById: (id) => (els[id] = els[id] || {hidden: true, innerHTML: ''})};
        const d = base();
        d.past_results = [null];
        await D.boot(doc, async () => ({ok: true, json: async () => d}));
        expect(els['load-error'].hidden).toBe(false);
        expect(els['load-error'].textContent).toContain('could not be read');
        expect(els.freshness.textContent).toContain('could not be read');
    });

    test('freshness says when the data is late', () => {
        const d = base();
        const at = (iso) => D.render(d, new Date(iso)).freshness;
        expect(at('2026-12-20T09:00:00Z')).not.toContain('out of date');
        expect(at('2026-12-21T03:00:00Z')).toContain('This data is out of date: the update due 20 Dec 2026, 20:35 UTC');
        expect(D.render({...d, next_update: null}, new Date('2027-01-01T00:00:00Z')).freshness)
            .toContain('No next update is scheduled.');
    });

    test('positions, longs and the watcher use defined words', () => {
        const t = D.renderTestnet({last_status: {at: null, outcome: 'hold', position_usd: 50, target_usd: 0}});
        expect(t).toContain('glossary.html#long');
        expect(t).toContain('glossary.html#position');
        const p = D.renderPaper({point0: '2026-12-09T08:00:00Z', cap: '2027-06-09', watcher: {unit_active: true}});
        expect(p).toContain('glossary.html#position');
        expect(p).not.toContain('runner');
        expect(D.renderPaper({watcher: {unit_active: false}})).not.toContain('runner');
    });

    test('the futures text needs no developer words', () => {
        const f = D.renderFutures({issue: 418, checklist: [], results_published: false});
        expect(f).not.toMatch(/\bPR\b|tracking issue/);
        expect(f).toContain('its numbers stay private');
    });

    test('inherited keys are not statuses or outcomes', () => {
        expect(D.renderOverview([{id: 'x', status: 'constructor'}])).toContain('Unknown');
        expect(D.renderTestnet({last_status: {outcome: 'constructor'}})).toContain('see the order log');
    });
});

describe('futures checklist fold (phones)', () => {
    const step = (n, done) => ({item: `step ${n}`, done});
    // 2 done, 3 open, mixed order as in the issue body.
    const mixed = {issue: 418, results_published: false,
        checklist: [step(1, true), step(2, false), step(3, true), step(4, false), step(5, false)]};
    const order = (html) => [...html.matchAll(/<span>(step \d+)<\/span>/g)].map((m) => m[1]);
    const tag = (html, text) => html.split('<li').find((li) => li.includes(`<span>${text}</span>`));

    test('every step in issue order (the test sequence), each marked done or not done', () => {
        expect(order(D.renderFutures(mixed))).toEqual(['step 1', 'step 2', 'step 3', 'step 4', 'step 5']);
        expect(order(D.renderFutures(mixed, true))).toEqual(['step 1', 'step 2', 'step 3', 'step 4', 'step 5']);
        const f = D.renderFutures(mixed);
        expect(tag(f, 'step 1')).toContain('class="is-done"');
        expect(tag(f, 'step 1')).toContain(', done</span>');
        expect(tag(f, 'step 2')).toContain(', not done</span>');
        expect(tag(f, 'step 2')).not.toContain('is-done');
    });

    test('folded, the open steps shown are the first 8 open steps in issue order', () => {
        // Done and open steps interleaved: folding keeps open steps by their order among open steps.
        const list = Array.from({length: 20}, (_, i) => step(i + 1, i % 2 === 0));
        const c = D.renderFutures({checklist: list}, true);
        const shown = [...c.split('<li').slice(1)].filter((li) => !/^[^>]* hidden>/.test(li))
            .map((li) => /<span>(step \d+)<\/span>/.exec(li)[1]);
        expect(shown).toEqual(['step 2', 'step 4', 'step 6', 'step 8', 'step 10', 'step 12', 'step 14', 'step 16']);
        expect(c).toContain('and 2 more open steps');
    });

    test('a progress bar above the list, with counts from the data', () => {
        const f = D.renderFutures(mixed);
        expect(f).toContain('<p class="big" id="t28-progress-label">2 of 5 steps done.</p>');
        expect(f).toContain('<progress class="progress" id="t28-progress" max="5" value="2" '
            + 'aria-labelledby="t28-progress-label">2 of 5 steps done</progress>');
        expect(f.indexOf('<progress')).toBeLessThan(f.indexOf('<ol'));
        const many = {checklist: Array.from({length: 41}, (_, i) => step(i, i < 35))};
        expect(D.renderFutures(many)).toContain('max="41" value="35"');
        expect(D.renderFutures(many)).toContain('35 of 41 steps done.');
    });

    test('expanded: every step shown, the button says "Show fewer steps"', () => {
        const f = D.renderFutures(mixed);
        expect(f).toContain('<ol class="steps" id="t28-steps">');
        expect(f).toContain('<button type="button" class="fold" id="t28-fold" aria-expanded="true" '
            + 'aria-controls="t28-steps" data-total="5">Show fewer steps</button>');
        expect(f).not.toMatch(/<li[^>]* hidden/);
    });

    test('collapsed: only open steps shown, the button says "Show all 5 steps"', () => {
        const f = D.renderFutures(mixed, true);
        expect(f).toContain('aria-expanded="false" aria-controls="t28-steps" data-total="5">Show all 5 steps</button>');
        expect(tag(f, 'step 1')).toContain(' data-fold hidden>');
        expect(tag(f, 'step 3')).toContain(' data-fold hidden>');
        expect(tag(f, 'step 2')).not.toContain('data-fold');
        expect(f).not.toContain('more open step');
    });

    test('collapsed with more than 8 open steps: the first 8 and an "and N more" line', () => {
        const f = {checklist: [...Array.from({length: 10}, (_, i) => step(i + 1, false)), step(11, true)]};
        const c = D.renderFutures(f, true);
        expect(tag(c, 'step 8')).not.toContain('data-fold');
        expect(tag(c, 'step 9')).toContain(' data-fold hidden>');
        expect(c).toContain('<p class="steps-more" data-fold-more>and 2 more open steps</p>');
        expect(D.renderFutures(f)).toContain('<p class="steps-more" data-fold-more hidden>and 2 more open steps</p>');
        const nine = {checklist: Array.from({length: 9}, (_, i) => step(i + 1, false))};
        expect(D.renderFutures(nine, true)).toContain('and 1 more open step</p>');
    });

    test('no toggle when nothing would fold', () => {
        const f = D.renderFutures({checklist: [step(1, false), step(2, false)]}, true);
        expect(f).not.toContain('<button');
        expect(f).not.toContain('data-fold');
        expect(f).toContain('max="2" value="0"');
    });

    // A small stand-in for the page: the attributes the fold reads and writes.
    const fakeDoc = (html) => {
        const items = html.split('<li').slice(1).map((li) => ({fold: / data-fold[ >]/.test(li.split('>')[0] + '>'),
            hidden: /^[^>]* hidden>/.test(li)}));
        const more = {hidden: / data-fold-more hidden/.test(html)};
        const btn = {attrs: {}, textContent: '', handlers: [],
            setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; },
            addEventListener(type, fn) { this.handlers.push([type, fn]); }};
        const m = /<button[^>]*aria-expanded="(\w+)"[^>]*data-total="(\d+)">([^<]*)</.exec(html);
        if (m) Object.assign(btn, {attrs: {'aria-expanded': m[1], 'data-total': m[2]}, textContent: m[3]});
        const els = {'sample-banner': {hidden: true}, 'load-error': {hidden: true}};
        return {items, more, btn, els, getElementById: (id) => (id === 't28-fold' ? (m ? btn : null)
            : (els[id] = els[id] || {hidden: true, innerHTML: ''})),
        querySelectorAll: (sel) => (sel === '[data-fold]' ? items.filter((i) => i.fold) : [more])};
    };

    test('setFold flips aria-expanded, the label and what is hidden', () => {
        const doc = fakeDoc(D.renderFutures({checklist: [...Array.from({length: 9}, (_, i) => step(i, false)),
            step(9, true)]}, true));
        expect(doc.items.filter((i) => i.hidden)).toHaveLength(2);
        expect(D.setFold(doc, true)).toBe(true);
        expect(doc.btn.attrs['aria-expanded']).toBe('true');
        expect(doc.btn.textContent).toBe('Show fewer steps');
        expect(doc.items.filter((i) => i.hidden)).toHaveLength(0);
        expect(doc.more.hidden).toBe(true);
        D.setFold(doc, false);
        expect(doc.btn.attrs['aria-expanded']).toBe('false');
        expect(doc.btn.textContent).toBe('Show all 10 steps');
        expect(doc.items.filter((i) => i.hidden)).toHaveLength(2);
        expect(doc.more.hidden).toBe(false);
        expect(D.setFold(fakeDoc(''), true)).toBe(false);
    });

    test('boot: collapsed on a phone, expanded otherwise, and a click toggles', async () => {
        const d = {...sample(), futures_t28: mixed};
        const fetchFn = async () => ({ok: true, json: async () => d});
        for (const [narrow, expanded] of [[true, 'false'], [false, 'true']]) {
            const html = D.render(d, null, {foldSteps: narrow})['futures-body'];
            const doc = fakeDoc(html);
            await D.boot(doc, fetchFn, narrow);
            expect(doc.els['futures-body'].innerHTML).toBe(html);
            expect(doc.btn.attrs['aria-expanded']).toBe(expanded);
            expect(doc.btn.handlers.map(([type]) => type)).toEqual(['click']);
            doc.btn.handlers[0][1]();
            expect(doc.btn.attrs['aria-expanded']).toBe(expanded === 'true' ? 'false' : 'true');
        }
        expect(D.PHONE_QUERY).toBe('(max-width: 640px)');
        const win = (w) => ({matchMedia: (q) => ({matches: q === D.PHONE_QUERY && w <= 640})});
        expect([D.isPhone(win(390)), D.isPhone(win(834)), D.isPhone({})]).toEqual([true, false, false]);
    });
});

describe('glossary', () => {
    const ids = new Set([...read('glossary.html').matchAll(/<div id="([a-z0-9-]+)"><dt>/g)].map((m) => m[1]));
    const refs = (text, re) => [...text.matchAll(re)].map((m) => m[1]);

    test('every term linked from index.html exists in glossary.html', () => {
        const used = refs(read('index.html'), /glossary\.html#([a-z0-9-]+)/g);
        expect(used.length).toBeGreaterThan(15);
        expect(used.filter((id) => !ids.has(id))).toEqual([]);
    });

    test('every term linked from app.js and from inside the glossary exists', () => {
        const fromApp = refs(read('app.js'), /term\('([a-z0-9-]+)'/g);
        const list = read('glossary.html').split('<dl class="glossary">')[1].split('</dl>')[0];
        const inside = refs(list, /href="#([a-z0-9-]+)"/g);
        expect(fromApp.length).toBeGreaterThan(10);
        expect([...fromApp, ...inside].filter((id) => !ids.has(id))).toEqual([]);
    });

    test('names every term #530 lists', () => {
        for (const id of ['carry', 'funding', 'perpetual', 'dated-future', 'paper-test', 'testnet', 'holdout',
            'walk-forward', 'r-multiple', 'pre-registration', 'freeze', 'odds-enhancers', 'proximal-line',
            'distal-line', 'roll']) {
            expect(ids.has(id)).toBe(true);
        }
    });
});
