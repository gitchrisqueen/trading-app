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

// ---------------------------------------------------------------- parsing

/** `git+https://github.com/owner/name.git` (or ssh, or plain) to `owner/name`, else null. */
function parseRepoUrl(url) {
  if (typeof url !== 'string') return null;
  const m = url.trim().match(/github\.com[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}` : null;
}

/**
 * Task id such as T07, E02 or V01a from the PR title first, then the branch name.
 * Titles need an upper-case letter; branches are matched case-insensitively and
 * normalised to an upper-case letter and a lower-case suffix. Null when absent.
 */
function parseTaskId(title, branch) {
  const fromTitle = typeof title === 'string'
    && title.match(/(?<![A-Za-z0-9])([A-Z])(\d{2})([a-z])?(?![A-Za-z0-9])/);
  if (fromTitle) return `${fromTitle[1]}${fromTitle[2]}${fromTitle[3] || ''}`;
  const fromBranch = typeof branch === 'string'
    && branch.match(/(?<![A-Za-z0-9])([A-Za-z])(\d{2})([A-Za-z])?(?![A-Za-z0-9])/);
  if (fromBranch) {
    return `${fromBranch[1].toUpperCase()}${fromBranch[2]}${(fromBranch[3] || '').toLowerCase()}`;
  }
  return null;
}

/** Value of the first `Brief: <tag>` line in a PR body, else null. */
function parseBriefTag(body) {
  if (typeof body !== 'string') return null;
  const m = body.match(/^[ \t]*Brief:[ \t]*(\S.*?)[ \t]*$/im);
  return m ? m[1] : null;
}

/** True for GitHub App or bot accounts (dependabot, renovate, github-actions). */
function isBotUser(user) {
  if (!user) return false;
  return user.type === 'Bot' || /\[bot\]$/i.test(user.login || '');
}

/** Whole numbers named as `#<n>` in a text, de-duplicated, in order of appearance. */
function parsePrReferences(text) {
  if (typeof text !== 'string') return [];
  const seen = new Set();
  const out = [];
  for (const m of text.matchAll(/(?<![A-Za-z0-9/])#(\d+)\b/g)) {
    const n = Number(m[1]);
    if (!seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

// ---------------------------------------------------------------- per-PR signals

/** Commits that are dated after the PR was opened (rework). Commit dates move on rebase; see docs. */
function countReworkCommits(commits, openedAt) {
  const opened = Date.parse(openedAt);
  if (!Array.isArray(commits) || Number.isNaN(opened)) return null;
  return commits.filter((c) => {
    const meta = (c && c.commit) || {};
    const date = Date.parse((meta.committer && meta.committer.date) || (meta.author && meta.author.date));
    return !Number.isNaN(date) && date > opened;
  }).length;
}

/** SHA of the first commit in a PR's commit list, which the API returns oldest first. Null if none. */
function firstCommitSha(commits) {
  return Array.isArray(commits) && commits.length > 0 && commits[0].sha ? commits[0].sha : null;
}

/**
 * CI result for the first pushed commit: `success`, `failure` or `unknown`.
 * Accepts the check-runs response object or its `check_runs` array. No runs, a
 * run still going, or a cancelled or stale run with no failure alongside it is `unknown`.
 */
function firstPushResult(checkRuns) {
  const runs = Array.isArray(checkRuns) ? checkRuns : checkRuns && checkRuns.check_runs;
  if (!Array.isArray(runs) || runs.length === 0) return UNKNOWN;
  if (runs.some((r) => r.status === 'completed' && FAILED_CONCLUSIONS.has(r.conclusion))) return 'failure';
  if (runs.every((r) => r.status === 'completed' && PASSED_CONCLUSIONS.has(r.conclusion))) return 'success';
  return UNKNOWN;
}

/**
 * Number of failed workflow runs that belong to the PR and ended before it merged.
 * A run belongs to the PR when its head SHA is one of the PR's commits or it lists the
 * PR number. Cancelled runs are not failures. Null when the runs could not be read.
 */
function countFailedCiRuns(workflowRuns, pull, commits) {
  const runs = Array.isArray(workflowRuns) ? workflowRuns : workflowRuns && workflowRuns.workflow_runs;
  if (!Array.isArray(runs)) return null;
  const shas = new Set((commits || []).map((c) => c.sha));
  const mergedAt = Date.parse(pull.merged_at);
  const failedIds = new Set();
  for (const run of runs) {
    const mine = shas.has(run.head_sha)
      || (run.pull_requests || []).some((p) => p.number === pull.number);
    if (!mine || !FAILED_CONCLUSIONS.has(run.conclusion)) continue;
    const created = Date.parse(run.created_at);
    if (!Number.isNaN(mergedAt) && !Number.isNaN(created) && created > mergedAt) continue;
    failedIds.add(run.id);
  }
  return failedIds.size;
}

/**
 * Escaped defects per merged PR: issues labelled `bug` (pull requests excluded) whose
 * body names `#<n>` for a PR in `mergedNumbers`. An issue naming two PRs counts once for each.
 * Returns a Map of PR number to count, with every merged PR present.
 */
function attributeEscapedDefects(issues, mergedNumbers) {
  const merged = new Set(mergedNumbers);
  const counts = new Map([...merged].map((n) => [n, 0]));
  for (const issue of Array.isArray(issues) ? issues : []) {
    if (issue.pull_request) continue;
    if (!(issue.labels || []).some((l) => (typeof l === 'string' ? l : l && l.name) === 'bug')) continue;
    for (const n of parsePrReferences(issue.body)) {
      if (merged.has(n) && n !== issue.number) counts.set(n, counts.get(n) + 1);
    }
  }
  return counts;
}

const round2 = (x) => Math.round(x * 100) / 100;

/**
 * One output row. `pull` is the single-PR response (it carries additions, deletions,
 * changed_files); `commits` the PR's commit list; `checkRuns` the check-runs for the
 * first commit (null when it could not be fetched); `workflowRuns` candidate runs (null
 * when unreadable); `escapedDefects` a number; `rounds` a number or undefined.
 */
function buildPrRow({ pull, commits, checkRuns, workflowRuns, escapedDefects, rounds }) {
  const opened = Date.parse(pull.created_at);
  const merged = Date.parse(pull.merged_at);
  const hours = Number.isNaN(opened) || Number.isNaN(merged) ? null : round2((merged - opened) / HOUR_MS);
  let commitCount = typeof pull.commits === 'number' ? pull.commits : null;
  if (Array.isArray(commits)) commitCount = commits.length;
  const first = firstCommitSha(commits);
  return {
    number: pull.number,
    title: pull.title || '',
    task_id: parseTaskId(pull.title, pull.head && pull.head.ref),
    author: (pull.user && pull.user.login) || '',
    opened_at: pull.created_at || '',
    merged_at: pull.merged_at || '',
    hours_to_merge: hours,
    commits: commitCount,
    rework_commits: countReworkCommits(commits, pull.created_at),
    additions: typeof pull.additions === 'number' ? pull.additions : null,
    deletions: typeof pull.deletions === 'number' ? pull.deletions : null,
    changed_files: typeof pull.changed_files === 'number' ? pull.changed_files : null,
    first_push_ci: first && checkRuns ? firstPushResult(checkRuns) : UNKNOWN,
    failed_ci_runs: countFailedCiRuns(workflowRuns, pull, commits),
    escaped_defects: escapedDefects || 0,
    review_rounds: typeof rounds === 'number' ? rounds : null,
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
  const nums = (Array.isArray(values) ? values : [])
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return round2(nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2);
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const sampleOf = (values) => values.filter(isNum).length;

/** Medians (each with its sample size), first-push pass rate and the escaped-defect total. */
function summarize(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const metric = (key) => {
    const values = list.map((r) => r[key]);
    return { median: median(values), n: sampleOf(values) };
  };
  const lines = list.map((r) => (isNum(r.additions) && isNum(r.deletions) ? r.additions + r.deletions : null));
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
      total: list.reduce((sum, r) => sum + (r.escaped_defects || 0), 0),
      prs_affected: list.filter((r) => r.escaped_defects > 0).length,
    },
  };
}

// ---------------------------------------------------------------- formatting

const cell = (v) => (v === null || v === undefined ? '' : String(v));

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
  return `${JSON.stringify({ summary: summary || summarize(sorted), prs }, null, 2)}\n`;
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
  const sum = summary || summarize(sorted);
  const out = [`| ${COLUMNS.join(' | ')} |`, `| ${COLUMNS.map(() => '---').join(' | ')} |`];
  for (const r of sorted) out.push(`| ${COLUMNS.map((c) => mdCell(r[c])).join(' | ')} |`);
  if (sorted.length === 0) out.push(`| (no merged PRs in range)${' |'.repeat(COLUMNS.length - 1)} |`);
  return `${out.join('\n')}\n\n${summaryLine(sum)}\n`;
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
