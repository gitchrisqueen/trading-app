/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Turn the fetched funding file (`funding.csv`, docs/data.md) into the simulated broker's `fundingSeries`
 * (`[{time_ms, rate}]`, an 8-hour rate that applies from `time_ms` until the next entry; docs/backtest-simbroker.md).
 *
 * Mapping (docs/backtest.md, "Funding history"): each row of `public/get_funding_rate_history` is one hour.
 * `interest_1h` is the funding that accrued over the hour ending at `time_ms`, and `interest_8h` is close to the
 * sum of the last eight `interest_1h` values (checked on the fetched file; Deribit's API reference only names the
 * fields). So
 * the row becomes `{time_ms: time_ms - 1 hour, rate: 8 * interest_1h}`: the broker then charges exactly
 * `interest_1h` of the position over that hour.
 *
 * Only rows whose hour lies inside `[from, to)` are kept, and the range goes through the holdout guard first, so no
 * funding from the holdout reaches a run.
 */

const fs = require('fs');
const holdout = require('./holdout');

const HOUR_MS = 3600000;
const HEADER = 'time_ms,interest_8h,interest_1h,index_price,prev_index_price';

/**
 * @param {Object} options
 * @param {string} options.file    funding.csv
 * @param {number} options.from    inclusive, epoch ms
 * @param {number} options.to      exclusive, epoch ms
 * @param {string} [options.evalDir]  holdout config folder (tests only)
 * @returns {{series: Array<{time_ms: number, rate: number}>, rows: number, first_ms: (number|null),
 *            last_ms: (number|null)}}
 */
function loadFundingSeries({file, from, to, evalDir}) {
    holdout.assertRangeAllowed({from, to, purpose: 'research'}, {evalDir});
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(l => l.length > 0);
    if (lines[0] !== HEADER) {
        throw new Error(`Funding file ${file} must start with the header ${HEADER}`);
    }
    const series = [];
    let previous = -Infinity;
    for (let i = 1; i < lines.length; i++) {
        const cells = lines[i].split(',');
        const time = Number(cells[0]);
        const rate1h = Number(cells[2]);
        if (!Number.isInteger(time) || time % HOUR_MS !== 0 || !Number.isFinite(rate1h) || time <= previous) {
            throw new Error(`Funding file ${file} line ${i + 1} is not a whole-hour row in time order`);
        }
        previous = time;
        const start = time - HOUR_MS;
        if (start >= from && time <= to) {
            series.push({time_ms: start, rate: 8 * rate1h});
        }
    }
    return {series, rows: series.length, first_ms: series.length ? series[0].time_ms : null,
        last_ms: series.length ? series[series.length - 1].time_ms + HOUR_MS : null};
}

module.exports = {loadFundingSeries, HEADER, HOUR_MS};
