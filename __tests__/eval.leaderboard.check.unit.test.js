/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const cli = require('../scripts/eval/leaderboard');
const lb = require('../src/backtest/leaderboard');
const sc = require('../src/backtest/scorecard');
const trials = require('../src/backtest/trials');
const fx = require('./fixtures/leaderboard');

let live;
beforeAll(() => { live = cli.generate(); });

test('the live ledger generates identical JSON and Markdown twice', () => {
    const second = cli.generate();
    expect(second.json).toBe(live.json);
    expect(second.markdown).toBe(live.markdown);
});

test('the live leaderboard counts every ledger record', () => {
    const {records} = trials.loadLedgers(cli.DEFAULTS.trialsDir);
    const {board} = live;
    const startedOrAmended = records.filter(record => record.stage === 'started' || record.stage === 'amend');
    expect(board.trials.started).toBe(startedOrAmended.length);
    expect(board.inputs.ledger_files.reduce((sum, file) => sum + file.records, 0)).toBe(records.length);
    expect(board.trials.n).toBe(board.trials.distinct_configurations);
});

test('the fixture pins counts, statistics and the promotion outcome of a scored run', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaderboard-check-'));
    try {
        const {trialsDir, trades} = fx.buildLedger(dir);
        const rows = fx.rowsByRun(trialsDir);
        const row = rows.get('run-a');
        const row2 = rows.get('run-a2');
        const baselines = fx.baselinesFor(row, trades.a);
        const sha = fx.sha256(JSON.stringify(baselines));
        const card = sc.buildRunCard({scoreDoc: fx.scoreDocFor(row, row2, sha), row, trades: trades.a,
            row2, trades2: trades.a2, baselines, baselinesSha256: sha});
        const holdoutStart = '2025-12-01T00:00:00.000Z';
        const board = lb.buildLeaderboard({view: trials.loadLedgers(trialsDir),
            cards: [{file: sc.cardFileName(card), text: JSON.stringify(card)}],
            holdoutStart, holdoutStartMs: Date.parse(holdoutStart)});

        expect(board.summary).toEqual({entries: 4, promoted: 0, refused_cards: 0, scored: 1});
        expect(board.trials).toEqual({
            n: 5, n_definition: 'family, strategy, parameter hash, plain-run window, and repeat or result evidence',
            distinct_configurations: 5, new_trials: 8, duplicate_records: 3, started: 8, finished: 7,
            failed: 1, abandoned: 0, amended: 0, repeats: 0, param_sets: 4, variants: 4, walk_forwards: 1,
        });
        const run = JSON.parse(lb.stableStringify(board)).entries.find(entry => entry.run_id === 'run-a');
        expect(run.score.value).toBe(0.254551790525);
        expect(run.statistics.dsr).toEqual({passes: true, status: 'ok', trials: 5, value: 0.999913380512});
        expect(run.promotion.promoted).toBe(false);
        expect(run.promotion.failed.map(failure => failure.condition)).toEqual([
            'out_of_sample', 'walk_forward_complete', 'floor_min_trades', 'floor_year_concentration',
            'backtest_overfitting', 'spa_random_entry',
        ]);
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
});
