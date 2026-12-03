/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// The code eval (issue #87, docs/eval-code.md). A library of tiny hand-built market scenarios, one or more per
// spec rule, each with the spec-correct answer (wiki/TradingStrategyDoc_text_only.md). Every fixture runs through
// the real engine. A rule the engine meets today (`implemented: true` in eval/rules.json) is a normal test. A rule
// it does not meet yet is `test.failing`: the failure is expected, and when a task fixes the rule the test flips
// to "passed unexpectedly" and the builder sets `implemented` to true. This suite pins SPEC behaviour; the
// characterisation tests (tradinglogic.*.unit.test.js) pin CURRENT behaviour.

const rules = require('../eval/rules.json');
const fixtures = require('./fixtures/golden');
const {run, fixtureNow, KINDS} = require('./fixtures/golden/drivers');

const ruleById = new Map(rules.map((r) => [r.id, r]));

afterEach(() => jest.useRealTimers());

// Image5, restated here on purpose so that a typo in the fixtures cannot hide: rows are the curve, columns are
// Supply Down, Supply Sideways, Supply Up, Demand Down, Demand Sideways, Demand Up.
const IMAGE5 = {
    high: ['Sell', 'Sell', 'Sell', 'Wait', 'Wait', 'Wait'],
    equilibrium: ['Sell', 'Sell', 'Wait', 'Wait', 'Buy', 'Buy'],
    low: ['Wait', 'Wait', 'Wait', 'Buy', 'Buy', 'Buy']
};
const IMAGE5_COLUMNS = [['supply', 'down'], ['supply', 'sideways'], ['supply', 'up'],
    ['demand', 'down'], ['demand', 'sideways'], ['demand', 'up']];

describe('rule registry and fixtures agree', () => {
    test('every registry entry is well formed and ids are unique', () => {
        expect(rules.length).toBeGreaterThan(0);
        const seen = new Set();
        for (const r of rules) {
            expect(r.id).toMatch(/^[a-z0-9_.]+$/);
            expect(r.id.split('.').length).toBeGreaterThanOrEqual(2);
            expect(r.id.split('.').every((part) => part.length > 0)).toBe(true);
            expect(seen.has(r.id)).toBe(false);
            seen.add(r.id);
            expect(typeof r.section).toBe('string');
            expect(r.section.length).toBeGreaterThan(0);
            expect(typeof r.statement).toBe('string');
            expect(r.statement.length).toBeGreaterThan(0);
            expect(typeof r.source).toBe('string');
            expect(r.source.length).toBeGreaterThan(0);
            expect(typeof r.implemented).toBe('boolean');
            // A rule the engine does not meet names the plan task that will fix it (strategy alignment plan, section 7)
            if (r.implemented) {
                expect(r.task).toBeUndefined();
            } else {
                expect(r.task).toMatch(/^[TV][0-9]+[a-z]?$/);
            }
        }
    });

    test('every registry rule has at least one fixture', () => {
        const covered = new Set(fixtures.map((fx) => fx.rule));
        expect(rules.filter((r) => !covered.has(r.id)).map((r) => r.id)).toEqual([]);
    });

    test('every fixture names a rule in the registry', () => {
        expect(fixtures.filter((fx) => !ruleById.has(fx.rule)).map((fx) => `${fx.rule} / ${fx.name}`)).toEqual([]);
    });

    test('every fixture has a name, a known kind and an expected result, and no two share a name', () => {
        const seen = new Set();
        for (const fx of fixtures) {
            expect(typeof fx.name).toBe('string');
            expect(KINDS[fx.kind]).toBeDefined();
            expect(fx.expected).toBeDefined();
            const key = `${fx.rule} / ${fx.name}`;
            expect(seen.has(key)).toBe(false);
            seen.add(key);
        }
    });

    test('all 18 decision-matrix cells have a registry rule and a fixture that matches image5', () => {
        const cells = [];
        for (const [curve, row] of Object.entries(IMAGE5)) {
            row.forEach((action, i) => cells.push([`matrix.${curve}.${IMAGE5_COLUMNS[i].join('.')}`, action]));
        }
        expect(cells).toHaveLength(18);
        for (const [id, action] of cells) {
            expect(ruleById.has(id)).toBe(true);
            const found = fixtures.filter((fx) => fx.rule === id);
            expect(found).toHaveLength(1);
            expect(found[0].expected.action).toBe(action);
            expect(found[0].kind).toBe('queue');
        }
    });

    test('the fixtures are deterministic: building them twice gives the same data', () => {
        expect(JSON.stringify(require('./fixtures/golden'))).toBe(JSON.stringify(fixtures));
    });
});

for (const fx of fixtures) {
    const rule = ruleById.get(fx.rule);
    if (!rule) {
        continue; // reported by the meta-test above
    }
    // Normal tests for rules the engine meets today. test.failing for the rest: it passes while the assertion
    // fails, and the rule's `task` in eval/rules.json names the plan task that will make the engine meet it
    const define = rule.implemented ? test : test.failing;
    const suffix = rule.implemented ? '' : ` (expected failure until ${rule.task})`;
    const title = `${fx.rule}: ${fx.name}${suffix}`;

    define(title, async () => {
        jest.useFakeTimers({now: fixtureNow(fx), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask']});
        const {result, unsupported} = await run(fx);
        // A parameter the engine cannot be given yet means the rule cannot be expressed: that is a failure too
        expect(unsupported).toEqual([]);
        expect(result).toMatchObject(fx.expected);
    });
}
