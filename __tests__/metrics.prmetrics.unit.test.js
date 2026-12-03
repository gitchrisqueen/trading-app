/*
 * Unit tests for src/metrics/prmetrics.js. Fixtures in __tests__/fixtures/metrics/ are shaped
 * like GitHub REST responses and use invented repo and user names. No network.
 */
const m = require('../src/metrics/prmetrics');
const { parseArgs } = require('../scripts/metrics/agent-pr-metrics');

const pull = require('./fixtures/metrics/pull-merged.json');
const commits = require('./fixtures/metrics/commits.json');
const checkSuccess = require('./fixtures/metrics/check-runs-success.json');
const checkFailure = require('./fixtures/metrics/check-runs-failure.json');
const checkPending = require('./fixtures/metrics/check-runs-pending.json');
const checkCancelled = require('./fixtures/metrics/check-runs-cancelled.json');
const checkEmpty = require('./fixtures/metrics/check-runs-empty.json');
const workflowRuns = require('./fixtures/metrics/workflow-runs.json');
const issues = require('./fixtures/metrics/issues.json');

describe('parseRepoUrl', () => {
    test('handles the package.json, ssh and plain forms', () => {
        expect(m.parseRepoUrl('git+https://github.com/acme-org/widget-bot.git')).toBe('acme-org/widget-bot');
        expect(m.parseRepoUrl('git@github.com:acme-org/widget-bot.git')).toBe('acme-org/widget-bot');
        expect(m.parseRepoUrl('https://github.com/acme-org/widget-bot')).toBe('acme-org/widget-bot');
    });
    test('returns null for anything else', () => {
        expect(m.parseRepoUrl('https://example.com/a/b')).toBeNull();
        expect(m.parseRepoUrl(undefined)).toBeNull();
    });
});

describe('parseTaskId', () => {
    test('reads the id from the title', () => {
        expect(m.parseTaskId('feat(parser): add widget parser (T07)', 'whatever')).toBe('T07');
        expect(m.parseTaskId('E02: add thing', null)).toBe('E02');
    });
    test('keeps a lower-case suffix', () => {
        expect(m.parseTaskId('docs: V01a diagrams', null)).toBe('V01a');
    });
    test('falls back to the branch and normalises case', () => {
        expect(m.parseTaskId('fix: no id here', 'e07-agent-pr-metrics')).toBe('E07');
        expect(m.parseTaskId('fix: no id here', 'feature/v01A-diagrams')).toBe('V01a');
    });
    test('prefers the title over the branch', () => {
        expect(m.parseTaskId('feat: x (T03)', 't09-other')).toBe('T03');
    });
    test('does not match inside words, versions or longer numbers', () => {
        expect(m.parseTaskId('bump node to v18.2 and ES2020 (#12)', 'dependabot/npm/lodash-4.17.21')).toBeNull();
        expect(m.parseTaskId(undefined, undefined)).toBeNull();
    });
});

describe('parseBriefTag', () => {
    test('reads the tag from a Brief: line', () => {
        expect(m.parseBriefTag(pull.body)).toBe('v2-checklist');
        expect(m.parseBriefTag('x\r\n  brief:   plain-v1  \r\ny')).toBe('plain-v1');
    });
    test('takes the first tag and ignores mid-line mentions', () => {
        expect(m.parseBriefTag('Brief: a\nBrief: b')).toBe('a');
        expect(m.parseBriefTag('see the Brief: note')).toBeNull();
    });
    test('null for an empty tag, an empty body or a non-string', () => {
        expect(m.parseBriefTag('Brief:   \nrest')).toBeNull();
        expect(m.parseBriefTag('')).toBeNull();
        expect(m.parseBriefTag(null)).toBeNull();
    });
});

describe('isBotUser', () => {
    test('detects bots by type or login suffix', () => {
        expect(m.isBotUser({ login: 'dependabot[bot]', type: 'Bot' })).toBe(true);
        expect(m.isBotUser({ login: 'renovate[bot]' })).toBe(true);
        expect(m.isBotUser({ login: 'alice-dev', type: 'User' })).toBe(false);
        expect(m.isBotUser(null)).toBe(false);
    });
});

describe('rework and first commit', () => {
    test('counts commits dated after the PR opened', () => {
        expect(m.countReworkCommits(commits, pull.created_at)).toBe(2);
    });
    test('zero when every commit predates the PR, null when input is unusable', () => {
        expect(m.countReworkCommits([commits[0]], pull.created_at)).toBe(0);
        expect(m.countReworkCommits(null, pull.created_at)).toBeNull();
        expect(m.countReworkCommits(commits, 'not a date')).toBeNull();
    });
    test('falls back to the author date and skips undated commits', () => {
        const odd = [{ sha: 'a', commit: { author: { date: '2026-03-01T12:00:00Z' } } }, { sha: 'b' }];
        expect(m.countReworkCommits(odd, pull.created_at)).toBe(1);
    });
    test('first commit sha', () => {
        expect(m.firstCommitSha(commits)).toBe('aaa111');
        expect(m.firstCommitSha([])).toBeNull();
        expect(m.firstCommitSha(undefined)).toBeNull();
    });
});

describe('firstPushResult', () => {
    test('success when every run passed, neutral and skipped included', () => {
        expect(m.firstPushResult(checkSuccess)).toBe('success');
    });
    test('failure when any run failed', () => {
        expect(m.firstPushResult(checkFailure)).toBe('failure');
        expect(m.firstPushResult(checkFailure.check_runs)).toBe('failure');
    });
    test('a failure wins over a run still going', () => {
        const mixed = [{ status: 'in_progress', conclusion: null }, { status: 'completed', conclusion: 'timed_out' }];
        expect(m.firstPushResult(mixed)).toBe('failure');
    });
    test('unknown when a run is still going, cancelled, missing or the input is bad', () => {
        expect(m.firstPushResult(checkPending)).toBe('unknown');
        expect(m.firstPushResult(checkCancelled)).toBe('unknown');
        expect(m.firstPushResult(checkEmpty)).toBe('unknown');
        expect(m.firstPushResult(null)).toBe('unknown');
        expect(m.firstPushResult({})).toBe('unknown');
    });
});

describe('countFailedCiRuns', () => {
    test('counts distinct failed runs of this PR before merge', () => {
        // run 1 (listed twice, counted once), run 2, and run 5 (matched by PR number, timed out).
        // Not counted: other SHA (4), after merge (6), cancelled (7), success (3).
        expect(m.countFailedCiRuns(workflowRuns, pull, commits)).toBe(3);
    });
    test('accepts a bare array and returns null when runs are unreadable', () => {
        expect(m.countFailedCiRuns(workflowRuns.workflow_runs, pull, commits)).toBe(3);
        expect(m.countFailedCiRuns(null, pull, commits)).toBeNull();
    });
    test('zero for an empty list', () => {
        expect(m.countFailedCiRuns([], pull, commits)).toBe(0);
    });
});

describe('escaped defects', () => {
    test('attributes bug issues to the merged PRs they name', () => {
        const counts = m.attributeEscapedDefects(issues, [12, 14, 30]);
        // #12: issues 20 and 21. #14: issue 21. Ignored: non-bug 22, pull request 23, #99 not merged.
        expect(counts.get(12)).toBe(2);
        expect(counts.get(14)).toBe(1);
        expect(counts.get(30)).toBe(0);
        expect(counts.has(99)).toBe(false);
    });
    test('an issue does not count against itself and bad input is empty', () => {
        const self = [{ number: 5, labels: ['bug'], body: 'duplicate of #5' }];
        expect(m.attributeEscapedDefects(self, [5]).get(5)).toBe(0);
        expect(m.attributeEscapedDefects(undefined, [5]).get(5)).toBe(0);
    });
    test('parsePrReferences de-duplicates and skips URL fragments and non-text', () => {
        expect(m.parsePrReferences('#3, #12 and #3; abc#7; a/b#8')).toEqual([3, 12]);
        expect(m.parsePrReferences(null)).toEqual([]);
    });
});

describe('buildPrRow', () => {
    const row = m.buildPrRow({
        pull, commits, checkRuns: checkFailure, workflowRuns, escapedDefects: 2, rounds: 3,
    });
    test('assembles every metric', () => {
        expect(row).toEqual({
            number: 12,
            title: 'feat(parser): add widget parser (T07)',
            task_id: 'T07',
            author: 'alice-dev',
            opened_at: '2026-03-01T10:00:00Z',
            merged_at: '2026-03-01T16:30:00Z',
            hours_to_merge: 6.5,
            commits: 3,
            rework_commits: 2,
            additions: 120,
            deletions: 30,
            changed_files: 4,
            first_push_ci: 'failure',
            failed_ci_runs: 3,
            escaped_defects: 2,
            review_rounds: 3,
            brief: 'v2-checklist',
        });
    });
    test('first_push_ci is unknown without check runs or without commits, never guessed', () => {
        expect(m.buildPrRow({ pull, commits, checkRuns: null, workflowRuns: null }).first_push_ci).toBe('unknown');
        expect(m.buildPrRow({ pull, commits: [], checkRuns: checkSuccess, workflowRuns: null }).first_push_ci)
            .toBe('unknown');
    });
    test('missing optional data becomes null, not zero', () => {
        const bare = m.buildPrRow({ pull: { number: 1 }, commits: undefined, checkRuns: null, workflowRuns: null });
        expect(bare).toMatchObject({
            hours_to_merge: null, commits: null, rework_commits: null, additions: null,
            failed_ci_runs: null, review_rounds: null, brief: null, task_id: null, escaped_defects: 0,
        });
    });
    test('commit count falls back to the PR field', () => {
        expect(m.buildPrRow({ pull, commits: undefined, checkRuns: null, workflowRuns: null }).commits).toBe(3);
    });
});

describe('median', () => {
    test('odd count', () => expect(m.median([5, 1, 3])).toBe(3));
    test('even count averages the middle two', () => expect(m.median([4, 1, 3, 2])).toBe(2.5));
    test('ignores null and non-numbers', () => expect(m.median([null, 2, undefined, 'x', 4])).toBe(3));
    test('null for empty input', () => {
        expect(m.median([])).toBeNull();
        expect(m.median(undefined)).toBeNull();
    });
});

describe('summarize and formatting', () => {
    const rowOf = (over) => ({
        number: 1, title: 't', task_id: null, author: 'a', opened_at: '', merged_at: '2026-03-01T00:00:00Z',
        hours_to_merge: 2, commits: 1, rework_commits: 0, additions: 10, deletions: 5, changed_files: 2,
        first_push_ci: 'success', failed_ci_runs: 0, escaped_defects: 0, review_rounds: null, brief: null, ...over,
    });
    const rows = [
        rowOf({
            number: 3, merged_at: '2026-03-03T00:00:00Z', hours_to_merge: 4,
            first_push_ci: 'failure', escaped_defects: 1,
        }),
        rowOf({ number: 1, merged_at: '2026-03-01T00:00:00Z', hours_to_merge: 2, first_push_ci: 'success' }),
        rowOf({
            number: 2, merged_at: '2026-03-02T00:00:00Z', hours_to_merge: 9,
            first_push_ci: 'unknown', review_rounds: 2,
        }),
        rowOf({
            number: 4, merged_at: '2026-03-04T00:00:00Z', hours_to_merge: 7,
            first_push_ci: 'success', additions: null,
        }),
    ];

    test('medians carry sample sizes and the pass rate excludes unknown', () => {
        const s = m.summarize(rows);
        expect(s.prs).toBe(4);
        expect(s.hours_to_merge).toEqual({ median: 5.5, n: 4 });
        expect(s.lines_changed).toEqual({ median: 15, n: 3 });
        expect(s.review_rounds).toEqual({ median: 2, n: 1 });
        expect(s.first_push_pass_rate).toEqual({ rate: 66.67, passed: 2, known: 3, unknown: 1 });
        expect(s.escaped_defects).toEqual({ total: 1, prs_affected: 1 });
    });

    test('empty input summarises to nulls and zero counts', () => {
        const s = m.summarize([]);
        expect(s.prs).toBe(0);
        expect(s.hours_to_merge).toEqual({ median: null, n: 0 });
        expect(s.first_push_pass_rate).toEqual({ rate: null, passed: 0, known: 0, unknown: 0 });
        expect(m.summarize(undefined).prs).toBe(0);
    });

    test('ordering is by merge time then number, whatever the input order', () => {
        expect(m.sortRows(rows).map((r) => r.number)).toEqual([1, 2, 3, 4]);
        const tie = m.sortRows([rowOf({ number: 9 }), rowOf({ number: 5 })]);
        expect(tie.map((r) => r.number)).toEqual([5, 9]);
        expect(m.toCsv(rows)).toBe(m.toCsv([...rows].reverse()));
    });

    test('csv has a header, escapes fields and neutralises formulas', () => {
        const csv = m.toCsv([rowOf({ title: 'say "hi", ok', brief: '=SUM(A1)', review_rounds: 2 })]);
        const [header, line] = csv.trim().split('\n');
        expect(header.split(',')[0]).toBe('number');
        expect(line).toContain('"say ""hi"", ok"');
        expect(line).toContain("'=SUM(A1)");
        expect(line.split(',').length).toBeGreaterThan(10);
    });

    test('json has summary and prs with every column, null for missing', () => {
        const parsed = JSON.parse(m.toJson(rows));
        expect(parsed.prs.map((p) => p.number)).toEqual([1, 2, 3, 4]);
        expect(Object.keys(parsed.prs[0])).toEqual(m.COLUMNS);
        expect(parsed.prs[0].brief).toBeNull();
        expect(parsed.summary.prs).toBe(4);
    });

    test('markdown has one table and a summary line with sample sizes', () => {
        const md = m.toMarkdown([rowOf({ title: 'a | b\nc' }), ...rows]);
        expect(md.split('\n')[0]).toBe(`| ${m.COLUMNS.join(' | ')} |`);
        expect(md).toContain('a \\| b c');
        const last = md.trim().split('\n').pop();
        expect(last).toContain('PRs: 5');
        expect(last).toContain('median hours to merge');
        expect(last).toMatch(/first-push CI pass rate 75% \(3\/4 known, 1 unknown\)/);
        expect(last).toContain('escaped defects 1 across 1 PRs');
    });

    test('markdown neutralises HTML and code spans in untrusted cells', () => {
        const md = m.toMarkdown([rowOf({ title: '<img src=x onerror=1> `x`' })]);
        expect(md).toContain('&lt;img src=x onerror=1&gt; \\`x\\`');
        expect(md).not.toContain('<img');
    });

    test('markdown and summary line for empty input', () => {
        const md = m.toMarkdown([]);
        expect(md).toContain('(no merged PRs in range)');
        expect(md.split('\n')[2]).toBe(`| (no merged PRs in range)${' |'.repeat(m.COLUMNS.length - 1)} |`);
        expect(md.trim().split('\n').pop()).toBe(
            'PRs: 0; median hours to merge n/a (n=0); median rework commits n/a (n=0); '
            + 'median lines changed n/a (n=0); median review rounds n/a (n=0); '
            + 'first-push CI pass rate n/a (0 known, 0 unknown); escaped defects 0 across 0 PRs'
        );
        expect(m.toCsv([])).toBe(`${m.COLUMNS.join(',')}\n`);
        expect(JSON.parse(m.toJson([])).prs).toEqual([]);
    });
});

describe('edge inputs after the helper refactor', () => {
    test('parsePrReferences de-duplicates in order and ignores non-strings', () => {
        expect(m.parsePrReferences('fixes #12, #7 and #12 again; org/repo#9')).toEqual([12, 7]);
        expect(m.parsePrReferences(['#5'])).toEqual([]);
        expect(m.parsePrReferences(null)).toEqual([]);
    });
    test('isBotUser reads type or a [bot] login and tolerates a missing user', () => {
        expect(m.isBotUser({ type: 'Bot', login: 'x' })).toBe(true);
        expect(m.isBotUser({ type: 'User', login: 'dependabot[bot]' })).toBe(true);
        expect(m.isBotUser({ type: 'User' })).toBe(false);
        expect(m.isBotUser(null)).toBe(false);
    });
    test('firstCommitSha is null for a non-list or an empty list', () => {
        expect(m.firstCommitSha([])).toBeNull();
        expect(m.firstCommitSha('abc')).toBeNull();
        expect(m.firstCommitSha([{ sha: 'abc123' }])).toBe('abc123');
    });
    test('countReworkCommits uses the author date when the committer date is missing', () => {
        const list = [
            { commit: { author: { date: '2026-01-02T00:00:00Z' } } },
            { commit: {} },
            null,
        ];
        expect(m.countReworkCommits(list, '2026-01-01T00:00:00Z')).toBe(1);
    });
    test('countFailedCiRuns counts a run that lists the PR number once, and skips runs after the merge', () => {
        const prPull = { number: 5, merged_at: '2026-01-02T00:00:00Z' };
        const run = (id, conclusion, created, extra) => ({
            id, conclusion, head_sha: 'x', created_at: `2026-01-0${created}T00:00:00Z`, ...extra,
        });
        const listed = { pull_requests: [{ number: 5 }] };
        const runs = [
            run(1, 'failure', 1, listed),
            run(1, 'failure', 1, listed),
            run(2, 'failure', 3, listed),
            run(3, 'cancelled', 1, listed),
            run(4, 'failure', 1),
        ];
        expect(m.countFailedCiRuns({ workflow_runs: runs }, prPull, [])).toBe(1);
        expect(m.countFailedCiRuns('nope', prPull, [])).toBeNull();
    });
    test('escaped defects accept string and object labels and ignore pull requests', () => {
        const list = [
            { number: 20, labels: ['bug'], body: 'broke by #5' },
            { number: 21, labels: [{ name: 'bug' }], body: 'broke by #5 and #6' },
            { number: 22, labels: [{ name: 'docs' }], body: 'see #5' },
            { number: 23, labels: ['bug'], body: 'see #5', pull_request: {} },
            { number: 5, labels: ['bug'], body: 'self #5' },
        ];
        const counts = m.attributeEscapedDefects(list, [5, 6]);
        expect(counts.get(5)).toBe(2);
        expect(counts.get(6)).toBe(1);
        expect(m.attributeEscapedDefects(null, [5]).get(5)).toBe(0);
    });
    test('buildPrRow gives null hours for an unreadable date and falls back to the pull commit count', () => {
        const pr = { number: 1, created_at: 'bad', merged_at: '2026-01-01T00:00:00Z', commits: 3 };
        const row = m.buildPrRow({ pull: pr });
        expect(row.hours_to_merge).toBeNull();
        expect(row.commits).toBe(3);
        expect(row.additions).toBeNull();
        expect(row.first_push_ci).toBe(m.UNKNOWN);
        expect(row.escaped_defects).toBe(0);
    });
});

describe('script argument parsing', () => {
    test('reads every option', () => {
        expect(parseArgs(['--repo', 'a/b', '--since', '2026-01-01', '--rounds-file', 'r.json',
            '--format', 'csv', '--include-bots'])).toEqual({
            repo: 'a/b', since: '2026-01-01', roundsFile: 'r.json', format: 'csv', includeBots: true,
        });
        expect(parseArgs([])).toEqual({ format: 'md', includeBots: false });
        expect(parseArgs(['--help']).help).toBe(true);
    });
    test('rejects unknown options and missing values', () => {
        expect(() => parseArgs(['--nope'])).toThrow('unknown option');
        expect(() => parseArgs(['--repo'])).toThrow('needs a value');
        expect(() => parseArgs(['--repo', '--since'])).toThrow('needs a value');
    });
});
