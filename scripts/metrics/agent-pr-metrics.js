#!/usr/bin/env node
/*
 * Per-PR metrics for agent-built pull requests. Read-only: it only issues GET
 * requests to the GitHub REST API and never comments, labels or opens issues.
 * Plain Node, CommonJS, built-in fetch (Node 18+). All parsing and aggregation
 * lives in src/metrics/prmetrics.js; this file does the I/O. See docs/metrics.md.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const m = require('../../src/metrics/prmetrics');

const API = 'https://api.github.com';
const MAX_PAGES = 30;
const FORMATS = ['csv', 'json', 'md'];

const HELP = `Usage: node scripts/metrics/agent-pr-metrics.js [options]

  --repo <owner/name>     default: package.json repository.url
  --since <date>          only PRs merged on or after this date (UTC, e.g. 2026-11-01)
  --rounds-file <json>    {"<pr number>": <review rounds>}; optional
  --format <csv|json|md>  default md
  --include-bots          include bot-authored PRs (dependabot and similar); excluded by default
  --help

Environment: GITHUB_TOKEN or GH_TOKEN (optional for public repos; raises the rate limit).
`;

class RateLimitError extends Error {}

function parseArgs(argv) {
  const opts = { format: 'md', includeBots: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--repo') opts.repo = value();
    else if (a === '--since') opts.since = value();
    else if (a === '--rounds-file') opts.roundsFile = value();
    else if (a === '--format') opts.format = value();
    else if (a === '--include-bots') opts.includeBots = true;
    else throw new Error(`unknown option ${a}`);
  }
  return opts;
}

function defaultRepo() {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
  return m.parseRepoUrl(pkg.repository && (pkg.repository.url || pkg.repository));
}

function loadRounds(file) {
  if (!file) return {};
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!/^\d+$/.test(k) || typeof v !== 'number' || !Number.isFinite(v)) {
      throw new Error(`--rounds-file: expected {"<pr number>": <number>}, bad entry "${k}"`);
    }
    out[k] = v;
  }
  return out;
}

// `io.fetch` and `io.log` are injectable so tests can run the client without the network.
function makeClient(token, io = {}) {
  const fetchImpl = io.fetch || globalThis.fetch;
  const warn = io.log || (() => {});
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'agent-pr-metrics',
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  async function get(url) {
    if (!url.startsWith(`${API}/`)) throw new Error(`refusing to request a non-GitHub URL: ${url}`);
    const res = await fetchImpl(url, { method: 'GET', headers });
    if (res.status === 403 || res.status === 429) {
      const remaining = res.headers.get('x-ratelimit-remaining');
      const reset = res.headers.get('x-ratelimit-reset');
      if (remaining === '0' || res.headers.get('retry-after')) {
        const when = reset ? new Date(Number(reset) * 1000).toISOString() : 'later';
        const hint = token ? 'Wait for the reset.' : 'Set GITHUB_TOKEN or GH_TOKEN to raise the limit.';
        throw new RateLimitError(`GitHub API rate limit reached (resets ${when}). ${hint}`);
      }
    }
    if (!res.ok) throw new Error(`GET ${url.slice(API.length)} failed: HTTP ${res.status}`);
    return res;
  }

  async function getJson(pathAndQuery) {
    return (await get(`${API}${pathAndQuery}`)).json();
  }

  // Follows rel="next" links; `pick` extracts the array from each page; `stop` may end early.
  async function paginate(pathAndQuery, { pick = (x) => x, stop = () => false, maxPages = MAX_PAGES } = {}) {
    const items = [];
    let url = `${API}${pathAndQuery}`;
    let page = 0;
    while (url) {
      if (page >= maxPages) {
        warn(`warning: hit the page cap (${maxPages}) for ${pathAndQuery.split('?')[0]}; results are truncated`);
        break;
      }
      page++;
      const res = await get(url);
      const batch = pick(await res.json());
      items.push(...batch);
      if (stop(batch)) break;
      const next = (res.headers.get('link') || '').match(/<([^>]+)>;\s*rel="next"/);
      url = next ? next[1] : null;
    }
    return items;
  }

  return { getJson, paginate };
}

async function collect(opts, client, log) {
  const sinceMs = opts.since ? Date.parse(opts.since) : null;
  if (opts.since && Number.isNaN(sinceMs)) throw new Error(`--since: cannot parse date "${opts.since}"`);
  const rounds = loadRounds(opts.roundsFile);
  const repo = opts.repo;
  const repoPath = `/repos/${repo}`;

  // Closed PRs, newest activity first; merged_at never exceeds updated_at, so stop once a page is all older.
  const closed = await client.paginate(`${repoPath}/pulls?state=closed&sort=updated&direction=desc&per_page=100`, {
    stop: (batch) => sinceMs !== null && batch.length > 0 && batch.every((p) => Date.parse(p.updated_at) < sinceMs),
  });
  let merged = closed.filter((p) => p.merged_at && (sinceMs === null || Date.parse(p.merged_at) >= sinceMs));
  const botCount = merged.filter((p) => m.isBotUser(p.user)).length;
  if (!opts.includeBots) merged = merged.filter((p) => !m.isBotUser(p.user));
  log(`${merged.length} merged PRs in range${opts.includeBots ? '' : ` (${botCount} bot-authored excluded)`}`);

  const bugIssues = await client.paginate(`${repoPath}/issues?state=all&labels=bug&per_page=100`);
  const escaped = m.attributeEscapedDefects(bugIssues, merged.map((p) => p.number));

  const rows = [];
  for (const listed of merged) {
    const pull = await client.getJson(`${repoPath}/pulls/${listed.number}`);
    const commits = await client.paginate(`${repoPath}/pulls/${listed.number}/commits?per_page=100`);
    const first = m.firstCommitSha(commits);
    let checkRuns = null;
    if (first) {
      try {
        checkRuns = await client.paginate(`${repoPath}/commits/${first}/check-runs?per_page=100`, {
          pick: (r) => r.check_runs || [],
        });
      } catch (err) {
        if (err instanceof RateLimitError) throw err;
        log(`PR #${listed.number}: first-commit check runs unavailable (${err.message}); first_push_ci=unknown`);
      }
    }
    let workflowRuns = null;
    if (pull.head && pull.head.ref) {
      try {
        workflowRuns = await client.paginate(
          `${repoPath}/actions/runs?branch=${encodeURIComponent(pull.head.ref)}&per_page=100`,
          { pick: (r) => r.workflow_runs || [], maxPages: 3 }
        );
      } catch (err) {
        if (err instanceof RateLimitError) throw err;
        log(`PR #${listed.number}: workflow runs unavailable (${err.message}); failed_ci_runs left empty`);
      }
    }
    rows.push(m.buildPrRow({
      pull,
      commits,
      checkRuns,
      workflowRuns,
      escapedDefects: escaped.get(listed.number),
      rounds: rounds[String(listed.number)],
    }));
  }
  return rows;
}

// `io` may carry `fetch`, `stdout` and `stderr` writers for tests.
async function main(argv, env, io = {}) {
  const out = io.stdout || ((t) => process.stdout.write(t));
  const err = io.stderr || ((t) => process.stderr.write(t));
  const opts = parseArgs(argv);
  if (opts.help) {
    out(HELP);
    return 0;
  }
  if (!FORMATS.includes(opts.format)) throw new Error(`--format must be one of ${FORMATS.join(', ')}`);
  opts.repo = opts.repo || defaultRepo();
  const segments = (opts.repo || '').split('/');
  if (!/^[\w.-]+\/[\w.-]+$/.test(opts.repo || '') || segments.some((x) => /^\.+$/.test(x))) {
    throw new Error('--repo must look like owner/name');
  }
  const fetchImpl = io.fetch || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('Node 18 or later is required (built-in fetch)');
  const token = env.GITHUB_TOKEN || env.GH_TOKEN;
  const log = (msg) => err(`${msg}\n`);
  if (!token) log('no GITHUB_TOKEN or GH_TOKEN set: unauthenticated requests are limited to 60 per hour');

  const rows = await collect(opts, makeClient(token, { fetch: fetchImpl, log }), log);
  const sorted = m.sortRows(rows);
  const summary = m.summarize(sorted);
  if (opts.format === 'csv') out(m.toCsv(sorted));
  else if (opts.format === 'json') out(m.toJson(sorted, summary));
  else out(m.toMarkdown(sorted, summary));
  return 0;
}

// Never throws: returns the exit code (0 ok, 1 error, 3 rate limited).
async function run(argv, env, io = {}) {
  try {
    return await main(argv, env, io);
  } catch (e) {
    (io.stderr || ((t) => process.stderr.write(t)))(`error: ${e.message}\n`);
    return e instanceof RateLimitError ? 3 : 1;
  }
}

if (require.main === module) {
  run(process.argv.slice(2), process.env).then((code) => {
    process.exitCode = code;
  });
}

module.exports = { parseArgs, main, run, makeClient, RateLimitError };
