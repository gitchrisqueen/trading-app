/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Meta-label model (variant V07, issue #102, docs/variant-meta-label.md): the fixed settings, the feature encoding, the
// training set's causality, the fit against its own optimality condition and a hand-computed case, the break-even
// rule, the minimum training size, and a lookahead test.

const metaLabel = require('../src/engine/metalabel');

const DAY = 86400000;
const NOW = Date.UTC(2025, 0, 1);

// A small seeded generator, so every synthetic set is the same on every run
function rng(seed) {
    let s = seed >>> 0;
    return () => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        return s / 4294967296;
    };
}

const FEATURES_ALL = {fvgPresent: true, fvgSizeRatio: 0.5, orderBlock: false, sweep: true, legOutVolumeRatio: 2,
    baseVolumeRatio: 0.5, nested: false};

// Closed trades before NOW where a fair value gap raises the chance of a 3R win from 20% to 60%
function syntheticTrades(n, seed) {
    const r = rng(seed);
    const out = [];
    for (let i = 0; i < n; i++) {
        const fvg = r() < 0.5;
        const win = r() < (fvg ? 0.6 : 0.2);
        out.push({exitTime: NOW - (n - i) * DAY, r: win ? 3 : -1, features: {fvgPresent: fvg,
            fvgSizeRatio: fvg ? r() : 0, orderBlock: r() < 0.5, sweep: r() < 0.5, legOutVolumeRatio: 0.5 + 2 * r(),
            baseVolumeRatio: 0.2 + r(), nested: r() < 0.5}});
    }
    return out;
}

describe('the fixed settings (pre-registered, docs/variant-meta-label.md)', () => {
    test('features, penalty, events per feature and the minimum class size are pinned', () => {
        expect(metaLabel.FEATURES.map((f) => f.key)).toEqual(['fvgPresent', 'fvgSizeRatio', 'orderBlock', 'sweep',
            'legOutVolumeRatio', 'baseVolumeRatio', 'nested']);
        expect(metaLabel.SETTINGS).toEqual({EVENTS_PER_FEATURE: 10, L2: 1, MAX_ITER: 100, TOLERANCE: 1e-10});
        expect(metaLabel.MIN_CLASS).toBe(70);
    });
});

describe('encode', () => {
    test('booleans are 0 or 1, the gap ratio log1p, the volume ratios log', () => {
        expect(metaLabel.encode(FEATURES_ALL)).toEqual([1, Math.log1p(0.5), 0, 1, Math.log(2), Math.log(0.5), 0]);
    });

    test('a missing or invalid value is null; no feature object is null', () => {
        expect(metaLabel.encode({fvgPresent: 'true', fvgSizeRatio: -1, orderBlock: null, legOutVolumeRatio: 0,
            baseVolumeRatio: Infinity, nested: 1})).toEqual([null, null, null, null, null, null, null]);
        expect(metaLabel.encode(null)).toBeNull();
        expect(metaLabel.encode('x')).toBeNull();
    });
});

describe('trainingSet', () => {
    test('keeps only trades closed strictly before now with a finite R and features; a win is R above 0', () => {
        const rows = metaLabel.trainingSet([
            {exitTime: NOW - 1, r: 0.5, features: FEATURES_ALL},
            {exitTime: NOW - 2, r: 0, features: FEATURES_ALL},
            {exitTime: NOW, r: 3, features: FEATURES_ALL},          // closed at the decision time
            {exitTime: NOW + 1, r: 3, features: FEATURES_ALL},      // closed after it
            {exitTime: null, r: null, features: FEATURES_ALL},      // still open
            {exitTime: NOW - 3, r: NaN, features: FEATURES_ALL},
            {exitTime: NOW - 4, r: 1, features: null},
            null,
        ], NOW);
        expect(rows.map((row) => [row.y, row.r])).toEqual([[1, 0.5], [0, 0]]);
        expect(metaLabel.trainingSet(undefined, NOW)).toEqual([]);
    });
});

describe('fit and predict', () => {
    test('with every feature constant the model is the intercept only: the chance is the share of wins', () => {
        const rows = Array.from({length: 40}, (_, i) => ({x: metaLabel.encode(FEATURES_ALL), y: i < 10 ? 1 : 0}));
        const model = metaLabel.fit(rows);
        expect(metaLabel.predict(model, metaLabel.encode(FEATURES_ALL))).toBeCloseTo(0.25, 12);
        expect(model.weights.slice(1)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    });

    test('the fit meets the optimality condition of the penalised likelihood (gradient 0)', () => {
        const rows = metaLabel.trainingSet(syntheticTrades(400, 7), NOW);
        const model = metaLabel.fit(rows);
        expect(model.iterations).toBeLessThan(metaLabel.SETTINGS.MAX_ITER);
        // Gradient of -loglik + L2/2 |w|^2 (no penalty on the intercept), with the inputs standardised by hand
        const z = (row) => [1].concat(row.x.map((v, j) => (v === null || !(model.scale[j].sd > 0) ? 0 :
            (v - model.scale[j].mean) / model.scale[j].sd)));
        const grad = model.weights.map((w, j) => (j === 0 ? 0 : w));
        for (const row of rows) {
            const xi = z(row);
            const p = 1 / (1 + Math.exp(-xi.reduce((a, v, j) => a + v * model.weights[j], 0)));
            xi.forEach((v, j) => {
                grad[j] += (p - row.y) * v;
            });
        }
        grad.forEach((g) => expect(Math.abs(g)).toBeLessThan(1e-8));
    });

    test('learns the planted signal: a fair value gap gives a higher chance of a win', () => {
        const model = metaLabel.fit(metaLabel.trainingSet(syntheticTrades(400, 11), NOW));
        const withGap = metaLabel.predict(model, metaLabel.encode(FEATURES_ALL));
        const noGap = metaLabel.predict(model, metaLabel.encode(Object.assign({}, FEATURES_ALL, {fvgPresent: false,
            fvgSizeRatio: 0})));
        expect(withGap).toBeGreaterThan(0.45);
        expect(noGap).toBeLessThan(0.3);
    });

    test('a missing value reads as the training mean', () => {
        const model = metaLabel.fit(metaLabel.trainingSet(syntheticTrades(200, 3), NOW));
        const x = metaLabel.encode(FEATURES_ALL);
        const xMean = x.slice();
        xMean[4] = model.scale[4].mean;
        const xMissing = x.slice();
        xMissing[4] = null;
        expect(metaLabel.predict(model, xMissing)).toBeCloseTo(metaLabel.predict(model, xMean), 12);
    });
    test('a feature missing from every training trade is left out (weight 0), as is a constant one', () => {
        const rows = metaLabel.trainingSet(syntheticTrades(200, 4).map((t) => Object.assign({}, t,
            {features: Object.assign({}, t.features, {sweep: null, nested: true})})), NOW);
        const model = metaLabel.fit(rows);
        expect(model.scale[3]).toEqual({mean: 0, sd: 0});
        expect(model.scale[6]).toEqual({mean: 1, sd: 0});
        expect([model.weights[4], model.weights[7]]).toEqual([0, 0]);
    });

    test('solve pivots on the largest entry, so a zero on the diagonal is solved', () => {
        expect(metaLabel.solve([[0, 1], [2, 0]], [3, 4])).toEqual([2, 3]);
    });
});

describe('breakEven', () => {
    test('L / (W + L): wins of 3R and losses of 1R break even at a 25% win rate', () => {
        expect(metaLabel.breakEven([{y: 1, r: 3}, {y: 1, r: 3}, {y: 0, r: -1}, {y: 0, r: -1}])).toBeCloseTo(0.25, 15);
        // A loss of exactly 0R counts as a loss of size 0
        expect(metaLabel.breakEven([{y: 1, r: 2}, {y: 0, r: -1}, {y: 0, r: 0}])).toBeCloseTo(0.5 / 2.5, 15);
        expect(metaLabel.breakEven([{y: 0, r: 0}, {y: 0, r: 0}])).toBe(0.5);
    });
});

describe('decide', () => {
    // Exactly k wins (3R) and k losses (-1R), all closed before NOW, features alternating with the label
    const balanced = (k) => Array.from({length: 2 * k}, (_, i) => ({exitTime: NOW - (i + 1) * 1000,
        r: i % 2 === 0 ? 3 : -1, features: Object.assign({}, FEATURES_ALL, {orderBlock: i % 4 < 2})}));

    test('below the minimum class size every trade is taken, untrained', () => {
        const out = metaLabel.decide(FEATURES_ALL, balanced(69), NOW);
        expect(out).toEqual({blocked: null, metaLabel: {trained: false, trainingTrades: 138, wins: 69, minClass: 70,
            probability: null, breakEven: null}});
    });

    test('at the minimum class size the model trains', () => {
        const out = metaLabel.decide(FEATURES_ALL, balanced(70), NOW);
        expect(out.metaLabel).toMatchObject({trained: true, trainingTrades: 140, wins: 70, breakEven: 0.25});
        expect(out.metaLabel.probability).toBeGreaterThan(0);
        expect(out.metaLabel.probability).toBeLessThan(1);
    });

    test('a candidate with no zone features is taken', () => {
        expect(metaLabel.decide(null, balanced(70), NOW)).toEqual({blocked: null, metaLabel: {trained: false,
            trainingTrades: 140, wins: 70, minClass: 70, probability: null, breakEven: null}});
    });

    test('skips a candidate whose chance is under the break-even and takes one at or above it', () => {
        const trades = syntheticTrades(1000, 5);
        const skip = metaLabel.decide(Object.assign({}, FEATURES_ALL, {fvgPresent: false, fvgSizeRatio: 0}), trades,
            NOW);
        expect(skip.metaLabel.trained).toBe(true);
        expect(skip.metaLabel.probability).toBeLessThan(skip.metaLabel.breakEven);
        expect(skip.blocked).toMatch(/^Meta-label chance of a win 0\.\d{4} is under the break-even 0\.\d{4}$/);
        const take = metaLabel.decide(FEATURES_ALL, trades, NOW);
        expect(take.metaLabel.probability).toBeGreaterThanOrEqual(take.metaLabel.breakEven);
        expect(take.blocked).toBeNull();
    });
});

describe('no lookahead: nothing closed at or after the decision reaches the model', () => {
    test('adding, or changing, trades that close at or after now changes no decision', () => {
        const past = syntheticTrades(600, 9);
        const candidates = [FEATURES_ALL, Object.assign({}, FEATURES_ALL, {fvgPresent: false, fvgSizeRatio: 0}),
            Object.assign({}, FEATURES_ALL, {sweep: null, nested: true})];
        const before = candidates.map((c) => metaLabel.decide(c, past, NOW));
        // Future trades with labels opposite to the past pattern, at the decision time and after it, some still open
        const r = rng(13);
        const future = Array.from({length: 600}, (_, i) => ({exitTime: i % 3 === 0 ? NOW : (i % 3 === 1 ?
            NOW + i * DAY : null), r: r() < 0.5 ? 5 : -2, features: Object.assign({}, FEATURES_ALL,
            {fvgPresent: r() < 0.5})}));
        const mixed = past.concat(future);
        const after = candidates.map((c) => metaLabel.decide(c, mixed, NOW));
        expect(after).toEqual(before);
        // The inputs are not changed
        expect(mixed.slice(0, 600)).toEqual(syntheticTrades(600, 9));
    });
});
