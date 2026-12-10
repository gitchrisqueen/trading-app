/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * A check of a `dashboard.json` object against schema `trading-app-dashboard/1` (the contract in #530;
 * docs/dashboard.md). Every field of the contract must be present with its type, except the optional ones a spec lists
 * under `$optional` (fields added after files were already published); a number may be null; extra fields are
 * allowed. Returns the problems, empty when the object is valid. Pure.
 */

'use strict';

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
const DATE = /^\d{4}-\d\d-\d\d$/;
const STATUSES = ['running', 'waiting', 'stopped', 'ended', 'unknown'];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const types = {
    num: (v) => v === null || (typeof v === 'number' && Number.isFinite(v)),
    str: (v) => typeof v === 'string',
    bool: (v) => typeof v === 'boolean',
    iso: (v) => v === null || (typeof v === 'string' && ISO.test(v)),
    date: (v) => v === null || (typeof v === 'string' && DATE.test(v)),
    strOrNull: (v) => v === null || typeof v === 'string',
};

/** `spec` maps a key to a type name, a nested spec, `[spec]` for a list of objects, or a function. */
function check(value, spec, where, problems) {
    if (!isObj(value)) {
        problems.push(`${where}: not an object`);
        return;
    }
    for (const [key, rule] of Object.entries(spec).filter(([k]) => !k.startsWith('$'))) {
        const v = value[key];
        const at = `${where}.${key}`;
        if (!(key in value)) {
            if (!(spec.$optional || []).includes(key)) {
                problems.push(`${at}: missing`);
            }
        } else if (Array.isArray(rule)) {
            if (!Array.isArray(v)) {
                problems.push(`${at}: not a list`);
            } else {
                v.forEach((item, i) => check(item, rule[0], `${at}[${i}]`, problems));
            }
        } else if (typeof rule === 'string' ? !types[rule](v) : typeof rule === 'function' ? !rule(v) : false) {
            problems.push(`${at}: wrong type or value`);
        } else if (isObj(rule)) {
            if (v !== null || !rule.$nullable) {
                check(v, rule, at, problems);
            }
        }
    }
}

const SPEC = {
    schema: (v) => v === 'trading-app-dashboard/1',
    generated_at: 'iso',
    next_update: 'iso',
    tests: [{id: 'str', title: 'str', judged: 'bool', status: (v) => STATUSES.includes(v), status_note: 'str',
        last_update: 'iso', next_event: {$nullable: true, at: 'iso', what: 'str'}}],
    carry_paper: {point0: 'iso', min_days: 'num', earliest_end: 'date', cap: 'date', days_run: 'num',
        days_decided: 'num', days_missed: 'num',
        signal: {annualised: 'num', entry_threshold: 'num', exit_threshold: 'num', coverage: 'num'},
        position: {state: (v) => v === null || v === 'flat' || v === 'short', usd: 'num'},
        equity: [{t: 'iso', btc: 'num', usd: 'num'}],
        totals: {fills: 'num', funding_btc: 'num', fees_btc: 'num'},
        watcher: {unit_active: (v) => v === null || typeof v === 'boolean', inactive_reason: 'strOrNull',
            last_heartbeat: 'iso', stopped: (v) => v === null || isObj(v)},
        note: 'str'},
    carry_testnet: {unjudged: (v) => v === true, note: 'str',
        last_status: {$nullable: true, at: 'iso', mode: 'str', outcome: 'str', position_usd: 'num', target_usd: 'num',
            equity_btc: 'num'},
        orders: [{at: 'iso', side: 'strOrNull', amount_usd: 'num',
            state: (v) => ['filled', 'refused', 'cancelled'].includes(v), reason: 'strOrNull'}],
        alerts_24h: 'num'},
    // `verdict` (null, `passed` or `failed`) is optional: a file written before it existed reads as null.
    futures_t28: {$optional: ['verdict'], issue: (v) => v === 418, checklist: [{item: 'str', done: 'bool'}],
        verdict: (v) => v === null || v === 'passed' || v === 'failed', results_published: 'bool'},
    past_results: [{title: 'str', summary: 'str', link: (v) => typeof v === 'string' &&
        v.startsWith('https://github.com/gitchrisqueen/trading-app/')}],
};

/** @returns {Array<string>} the problems of `doc` against schema v1; empty when valid */
function validateDashboard(doc) {
    const problems = [];
    check(doc, SPEC, '$', problems);
    return problems;
}

module.exports = {validateDashboard};
