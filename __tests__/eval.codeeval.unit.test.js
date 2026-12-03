/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// The summary of the code eval (scripts/eval/code-eval.js): how Jest results become "passing", "expected failing"
// and "unexpected". The script exits non-zero on any unexpected result, so these cases decide that.

const { summarize, report } = require('../scripts/eval/code-eval');

const UNEXPECTED_PASS = 'Failing test passed even though it was supposed to fail';

const rules = [
    { id: 'a.done', implemented: true },
    { id: 'b.todo', implemented: false, task: 'T19' },
    { id: 'c.two', implemented: true }
];

function result(tests) {
    return { testResults: [{ assertionResults: tests.map(([title, status, message]) => (
        { title, status, failureMessages: message ? [message] : [] })) }] };
}

describe('summarize', () => {
    test('a passing rule, an expected failure and a passing check are all clean', () => {
        const s = summarize(result([
            ['a.done: x', 'passed'], ['b.todo: y (expected failure until T19)', 'passed'],
            ['c.two: p', 'passed'], ['c.two: q', 'passed'], ['every registry entry is well formed', 'passed']
        ]), rules);
        expect(s).toMatchObject({ total: 3, passing: 2, expectedFailing: 1, unexpected: 0 });
    });

    test('a test.failing that passes is an unexpected pass', () => {
        const s = summarize(result([
            ['a.done: x', 'passed'], ['b.todo: y', 'failed', UNEXPECTED_PASS], ['c.two: p', 'passed']
        ]), rules);
        expect(s.unexpectedPass).toEqual(['b.todo']);
        expect(s.unexpected).toBe(1);
    });

    test('an implemented rule that fails is an unexpected fail', () => {
        const s = summarize(result([
            ['a.done: x', 'failed', 'expected 1 received 2'], ['b.todo: y', 'passed'], ['c.two: p', 'passed']
        ]), rules);
        expect(s.unexpectedFail).toEqual(['a.done']);
        expect(s.unexpected).toBe(1);
    });

    test('one failing fixture of several fails the rule', () => {
        const s = summarize(result([
            ['a.done: x', 'passed'], ['b.todo: y', 'passed'], ['c.two: p', 'passed'], ['c.two: q', 'failed', 'nope']
        ]), rules);
        expect(s.unexpectedFail).toEqual(['c.two']);
    });

    test('a rule with no test, and a failed registry check, are unexpected', () => {
        const s = summarize(result([
            ['a.done: x', 'passed'], ['b.todo: y', 'passed'], ['every registry rule has at least one fixture', 'failed']
        ]), rules);
        expect(s.noTests).toEqual(['c.two']);
        expect(s.failedChecks).toEqual(['every registry rule has at least one fixture']);
        expect(s.unexpected).toBe(2);
    });
});

describe('report', () => {
    test('prints the counts and names the unexpected rules', () => {
        const lines = [];
        report(summarize(result([
            ['a.done: x', 'passed'], ['b.todo: y', 'failed', UNEXPECTED_PASS], ['c.two: p', 'passed']
        ]), rules), (line) => lines.push(line));
        const text = lines.join('\n');
        expect(text).toMatch(/rules total\s+3/);
        expect(text).toMatch(/passing\s+2/);
        expect(text).toMatch(/unexpected pass\s+1/);
        expect(text).toMatch(/b\.todo/);
    });
});
