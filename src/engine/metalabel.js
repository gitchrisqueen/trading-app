/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Meta-label model on zone features (variant V07, issue #102, docs/variant-meta-label.md). Every setting below is
// fixed in advance and is not a parameter. The engine applies it as an entry filter when `metaLabel: 'on'` (V07b), in
// a backtest only: it needs the zone features and the closed trades a backtest supplies.
//
// For a candidate zone trade, the model estimates the chance that the trade ends with a net R above 0, from the
// zone features logged at its decision (V10, docs/zone-features.md). It learns from earlier zone trades only: those
// that closed strictly before the decision time. Below the minimum training size every trade is taken.

/** The values of `metaLabel`; absent is off. */
const MODES = Object.freeze(['off', 'on']);

/** True when the filter is on (`metaLabel: 'on'`). */
function isOn(p) {
    return p.metaLabel === 'on';
}

/**
 * Throws unless the setting may run: absent or 'off', or 'on' in a backtest with a source of closed trades (a
 * function) and a decision callback, which is what computes the zone features. Only the backtest runner supplies
 * them, so a live engine with the filter on refuses to start.
 * @param {Object} p - engine parameters
 * @param {Function} [tradesSource] - returns the run's zone trades `{exitTime, r, features}` so far
 * @param {Function} [onDecision] - the decision callback
 * @param {boolean} [isBacktest]
 */
function assertMetaLabel(p, tradesSource, onDecision, isBacktest) {
    if (p.metaLabel !== undefined && !MODES.includes(p.metaLabel)) {
        throw new Error(`metaLabel must be one of ${MODES.join(', ')}`);
    }
    if (isOn(p) && (typeof tradesSource !== 'function' || typeof onDecision !== 'function' || isBacktest !== true)) {
        throw new Error("metaLabel 'on' needs the closed trades and zone features of a backtest (the engine options " +
            'metaLabelTrades and onDecision); the live engine has neither: refused to start');
    }
}

/** The features, in a fixed order, and how each is turned into a number (null when it is missing). */
const FEATURES = Object.freeze([
    {key: 'fvgPresent', kind: 'bool'},
    {key: 'fvgSizeRatio', kind: 'log1p'},
    {key: 'orderBlock', kind: 'bool'},
    {key: 'sweep', kind: 'bool'},
    {key: 'legOutVolumeRatio', kind: 'log'},
    {key: 'baseVolumeRatio', kind: 'log'},
    {key: 'nested', kind: 'bool'},
]);

/**
 * The fixed settings. EVENTS_PER_FEATURE: train only when the smaller class (wins or losses) holds at least this many
 * trades per feature (Peduzzi et al., 1996). L2: the ridge penalty on the standardised weights (the intercept is not
 * penalised), a research default. MAX_ITER and TOLERANCE stop Newton's method.
 */
const SETTINGS = Object.freeze({EVENTS_PER_FEATURE: 10, L2: 1, MAX_ITER: 100, TOLERANCE: 1e-10});

/** The smallest count of the smaller class the model trains on: 10 x 7 = 70. */
const MIN_CLASS = SETTINGS.EVENTS_PER_FEATURE * FEATURES.length;

/** One feature as a number, or null when it is missing or not a value of its kind. */
function encodeOne(value, kind) {
    if (kind === 'bool') {
        return typeof value === 'boolean' ? (value ? 1 : 0) : null;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return null;
    }
    if (kind === 'log1p') {
        return value >= 0 ? Math.log1p(value) : null;
    }
    return value > 0 ? Math.log(value) : null;
}

/**
 * A decision's zone features as a vector in FEATURES order, null where a value is missing. Null for no features.
 * @param {Object|null} zoneFeatures - the decision record's `zoneFeatures`
 * @returns {Array<(number|null)>|null}
 */
function encode(zoneFeatures) {
    if (!zoneFeatures || typeof zoneFeatures !== 'object') {
        return null;
    }
    return FEATURES.map((f) => encodeOne(zoneFeatures[f.key], f.kind));
}

/**
 * The trades the model may learn from at `now`: closed strictly before `now`, with a finite net R and zone features.
 * Anything else (still open, closed at or after `now`, no R, no features) is left out, so no label or feature from
 * after the decision reaches the model.
 * @param {Array<{exitTime: number, r: number, features: Object}>} trades
 * @param {number} now - decision time, epoch ms
 * @returns {Array<{x: Array<(number|null)>, y: number, r: number}>}
 */
function trainingSet(trades, now) {
    const out = [];
    for (const t of trades || []) {
        const x = t ? encode(t.features) : null;
        if (x && Number.isFinite(t.exitTime) && t.exitTime < now && Number.isFinite(t.r)) {
            out.push({x: x, y: t.r > 0 ? 1 : 0, r: t.r});
        }
    }
    return out;
}

/** Mean and standard deviation of each feature over the values present (mean 0, sd 0 when none is). */
function scaling(rows) {
    return FEATURES.map((f, j) => {
        const v = rows.map((row) => row.x[j]).filter((x) => x !== null);
        const mean = v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0;
        const sd = v.length ? Math.sqrt(v.reduce((a, b) => a + (b - mean) * (b - mean), 0) / v.length) : 0;
        return {mean: mean, sd: sd};
    });
}

/** [1, z1, ..., z7]: each feature standardised; a missing value or a constant feature is 0 (the training mean). */
function design(x, scale) {
    return [1].concat(x.map((v, j) => (v === null || !(scale[j].sd > 0) ? 0 : (v - scale[j].mean) / scale[j].sd)));
}

function sigmoid(z) {
    return z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z));
}

/** Solve A s = b by Gaussian elimination with partial pivoting (A is small and positive definite here). */
function solve(A, b) {
    const n = b.length;
    const M = A.map((row, i) => row.concat([b[i]]));
    for (let c = 0; c < n; c++) {
        let p = c;
        for (let r = c + 1; r < n; r++) {
            p = Math.abs(M[r][c]) > Math.abs(M[p][c]) ? r : p;
        }
        [M[c], M[p]] = [M[p], M[c]];
        for (let r = c + 1; r < n; r++) {
            const k = M[r][c] / M[c][c];
            for (let j = c; j <= n; j++) {
                M[r][j] -= k * M[c][j];
            }
        }
    }
    const s = new Array(n).fill(0);
    for (let r = n - 1; r >= 0; r--) {
        let acc = M[r][n];
        for (let j = r + 1; j < n; j++) {
            acc -= M[r][j] * s[j];
        }
        s[r] = acc / M[r][r];
    }
    return s;
}

/**
 * Fit an L2-penalised logistic regression by Newton's method: minimise the negative log-likelihood plus
 * L2 / 2 x the sum of the squared weights (not the intercept).
 * @param {Array<{x: Array<(number|null)>, y: number}>} rows
 * @returns {{weights: Array<number>, scale: Array<{mean: number, sd: number}>, iterations: number}}
 */
function fit(rows) {
    const scale = scaling(rows);
    const X = rows.map((row) => design(row.x, scale));
    const d = FEATURES.length + 1;
    let w = new Array(d).fill(0);
    let iterations = 0;
    while (iterations < SETTINGS.MAX_ITER) {
        iterations++;
        const g = w.map((wj, j) => (j === 0 ? 0 : SETTINGS.L2 * wj));
        const H = w.map((_, i) => w.map((__, j) => (i === j && i > 0 ? SETTINGS.L2 : 0)));
        X.forEach((xi, n) => {
            const p = sigmoid(xi.reduce((a, v, j) => a + v * w[j], 0));
            const s = p * (1 - p);
            for (let i = 0; i < d; i++) {
                g[i] += (p - rows[n].y) * xi[i];
                for (let j = 0; j < d; j++) {
                    H[i][j] += s * xi[i] * xi[j];
                }
            }
        });
        const step = solve(H, g);
        w = w.map((wj, j) => wj - step[j]);
        if (Math.max(...step.map(Math.abs)) < SETTINGS.TOLERANCE) {
            break;
        }
    }
    return {weights: w, scale: scale, iterations: iterations};
}

/** The model's chance of a win for a feature vector. */
function predict(model, x) {
    return sigmoid(design(x, model.scale).reduce((a, v, j) => a + v * model.weights[j], 0));
}

/**
 * The break-even chance of a win: L / (W + L), with W the mean net R of the training wins and L the mean size of the
 * net R of the training losses. A trade whose chance is at least this has an expected net R of 0 or more, if its
 * win and loss sizes are the training averages.
 */
function breakEven(rows) {
    const wins = rows.filter((row) => row.y === 1).map((row) => row.r);
    const losses = rows.filter((row) => row.y === 0).map((row) => -row.r);
    const mean = (v) => v.reduce((a, b) => a + b, 0) / v.length;
    const W = mean(wins);
    const L = mean(losses);
    return W + L > 0 ? L / (W + L) : 0.5;
}

/**
 * Take or skip one candidate zone trade.
 * @param {Object|null} zoneFeatures - the candidate's zone features (its decision record's `zoneFeatures`)
 * @param {Array<{exitTime: number, r: number, features: Object}>} trades - earlier zone trades; only those closed
 *        strictly before `now` are read (trainingSet)
 * @param {number} now - decision time, epoch ms
 * @returns {{blocked: (string|null), metaLabel: {trained: boolean, trainingTrades: number, wins: number,
 *          minClass: number, probability: (number|null), breakEven: (number|null)}}}
 */
function decide(zoneFeatures, trades, now) {
    const rows = trainingSet(trades, now);
    const wins = rows.filter((row) => row.y === 1).length;
    const facts = {trained: false, trainingTrades: rows.length, wins: wins, minClass: MIN_CLASS, probability: null,
        breakEven: null};
    const x = encode(zoneFeatures);
    if (Math.min(wins, rows.length - wins) < MIN_CLASS || x === null) {
        // Too few trades to learn from, or a candidate with no zone features: the trade is taken
        return {blocked: null, metaLabel: facts};
    }
    const model = fit(rows);
    facts.trained = true;
    facts.probability = predict(model, x);
    facts.breakEven = breakEven(rows);
    const blocked = facts.probability < facts.breakEven ? `Meta-label chance of a win ` +
        `${facts.probability.toFixed(4)} is under the break-even ${facts.breakEven.toFixed(4)}` : null;
    return {blocked: blocked, metaLabel: facts};
}

module.exports = {MODES, FEATURES, SETTINGS, MIN_CLASS, isOn, assertMetaLabel, encode, trainingSet, fit, predict,
    breakEven, decide, solve};
