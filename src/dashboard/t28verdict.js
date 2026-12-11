/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The futures test's (T28) public verdict: the only thing the dashboard ever shows of its result. The test uses
 * licensed market data, so its numbers stay private; when it ends, the page carries the verdict word and nothing else
 * (section 8 of docs/go-no-go/preregistration-futures.md defines the two outcomes).
 *
 * This constant is the one source of that word. It is set by its own reviewed pull request after the results are
 * published, as `{word: 'passed'}` or `{word: 'failed'}`, with `results_pr` naming that results pull request for the
 * record (the exporter does not publish it). The exporter never reads the word from the private records store, a
 * report or any other file. Until then `word` is null and the page shows the test as before.
 */

'use strict';

const VERDICT_WORDS = Object.freeze(['passed', 'failed']);

// Set after the results were published: results PR #608 (merged 014ec017d2b3), report
// docs/reports/2026-12-10-t28-futures-results.md.
const T28_VERDICT = Object.freeze({word: 'failed', results_pr: 608});

/**
 * @param {Object} verdict a verdict constant, `{word, results_pr?}`
 * @returns {null|'passed'|'failed'} the word to show, or null while the verdict is unset
 * @throws when `word` is anything but null, `passed` or `failed` (the message never quotes the value)
 */
function verdictWord(verdict) {
    const word = verdict !== null && typeof verdict === 'object' && Object.prototype.hasOwnProperty.call(verdict,
        'word') ? verdict.word : undefined;
    if (word === null || VERDICT_WORDS.includes(word)) {
        return word;
    }
    throw new Error('the T28 verdict must be null, passed or failed');
}

module.exports = {T28_VERDICT, VERDICT_WORDS, verdictWord};
