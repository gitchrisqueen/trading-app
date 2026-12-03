/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The risk-based bar of the go/no-go pre-registration (issue #194; docs/go-no-go/preregistration.md, sections 4C and
 * 4D): C1 to C4, the carry judged series, the joined series with flat folds, D1, and the halt record of a log. Every
 * expected number is worked out by hand in the comments beside it, from the formulas of the document, not by calling
 * the code under test. Several tests pin a common mistake (population variance, rho instead of rho squared, an
 * annual Sharpe ratio in D1, arithmetic instead of log returns in C3) by showing the wrong formula gives another
 * number.
 */

const RB = require('../src/backtest/riskbar');

const DAY = 24 * 3600 * 1000;
const H8 = 8 * 3600 * 1000;
const T0 = Date.UTC(2024, 0, 1, 8);                  // a Deribit daily boundary (08:00 UTC)

/** A series of daily returns starting at T0, one a day. */
function series(rs, from = T0) {
    return {from_ms: from, to_ms: from + rs.length * DAY, returns: rs.map((r, i) => ({time: from + (i + 1) * DAY, r}))};
}

const byId = (list, id) => list.find(c => c.id === id);

// ---------------------------------------------------------------------------------------------------------
// C1
// ---------------------------------------------------------------------------------------------------------

describe('C1: Sharpe ratio minus 1.96 standard errors, annualised with sqrt(365)', () => {
    // r = 0.02, -0.01, 0.03, 0.01 (n = 4)
    //   mean = 0.05 / 4 = 0.0125
    //   deviations 0.0075, -0.0225, 0.0175, -0.0025; squares sum to 0.000875
    //   sample sd = sqrt(0.000875 / 3) = 0.0170782513; daily SR = 0.0125 / 0.0170782513 = 0.7319250547
    //   population m2 = 0.000875 / 4 = 0.00021875
    //   m3 = (0.0075^3 - 0.0225^3 + 0.0175^3 - 0.0025^3) / 4 = -5.625e-6 / 4 = -1.40625e-6
    //   skew = m3 / m2^1.5 = -0.4346507596
    //   m4 = (0.0075^4 + 0.0225^4 + 0.0175^4 + 0.0025^4) / 4 = 3.5328125e-7 / 4 = 8.83203125e-8
    //   kurtosis = m4 / m2^2 = 1.8457142857
    //   var(SR) = (1 + SR^2/2 - skew SR + (kurtosis - 3)/4 SR^2) / n
    //   SR annual = 0.7319250547 x sqrt(365) = 13.9834085360; SE = sqrt(var) x sqrt(365) = 11.4286912723
    //   C1 = 13.9834085360 - 1.96 x 11.4286912723 = -8.4168263577  -> fails
    const s = series([0.02, -0.01, 0.03, 0.01]);

    test('a short series with a large error: hand-computed value, and it fails', () => {
        const c1 = RB.criterionC1(s);
        expect(c1.inputs.sharpe).toBeCloseTo(13.9834085360, 8);
        expect(c1.inputs.standard_error).toBeCloseTo(11.4286912723, 8);
        expect(c1.inputs.skew).toBeCloseTo(-0.4346507596, 9);
        expect(c1.inputs.kurtosis).toBeCloseTo(1.8457142857, 9);
        expect(c1.value).toBeCloseTo(-8.4168263577, 8);
        expect(c1.pass).toBe(false);
        expect(c1.threshold).toBe('above 0');
    });

    // r = 0.02, 0.01 repeated 20 times (n = 40)
    //   mean 0.015; every deviation is +-0.005, so m2 = 0.000025, skew 0, kurtosis 1
    //   sample sd = sqrt(0.000025 x 40 / 39) = 0.0050636968; daily SR = 0.015 / that = 2.9622626
    //   var(SR) = (1 + SR^2/2 - 0 + (1 - 3)/4 SR^2) / 40 = 1 / 40 exactly: the SR^2 terms cancel
    //   SE annual = sqrt(1/40) x sqrt(365) = sqrt(9.125) = 3.0207615
    //   C1 = 2.9622626 x sqrt(365) - 1.96 x 3.0207615 = 56.5939 - 5.9207 = 50.6732  -> passes
    const steady = series(Array.from({length: 40}, (_, i) => (i % 2 === 0 ? 0.02 : 0.01)));
    const srDaily = 0.015 / Math.sqrt(0.000025 * 40 / 39);
    const se = Math.sqrt(1 / 40) * Math.sqrt(365);

    test('a steady series passes, with the standard error of a two-point distribution', () => {
        const c1 = RB.criterionC1(steady);
        expect(se).toBeCloseTo(3.0207615, 6);
        expect(c1.inputs.standard_error).toBeCloseTo(se, 9);
        expect(c1.value).toBeCloseTo(srDaily * Math.sqrt(365) - 1.96 * se, 9);
        expect(c1.value).toBeCloseTo(50.6732, 3);
        expect(c1.pass).toBe(true);
    });

    test('mistake: the sample standard deviation (n - 1), not the population one', () => {
        // With the population sd (0.005) the daily SR would be 3 exactly; the sample sd gives 2.9622626
        const c1 = RB.criterionC1(steady);
        expect(c1.inputs.sharpe / Math.sqrt(365)).toBeCloseTo(2.9622626, 6);
        expect(Math.abs(c1.inputs.sharpe / Math.sqrt(365) - 3)).toBeGreaterThan(0.03);
    });

    test('mistake: annualised with sqrt(365), not sqrt(252) and not left daily', () => {
        const c1 = RB.criterionC1(steady);
        expect(c1.inputs.sharpe).toBeCloseTo(srDaily * Math.sqrt(365), 9);
        expect(c1.inputs.annualisation).toBe('sqrt(365)');
        expect(c1.inputs.z).toBe(1.96);
    });

    test('an all-zero series (a carry run that is never short): C1 is not defined and fails', () => {
        const c1 = RB.criterionC1(series(new Array(30).fill(0)));
        expect(c1).toMatchObject({id: 'C1', value: null, pass: false});
        expect(c1.reason).toBe('not defined: daily returns have no variance');
    });

    test('fewer than 3 daily returns: not defined, fails', () => {
        const c1 = RB.criterionC1(series([0.01, 0.02]));
        expect(c1).toMatchObject({value: null, pass: false, reason: 'not defined: fewer than 3 daily returns'});
    });
});

// ---------------------------------------------------------------------------------------------------------
// C2
// ---------------------------------------------------------------------------------------------------------

describe('C2: maximum drawdown of the compounded daily equity at most 20%, and no halt', () => {
    const noHalt = {applies: true, halts: [], training_halts: [], reason: null};

    test('a drawdown just over 20% fails', () => {
        // equity 1, 1.1, 0.88, 0.924, 0.8778; peak 1.1; worst 1 - 0.8778 / 1.1 = 0.202
        const c2 = RB.criterionC2(series([0.1, -0.2, 0.05, -0.05]), noHalt);
        expect(c2.value).toBeCloseTo(0.202, 12);
        expect(c2.pass).toBe(false);
        expect(c2.reason).toMatch(/above 0.2/);
    });

    test('a drawdown of 15% passes', () => {
        // equity 1, 1.1, 0.935, 0.98175; peak 1.1; worst 1 - 0.935 / 1.1 = 0.15
        const c2 = RB.criterionC2(series([0.1, -0.15, 0.05]), noHalt);
        expect(c2.value).toBeCloseTo(0.15, 12);
        expect(c2.pass).toBe(true);
    });

    test('the drawdown compounds the returns (not a sum): two -11% days are 20.79%, not 22%', () => {
        // 1 x 0.89 x 0.89 = 0.7921: drawdown 0.2079 (fails); a sum of returns would read 0.22
        const c2 = RB.criterionC2(series([-0.11, -0.11, 0.0]), noHalt);
        expect(c2.value).toBeCloseTo(0.2079, 12);
    });

    test('a halted run fails whatever its drawdown, naming the limit', () => {
        const halted = {applies: true, halts: [{limit: 'drawdown', fold: 3, role: 'test'}], training_halts: []};
        const c2 = RB.criterionC2(series([0.01, 0.0, 0.01]), halted);
        expect(c2).toMatchObject({pass: false, reason: 'halted by drawdown', value: 0});
    });

    test('a missing halt record fails closed', () => {
        expect(RB.criterionC2(series([0.01, 0.0, 0.01]), null)).toMatchObject({pass: false,
            reason: 'not computable: the halt record is missing (no log was read)'});
        expect(RB.criterionC2(series([0.01, 0.0, 0.01]), {halts: null, reason: 'x'}).reason)
            .toBe('not computable: the halt record is missing (x)');
    });
});

// ---------------------------------------------------------------------------------------------------------
// C3
// ---------------------------------------------------------------------------------------------------------

describe('C3: the yearly log-return concentration rule', () => {
    const at = (iso, r) => ({time: Date.parse(iso), r});

    test('a year holding more than half the log return fails (mistake: arithmetic returns would pass it)', () => {
        // 2024: +0.30                    -> L_2024 = ln 1.3 = 0.262364
        // 2025: +0.50, -0.20             -> L_2025 = ln 1.5 + ln 0.8 = 0.405465 - 0.223144 = 0.182322
        // L = 0.444686; 2024's share = 0.262364 / 0.444686 = 0.590 > 0.5 -> fails
        // In arithmetic returns 2024 holds 0.30 of 0.60 = exactly 0.5, which is not above 0.5 and would pass
        const s = {from_ms: Date.parse('2024-06-01T08:00Z'), to_ms: Date.parse('2025-06-03T08:00Z'), returns: [
            at('2024-06-02T08:00Z', 0.30), at('2025-06-02T08:00Z', 0.50), at('2025-06-03T08:00Z', -0.20)]};
        const c3 = RB.criterionC3(s);
        expect(c3.inputs.total_log_return).toBeCloseTo(Math.log(1.3) + Math.log(1.5) + Math.log(0.8), 12);
        expect(c3.inputs.by_year.map(y => y.year)).toEqual([2024, 2025]);
        expect(c3.value).toBeCloseTo(Math.log(1.3) / (Math.log(1.3) + Math.log(1.2)), 12);
        expect(c3.value).toBeCloseTo(0.590, 3);
        expect(c3.pass).toBe(false);
        expect(c3.reason).toBe('year 2024 holds more than half of L');
    });

    test('spread over two years: passes', () => {
        // 2024: ln 1.1; 2025: ln 1.1 -> each share 0.5, not above 0.5
        const s = {from_ms: Date.parse('2024-06-01T08:00Z'), to_ms: Date.parse('2025-06-02T08:00Z'), returns: [
            at('2024-06-02T08:00Z', 0.1), at('2025-06-02T08:00Z', 0.1)]};
        const c3 = RB.criterionC3(s);
        expect(c3.value).toBeCloseTo(0.5, 12);
        expect(c3.pass).toBe(true);
    });

    test('the largest year is reported, wherever it falls', () => {
        // L_2024 = ln 1.1, L_2025 = ln 1.1, L_2026 = ln 1.2; L = 0.5729; 2026 holds 0.1823 / 0.5729 = 0.318
        const s = {from_ms: Date.parse('2024-06-01T08:00Z'), to_ms: Date.parse('2026-06-02T08:00Z'), returns: [
            at('2024-06-02T08:00Z', 0.1), at('2025-06-02T08:00Z', 0.1), at('2026-06-02T08:00Z', 0.2)]};
        const c3 = RB.criterionC3(s);
        expect(c3.value).toBeCloseTo(Math.log(1.2) / (2 * Math.log(1.1) + Math.log(1.2)), 12);
        expect(c3.pass).toBe(true);
    });

    test('L at or below 0 fails', () => {
        // ln 1.1 + ln 0.9 = ln 0.99 < 0
        const c3 = RB.criterionC3(series([0.1, -0.1]));
        expect(c3.value).toBeCloseTo(Math.log(0.99), 12);
        expect(c3).toMatchObject({pass: false});
        expect(c3.reason).toMatch(/is not above 0/);
    });

    test('a return belongs to the UTC year of the point that ends it', () => {
        // ends 2025-01-01T00:00Z exactly: time - 1 ms is in 2024; ends 2025-01-01T08:00Z: in 2025
        const s = {from_ms: Date.parse('2024-12-31T00:00Z'), to_ms: Date.parse('2025-01-01T08:00Z'), returns: [
            at('2025-01-01T00:00Z', 0.1), at('2025-01-01T08:00Z', 0.1)]};
        expect(RB.criterionC3(s).inputs.by_year.map(y => y.year)).toEqual([2024, 2025]);
    });

    test('a -100% return or no return: not defined, fails', () => {
        expect(RB.criterionC3(series([0.1, -1, 0.1])).reason).toMatch(/^not defined: a daily return of -100%/);
        expect(RB.criterionC3(series([])).reason).toBe('not defined: there is no daily return');
    });
});

// ---------------------------------------------------------------------------------------------------------
// C4
// ---------------------------------------------------------------------------------------------------------

describe('C4: C1\'s value on the doubled-cost run, at or above 0', () => {
    test('it is C1 of the doubled-cost series, and the threshold includes 0', () => {
        const doubled = series(Array.from({length: 40}, (_, i) => (i % 2 === 0 ? 0.02 : 0.01)));
        const c4 = RB.criterionC4(doubled);
        expect(c4.value).toBeCloseTo(RB.criterionC1(doubled).value, 12);
        expect(c4).toMatchObject({pass: true, threshold: 'at or above 0'});
    });

    test('a negative C1 on the doubled-cost run fails', () => {
        const c4 = RB.criterionC4(series([0.02, -0.01, 0.03, 0.01]));
        expect(c4.value).toBeCloseTo(-8.4168263577, 8);
        expect(c4.pass).toBe(false);
    });

    test('no doubled-cost result: fails by name', () => {
        expect(RB.criterionC4(null, 'no doubled-cost result (issue #173) in x')).toMatchObject({value: null,
            pass: false, reason: 'not computable: no doubled-cost result (issue #173) in x'});
        expect(RB.criterionC4(null).reason).toBe('not computable: no doubled-cost result');
    });

    test('an undefined C1 on the doubled-cost run fails', () => {
        expect(RB.criterionC4(series([0, 0, 0, 0])).reason)
            .toBe('C1 on the doubled-cost run is not defined: daily returns have no variance');
    });
});

// ---------------------------------------------------------------------------------------------------------
// D1
// ---------------------------------------------------------------------------------------------------------

describe('D1: Jobson and Korkie with Memmel\'s correction, on daily Sharpe ratios', () => {
    // strategy s = 0.02, -0.01, 0.03, 0.01: daily SR_s = 0.7319250547 (C1 block above)
    // hold     b = 0.01, 0.00, 0.02, -0.01: mean 0.005, deviations 0.005, -0.005, 0.015, -0.015, squares sum 0.0005,
    //   sample sd sqrt(0.0005 / 3) = 0.0129099445; daily SR_b = 0.005 / 0.0129099445 = 0.3872983346
    // rho = sum(ds x db) / sqrt(0.000875 x 0.0005)
    //     = (0.0075 x 0.005 + 0.0225 x 0.005 + 0.0175 x 0.015 + 0.0025 x 0.015) / 0.000661438
    //     = (0.0000375 + 0.0001125 + 0.0002625 + 0.0000375) / 0.000661438 = 0.00045 / 0.000661438 = 0.6803360514
    // var = (2 - 2 rho + (SR_s^2 + SR_b^2 - 2 SR_s SR_b rho^2) / 2) / 4
    // D1 = (0.7319250547 - 0.3872983346) - 1.96 sqrt(var) = -0.5594079413  -> fails
    const s = series([0.02, -0.01, 0.03, 0.01]);
    const b = series([0.01, 0.0, 0.02, -0.01]);
    const srS = 0.7319250547;
    const srB = 0.3872983346;
    const rho = 0.6803360514;

    test('hand-computed value, inputs and a fail', () => {
        const d1 = RB.criterionD1(s, b);
        expect(d1.inputs.sr_strategy_daily).toBeCloseTo(srS, 9);
        expect(d1.inputs.sr_hold_daily).toBeCloseTo(srB, 9);
        expect(d1.inputs.rho).toBeCloseTo(rho, 9);
        expect(d1.inputs.T).toBe(4);
        expect(d1.value).toBeCloseTo(-0.5594079413, 8);
        expect(d1.pass).toBe(false);
    });

    test('mistake: rho squared in the last term (Memmel), not rho', () => {
        // With rho in place of rho^2 the value would be -0.5260457283
        const wrong = (srS - srB) -
            1.96 * Math.sqrt((2 - 2 * rho + (srS ** 2 + srB ** 2 - 2 * srS * srB * rho) / 2) / 4);
        expect(wrong).toBeCloseTo(-0.5260457283, 8);
        expect(Math.abs(RB.criterionD1(s, b).value - wrong)).toBeGreaterThan(0.03);
    });

    test('mistake: daily Sharpe ratios, not annualised ones', () => {
        // The same two 4-day patterns repeated 5 times (T = 20):
        //   s: squares of deviations sum 5 x 0.000875 = 0.004375; sd = sqrt(0.004375 / 19) = 0.0151744;
        //      SR_s = 0.0125 / 0.0151744 = 0.8237545
        //   b: squares sum 5 x 0.0005 = 0.0025; sd = sqrt(0.0025 / 19) = 0.0114708;
        //      SR_b = 0.005 / 0.0114708 = 0.4358899
        //   rho is unchanged by the repetition: 0.6803361
        //   D1 = 0.3878646 - 1.96 sqrt((2 - 2 rho + (SR_s^2 + SR_b^2 - 2 SR_s SR_b rho^2) / 2) / 20)
        //      = -0.0296240: fails
        // With annualised Sharpe ratios the 2 - 2 rho term shrinks by 365 relative to the rest, and the same
        // formula gives +0.160 x sqrt(365) > 0: a wrong pass.
        const s20 = series([].concat(...new Array(5).fill([0.02, -0.01, 0.03, 0.01])));
        const b20 = series([].concat(...new Array(5).fill([0.01, 0.0, 0.02, -0.01])));
        const d1 = RB.criterionD1(s20, b20);
        expect(d1.inputs.sr_strategy_daily).toBeCloseTo(0.8237545, 6);
        expect(d1.inputs.sr_hold_daily).toBeCloseTo(0.4358899, 6);
        expect(d1.value).toBeCloseTo(-0.0296240, 6);
        expect(d1.pass).toBe(false);
        const a = Math.sqrt(365);
        const [x, y, r] = [d1.inputs.sr_strategy_daily * a, d1.inputs.sr_hold_daily * a, d1.inputs.rho];
        expect((x - y) - 1.96 * Math.sqrt((2 - 2 * r + (x * x + y * y - 2 * x * y * r * r) / 2) / 20))
            .toBeGreaterThan(0);
        expect(d1.inputs.basis).toBe('daily (not annualised)');
    });

    test('a strategy well above the hold over 40 days passes', () => {
        // s alternates 0.02, 0.01; b alternates 0.01, 0.00: same deviations (+-0.005), so rho = 1,
        // SR_s = 2.9622626, SR_b = 0.005 / 0.0050637 = 0.9874209; var = (0 + (SR_s - SR_b)^2 / 2) / 40
        // D1 = 1.9748418 - 1.96 x 1.9748418 / sqrt(80) = 1.9748418 x (1 - 0.2191347) = 1.5420
        const s40 = series(Array.from({length: 40}, (_, i) => (i % 2 === 0 ? 0.02 : 0.01)));
        const b40 = series(Array.from({length: 40}, (_, i) => (i % 2 === 0 ? 0.01 : 0.0)));
        const d1 = RB.criterionD1(s40, b40);
        expect(d1.inputs.rho).toBeCloseTo(1, 12);
        const diff = (0.015 - 0.005) / Math.sqrt(0.000025 * 40 / 39);
        expect(d1.value).toBeCloseTo(diff - 1.96 * diff / Math.sqrt(80), 9);
        expect(d1.pass).toBe(true);
    });

    test('fails closed: no hold series, other daily points, or an undefined Sharpe ratio', () => {
        expect(RB.criterionD1(s, null, 'no bars').reason).toBe('not computable: no bars');
        expect(RB.criterionD1(s, null).reason).toBe('not computable: no perpetual_long series');
        expect(RB.criterionD1(s, series([0.01, 0, 0.02])).reason).toMatch(/not at the strategy's daily points/);
        expect(RB.criterionD1(s, series([0.01, 0, 0.02, 0], T0 + DAY)).pass).toBe(false);
        expect(RB.criterionD1(series([0, 0, 0, 0]), b).reason).toMatch(/^not defined: the strategy's/);
        expect(RB.criterionD1(s, series([0, 0, 0, 0])).reason).toMatch(/^not defined: the perpetual_long's/);
    });

    test('correlation is null without variance', () => {
        expect(RB.correlation([1, 1, 1], [1, 2, 3])).toBeNull();
    });
});

// ---------------------------------------------------------------------------------------------------------
// Series
// ---------------------------------------------------------------------------------------------------------

describe('the daily series', () => {
    test('daily returns of an equity series, -100% after equity reached 0', () => {
        const pts = [{time: 0, equity: 1}, {time: 1, equity: 1.1}, {time: 2, equity: 0}, {time: 3, equity: 0.5}];
        const r = RB.dailyReturns(pts);
        expect(r[0].r).toBeCloseTo(0.1, 12);
        expect(r.slice(1).map(x => x.r)).toEqual([-1, -1]);
    });

    test('a flat fold adds a zero return for each daily point of its window (08:00 UTC boundaries)', () => {
        const f = RB.flatReturns(T0, T0 + 3 * DAY, H8);
        expect(f).toEqual([1, 2, 3].map(k => ({time: T0 + k * DAY, r: 0})));
    });

    test('joined in fold order: a run, a flat fold, a run; and the result on it', () => {
        // fold 1: +10%, -5%; fold 2 flat (2 days): 0, 0; fold 3: +2%, +1%
        const f1 = {fold: 1, run_id: 'f01-test-c01', from_ms: T0, to_ms: T0 + 2 * DAY,
            returns: [{time: T0 + DAY, r: 0.1}, {time: T0 + 2 * DAY, r: -0.05}]};
        const f2 = {fold: 2, flat: true, from_ms: T0 + 2 * DAY, to_ms: T0 + 4 * DAY,
            returns: RB.flatReturns(T0 + 2 * DAY, T0 + 4 * DAY, H8)};
        const f3 = {fold: 3, run_id: 'f03-test-c02', from_ms: T0 + 4 * DAY, to_ms: T0 + 6 * DAY,
            returns: [{time: T0 + 5 * DAY, r: 0.02}, {time: T0 + 6 * DAY, r: 0.01}]};
        const j = RB.joinSegments([f1, f2, f3]);
        expect(j.returns.map(x => x.r)).toEqual([0.1, -0.05, 0, 0, 0.02, 0.01]);
        expect(j.segments.map(s => [s.fold, s.daily_returns])).toEqual([[1, 2], [2, 2], [3, 2]]);
        expect(j.segments[1].returns).toBeUndefined();
        // compounded: 1, 1.1, 1.045, 1.045, 1.045, 1.0659, 1.076559; drawdown 1 - 1.045 / 1.1 = 0.05
        const c = RB.criteriaC({series: j, doubled: null, halts: {halts: []}});
        expect(byId(c.criteria, 'C2').value).toBeCloseTo(0.05, 12);
        expect(c.metrics.total_return.value).toBeCloseTo(0.076559, 12);
        expect(c.metrics.sample.daily_returns).toBe(6);
    });

    test('segments must touch and hold their own returns', () => {
        const a = {from_ms: T0, to_ms: T0 + DAY, returns: [{time: T0 + DAY, r: 0}]};
        expect(() => RB.joinSegments([])).toThrow(/no segment/);
        expect(() => RB.joinSegments([a, {from_ms: T0 + 2 * DAY, to_ms: T0 + 3 * DAY,
            returns: [{time: T0 + 3 * DAY, r: 0}]}])).toThrow(/do not touch/);
        expect(() => RB.joinSegments([{from_ms: T0, to_ms: T0 + DAY, returns: [{time: T0 + 2 * DAY, r: 0}]}]))
            .toThrow(/outside its window/);
        expect(() => RB.joinSegments([{from_ms: T0, to_ms: T0 + DAY, returns: [{time: T0 + DAY, r: NaN}]}]))
            .toThrow(/not a number/);
        expect(() => RB.joinSegments([{from_ms: T0, to_ms: T0 + 2 * DAY, returns: [{time: T0 + DAY, r: 0}]}]))
            .toThrow(/do not end/);
    });
});

describe('the carry judged series (section 4C)', () => {
    // Daily points: position (negative is short), BTC equity, mark
    //   p0 short, 1.0 BTC at 10,000 = 10,000 USD
    //   p1 short, 1.0 BTC at  9,000 =  9,000 USD   short at both ends: r = 9000 / 10000 - 1 = -0.10
    //   p2 flat,  1.2 BTC at 10,000 = 12,000 USD   short -> flat: 0
    //   p3 short, 1.2 BTC at 10,000 = 12,000 USD   flat -> short: 0
    //   p4 short, 1.25 BTC at 9,700 = 12,125 USD   short at both ends: r = 12125 / 12000 - 1 = 0.0104166667
    const pts = [
        {time: T0, equity: 1.0, position: -10000, mark: 10000},
        {time: T0 + DAY, equity: 1.0, position: -10000, mark: 9000},
        {time: T0 + 2 * DAY, equity: 1.2, position: 0, mark: 10000},
        {time: T0 + 3 * DAY, equity: 1.2, position: -12000, mark: 10000},
        {time: T0 + 4 * DAY, equity: 1.25, position: -12000, mark: 9700},
    ];

    test('the USD return on days short at both daily points, and 0 otherwise', () => {
        const j = RB.judgedReturns(pts, 10000);
        expect(j.returns.map(x => x.time)).toEqual([1, 2, 3, 4].map(k => T0 + k * DAY));
        expect(j.returns[0].r).toBeCloseTo(-0.1, 12);
        expect(j.returns[1].r).toBe(0);
        expect(j.returns[2].r).toBe(0);
        expect(j.returns[3].r).toBeCloseTo(12125 / 12000 - 1, 12);
        expect(j.short_days).toBe(2);
    });

    test('a short day that starts with no USD equity is -100%', () => {
        const broke = [Object.assign({}, pts[0], {equity: 0}), pts[1]];
        expect(RB.judgedReturns(broke, 10000).returns[0].r).toBe(-1);
    });

    test('a point before any bar closed is valued at the first open; no price at all is refused', () => {
        const early = [Object.assign({}, pts[0], {mark: null}), pts[1]];
        expect(RB.judgedReturns(early, 10000).returns[0].r).toBeCloseTo(-0.1, 12);
        expect(() => RB.judgedReturns(early, null)).toThrow(/no price/);
    });

    test('a run that is never short has an all-zero judged series and C1 fails', () => {
        const flat = pts.map(p => Object.assign({}, p, {position: 0}));
        const j = RB.judgedReturns(flat, 10000);
        expect(j.returns.every(x => x.r === 0)).toBe(true);
        expect(RB.criterionC1({from_ms: T0, to_ms: T0 + 4 * DAY, returns: j.returns}).reason)
            .toBe('not defined: daily returns have no variance');
    });
});

// ---------------------------------------------------------------------------------------------------------
// Halts in a log (section 1)
// ---------------------------------------------------------------------------------------------------------

describe('halts from the log', () => {
    const hash = 'a'.repeat(64);
    const head = ['some fold table',
        `Config sha256: ${hash} (the first 12 characters are in the purpose of every run)`];
    const tail = ['[walkforward] Wrote walkforward/gng-x-a1: 3 folds, 7 runs (trials), 40 out-of-sample trades'];
    const risk = (limit, action) => `[TradingLogic.js] RISK LIMIT | ${limit} | measured: 15.10% | ` +
        `threshold: 15.00% | action: ${action}`;
    const target = {kind: 'walkforward', id: 'gng-x-a1', configSha256: hash};

    test('a halt in a training window is reported and changes nothing; pauses are not halts', () => {
        const log = head.concat(['[walkforward] fold 1/3 train c01', risk('drawdown', 'halt (entries refused)'),
            '[walkforward] fold 1/3 test with c01', risk('daily-loss', 'pause entries until 2024-01-02'),
            '[walkforward] fold 2/3 no selectable candidate: flat'], tail).join('\n');
        const h = RB.haltsFromLog(log, target);
        expect(h.halts).toEqual([]);
        expect(h.training_halts).toEqual([expect.objectContaining({limit: 'drawdown', fold: 1, role: 'train'})]);
    });

    test('a halt in a test window counts, with its fold', () => {
        const log = head.concat(['[walkforward] fold 2/3 train c01', '[walkforward] fold 2/3 test with c01',
            risk('failed-closes', 'halt (entries refused, open positions keep their stops)')], tail).join('\n');
        const h = RB.haltsFromLog(log, target);
        expect(h.halts).toEqual([expect.objectContaining({limit: 'failed-closes', fold: 2, role: 'test'})]);
        expect(RB.criterionC2(series([0.01, 0.0, 0.01]), h).reason).toBe('halted by failed-closes');
    });

    test('a halt that cannot be placed in a window counts as a test halt', () => {
        const log = head.concat([risk('stuck-handler', 'halt (entries refused)')], tail).join('\n');
        expect(RB.haltsFromLog(log, target).halts).toEqual([expect.objectContaining({role: 'unplaced',
            fold: null})]);
    });

    test('a log of another walk-forward, or one that did not finish, is not read', () => {
        expect(RB.haltsFromLog(head.join('\n'), target).halts).toBeNull();
        expect(RB.haltsFromLog(head.concat(tail).join('\n'), Object.assign({}, target, {configSha256: 'b'}))
            .reason).toMatch(/config sha256/);
        expect(RB.haltsFromLog(head.concat(tail).join('\n'), Object.assign({}, target, {id: 'other'})).halts)
            .toBeNull();
    });

    test('a run log: every halt counts', () => {
        const log = ['[backtest] Loaded 10 bars', risk('drawdown', 'halt (entries refused)'),
            '[backtest] Wrote runs/r1: 10 bars, 2 fills'].join('\n');
        const h = RB.haltsFromLog(log, {kind: 'run', id: 'r1'});
        expect(h.halts).toEqual([expect.objectContaining({limit: 'drawdown', role: 'run', fold: null})]);
    });
});

// ---------------------------------------------------------------------------------------------------------
// The whole bar and its text
// ---------------------------------------------------------------------------------------------------------

describe('riskBar', () => {
    // 42 returns alternating 0.02 and 0.01, 14 in each of 2024, 2025 and 2026 (C3 needs at least three years to pass
    // with equal years: with two, one of them always holds at least half of L). Each year's L_y is a third of L.
    const at3 = (i) => Date.UTC(2024 + Math.floor(i / 14), 5, 1 + (i % 14), 8);
    const steady = {from_ms: Date.UTC(2024, 4, 31, 8), to_ms: at3(41),
        returns: Array.from({length: 42}, (_, i) => ({time: at3(i), r: i % 2 === 0 ? 0.02 : 0.01}))};
    const sameDays = (rs) => ({from_ms: steady.from_ms, to_ms: steady.to_ms,
        returns: steady.returns.map((x, i) => ({time: x.time, r: rs[i]}))});
    const noHalt = {applies: true, halts: [], training_halts: []};

    test('passes when C1 to C4 hold and D does not apply', () => {
        const r = RB.riskBar({btc: steady, btcDoubled: steady, halts: noHalt,
            d: {applies: false, reason: 'section 4D applies to the tsmom candidates and the slow-trend gate only'}});
        expect(r.criteria.map(c => [c.id, c.pass]))
            .toEqual([['C1', true], ['C2', true], ['C3', true], ['C4', true]]);
        expect(r.passes_c).toBe(true);
        expect(r.passes).toBe(true);
        expect(r.d.D1).toBeUndefined();
        expect(r.btc_c1_for_ranking.value).toBeCloseTo(r.criteria[0].value, 12);
        expect(r.series.values[0]).toEqual(['2024-06-01T08:00:00.000Z', 0.02]);
        expect(r.criteria[2].value).toBeCloseTo(1 / 3, 12);
        const text = RB.renderRiskBar(Object.assign({target: {kind: 'run', path: 'runs/x', strategy: 'zones'}}, r),
            {id: 'gng-x-risk-a1', writer: 'gng-x-risk'});
        expect(text).toMatch(/## C1 to C4: all pass/);
        expect(text).toMatch(/\*\*Passes C\.\*\*/);
    });

    test('D applies: a failing D1 fails the whole bar, and the hold is reported', () => {
        const hold = sameDays(Array.from({length: 42}, (_, i) => (i % 2 === 0 ? 0.03 : 0.02)));
        const r = RB.riskBar({btc: steady, btcDoubled: steady, halts: noHalt,
            d: {applies: true, reason: 'tsmom', hold, holdInfo: {notional_usd: 10000}}});
        expect(r.passes_c).toBe(true);
        expect(r.d.D1.pass).toBe(false);
        expect(r.passes).toBe(false);
        expect(r.d.perpetual_long.notional_usd).toBe(10000);
        expect(RB.renderRiskBar(r, {id: 'i', writer: 'w'})).toMatch(/perpetual_long, in BTC/);
        const missing = RB.riskBar({btc: steady, btcDoubled: steady, halts: noHalt,
            d: {applies: true, reason: 'tsmom', hold: null, missing: 'no bars'}});
        expect(missing.d.perpetual_long).toBeNull();
        expect(missing.d.D1.reason).toBe('not computable: no bars');
        expect(RB.renderRiskBar(missing, {id: 'i', writer: 'w'})).toMatch(/perpetual_long, in BTC: not available/);
    });

    test('D applies and D1 holds: the bar passes C and D', () => {
        // hold alternates 0.01, -0.005 (daily SR 0.0025 / 0.0075 x sqrt(41/42) = 0.33), rho = 1 with the
        // strategy (daily SR 2.96): D1 = (SR_s - SR_b) (1 - 1.96 / sqrt(84)) > 0
        const hold = sameDays(Array.from({length: 42}, (_, i) => (i % 2 === 0 ? 0.01 : -0.005)));
        const r = RB.riskBar({btc: steady, btcDoubled: steady, halts: noHalt,
            d: {applies: true, reason: 'tsmom', hold, holdInfo: {}}});
        expect(r.d.D1.pass).toBe(true);
        expect(r.passes).toBe(true);
        expect(RB.renderRiskBar(r, {id: 'i', writer: 'w'})).toMatch(/\*\*Passes C and D\.\*\*/);
    });

    test('carry: the judged series decides, the BTC series ranks, and the two are reported apart', () => {
        const judged = steady;
        const btc = sameDays([0.02, -0.01, 0.03, 0.01].concat(new Array(38).fill(0)));
        const r = RB.riskBar({btc, btcDoubled: null, carry: {judged, judgedDoubled: null, short_days: 42,
            usd: {sample: {daily_returns: 40}, total_return: {value: 0.1}, sharpe: {value: 1, standard_error: 0.4},
                max_drawdown: {value: 0.05}}}, doubledMissing: 'no twin', halts: noHalt, d: {applies: false,
            reason: 'carry'}});
        expect(r.judged_series).toBe('carry_judged_usd');
        expect(r.criteria[0].value).toBeCloseTo(RB.criterionC1(judged).value, 12);
        expect(r.btc_c1_for_ranking.value).toBeCloseTo(RB.criterionC1(btc).value, 12);
        expect(r.criteria[3].reason).toBe('not computable: no twin');
        expect(r.passes).toBe(false);
        const text = RB.renderRiskBar(r, {id: 'i', writer: 'w'});
        expect(text).toMatch(/### Full series in BTC/);
        expect(text).toMatch(/### Full series in USD/);
        expect(text).toMatch(/hedged days in USD/);
        expect(text).toMatch(/\*\*Does not pass\.\*\*/);
        const zeroBtc = RB.riskBar({btc: sameDays(new Array(42).fill(0)), btcDoubled: null, carry: {judged,
            judgedDoubled: null, short_days: 42, usd: 'x'}, halts: noHalt, d: {applies: false, reason: 'carry'}});
        expect(RB.renderRiskBar(zeroBtc, {id: 'i', writer: 'w'}))
            .toMatch(/C1 in BTC for ranking \(section 4\): n\/a \(not defined: daily returns have no variance\)/);
    });

    test('text for an unreadable target and for missing figures', () => {
        const text = RB.renderRiskBar({error: 'gone', criteria: [{id: 'C1', value: null, pass: false,
            threshold: 'above 0', reason: 'x'}], passes_c: false, passes: false,
        carry: {note: 'n', usd: 'per test run'}, btc: {metrics: null}, d: {applies: null, reason: 'unread'}},
        {id: 'i', writer: 'w'});
        expect(text).toMatch(/could not be read: gone/);
        expect(text).toMatch(/Full series in USD: per test run/);
        expect(text).toMatch(/Full series in BTC: not available/);
        expect(text).toMatch(/\| C1 \| n\/a \|/);
    });
});
