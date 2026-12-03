#!/usr/bin/env node
/*
 * Runs the golden-fixture suite (the code eval) and prints a summary: rules total, passing, expected
 * failing and unexpected results. Exit code 1 on any unexpected pass or fail. See docs/eval-code.md.
 *
 *   npm run eval:code
 */
'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const SUITE = '__tests__/eval.golden.unit.test.js';
const UNEXPECTED_PASS = /passed even though/;

/**
 * Classify every registry rule from a Jest JSON result of the golden suite.
 * Test titles start with the rule id followed by ": ". Titles that name no rule are the registry checks.
 * @param {Object} jestResult  the object `jest --json` writes
 * @param {Array} rules        eval/rules.json
 */
function summarize(jestResult, rules) {
  const tests = [].concat(...jestResult.testResults.map((r) => r.assertionResults));
  const byRule = new Map(rules.map((r) => [r.id, { rule: r, tests: [] }]));
  const checks = [];
  for (const t of tests) {
    const id = t.title.split(': ')[0];
    if (byRule.has(id)) {
      byRule.get(id).tests.push(t);
    } else {
      checks.push(t);
    }
  }

  // A test file that did not load (a syntax error in a fixture, a malformed eval/rules.json) has no assertions
  // and a failure message: keep the message, or the summary would only say that no rule ran
  const suiteErrors = jestResult.testResults
    .filter((r) => r.status === 'failed' && (r.assertionResults || []).length === 0)
    .map((r) => `${path.relative(ROOT, r.name || '')}\n${String(r.message || '').split('\n').slice(0, 20).join('\n')}`);

  const out = { total: rules.length, passing: 0, expectedFailing: 0, unexpectedPass: [], unexpectedFail: [],
    noTests: [], suiteErrors, failedChecks: checks.filter((t) => t.status !== 'passed').map((t) => t.title) };
  for (const { rule, tests: ts } of byRule.values()) {
    if (ts.length === 0) {
      out.noTests.push(rule.id);
    } else if (rule.implemented) {
      if (ts.every((t) => t.status === 'passed')) {
        out.passing++;
      } else {
        out.unexpectedFail.push(rule.id);
      }
    } else if (ts.some((t) => t.status === 'failed' && UNEXPECTED_PASS.test((t.failureMessages || []).join(' ')))) {
      out.unexpectedPass.push(rule.id);
    } else if (ts.every((t) => t.status === 'passed')) {
      out.expectedFailing++;
    } else {
      out.unexpectedFail.push(rule.id);
    }
  }
  out.unexpected = out.unexpectedPass.length + out.unexpectedFail.length + out.noTests.length +
    out.failedChecks.length + out.suiteErrors.length;
  return out;
}

function report(s, out = console.log) {
  out('Code eval: golden fixtures against the engine');
  out('');
  out(`  rules total                 ${s.total}`);
  out(`  passing                     ${s.passing}`);
  out(`  expected failing            ${s.expectedFailing}`);
  out(`  unexpected pass             ${s.unexpectedPass.length}`);
  out(`  unexpected fail             ${s.unexpectedFail.length}`);
  out(`  rules with no test run      ${s.noTests.length}`);
  out(`  registry checks failed      ${s.failedChecks.length}`);
  out(`  suite did not load          ${s.suiteErrors.length}`);
  if (s.suiteErrors.length) {
    out('(Every rule then shows as not run. Read the suite error first.)');
    out('');
    out('The golden suite did not load. Run `npx jest eval --coverage=false` for the full error:');
    s.suiteErrors.forEach((message) => out(message));
  }
  if (s.unexpectedPass.length) {
    out('');
    out('Unexpected pass: the engine now meets these rules. Set "implemented": true in eval/rules.json');
    out('(and delete "task"):');
    s.unexpectedPass.forEach((id) => out(`  ${id}`));
  }
  if (s.unexpectedFail.length) {
    out('');
    out('Unexpected fail: the engine broke a rule it used to meet (or a fixture is wrong):');
    s.unexpectedFail.forEach((id) => out(`  ${id}`));
  }
  if (s.noTests.length) {
    out('');
    out('No test ran for these rules:');
    s.noTests.forEach((id) => out(`  ${id}`));
  }
  if (s.failedChecks.length) {
    out('');
    out('Failed registry checks:');
    s.failedChecks.forEach((title) => out(`  ${title}`));
  }
}

function runSuite() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-code-'));
  const file = path.join(dir, 'result.json');
  try {
    try {
      execFileSync(process.execPath, [path.join(ROOT, 'node_modules', 'jest', 'bin', 'jest.js'), SUITE,
        '--coverage=false', '--json', `--outputFile=${file}`], { cwd: ROOT, stdio: ['ignore', 'ignore', 'ignore'] });
    } catch (err) {
      // Jest exits 1 when a test fails. The JSON is still written, and summarize() reports what failed.
      if (!fs.existsSync(file)) {
        throw new Error('Jest did not run the golden suite');
      }
    }
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function run(out = console.log) {
  const rules = JSON.parse(fs.readFileSync(path.join(ROOT, 'eval', 'rules.json'), 'utf8'));
  const summary = summarize(runSuite(), rules);
  report(summary, out);
  return summary.unexpected === 0 ? 0 : 1;
}

if (require.main === module) {
  try {
    process.exitCode = run();
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

module.exports = { summarize, report, run };
