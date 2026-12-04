/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Score cards (docs/eval-leaderboard.md, "Score cards"). Run folders are git-ignored and CI has no market data, so
 * the leaderboard cannot read a run. A score card carries, into the repo, the few things the leaderboard needs from
 * the run folders and cannot get from the ledger: the trades (entry time, exit time, R multiple), the doubled-cost
 * run's trades, the random-entry baseline figures, and the names and results of the checks `npm run eval:score` made
 * on the run folders. The leaderboard binds every card to the ledger (the trades must hash to the ledger's recorded R
 * hash) and recomputes the profit score from it.
 *
 * A card is written from local run folders by `npm run eval:card` and committed. This file reads run folders; it
 * writes only the card. Backtest evaluation only: nothing here places an order or talks to an exchange.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const trials = require('./trials');
const score = require('./score');
const wft = require('./walkforward-trials');
const lb = require('./leaderboard');
const costs2x = require('./costs2x');
const stitched = require('./stitchedscore');
const riskReader = require('./riskbar-read');
const HistoricalDataConnector = require('./historicalconnector');

class CardError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'CardError';
        this.code = code;
    }
}

const finite = Number.isFinite;

/** A run id or walk-forward id names one folder: no separator, never "." or "..". */
const safeName = (name) => typeof name === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(name);

/** The child folder `name` of `dir`. A name that is not a safe folder name (a separator, "..") is refused. */
function childFolder(dir, name, label) {
    if (!safeName(name)) {
        throw new CardError(`${label} ${JSON.stringify(name)} is not a folder name`, 'BAD_NAME');
    }
    return path.join(dir, name);
}

/** Trades as the card stores them: [entry_ms, exit_ms, r_multiple], null for a missing value. */
const toCardTrades = (trades) => trades.map(t => [t.entry_ms, t.exit_ms, t.r_multiple].map(v => (finite(v) ? v :
    null)));

function seal(card) {
    card.card_sha256 = lb.cardHash(card);
    trials.assertNoLocalPaths(card);
    return card;
}

/**
 * A run card from what `npm run eval:score` wrote and the two runs' trade logs. Pure.
 * @param {Object} input
 * @param {Object} input.scoreDoc     the run's score.json
 * @param {Object} input.row          the run's ledger row (trials.summaryTable)
 * @param {Array} input.trades        the run's trade log
 * @param {Object} input.row2         the doubled-cost run's ledger row
 * @param {Array} input.trades2       its trade log
 * @param {Object} input.baselines    the run's baselines.json
 * @param {string} input.baselinesSha256  the sha256 of that file's text
 */
function buildRunCard({scoreDoc, row, trades, row2, trades2, baselines, baselinesSha256}) {
    const inputs = scoreDoc && scoreDoc.inputs;
    if (!inputs || inputs.trial_id !== row.trial_id || inputs.run_id !== row.run_id) {
        throw new CardError('score.json was not made from this run (run npm run eval:score on it first)', 'NO_SCORE');
    }
    if (inputs.costs2x_run_id !== row2.run_id) {
        throw new CardError('score.json names another doubled-cost run', 'NO_SCORE');
    }
    if (inputs.baselines_sha256 !== baselinesSha256) {
        throw new CardError('baselines.json changed since score.json was written: score the run again', 'NO_SCORE');
    }
    // random_entry is read only when baselines.json says the baseline applies (docs/backtest-baselines.md, "A run
    // with no R trades"). A file that does not say so (false, or an older file without the field) gives no figures,
    // and the card carries the reason, so the random-entry floor fails with it instead of reading an absent baseline.
    const applies = baselines.random_entry_applies === true && !!baselines.random_entry &&
        typeof baselines.random_entry === 'object';
    const random = applies ? baselines.random_entry : {};
    const dist = (random.expectancy_r && random.expectancy_r.distribution) || {};
    const strategy = baselines.strategy || {};
    const code = baselines.random_entry_reason_code;
    const notApplied = baselines.random_entry_applies === false ? {
        code: typeof code === 'string' ? code : 'not_stated',
        reason: typeof baselines.random_entry_reason === 'string' ? baselines.random_entry_reason :
            'baselines.json says the random-entry baseline does not apply and gives no reason'} : {
        code: 'not_stated', reason: 'baselines.json does not say the random-entry baseline applies ' +
            '(random_entry_applies is not true): make it again with npm run backtest:baselines'};
    return seal({
        card_version: lb.CARD_VERSION, kind: 'run', trial_id: row.trial_id, run_id: row.run_id, family: row.family,
        out_of_sample: (scoreDoc.sample && scoreDoc.sample.periods || []).map(p => ({from: p.from, to: p.to})),
        trades: toCardTrades(trades),
        costs2x: {trial_id: row2.trial_id, run_id: row2.run_id, trades: toCardTrades(trades2)},
        baselines: {run_id: baselines.run_id, ledger_sha256: baselines.ledger_sha256, sha256: baselinesSha256,
            seeds_count: finite(random.seeds_count) ? random.seeds_count : null,
            master_seed: finite(random.master_seed) ? random.master_seed : null,
            random_entry_p95: finite(dist.p95) ? dist.p95 : null,
            random_entry_p95_ci95: Array.isArray(dist.p95_ci95) ? dist.p95_ci95 : null,
            strategy_trades: finite(strategy.trades) ? strategy.trades : null,
            strategy_expectancy_r: finite(strategy.expectancy_r) ? strategy.expectancy_r : null,
            weekly_mean_r: random.weekly_mean_r || null,
            random_entry_applies: applies,
            random_entry_reason_code: applies ? null : notApplied.code,
            random_entry_reason: applies ? null : notApplied.reason},
        writer_checks: (Array.isArray(scoreDoc.checks) ? scoreDoc.checks : []).map(c => ({name: String(c.name),
            ok: c.ok === true})).sort((a, b) => lb.cmp(a.name, b.name)),
    });
}

/**
 * A walk-forward card from its test trials' trade logs, in fold order. Pure. `evidence` (optional) is the stitched
 * evidence of `stitchedEvidence`: the doubled-cost trades, the stitched random-entry figures, the halts and the
 * writer's checks.
 */
function buildWalkForwardCard({wf, folds, evidence}) {
    return seal(Object.assign({
        card_version: lb.CARD_VERSION, kind: 'walk_forward', family: wf.family, walk_forward_id: wf.id,
        config12: wf.config12,
        folds: folds.slice().sort((a, b) => a.fold - b.fold).map(f => ({fold: f.fold, trial_id: f.row.trial_id,
            run_id: f.row.run_id, trades: toCardTrades(f.trades)})),
    }, evidence || {}));
}

function readJsonFile(file, label) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (error) {
        throw new CardError(`${label} is missing`, 'NO_FILE');
    }
    try {
        return {doc: JSON.parse(text), text};
    } catch (error) {
        throw new CardError(`${label} is not valid JSON`, 'BAD_FILE');
    }
}

function ledgerRows(trialsDir) {
    const view = trials.loadLedgers(trialsDir);
    if (!view.ok) {
        throw new CardError(`The trial ledger does not verify: ${view.error}`, 'LEDGER');
    }
    return trials.summaryTable(trials.buildTrials(view));
}

function tradesOf(dir, loadTrades, label) {
    const out = loadTrades(dir);
    if (!out.check.ok) {
        throw new CardError(`${label}: ${out.check.detail}. A card needs the whole trade list`, 'NO_BARS');
    }
    return out.trades;
}

const defaultLoadTrades = (dir) => score.runTrades(dir);

/**
 * Read a scored run folder and its doubled-cost sibling and build the run card.
 * @param {string} runDir   the run folder (score.json, baselines.json in it)
 * @param {Object} [options] {trialsDir, loadTrades(dir) -> {trades, check}}
 */
function readRunCard(runDir, options = {}) {
    const loadTrades = options.loadTrades || defaultLoadTrades;
    const scoreDoc = readJsonFile(path.join(runDir, 'score.json'), 'score.json (run npm run eval:score first)').doc;
    const inputs = scoreDoc.inputs || {};
    const rows = ledgerRows(options.trialsDir);
    const row = rows.find(r => r.trial_id === inputs.trial_id);
    if (!row || row.status !== 'finished') {
        throw new CardError(`trial ${inputs.trial_id} is not a finished trial of the ledger`, 'NO_TRIAL');
    }
    const dir2 = childFolder(path.dirname(path.resolve(runDir)), inputs.costs2x_run_id, 'the doubled-cost run id');
    const rows2 = rows.filter(r => r.run_id === inputs.costs2x_run_id && r.status === 'finished');
    if (rows2.length !== 1) {
        throw new CardError(`the doubled-cost run ${inputs.costs2x_run_id} is not one finished trial of the ledger`,
            'NO_TRIAL');
    }
    const b = readJsonFile(path.join(runDir, 'baselines.json'), 'baselines.json');
    const sha = crypto.createHash('sha256').update(b.text).digest('hex');
    return buildRunCard({scoreDoc, row, trades: tradesOf(runDir, loadTrades, 'the run'), row2: rows2[0],
        trades2: tradesOf(dir2, loadTrades, 'the doubled-cost run'), baselines: b.doc, baselinesSha256: sha});
}

const sha256Of = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** The distribution block of a stitched random-entry model: its 95th percentile and that percentile's interval. */
const modelP95 = (model) => {
    const d = (model && model.expectancy_r && model.expectancy_r.distribution) || {};
    return {p95: finite(d.p95) ? d.p95 : null, ci95: Array.isArray(d.p95_ci95) ? d.p95_ci95 : null};
};

/**
 * The stitched evidence of a walk-forward from the two folders the commands leave (docs/eval-leaderboard.md): the
 * scoring command's folder (score.json and stitched-baselines.json) and the doubled-cost command's folder
 * (costs2x.json and runs/). score.json must name this walk-forward and the exact bytes of the other two files it was
 * made from. The risk reader verifies the doubled-cost result before the card uses its trades.
 */
function stitchedEvidence({wfDir, wf, rows, scoreDir, costs2xDir, loadTrades, loadHistory}) {
    if (!scoreDir || !costs2xDir) {
        throw new CardError('--score and --costs2x go together: the card carries both or neither', 'NO_SCORE');
    }
    const scoreDoc = readJsonFile(path.join(scoreDir, stitched.SCORE_FILE), 'score.json (run npm run ' +
        'eval:stitched-score first)').doc;
    const base = readJsonFile(path.join(scoreDir, stitched.BASELINES_FILE), 'stitched-baselines.json');
    const where = riskReader.findCosts2x(wfDir, costs2xDir);
    if (where.missing) throw new CardError(where.missing, 'NO_SCORE');
    const c2File = readJsonFile(where.file, 'costs2x.json');
    const doc = scoreDoc || {};
    const inputs = doc.inputs || {};
    if (doc.kind !== 'walk_forward_stitched' || inputs.walk_forward_id !== wf.id ||
        inputs.walk_forward_family !== wf.family || inputs.walk_forward_config12 !== wf.config12) {
        throw new CardError('score.json was not made from this walk-forward (run npm run eval:stitched-score on ' +
            'it first)', 'NO_SCORE');
    }
    if (inputs.baselines_sha256 !== sha256Of(base.text)) {
        throw new CardError('stitched-baselines.json changed since score.json was written: score again',
            'NO_SCORE');
    }
    if (inputs.costs2x_sha256 !== sha256Of(c2File.text)) {
        throw new CardError('costs2x.json changed since score.json was written: score again', 'NO_SCORE');
    }
    const c2 = costs2x.parseFile(c2File.text);
    const options = {loadHistory: loadHistory || HistoricalDataConnector.loadHistory};
    const source = riskReader.readWalkForward(wfDir, options);
    const checked = riskReader.readWalkForwardCosts2x(source, where.file, options);
    if (checked.missing) throw new CardError(checked.missing, 'NO_SCORE');
    const doubledRuns = path.join(path.dirname(where.file), 'runs');
    const doubled = c2.folds.filter(f => !f.flat).map((f) => {
        const row = rows.find(r => r.trial_id === f.trial_id && r.run_id === f.run_id && r.status === 'finished');
        if (!row) {
            throw new CardError(`the doubled-cost trial ${f.trial_id} of fold ${f.fold} is not a finished ` +
                'trial of the ledger', 'NO_TRIAL');
        }
        return {fold: f.fold, trial_id: row.trial_id, run_id: row.run_id, trades: toCardTrades(tradesOf(
            childFolder(doubledRuns, row.run_id, 'a doubled-cost run id'), loadTrades,
            `doubled-cost run ${row.run_id}`))};
    });
    const b = base.doc;
    const primary = modelP95(b.random_entry);
    const bound = modelP95(b.entry_cost_bound);
    const strategy = b.strategy || {};
    return {
        costs2x: {id: c2.id, family: costs2x.costs2xFamily(wf.family), folds: doubled},
        baselines: {id: b.id, sha256: sha256Of(base.text), seeds_count: finite(b.seeds_count) ? b.seeds_count : null,
            master_seed: finite(b.master_seed) ? b.master_seed : null,
            strategy_trades: finite(strategy.trades) ? strategy.trades : null,
            strategy_expectancy_r: finite(strategy.expectancy_r) ? strategy.expectancy_r : null,
            random_entry_p95: primary.p95, random_entry_p95_ci95: primary.ci95, entry_cost_bound_p95: bound.p95,
            entry_cost_bound_p95_ci95: bound.ci95,
            folds: (Array.isArray(b.folds) ? b.folds : []).map(f => ({fold: f.fold, trial_id: f.trial_id,
                run_id: f.run_id, ledger_sha256: f.ledger_sha256, trades: f.trades}))},
        halts: {log_sha256: inputs.log_sha256, test_halts: Array.isArray(inputs.test_halts) ?
            inputs.test_halts.map(h => ({fold: h.fold, limit: h.limit})) : []},
        writer_checks: (Array.isArray(doc.checks) ? doc.checks : []).map(c => ({name: String(c.name),
            ok: c.ok === true})).sort((x, y) => lb.cmp(x.name, y.name)),
    };
}

/**
 * Read a walk-forward output folder (walkforward/<id>/) and build its card from its test runs.
 * @param {string} wfDir
 * @param {Object} [options] {trialsDir, config12, loadTrades, scoreDir, costs2xDir}: the last two add the stitched
 *        evidence (see `stitchedEvidence`); without them the card carries the test trades only
 */
function readWalkForwardCard(wfDir, options = {}) {
    const loadTrades = options.loadTrades || defaultLoadTrades;
    const id = path.basename(path.resolve(wfDir));
    if (!safeName(id)) {
        throw new CardError(`walk-forward id ${JSON.stringify(id)} is not a folder name`, 'BAD_NAME');
    }
    const rows = ledgerRows(options.trialsDir);
    const found = wft.groupWalkForwards(rows)
        .filter(w => w.id === id && (!options.config12 || w.config12 === options.config12));
    if (found.length !== 1) {
        throw new CardError(found.length ? `${found.length} walk-forwards in the ledger have the id ${id}: pass ` +
            '--config <12 hex of its config hash>' : `walk-forward ${id} is not in the ledger`, 'NO_TRIAL');
    }
    const wf = found[0];
    if (wf.status !== 'complete') {
        throw new CardError(`walk-forward ${id} is ${wf.status}: only a complete walk-forward is scored`, 'INCOMPLETE');
    }
    const runs = path.join(path.resolve(wfDir), 'runs');
    const folds = wf.rows.filter(r => r.walk_forward.role === 'test').map(row => ({fold: row.walk_forward.fold, row,
        trades: tradesOf(childFolder(runs, row.run_id, 'a test run id'), loadTrades, `test run ${row.run_id}`)}));
    const evidence = options.scoreDir || options.costs2xDir ? stitchedEvidence({wfDir, wf, rows, loadTrades,
        scoreDir: options.scoreDir, costs2xDir: options.costs2xDir, loadHistory: options.loadHistory}) : undefined;
    return buildWalkForwardCard({wf, folds, evidence});
}

/** The file name a card is stored under. */
function cardFileName(card) {
    return card.kind === 'run' ? `${card.trial_id}.json` :
        `${lb.walkForwardCardId(card.family, card.walk_forward_id, card.config12)}.json`;
}

/**
 * Write a card into the cards folder. A card that already exists with other content is replaced only with
 * `replace` (the change then shows in the PR). Returns {file, written}.
 */
function writeCard(cardsDir, card, options = {}) {
    const file = cardFileName(card);
    const target = path.join(cardsDir, file);
    const text = JSON.stringify(lb.sortKeys(card), null, 2) + '\n';
    if (fs.existsSync(target)) {
        if (fs.readFileSync(target, 'utf8') === text) {
            return {file, written: false};
        }
        if (!options.replace) {
            throw new CardError(`${file} exists with other content: pass --replace to replace it (the change will ` +
                'show in the PR)', 'EXISTS');
        }
    }
    fs.mkdirSync(cardsDir, {recursive: true});
    fs.writeFileSync(target, text);
    return {file, written: true};
}

module.exports = {buildRunCard, buildWalkForwardCard, readRunCard, readWalkForwardCard, writeCard, cardFileName,
    toCardTrades, safeName, CardError};
