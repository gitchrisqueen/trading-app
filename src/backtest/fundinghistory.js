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
 * Raw hourly funding rows of `funding.csv` whose hour lies inside `[from, to)`: the hour that ends at `time_ms`
 * starts at `time_ms - 1 hour`, so a row is kept when `time_ms - 1 hour >= from` and `time_ms <= to`. The range goes
 * through the holdout guard before the file is read. Every row of the file is checked (header, whole hours, time
 * order), whether it is kept or not.
 *
 * This is the shared loader for a strategy that reads funding as a signal (the carry benchmark,
 * docs/benchmark-carry.md). A signal needs a look-back before the replay, so the caller passes `from` = replay start
 * minus the look-back; the guard then checks the whole span. A row's `interest_1h` is known only at its `time_ms`
 * (the END of its hour): a caller that decides at time `t` must read only rows with `time_ms <= t`.
 *
 * @param {Object} options
 * @param {string} options.file    funding.csv
 * @param {number} options.from    inclusive, epoch ms (start of the first hour kept)
 * @param {number} options.to      exclusive, epoch ms (no hour that ends after it is kept)
 * @param {string} [options.evalDir]  holdout config folder (tests only)
 * @returns {Array<{time_ms: number, interest_1h: number, interest_8h: number}>}  oldest first
 */
function loadFundingRows({file, from, to, evalDir}) {
    holdout.assertRangeAllowed({from, to, purpose: 'research'}, {evalDir});
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(l => l.length > 0);
    if (lines[0] !== HEADER) {
        throw new Error(`Funding file ${file} must start with the header ${HEADER}`);
    }
    const rows = [];
    let previous = -Infinity;
    for (let i = 1; i < lines.length; i++) {
        const cells = lines[i].split(',');
        const time = Number(cells[0]);
        const rate1h = Number(cells[2]);
        if (!Number.isInteger(time) || time % HOUR_MS !== 0 || !Number.isFinite(rate1h) || time <= previous) {
            throw new Error(`Funding file ${file} line ${i + 1} is not a whole-hour row in time order`);
        }
        previous = time;
        if (time - HOUR_MS >= from && time <= to) {
            rows.push({time_ms: time, interest_1h: rate1h, interest_8h: Number(cells[1])});
        }
    }
    return rows;
}

/**
 * The broker's funding series for a replay: the rows of `loadFundingRows` as `{time_ms: hour start, rate: 8 x
 * interest_1h}`.
 * @param {Object} options
 * @param {string} options.file    funding.csv
 * @param {number} options.from    inclusive, epoch ms
 * @param {number} options.to      exclusive, epoch ms
 * @param {string} [options.evalDir]  holdout config folder (tests only)
 * @returns {{series: Array<{time_ms: number, rate: number}>, rows: number, first_ms: (number|null),
 *            last_ms: (number|null)}}
 */
function loadFundingSeries({file, from, to, evalDir}) {
    const series = loadFundingRows({file, from, to, evalDir}).map(r => ({time_ms: r.time_ms - HOUR_MS,
        rate: 8 * r.interest_1h}));
    return {series, rows: series.length, first_ms: series.length ? series[0].time_ms : null,
        last_ms: series.length ? series[series.length - 1].time_ms + HOUR_MS : null};
}

module.exports = {loadFundingSeries, loadFundingRows, HEADER, HOUR_MS};
