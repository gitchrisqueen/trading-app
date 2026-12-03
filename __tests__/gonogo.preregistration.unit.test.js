/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Guards the go/no-go pre-registration (docs/go-no-go/preregistration.md, issue #172) against drift: every config it
 * names exists, parses, passes the run and walk-forward commands' own config checks for every window, stays under the
 * candidate cap and out of the holdout, and matches the document's fold arithmetic and grid. Nothing here runs a
 * backtest or reads market data.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const wf = require('../src/backtest/walkforward');
const {assertRangeAllowed} = require('../src/backtest/holdout');
const run = require('../scripts/backtest/run');
const wfCommand = require('../scripts/backtest/walkforward');

const ROOT = path.join(__dirname, '..');
const DOC = path.join(ROOT, 'docs', 'go-no-go', 'preregistration.md');
const CONFIG_DIR = path.join(ROOT, 'backtests', 'go-no-go');
const TRIALS_DIR = path.join(ROOT, 'eval', 'trials');
const HOLDOUT = JSON.parse(fs.readFileSync(path.join(ROOT, 'eval', 'holdout.json'), 'utf8'));
const HOLDOUT_MS = Date.parse(HOLDOUT.holdoutStart);

/** The text between two HTML comment markers of the document. */
function block(text, name) {
    const start = text.indexOf(`<!-- ${name}:start -->`);
    const end = text.indexOf(`<!-- ${name}:end -->`);
    if (start < 0 || end < start) throw new Error(`The document has no ${name} block`);
    return text.slice(start, end);
}

/** The JSON of the facts block. */
function factsFrom(text) {
    const m = /```json\n([\s\S]*?)\n```/.exec(block(text, 'gng-facts'));
    if (!m) throw new Error('The gng-facts block holds no json code block');
    return JSON.parse(m[1]);
}

function readConfig(name) {
    return JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, name), 'utf8'));
}

/** Every finding for one walk-forward config, as messages; empty when it agrees with the document. */
function walkForwardProblems(name, raw, expected, facts) {
    const problems = [];
    const config = wf.normaliseConfig(raw);
    const folds = wf.buildFolds(config);
    if (config.family !== expected.family) problems.push(`family ${config.family}, document ${expected.family}`);
    if (wf.configHash(config) !== expected.configSha256) problems.push(`config sha256 ${wf.configHash(config)}`);
    if (config.candidates.length > facts.candidateCap) problems.push(`${config.candidates.length} over the cap`);
    if (config.candidates.length !== expected.parameterSets) {
        problems.push(`${config.candidates.length} parameter sets, document ${expected.parameterSets}`);
    }
    if (config.maxCandidates !== expected.parameterSets) problems.push(`maxCandidates ${config.maxCandidates}`);
    if (folds.length !== expected.folds) problems.push(`${folds.length} folds, document ${expected.folds}`);
    const first = folds[0];
    const last = folds[folds.length - 1];
    if (first.train_from !== expected.firstTrainFrom) problems.push(`first train from ${first.train_from}`);
    if (first.test_from !== expected.firstTestFrom) problems.push(`first test from ${first.test_from}`);
    if (last.train_from !== expected.lastTrainFrom) problems.push(`last train from ${last.train_from}`);
    if (last.test_to !== expected.lastTestTo) problems.push(`last test to ${last.test_to}`);
    if (first.test_from !== facts.oosSpan.from || last.test_to !== facts.oosSpan.to) {
        problems.push('test windows do not span the document\'s out-of-sample span');
    }
    for (const f of folds) {
        if (f.test_to_ms > HOLDOUT_MS || f.train_to_ms > HOLDOUT_MS) {
            problems.push(`fold ${f.fold} reaches the holdout`);
        }
        for (const c of config.candidates) {
            // The command's own per-window check, as its preflight makes it before any trial is written
            wfCommand.windowConfig(config, c, {from: f.train_from, to: f.train_to});
            wfCommand.windowConfig(config, c, {from: f.test_from, to: f.test_to});
        }
    }
    return problems;
}

/** The trial records of every committed ledger file. */
function ledgerRecords() {
    const out = [];
    for (const file of fs.readdirSync(TRIALS_DIR).filter(f => f.endsWith('.jsonl'))) {
        for (const line of fs.readFileSync(path.join(TRIALS_DIR, file), 'utf8').split('\n')) {
            if (line.trim()) out.push(JSON.parse(line));
        }
    }
    return out;
}

const docText = fs.readFileSync(DOC, 'utf8');
const facts = factsFrom(docText);

describe('go/no-go pre-registration configs', () => {
    test('every config the document names exists and parses', () => {
        const named = Object.keys(facts.walkforwards).concat(Object.keys(facts.runs));
        for (const name of named) {
            expect(() => readConfig(name)).not.toThrow();
        }
    });

    test('the config folder holds only named configs (or ones the filled freeze block lists)', () => {
        const freeze = block(docText, 'freeze');
        const named = new Set(Object.keys(facts.walkforwards).concat(Object.keys(facts.runs)));
        const extra = fs.readdirSync(CONFIG_DIR).filter(f => !named.has(f) && !freeze.includes(f));
        expect(extra).toEqual([]);
    });

    test.each(Object.keys(facts.walkforwards))('%s matches the document and every window is a valid run', (name) => {
        expect(walkForwardProblems(name, readConfig(name), facts.walkforwards[name], facts)).toEqual([]);
    });

    test('the G1 candidates are the grid of section 2, in its order, the first being the spec default', () => {
        const config = wf.normaliseConfig(readConfig('g1-zones-spec.walkforward.json'));
        const grid = facts.g1Grid;
        const expected = [];
        for (const tier of grid.tier) {
            for (const exitPlan of grid.exitPlan) {
                for (const stopBufferAtr of grid.stopBufferAtr) expected.push({...tier, exitPlan, stopBufferAtr});
            }
        }
        expect(config.candidates.map(c => c.overrides)).toEqual(expected);
        expect(expected.length).toBe(facts.walkforwards['g1-zones-spec.walkforward.json'].parameterSets);
        expect(expected.length).toBeLessThanOrEqual(wf.MAX_CANDIDATES);
        expect(expected[0]).toEqual({scoreMode: 'threshold', entryMode: 'limit', exitPlan: 'plan1',
            stopBufferAtr: 0.1});
    });

    test('G1 holds every rule switch on spec and the reference every switch on legacy', () => {
        const switches = ['contextRules', 'zoneDetection', 'freshnessRules', 'scoringRules', 'sizingMode', 'exitRules',
            'marketSetup'];
        const spec = readConfig('g1-zones-spec.walkforward.json').base;
        const legacy = readConfig('g1-zones-legacy-reference.walkforward.json').base;
        for (const key of switches) {
            expect([key, spec[key]]).toEqual([key, 'spec']);
            expect([key, legacy[key]]).toEqual([key, 'legacy']);
        }
    });

    test('every zone walk-forward shares G1\'s data, costs and fold settings', () => {
        const g1 = readConfig('g1-zones-spec.walkforward.json');
        const shared = ['instrument', 'venue', 'data', 'fundingHistory', 'timeframes', 'broker', 'startingEquityBTC'];
        const folds = ['from', 'to', 'mode', 'trainMonths', 'testMonths', 'selection', 'minTrainTrades',
            'minTrainExpectancyR'];
        const names = fs.readdirSync(CONFIG_DIR).filter(f => f.endsWith('.walkforward.json'));
        for (const name of names) {
            const raw = readConfig(name);
            for (const key of shared) expect([name, key, raw.base[key]]).toEqual([name, key, g1.base[key]]);
            for (const key of folds) expect([name, key, raw[key]]).toEqual([name, key, g1[key]]);
        }
        expect(g1.base.broker).toEqual({fillRule: 'trade_through', slippageTicks: facts.costs.slippageTicks,
            sameBarMode: 'pessimistic', restingGapFill: 'limit', makerFee: facts.costs.makerFee,
            takerFee: facts.costs.takerFee});
    });

    test.each(Object.keys(facts.runs))('%s passes the run command checks and spans the OOS period', (name) => {
        const raw = readConfig(name);
        expect(raw.family).toBe(facts.runs[name].family);
        expect(typeof raw.purpose).toBe('string');
        const config = run.normaliseConfig(raw);
        expect(config.from).toBe(facts.oosSpan.from);
        expect(config.to).toBe(facts.oosSpan.to);
        expect(Date.parse(config.to)).toBeLessThanOrEqual(HOLDOUT_MS);
        expect(() => assertRangeAllowed({from: config.from, to: config.to})).not.toThrow();
    });

    test('each doubled-cost twin is its base with fees and slippage exactly doubled, and nothing else changed', () => {
        for (const [name, entry] of Object.entries(facts.runs)) {
            if (!entry.twinOf) continue;
            const twin = readConfig(name);
            const base = readConfig(entry.twinOf);
            expect(twin.broker.makerFee).toBeCloseTo(2 * base.broker.makerFee, 12);
            expect(twin.broker.takerFee).toBeCloseTo(2 * base.broker.takerFee, 12);
            expect(twin.broker.slippageTicks).toBe(2 * base.broker.slippageTicks);
            expect(twin.broker).toEqual({...base.broker, ...facts.costs2x});
            const strip = (c) => ({...c, family: null, purpose: null, broker: null});
            expect(strip(twin)).toEqual(strip(base));
        }
    });

    test('a research end inside the holdout is refused by the same checks', () => {
        const raw = {...readConfig('g1-zones-spec.walkforward.json'), to: '2026-03-01'};
        expect(() => wf.normaliseConfig(raw)).toThrow(/holdout/i);
        const runRaw = {...readConfig('g2-tsmom-long-short.run.json'), to: '2026-01-01'};
        const config = run.normaliseConfig(runRaw);
        expect(() => assertRangeAllowed({from: config.from, to: config.to})).toThrow(/holdout/i);
    });

    test('a grid over the cap is refused by the walk-forward command', () => {
        const raw = readConfig('g1-zones-spec.walkforward.json');
        const tooMany = Array.from({length: wf.MAX_CANDIDATES + 1}, (_, i) => ({stopBufferAtr: 0.1 + i / 1000}));
        expect(() => wf.normaliseConfig({...raw, candidates: tooMany, maxCandidates: undefined})).toThrow();
        expect(() => wf.normaliseConfig({...raw, candidates: raw.candidates.concat([{}])})).toThrow();
    });

    test('once the freeze block is filled, it lists the sha256 of every config file', () => {
        const freeze = block(docText, 'freeze');
        if (freeze.includes('(unfilled)')) return;
        const missing = fs.readdirSync(CONFIG_DIR).filter((name) => {
            const sha = crypto.createHash('sha256').update(fs.readFileSync(path.join(CONFIG_DIR, name))).digest('hex');
            return !freeze.includes(`\`${name}\` sha256 \`${sha}\``);
        });
        expect(missing).toEqual([]);
    });

    test('one guard call with the approval id covers both finalists; a second call is refused', () => {
        // A scratch copy of the eval folder, so the real access log is never written
        const evalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gng-holdout-'));
        try {
            fs.copyFileSync(path.join(ROOT, 'eval', 'holdout.json'), path.join(evalDir, 'holdout.json'));
            const approvalId = /\*\*`(ruling-[0-9a-z-]+)`\*\*/.exec(docText)[1];
            expect(approvalId).toBe('ruling-269-2026-12-03');
            // From the earliest warm-up start either finalist could need to the end of the holdout year (section 5)
            const range = {from: '2025-08-01T00:00:00Z', to: '2026-12-01T08:00:00Z', purpose: 'gonogo', approvalId};
            const opts = {evalDir, now: new Date('2026-12-10T00:00:00Z'), commitSha: 'a'.repeat(40)};
            const first = assertRangeAllowed(range, opts);
            expect(first.allowed).toBe(true);
            expect(first.repeat).toBe(false);
            expect(() => assertRangeAllowed(range, opts)).toThrow(expect.objectContaining({code: 'APPROVAL_REUSED'}));
        } finally {
            fs.rmSync(evalDir, {recursive: true, force: true});
        }
    });

    test('no go/no-go trial exists while the freeze block is unfilled', () => {
        const unfilled = block(docText, 'freeze').includes('(unfilled)');
        const gng = ledgerRecords().filter(r => typeof r.family === 'string' && r.family.startsWith('gng-'));
        if (unfilled) expect(gng.map(r => r.trial_id)).toEqual([]);
    });
});
