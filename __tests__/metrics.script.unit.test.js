/*
 * Tests for the I/O layer of scripts/metrics/agent-pr-metrics.js with a stubbed fetch (no network):
 * rate-limit exit code, tolerated sub-request failures, --since early stop, Link pagination,
 * page cap warning, and the read-only guarantee.
 */
const { run, makeClient } = require('../scripts/metrics/agent-pr-metrics');

const pull = require('./fixtures/metrics/pull-merged.json');
const commits = require('./fixtures/metrics/commits.json');
const workflowRuns = require('./fixtures/metrics/workflow-runs.json');
const issues = require('./fixtures/metrics/issues.json');
const checkSuccess = require('./fixtures/metrics/check-runs-success.json');

const REPO = '/repos/acme-org/widget-bot';
const API = 'https://api.github.com';

function reply(status, body, headers = {}) {
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    return {
        status,
        ok: status >= 200 && status < 300,
        headers: { get: (k) => (k.toLowerCase() in lower ? lower[k.toLowerCase()] : null) },
        json: async () => body,
    };
}

// routes: array of [RegExp on the path+query, handler(url) -> reply]
function fakeFetch(routes) {
    const calls = [];
    const impl = async (url, init) => {
        calls.push({ url, method: init && init.method });
        const path = url.replace(API, '');
        for (const [re, handler] of routes) {
            if (re.test(path)) return handler(url);
        }
        return reply(404, {});
    };
    impl.calls = calls;
    return impl;
}

function harness(fetchImpl, argv, env = {}) {
    const out = [];
    const err = [];
    const io = { fetch: fetchImpl, stdout: (t) => out.push(t), stderr: (t) => err.push(t) };
    return run(argv, env, io).then((code) => ({ code, out: out.join(''), err: err.join('') }));
}

const listed = [
    { number: 12, merged_at: pull.merged_at, updated_at: pull.merged_at, user: { login: 'alice-dev', type: 'User' } },
    { number: 13, merged_at: null, updated_at: pull.merged_at, user: { login: 'alice-dev', type: 'User' } },
    {
        number: 14, merged_at: pull.merged_at, updated_at: pull.merged_at,
        user: { login: 'dependabot[bot]', type: 'Bot' },
    },
];

const happyRoutes = (overrides = []) => [
    ...overrides,
    [/\/pulls\?state=closed/, () => reply(200, listed)],
    [/\/pulls\/12\/commits/, () => reply(200, commits)],
    [/\/pulls\/12$/, () => reply(200, pull)],
    [/\/commits\/aaa111\/check-runs/, () => reply(200, checkSuccess)],
    [/\/actions\/runs/, () => reply(200, workflowRuns)],
    [/\/issues\?/, () => reply(200, issues)],
];

describe('agent-pr-metrics script', () => {
    test('happy path: json output, bots excluded, only GET requests, token sent as a header only', async () => {
        const f = fakeFetch(happyRoutes());
        const res = await harness(f, ['--repo', 'acme-org/widget-bot', '--format', 'json'], { GITHUB_TOKEN: 't0k' });
        expect(res.code).toBe(0);
        const parsed = JSON.parse(res.out);
        expect(parsed.prs).toHaveLength(1);
        expect(parsed.prs[0]).toMatchObject({
            number: 12, task_id: 'T07', first_push_ci: 'success', failed_ci_runs: 3, escaped_defects: 2,
            rework_commits: 2, brief: 'v2-checklist',
        });
        expect(res.err).toContain('1 merged PRs in range (1 bot-authored excluded)');
        expect(res.err).not.toContain('GITHUB_TOKEN or GH_TOKEN set');
        expect(f.calls.length).toBeGreaterThan(5);
        expect(f.calls.every((c) => c.method === 'GET')).toBe(true);
        expect(f.calls.every((c) => c.url.startsWith(`${API}/`))).toBe(true);
        expect(JSON.stringify(f.calls)).not.toContain('t0k');
    });

    test('--include-bots keeps the bot PR', async () => {
        const botPull = { ...pull, number: 14, user: { login: 'dependabot[bot]', type: 'Bot' } };
        const f = fakeFetch(happyRoutes([[/\/pulls\/14$/, () => reply(200, botPull)],
            [/\/pulls\/14\/commits/, () => reply(200, [])]]));
        const res = await harness(f, ['--repo', 'acme-org/widget-bot', '--format', 'csv', '--include-bots']);
        expect(res.code).toBe(0);
        expect(res.out.trim().split('\n')).toHaveLength(3);
        expect(res.err).toContain('no GITHUB_TOKEN or GH_TOKEN set');
    });

    test('a rate limit exits 3 with the reset time and a token hint', async () => {
        const limited = { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000000' };
        const f = fakeFetch([[/.*/, () => reply(403, {}, limited)]]);
        const res = await harness(f, ['--repo', 'acme-org/widget-bot']);
        expect(res.code).toBe(3);
        expect(res.err).toContain('rate limit reached (resets 2027-01-15T08:00:00.000Z)');
        expect(res.err).toContain('Set GITHUB_TOKEN or GH_TOKEN');
        expect(res.out).toBe('');
    });

    test('a 403 that is not a rate limit is an ordinary error (exit 1)', async () => {
        const f = fakeFetch([[/.*/, () => reply(403, {}, { 'x-ratelimit-remaining': '55' })]]);
        const res = await harness(f, ['--repo', 'acme-org/widget-bot'], { GH_TOKEN: 'x' });
        expect(res.code).toBe(1);
        expect(res.err).toContain('HTTP 403');
    });

    test('a failing check-runs call is tolerated and the first push is unknown', async () => {
        const f = fakeFetch(happyRoutes([[/\/commits\/aaa111\/check-runs/, () => reply(500, {})]]));
        const res = await harness(f, ['--repo', 'acme-org/widget-bot', '--format', 'json']);
        expect(res.code).toBe(0);
        expect(JSON.parse(res.out).prs[0].first_push_ci).toBe('unknown');
        expect(res.err).toContain('check runs unavailable');
    });

    test('a failing workflow-runs call leaves failed_ci_runs empty', async () => {
        const f = fakeFetch(happyRoutes([[/\/actions\/runs/, () => reply(500, {})]]));
        const res = await harness(f, ['--repo', 'acme-org/widget-bot', '--format', 'json']);
        expect(res.code).toBe(0);
        expect(JSON.parse(res.out).prs[0].failed_ci_runs).toBeNull();
        expect(res.err).toContain('workflow runs unavailable');
    });

    test('--since stops paging once a whole page is older than the date', async () => {
        const old = [{ number: 1, merged_at: '2025-01-01T00:00:00Z', updated_at: '2025-01-01T00:00:00Z', user: {} }];
        const f = fakeFetch([
            [/\/pulls\?state=closed/, () => reply(200, old, { Link: `<${API}${REPO}/pulls?page=2>; rel="next"` })],
            [/\/issues\?/, () => reply(200, [])],
        ]);
        const res = await harness(f, ['--repo', 'acme-org/widget-bot', '--since', '2026-01-01']);
        expect(res.code).toBe(0);
        expect(f.calls.some((c) => c.url.includes('page=2'))).toBe(false);
        expect(res.out).toContain('(no merged PRs in range)');
    });

    test('an unparseable --since is an error', async () => {
        const res = await harness(fakeFetch([]), ['--repo', 'acme-org/widget-bot', '--since', 'soon']);
        expect(res.code).toBe(1);
        expect(res.err).toContain('--since');
    });

    test('rejects a bad --repo, a bad --format and unknown options without any request', async () => {
        const f = fakeFetch([]);
        expect((await harness(f, ['--repo', '../..'])).code).toBe(1);
        expect((await harness(f, ['--repo', 'nope'])).code).toBe(1);
        expect((await harness(f, ['--repo', 'a/b', '--format', 'xml'])).code).toBe(1);
        expect((await harness(f, ['--bogus'])).code).toBe(1);
        expect(f.calls).toHaveLength(0);
    });

    test('--help prints usage and exits 0', async () => {
        const res = await harness(fakeFetch([]), ['--help']);
        expect(res.code).toBe(0);
        expect(res.out).toContain('Usage:');
    });
});

describe('makeClient pagination', () => {
    const next = (n) => ({ Link: `<${API}/repos/a/b/items?page=${n}>; rel="next"` });

    test('follows rel="next" links and concatenates pages', async () => {
        const f = fakeFetch([
            [/page=2/, () => reply(200, [3, 4], next(3))],
            [/page=3/, () => reply(200, [5])],
            [/items/, () => reply(200, [1, 2], next(2))],
        ]);
        const client = makeClient(undefined, { fetch: f });
        expect(await client.paginate('/repos/a/b/items')).toEqual([1, 2, 3, 4, 5]);
        expect(f.calls).toHaveLength(3);
    });

    test('warns, naming the endpoint and the cap, when pages remain at the cap', async () => {
        const warnings = [];
        const f = fakeFetch([[/items/, () => reply(200, [1], next(9))]]);
        const client = makeClient(undefined, { fetch: f, log: (m) => warnings.push(m) });
        expect(await client.paginate('/repos/a/b/items?per_page=1', { maxPages: 2 })).toEqual([1, 1]);
        expect(warnings).toEqual(['warning: hit the page cap (2) for /repos/a/b/items; results are truncated']);
    });

    test('no warning when the last page is the cap page, or when stop() ends the loop', async () => {
        const warnings = [];
        const f = fakeFetch([[/items/, () => reply(200, [1], next(9))]]);
        const client = makeClient(undefined, { fetch: f, log: (m) => warnings.push(m) });
        await client.paginate('/repos/a/b/items', { maxPages: 3, stop: () => true });
        const g = fakeFetch([[/items/, () => reply(200, [1])]]);
        const quiet = makeClient(undefined, { fetch: g, log: (m) => warnings.push(m) });
        await quiet.paginate('/repos/a/b/items', { maxPages: 1 });
        expect(warnings).toEqual([]);
    });

    test('never follows a next link to another host, so the token cannot leak', async () => {
        const f = fakeFetch([[/items/, () => reply(200, [1], { Link: '<https://evil.example/x>; rel="next"' })]]);
        const client = makeClient('secret', { fetch: f });
        await expect(client.paginate('/repos/a/b/items')).rejects.toThrow('non-GitHub URL');
        expect(f.calls).toHaveLength(1);
    });
});
