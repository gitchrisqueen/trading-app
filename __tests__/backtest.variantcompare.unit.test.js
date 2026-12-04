/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The variant comparison report (issue #106, docs/variant-comparison.md). The first test is the control: every
 * committed docs/reports/*-variant-comparison.md must equal a regeneration from the ledger records it pins. The rest
 * test the pure renderer and the command on temporary copies.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const vc = require('../src/backtest/variantcompare');
const cli = require('../scripts/backtest/variant-report');

test('every committed variant report equals a regeneration of its pinned inputs (else run npm run report:variants)',
    () => {
        const result = cli.check();
        if (!result.ok) throw new Error(result.message);
        expect(result.problems).toEqual([]);
    });

describe('figures from the ledger', () => {
    test('interval and smallest detectable edge use the plain standard error and the t value', () => {
        const iv = vc.interval(4, 0.5, 2);
        // t(0.975, 3) = 3.182, se = 1
        expect(iv.low).toBeCloseTo(0.5 - 3.182, 3);
        expect(iv.high).toBeCloseTo(0.5 + 3.182, 3);
        expect(iv.mde).toBeCloseTo(3.182 + 0.8416, 3);
        expect(vc.interval(1, 0.5, 2)).toEqual({low: null, high: null, mde: null});
        expect(vc.interval(5, null, 1).mde).toBeNull();
        expect(vc.interval(5, 0.1, 0).mde).toBeNull();
    });

    test('weekly-close drawdown is the largest fall of cumulative R, from a start of 0', () => {
        expect(vc.weeklyDrawdownR({values: [1, -3, 2, -1]})).toBe(3);
        expect(vc.weeklyDrawdownR({values: [-1, -1]})).toBe(2);
        expect(vc.weeklyDrawdownR({values: [1, 2]})).toBe(0);
        expect(vc.weeklyDrawdownR(null)).toBeNull();
    });

    test('an epoch names the boundaries a commit holds and lacks, in merge order', () => {
        expect(vc.epochLabel({149: false, 145: false, 184: false, 207: false})).toBe('before #149, #145, #184, #207');
        expect(vc.epochLabel({149: true, 145: true, 184: true, 207: false}))
            .toBe('with #149, #145, #184; without #207');
        expect(vc.epochLabel({149: true, 145: true, 184: true, 207: true})).toBe('with #149, #145, #184, #207');
    });
});

const ONE = {from: '2024-12-01T00:00:00.000Z', to: '2025-12-01T00:00:00.000Z'};
const FULL = {from: '2019-05-01T00:00:00.000Z', to: '2025-12-01T00:00:00.000Z'};
const ALL = {149: true, 145: true, 184: true, 207: true};
let seq = 0;
function row(over) {
    seq += 1;
    return Object.assign({trial_id: `tr_${String(seq).padStart(16, '0')}`, family: 'zone-baseline',
        run_id: `run-${seq}`,
        status: 'finished', amended: false, commit: 'c'.repeat(40), instrument: 'BTC-PERPETUAL',
        timeframe_preset: 'daily', n_trades: 40, mean_r: -0.2, sd_r: 1, r_sha256: 'a', strategy: 'zones',
        weekly_r: {values: [-1, 2, -4]}}, ONE, over);
}
function boardFor(rows, promotedIds = []) {
    return {trials: {n: rows.length}, inputs: {holdout_start: '2025-12-01T00:00:00.000Z'},
        entries: rows.map(r => ({id: r.trial_id, note: r.note || null, promotion: promotedIds.includes(r.trial_id) ?
            {promoted: true, failed: []} : {promoted: false, failed: [{condition: 'out_of_sample'}]}}))};
}
function render(rows, extra = {}) {
    return vc.renderReport(Object.assign({rows, board: boardFor(rows), halts: {trials: {}},
        epochs: {['c'.repeat(40)]: ALL}, snapshot: {date: '2026-12-04', ledger: {'x.jsonl': {records: 3, head: 'h'}},
            cards: {}}, date: '2026-12-04'}, extra));
}

describe('renderReport', () => {
    test('states that nothing is promoted, or names what is', () => {
        const rows = [row()];
        expect(render(rows)).toContain('As of this report, no entry is promoted.');
        expect(render(rows, {board: boardFor(rows, [rows[0].trial_id])}))
            .toContain(`**Promoted: 1 of 1 leaderboard entries.** Promoted: ${rows[0].trial_id}.`);
    });

    test('says plainly how many full-range zone trials halted, how many in 2019, and the latest halt', () => {
        const a = row(FULL);
        const b = row(Object.assign({family: 'v02-slow-trend'}, FULL, {from: '2019-06-17T00:00:00.000Z'}));
        const halt = date => ({run_id: 'x', source: 's', halt: {limit: 'drawdown', date, drawdown_pct: 15.2}});
        const both = {trials: {[a.trial_id]: halt('2019-06-03'), [b.trial_id]: halt('2019-07-01')}};
        expect(render([a, b], {halts: both})).toContain('**Full range:** 2 of 2 finished full-range zone trials ' +
            'halted on the drawdown limit (every one in this snapshot): 2 during 2019, the latest on 2019-07-01.');
        const late = {trials: {[a.trial_id]: halt('2019-06-03'), [b.trial_id]: halt('2021-01-04')}};
        expect(render([a, b], {halts: late})).toContain('(every one in this snapshot): 1 during 2019, the latest on ' +
            '2021-01-04.');
        const one = {trials: {[a.trial_id]: halt('2019-06-03')}};
        expect(render([a, b], {halts: one})).toContain('1 of 2 finished full-range zone trials halted on the ' +
            'drawdown limit: 1 during 2019, the latest on 2019-06-03.');
        expect(render([a])).toContain('0 of 1 finished full-range zone trials halted on the drawdown limit.');
        expect(render([a, b])).toContain('| `BTC-PERPETUAL` `daily` from 2019-06-17 |');
        expect(render([row(Object.assign({}, FULL, {from: '2019-07-02T00:00:00.000Z'}))]))
            .toContain('1 trials ran on other ranges');
        expect(render([row()])).toContain('no zone configuration has a finished full-range trial');
    });

    test('pairs a variant with the one baseline of its commit and flags an identical R series', () => {
        const base = row();
        const same = row({family: 'v04-funding-decile'});
        const diff = row({family: 'v02-slow-trend', r_sha256: 'b'});
        const other = row({family: 'v03-zone-break', commit: 'd'.repeat(40)});
        const text = render([base, same, diff, other], {epochs: {['c'.repeat(40)]: ALL, ['d'.repeat(40)]: ALL}});
        expect(text).toContain(`\`${base.trial_id}\`, identical R series |`);
        expect(text).toMatch(new RegExp(`\\| \`${base.trial_id}\` \\| no \\(A\\) \\|`));
        expect(text).toContain(`| \`${base.trial_id}\`, identical R series (another commit, same epoch; 1 with ` +
            'this R series) |');
        expect(render([base, row(), row({family: 'v02-slow-trend'})])).toContain('| 2 baselines on this commit |');
        const before = {149: true, 145: true, 184: true, 207: false};
        expect(render([base, other], {epochs: {['c'.repeat(40)]: ALL, ['d'.repeat(40)]: before}}))
            .toContain('| none in this epoch |');
        const base2 = row({commit: 'e'.repeat(40), r_sha256: 'z'});
        expect(render([base, base2, other], {epochs: {['c'.repeat(40)]: ALL, ['d'.repeat(40)]: ALL,
            ['e'.repeat(40)]: ALL}})).toContain('| 2 baselines in this epoch differ |');
    });

    test('marks small samples, rows with no R trades, halts and missing halt records', () => {
        const small = row({n_trades: 5});
        const bench = row({family: 'v05-tsmom', strategy: 'tsmom', n_trades: 0, mean_r: null, sd_r: null,
            note: 'no trades with an R multiple'});
        const halted = row();
        const halts = {trials: {[halted.trial_id]: {run_id: 'x', source: 's', halt: {limit: 'drawdown',
            date: '2025-01-21', drawdown_pct: null, note: 'a trade open'}}, [small.trial_id]: {run_id: 'x',
            source: 's', halt: null}}};
        const text = render([small, bench, halted], {halts});
        expect(text).toMatch(/\(small\) \| [0-9.]+ \(small\) \|/);
        expect(text).toContain('| n/a (no R trades) | n/a | n/a | not recorded |');
        expect(text).toContain('| drawdown, 2025-01-21 (a trade open) |');
        expect(text).toContain('| none |');
        expect(text).toContain('Of 2 finished trials with an interval, the 95% t interval lies wholly above zero ' +
            'for 0 (0 distinct R series, 0 with fewer than 30 trades) and wholly below zero for 0 (0 distinct');
        const sure = row({mean_r: 1, sd_r: 0.1});
        const lost = row({mean_r: -1, sd_r: 0.1});
        expect(render([sure, lost])).toContain('wholly above zero for 1 (1 distinct R series, 0 with fewer than 30 ' +
            'trades) and ' +
            'wholly below zero for 1 (1 distinct R series, 0 with fewer than 30 trades);');
        expect(text).toContain(`- \`${bench.trial_id}\`: no trades with an R multiple`);
    });

    test('lists unfinished trials of a range, counts the rest, and refuses a commit with no epoch', () => {
        const rows = [row({status: 'abandoned'}), row(FULL), row({from: '2025-03-01T00:00:00.000Z'}),
            row({amended: true, from: null, to: null})];
        const text = render(rows);
        expect(text).toContain('Started on this range without a result');
        expect(text).toContain('2 trials ran on other ranges or were amended (no range): `zone-baseline` 2.');
        expect(() => render([row({commit: 'e'.repeat(40)})])).toThrow(/No engine epoch/);
    });

    test('a family name outside the ledger alphabet is escaped, not quoted', () => {
        expect(render([row({family: 'a|b'})])).toContain('| a\\|b |');
    });
});

describe('validateHalts', () => {
    test('accepts a record that matches the ledger and names each problem', () => {
        const r = row();
        const ok = {trials: {[r.trial_id]: {run_id: r.run_id, source: 's', halt: {date: '2025-01-21'}}}};
        expect(vc.validateHalts(ok, [r])).toEqual([]);
        const bad = {trials: {
            tr_unknown: {run_id: 'x', source: 's', halt: null},
            [r.trial_id]: {run_id: 'other', source: 's', halt: null},
        }};
        expect(vc.validateHalts(bad, [r])).toEqual([`${r.trial_id}: run id other is not the ledger's ${r.run_id}`,
            'tr_unknown: not a finished trial of the ledger']);
        const late = {trials: {[r.trial_id]: {run_id: r.run_id, source: 's', halt: {date: '2025-12-01'}}}};
        expect(vc.validateHalts(late, [r])[0]).toMatch(/outside the trial's range/);
        const nosource = {trials: {[r.trial_id]: {run_id: r.run_id, halt: null}}};
        expect(vc.validateHalts(nosource, [r])).toEqual([`${r.trial_id}: no source`]);
        expect(vc.validateHalts({}, [r])).toEqual([]);
    });
});

describe('the command', () => {
    const REPO = path.resolve(__dirname, '..');
    const LEDGER_FILES = ['v04-funding-decile.jsonl', 'v05a-tsmom-benchmark.jsonl'];
    let tmp;
    let dirs;
    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'variant-report-test-'));
        fs.mkdirSync(path.join(tmp, 'reports'));
        fs.mkdirSync(path.join(tmp, 'cards'));
        // Two ledger files keep the leaderboard rebuild fast: one-year pairs, abandoned full-range runs, a benchmark
        fs.mkdirSync(path.join(tmp, 'trials'));
        for (const f of LEDGER_FILES) {
            fs.copyFileSync(path.join(REPO, 'eval', 'trials', f), path.join(tmp, 'trials', f));
        }
        const halts = JSON.parse(fs.readFileSync(cli.DEFAULTS.haltsFile, 'utf8'));
        const keep = Object.keys(halts.trials).filter(id => ['v04-on-1y', 'v04-off-1y', 'v05a-ls-945d378',
            'v05a-lo-945d378'].includes(halts.trials[id].run_id));
        expect(keep).toHaveLength(4);
        halts.trials = Object.fromEntries(keep.map(id => [id, halts.trials[id]]));
        fs.writeFileSync(path.join(tmp, 'halts.json'), JSON.stringify(halts));
        // A fixed epoch source stands in for git: the CI checkout is shallow, so ancestry is not there
        const fixed = commits => Object.fromEntries(commits.map(c => [c, {149: true, 145: true, 184: false,
            207: false}]));
        dirs = {trialsDir: path.join(tmp, 'trials'), cardsDir: path.join(tmp, 'cards'),
            reportsDir: path.join(tmp, 'reports'), haltsFile: path.join(tmp, 'halts.json'), epochsFor: fixed};
    });
    afterEach(() => fs.rmSync(tmp, {recursive: true, force: true}));

    test('writes a report, keeps the hand-written parts, and a later trial does not make it stale', () => {
        const file = cli.write('2026-12-04', dirs);
        expect(cli.check(dirs).ok).toBe(true);
        const text = fs.readFileSync(file, 'utf8');
        fs.writeFileSync(file, `${text}Hand-written note.\n`);
        cli.write('2026-12-04', dirs);
        expect(fs.readFileSync(file, 'utf8')).toMatch(/Hand-written note\.\n$/);
        // A ledger file added after the snapshot is not part of it
        fs.writeFileSync(path.join(dirs.trialsDir, 'later-writer.jsonl'), '');
        expect(cli.check(dirs)).toEqual({ok: true, problems: [], message: 'The variant reports are current.'});
    });

    test('a hand edit, a cut ledger, a changed card, a bad epoch and a missing snapshot each fail the check', () => {
        fs.writeFileSync(path.join(dirs.cardsDir, 'tr_0000000000000000.json'), '{}');
        const file = cli.write('2026-12-04', dirs);
        const text = fs.readFileSync(file, 'utf8');
        const expectFail = (pattern) => {
            const result = cli.check(dirs);
            expect(result.ok).toBe(false);
            expect(result.message).toMatch(pattern);
        };
        fs.writeFileSync(file, text.replace('| no (A) |', '| yes |'));
        expectFail(/differs from a regeneration/);
        fs.writeFileSync(file, text.replace('"207":false', '"207":true'));
        expectFail(/disagree with git ancestry/);
        fs.writeFileSync(file, text.replace(/<!-- snapshot .* -->/, ''));
        expectFail(/no snapshot line/);
        fs.writeFileSync(file, text.replace(cli.END, ''));
        expectFail(/markers are missing/);
        fs.writeFileSync(file, text);
        fs.writeFileSync(path.join(dirs.cardsDir, 'tr_0000000000000000.json'), '{"x":1}');
        expectFail(/changed since the snapshot/);
        fs.writeFileSync(path.join(dirs.cardsDir, 'tr_0000000000000000.json'), '{}');
        const ledger = path.join(dirs.trialsDir, 'v04-funding-decile.jsonl');
        const lines = fs.readFileSync(ledger, 'utf8').split('\n');
        fs.writeFileSync(ledger, `${lines.slice(0, -2).join('\n')}\n`);
        expectFail(/no longer starts with the pinned/);
    });

    test('runs from the command line and refuses bad arguments and missing history', () => {
        const said = [];
        expect(cli.run(['--date', '2026-12-04'], m => said.push(m), dirs)).toBe(0);
        expect(cli.run(['--check'], m => said.push(m), dirs)).toBe(0);
        expect(said[1]).toBe('The variant reports are current.');
        fs.writeFileSync(path.join(dirs.reportsDir, '2026-12-05-variant-comparison.md'), 'no markers');
        expect(cli.run(['--check'], m => said.push(m), dirs)).toBe(1);
        expect(() => cli.run([], () => {}, dirs)).toThrow(/Usage/);
        expect(() => cli.write('04-12-2026', dirs)).toThrow(/Usage/);
        expect(() => cli.write('2026-12-04', Object.assign({}, dirs, {cwd: tmp, epochsFor: undefined})))
            .toThrow(/full git history/);
        expect(cli.epochsFromGit(['0'.repeat(40)], tmp)).toBeNull();
        fs.writeFileSync(path.join(dirs.trialsDir, 'bad name.jsonl'), '');
        expect(() => cli.snapshotOf(dirs)).toThrow(/does not verify/);
    });

    // Needs the full history: a shallow checkout (CI) has no ancestry, which the command reports as null
    const shallow = (() => {
        try {
            return require('child_process').execFileSync('git', ['rev-parse', '--is-shallow-repository'],
                {cwd: REPO}).toString().trim() !== 'false';
        } catch (error) {
            return true;
        }
    })();
    (shallow ? test.skip : test)('reads the epochs from git ancestry of the boundary merges', () => {
        expect(cli.epochsFromGit(['c466503d31365272da14f9e7d99f027923e5cbeb',
            '6e24b49402fa7fc0c999b4f853fe7b3c2fd14612'])).toEqual({
            'c466503d31365272da14f9e7d99f027923e5cbeb': {149: true, 145: true, 184: true, 207: true},
            '6e24b49402fa7fc0c999b4f853fe7b3c2fd14612': {149: true, 145: true, 184: false, 207: false},
        });
    });

    test('refuses to write when a halt record does not match the ledger', () => {
        const halts = path.join(tmp, 'halts.json');
        fs.writeFileSync(halts, JSON.stringify({trials: {tr_nope: {run_id: 'x', source: 's', halt: null}}}));
        expect(() => cli.write('2026-12-04', Object.assign({haltsFile: halts}, dirs))).toThrow(/tr_nope/);
    });
});
