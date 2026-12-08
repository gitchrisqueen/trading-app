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
        expect(out['futures-body']).toContain('0 of 5 steps done.');
        expect(out['futures-body'])
            .toContain('No result numbers are shown here until the results are published on GitHub.');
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
            .toContain('The results are published');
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
        expect(f).toContain('until the results are published on GitHub');
    });

    test('inherited keys are not statuses or outcomes', () => {
        expect(D.renderOverview([{id: 'x', status: 'constructor'}])).toContain('Unknown');
        expect(D.renderTestnet({last_status: {outcome: 'constructor'}})).toContain('see the order log');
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
