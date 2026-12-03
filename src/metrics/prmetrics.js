/*
 * Pure parsing, aggregation and formatting helpers for the agent-PR metrics
 * report (scripts/metrics/agent-pr-metrics.js). No network and no file access
 * here, so every function is unit-tested against fixture JSON. See docs/metrics.md.
 */
'use strict';

const UNKNOWN = 'unknown';
const HOUR_MS = 3600 * 1000;

// Conclusions that make a CI check or workflow run count as failed.
const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure', 'action_required']);
// Conclusions that count as passed for a check run.
const PASSED_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);

const COLUMNS = [
  'number', 'title', 'task_id', 'author', 'opened_at', 'merged_at', 'hours_to_merge',
  'commits', 'rework_commits', 'additions', 'deletions', 'changed_files',
  'first_push_ci', 'failed_ci_runs', 'escaped_defects', 'review_rounds', 'brief',
];

const REPO_URL_RE = /github\.com[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i;
const TITLE_ID_RE = /(?<![A-Za-z0-9])([A-Z])(\d{2})([a-z])?(?![A-Za-z0-9])/;
const BRANCH_ID_RE = /(?<![A-Za-z0-9])([A-Za-z])(\d{2})([A-Za-z])?(?![A-Za-z0-9])/;
const BRIEF_RE = /^[ \t]*Brief:[ \t]*(\S.*?)[ \t]*$/im;
const PR_REF_RE = /(?<![A-Za-z0-9/])#(\d+)\b/g;

// ---------------------------------------------------------------- small helpers

// Number.isFinite does not coerce, so strings, null and NaN are all false.
const isNum = Number.isFinite;
const round2 = (x) => Math.round(x * 100) / 100;
const numOrNull = (v) => (typeof v === 'number' ? v : null);
const str = (v) => (typeof v === 'string' ? v : '');
const asArray = (v) => (Array.isArray(v) ? v : []);
/** The first array among `v` and `v[key]` (GitHub wraps lists in an object), else null. */
const listOf = (v, key) => [v, v?.[key]].find(Array.isArray) || null;
/** `fn(match)` for a regex match, null for no match. */
const whenMatched = (m, fn) => (m ? fn(m) : null);

// ---------------------------------------------------------------- parsing

/** `git+https://github.com/owner/name.git` (or ssh, or plain) to `owner/name`, else null. */
function parseRepoUrl(url) {
  return whenMatched(REPO_URL_RE.exec(str(url).trim()), (m) => `${m[1]}/${m[2]}`);
}

// Titles need an upper-case letter; branches are matched case-insensitively and
// normalised to an upper-case letter and a lower-case suffix.
const formatTaskId = (m) => `${m[1].toUpperCase()}${m[2]}${str(m[3]).toLowerCase()}`;

/** Task id such as T07, E02 or V01a from the PR title first, then the branch name. Null when absent. */
function parseTaskId(title, branch) {
  const fromTitle = whenMatched(TITLE_ID_RE.exec(str(title)), formatTaskId);
  const fromBranch = whenMatched(BRANCH_ID_RE.exec(str(branch)), formatTaskId);
  return fromTitle || fromBranch;
}

/** Value of the first `Brief: <tag>` line in a PR body, else null. */
function parseBriefTag(body) {
  return whenMatched(BRIEF_RE.exec(str(body)), (m) => m[1]);
}

/** True for GitHub App or bot accounts (dependabot, renovate, github-actions). */
function isBotUser(user) {
  return user?.type === 'Bot' || /\[bot\]$/i.test(str(user?.login));
}

/** Whole numbers named as `#<n>` in a text, de-duplicated, in order of appearance. */
function parsePrReferences(text) {
  const found = [...str(text).matchAll(PR_REF_RE)];
  return [...new Set(found.map((m) => Number(m[1])))];
}

// ---------------------------------------------------------------- per-PR signals

/** Commits that are dated after the PR was opened (rework). Commit dates move on rebase; see docs. */
function countReworkCommits(commits, openedAt) {
  const opened = Date.parse(openedAt);
  if (!Array.isArray(commits) || Number.isNaN(opened)) return null;
  // An unreadable date is NaN, and NaN is never greater than `opened`.
  const commitDate = (c) => Date.parse(c?.commit?.committer?.date || c?.commit?.author?.date);
  return commits.filter((c) => commitDate(c) > opened).length;
}

/** SHA of the first commit in a PR's commit list, which the API returns oldest first. Null if none. */
function firstCommitSha(commits) {
  return commits?.[0]?.sha || null;
}

/**
 * CI result for the first pushed commit: `success`, `failure` or `unknown`.
 * Accepts the check-runs response object or its `check_runs` array. No runs, a
 * run still going, or a cancelled or stale run with no failure alongside it is `unknown`.
 */
function firstPushResult(checkRuns) {
  const runs = listOf(checkRuns, 'check_runs');
  if (!runs || runs.length === 0) return UNKNOWN;
  const settled = (conclusions) => (r) => r.status === 'completed' && conclusions.has(r.conclusion);
  if (runs.some(settled(FAILED_CONCLUSIONS))) return 'failure';
  return runs.every(settled(PASSED_CONCLUSIONS)) ? 'success' : UNKNOWN;
}

/**
 * Number of failed workflow runs that belong to the PR and ended before it merged.
 * A run belongs to the PR when its head SHA is one of the PR's commits or it lists the
 * PR number. Cancelled runs are not failures. Null when the runs could not be read.
 */
function countFailedCiRuns(workflowRuns, pull, commits) {
  const runs = listOf(workflowRuns, 'workflow_runs');
  if (!runs) return null;
  const shas = new Set(asArray(commits).map((c) => c.sha));
  const mergedAt = Date.parse(pull.merged_at);
  const mine = (run) => shas.has(run.head_sha) || asArray(run.pull_requests).some((p) => p.number === pull.number);
  // A run created after the merge does not count; an unreadable date does not exclude it.
  const beforeMerge = (run) => !(Date.parse(run.created_at) > mergedAt);
  const failed = runs.filter((run) => FAILED_CONCLUSIONS.has(run.conclusion) && mine(run) && beforeMerge(run));
  return new Set(failed.map((run) => run.id)).size;
}

/**
 * Escaped defects per merged PR: issues labelled `bug` (pull requests excluded) whose
 * body names `#<n>` for a PR in `mergedNumbers`. An issue naming two PRs counts once for each.
 * Returns a Map of PR number to count, with every merged PR present.
 */
function attributeEscapedDefects(issues, mergedNumbers) {
  const merged = new Set(mergedNumbers);
  const counts = new Map([...merged].map((n) => [n, 0]));
  // A label is either a name string or an object with a `name`.
  const isBug = (issue) => !issue.pull_request
    && asArray(issue.labels).some((l) => [l, l?.name].includes('bug'));
  for (const issue of asArray(issues).filter(isBug)) {
    for (const n of parsePrReferences(issue.body)) {
      if (merged.has(n) && n !== issue.number) counts.set(n, counts.get(n) + 1);
    }
  }
  return counts;
}

/**
 * One output row. `pull` is the single-PR response (it carries additions, deletions,
 * changed_files); `commits` the PR's commit list; `checkRuns` the check-runs for the
 * first commit (null when it could not be fetched); `workflowRuns` candidate runs (null
 * when unreadable); `escapedDefects` a number; `rounds` a number or undefined.
 */
function buildPrRow({ pull, commits, checkRuns, workflowRuns, escapedDefects, rounds }) {
  const openToMerge = Date.parse(pull.merged_at) - Date.parse(pull.created_at);
  const first = firstCommitSha(commits);
  return {
    number: pull.number,
    title: str(pull.title),
    task_id: parseTaskId(pull.title, pull.head?.ref),
    author: str(pull.user?.login),
    opened_at: str(pull.created_at),
    merged_at: str(pull.merged_at),
    hours_to_merge: isNum(openToMerge) ? round2(openToMerge / HOUR_MS) : null,
    commits: Array.isArray(commits) ? commits.length : numOrNull(pull.commits),
    rework_commits: countReworkCommits(commits, pull.created_at),
    additions: numOrNull(pull.additions),
    deletions: numOrNull(pull.deletions),
    changed_files: numOrNull(pull.changed_files),
    first_push_ci: first && checkRuns ? firstPushResult(checkRuns) : UNKNOWN,
    failed_ci_runs: countFailedCiRuns(workflowRuns, pull, commits),
    escaped_defects: escapedDefects || 0,
    review_rounds: numOrNull(rounds),
    brief: parseBriefTag(pull.body),
  };
}

/** Deterministic order: merge time, then PR number. */
function sortRows(rows) {
  return [...rows].sort((a, b) => (Date.parse(a.merged_at) - Date.parse(b.merged_at)) || (a.number - b.number));
}

// ---------------------------------------------------------------- aggregation

/** Median of the finite numbers in `values`; null when there are none. Even counts average the middle two. */
function median(values) {
  const nums = asArray(values).filter(isNum).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return round2(nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2);
}

const sampleOf = (values) => values.filter(isNum).length;

/** Medians (each with its sample size), first-push pass rate and the escaped-defect total. */
function summarize(rows) {
  const list = asArray(rows);
  const metric = (key) => {
    const values = list.map((r) => r[key]);
    return { median: median(values), n: sampleOf(values) };
  };
  const lines = list.map((r) => (isNum(r.additions) && isNum(r.deletions) ? r.additions + r.deletions : null));
  const defects = list.map((r) => r.escaped_defects || 0);
  const passed = list.filter((r) => r.first_push_ci === 'success').length;
  const failed = list.filter((r) => r.first_push_ci === 'failure').length;
  const known = passed + failed;
  return {
    prs: list.length,
    hours_to_merge: metric('hours_to_merge'),
    rework_commits: metric('rework_commits'),
    lines_changed: { median: median(lines), n: sampleOf(lines) },
    changed_files: metric('changed_files'),
    review_rounds: metric('review_rounds'),
    first_push_pass_rate: {
      rate: known === 0 ? null : round2((passed / known) * 100),
      passed,
      known,
      unknown: list.length - known,
    },
    escaped_defects: {
      total: defects.reduce((sum, d) => sum + d, 0),
      prs_affected: defects.filter((d) => d > 0).length,
    },
  };
}

// ---------------------------------------------------------------- formatting

const cell = (v) => (v == null ? '' : String(v));
const summaryOf = (sorted, summary) => summary || summarize(sorted);

function csvField(v) {
  let s = cell(v);
  // Stop spreadsheet formula injection from PR titles and brief tags.
  if (/^[=+\-@\t\r]/.test(s) && typeof v === 'string') s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(rows) {
  const lines = [COLUMNS.join(',')];
  for (const r of sortRows(rows)) lines.push(COLUMNS.map((c) => csvField(r[c])).join(','));
  return `${lines.join('\n')}\n`;
}

function toJson(rows, summary) {
  const sorted = sortRows(rows);
  const prs = sorted.map((r) => Object.fromEntries(COLUMNS.map((c) => [c, r[c] === undefined ? null : r[c]])));
  return `${JSON.stringify({ summary: summaryOf(sorted, summary), prs }, null, 2)}\n`;
}

// PR titles and brief tags are untrusted: neutralise table breaks, HTML and code spans.
const mdCell = (v) => cell(v)
  .replace(/\\/g, '\\\\')
  .replace(/\|/g, '\\|')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/`/g, '\\`')
  .replace(/[\r\n]+/g, ' ');

function summaryLine(summary) {
  const med = (m, unit) => (m.n === 0 ? 'n/a (n=0)' : `${m.median}${unit} (n=${m.n})`);
  const p = summary.first_push_pass_rate;
  const pass = p.known === 0
    ? `n/a (0 known, ${p.unknown} unknown)`
    : `${p.rate}% (${p.passed}/${p.known} known, ${p.unknown} unknown)`;
  return [
    `PRs: ${summary.prs}`,
    `median hours to merge ${med(summary.hours_to_merge, '')}`,
    `median rework commits ${med(summary.rework_commits, '')}`,
    `median lines changed ${med(summary.lines_changed, '')}`,
    `median review rounds ${med(summary.review_rounds, '')}`,
    `first-push CI pass rate ${pass}`,
    `escaped defects ${summary.escaped_defects.total} across ${summary.escaped_defects.prs_affected} PRs`,
  ].join('; ');
}

function toMarkdown(rows, summary) {
  const sorted = sortRows(rows);
  const out = [`| ${COLUMNS.join(' | ')} |`, `| ${COLUMNS.map(() => '---').join(' | ')} |`];
  for (const r of sorted) out.push(`| ${COLUMNS.map((c) => mdCell(r[c])).join(' | ')} |`);
  if (sorted.length === 0) out.push(`| (no merged PRs in range)${' |'.repeat(COLUMNS.length - 1)} |`);
  return `${out.join('\n')}\n\n${summaryLine(summaryOf(sorted, summary))}\n`;
}

module.exports = {
  COLUMNS,
  UNKNOWN,
  parseRepoUrl,
  parseTaskId,
  parseBriefTag,
  isBotUser,
  parsePrReferences,
  countReworkCommits,
  firstCommitSha,
  firstPushResult,
  countFailedCiRuns,
  attributeEscapedDefects,
  buildPrRow,
  sortRows,
  median,
  summarize,
  summaryLine,
  toCsv,
  toJson,
  toMarkdown,
};
