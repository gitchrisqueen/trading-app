/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// The SYNTHETIC calendar overlay of the tests (issue #571, docs/cme-sessions.md "Private calendar overlay"). Its dates,
// close minutes and reasons are invented for the tests; none is a real CME session close. The real overlay is kept
// with the real dataset, outside the repo, and no test reads it. setupTests.js points FUTURES_RECORDS_HASH_FILE at
// SYNTHETIC_HASH_FILE, so a synthetic dataset that carries this overlay passes the sha256 check.
'use strict';

const fs = require('fs');
const path = require('path');

const SYNTHETIC_OVERLAY = path.join(__dirname, 'calendar-overlay.synthetic.json');
const SYNTHETIC_HASH_FILE = path.join(__dirname, 'futures-records.synthetic.sha256');

/** Copy the synthetic overlay into a synthetic dataset directory, as `calendar-overlay.json`. */
function writeSyntheticOverlay(dataset) {
    fs.copyFileSync(SYNTHETIC_OVERLAY, path.join(dataset, 'calendar-overlay.json'));
}

module.exports = {SYNTHETIC_OVERLAY, SYNTHETIC_HASH_FILE, writeSyntheticOverlay};
