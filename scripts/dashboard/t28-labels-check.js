#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Checks the live #418 checklist against the dashboard's curated step labels (src/dashboard/t28titles.js). Read-only:
 * it reads the issue JSON on standard input and makes no network call itself.
 *
 *   gh issue view 418 -R gitchrisqueen/trading-app --json body | node scripts/dashboard/t28-labels-check.js
 *
 * Prints how many checklist lines have a label and lists each line that has none, for the operator's terminal (the
 * dashboard shows such a line as `New step (label pending)`). Exit code: 0 every line has a label, 1 at least one has
 * none, 2 the input is not an issue JSON with a body.
 */

'use strict';

const fs = require('fs');
const {checklistLines, T28_LABELS} = require('../../src/dashboard/t28titles');

/** @returns {number} the exit code; `log` gets every output line */
function check(text, {log = console.log} = {}) {
    let body;
    try {
        body = JSON.parse(text).body;
    } catch (err) {
        body = undefined;
    }
    if (typeof body !== 'string') {
        log('t28 labels: the input is not an issue JSON with a body');
        return 2;
    }
    const keys = new Set(T28_LABELS.map(([line]) => line));
    const lines = checklistLines(body);
    const missing = lines.filter((l) => !keys.has(l.text));
    log(`t28 labels: ${lines.length - missing.length} of ${lines.length} checklist lines have a label`);
    missing.forEach((l) => log(`no label: ${l.text}`));
    return missing.length ? 1 : 0;
}

module.exports = {check};

/* istanbul ignore next: the command line entry */
if (require.main === module) {
    process.exitCode = check(fs.readFileSync(0, 'utf8'));
}
