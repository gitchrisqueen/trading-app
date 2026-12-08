/*
 * Copyright (c) 2020. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */
import 'regenerator-runtime/runtime'

// Synthetic CME datasets carry the synthetic calendar overlay; its salted digest is in a test-only records folder
// (synthetic salt and hash file), so no test needs the real overlay or a real store (issue #571,
// __tests__/fixtures/calendar-overlay.js). cmecalendar.js honours this variable only inside a Jest run.
process.env.FUTURES_OVERLAY_TEST_RECORDS = require('path').join(__dirname, '__tests__', 'fixtures', 'overlay-records');
