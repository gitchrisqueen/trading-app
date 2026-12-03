/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Self-tests for the overfitting statistics (src/backtest/overfitting.js), issue #85, docs/eval-stats.md:
 * known answers, planted-null and planted-edge simulations with fixed seeds, mutation-style checks that a common
 * implementation mistake would fail, and determinism. Every series is synthetic; no backtest is run and no holdout
 * data is read.
 */

const S = require('../src/backtest/overfitting');
const {seededRandom} = require('../src/backtest/metrics');

/** Standard normal draws from a seeded uniform source (Box-Muller). */
function gauss(seed) {
    const r = seededRandom(seed);
    return () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
}
const noise = (g, n, mu = 0, sd = 1) => Array.from({length: n}, () => mu + sd * g());
const argmax = (xs) => xs.reduce((b, x, i) => (x > xs[b] ? i : b), 0);

// ---------------------------------------------------------------------------------------------------------
describe('the normal distribution', () => {
    // Reference values: standard normal tables (Abramowitz and Stegun 26.2), to the digits printed there and
    // cross-checked with an independent implementation (Python statistics.NormalDist) on 2026-12-03.
    test.each([
        [0, 0.5], [1, 0.8413447460685429], [-1, 0.15865525393145707], [1.96, 0.9750021048517795],
        [3, 0.9986501019683699], [-8, 6.220960574271819e-16], [40, 1], [-40, 0],
    ])('normCdf(%p) = %p', (x, p) => {
        // Absolute error below 1e-14 everywhere; in the far tail the relative error is still below 1e-7
        expect(Math.abs(S.normCdf(x) - p)).toBeLessThan(1e-14);
        if (p > 0 && p < 1e-10) expect(Math.abs(S.normCdf(x) / p - 1)).toBeLessThan(1e-7);
    });

    test.each([
        [0.5, 0], [0.975, 1.959963984540054], [0.01, -2.3263478740408408], [1e-10, -6.361340902404056],
        [0.999, 3.090232306167813],
    ])('normInv(%p) = %p', (p, x) => {
        expect(Math.abs(S.normInv(p) - x)).toBeLessThan(1e-9);
    });

    test('normInv inverts normCdf over the whole range, including both tails', () => {
        // The upper tail stops at 5: Phi(x) is then within 3e-7 of 1, and the round trip loses digits to 1 - p
        for (let x = -7; x <= 5; x += 0.37) expect(S.normInv(S.normCdf(x))).toBeCloseTo(x, 8);
        expect(S.normInv(0.9)).toBeCloseTo(-S.normInv(0.1), 12);
    });

    test('refuses an input outside its domain', () => {
        expect(() => S.normInv(0)).toThrow(/0 < p < 1/);
        expect(() => S.normInv(1)).toThrow(/0 < p < 1/);
        expect(() => S.normCdf(NaN)).toThrow(/NaN/);
    });
});

// ---------------------------------------------------------------------------------------------------------
describe('weekly moments', () => {
    test('hand-worked: [1, -1, 2, 0]', () => {
        // mean 0.5; deviations 0.5, -1.5, 1.5, -0.5; sum of squares 0.25 + 2.25 + 2.25 + 0.25 = 5
        // sd = sqrt(5 / 3); population m2 = 1.25, m3 = (0.125 - 3.375 + 3.375 - 0.125) / 4 = 0,
        // m4 = (0.0625 + 5.0625 + 5.0625 + 0.0625) / 4 = 2.5625, kurtosis = 2.5625 / 1.25^2 = 1.64 (raw)
        const m = S.weeklyMoments([1, -1, 2, 0]);
        expect(m.weeks).toBe(4);
        expect(m.mean).toBe(0.5);
        expect(m.sd).toBeCloseTo(Math.sqrt(5 / 3), 14);
        expect(m.sharpe).toBeCloseTo(0.5 / Math.sqrt(5 / 3), 14);
        expect(m.sharpe_annualised).toBeCloseTo(0.5 / Math.sqrt(5 / 3) * Math.sqrt(52), 12);
        expect(m.skew).toBeCloseTo(0, 14);
        expect(m.kurtosis).toBeCloseTo(1.64, 14);
    });

    test('kurtosis is raw, not excess: a long normal sample is near 3', () => {
        const m = S.weeklyMoments(noise(gauss(11), 20000));
        expect(m.kurtosis).toBeGreaterThan(2.9);
        expect(m.kurtosis).toBeLessThan(3.1);
    });

    test('a series that does not vary, or is too short, has no Sharpe ratio', () => {
        expect(S.weeklyMoments([0, 0, 0, 0]).sharpe).toBeNull();
        expect(S.weeklyMoments([2]).sharpe).toBeNull();
        expect(S.weeklyMoments([]).weeks).toBe(0);
        expect(S.weeklyMoments([1, 2]).skew).toBeNull();
        expect(() => S.weeklyMoments([1, NaN])).toThrow(/finite/);
        expect(() => S.weeklyMoments('x')).toThrow(/finite/);
    });

    test('sharpeOf names the zero-variance cases', () => {
        expect(S.sharpeOf(1, 0)).toBe(Infinity);
        expect(S.sharpeOf(-1, 0)).toBe(-Infinity);
        expect(S.sharpeOf(0, 0)).toBe(0);
        expect(S.sharpeOf(1, 4)).toBe(0.5);
        expect(S.sampleVariance([1])).toBeNull();
    });
});

// ---------------------------------------------------------------------------------------------------------
describe('deflated Sharpe ratio: known answers', () => {
    // The numerical example of Bailey and Lopez de Prado (2014), "The deflated Sharpe ratio", section "A numerical
    // example": an annualised Sharpe ratio of 2.5 from 5 years of daily returns (T = 1250, 250 a year), N = 100
    // trials whose annualised Sharpe ratios have variance 1/2, skewness -3 and kurtosis 10. Everything is converted
    // to the daily basis first: SR = 2.5 / sqrt(250), V = 0.5 / 250. SR0 = 0.1132 (daily) and DSR = 0.9004 are
    // quoted by a secondary source that cites the paper's example; they were not checked against the paper's own
    // text. DSR = 0.9505 at N = 46 is derived, not published. All three were derived independently with Python's
    // statistics.NormalDist on 2026-12-03 (SR0 0.113172, DSR 0.900397, at N = 46 0.950502).
    const sr = 2.5 / Math.sqrt(250);
    const variance = 0.5 / 250;

    test('the paper\'s example, values quoted by a secondary source: SR0 = 0.1132, DSR = 0.9004', () => {
        const d = S.deflatedSharpeFromMoments({sharpe: sr, weeks: 1250, skew: -3, kurtosis: 10, trials: 100,
            variance});
        expect(d.status).toBe('ok');
        expect(d.expected_max_sharpe).toBeCloseTo(0.1132, 4);
        expect(d.value).toBeCloseTo(0.9004, 4);
    });

    test('the same example with N = 46, derived independently (0.950502): DSR = 0.9505', () => {
        const d = S.deflatedSharpeFromMoments({sharpe: sr, weeks: 1250, skew: -3, kurtosis: 10, trials: 46,
            variance});
        expect(d.value).toBeCloseTo(0.9505, 4);
    });

    test('hand-worked expected maximum for N = 2', () => {
        // Phi^-1(1 - 1/2) = 0 and Phi^-1(1 - 1/(2e)) = Phi^-1(0.816060...) = 0.900 (to 3 places):
        // SR0 = sqrt(V) (0.4228 x 0 + 0.5772 x 0.9005) = 0.5198 sqrt(V)
        const z = S.normInv(1 - 1 / (2 * Math.E));
        expect(z).toBeCloseTo(0.9005, 3);
        expect(S.expectedMaxSharpe(2, 1)).toBeCloseTo(S.EULER_GAMMA * z, 14);
        expect(S.expectedMaxSharpe(2, 0.04)).toBeCloseTo(0.2 * S.EULER_GAMMA * z, 14);
    });

    test('hand-worked PSR: equal to the benchmark is one half; one standard error above is 0.8413', () => {
        expect(S.probabilisticSharpe({sharpe: 0.1, benchmark: 0.1, weeks: 50, skew: 0, kurtosis: 3}).value)
            .toBeCloseTo(0.5, 14);
        // normal moments: sd of the estimate = sqrt((1 + 0.5 SR^2) / (T - 1)); SR = 0.2, T = 101:
        // sqrt(1.02 / 100) = 0.100995; benchmark one sd below gives Phi(1) = 0.841345
        const se = Math.sqrt(1.02 / 100);
        const p = S.probabilisticSharpe({sharpe: 0.2, benchmark: 0.2 - se, weeks: 101, skew: 0, kurtosis: 3});
        expect(p.value).toBeCloseTo(0.8413447460685429, 12);
        expect(p.sharpe_sd).toBeCloseTo(se, 14);
    });
});

describe('deflated Sharpe ratio: mutation checks', () => {
    const sr = 2.5 / Math.sqrt(250);
    const variance = 0.5 / 250;
    const base = {sharpe: sr, weeks: 1250, skew: -3, trials: 100, variance};

    test('excess kurtosis passed for raw kurtosis is refused when impossible, and moves the answer when not', () => {
        // Raw kurtosis is at least 1 + skew^2. An excess kurtosis of a normal series (0) is below 1 and refused.
        expect(() => S.probabilisticSharpe({sharpe: 0.1, benchmark: 0, weeks: 100, skew: 0, kurtosis: 0}))
            .toThrow(/raw kurtosis/);
        // Kurtosis 10 read as excess 7 (a common conversion slip) is below 1 + 9 here, and refused too
        expect(() => S.deflatedSharpeFromMoments(Object.assign({kurtosis: 7}, base))).toThrow(/raw kurtosis/);
        // With no skew, excess 7 is a possible raw value: subtracting 3 makes a fat-tailed strategy look thinner
        // tailed and raises the DSR, here from 0.9021 to 0.9084. The kurtosis term is small at these Sharpe
        // ratios, so the sharper check is the hand-worked PSR test above, which pins the normal case (kurtosis 3) to
        // a variance of (1 + SR^2 / 2) / (T - 1); an implementation expecting excess kurtosis fails it.
        const at = (kurtosis) => S.deflatedSharpeFromMoments({sharpe: 0.3, weeks: 100, skew: 0, kurtosis,
            trials: 10, variance: 0.01}).value;
        expect(at(10)).toBeCloseTo(0.9021, 4);
        expect(at(7) - at(10)).toBeGreaterThan(0.005);
    });

    test('one-sided: a Sharpe ratio below the benchmark gives less than one half, never |z|', () => {
        const below = S.probabilisticSharpe({sharpe: -0.2, benchmark: 0, weeks: 200, skew: 0, kurtosis: 3});
        expect(below.value).toBeLessThan(0.01);
        expect(below.z).toBeLessThan(0);
    });

    test('N must count every trial: a count below the finished trials is refused', () => {
        const weekly = noise(gauss(3), 100, 0.2);
        expect(() => S.deflatedSharpe({weekly, trials: 2, trialSharpes: [0.1, 0.2, 0.3]}))
            .toThrow(/every trial run/);
    });

    test('mixing an annualised variance with a weekly Sharpe ratio is visible: SR0 grows by sqrt(52)', () => {
        const weekly = S.expectedMaxSharpe(50, 0.01);
        expect(S.expectedMaxSharpe(50, 0.01 * 52) / weekly).toBeCloseTo(Math.sqrt(52), 12);
    });
});

describe('deflated Sharpe ratio: direction of each input', () => {
    const at = (o) => S.deflatedSharpeFromMoments(Object.assign({sharpe: 0.25, weeks: 200, skew: 0, kurtosis: 3,
        trials: 20, variance: 0.01}, o)).value;

    test('falls as N grows', () => {
        const values = [2, 5, 20, 100, 1000].map(trials => at({trials}));
        for (let i = 1; i < values.length; i++) expect(values[i]).toBeLessThan(values[i - 1]);
    });

    test('rises with the sample length for a Sharpe ratio above SR0', () => {
        const values = [50, 100, 200, 400].map(weeks => at({weeks}));
        for (let i = 1; i < values.length; i++) expect(values[i]).toBeGreaterThan(values[i - 1]);
    });

    test('falls with negative skew and with fat tails', () => {
        expect(at({skew: -1, kurtosis: 5})).toBeLessThan(at({skew: 0, kurtosis: 5}));
        expect(at({skew: 0, kurtosis: 12})).toBeLessThan(at({skew: 0, kurtosis: 3}));
        expect(at({skew: 1, kurtosis: 5})).toBeGreaterThan(at({skew: 0, kurtosis: 5}));
    });

    test('rises as the variance of the trial Sharpe ratios falls', () => {
        expect(at({variance: 0.001})).toBeGreaterThan(at({variance: 0.01}));
    });
});

describe('deflated Sharpe ratio: degenerate cases are named', () => {
    const weekly = noise(gauss(4), 60, 0.3);

    test('one trial: nothing was selected, PSR against 0', () => {
        const d = S.deflatedSharpe({weekly, trials: 1, trialSharpes: [S.weeklyMoments(weekly).sharpe]});
        expect(d.status).toBe('ok');
        expect(d.note).toBe('single_trial');
        expect(d.expected_max_sharpe).toBe(0);
        const m = S.weeklyMoments(weekly);
        expect(d.value).toBe(S.probabilisticSharpe({sharpe: m.sharpe, benchmark: 0, weeks: 60, skew: m.skew,
            kurtosis: m.kurtosis}).value);
    });

    test.each([
        ['too_few_weeks', {weekly: [1, 2, 3], trials: 3, trialSharpes: [0.1, 0.2]}],
        ['zero_return_variance', {weekly: new Array(40).fill(0.1), trials: 3, trialSharpes: [0.1, 0.2]}],
        ['too_few_finished_trials', {weekly, trials: 5, trialSharpes: [0.2]}],
        ['zero_trial_variance', {weekly, trials: 5, trialSharpes: [0.2, 0.2, 0.2]}],
    ])('%s', (reason, input) => {
        const d = S.deflatedSharpe(input);
        expect(d).toMatchObject({status: 'cannot_compute', reason, value: null});
        expect(d.detail).toEqual(expect.any(String));
    });

    test('the minimum number of weeks can be set', () => {
        const short = noise(gauss(6), 10, 0.3);
        expect(S.deflatedSharpe({weekly: short, trials: 1, trialSharpes: []}).reason).toBe('too_few_weeks');
        expect(S.deflatedSharpe({weekly: short, trials: 1, trialSharpes: []}, {minWeeks: 5}).status).toBe('ok');
        expect(S.superiorPredictiveAbility({differentials: [short], random: seededRandom(1)}, {minWeeks: 5, reps: 9})
            .status).toBe('ok');
    });

    test('a moment set with zero estimate variance is named, and bad input throws', () => {
        // 1 - skew SR + (k - 1)/4 SR^2 = 0 for skew 2, kurtosis 5 (= 1 + skew^2), SR = 1: 1 - 2 + 1 = 0
        expect(S.probabilisticSharpe({sharpe: 1, benchmark: 0, weeks: 100, skew: 2, kurtosis: 5}).reason)
            .toBe('degenerate_moments');
        expect(S.probabilisticSharpe({sharpe: 1, benchmark: 0, weeks: 1, skew: 0, kurtosis: 3}).reason)
            .toBe('too_few_weeks');
        expect(() => S.probabilisticSharpe({sharpe: NaN, benchmark: 0, weeks: 100, skew: 0, kurtosis: 3}))
            .toThrow(/finite/);
        expect(() => S.expectedMaxSharpe(0, 1)).toThrow(/whole number/);
        expect(() => S.expectedMaxSharpe(3, -1)).toThrow(/variance/);
        expect(() => S.deflatedSharpe({weekly, trials: 0, trialSharpes: []})).toThrow(/whole number/);
        expect(() => S.deflatedSharpe({weekly, trials: 2, trialSharpes: [NaN]})).toThrow(/finite/);
    });
});

describe('deflated Sharpe ratio: planted null and planted edge', () => {
    test('the best of 50 pure-noise strategies: DSR well below 0.95 in every one of 40 seeded worlds', () => {
        const values = [];
        let naive = 0;
        for (let world = 0; world < 40; world++) {
            const g = gauss(1000 + world);
            const series = Array.from({length: 50}, () => noise(g, 200));
            const sharpes = series.map(s => S.weeklyMoments(s).sharpe);
            const best = argmax(sharpes);
            const d = S.deflatedSharpe({weekly: series[best], trials: 50, trialSharpes: sharpes});
            values.push(d.value);
            const m = d.moments;
            if (S.probabilisticSharpe({sharpe: m.sharpe, benchmark: 0, weeks: 200, skew: m.skew,
                kurtosis: m.kurtosis}).value >= 0.95) naive++;
        }
        values.sort((a, b) => a - b);
        expect(values[values.length - 1]).toBeLessThan(0.95);
        expect(values[20]).toBeLessThan(0.75);
        // Without the deflation, the best of 50 looks significant in most worlds: the correction is doing the work
        expect(naive).toBeGreaterThan(20);
    });

    test('a real edge (weekly Sharpe 0.4) among 19 noise strategies passes', () => {
        const g = gauss(5);
        const series = Array.from({length: 20}, () => noise(g, 300));
        series[0] = noise(g, 300, 0.4);
        const sharpes = series.map(s => S.weeklyMoments(s).sharpe);
        const d = S.deflatedSharpe({weekly: series[0], trials: 20, trialSharpes: sharpes});
        expect(d.value).toBeGreaterThan(0.99);
        expect(d.passes).toBe(true);
        // Failed and abandoned trials count in N: 2,000 of them push the same strategy down
        const more = S.deflatedSharpe({weekly: series[0], trials: 2000, trialSharpes: sharpes});
        expect(more.value).toBeLessThan(d.value);
    });
});

describe('effective number of trials', () => {
    test('identical series count once; independent series count close to N; never above N', () => {
        const g = gauss(21);
        const one = noise(g, 200);
        expect(S.effectiveTrials([one, one.slice(), one.slice()], 3).value).toBeCloseTo(1, 10);
        const independent = Array.from({length: 5}, () => noise(g, 200));
        const e = S.effectiveTrials(independent, 5);
        expect(e.value).toBeGreaterThan(4.5);
        expect(e.value).toBeLessThanOrEqual(5);
        expect(e.pairs).toBe(10);
        expect(S.effectiveTrials([one], 1)).toMatchObject({value: null, pairs: 0});
    });
});

// ---------------------------------------------------------------------------------------------------------
/**
 * A slow, obviously correct CSCV: for each combination, concatenate the weeks of the chosen blocks, compute every
 * column's Sharpe ratio directly, select and rank. Used to check the fast implementation.
 */
function referencePbo(columns, s) {
    const t = columns[0].length;
    const len = Math.floor(t / s);
    const drop = t - len * s;
    const blocksOf = (col) => Array.from({length: s}, (_, b) => col.slice(drop + b * len, drop + (b + 1) * len));
    const blocked = columns.map(blocksOf);
    const sr = (xs) => {
        const m = xs.reduce((a, b) => a + b, 0) / xs.length;
        const v = xs.reduce((a, x) => a + (x - m) * (x - m), 0) / (xs.length - 1);
        return v > 1e-12 ? m / Math.sqrt(v) : (m > 0 ? Infinity : m < 0 ? -Infinity : 0);
    };
    const logits = [];
    for (const c of S.combinations(s, s / 2)) {
        const o = [...Array(s).keys()].filter(b => !c.includes(b));
        const is = blocked.map(bl => sr([].concat(...c.map(b => bl[b]))));
        const os = blocked.map(bl => sr([].concat(...o.map(b => bl[b]))));
        let best = 0;
        for (let j = 1; j < columns.length; j++) {
            if (is[j] > is[best] || (is[j] === is[best] && os[j] < os[best])) best = j;
        }
        const rank = 1 + os.filter(v => v < os[best]).length;
        const w = rank / (columns.length + 1);
        logits.push(Math.log(w / (1 - w)));
    }
    return logits;
}

describe('probability of backtest overfitting: known answers', () => {
    test('hand-worked: two parameter sets, S = 2, PBO = 1', () => {
        // A: block 0 = [1, 1, 1, 2] (mean 1.25, sd 0.5, SR 2.5), block 1 = [-1, -1, -1, -2] (SR -2.5)
        // B: both blocks [0, 1, 0, 1] (mean 0.5, sd 0.5774, SR 0.866)
        // In-sample block 0: A selected (2.5 > 0.866); out of sample A -2.5 < B 0.866: rank 1, w = 1/3,
        //   logit ln(0.5) = -0.693.
        // In-sample block 1: B selected (0.866 > -2.5); out of sample B 0.866 < A 2.5: rank 1, logit -0.693.
        const a = [1, 1, 1, 2, -1, -1, -1, -2];
        const b = [0, 1, 0, 1, 0, 1, 0, 1];
        const r = S.backtestOverfitting([a, b], {blocks: 2, minBlockWeeks: 4, detail: true});
        expect(r.status).toBe('ok');
        expect(r.value).toBe(1);
        r.logits.forEach(l => expect(l).toBeCloseTo(Math.log(0.5), 14));
        expect(r.detail.map(d => d.selected)).toEqual([0, 1]);
        expect(r.combinations).toBe(2);
        expect(r.enumerated).toBe(true);
    });

    test('hand-worked: the set that is best in every half is never overfit, PBO = 0', () => {
        // A beats B in each block, so whichever half is in-sample A is selected and ranks 2 of 2 out of sample:
        // w = 2/3, logit ln 2 = 0.693 > 0.
        const a = [2, 3, 2, 3, 2, 3, 2, 3];
        const b = [0, 1, 0, 1, 0, 1, 0, 1];
        const r = S.backtestOverfitting([a, b], {blocks: 2, minBlockWeeks: 4});
        expect(r.value).toBe(0);
        r.logits.forEach(l => expect(l).toBeCloseTo(Math.log(2), 14));
    });

    test('equals the slow reference implementation on random matrices, logit by logit', () => {
        for (const [seed, n, t, s] of [[1, 4, 40, 4], [2, 7, 66, 6], [3, 3, 83, 8], [4, 10, 100, 10]]) {
            const g = gauss(seed);
            const cols = Array.from({length: n}, () => noise(g, t, 0.05));
            const fast = S.backtestOverfitting(cols, {blocks: s, minBlockWeeks: 4});
            const slow = referencePbo(cols, s);
            expect(fast.logits).toHaveLength(slow.length);
            fast.logits.forEach((l, i) => expect(l).toBeCloseTo(slow[i], 9));
            expect(fast.weeks_dropped).toBe(t % s);
        }
    });

    test('the combination count is C(S, S/2), and every combination is used once', () => {
        expect(S.combinations(16, 8)).toHaveLength(12870);
        expect(S.combinations(4, 2)).toEqual([[0, 1], [0, 2], [0, 3], [1, 2], [1, 3], [2, 3]]);
    });
});

describe('probability of backtest overfitting: mutation checks', () => {
    test('the set selected is the best IN-sample, and it is ranked OUT of sample (not swapped)', () => {
        const g = gauss(31);
        const cols = Array.from({length: 6}, () => noise(g, 64));
        const r = S.backtestOverfitting(cols, {blocks: 4, minBlockWeeks: 4, detail: true});
        const sr = (col, blocks) => S.weeklyMoments([].concat(...blocks.map(b => col.slice(b * 16, b * 16 + 16))))
            .sharpe;
        for (const d of r.detail) {
            const is = cols.map(c => sr(c, d.in_sample));
            const os = cols.map(c => sr(c, d.out_of_sample));
            expect(d.selected).toBe(argmax(is));
            expect(d.rank).toBe(1 + os.filter(v => v < os[d.selected]).length);
        }
    });

    test('a tie in-sample selects the tied set that is worse out of sample, and a tie out of sample counts against it',
        () => {
            // A and B identical in block 0, A worse in block 1; C identical to A.
            const a = [1, 2, 1, 2, 0, 0, 1, 0];
            const b = [1, 2, 1, 2, 1, 1, 2, 1];
            const r = S.backtestOverfitting([b, a], {blocks: 2, minBlockWeeks: 4, detail: true});
            expect(r.detail[0].selected).toBe(1);   // in-sample block 0 tie: the worse out of sample (a) is chosen
            const tied = S.backtestOverfitting([a, a.slice()], {blocks: 2, minBlockWeeks: 4, detail: true});
            expect(tied.detail.every(d => d.rank === 1)).toBe(true);
            expect(tied.value).toBe(1);
        });
});

describe('probability of backtest overfitting: planted null and planted edge', () => {
    test('pure noise: PBO near one half (10 seeded worlds, 10 sets, 160 weeks)', () => {
        const values = [];
        for (let world = 0; world < 10; world++) {
            const g = gauss(100 + world);
            values.push(S.backtestOverfitting(Array.from({length: 10}, () => noise(g, 160))).value);
        }
        const mean = values.reduce((a, b) => a + b, 0) / values.length;
        expect(mean).toBeGreaterThan(0.4);
        expect(mean).toBeLessThan(0.6);
    });

    test('one real edge among noise: PBO near zero, and the logits sit above zero', () => {
        const g = gauss(7);
        const cols = Array.from({length: 10}, () => noise(g, 160));
        cols[3] = noise(g, 160, 0.5);
        const r = S.backtestOverfitting(cols);
        expect(r.value).toBeLessThan(0.05);
        expect(r.passes).toBe(true);
        const summary = S.summariseLogits(r.logits);
        expect(summary.median).toBeGreaterThan(0);
        expect(summary.at_or_below_zero).toBe(Math.round(r.value * r.combinations));
    });
});

describe('probability of backtest overfitting: block layout and cases that cannot be computed', () => {
    test('weeks that do not divide by S: the oldest are dropped and reported', () => {
        const g = gauss(8);
        const r = S.backtestOverfitting([noise(g, 70), noise(g, 70)], {blocks: 16});
        expect(r).toMatchObject({blocks: 16, block_weeks: 4, weeks: 70, weeks_used: 64, weeks_dropped: 6});
    });

    test('too many combinations: a seeded sample of distinct combinations, and a random source is required', () => {
        const g = gauss(9);
        const cols = [noise(g, 80), noise(g, 80), noise(g, 80)];
        expect(() => S.backtestOverfitting(cols, {blocks: 20, maxCombinations: 50})).toThrow(/random source/);
        const a = S.backtestOverfitting(cols, {blocks: 20, maxCombinations: 50, random: seededRandom(1)});
        const b = S.backtestOverfitting(cols, {blocks: 20, maxCombinations: 50, random: seededRandom(1)});
        expect(a).toMatchObject({enumerated: false, combinations: 50, combinations_possible: 184756});
        expect(a.logits).toEqual(b.logits);
    });

    test('a sample of most of the combinations still holds each combination once', () => {
        const g = gauss(10);
        const cols = [noise(g, 24), noise(g, 24)];
        const r = S.backtestOverfitting(cols, {blocks: 6, maxCombinations: 19, random: seededRandom(2), detail: true});
        expect(r.combinations).toBe(19);
        expect(new Set(r.detail.map(d => d.in_sample.join(','))).size).toBe(19);
    });

    test.each([
        ['too_few_parameter_sets', [[1, 2, 3]], {}],
        ['misaligned_weeks', [[1, 2, 3], [1, 2]], {}],
        ['too_few_weeks', [new Array(63).fill(0).map((_, i) => i % 3), new Array(63).fill(1)], {}],
    ])('%s', (reason, cols, opts) => {
        expect(S.backtestOverfitting(cols, opts)).toMatchObject({status: 'cannot_compute', reason, value: null});
    });

    test('bad input throws', () => {
        expect(() => S.backtestOverfitting([[1], [2]], {blocks: 3})).toThrow(/even/);
        expect(() => S.backtestOverfitting([[1], [2]], {blocks: 32})).toThrow(/even/);
        expect(() => S.backtestOverfitting([[1, NaN], [2, 2]])).toThrow(/finite/);
        expect(() => S.backtestOverfitting('x')).toThrow(/finite/);
    });

    test('a constant column has a signed infinite Sharpe ratio, so a riskless gain beats any noisy one', () => {
        const g = gauss(12);
        const r = S.backtestOverfitting([new Array(64).fill(0.1), noise(g, 64)], {blocks: 4});
        expect(r.value).toBe(0);
    });
});

// ---------------------------------------------------------------------------------------------------------
describe('stationary bootstrap', () => {
    test('mean block length is close to 1 / q', () => {
        const idx = S.stationaryIndices(200000, 1 / 5, seededRandom(3));
        let blocks = 1;
        for (let t = 1; t < idx.length; t++) if (idx[t] !== (idx[t - 1] + 1) % idx.length) blocks++;
        expect(idx.length / blocks).toBeGreaterThan(4.8);
        expect(idx.length / blocks).toBeLessThan(5.2);
    });

    test('block length 1 makes the variance the plain variance (divisor n): the kernel weights vanish', () => {
        const x = [1, 4, 2, 8, 5, 7];
        const m = 27 / 6;
        const g0 = x.reduce((a, v) => a + (v - m) * (v - m), 0) / 6;
        expect(S.bootstrapVariance(x, 1)).toBeCloseTo(g0, 14);
    });

    test('the kernel variance matches the variance of resampled means', () => {
        const g = gauss(13);
        const x = noise(g, 80);
        const q = 1 / 4;
        const r = seededRandom(14);
        const means = [];
        for (let b = 0; b < 20000; b++) {
            const idx = S.stationaryIndices(80, q, r);
            let s = 0;
            for (let t = 0; t < 80; t++) s += x[idx[t]];
            means.push(Math.sqrt(80) * s / 80);
        }
        const v = S.sampleVariance(means);
        expect(v / S.bootstrapVariance(x, q)).toBeGreaterThan(0.95);
        expect(v / S.bootstrapVariance(x, q)).toBeLessThan(1.05);
    });
});

describe('SPA test', () => {
    test('a planted edge is found among noise models, and p_lower <= p_consistent <= p_upper', () => {
        const g = gauss(9);
        const d = Array.from({length: 5}, () => noise(g, 120));
        d[2] = noise(g, 120, 0.5);
        const r = S.superiorPredictiveAbility({differentials: d, random: seededRandom(1)}, {reps: 999});
        expect(r.status).toBe('ok');
        expect(r.best_model).toBe(2);
        expect(r.p_consistent).toBeLessThan(0.01);
        expect(r.passes).toBe(true);
        expect(r.p_lower).toBeLessThanOrEqual(r.p_consistent);
        expect(r.p_consistent).toBeLessThanOrEqual(r.p_upper);
        expect(r.block_length).toBe(5);              // ceil(120^(1/3)) = ceil(4.93)
    });

    test('pure noise: rejects at about the nominal rate (200 seeded worlds, 5 models, 200 weeks)', () => {
        // Hansen's test studentises with a fixed variance estimate, so in short samples its size runs a little
        // above nominal: this file measured about 8% at 120-200 weeks and 6% at 340 weeks (400 worlds each). The
        // band allows for that and for Monte Carlo error (sd of a 5% rate over 200 worlds: 1.5 points).
        let rejected = 0;
        let pSum = 0;
        for (let world = 0; world < 200; world++) {
            const g = gauss(5000 + world);
            const d = Array.from({length: 5}, () => noise(g, 200));
            const r = S.superiorPredictiveAbility({differentials: d, random: seededRandom(world + 1)}, {reps: 199});
            if (r.p_consistent <= 0.05) rejected++;
            pSum += r.p_consistent;
        }
        expect(rejected / 200).toBeLessThan(0.11);
        expect(rejected / 200).toBeGreaterThan(0.01);
        expect(pSum / 200).toBeGreaterThan(0.35);
    });

    test('models far below the benchmark do not dilute a borderline one: consistent p below upper p', () => {
        const g = gauss(17);
        const d = [noise(g, 150, 0.15)];
        for (let k = 0; k < 20; k++) d.push(noise(g, 150, -1));
        const r = S.superiorPredictiveAbility({differentials: d, random: seededRandom(2)}, {reps: 999});
        expect(r.p_consistent).toBeLessThanOrEqual(r.p_upper);
        expect(r.p_lower).toBeLessThan(r.p_upper);
    });

    test('p falls as the edge grows', () => {
        const p = (mu) => {
            const g = gauss(23);
            const d = [noise(g, 150, mu), noise(g, 150), noise(g, 150)];
            return S.superiorPredictiveAbility({differentials: d, random: seededRandom(4)}, {reps: 499}).p_consistent;
        };
        const ps = [0, 0.05, 0.1].map(p);
        expect(ps[1]).toBeLessThan(ps[0]);
        expect(ps[2]).toBeLessThan(ps[1]);
    });

    test('the statistic grows with the square root of the sample length', () => {
        // A repeated pattern with mean 0.1: four times the weeks, twice the statistic, and a smaller p
        const pattern = [1.1, -0.9, 0.6, -0.4, 0.3, -0.2, 0.1, -0.1, 0.5, 0.1];
        const series = (n) => Array.from({length: n}, (_, i) => pattern[i % pattern.length]);
        const run = (n) => S.superiorPredictiveAbility({differentials: [series(n)], random: seededRandom(3)},
            {reps: 499, blockLength: 1});
        const short = run(120);
        const long = run(480);
        expect(long.statistic / short.statistic).toBeCloseTo(2, 10);
        expect(long.p_consistent).toBeLessThan(short.p_consistent);
    });

    test('mutation: a statistic that ignores the sign (two-sided) would reject a model that is clearly worse', () => {
        const g = gauss(29);
        const r = S.superiorPredictiveAbility({differentials: [noise(g, 150, -0.6)], random: seededRandom(1)},
            {reps: 499});
        expect(r.statistic).toBe(0);
        expect(r.p_consistent).toBe(1);
    });

    test('ties count against the model; the p-value is never 0', () => {
        const g = gauss(37);
        const r = S.superiorPredictiveAbility({differentials: [noise(g, 120, 3)], random: seededRandom(1)},
            {reps: 99});
        expect(r.p_consistent).toBe(1 / 100);
    });

    test.each([
        ['misaligned_weeks', [[1, 2, 3], [1, 2]]],
        ['too_few_weeks', [noise(gauss(1), 103)]],
        ['zero_differential_variance', [new Array(120).fill(0.2)]],
    ])('%s', (reason, d) => {
        expect(S.superiorPredictiveAbility({differentials: d, random: seededRandom(1)}))
            .toMatchObject({status: 'cannot_compute', reason, value: null});
    });

    test('a constant model is dropped and named; bad input throws', () => {
        const g = gauss(41);
        const r = S.superiorPredictiveAbility({differentials: [new Array(120).fill(0), noise(g, 120)],
            random: seededRandom(1)}, {reps: 99});
        expect(r.dropped).toEqual([0]);
        expect(r.models_used).toBe(1);
        expect(() => S.superiorPredictiveAbility({differentials: [[1]]})).toThrow(/random source/);
        expect(() => S.superiorPredictiveAbility({differentials: [], random: seededRandom(1)})).toThrow(/at least/);
        expect(() => S.superiorPredictiveAbility({differentials: [[1]], random: seededRandom(1)}, {reps: 0}))
            .toThrow(/reps/);
        expect(() => S.superiorPredictiveAbility({differentials: [noise(g, 120)], random: seededRandom(1)},
            {blockLength: 0})).toThrow(/blockLength/);
    });

    test('determinism: the same seed gives the same p-values, another seed different ones', () => {
        const g = gauss(43);
        const d = [noise(g, 120, 0.1), noise(g, 120)];
        const run = (seed) => S.superiorPredictiveAbility({differentials: d, random: seededRandom(seed)}, {reps: 199});
        expect(run(5)).toEqual(run(5));
        expect(run(6).p_upper).not.toBe(run(5).p_upper);
        expect(run(6).statistic).toBe(run(5).statistic);
    });
});

// ---------------------------------------------------------------------------------------------------------
describe('from the ledger table to the statistics', () => {
    const WEEKS = 120;
    let rowCount = 0;

    function row(family, values, extra = {}) {
        rowCount++;
        return Object.assign({trial_id: `tr_${String(rowCount).padStart(16, '0')}`, family, status: 'finished',
            repeat_of: null, run_id: `run-${rowCount}`, ledger_sha256: `l${rowCount}`, param_hash: `p${rowCount}`,
            n_trades: 50, sharpe_per_trade: 0.01,
            weekly_r: values ? {week_start: '2020-01-06', values} : null}, extra);
    }

    function counts(rows) {
        const tally = (rs) => ({started: rs.length, finished: rs.filter(r => r.status === 'finished').length,
            failed: rs.filter(r => r.status === 'failed').length,
            abandoned: rs.filter(r => r.status === 'abandoned').length,
            repeats: rs.filter(r => r.repeat_of).length, new_trials: rs.filter(r => !r.repeat_of).length});
        const families = {};
        for (const f of new Set(rows.map(r => r.family))) families[f] = tally(rows.filter(r => r.family === f));
        return {overall: tally(rows), families};
    }

    test('N counts failed and abandoned trials; the dispersion uses only finished ones; the basis is weekly', () => {
        const g = gauss(51);
        const rows = [
            row('fam', noise(g, WEEKS, 0.3)),
            row('fam', noise(g, WEEKS)),
            row('fam', noise(g, WEEKS)),
            row('fam', null, {status: 'failed', n_trades: null}),
            row('fam', null, {status: 'abandoned', n_trades: null}),
        ];
        rows[0].sharpe_per_trade = 9;                       // a per-trade figure that must not be used
        const out = S.ledgerStatistics(rows, counts(rows));
        const f = out.families.fam;
        expect(out.trials.n).toBe(5);
        expect(out.trials.with_sharpe).toBe(3);
        expect(f.dsr.trials).toBe(5);
        expect(f.dsr.finished_trials).toBe(3);
        const weekly = S.weeklyMoments(rows[0].weekly_r.values).sharpe;
        expect(f.candidate.weekly_sharpe).toBe(weekly);
        const direct = S.deflatedSharpe({weekly: rows[0].weekly_r.values, trials: 5,
            trialSharpes: rows.slice(0, 3).map(r => S.weeklyMoments(r.weekly_r.values).sharpe)});
        expect(f.dsr.value).toBe(direct.value);
        // Counting only finished trials (N = 3) would give a higher, wrong value
        const finishedOnly = S.deflatedSharpe({weekly: rows[0].weekly_r.values, trials: 3,
            trialSharpes: rows.slice(0, 3).map(r => S.weeklyMoments(r.weekly_r.values).sharpe)});
        expect(finishedOnly.value).toBeGreaterThan(f.dsr.value);
    });

    test('a repeat is not a new trial and is not in the dispersion', () => {
        const g = gauss(52);
        const a = row('fam', noise(g, WEEKS, 0.2));
        const rows = [a, row('fam', noise(g, WEEKS)), row('fam', a.weekly_r.values, {repeat_of: a.trial_id})];
        const out = S.ledgerStatistics(rows, counts(rows));
        expect(out.trials.n).toBe(2);
        expect(out.families.fam.dsr.finished_trials).toBe(2);
    });

    test('PBO takes one column per parameter set, its first finished trial', () => {
        const g = gauss(53);
        const rows = [];
        for (let k = 0; k < 4; k++) rows.push(row('fam', noise(g, WEEKS), {param_hash: `set${k}`}));
        rows.push(row('fam', noise(g, WEEKS, 5), {param_hash: 'set0'}));     // a later trial of set0: not used
        const out = S.ledgerStatistics(rows, counts(rows));
        expect(out.families.fam.pbo.parameter_sets).toBe(4);
        const direct = S.backtestOverfitting(rows.slice(0, 4).map(r => r.weekly_r.values));
        expect(out.families.fam.pbo.value).toBe(direct.value);
        expect(out.families.fam.pbo.logits).toBeUndefined();
        expect(out.families.fam.pbo.logit_summary.count).toBe(direct.combinations);
    });

    test('SPA uses the random-entry weekly series of each parameter set, and names what is missing', () => {
        const g = gauss(54);
        const rows = [row('fam', noise(g, WEEKS, 0.5), {param_hash: 'a'}), row('fam', noise(g, WEEKS),
            {param_hash: 'b'})];
        const missing = S.ledgerStatistics(rows, counts(rows));
        expect(missing.families.fam.spa).toMatchObject({status: 'cannot_compute',
            reason: 'random_entry_series_missing'});
        const bench = {week_start: '2020-01-06', values: noise(g, WEEKS, -0.05, 0.1)};
        const out = S.ledgerStatistics(rows, counts(rows), {benchmarkFor: () => bench, reps: 499});
        expect(out.families.fam.spa.status).toBe('ok');
        expect(out.families.fam.spa.model_runs).toEqual([rows[0].run_id, rows[1].run_id]);
        const direct = S.superiorPredictiveAbility({differentials: rows.map(r => r.weekly_r.values.map((v, i) =>
            v - bench.values[i])), random: seededRandom(1)}, {reps: 499});
        expect(out.families.fam.spa.p_consistent).toBe(direct.p_consistent);
        const shifted = S.ledgerStatistics(rows, counts(rows), {benchmarkFor: () => ({week_start: '2020-01-13',
            values: bench.values})});
        expect(shifted.families.fam.spa.reason).toBe('misaligned_weeks');
    });

    test('a family whose runs have no R trades (a benchmark) is named, not scored', () => {
        const rows = [row('bench', new Array(WEEKS).fill(0), {n_trades: 0}),
            row('bench', new Array(WEEKS).fill(0), {n_trades: 0})];
        const f = S.ledgerStatistics(rows, counts(rows)).families.bench;
        for (const k of ['dsr', 'pbo', 'spa']) expect(f[k]).toMatchObject({status: 'cannot_compute',
            reason: 'no_r_trades'});
    });

    test('other families that cannot be scored are named', () => {
        const g = gauss(55);
        const rows = [row('failed-only', null, {status: 'failed'}),
            row('flat', new Array(WEEKS).fill(0.1)),
            row('ok', noise(g, WEEKS)), row('ok', noise(g, WEEKS))];
        const fams = S.ledgerStatistics(rows, counts(rows)).families;
        expect(fams['failed-only'].dsr.reason).toBe('no_finished_trials');
        expect(fams.flat.dsr.reason).toBe('no_weekly_series');
    });

    test('parameter sets over different weeks cannot be cross-validated', () => {
        const g = gauss(56);
        const rows = [row('fam', noise(g, WEEKS)), row('fam', noise(g, WEEKS - 1))];
        const out = S.ledgerStatistics(rows, counts(rows));
        expect(out.families.fam.pbo.reason).toBe('misaligned_weeks');
        expect(out.effective_trials.value).toBeNull();
        expect(out.families.fam.spa.reason).toBe('random_entry_series_missing');
        const both = S.ledgerStatistics(rows, counts(rows), {benchmarkFor: (r) => r.weekly_r});
        expect(both.families.fam.spa.reason).toBe('misaligned_weeks');
    });

    test('determinism: same seed same result; another seed changes only the resampled SPA', () => {
        const g = gauss(57);
        const rows = Array.from({length: 4}, () => row('fam', noise(g, WEEKS, 0.1)));
        const bench = {week_start: '2020-01-06', values: new Array(WEEKS).fill(0).map((_, i) => (i % 2 ? 0.1 : -0.1))};
        const run = (seed) => S.ledgerStatistics(rows, counts(rows), {benchmarkFor: () => bench, seed, reps: 199});
        expect(run(1)).toEqual(run(1));
        const a = run(1).families.fam;
        const b = run(2).families.fam;
        expect(b.dsr).toEqual(a.dsr);
        expect(b.pbo).toEqual(a.pbo);
        expect(b.spa.p_upper).not.toBe(a.spa.p_upper);
    });
});

describe('P3 weekly return bases', () => {
    const weeks = 120;
    const alternating = (a, b) => Array.from({length: weeks}, (_, i) => i % 2 ? b : a);
    const row = (id, family, values, equity = false) => ({
        trial_id: id, run_id: id, param_hash: id, family, status: 'finished', n_trades: equity ? 0 : 10,
        [equity ? 'weekly_equity_return' : 'weekly_r']: values && {
            week_start: '2020-01-06', values, ...(equity ? {basis: 'btc_equity'} : {}),
        },
    });
    const counts = (n) => ({overall: {new_trials: n}, families: {}});
    const btc = [
        row('btc-1', 'tsmom', alternating(0.01, 0.03), true),
        row('btc-2', 'hold', alternating(-0.01, 0.01), true),
    ];
    const r = [row('r-1', 'zones', alternating(9, 11)), row('r-2', 'zones', alternating(-11, -9))];

    test('B1 uses only Sharpes on the candidate basis and counts old and other-basis rows in N', () => {
        const old = row('old', 'tsmom', null, true);
        old.weekly_r = {week_start: '2020-01-06', values: alternating(0, 0)};
        const out = S.ledgerStatistics([...btc, ...r, old], counts(5), {reps: 99});
        // Sample SD of two equally frequent values one unit either side of their mean is sqrt(120/119).
        // BTC Sharpes are 2*sqrt(119/120) and 0. R Sharpes are +/-10*sqrt(119/120).
        expect(out.families.tsmom.dsr).toMatchObject({status: 'ok', trials: 5, finished_trials: 2});
        expect(out.families.tsmom.dsr.variance).toBeCloseTo(2 * 119 / 120, 12);
        expect(out.families.zones.dsr).toMatchObject({status: 'ok', trials: 5, finished_trials: 2});
        expect(out.families.zones.dsr.variance).toBeCloseTo(200 * 119 / 120, 12);
    });

    test('other-basis Sharpe ratios cannot affect V or the DSR when N is fixed', () => {
        const before = S.ledgerStatistics(btc, counts(4), {reps: 99});
        const after = S.ledgerStatistics([...btc, ...r], counts(4), {reps: 99});
        expect(after.families.tsmom.dsr).toEqual(before.families.tsmom.dsr);
    });

    test('B3 tests BTC equity returns against zero even when a benchmark reader is supplied', () => {
        const benchmarkFor = jest.fn();
        const {spa} = S.ledgerStatistics(btc, counts(2), {benchmarkFor, reps: 99}).families.tsmom;
        expect(benchmarkFor).not.toHaveBeenCalled();
        expect(spa).toMatchObject({status: 'ok', benchmark: 'zero', p_consistent: 0.01});
    });

    test('the candidate parameter-set count floors N, even for sets without a weekly series', () => {
        const rows = [...btc, row('older', 'tsmom', null, true), row('another', 'tsmom', null, true)];
        expect(S.ledgerStatistics(rows, counts(2), {reps: 99}).families.tsmom.dsr.trials).toBe(3);
    });

    test('equity model weeks must align for B3', () => {
        const later = {...btc[1], family: 'tsmom',
            weekly_equity_return: {...btc[1].weekly_equity_return, week_start: '2020-01-13'}};
        const {spa} = S.ledgerStatistics([btc[0], later], counts(2)).families.tsmom;
        expect(spa).toMatchObject({status: 'cannot_compute', reason: 'misaligned_weeks', benchmark: 'zero'});
    });

    test('a row cannot declare both actual R and equity returns or an unknown basis', () => {
        expect(() => S.ledgerStatistics([{...r[0], weekly_equity_return: btc[0].weekly_equity_return}], counts(1)))
            .toThrow(expect.objectContaining({code: 'MIXED_WEEKLY_BASES'}));
        const bad = {...btc[0], weekly_equity_return: {...btc[0].weekly_equity_return, basis: 'unknown'}};
        expect(() => S.ledgerStatistics([bad], counts(1)))
            .toThrow(expect.objectContaining({code: 'BAD_WEEKLY_EQUITY'}));
    });

    test('a family with R and equity models cannot form one pool', () => {
        expect(() => S.ledgerStatistics([r[0], {...btc[0], family: 'zones'}], counts(2)))
            .toThrow(/mixed weekly return bases/i);
    });
});
