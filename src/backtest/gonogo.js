/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The go/no-go holdout command (prerequisite P5 of docs/go-no-go/preregistration.md, section 5; docs/eval-gonogo.md).
 *
 * It reads the locked holdout ONCE, for both finalists. It makes one guard call (src/backtest/holdout.js
 * `withGonogoRead`, purpose `gonogo`) for the whole range it will read, runs each finalist once over the holdout year
 * inside that read, computes what section 5 item 3 lists, and classifies each finalist as consistent, inconsistent,
 * too few trades to tell, or not run, with each of H1 to H6 shown. It never retries: a finalist whose run does not
 * finish is "not run" with the error, and the other still completes.
 *
 * Everything that can be refused is refused BEFORE the guard call (the freeze block, the tree, the approval id in
 * the access log, the finalists' configs and data, the output folders), so a refusal never spends the read. After
 * the guard call nothing is retried and nothing is read a second time.
 *
 * The classification is pure (`evaluateChecks`, `classifyFinalist`): the same figures always give the same words.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {execFileSync} = require('child_process');

const holdout = require('./holdout');
const HistoricalDataConnector = require('./historicalconnector');
const wf = require('./walkforward');
const {warmupStart, hashJson} = require('./runner');
const RB = require('./riskbar');
const tsmom = require('../strategies/tsmom');
const carry = require('../strategies/carry');

/** Section 9: the only id and writer of the holdout command, and no second attempt. */
const RUN_ID = 'gng-holdout-a1';
const WRITER = 'gng-holdout';
/** Section 5 item 2: both finalists run over this year (365 days; the 8 hours from the boundary are unused). */
const HOLDOUT_WINDOW = Object.freeze({from: Date.UTC(2025, 11, 1, 8), to: Date.UTC(2026, 11, 1, 8)});
const DOC_PATH = 'docs/go-no-go/preregistration.md';
const CONFIG_DIR = 'backtests/go-no-go';
/** Section 5 item 3: fewer R trades than this is "too few trades to tell" (metrics.js SMALL_SAMPLE). */
const MIN_TRADES = 30;
const MAX_DRAWDOWN = 0.20;
const MIN_APPROVAL_ID = 6;
const SEEDS = 1000;
const MASTER_SEED = 1;
const FREEZE_START = '<!-- freeze:start -->';
const FREEZE_END = '<!-- freeze:end -->';
const ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
const BENCHMARKS = {tsmom: tsmom, carry: carry};
// Paths that may differ between the frozen commit and the commit the holdout is read at (section 8 and the results
// PR): the freeze block and the conditional configs, the ledger, the results and the logs. Code is never in this list.
const ALLOWED_CHANGES = [DOC_PATH, '.gitignore', 'eval/trials/', 'docs/go-no-go/', `${CONFIG_DIR}/`, 'gng-logs/'];

class GoNoGoError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'GoNoGoError';
        this.code = code;
    }
}

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const iso = (ms) => new Date(ms).toISOString();
const messageOf = (error) => (error instanceof Error ? `${error.name}: ${error.message}` :
    `non-Error thrown: ${String(error)}`);

// ---------------------------------------------------------------------------------------------------------
// The freeze block and the tree (section 8)
// ---------------------------------------------------------------------------------------------------------

/**
 * Read the freeze block of the pre-registration. `filled` is false while the block says it is not filled, still holds
 * an "(unfilled)" line, or names no 40-character frozen commit. `files` maps each `file` sha256 `hash` line to
 * its hash.
 */
function parseFreezeBlock(docText) {
    const a = docText.indexOf(FREEZE_START);
    const b = docText.indexOf(FREEZE_END);
    if (a < 0 || b < a) {
        return {filled: false, reasons: ['the document has no freeze block'], text: '', files: new Map(),
            frozenCommit: null, outside: docText};
    }
    const text = docText.slice(a + FREEZE_START.length, b);
    const reasons = [];
    if (/NOT YET FILLED/i.test(text)) reasons.push('the freeze block says it is not yet filled');
    if (/\(unfilled\)/i.test(text)) reasons.push('the freeze block still holds an "(unfilled)" line');
    const commit = /^- Frozen commit[^\n]*?\b([0-9a-f]{40})\b/im.exec(text);
    if (!commit) reasons.push('the freeze block names no 40-character frozen commit');
    const files = new Map();
    for (const m of text.matchAll(/`([^`\n]+)`\s+sha256\s+`([0-9a-f]{64})`/g)) files.set(m[1], m[2]);
    return {filled: reasons.length === 0, reasons, text, files, frozenCommit: commit ? commit[1] : null,
        outside: docText.slice(0, a) + docText.slice(b + FREEZE_END.length)};
}

/**
 * Refuse unless the freeze block is filled (and names the approval id), the tree is clean, and the code is the frozen
 * commit's: the frozen commit is an ancestor of HEAD, the pre-registration is unchanged outside its freeze block, and
 * only paths of ALLOWED_CHANGES differ. Reads no market data.
 * @param {{docText: string, approvalId: string, git: function(string[]): string}} input
 * @returns {{freeze: Object, head: string}}
 */
function assertFrozen({docText, approvalId, git}) {
    const freeze = parseFreezeBlock(docText);
    if (!freeze.filled) {
        throw new GoNoGoError(`The freeze block is not filled: ${freeze.reasons.join('; ')}. No go/no-go run may ` +
            'start before the freeze PR fills it', 'FREEZE_UNFILLED');
    }
    // The id must be a whole token of the freeze block's own "Approval id" line, never a piece of a hash
    const named = /^- Approval id[^\n]*$/im.exec(freeze.text);
    const escaped = approvalId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!named || !new RegExp(`(^|[^A-Za-z0-9._-])${escaped}($|[^A-Za-z0-9._-])`).test(named[0])) {
        throw new GoNoGoError(`The freeze block's "Approval id" line does not name the approval id ${approvalId}: a ` +
            'freeze without it is invalid (section 5 item 2)', 'APPROVAL_NOT_IN_FREEZE');
    }
    if (git(['status', '--porcelain']).trim() !== '') {
        throw new GoNoGoError('The tree is not clean (a modified or untracked file that is not git-ignored): the ' +
            'holdout is read at the frozen commit only', 'TREE_DIRTY');
    }
    const head = git(['rev-parse', 'HEAD']).trim();
    try {
        git(['merge-base', '--is-ancestor', freeze.frozenCommit, head]);
    } catch (error) {
        throw new GoNoGoError(`The frozen commit ${freeze.frozenCommit} is not an ancestor of HEAD ${head}: the ` +
            'holdout is read at the freeze PR\'s merge', 'NOT_AT_FREEZE');
    }
    const frozenDoc = parseFreezeBlock(git(['show', `${freeze.frozenCommit}:${DOC_PATH}`]));
    if (frozenDoc.outside !== freeze.outside) {
        throw new GoNoGoError(`${DOC_PATH} differs from the frozen commit's outside its freeze block`,
            'DOCUMENT_CHANGED');
    }
    const changed = git(['diff', '--name-only', freeze.frozenCommit, head]).split('\n').filter(Boolean);
    const code = changed.filter(p => !ALLOWED_CHANGES.some(a => (a.endsWith('/') ? p.startsWith(a) : p === a)));
    if (code.length > 0) {
        throw new GoNoGoError(`Code, data or configs changed since the frozen commit (${code.length} paths): ` +
            `${code.slice(0, 10).join(', ')}`, 'CODE_CHANGED');
    }
    return {freeze, head};
}

// ---------------------------------------------------------------------------------------------------------
// The approval id and the access log (section 5 items 2 and 5)
// ---------------------------------------------------------------------------------------------------------

/**
 * Refuse, before any bar is read, when the access log does not verify, already holds the approval id
 * (`APPROVAL_REUSED`), or already holds any read at all (`HOLDOUT_SPENT`: a read under another id is a second look,
 * section 5 item 5). The guard repeats the id check itself when it is called.
 */
function assertLogUnused({evalDir, approvalId}) {
    const check = holdout.checkLog({evalDir});
    if (!check.ok) {
        throw new holdout.HoldoutError(`Holdout access log does not verify: ${check.error}`, 'LOG_BROKEN');
    }
    const file = path.join(evalDir, holdout.LOG_FILE);
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const ids = text.split('\n').filter(Boolean).map(line => JSON.parse(line).approvalId);
    if (ids.includes(approvalId)) {
        throw new holdout.HoldoutError(`Approval id ${approvalId} already authorised a go/no-go read; there is no ` +
            'second attempt', 'APPROVAL_REUSED');
    }
    if (ids.length > 0) {
        throw new GoNoGoError(`The access log already holds ${ids.length} go/no-go read(s): the holdout is spent ` +
            'and is not read again under any other approval id (section 5 item 5)', 'HOLDOUT_SPENT');
    }
}

// ---------------------------------------------------------------------------------------------------------
// The finalists
// ---------------------------------------------------------------------------------------------------------

const isWalkForward = (raw) => raw !== null && typeof raw === 'object' && raw.base !== undefined;

/**
 * The run config of one finalist over the holdout window, from a run config or a walk-forward config plus the
 * parameter set fixed in the results PR (`candidate`, such as `c05`). `spec` is `{config, candidate}` or null/none.
 * The config file must be one the freeze block lists with its sha256, and sit in the go/no-go config folder.
 * @returns {{goal, status: 'none'}|{goal, status: 'ready', file, sha256, candidate, config, strategy}}
 */
function resolveFinalist(goal, spec, {freeze, configDir, evalDir, window, run}) {
    if (!spec || !spec.config) return {goal, status: 'none'};
    const file = path.resolve(spec.config);
    let bytes;
    try {
        bytes = fs.readFileSync(file);
    } catch (error) {
        throw new GoNoGoError(`${goal}: cannot read the config ${spec.config} (${error.code})`, 'BAD_FINALIST');
    }
    const hash = sha256(bytes);
    const name = path.basename(file);
    const rel = path.relative(path.resolve(configDir), file);
    if (rel.startsWith('..') || path.isAbsolute(rel) || freeze.files.get(rel.split(path.sep).join('/')) !== hash) {
        throw new GoNoGoError(`${goal}: ${name} is not a frozen config: it must sit in ${CONFIG_DIR} and the freeze ` +
            `block must list it with sha256 ${hash}`, 'CONFIG_NOT_FROZEN');
    }
    let raw;
    try {
        raw = JSON.parse(bytes.toString('utf8'));
    } catch (error) {
        throw new GoNoGoError(`${goal}: ${name} is not JSON`, 'BAD_FINALIST');
    }
    const times = {from: iso(window.from), to: iso(window.to)};
    let merged;
    if (isWalkForward(raw)) {
        if (!spec.candidate) {
            throw new GoNoGoError(`${goal}: ${name} is a walk-forward config: name the parameter set fixed in the ` +
                'results PR (the candidate id, such as c05)', 'BAD_FINALIST');
        }
        const config = wf.normaliseConfig(raw, {evalDir});
        const candidate = config.candidates.find(c => c.id === spec.candidate);
        if (!candidate) {
            throw new GoNoGoError(`${goal}: ${name} has no parameter set ${spec.candidate}`, 'BAD_FINALIST');
        }
        merged = Object.assign({}, config.base, candidate.overrides, times);
    } else {
        if (spec.candidate) {
            throw new GoNoGoError(`${goal}: a candidate id applies to a walk-forward config only`, 'BAD_FINALIST');
        }
        merged = Object.assign({}, raw, times);
    }
    const config = run.normaliseConfig(merged);
    return {goal, status: 'ready', file, sha256: hash, candidate: spec.candidate || null, config,
        strategy: config.strategy || 'zones'};
}

/** The first epoch ms a finalist's run reads: the bars' warm-up, or the carry benchmark's funding look-back. */
function readStart(config) {
    const venue = HistoricalDataConnector.VENUES[config.venue];
    const replayFrom = Date.parse(config.from);
    const bench = BENCHMARKS[config.strategy];
    const bars = bench ? bench.warmupStart(replayFrom, config[config.strategy], venue) :
        warmupStart(replayFrom, config.timeframes, venue);
    return config.strategy === 'carry' ? Math.min(bars, carry.fundingFrom(replayFrom, config.carry)) : bars;
}

/** Every check that can be made without reading a bar: the data manifest reaches the warm-up, the files exist. */
function assertReadable(finalist, loadFrom) {
    const {config} = finalist;
    let manifest;
    try {
        manifest = JSON.parse(fs.readFileSync(config.data.manifest, 'utf8'));
    } catch (error) {
        throw new GoNoGoError(`${finalist.goal}: cannot read the data manifest ${config.data.manifest}`,
            'BAD_FINALIST');
    }
    const starts = Object.values(manifest.files || {}).map(f => f.from_ms).filter(Number.isFinite);
    const first = Number.isFinite(manifest.first_bar_ms) ? manifest.first_bar_ms :
        (starts.length ? Math.min(...starts) : Infinity);
    if (first > loadFrom) {
        throw new GoNoGoError(`${finalist.goal}: warm-up data too short: the run needs 1-minute data from ` +
            `${iso(loadFrom)}, the data manifest starts at ${Number.isFinite(first) ? iso(first) : 'nowhere'}`,
        'DATA_TOO_SHORT');
    }
    if (config.fundingHistory && !fs.existsSync(config.fundingHistory)) {
        throw new GoNoGoError(`${finalist.goal}: the funding file ${config.fundingHistory} does not exist`,
            'BAD_FINALIST');
    }
}

// ---------------------------------------------------------------------------------------------------------
// The holdout checks (section 5 item 3), pure
// ---------------------------------------------------------------------------------------------------------

const finite = (x) => typeof x === 'number' && Number.isFinite(x);

/**
 * H1 to H6 for one finalist's figures. A check that cannot be computed does not hold (section 4: "counts as not
 * passing"), with the reason. Checks that do not apply to the strategy are listed with `applies: false`.
 * @param {Object} f  {isR, dApplies, halts, meanR, randomMedian, sharpe, maxDrawdown, holdSharpe, errors}
 * @returns {Array<{id, applies, value, threshold, pass, reason}>}
 */
function evaluateChecks(f) {
    const errors = f.errors || {};
    // `why` is the reason a check fails, or for a check that does not apply, why it does not
    const check = (id, applies, threshold, value, pass, why) => ({id, applies, threshold,
        value: applies && finite(value) ? value : null, pass: applies ? pass === true : null,
        reason: applies && pass === true ? null : why});
    const rOnly = 'applies to R strategies only';
    return [
        check('H1', f.isR, 'mean R above 0', f.meanR, finite(f.meanR) && f.meanR > 0,
            f.isR ? (finite(f.meanR) ? `mean R ${f.meanR} is not above 0` :
                `not computable: ${errors.report || 'no mean R'}`) : rOnly),
        check('H2', true, 'Sharpe ratio (BTC; for carry, the judged series) above 0', f.sharpe,
            finite(f.sharpe) && f.sharpe > 0,
            finite(f.sharpe) ? `Sharpe ratio ${f.sharpe} is not above 0` :
                `not computable: ${errors.risk || 'the Sharpe ratio is not defined'}`),
        check('H3', true, `maximum drawdown of the daily equity at most ${MAX_DRAWDOWN * 100}%`, f.maxDrawdown,
            finite(f.maxDrawdown) && f.maxDrawdown <= MAX_DRAWDOWN,
            finite(f.maxDrawdown) ? `maximum drawdown ${f.maxDrawdown} is above ${MAX_DRAWDOWN}` :
                `not computable: ${errors.risk || 'no daily equity'}`),
        check('H4', f.isR, 'mean R above the random-entry median (primary model)', f.meanR,
            finite(f.meanR) && finite(f.randomMedian) && f.meanR > f.randomMedian,
            f.isR ? (finite(f.meanR) && finite(f.randomMedian) ? `mean R ${f.meanR} is not above the random-entry ` +
                `median ${f.randomMedian}` : `not computable: ${errors.baselines || errors.report || 'no baseline'}`) :
                rOnly),
        check('H5', true, 'no halt', Array.isArray(f.halts) ? f.halts.length : null,
            Array.isArray(f.halts) && f.halts.length === 0,
            Array.isArray(f.halts) ? `halted by ${Array.from(new Set(f.halts.map(h => h.limit))).join(', ')}` :
                'not computable: the halt record could not be read'),
        check('H6', f.dApplies, 'Sharpe ratio at or above the perpetual_long Sharpe ratio', f.sharpe,
            finite(f.sharpe) && finite(f.holdSharpe) && f.sharpe >= f.holdSharpe,
            f.dApplies ? (finite(f.sharpe) && finite(f.holdSharpe) ? `Sharpe ratio ${f.sharpe} is below the ` +
                `perpetual_long's ${f.holdSharpe}` :
                `not computable: ${errors.hold || errors.risk || 'no hold series'}`) :
                'applies to strategies under D only'),
    ];
}

/**
 * The holdout result of one finalist, in the order of section 5 item 3: not run; an R strategy with fewer than 30
 * trades is "too few trades to tell", checked before every other check; otherwise consistent when every applicable
 * check holds and inconsistent when at least one fails.
 * @returns {{result: string, failed: string[], trades: ?number, reason: ?string, checks: Array}}
 */
function classifyFinalist(f) {
    if (f.status === 'not_run') {
        return {result: 'not run', failed: [], trades: null, reason: f.error, checks: []};
    }
    const checks = evaluateChecks(f);
    const failed = checks.filter(c => c.applies && !c.pass).map(c => c.id);
    if (f.isR && finite(f.trades) && f.trades < MIN_TRADES) {
        return {result: 'too few trades to tell', failed, trades: f.trades, reason: `${f.trades} holdout trades, ` +
            `fewer than ${MIN_TRADES}`, checks};
    }
    return {result: failed.length === 0 ? 'consistent' : 'inconsistent', failed, trades: f.trades, reason: null,
        checks};
}

/** The halts an engine recorded: none for a benchmark (no risk limit applies); null when the record is unreadable. */
function haltsOf(engine, strategy) {
    if (strategy !== 'zones') return [];
    if (!engine || !engine.riskLimits || typeof engine.riskLimits.getHalt !== 'function') return null;
    const halt = engine.riskLimits.getHalt();
    return halt ? [{limit: halt.limit, reason: halt.reason || null}] : [];
}

// ---------------------------------------------------------------------------------------------------------
// One finalist's figures (inside the read)
// ---------------------------------------------------------------------------------------------------------

/**
 * Compute what section 5 item 3 lists for a finished run: the trade log and metrics (report.js), for an R strategy the
 * random-entry baseline (1,000 seeds, master seed 1), the risk-based figures (riskbar.js series and metrics) and, under
 * D, the perpetual_long daily series. Never throws: a figure that cannot be computed is recorded as an error and its
 * check does not hold. Every load goes through the holdout guard, inside the open read.
 */
function gatherFigures(finalist, runDir, replayed, {deps, evalDir}) {
    const loadHistory = (o) => HistoricalDataConnector.loadHistory(Object.assign({}, o, {evalDir}));
    const {config, strategy} = finalist;
    const isR = strategy === 'zones';
    const dApplies = strategy === 'tsmom' || deps.slowTrendOn(config);
    const f = {isR, dApplies, errors: {}, halts: haltsOf(replayed.result && replayed.result.engine, strategy),
        trades: null, meanR: null, randomMedian: null, randomP95: null, sharpe: null, standardError: null,
        maxDrawdown: null, holdSharpe: null, judged: strategy === 'carry' ? 'carry_judged_usd' : 'btc'};
    try {
        const report = deps.generateReport(runDir, {loadHistory});
        f.trades = report.metrics.sample.trades;
        f.meanR = report.metrics.expectancy_r.value;
    } catch (error) {
        f.errors.report = messageOf(error);
    }
    if (isR && f.trades > 0) {
        try {
            const b = deps.computeBaselines(runDir, {loadHistory, evalDir, seeds: SEEDS, seed: MASTER_SEED});
            const dist = b.random_entry && b.random_entry.expectancy_r.distribution;
            if (!dist) throw new Error(b.random_entry_reason || 'random entry does not apply');
            f.randomMedian = dist.p50;
            f.randomP95 = dist.p95;
        } catch (error) {
            f.errors.baselines = messageOf(error);
        }
    } else if (isR) {
        f.errors.baselines = 'no R trades: there is no random-entry baseline to compare with';
    }
    let read = null;
    let series = null;
    try {
        read = deps.readRun(runDir, {loadHistory});
        series = RB.joinSegments([Object.assign({run_id: read.run_id}, read.segment)]);
        const judged = read.carry ? RB.joinSegments([read.carry.segment]) : series;
        const m = RB.metricsOf(judged);
        f.sharpe = m.sharpe.value;
        f.standardError = m.sharpe.standard_error === undefined ? null : m.sharpe.standard_error;
        f.maxDrawdown = m.max_drawdown.value;
    } catch (error) {
        f.errors.risk = messageOf(error);
    }
    if (dApplies && read && series) {
        try {
            const hold = deps.perpetualLong(read, series, {loadHistory, bars: read.bars, evalDir});
            f.holdSharpe = RB.metricsOf(hold.series).sharpe.value;
        } catch (error) {
            f.errors.hold = messageOf(error);
        }
    }
    return f;
}

/**
 * One finalist, once: no retry. A run that does not finish (a crash, a data gap, a stopped run) is "not run" with the
 * error and leaves `error.json` in its folder. The error is the run's, never the guard's: the read is already spent.
 */
async function runFinalist(finalist, {runId, out, evalDir, log, deps, writer}) {
    const id = `${runId}-${finalist.goal}`;
    const base = {goal: finalist.goal, file: path.relative(process.cwd(), finalist.file).split(path.sep).join('/'),
        sha256: finalist.sha256, candidate: finalist.candidate, strategy: finalist.strategy, run_id: id};
    let dir = null;
    const state = {connector: null, replayed: 0};
    try {
        dir = deps.createRunDir(out, id);
        const trialInfo = {trial_id: null, writer, family: null,
            note: 'no trial written: the read is in the holdout access log'};
        const replayed = await deps.replay(finalist.config, hashJson(finalist.config), id, dir, state,
            {log, evalDir, trialInfo});
        return Object.assign(base, {status: 'finished'}, gatherFigures(finalist, dir, replayed, {deps, evalDir}));
    } catch (error) {
        const failure = {run_id: id, error: messageOf(error),
            simulated_time: state.connector ? iso(state.connector.clock.now()) : null, bars_replayed: state.replayed};
        try {
            if (dir) fs.writeFileSync(path.join(dir, 'error.json'), JSON.stringify(failure, null, 2) + '\n');
        } catch (writeError) {
            log(`Could not write error.json for ${id}: ${writeError.message}`);
        }
        return Object.assign(base, {status: 'not_run', error: messageOf(error), bars_replayed: state.replayed,
            isR: finalist.strategy === 'zones'});
    }
}

// ---------------------------------------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------------------------------------

const num = (x, d = 4) => (finite(x) ? x.toFixed(d) : 'n/a');

/** The readable result, one table per finalist; the same words for every outcome (section 6 "Failing is a result"). */
function renderResult(doc) {
    const lines = [`# Go/no-go holdout read ${doc.id}`, '',
        `Writer \`${doc.writer}\`, approval id \`${doc.approval_id}\`, commit \`${doc.commit}\`. One guard call ` +
        `(purpose gonogo) for ${doc.range.from} to ${doc.range.to}; each finalist ran once over ${doc.window.from} ` +
        `to ${doc.window.to}.`, ''];
    for (const goal of ['g1', 'g2']) {
        const f = doc.finalists[goal];
        const c = f.classification;
        lines.push(`## ${goal.toUpperCase()}: ${c.result}${c.failed.length && c.result !== 'consistent' ?
            ` (failed: ${c.failed.join(', ')})` : ''}`, '');
        if (f.status === 'none') {
            lines.push('No finalist was given for this goal: not run.', '');
            continue;
        }
        const set = f.candidate ? `, parameter set ${f.candidate}` : '';
        lines.push(`Config \`${f.file}\` sha256 \`${f.sha256}\`${set}, strategy ${f.strategy}.`, '');
        if (c.result === 'not run') {
            lines.push(`The run did not finish: ${c.reason}. The holdout is spent and is not read again.`, '');
            continue;
        }
        if (c.result === 'too few trades to tell') {
            lines.push(`${c.reason}: too few trades to tell. The checks below are information only.`, '');
        }
        lines.push('| Check | Value | Threshold | Result | Reason |', '|---|---|---|---|---|');
        for (const k of c.checks) {
            const verdict = !k.applies ? 'n/a' : (k.pass ? 'holds' : 'FAILS');
            lines.push(`| ${k.id} | ${num(k.value)} | ${k.threshold} | ${verdict} | ${k.reason || ''} |`);
        }
        lines.push('', `Holdout trades with an R multiple: ${f.trades === null ? 'n/a' : f.trades}. Random entry ` +
            `p50 ${num(f.randomMedian)}, p95 ${num(f.randomP95)}. Judged series: ${f.judged}.`, '');
    }
    lines.push('The holdout checks are point estimates. Twelve months cannot prove an edge; they can only contradict ' +
        'one. The holdout is now spent: it is not read again under this or any other approval id, and nothing here ' +
        'changes a finalist, a parameter set, a criterion or a sentence of section 6.', '');
    return lines.join('\n');
}

/**
 * Run the go/no-go holdout read.
 * @param {Object} options
 * @param {{config: ?string, candidate: ?string}} options.g1   the G1 finalist (a run config, or a walk-forward config
 *        and the parameter set fixed in the results PR); null or no config means none
 * @param {{config: ?string, candidate: ?string}} options.g2   the G2 finalist, the same
 * @param {string} options.approvalId  the owner's approval id (it must be named in the freeze block)
 * @param {string} [options.runId=gng-holdout-a1]
 * @param {string} [options.writer=gng-holdout]
 * @param {string} [options.out=runs]     folder of the two run folders and the result file
 * @param {string} options.docText         the pre-registration, read by the caller
 * @param {string} [options.repoRoot]      where git runs and the config folder is
 * @param {string} [options.evalDir]       holdout config folder (tests use a scratch copy)
 * @param {{from: number, to: number}} [options.window]  the year of section 5 item 2 (tests only)
 * @param {function(string): void} [options.print]
 * @param {Object} [options.deps]          tests only: git, run, replay, createRunDir, generateReport, ...
 * @returns {Promise<{doc: Object, text: string}>}
 */
async function runGoNoGo(options) {
    const o = Object.assign({runId: RUN_ID, writer: WRITER, out: 'runs', window: HOLDOUT_WINDOW,
        evalDir: holdout.DEFAULT_EVAL_DIR,
        repoRoot: path.resolve(__dirname, '..', '..'), print: (m) => console.log(m), now: () => new Date()}, options);
    const log = (m) => o.print(`[gonogo] ${m}`);
    const run = (o.deps && o.deps.run) || require('../../scripts/backtest/run');
    const report = require('./report');
    const baselines = require('./baselines');
    const read = require('./riskbar-read');
    const deps = Object.assign({
        git: (args) => execFileSync('git', args, {cwd: o.repoRoot, encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe']}),
        replay: run.replay, createRunDir: run.createRunDir, generateReport: report.generateReport,
        computeBaselines: baselines.computeBaselines, readRun: read.readRun, perpetualLong: read.perpetualLong,
        slowTrendOn: read.slowTrendOn, renderResult, process: process, exit: process.exit.bind(process),
    }, o.deps);
    for (const [name, value] of [['run id', o.runId], ['writer', o.writer], ['approval id', o.approvalId]]) {
        if (typeof value !== 'string' || !ID_RE.test(value)) {
            throw new GoNoGoError(`The ${name} may hold only letters, digits, ".", "_" and "-"`, 'BAD_ID');
        }
    }
    if (o.approvalId.length < MIN_APPROVAL_ID) {
        throw new GoNoGoError(`The approval id is shorter than ${MIN_APPROVAL_ID} characters`, 'BAD_ID');
    }

    // Everything below, up to the guard call, reads no bar and writes nothing: a refusal never spends the read.
    const {freeze, head} = assertFrozen({docText: o.docText, approvalId: o.approvalId, git: deps.git});
    assertLogUnused({evalDir: o.evalDir, approvalId: o.approvalId});
    const ctx = {freeze, configDir: path.join(o.repoRoot, CONFIG_DIR), evalDir: o.evalDir, window: o.window, run};
    const finalists = [resolveFinalist('g1', o.g1, ctx), resolveFinalist('g2', o.g2, ctx)];
    const ready = finalists.filter(f => f.status === 'ready');
    const starts = ready.map(f => readStart(f.config));
    ready.forEach((f, i) => assertReadable(f, starts[i]));
    const resultFile = path.join(o.out, `${o.runId}-result.json`);
    for (const target of ready.map(f => path.join(o.out, `${o.runId}-${f.goal}`)).concat(resultFile)) {
        if (fs.existsSync(target)) {
            throw new GoNoGoError(`${target} already exists: a go/no-go run is never repeated`, 'OUTPUT_EXISTS');
        }
    }

    const range = ready.length ? {from: Math.min(...starts), to: o.window.to} : null;
    let record = null;
    const results = {};
    for (const f of finalists.filter(x => x.status === 'none')) results[f.goal] = f;
    const missing = {status: 'not_run', error: 'no finalist was given (none)'};
    const pending = {status: 'not_run', error: 'not run yet: the command stopped before this finalist'};
    const buildDoc = (status) => {
        const finalistDocs = {};
        for (const goal of ['g1', 'g2']) {
            const f = results[goal] || pending;
            const classification = classifyFinalist(f.status === 'none' ? missing : f);
            finalistDocs[goal] = Object.assign({}, f, {classification});
        }
        return {kind: 'go-no-go-holdout', version: 1, status, id: o.runId, writer: o.writer,
            approval_id: o.approvalId, created_at: o.now().toISOString(), commit: head,
            frozen_commit: freeze.frozenCommit, writes_trial: false,
            window: {from: iso(o.window.from), to: iso(o.window.to)},
            range: range ? {from: iso(range.from), to: iso(range.to)} : null, guard: record, finalists: finalistDocs};
    };
    // The result file is written as soon as the read is spent and after each finalist, so a kill, a signal or a
    // failure while writing the end leaves the figures so far. A write that fails prints the JSON instead.
    const saveResult = (status) => {
        const doc = buildDoc(status);
        try {
            fs.mkdirSync(o.out, {recursive: true});
            fs.writeFileSync(resultFile, JSON.stringify(doc, null, 2) + '\n');
        } catch (error) {
            log(`Could not write ${resultFile} (${messageOf(error)}); the result follows`);
            o.print(JSON.stringify(doc, null, 2));
        }
        return doc;
    };
    let spent = false;
    try {
        if (range) {
            // The one guard call, for the whole range. The runs below load inside the grant it opens, and nowhere else.
            await holdout.withGonogoRead({from: range.from, to: range.to, approvalId: o.approvalId},
                {evalDir: o.evalDir, now: o.now(), commitSha: head}, async (res) => {
                    record = res.record;
                    spent = true;
                    log(`Guard call made once: seq ${record.seq}, ${iso(range.from)} to ${iso(range.to)}`);
                    saveResult('incomplete');
                    const onSignal = (signal) => {
                        saveResult(`interrupted by ${signal}`);
                        log(SPENT_MESSAGE);
                        deps.exit(2);
                    };
                    const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
                    signals.forEach(sig => deps.process.on(sig, onSignal));
                    try {
                        for (const f of ready) {
                            log(`Running ${f.goal} (${f.strategy}) once over ${iso(o.window.from)} to ` +
                                iso(o.window.to));
                            results[f.goal] = await runFinalist(f, {runId: o.runId, out: o.out,
                                evalDir: o.evalDir, log, deps, writer: o.writer});
                            saveResult('incomplete');
                        }
                    } finally {
                        signals.forEach(sig => deps.process.removeListener(sig, onSignal));
                    }
                });
        } else {
            log('No finalist was given: nothing is read and the guard is not called');
        }
        const doc = saveResult('complete');
        let text;
        try {
            text = deps.renderResult(Object.assign({}, doc, {range: doc.range || {from: 'n/a', to: 'n/a'}}));
        } catch (error) {
            text = `Could not render the result (${messageOf(error)}); the JSON follows.\n` +
                JSON.stringify(doc, null, 2);
        }
        o.print(text);
        log(`Wrote ${resultFile}`);
        return {doc, text};
    } catch (error) {
        error.readSpent = spent;
        throw error;
    }
}

/** The exit code of a failed command: 1 when it refused before the read, 2 when the read is already spent. */
const SPENT_MESSAGE = 'READ SPENT: the holdout was read and is not read again. Do not rerun.';

const exitCodeOf = (error) => (error && error.readSpent ? 2 : 1);

module.exports = {
    runGoNoGo, parseFreezeBlock, assertFrozen, assertLogUnused, resolveFinalist, readStart, evaluateChecks,
    classifyFinalist, haltsOf, gatherFigures, runFinalist, renderResult, exitCodeOf, SPENT_MESSAGE, GoNoGoError,
    RUN_ID, WRITER, HOLDOUT_WINDOW, MIN_TRADES, MAX_DRAWDOWN, SEEDS, MASTER_SEED, DOC_PATH, CONFIG_DIR,
};
