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

const {COSTS2X_KIND, COSTS2X_VERSION, COSTS2X_FILE: FILE_NAME} = require('./riskbar-read');
const FAMILY_SUFFIX = '-costs2x';
const FAMILY_MAX = 64;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const TRIAL_ID_RE = /^tr_[0-9a-f]{16}$/;
const NAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);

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
 *
 * A CME futures run (`cmeFutures`, docs/futures-run.md) states its fee as `cmeFutures.feePerSideUsd` (USD per
 * contract per side) and its slippage as `broker.slippageTicks`: the doubled run doubles those two and nothing else
 * (pre-registration section 5: ES and NQ 4.60 and 4 ticks, GC 5.10 and 4 ticks). It has no rate fee and no funding.
 * @param {Object} config  a run's normalised config (the manifest's)
 * @returns {{config: Object, costs: {makerFee, takerFee, slippageTicks}|{feePerSideUsd, slippageTicks}}}
 */
function doubledConfig(config) {
    let settings;
    try {
        settings = baselines.costSettings(config);
    } catch (error) {
        throw new Costs2xError(`The cost settings of the run cannot be resolved: ${error.message}`, 'BAD_CONFIG');
    }
    if (settings.linear) {
        const costs = {feePerSideUsd: settings.feePerSideUsd * MULTIPLIER,
            slippageTicks: settings.slippageTicks * MULTIPLIER};
        return {config: Object.assign({}, config, {
            cmeFutures: Object.assign({}, config.cmeFutures, {feePerSideUsd: costs.feePerSideUsd}),
            broker: Object.assign({}, config.broker, {slippageTicks: costs.slippageTicks}),
        }), costs};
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
 * @param {Object} input.walkForward  {id, config_sha256, folds_sha256} from the finished walk-forward folder
 * @param {?Object} input.costs     {makerFee, takerFee, slippageTicks} of the first doubled run, or for a futures
 *                                  run {feePerSideUsd, slippageTicks}; null when every fold was flat (no run)
 * @param {Array} input.folds       one entry per fold, in order (see below)
 */
function buildFile({id, writer, walkForward, costs, folds}) {
    const {id: sourceId, config_sha256, folds_sha256} = walkForward;
    const head = {kind: COSTS2X_KIND, version: COSTS2X_VERSION, id, writer, status: 'done',
        walkforward: {id: sourceId, config_sha256, folds_sha256}};
    if (costs === null) return Object.assign(head, allFlatFields(), {folds});
    const {makerFee, takerFee, slippageTicks, feePerSideUsd} = costs;
    return Object.assign(head, {
        costs: feePerSideUsd === undefined ? {makerFee, takerFee, slippageTicks, funding_doubled: false} :
            {feePerSideUsd, slippageTicks, funding_doubled: false},
        folds,
    });
}

/**
 * The fields of the file of a walk-forward whose every fold was flat (pre-registration section 3: a flat fold has "no
 * test run, zero trades and zero return", "never skipped"; section 4: "a flat fold stays flat"): `all_flat` says so,
 * and `costs` names no fee or slippage, because no run was made at any cost. Only such a file has `all_flat`.
 */
const allFlatFields = () => ({all_flat: true, costs: {funding_doubled: false}});

/** One fold of the output file, with null run and selection fields for a flat fold. */
function foldEntry({fold, testFrom, testTo, selected, sourceRunId, doubled}) {
    const flat = doubled === null;
    return {fold, test_from: testFrom, test_to: testTo, flat, selected: flat ? null : selected,
        source_run_id: flat ? null : sourceRunId, run_id: doubled?.run_id ?? null, trial_id: doubled?.trial_id ?? null,
        ledger_sha256: doubled?.ledger_sha256 ?? null};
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
    need(isObject(doc) && doc.version === COSTS2X_VERSION && doc.kind === COSTS2X_KIND,
        `costs2x.json is not a version ${COSTS2X_VERSION} ${COSTS2X_KIND} file`);
    need(doc.status === 'done', 'costs2x.json status must be done');
    need(matches(NAME_RE, doc.id) && typeof doc.writer === 'string' && doc.writer !== '',
        'costs2x.json has no valid id or writer');
    const w = doc.walkforward;
    need(isObject(w) && matches(NAME_RE, w.id) && matches(SHA256_RE, w.config_sha256) &&
        matches(SHA256_RE, w.folds_sha256), 'costs2x.json does not name its walk-forward (id and hashes)');
    need(isObject(doc.costs) && doc.costs.funding_doubled === false,
        'costs2x.json costs.funding_doubled must be false');
    need(Array.isArray(doc.folds) && doc.folds.length > 0, 'costs2x.json must list folds');
    // The file of a walk-forward whose every fold was flat says so, lists no fold that traded, and names no cost (no
    // run was made); every other file names its costs
    const allFlat = doc.all_flat === true;
    need(doc.all_flat === undefined || allFlat, 'costs2x.json all_flat, when present, must be true');
    if (allFlat) {
        need(doc.folds.every(f => isObject(f) && f.flat === true),
            'costs2x.json says all_flat but lists a fold that is not flat');
        need(sameJson(doc.costs, allFlatFields().costs), 'costs2x.json is all_flat and must name no fee or slippage');
    } else {
        const futures = doc.costs.feePerSideUsd !== undefined;
        need((futures ? [doc.costs.feePerSideUsd, doc.costs.slippageTicks] :
            [doc.costs.makerFee, doc.costs.takerFee, doc.costs.slippageTicks]).every(Number.isFinite),
        'costs2x.json needs numeric makerFee, takerFee and slippageTicks, or for a futures run feePerSideUsd and ' +
            'slippageTicks');
    }
    doc.folds.forEach((f, i) => {
        need(isObject(f) && f.fold === i + 1 && matches(ISO_RE, f.test_from) &&
            matches(ISO_RE, f.test_to) &&
            typeof f.flat === 'boolean', `costs2x.json fold ${i + 1} is malformed`);
        if (f.flat) {
            need([f.selected, f.source_run_id, f.run_id, f.trial_id, f.ledger_sha256].every(x => x === null),
                `costs2x.json fold ${f.fold} is flat and must hold no run`);
            return;
        }
        need(matches(/^c\d{2,6}$/, f.selected) && matches(NAME_RE, f.source_run_id) &&
            matches(NAME_RE, f.run_id) && matches(TRIAL_ID_RE, f.trial_id) && matches(SHA256_RE, f.ledger_sha256),
        `costs2x.json fold ${f.fold} does not name its test run and doubled run`);
    });
    return doc;
}

module.exports = {
    costs2xFamily, costs2xPurpose, parseCosts2xPurpose, doubledConfig, doubledCostsCheck, buildFile, foldEntry,
    parseFile, sameJson, Costs2xError, COSTS2X_VERSION, FILE_NAME, MULTIPLIER,
};
