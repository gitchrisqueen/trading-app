/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Guards the six futures walk-forward configs (backtests/futures-sd/, issues #440 and #467) against the futures
 * pre-registration (docs/go-no-go/preregistration-futures.md, sections 1 to 5). The document is parsed, not copied:
 * every value that a config encodes is read from its text, so a change to either side fails here. Nothing runs a
 * backtest, reads market data or needs a CME dataset; the configs are only normalised and expanded into their windows.
 */

const fs = require('fs');
const path = require('path');

const wf = require('../src/backtest/walkforward');
const futuresRun = require('../src/backtest/futuresrun');
const {DEFAULT_PARAMS} = require('../src/engine/params');
const {TIMEFRAME_PRESETS} = require('../src/engine/market');
const {CELLS, START_EQUITY_USD} = require('../src/backtest/futuresscore');
const wfCommand = require('../scripts/backtest/walkforward');

const ROOT = path.join(__dirname, '..');
const DOC = fs.readFileSync(path.join(ROOT, 'docs', 'go-no-go', 'preregistration-futures.md'), 'utf8');
const RUN_DOC = fs.readFileSync(path.join(ROOT, 'docs', 'futures-run.md'), 'utf8');
const CONFIG_DIR = path.join(ROOT, 'backtests', 'futures-sd');
const BOUNDARY_ISO = '2025-12-01T00:00:00.000Z';

/** The text of one level-2 section ("## 3. ..." up to "## 4. ..."). */
function section(n) {
    const start = DOC.indexOf(`\n## ${n}. `);
    const end = DOC.indexOf(`\n## ${n + 1}. `);
    if (start < 0 || end < start) throw new Error(`The document has no section ${n}`);
    return DOC.slice(start, end);
}
const flat = (text) => text.replace(/\s+/g, ' ');
const must = (match, what) => {
    if (!match) throw new Error(`The document no longer says ${what}`);
    return match;
};

/** The cells of the table row of a section that starts with `| <label> |`. */
function tableRow(text, label) {
    const line = text.split('\n').find(l => l.trim().startsWith(`| ${label} |`));
    if (!line) throw new Error(`No table row "${label}"`);
    return line.split('|').slice(1, -1).map(c => c.trim());
}

const number = (text) => Number(text.replace(/[*,]/g, ''));

/** Every value a config encodes, read from the document's text. */
function expectedFromDocument() {
    const s1 = section(1);
    const s3 = section(3);
    const s4 = section(4);
    const s5 = section(5);
    const t3 = flat(s3);

    const p = Object.fromEntries(s3.split('\n').filter(l => /^\| P\d+ \|/.test(l))
        .map(l => l.split('|').slice(1, -1).map(c => c.trim())).map(c => [c[0], c[2]]));
    const gridValues = (cell) => must(/grid: ([\d., ]+)\*\*/.exec(cell), 'a grid').slice(1)[0]
        .split(',').map(x => Number(x.trim()));

    const specNames = must(/with (`[^;]*?) on `spec`/.exec(t3), 'the spec rule list')[1]
        .match(/`(\w+)`/g).map(x => x.replace(/`/g, ''));
    const fill = Object.fromEntries([...flat(tableRow(s1, 'Fill rules').join(' '))
        .matchAll(/`(fillRule|sameBarMode|restingGapFill): (\w+)`/g)].map(m => [m[1], m[2]]));

    const costs = {};
    for (const root of ['ES', 'NQ', 'GC']) {
        const row = must(s5.split('\n').find(l => l.startsWith(`  | ${root} |`)), `a fee row for ${root}`);
        const cells = row.split('|').map(c => c.trim());
        costs[root] = {fee: number(must(/\*\*(\d\.\d{2})\*\*/.exec(cells[4]), 'a fee')[1]),
            ticks: number(must(/\*\*(\d) ticks\*\*/.exec(cells[6]), 'a slippage')[1])};
    }

    const modeRow = tableRow(s4, '`mode`, `trainMonths`, `testMonths`')[1];
    const layout = must(/`rolling`, (\d{1,3}), (\d{1,3})/.exec(modeRow), 'a layout');
    const minRow = tableRow(s4, '`minTrainTrades`, `minTrainExpectancyR`')[1];
    const minTrain = must(/^(\d{1,4}), (\d{1,4})$/.exec(minRow), 'min trades');
    const foldText = must(/\| Folds \| ([^|]*)\|/.exec(flat(s4)), 'the Folds row')[1];
    const foldPattern = new RegExp('Fold 1 trains (\\S+) to (\\S+) and tests to (\\S+); ' +
        'fold 22 trains (\\S+) to (\\S+) and tests (\\S+) to (\\S+)\\.');
    const dates = must(foldPattern.exec(foldText), 'the fold dates').slice(1);
    const range = /Research window \| (\d{4}-\d{2}-\d{2}) 00:00 UTC to (\d{4}-\d{2}-\d{2}) 00:00 UTC/;
    const window = must(range.exec(flat(s1)), 'the research window');
    const order = [...t3.matchAll(/c0(\d) P3 (\d+) with (?:P18 )?(\d(?:\.\d{1,3})?)/g)]
        .map(m => ({id: Number(m[1]), otaTimeMaxBars: Number(m[2]), stopBufferAtr: Number(m[3])}));
    const daily = must(/`daily`: HTF the trade-date daily bar, ITF (\d{1,3}), LTF (\d{1,3}) minutes/.exec(flat(s1)),
        'daily');
    const hourly = must(/`hourly`: HTF (\d{1,3}), ITF (\d{1,3}), LTF (\d{1,3}) minutes/.exec(flat(s1)), 'hourly');

    return {
        p, specNames, fill, costs, order,
        exitPlan: must(/`exitPlan: '(\w+)'`/.exec(t3), 'exitPlan')[1],
        trailMode: must(/`trailMode: '(\w+)'`/.exec(t3), 'trailMode')[1],
        stopBufferTicks: Number(must(/`stopBufferTicks` (\d+)/.exec(t3), 'stopBufferTicks')[1]),
        grid: {otaTimeMaxBars: gridValues(p.P3), stopBufferAtr: gridValues(p.P18)},
        mode: 'rolling', trainMonths: Number(layout[1]), testMonths: Number(layout[2]),
        minTrainTrades: Number(minTrain[1]), minTrainExpectancyR: Number(minTrain[2]),
        selection: must(/`(profit_score)`/.exec(tableRow(s4, '`selection`')[1]), 'selection')[1],
        folds: Number(must(/^(\d+)\./.exec(foldText), 'the fold count')[1]), foldDates: dates,
        from: window[1], to: window[2],
        maxCandidates: Number(must(/sets `maxCandidates` (\d+)/.exec(t3), 'maxCandidates')[1]),
        parameterSets: Number(must(/\*\*The grid: 2 x 2 = (\d+) parameter sets\*\*/.exec(t3), 'the grid size')[1]),
        equity: number(must(/USD ([\d,]+) per cell/.exec(flat(s1)), 'the starting equity')[1]),
        presets: {daily: [Number(daily[1]), Number(daily[2])], hourly: hourly.slice(1).map(Number)},
    };
}

const read = (name) => JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, name), 'utf8'));
const fileOf = (cell) => `fsd-${cell.key}.walkforward.json`;
const day = (iso) => iso.slice(0, 10);

describe('the six futures walk-forward configs agree with the pre-registration', () => {
    const doc = expectedFromDocument();
    const raws = Object.fromEntries(CELLS.map(c => [c.key, read(fileOf(c))]));
    const configs = Object.fromEntries(CELLS.map(c => [c.key, wf.normaliseConfig(raws[c.key])]));
    const window = (cell, candidate, from, to) => wfCommand.windowConfig(configs[cell.key], candidate, {from, to});

    test('exactly the six cells of the document exist, one file each', () => {
        expect(fs.readdirSync(CONFIG_DIR).sort()).toEqual(CELLS.map(fileOf).sort());
        expect(CELLS.map(c => c.key))
            .toEqual(['es-daily', 'es-hourly', 'nq-daily', 'nq-hourly', 'gc-daily', 'gc-hourly']);
        for (const cell of CELLS) {
            const raw = raws[cell.key];
            expect(raw.family).toBe(`fsd-${cell.key}`);
            expect(raw.base.cmeFutures.root).toBe(cell.root);
            expect(raw.base.timeframes).toBe(cell.preset);
        }
    });

    test('the parser reads what the document says (so a failure below is not an empty comparison)', () => {
        expect(doc.p).toMatchObject({P1: '9', P2: '8; 7 is no trade', P4: '2.0', P10: '0.25', P17: '0.01', P19: '3'});
        expect(doc.grid).toEqual({otaTimeMaxBars: [6, 3], stopBufferAtr: [0.1, 0.25]});
        expect(doc.order).toHaveLength(4);
        expect(doc.specNames).toEqual(['contextRules', 'zoneDetection', 'freshnessRules', 'scoringRules', 'sizingMode',
            'exitRules', 'marketSetup']);
        expect(doc.equity).toBe(1000000);
        expect(doc.folds).toBe(22);
    });

    test('a config has no key the document does not fix, and none is missing', () => {
        for (const cell of CELLS) {
            const raw = raws[cell.key];
            expect(Object.keys(raw).sort()).toEqual(['base', 'family', 'from', 'grid', 'maxCandidates',
                'minTrainExpectancyR', 'minTrainTrades', 'mode', 'purpose', 'selection', 'testMonths', 'to',
                'trainMonths']);
            expect(Object.keys(raw.base).sort()).toEqual(['broker', 'cmeFutures', 'contextRules', 'exitPlan',
                'exitRules', 'freshnessRules', 'marketSetup', 'otaConfirmMinScore', 'otaLimitMinScore',
                'otaProfitFullR', 'otaProfitPartR', 'otaStackGapFraction', 'scoreMode', 'scoringRules', 'sizingMode',
                'startingEquity', 'stopBufferTicks', 'timeframes', 'trailMode', 'zoneDetection']);
            expect(Object.keys(raw.base.cmeFutures).sort()).toEqual(['dataset', 'feePerSideUsd', 'root']);
            expect(Object.keys(raw.base.broker).sort())
                .toEqual(['fillRule', 'restingGapFill', 'sameBarMode', 'slippageTicks']);
            expect(Object.keys(raw.grid).sort()).toEqual(['otaTimeMaxBars', 'stopBufferAtr']);
        }
    });

    test('the six configs differ only in family, purpose, root, fee and preset', () => {
        const strip = (raw) => {
            const copy = JSON.parse(JSON.stringify(raw));
            delete copy.family;
            delete copy.purpose;
            delete copy.base.cmeFutures.root;
            delete copy.base.cmeFutures.feePerSideUsd;
            delete copy.base.timeframes;
            return copy;
        };
        const first = strip(raws['es-daily']);
        for (const cell of CELLS) expect(strip(raws[cell.key])).toEqual(first);
    });

    test('the dataset is the folder the run page names, the same in every cell', () => {
        const named = must(/"dataset": "([^"]+)"/.exec(RUN_DOC), 'a dataset folder')[1];
        for (const cell of CELLS) expect(raws[cell.key].base.cmeFutures.dataset).toBe(named);
    });

    test('the layout, window, selection and caps are the document\'s (section 4)', () => {
        const [t1, e1, s1, t22, e22, s22, x22] = doc.foldDates;
        for (const cell of CELLS) {
            const config = configs[cell.key];
            expect(raws[cell.key]).toMatchObject({mode: doc.mode, trainMonths: doc.trainMonths,
                testMonths: doc.testMonths, selection: doc.selection, minTrainTrades: doc.minTrainTrades,
                minTrainExpectancyR: doc.minTrainExpectancyR, maxCandidates: doc.maxCandidates, from: doc.from,
                to: doc.to});
            expect(config.to).toBe(BOUNDARY_ISO);
            expect(config.candidates).toHaveLength(doc.parameterSets);
            expect(config.maxCandidates).toBe(doc.parameterSets);
            const folds = wf.buildFolds(config);
            expect(folds).toHaveLength(doc.folds);
            expect([folds[0].train_from, folds[0].train_to, folds[0].test_to].map(day)).toEqual([t1, e1, s1]);
            const last = folds[folds.length - 1];
            expect([last.train_from, last.train_to, last.test_from, last.test_to].map(day))
                .toEqual([t22, e22, s22, x22]);
            for (const f of folds) expect(f.test_to_ms).toBeLessThanOrEqual(Date.parse(BOUNDARY_ISO));
        }
    });

    test('the grid and its candidate order are the document\'s, identical in every cell (B2 columns follow it)', () => {
        expect(doc.order.map(o => o.id)).toEqual([1, 2, 3, 4]);
        for (const cell of CELLS) {
            expect(raws[cell.key].grid).toEqual(doc.grid);
            const config = configs[cell.key];
            expect(config.candidates.map(c => c.id)).toEqual(['c01', 'c02', 'c03', 'c04']);
            expect(config.candidates.map(c => c.overrides)).toEqual(doc.order
                .map(o => ({otaTimeMaxBars: o.otaTimeMaxBars, stopBufferAtr: o.stopBufferAtr})));
        }
    });

    test('every window of every candidate resolves to the document\'s fixed parameters (section 3)', () => {
        const fixed = {
            scoreMode: 'ota', exitRules: 'spec', exitPlan: doc.exitPlan, trailMode: doc.trailMode,
            stopBufferTicks: doc.stopBufferTicks, otaLimitMinScore: Number(doc.p.P1),
            otaConfirmMinScore: parseInt(doc.p.P2, 10), otaProfitPartR: Number(doc.p.P4),
            otaProfitFullR: Number(doc.p.P19), otaStackGapFraction: parseFloat(doc.p.P7), venue: 'cme',
            startingEquity: doc.equity,
        };
        for (const name of doc.specNames) fixed[name] = 'spec';
        for (const cell of CELLS) {
            const config = configs[cell.key];
            for (const candidate of config.candidates) {
                for (const f of wf.buildFolds(config)) {
                    for (const [from, to] of [[f.train_from, f.train_to], [f.test_from, f.test_to]]) {
                        const w = window(cell, candidate, from, to);
                        expect(w).toMatchObject(fixed);
                        expect(w).toMatchObject({instrument: `${cell.root}-DATED`, from, to,
                            otaTimeMaxBars: candidate.overrides.otaTimeMaxBars,
                            stopBufferAtr: candidate.overrides.stopBufferAtr});
                        expect(w.broker).toEqual({fillRule: doc.fill.fillRule, sameBarMode: doc.fill.sameBarMode,
                            restingGapFill: doc.fill.restingGapFill, slippageTicks: doc.costs[cell.root].ticks});
                        expect(w.cmeFutures.feePerSideUsd).toBe(doc.costs[cell.root].fee);
                    }
                }
            }
        }
    });

    test('the parameters a config cannot set are the engine defaults the document names (P10, P17, P19)', () => {
        expect(DEFAULT_PARAMS.confirmationMaxSlipR).toBe(Number(doc.p.P10));
        expect(DEFAULT_PARAMS.riskPct).toBe(Number(doc.p.P17));
        expect(DEFAULT_PARAMS.minRewardRiskRatio).toBe(Number(doc.p.P19));
    });

    test('Plan #2 is refused on every cell (P21), and an ota key off the ota mode is refused', () => {
        for (const cell of CELLS) {
            const config = configs[cell.key];
            const f = wf.buildFolds(config)[0];
            const plan2 = JSON.parse(JSON.stringify(config));
            plan2.base.exitPlan = 'plan2';
            expect(() => wfCommand.windowConfig(plan2, config.candidates[0], {from: f.test_from, to: f.test_to}))
                .toThrow(/plan2|Plan #2/i);
            const off = JSON.parse(JSON.stringify(raws[cell.key]));
            off.base.scoreMode = 'threshold';
            expect(() => wf.normaliseConfig(off)).toThrow(/needs scoreMode 'ota'/);
        }
    });

    test('fees and slippage are the pre-registered ones, and the run code holds the same numbers', () => {
        expect(doc.costs).toEqual({ES: {fee: 2.3, ticks: 2}, NQ: {fee: 2.3, ticks: 2}, GC: {fee: 2.55, ticks: 2}});
        for (const cell of CELLS) {
            const base = raws[cell.key].base;
            expect(base.cmeFutures.feePerSideUsd).toBe(doc.costs[cell.root].fee);
            expect(base.broker.slippageTicks).toBe(doc.costs[cell.root].ticks);
            expect(futuresRun.PREREGISTERED_COSTS[cell.root]).toEqual({feePerSideUsd: doc.costs[cell.root].fee,
                slippageTicks: doc.costs[cell.root].ticks});
        }
    });

    test('every cell starts every window with USD 1,000,000 (#467), the number the scoring also uses', () => {
        expect(START_EQUITY_USD).toBe(doc.equity);
        expect(futuresRun.PREREGISTERED_EQUITY_USD).toBe(doc.equity);
        for (const cell of CELLS) {
            expect(raws[cell.key].base.startingEquity).toBe(doc.equity);
            expect(configs[cell.key].base.startingEquity).toBe(doc.equity);
        }
    });

    test('the presets are the roles the document gives the daily and hourly cells', () => {
        expect(TIMEFRAME_PRESETS.daily)
            .toMatchObject({HTF: '1D', ITF: doc.presets.daily[0], LTF: doc.presets.daily[1]});
        expect(TIMEFRAME_PRESETS.hourly).toMatchObject({HTF: doc.presets.hourly[0], ITF: doc.presets.hourly[1],
            LTF: doc.presets.hourly[2]});
        for (const cell of CELLS) {
            const f = wf.buildFolds(configs[cell.key])[0];
            const w = window(cell, configs[cell.key].candidates[0], f.test_from, f.test_to);
            const preset = TIMEFRAME_PRESETS[cell.preset];
            expect(w.timeframes).toMatchObject({HTF: preset.HTF, ITF: preset.ITF, LTF: preset.LTF});
        }
    });

    test('a config that reaches into the futures holdout is refused', () => {
        const late = JSON.parse(JSON.stringify(raws['es-daily']));
        late.to = '2025-12-02';
        expect(() => wf.normaliseConfig(late)).toThrow();
    });
});
