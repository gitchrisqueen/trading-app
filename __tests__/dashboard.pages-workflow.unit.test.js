/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

'use strict';

/**
 * The Pages workflow of the test dashboard (issue #533; site/README.md): each requirement of the issue, checked on the
 * parsed `.github/workflows/pages.yml`, and a check that a workflow breaking one of them fails.
 */

const fs = require('fs');
const path = require('path');
// js-yaml is not a direct dependency: Jest installs it (3.x, through @istanbuljs/load-nyc-config). It is not declared
// in package.json because the carry forward test pins the sha256 of package-lock.json, so the lockfile cannot change.
const yaml = require('js-yaml');

const FILE = path.join(__dirname, '..', '.github', 'workflows', 'pages.yml');

/** Each requirement of #533 on a parsed workflow; empty when it holds them all. */
function problemsOf(wf) {
    const problems = [];
    const need = (ok, what) => ok || problems.push(what);
    const on = wf.on || {};
    need(JSON.stringify(Object.keys(on).sort()) === '["push","workflow_dispatch"]', 'triggers: push and dispatch only');
    need(JSON.stringify(on.push) === '{"branches":["dashboard-data"]}', 'push: branch dashboard-data only');
    need(JSON.stringify(wf.permissions) === '{"contents":"read","pages":"write","id-token":"write"}',
        'permissions: contents read, pages write, id-token write, nothing else');
    need(JSON.stringify(wf.concurrency) === '{"group":"pages","cancel-in-progress":false}', 'concurrency');
    const names = Object.keys(wf.jobs || {});
    need(names.length === 1 && names[0] === 'build-and-deploy', 'one job, build-and-deploy');
    const job = (wf.jobs || {})['build-and-deploy'] || {};
    need(job.permissions === undefined, 'no job-level permissions');
    need(job['timeout-minutes'] === 10, 'timeout-minutes: 10');
    need((job.environment || {}).name === 'github-pages', 'environment: github-pages');
    const steps = job.steps || [];
    const uses = steps.filter((s) => s.uses).map((s) => s.uses);
    need(JSON.stringify(uses) === JSON.stringify(['actions/checkout@v4', 'actions/configure-pages@v6',
        'actions/upload-pages-artifact@v5', 'actions/deploy-pages@v5']), 'actions, in order, on their major tags');
    const checkout = steps[0] || {};
    need(checkout.uses === 'actions/checkout@v4' && checkout.with &&
        checkout.with.ref === '${{ github.event.repository.default_branch }}' &&
        checkout.with['persist-credentials'] === false, 'checks out the default branch without credentials');
    const runs = steps.filter((s) => s.run).map((s) => s.run);
    const overlay = runs.findIndex((r) => r.includes('git fetch --no-tags --depth 1 origin dashboard-data') &&
        r.includes('git show FETCH_HEAD:dashboard.json > site/data/dashboard.json') &&
        /--exit-code --heads origin dashboard-data/.test(r) && /"\$rc" -eq 2/.test(r) &&
        /::warning::No dashboard-data branch/.test(r) && r.includes('>> "$GITHUB_STEP_SUMMARY"'));
    const leak = runs.findIndex((r) => r.includes('node -e') && r.includes('assertPublicSafe(doc)') &&
        r.includes('site/data/dashboard.json') && r.includes('site/data/dashboard.sample.json'));
    need(overlay >= 0, 'overlays dashboard.json from the data branch, SAMPLE (with a warning) when it is missing');
    need(leak > overlay, 'runs the leak check after the overlay');
    const upload = steps.find((s) => s.uses === 'actions/upload-pages-artifact@v5') || {};
    need(upload.with && upload.with.path === 'site/', 'uploads site/');
    const text = JSON.stringify(wf);
    need(!/pull_request_target|workflow_run|secrets\./.test(text), 'no pull_request_target, workflow_run or secret');
    // No expression takes a value from the data branch or the event payload into a shell script.
    runs.forEach((r) => need(!r.includes('${{'), 'no ${{ }} expression inside a run script'));
    return problems;
}

describe('the Pages workflow (#533)', () => {
    const wf = yaml.safeLoad(fs.readFileSync(FILE, 'utf8'));

    test('meets every requirement of #533', () => {
        expect(problemsOf(wf)).toEqual([]);
    });

    test('the check fails on a workflow that breaks a requirement', () => {
        const broken = (edit) => {
            const copy = JSON.parse(JSON.stringify(wf));
            edit(copy);
            return problemsOf(copy);
        };
        expect(broken((w) => Object.assign(w.permissions, {contents: 'write'}))).not.toEqual([]);
        expect(broken((w) => Object.assign(w.on, {pull_request_target: null}))).not.toEqual([]);
        expect(broken((w) => Object.assign(w.concurrency, {'cancel-in-progress': true}))).not.toEqual([]);
        expect(broken((w) => delete w.jobs['build-and-deploy']['timeout-minutes'])).not.toEqual([]);
        expect(broken((w) => w.jobs['build-and-deploy'].steps.push({run: 'echo ${{ github.head_ref }}'})))
            .not.toEqual([]);
        expect(broken((w) => w.jobs['build-and-deploy'].steps.splice(2, 1))).not.toEqual([]);
    });
});
