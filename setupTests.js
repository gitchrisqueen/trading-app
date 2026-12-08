/*
 * Copyright (c) 2020. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */
import 'regenerator-runtime/runtime'

// Synthetic CME datasets carry the synthetic calendar overlay; its sha256 is in this test-only records hash file, so
// no test needs the real overlay (issue #571, __tests__/fixtures/calendar-overlay.js).
process.env.FUTURES_RECORDS_HASH_FILE = require('path').join(__dirname, '__tests__', 'fixtures',
    'futures-records.synthetic.sha256');
