/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The doubled-cost re-run of a walk-forward (docs/backtest-walkforward.md, "The doubled-cost run"; pre-registration
 * "The doubled-cost run"): for each fold that traded, the parameter set selected in that fold is run again on the
 * fold's test window with fees and slippage doubled. Funding is not doubled: it comes from a history series that the
 * run config cannot scale. There is no training run and no new selection.
 *
 * This file holds what the command that makes the runs (scripts/backtest/walkforward-costs2x.js), the scoring
 * command and the leaderboard share: the config of a doubled run, the check that a doubled run is exactly that, the
 * family and purpose a doubled run is recorded under, and the shape of the output file it leaves. Pure: no clock, no
 * file access. Backtest evaluation only.
 */
'use strict';

const baselines = require('./baselines');
const score = require('./score');
const {hashJson} = require('./runner');

const COSTS2X_VERSION = 1;
const FILE_NAME = 'costs2x.json';
const FAMILY_SUFFIX = '-costs2x';
const FAMILY_MAX = 64;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const TRIAL_ID_RE = /^tr_[0-9a-f]{16}$/;
const NAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

// `costs2x of walk-forward <id> config <hash12>: fold <k>/<F>, candidate <cNN>`
const PURPOSE_RE = new RegExp('^costs2x of walk-forward ([A-Za-z0-9_-][A-Za-z0-9._-]*) config ([0-9a-f]{12}): ' +
    'fold (\\d{1,6})/(\\d{1,6}), candidate (c\\d{2,6})$');

/** The multiplier of fees and slippage (one place: the profit score's `costMultiplier`). */
const MULTIPLIER = score.DEFAULT_CONFIG.costMultiplier;

class Costs2xError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'Costs2xError';
        this.code = code;
    }
}

/** The ledger family of a walk-forward's doubled-cost runs: its own, so they never become columns of its statistics. */
function costs2xFamily(family) {
    const name = `${family}${FAMILY_SUFFIX}`;
    if (name.length > FAMILY_MAX) {
        throw new Costs2xError(`The family ${family} is too long: its doubled-cost family ${name} would pass ` +
            `${FAMILY_MAX} characters`, 'BAD_FAMILY');
    }
    return name;
}

/** The ledger purpose of one doubled-cost run. It names the walk-forward, the fold and the selected candidate. */
function costs2xPurpose({id, config12, folds, fold, candidate}) {
    return `costs2x of walk-forward ${id} config ${config12}: fold ${fold}/${folds}, candidate ${candidate}`;
}

/** The fields of a doubled-cost purpose, or null for any other text (or numbers that do not hang together). */
function parseCosts2xPurpose(text) {
    const m = typeof text === 'string' ? PURPOSE_RE.exec(text) : null;
    if (!m) return null;
    const fold = Number(m[3]);
    const folds = Number(m[4]);
    if (fold < 1 || fold > folds) return null;
    return {id: m[1], config12: m[2], fold, folds, candidate: m[5]};
}

/**
 * The config of a doubled-cost run: the base run's normalised config with the maker fee, the taker fee and the
 * slippage doubled, and every other setting, funding included, unchanged. The fees are resolved first (a fee the
 * config leaves to the instrument is written out), so the doubled config states the numbers it ran with.
 * @param {Object} config  a run's normalised config (the manifest's)
 * @returns {{config: Object, costs: {makerFee, takerFee, slippageTicks}}}
 */
function doubledConfig(config) {
    let settings;
    try {
        settings = baselines.costSettings(config);
    } catch (error) {
        throw new Costs2xError(`The cost settings of the run cannot be resolved: ${error.message}`, 'BAD_CONFIG');
    }
    const costs = {makerFee: settings.makerFee * MULTIPLIER, takerFee: settings.takerFee * MULTIPLIER,
        slippageTicks: settings.slippageTicks * MULTIPLIER};
    return {config: Object.assign({}, config, {broker: Object.assign({}, config.broker, costs)}), costs};
}

/**
 * Check that `second` is `base` at doubled fees and slippage with the same funding and nothing else changed (the
 * window, data, timeframes and engine settings equal). Re-derived from two ledger configs by the leaderboard.
 * @returns {{name: string, ok: boolean, detail: ?string}}
 */
function doubledCostsCheck(base, second) {
    return score.costsDoubledCheck(base, second, MULTIPLIER, 1);
}

/** sha256-style equality of two JSON values (objects compared by key-sorted text). */
const sameJson = (a, b) => hashJson(a) === hashJson(b);

/**
 * The output file of the doubled-cost command (docs/backtest-walkforward.md, "The doubled-cost output file").
 * @param {Object} input
 * @param {string} input.id         the command's --id
 * @param {string} input.writer     the command's --writer
 * @param {Object} input.walkForward  {id, family, config12, folds}
 * @param {Object} input.costs      {makerFee, takerFee, slippageTicks} of the first doubled run
 * @param {Array} input.folds       one entry per fold, in order (see below)
 */
function buildFile({id, writer, walkForward, costs, folds}) {
    return {
        version: COSTS2X_VERSION, kind: 'walk_forward_costs2x', id, writer,
        family: costs2xFamily(walkForward.family),
        walk_forward: {id: walkForward.id, family: walkForward.family, config12: walkForward.config12,
            folds: walkForward.folds},
        costs: {multiplier: MULTIPLIER, maker_fee: costs.makerFee, taker_fee: costs.takerFee,
            slippage_ticks: costs.slippageTicks,
            funding: 'not doubled: from the funding history series (or the constant rate the base run used)'},
        folds,
    };
}

/**
 * One fold of the output file. A flat fold has no test run and so no doubled run: `flat: true`, `candidate`, `test`
 * and `costs2x` null. A fold that traded names its test run and its doubled run; `run_dir` is relative to the folder
 * the file is in, and a reader joins it to that folder.
 */
function foldEntry({fold, testFrom, testTo, candidate, test, doubled}) {
    const flat = test === null;
    return {fold, test_from: testFrom, test_to: testTo, flat, candidate: flat ? null : candidate,
        test: flat ? null : {run_id: test.run_id, trial_id: test.trial_id},
        costs2x: flat ? null : {run_id: doubled.run_id, trial_id: doubled.trial_id,
            ledger_sha256: doubled.ledger_sha256, run_dir: `runs/${doubled.run_id}`}};
}

const need = (ok, message) => {
    if (!ok) throw new Costs2xError(message, 'BAD_FILE');
};
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Validate the output file read from disk and return it. Every field a reader relies on is checked; anything
 * unexpected is refused with a message, never defaulted.
 */
function parseFile(text) {
    let doc;
    try {
        doc = JSON.parse(text);
    } catch (error) {
        throw new Costs2xError('costs2x.json is not valid JSON', 'BAD_FILE');
    }
    need(isObject(doc) && doc.version === COSTS2X_VERSION && doc.kind === 'walk_forward_costs2x',
        `costs2x.json is not a version ${COSTS2X_VERSION} walk_forward_costs2x file`);
    need(typeof doc.id === 'string' && NAME_RE.test(doc.id) && typeof doc.writer === 'string' && doc.writer !== '',
        'costs2x.json has no valid id or writer');
    const w = doc.walk_forward;
    need(isObject(w) && NAME_RE.test(String(w.id)) && /^[0-9a-f]{12}$/.test(String(w.config12)) &&
        typeof w.family === 'string' && Number.isInteger(w.folds) && w.folds >= 1,
        'costs2x.json does not name its walk-forward (id, family, config12, folds)');
    need(doc.family === costs2xFamily(w.family), 'costs2x.json names the wrong ledger family for its walk-forward');
    need(isObject(doc.costs) && doc.costs.multiplier === MULTIPLIER, `costs2x.json costs are not ${MULTIPLIER}x`);
    need(Array.isArray(doc.folds) && doc.folds.length === w.folds, 'costs2x.json does not list every fold once');
    doc.folds.forEach((f, i) => {
        need(isObject(f) && f.fold === i + 1 && ISO_RE.test(f.test_from) && ISO_RE.test(f.test_to) &&
            typeof f.flat === 'boolean', `costs2x.json fold ${i + 1} is malformed`);
        if (f.flat) {
            need(f.candidate === null && f.test === null && f.costs2x === null,
                `costs2x.json fold ${f.fold} is flat and must hold no run`);
            return;
        }
        need(/^c\d{2,6}$/.test(String(f.candidate)) && isObject(f.test) && NAME_RE.test(String(f.test.run_id)) &&
            TRIAL_ID_RE.test(String(f.test.trial_id)) && isObject(f.costs2x) &&
            NAME_RE.test(String(f.costs2x.run_id)) && TRIAL_ID_RE.test(String(f.costs2x.trial_id)) &&
            SHA256_RE.test(String(f.costs2x.ledger_sha256)) && f.costs2x.run_dir === `runs/${f.costs2x.run_id}`,
        `costs2x.json fold ${f.fold} does not name its test run and doubled run`);
    });
    return doc;
}

module.exports = {
    costs2xFamily, costs2xPurpose, parseCosts2xPurpose, doubledConfig, doubledCostsCheck, buildFile, foldEntry,
    parseFile, sameJson, Costs2xError, COSTS2X_VERSION, FILE_NAME, MULTIPLIER,
};
