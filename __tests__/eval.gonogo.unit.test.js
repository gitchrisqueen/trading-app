/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The go/no-go holdout command (issue #196; docs/go-no-go/preregistration.md section 5; docs/eval-gonogo.md).
 *
 * The real holdout is never read here. Every test uses a scratch eval folder with its own boundary, synthetic bars (the
 * five-bar scenario of __tests__/fixtures) written to a scratch data folder, and a stubbed git. The repository's own
 * eval folder, access log and market data are never named, and the real approval id is never used.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const holdout = require('../src/backtest/holdout');
const gonogo = require('../src/backtest/gonogo');
const cli = require('../scripts/eval/gonogo');
const run = require('../scripts/backtest/run');
const {CSV_HEADER} = require('../src/backtest/barstore');
const {scenario, warmupSentinel, TIMEFRAMES} = require('./fixtures/backtest-scenario');
const {ZONE_LINE_EXITS} = require('./fixtures/harness');

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const FROZEN = 'f'.repeat(40);
const HEAD = 'e'.repeat(40);
const APPROVAL = 'scratch-approval-1';
const NOW = () => new Date('2026-12-05T10:00:00Z');

let root;
let evalDir;
let outDir;
let s;
let window;
let manifestPath;
let testNumber = 0;

const logPath = () => path.join(evalDir, 'holdout-access.jsonl');
const logLines = () => fs.readFileSync(logPath(), 'utf8').split('\n').filter(Boolean);
const configPath = (name) => path.join(root, 'backtests', 'go-no-go', name);

function writeConfig(name, extra = {}) {
    fs.writeFileSync(configPath(name), JSON.stringify(Object.assign({
        instrument: 'BTC-PERPETUAL', data: {manifest: manifestPath}, from: '2024-01-01', to: '2024-01-02',
        timeframes: TIMEFRAMES, broker: {fillRule: 'trade_through', slippageTicks: 2}, startingEquityBTC: 1,
        contextRules: 'legacy',
    }, ZONE_LINE_EXITS, extra)));
}

/** The freeze block line that lists a config with its sha256. */
const listed = (name) => `- \`${name}\` sha256 \`${sha256(fs.readFileSync(configPath(name)))}\``;

/** A pre-registration with a filled freeze block that lists the two configs. */
function docText({approval = APPROVAL, commit = FROZEN, unfilled = false, outside = 'after', files} = {}) {
    const lines = files || ['g1.run.json', 'g2.run.json'].map(listed);
    const body = unfilled ? '**FREEZE BLOCK - NOT YET FILLED.**\n- Frozen commit: (unfilled)' :
        [`- Frozen commit (master SHA the freeze PR branches from): ${commit}`,
            `- Approval id \`${approval}\`, issue #71 comment URL: https://example.test/comment`].concat(lines)
            .join('\n');
    return `# Pre-registration\n\n<!-- freeze:start -->\n${body}\n<!-- freeze:end -->\n\n${outside}\n`;
}

const gitStub = (doc, over = {}) => jest.fn((args) => {
    const handler = Object.assign({status: () => '', 'rev-parse': () => `${HEAD}\n`, 'merge-base': () => '',
        show: () => doc, diff: () => ''}, over)[args[0]];
    return handler(args);
});

/** Options of a run against the scratch folders. */
function options(extra = {}, over = {}) {
    testNumber += 1;
    const doc = extra.docText || docText();
    return Object.assign({g1: {config: configPath('g1.run.json')}, g2: {config: configPath('g2.run.json')},
        approvalId: APPROVAL, docText: doc, repoRoot: root, evalDir, window, out: path.join(root, `out${testNumber}`),
        print: () => {}, now: NOW, deps: Object.assign({git: gitStub(doc)}, over)}, extra);
}

beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gonogo-'));
    s = scenario();
    window = {from: s.replayFrom, to: s.end};
    fs.mkdirSync(configPath('.'), {recursive: true});
    const bars = [warmupSentinel(s.replayFrom)].concat(s.bars);
    const csv = [CSV_HEADER].concat(bars.map(b => [b.time, b.open, b.high, b.low, b.close, b.volume].join(',')))
        .join('\n') + '\n';
    fs.mkdirSync(path.join(root, 'data'));
    fs.writeFileSync(path.join(root, 'data', 'scenario.csv'), csv);
    manifestPath = path.join(root, 'data', 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify({resolution: '1', files: {'scenario.csv': {rows: bars.length,
        sha256: sha256(csv), from_ms: bars[0].time, to_ms: bars[bars.length - 1].time}}}));
    writeConfig('g1.run.json');
    writeConfig('g2.run.json', {broker: {fillRule: 'trade_through', slippageTicks: 3}});
});

beforeEach(() => {
    // A scratch eval folder whose boundary is before the scenario, so every load of it reaches into "the holdout"
    evalDir = fs.mkdtempSync(path.join(root, 'eval-'));
    fs.writeFileSync(path.join(evalDir, 'holdout.json'), JSON.stringify({holdoutStart: '2024-01-09T00:00:00.000Z',
        holdoutEnd: null, frozenAt: '2024-01-20'}));
    fs.writeFileSync(logPath(), '');
});

afterAll(() => {
    fs.rmSync(root, {recursive: true, force: true});
});

describe('one read for both finalists', () => {
    test('one guard call covers both runs; the loads inside it are granted, not logged', async () => {
        const spy = jest.spyOn(holdout, 'assertRangeAllowed');
        const opts = options();
        const {doc, text} = await gonogo.runGoNoGo(opts);
        const gonogoCalls = spy.mock.calls.filter(([request]) => request.purpose === 'gonogo');
        const grants = spy.mock.results.filter(r => r.value && r.value.granted);
        spy.mockRestore();
        expect(gonogoCalls).toHaveLength(1);
        expect(grants.length).toBeGreaterThanOrEqual(4);
        expect(logLines()).toHaveLength(1);
        const record = JSON.parse(logLines()[0]);
        expect(record).toMatchObject({approvalId: APPROVAL, purpose: 'gonogo', readCount: 1, repeat: false,
            commit: HEAD, to: new Date(window.to).toISOString()});
        expect(Date.parse(record.from)).toBe(Date.parse(doc.range.from));
        expect(Date.parse(record.from)).toBeLessThan(window.from);
        expect(doc.guard.seq).toBe(1);
        for (const goal of ['g1', 'g2']) {
            expect(doc.finalists[goal].status).toBe('finished');
            expect(doc.finalists[goal].halts).toEqual([]);
            expect(doc.finalists[goal].classification.result).toBe('too few trades to tell');
            expect(fs.existsSync(path.join(opts.out, `gng-holdout-a1-${goal}`, 'manifest.json'))).toBe(true);
        }
        expect(doc.writes_trial).toBe(false);
        expect(text).toContain('## G1: too few trades to tell');
        expect(text).toContain('| H1 |');
        expect(JSON.parse(fs.readFileSync(path.join(opts.out, 'gng-holdout-a1-result.json'), 'utf8')).guard.seq)
            .toBe(1);
    });

    test('a second invocation with the same approval id is refused before any bar is read', async () => {
        await gonogo.runGoNoGo(options());
        const before = fs.readFileSync(logPath(), 'utf8');
        const replay = jest.fn();
        const read = jest.spyOn(fs, 'readFileSync');
        const opts = options({}, {replay});
        await expect(gonogo.runGoNoGo(opts)).rejects.toThrow(expect.objectContaining({code: 'APPROVAL_REUSED'}));
        const barFiles = read.mock.calls.filter(([file]) => String(file).endsWith('.csv'));
        read.mockRestore();
        expect(barFiles).toHaveLength(0);
        expect(replay).not.toHaveBeenCalled();
        expect(fs.readFileSync(logPath(), 'utf8')).toBe(before);
        expect(fs.existsSync(opts.out)).toBe(false);
    });

    test('a read under another approval id is refused too: the holdout is spent', async () => {
        holdout.assertRangeAllowed({from: '2024-01-01', to: '2024-02-01', purpose: 'gonogo', approvalId: 'other'},
            {evalDir, now: NOW(), commitSha: HEAD});
        const replay = jest.fn();
        await expect(gonogo.runGoNoGo(options({}, {replay}))).rejects.toThrow(
            expect.objectContaining({code: 'HOLDOUT_SPENT'}));
        expect(replay).not.toHaveBeenCalled();
        expect(logLines()).toHaveLength(1);
    });

    test('a log that does not verify refuses', async () => {
        fs.writeFileSync(logPath(), 'not json\n');
        await expect(gonogo.runGoNoGo(options())).rejects.toThrow(expect.objectContaining({code: 'LOG_BROKEN'}));
    });

    test('a finalist that fails is not run with its error, never retried, and the other still completes', async () => {
        const calls = [];
        const failing = (config, hash, id, ...rest) => {
            calls.push(id);
            return id.endsWith('-g2') ? Promise.reject(new Error('data gap at 2024-01-10')) :
                run.replay(config, hash, id, ...rest);
        };
        const opts = options({}, {replay: failing});
        const {doc, text} = await gonogo.runGoNoGo(opts);
        expect(calls).toEqual(['gng-holdout-a1-g1', 'gng-holdout-a1-g2']);
        expect(doc.finalists.g1.status).toBe('finished');
        expect(doc.finalists.g2.status).toBe('not_run');
        expect(doc.finalists.g2.classification).toMatchObject({result: 'not run',
            reason: 'Error: data gap at 2024-01-10'});
        expect(text).toContain('## G2: not run');
        expect(text).toContain('The run did not finish: Error: data gap at 2024-01-10');
        expect(JSON.parse(fs.readFileSync(path.join(opts.out, 'gng-holdout-a1-g2', 'error.json'), 'utf8')).error)
            .toBe('Error: data gap at 2024-01-10');
        expect(logLines()).toHaveLength(1);
    });

    test('a failure before the run folder exists is also "not run"', async () => {
        const broken = () => {
            throw new Error('disk full');
        };
        const {doc} = await gonogo.runGoNoGo(options({g2: null}, {createRunDir: broken}));
        expect(doc.finalists.g1.classification).toMatchObject({result: 'not run', reason: 'Error: disk full'});
    });

    test('"none" for a finalist gives "not run" for it, and the other is the only read', async () => {
        const replay = jest.fn(run.replay);
        const {doc, text} = await gonogo.runGoNoGo(options({g2: {config: null}}, {replay}));
        expect(replay).toHaveBeenCalledTimes(1);
        expect(doc.finalists.g2.classification).toMatchObject({result: 'not run',
            reason: 'no finalist was given (none)'});
        expect(text).toContain('No finalist was given for this goal: not run.');
        expect(doc.finalists.g1.status).toBe('finished');
        expect(logLines()).toHaveLength(1);
    });

    test('no finalist at all reads nothing and does not call the guard', async () => {
        const replay = jest.fn();
        const {doc, text} = await gonogo.runGoNoGo(options({g1: null, g2: null}, {replay}));
        expect(replay).not.toHaveBeenCalled();
        expect(logLines()).toHaveLength(0);
        expect(doc.guard).toBeNull();
        expect(doc.range).toBeNull();
        expect(text).toContain('## G1: not run');
        expect(text).toContain('## G2: not run');
    });

    test('refuses before the guard when the output exists, the data is too short or a config is bad', async () => {
        const replay = jest.fn();
        const opts = options({}, {replay});
        fs.mkdirSync(path.join(opts.out, 'gng-holdout-a1-g2'), {recursive: true});
        await expect(gonogo.runGoNoGo(opts)).rejects.toThrow(expect.objectContaining({code: 'OUTPUT_EXISTS'}));
        const late = path.join(root, 'late.json');
        fs.writeFileSync(late, JSON.stringify({files: {'x.csv': {from_ms: window.to}}}));
        const first = path.join(root, 'first.json');
        fs.writeFileSync(first, JSON.stringify({first_bar_ms: window.to}));
        const empty = path.join(root, 'empty.json');
        fs.writeFileSync(empty, JSON.stringify({}));
        const manifests = [['first', first, /starts at 20/], ['empty', empty, /starts at nowhere/]];
        for (const [name, manifest, text] of manifests) {
            writeConfig(`${name}.run.json`, {data: {manifest}});
            const doc = docText({files: [listed(`${name}.run.json`)]});
            await expect(gonogo.runGoNoGo(options({docText: doc, g1: {config: configPath(`${name}.run.json`)},
                g2: null}, {replay}))).rejects.toThrow(text);
        }
        writeConfig('late.run.json', {data: {manifest: late}});
        const text = docText({files: [listed('late.run.json')]});
        await expect(gonogo.runGoNoGo(options({docText: text, g1: {config: configPath('late.run.json')}, g2: null},
            {replay}))).rejects.toThrow(expect.objectContaining({code: 'DATA_TOO_SHORT'}));
        writeConfig('gone.run.json', {data: {manifest: path.join(root, 'nowhere.json')}});
        const gone = docText({files: [listed('gone.run.json')]});
        await expect(gonogo.runGoNoGo(options({docText: gone, g1: {config: configPath('gone.run.json')}, g2: null},
            {replay}))).rejects.toThrow(expect.objectContaining({code: 'BAD_FINALIST'}));
        writeConfig('nofund.run.json', {fundingHistory: path.join(root, 'nowhere.csv')});
        const nofund = docText({files: [listed('nofund.run.json')]});
        await expect(gonogo.runGoNoGo(options({docText: nofund, g1: {config: configPath('nofund.run.json')},
            g2: null}, {replay}))).rejects.toThrow(expect.objectContaining({code: 'BAD_FINALIST'}));
        expect(replay).not.toHaveBeenCalled();
        expect(logLines()).toHaveLength(0);
    });

    test('the holdout year is the one section 5 names, with no override', async () => {
        const {from, to} = gonogo.HOLDOUT_WINDOW;
        expect(from).toBe(Date.parse('2025-12-01T08:00:00Z'));
        expect(to).toBe(Date.parse('2026-12-01T08:00:00Z'));
        expect(to - from).toBe(365 * 86400000);
        // A run that is given no window reads and logs exactly that year; the run itself is stubbed
        const stubDir = fs.mkdtempSync(path.join(root, 'stub-'));
        const opts = options({g2: null}, {createRunDir: () => stubDir,
            replay: () => Promise.resolve({result: {engine: null}})});
        delete opts.window;
        const {doc} = await gonogo.runGoNoGo(opts);
        expect(doc.window).toEqual({from: '2025-12-01T08:00:00.000Z', to: '2026-12-01T08:00:00.000Z'});
        expect(JSON.parse(logLines()[0]).to).toBe('2026-12-01T08:00:00.000Z');
        expect(doc.finalists.g1.halts).toBeNull();
    });

    test('the result file is written as soon as the read is spent, and again after each finalist', async () => {
        const opts = options({}, {replay: (config, hash, id, ...rest) => {
            if (!id.endsWith('-g2')) return run.replay(config, hash, id, ...rest);
            const interim = JSON.parse(fs.readFileSync(path.join(opts.out, 'gng-holdout-a1-result.json'), 'utf8'));
            expect(interim).toMatchObject({status: 'incomplete', guard: {seq: 1}});
            expect(interim.finalists.g1.status).toBe('finished');
            expect(interim.finalists.g2.classification.reason).toMatch(/not run yet/);
            return Promise.reject('boom');
        }});
        const {doc} = await gonogo.runGoNoGo(opts);
        expect(doc.status).toBe('complete');
        expect(doc.finalists.g2.classification.reason).toBe('non-Error thrown: boom');
        expect(JSON.parse(fs.readFileSync(path.join(opts.out, 'gng-holdout-a1-result.json'), 'utf8')).status)
            .toBe('complete');
    });

    test('a failure while rendering or writing the result still leaves the figures', async () => {
        const print = jest.fn();
        const opts = options({print}, {renderResult: () => {
            throw new Error('render broke');
        }});
        const {text} = await gonogo.runGoNoGo(opts);
        expect(text).toContain('Could not render the result (Error: render broke); the JSON follows.');
        const saved = JSON.parse(fs.readFileSync(path.join(opts.out, 'gng-holdout-a1-result.json'), 'utf8'));
        expect(saved.finalists.g1.status).toBe('finished');
        // An output folder that cannot be made: the JSON is printed instead, and nothing throws
        const blocked = path.join(root, 'blocked-file');
        fs.writeFileSync(blocked, 'x');
        fs.writeFileSync(logPath(), '');   // a second, separate scratch read
        const lines = [];
        await gonogo.runGoNoGo(options({g2: null, out: path.join(blocked, 'out'), print: (m) => lines.push(m)}));
        expect(lines.join('\n')).toContain('Could not write');
        expect(lines.join('\n')).toContain('"kind": "go-no-go-holdout"');
    });

    test('a TERM, INT or HUP after the read is spent saves the result and exits 2; the handlers are removed', async () => {
        const {EventEmitter} = require('events');
        const proc = new EventEmitter();
        const exit = jest.fn();
        const opts = options({g2: null}, {process: proc, exit, replay: (config, hash, id, ...rest) => {
            proc.emit('SIGTERM', 'SIGTERM');
            const saved = JSON.parse(fs.readFileSync(path.join(opts.out, 'gng-holdout-a1-result.json'), 'utf8'));
            expect(saved.status).toBe('interrupted by SIGTERM');
            expect(saved.guard.seq).toBe(1);
            proc.emit('SIGHUP', 'SIGHUP');
            expect(JSON.parse(fs.readFileSync(path.join(opts.out, 'gng-holdout-a1-result.json'), 'utf8')).status)
                .toBe('interrupted by SIGHUP');
            return run.replay(config, hash, id, ...rest);
        }});
        await gonogo.runGoNoGo(opts);
        expect(exit).toHaveBeenCalledWith(2);
        expect(['SIGTERM', 'SIGINT', 'SIGHUP'].map(sig => proc.listenerCount(sig))).toEqual([0, 0, 0]);
    });

    test('exit codes: 1 for a refusal before the read, 2 for a failure after it', async () => {
        for (const bad of [{docText: docText({unfilled: true})}, {approvalId: 'short'}]) {
            const error = await gonogo.runGoNoGo(options(bad)).catch(e => e);
            expect(error.readSpent).toBeFalsy();
            expect(gonogo.exitCodeOf(error)).toBe(1);
        }
        // Nothing can fail after the guard call but the process hooks here: a broken one is "after the read"
        const error = await gonogo.runGoNoGo(options({}, {process: {}})).catch(e => e);
        expect(error).toBeInstanceOf(TypeError);
        expect(error.readSpent).toBe(true);
        expect(gonogo.exitCodeOf(error)).toBe(2);
        expect(logLines()).toHaveLength(1);
        expect(gonogo.exitCodeOf(null)).toBe(1);
        expect(gonogo.SPENT_MESSAGE).toMatch(/Do not rerun/);
    });

    test('a stopped run records how far it got when its connector was built', async () => {
        const opts = options({g2: null}, {replay: (config, hash, id, dir, state) => {
            state.connector = {clock: {now: () => window.from}};
            state.replayed = 7;
            return Promise.reject(new Error('stopped'));
        }});
        const {doc} = await gonogo.runGoNoGo(opts);
        const failure = JSON.parse(fs.readFileSync(path.join(opts.out, 'gng-holdout-a1-g1', 'error.json'), 'utf8'));
        expect(failure).toMatchObject({bars_replayed: 7, simulated_time: new Date(window.from).toISOString()});
        expect(doc.finalists.g1.bars_replayed).toBe(7);
    });

    test('a run folder that cannot hold error.json is still "not run", and says so', async () => {
        const print = jest.fn();
        const {doc} = await gonogo.runGoNoGo(options({g2: null, print}, {
            createRunDir: () => path.join(root, 'no', 'such', 'folder'),
            replay: () => Promise.reject(new Error('stopped')),
        }));
        expect(doc.finalists.g1.classification.result).toBe('not run');
        expect(print.mock.calls.map(c => c[0]).join('\n')).toContain('Could not write error.json');
    });

    test('without a log file the read is still allowed, and the defaults print and read the clock', async () => {
        fs.rmSync(logPath());
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        const opts = options({g1: null, g2: null});
        delete opts.print;
        delete opts.now;
        delete opts.repoRoot;
        await gonogo.runGoNoGo(opts);
        const printed = log.mock.calls.map(c => c[0]).join('\n');
        log.mockRestore();
        expect(printed).toContain('## G1: not run');
    });

    test('refuses outside a git work tree: the real git is used when none is given', async () => {
        const opts = options({g1: null, g2: null});
        opts.deps = {};
        await expect(gonogo.runGoNoGo(opts)).rejects.toThrow();
        expect(logLines()).toHaveLength(0);
    });

    test('refuses an approval id that is only a piece of a hash or a short id', async () => {
        const doc = docText();
        for (const id of ['a', '0', FROZEN.slice(0, 7), APPROVAL.slice(0, 7)]) {
            expect(() => gonogo.assertFrozen({docText: doc, approvalId: id, git: gitStub(doc)}))
                .toThrow(expect.objectContaining({code: 'APPROVAL_NOT_IN_FREEZE'}));
        }
        expect(gonogo.assertFrozen({docText: doc, approvalId: APPROVAL, git: gitStub(doc)}).head).toBe(HEAD);
        await expect(gonogo.runGoNoGo(options({approvalId: 'a'}))).rejects.toThrow(
            expect.objectContaining({code: 'BAD_ID'}));
        const noLine = docText().replace(/- Approval id[^\n]*\n/, `- Other: ${APPROVAL}\n`);
        expect(() => gonogo.assertFrozen({docText: noLine, approvalId: APPROVAL, git: gitStub(noLine)}))
            .toThrow(expect.objectContaining({code: 'APPROVAL_NOT_IN_FREEZE'}));
    });

    test('refuses an id, writer or approval id with a path in it', async () => {
        for (const bad of [{runId: '../x'}, {writer: 'a b'}, {approvalId: ''}]) {
            await expect(gonogo.runGoNoGo(options(bad))).rejects.toThrow(expect.objectContaining({code: 'BAD_ID'}));
        }
    });
});

describe('refusals before the guard: the freeze and the tree', () => {
    const expectRefused = async (extra, code, over) => {
        const replay = jest.fn();
        const opts = options(extra, Object.assign({replay}, over));
        await expect(gonogo.runGoNoGo(opts)).rejects.toThrow(expect.objectContaining({code}));
        expect(replay).not.toHaveBeenCalled();
        expect(logLines()).toHaveLength(0);
    };

    test('an empty freeze block', async () => {
        await expectRefused({docText: docText({unfilled: true})}, 'FREEZE_UNFILLED', {git: gitStub('')});
    });

    test('a document with no freeze block, or a block with no commit', async () => {
        await expectRefused({docText: '# nothing here'}, 'FREEZE_UNFILLED');
        const noCommit = '<!-- freeze:start -->\n- Frozen commit: abc\n<!-- freeze:end -->';
        await expectRefused({docText: noCommit}, 'FREEZE_UNFILLED');
    });

    test('a freeze block that does not name the approval id', async () => {
        await expectRefused({docText: docText({approval: 'another-id'})}, 'APPROVAL_NOT_IN_FREEZE');
    });

    test('a dirty tree', async () => {
        const doc = docText();
        await expectRefused({docText: doc}, 'TREE_DIRTY', {git: gitStub(doc, {status: () => ' M src/engine/x.js\n'})});
    });

    test('HEAD that does not descend from the frozen commit', async () => {
        const doc = docText();
        const notAncestor = () => {
            throw new Error('exit 1');
        };
        await expectRefused({docText: doc}, 'NOT_AT_FREEZE', {git: gitStub(doc, {'merge-base': notAncestor})});
    });

    test('code changed since the frozen commit, and a document changed outside its freeze block', async () => {
        const doc = docText();
        await expectRefused({docText: doc}, 'CODE_CHANGED', {git: gitStub(doc, {diff: () =>
            'docs/go-no-go/results.md\nsrc/engine/exits.js\nbacktests/go-no-go/g1.run.json\n'})});
        await expectRefused({docText: doc}, 'DOCUMENT_CHANGED', {git: gitStub(doc, {show: () =>
            docText({outside: 'a different section 5'})})});
    });

    test('results, the ledger and the freeze configs may differ from the frozen commit', async () => {
        const doc = docText();
        const paths = ['docs/go-no-go/results.md', 'eval/trials/gng-g1.jsonl', 'backtests/go-no-go/g1.run.json',
            '.gitignore', 'gng-logs/g1-a1.log'].join('\n');
        const {doc: result} = await gonogo.runGoNoGo(options({g2: null},
            {git: gitStub(doc, {diff: () => paths})}));
        expect(result.frozen_commit).toBe(FROZEN);
        expect(result.commit).toBe(HEAD);
    });

    test('a config that is not listed, has changed, or sits outside the config folder', async () => {
        const changed = docText({files: [`- \`g1.run.json\` sha256 \`${'0'.repeat(64)}\``]});
        await expectRefused({docText: changed, g2: null}, 'CONFIG_NOT_FROZEN');
        const outside = path.join(root, 'outside.run.json');
        fs.copyFileSync(configPath('g1.run.json'), outside);
        await expectRefused({g1: {config: outside}, g2: null}, 'CONFIG_NOT_FROZEN');
        await expectRefused({g1: {config: path.join(root, 'missing.json')}, g2: null}, 'BAD_FINALIST');
    });

    test('a finalist config that is not JSON, or that names a candidate it does not have', async () => {
        fs.writeFileSync(configPath('junk.run.json'), '{nope');
        const junk = docText({files: [listed('junk.run.json')]});
        await expectRefused({docText: junk, g1: {config: configPath('junk.run.json')}, g2: null}, 'BAD_FINALIST');
        await expectRefused({g1: {config: configPath('g1.run.json'), candidate: 'c01'}, g2: null}, 'BAD_FINALIST');
    });
});

describe('the finalist configs', () => {
    const freeze = {files: new Map()};
    const ctx = () => ({freeze, configDir: path.join(root, 'backtests', 'go-no-go'), evalDir: wfEval, window, run});
    let wfEval;

    beforeAll(() => {
        // A walk-forward needs a research period of more than a year before its boundary: this scratch folder has one
        wfEval = fs.mkdtempSync(path.join(root, 'wf-eval-'));
        fs.writeFileSync(path.join(wfEval, 'holdout.json'), JSON.stringify({holdoutStart: '2025-12-01T00:00:00.000Z',
            holdoutEnd: null, frozenAt: '2026-12-02'}));
        fs.writeFileSync(configPath('wf.walkforward.json'), JSON.stringify({family: 'scratch-family', purpose: 'test',
            base: {data: {manifest: manifestPath}, timeframes: TIMEFRAMES}, from: '2024-01-01', mode: 'rolling',
            trainMonths: 12, testMonths: 3, candidates: [{exitPlan: 'plan1'}, {exitPlan: 'plan2'}]}));
        for (const name of ['g1.run.json', 'wf.walkforward.json']) {
            freeze.files.set(name, sha256(fs.readFileSync(configPath(name))));
        }
    });

    test('a walk-forward config plus its fixed parameter set gives that set over the holdout window', () => {
        const f = gonogo.resolveFinalist('g1', {config: configPath('wf.walkforward.json'), candidate: 'c02'}, ctx());
        expect(f).toMatchObject({status: 'ready', candidate: 'c02', strategy: 'zones'});
        expect(f.config.exitPlan).toBe('plan2');
        expect([f.config.from, f.config.to]).toEqual([new Date(window.from).toISOString(),
            new Date(window.to).toISOString()]);
    });

    test('a run config takes the holdout window in place of its own', () => {
        const f = gonogo.resolveFinalist('g2', {config: configPath('g1.run.json')}, ctx());
        expect(f.config.from).toBe(new Date(window.from).toISOString());
        expect(f.sha256).toBe(freeze.files.get('g1.run.json'));
    });

    test('a walk-forward config needs its parameter set, and it must exist', () => {
        expect(() => gonogo.resolveFinalist('g1', {config: configPath('wf.walkforward.json')}, ctx()))
            .toThrow(/name the parameter set/);
        expect(() => gonogo.resolveFinalist('g1', {config: configPath('wf.walkforward.json'), candidate: 'c09'}, ctx()))
            .toThrow(/no parameter set c09/);
    });

    test('none is none', () => {
        expect(gonogo.resolveFinalist('g1', null, ctx())).toEqual({goal: 'g1', status: 'none'});
        expect(gonogo.resolveFinalist('g2', {config: null}, ctx())).toEqual({goal: 'g2', status: 'none'});
    });

    test('the read starts at the earliest warm-up, and a benchmark reads its own look-back', () => {
        const zones = gonogo.resolveFinalist('g1', {config: configPath('g1.run.json')}, ctx());
        expect(gonogo.readStart(zones.config)).toBeLessThan(window.from);
        const carryConfig = run.normaliseConfig({strategy: 'carry', data: {manifest: manifestPath},
            fundingHistory: 'funding.csv', from: new Date(window.from).toISOString(),
            to: new Date(window.to).toISOString()});
        const tsmomConfig = run.normaliseConfig({strategy: 'tsmom', data: {manifest: manifestPath},
            from: new Date(window.from).toISOString(), to: new Date(window.to).toISOString()});
        expect(gonogo.readStart(carryConfig)).toBeLessThan(window.from);
        expect(gonogo.readStart(tsmomConfig)).toBeLessThan(window.from);
    });
});

describe('the holdout checks, H1 to H6', () => {
    const good = Object.freeze({status: 'finished', isR: true, dApplies: true, halts: [], trades: 40, meanR: 0.2,
        randomMedian: 0.1, sharpe: 1, maxDrawdown: 0.1, holdSharpe: 0.5, errors: {}});
    const outcome = (change) => gonogo.classifyFinalist(Object.assign({}, good, change));

    test('every check holding is consistent, with all six shown', () => {
        const c = outcome({});
        expect(c.result).toBe('consistent');
        expect(c.checks.map(k => k.id)).toEqual(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
        expect(c.checks.every(k => k.applies && k.pass && k.reason === null)).toBe(true);
    });

    test.each([
        ['H1 mean R above 0: zero fails', {meanR: 0, randomMedian: -1}, 'H1'],
        ['H1 mean R below 0 fails', {meanR: -0.1, randomMedian: -1}, 'H1'],
        ['H2 Sharpe above 0: zero fails', {sharpe: 0, holdSharpe: -1}, 'H2'],
        ['H2 negative Sharpe fails', {sharpe: -0.3, holdSharpe: -1}, 'H2'],
        ['H3 drawdown just above 20% fails', {maxDrawdown: 0.2001}, 'H3'],
        ['H4 mean R equal to the random-entry median fails', {meanR: 0.1, randomMedian: 0.1}, 'H4'],
        ['H4 mean R below the median fails', {meanR: 0.05, randomMedian: 0.1}, 'H4'],
        ['H5 a halt fails', {halts: [{limit: 'maxDrawdownPct', reason: null}]}, 'H5'],
        ['H5 an unreadable halt record fails', {halts: null}, 'H5'],
        ['H6 Sharpe below the perpetual_long Sharpe fails', {sharpe: 0.4, holdSharpe: 0.5}, 'H6'],
    ])('%s', (name, change, id) => {
        const c = outcome(change);
        expect(c.result).toBe('inconsistent');
        expect(c.failed).toEqual([id]);
        const k = c.checks.find(x => x.id === id);
        expect(k.pass).toBe(false);
        expect(k.reason).toEqual(expect.any(String));
    });

    test('the edges that hold: drawdown exactly 20%, Sharpe exactly the perpetual_long\'s', () => {
        expect(outcome({maxDrawdown: 0.2}).result).toBe('consistent');
        expect(outcome({sharpe: 0.5, holdSharpe: 0.5}).result).toBe('consistent');
    });

    test('a figure that cannot be computed does not hold, with its reason', () => {
        const c = outcome({meanR: null, sharpe: null, maxDrawdown: null, randomMedian: null, holdSharpe: null,
            errors: {report: 'R: report failed', risk: 'R: no daily points', baselines: 'R: no baseline',
                hold: 'R: no bars'}});
        expect(c.result).toBe('inconsistent');
        expect(c.failed).toEqual(['H1', 'H2', 'H3', 'H4', 'H6']);
        expect(c.checks.map(k => k.reason)).toEqual(expect.arrayContaining([
            expect.stringContaining('report failed'), expect.stringContaining('no daily points'),
            expect.stringContaining('no baseline'), expect.stringContaining('no bars')]));
        const bare = outcome({meanR: null, sharpe: null, maxDrawdown: null, randomMedian: null, holdSharpe: null,
            errors: undefined});
        expect(bare.failed).toEqual(['H1', 'H2', 'H3', 'H4', 'H6']);
    });

    test('strategies without R show H1 and H4 as not applying, and H6 only under D', () => {
        const c = outcome({isR: false, dApplies: false, meanR: null, randomMedian: null, trades: 0});
        expect(c.result).toBe('consistent');
        expect(c.checks.filter(k => !k.applies).map(k => k.id)).toEqual(['H1', 'H4', 'H6']);
        expect(c.checks.find(k => k.id === 'H1').reason).toMatch(/R strategies only/);
        expect(c.checks.find(k => k.id === 'H6').reason).toMatch(/under D only/);
        expect(outcome({isR: false, dApplies: true, meanR: null, randomMedian: null, trades: 0, sharpe: 0.4})
            .failed).toEqual(['H6']);
    });

    test('under 30 trades is checked first: whatever the other checks say, the result is too few', () => {
        const cases = [{trades: 29}, {trades: 0, meanR: null}, {trades: 29, sharpe: -1, halts: [{limit: 'x'}]}];
        for (const change of cases) {
            const c = outcome(change);
            expect(c.result).toBe('too few trades to tell');
            expect(c.trades).toBe(change.trades);
            expect(c.reason).toBe(`${change.trades} holdout trades, fewer than 30`);
        }
        expect(outcome({trades: 30}).result).toBe('consistent');
        expect(outcome({trades: 30, sharpe: -1}).result).toBe('inconsistent');
        // The count is for R strategies: a benchmark with no R trades is judged on H2, H3 and H5
        expect(outcome({isR: false, dApplies: false, trades: 0}).result).toBe('consistent');
    });

    test('a run that did not finish is "not run" with its error, whatever else is in the figures', () => {
        expect(gonogo.classifyFinalist({status: 'not_run', error: 'Error: boom', isR: true})).toEqual({
            result: 'not run', failed: [], trades: null, reason: 'Error: boom', checks: []});
    });

    test('the carry benchmark is judged on its own series name and the same checks', () => {
        expect(outcome({isR: false, dApplies: false, trades: 0, judged: 'carry_judged_usd'}).result).toBe('consistent');
    });

    test('halts: none for a benchmark, the engine\'s halt for zones, null when unreadable', () => {
        const engine = (halt) => ({riskLimits: {getHalt: () => halt}});
        expect(gonogo.haltsOf(null, 'tsmom')).toEqual([]);
        expect(gonogo.haltsOf(engine(null), 'zones')).toEqual([]);
        expect(gonogo.haltsOf(engine({limit: 'maxFailedCloses', reason: 'five'}), 'zones'))
            .toEqual([{limit: 'maxFailedCloses', reason: 'five'}]);
        expect(gonogo.haltsOf(engine({limit: 'x'}), 'zones')).toEqual([{limit: 'x', reason: null}]);
        expect(gonogo.haltsOf(null, 'zones')).toBeNull();
        expect(gonogo.haltsOf({}, 'zones')).toBeNull();
    });
});

describe('the figures of a finished run', () => {
    const DAY = 86400000;
    const series = {from_ms: 0, to_ms: 3 * DAY, returns: [{time: DAY, r: 0.01}, {time: 2 * DAY, r: -0.005},
        {time: 3 * DAY, r: 0.02}]};
    const hold = {from_ms: 0, to_ms: 3 * 86400000, returns: [{time: 86400000, r: 0.0}, {time: 2 * 86400000, r: 0.01},
        {time: 3 * 86400000, r: -0.01}]};
    const deps = (over = {}) => Object.assign({
        slowTrendOn: () => false,
        generateReport: jest.fn(() => ({metrics: {sample: {trades: 41}, expectancy_r: {value: 0.2}}})),
        computeBaselines: jest.fn(() => ({random_entry: {expectancy_r: {distribution: {p50: 0.1, p95: 0.3}}}})),
        readRun: jest.fn(() => ({run_id: 'r', segment: {from_ms: 0, to_ms: series.to_ms, returns: series.returns},
            bars: {length: 1}, carry: null})),
        perpetualLong: jest.fn(() => ({series: hold})),
    }, over);
    const finalist = (strategy, extra = {}) => Object.assign({goal: 'g1', strategy, config: {strategy}}, extra);
    const replayed = {result: {engine: {riskLimits: {getHalt: () => null}}}};
    const gather = (f, d) => gonogo.gatherFigures(f, '/scratch/run', replayed, {deps: d, evalDir});

    test('an R strategy: the trade log, 1,000 seeds with master seed 1, the risk series', () => {
        const d = deps();
        const f = gather(finalist('zones'), d);
        expect(d.computeBaselines).toHaveBeenCalledWith('/scratch/run', expect.objectContaining({seeds: 1000, seed: 1,
            evalDir}));
        expect(f).toMatchObject({isR: true, dApplies: false, trades: 41, meanR: 0.2, randomMedian: 0.1, randomP95: 0.3,
            halts: [], errors: {}});
        expect(f.sharpe).toEqual(expect.any(Number));
        expect(f.maxDrawdown).toBeGreaterThanOrEqual(0);
        expect(d.perpetualLong).not.toHaveBeenCalled();
    });

    test('a strategy under D also gets the perpetual_long Sharpe ratio, from the guarded loader', () => {
        const d = deps();
        const f = gather(finalist('tsmom'), d);
        expect(d.perpetualLong).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({
            bars: {length: 1}, evalDir, loadHistory: expect.any(Function)}));
        expect(f).toMatchObject({isR: false, dApplies: true, halts: []});
        expect(f.holdSharpe).toEqual(expect.any(Number));
        expect(d.computeBaselines).not.toHaveBeenCalled();
        expect(gather(finalist('zones'), deps({slowTrendOn: () => true})).dApplies).toBe(true);
    });

    test('the carry benchmark is judged on its judged series', () => {
        const judged = {from_ms: 0, to_ms: series.to_ms, returns: series.returns.map(x => ({time: x.time, r: 0}))};
        const f = gather(finalist('carry'), deps({readRun: () => ({run_id: 'r', segment: {from_ms: 0,
            to_ms: series.to_ms, returns: series.returns}, bars: {length: 1}, carry: {segment: judged}})}));
        expect(f.judged).toBe('carry_judged_usd');
        expect(f.sharpe).toBeNull();
    });

    test('every figure that fails is recorded as an error, and the run is still classified', () => {
        const boom = (what) => () => {
            throw new Error(what);
        };
        const f = gather(finalist('zones'), deps({generateReport: boom('no report'), readRun: boom('no series')}));
        expect(f.errors).toEqual({report: 'Error: no report', baselines: expect.stringContaining('no R trades'),
            risk: 'Error: no series'});
        const g = gather(finalist('tsmom'), deps({perpetualLong: boom('no bars')}));
        expect(g.errors.hold).toBe('Error: no bars');
        const h = gather(finalist('zones'), deps({computeBaselines: boom('no seeds')}));
        expect(h.errors.baselines).toBe('Error: no seeds');
        const none = gather(finalist('zones'), deps({computeBaselines: () => ({random_entry: null,
            random_entry_reason: 'no R'})}));
        expect(none.errors.baselines).toBe('Error: no R');
        const unreasoned = gather(finalist('zones'), deps({computeBaselines: () => ({})}));
        expect(unreasoned.errors.baselines).toBe('Error: random entry does not apply');
        expect(gonogo.classifyFinalist(Object.assign({status: 'finished'}, f)).result).toBe('inconsistent');
    });

    test('a series too short for a daily return gives a risk error, not a number', () => {
        const short = deps({readRun: () => ({run_id: 'r', segment: {from_ms: 0, to_ms: 60000, returns: []},
            bars: {length: 1}, carry: null})});
        expect(gather(finalist('zones'), short).errors.risk).toMatch(/RiskBarError/);
    });
});

describe('the freeze block', () => {
    test('is read: commit, listed hashes, and the text outside it', () => {
        const hash = 'a'.repeat(64);
        const p = gonogo.parseFreezeBlock(`x\n<!-- freeze:start -->\n- Frozen commit (m): ${FROZEN}\n` +
            `- \`a.json\` sha256 \`${hash}\`\n<!-- freeze:end -->\ny`);
        expect(p).toMatchObject({filled: true, frozenCommit: FROZEN, outside: 'x\n\ny'});
        expect(p.files.get('a.json')).toBe(hash);
        expect(gonogo.parseFreezeBlock('<!-- freeze:start -->\n(unfilled)\n<!-- freeze:end -->').reasons.length)
            .toBeGreaterThan(1);
    });
});

describe('the result text', () => {
    const finished = (classification) => ({status: 'finished', file: 'backtests/go-no-go/x.json',
        sha256: 'a'.repeat(64), candidate: 'c05', strategy: 'zones', trades: 40, randomMedian: 0.1, randomP95: null,
        judged: 'btc',
        classification});
    const doc = (g1, g2) => ({id: 'gng-holdout-a1', writer: 'gng-holdout', approval_id: 'x', commit: HEAD,
        range: {from: 'a', to: 'b'}, window: {from: 'c', to: 'd'}, finalists: {g1, g2}});

    test('says the same things for every outcome', () => {
        const passed = gonogo.classifyFinalist({status: 'finished', isR: true, dApplies: false, halts: [], trades: 40,
            meanR: 0.2, randomMedian: 0.1, sharpe: 1, maxDrawdown: 0.1});
        const failed = gonogo.classifyFinalist({status: 'finished', isR: true, dApplies: false, halts: [], trades: 40,
            meanR: -0.2, randomMedian: 0.1, sharpe: 1, maxDrawdown: 0.1});
        const text = gonogo.renderResult(doc(finished(passed), finished(failed)));
        expect(text).toContain('## G1: consistent\n');
        expect(text).toContain('## G2: inconsistent (failed: H1, H4)');
        expect(text).toContain('parameter set c05');
        expect(text).toContain('| H6 | n/a |');
        expect(text).toContain('The holdout is now spent');
        const notRun = {status: 'not_run', file: 'f', sha256: 's', candidate: null, strategy: 'tsmom',
            classification: gonogo.classifyFinalist({status: 'not_run', error: 'Error: x'})};
        const few = finished(gonogo.classifyFinalist({status: 'finished', isR: true, trades: 3}));
        const unknown = Object.assign(finished(gonogo.classifyFinalist({status: 'finished', isR: true,
            errors: {report: 'x'}})), {trades: null});
        expect(gonogo.renderResult(doc(unknown, few))).toContain('Holdout trades with an R multiple: n/a');
        const other = gonogo.renderResult(doc(notRun, few));
        expect(other).toContain('## G1: not run');
        expect(other).toContain('## G2: too few trades to tell');
        expect(other).toContain('3 holdout trades, fewer than 30: too few trades to tell');
    });
});

describe('the command line', () => {
    const base = ['--g1', 'a.json', '--g2', 'none', '--approval-id', APPROVAL, '--id', 'gng-holdout-a1', '--writer',
        'gng-holdout'];

    test('arguments', () => {
        expect(cli.parseArgs(base.concat(['--g1-candidate', 'c05', '--out', 'o']))).toEqual({out: 'o', g1: 'a.json',
            g1Candidate: 'c05', g2: 'none', approvalId: APPROVAL, id: 'gng-holdout-a1', writer: 'gng-holdout'});
        expect(cli.parseArgs(['--help']).help).toBe(true);
        expect(cli.usage()).toMatch(/--approval-id/);
    });

    test.each([
        [['--bogus'], /Unexpected argument/],
        [['--g1'], /needs a value/],
        [['--g1', '--g2'], /needs a value/],
        [base.slice(2), /--g1 is required/],
        [base.slice(0, 2).concat(base.slice(4)), /--g2 is required/],
        [base.concat(['--g2-candidate', 'c01']).map(a => (a === 'none' ? 'none' : a)), /--g2-candidate is given/],
        [base.filter((a, i) => i < 4 || i > 5), /--approval-id is required/],
        [base.map(a => (a === 'gng-holdout-a1' ? 'gng-holdout-a2' : a)), /--id must be gng-holdout-a1/],
        [base.map(a => (a === 'gng-holdout' ? 'other' : a)), /--writer must be gng-holdout/],
    ])('refuses %j', (argv, message) => {
        expect(() => cli.parseArgs(argv)).toThrow(message);
    });

    test('main prints the usage for --help, and refuses an unfilled freeze block', async () => {
        const print = jest.fn();
        await expect(cli.main(['--help'], {print})).resolves.toBe(0);
        expect(print).toHaveBeenCalledWith(expect.stringContaining('Usage'));
        await expect(cli.main(base, {docText: docText({unfilled: true}), options: {deps: {git: gitStub('')}}}))
            .rejects.toThrow(expect.objectContaining({code: 'FREEZE_UNFILLED'}));
    });

    test('main runs one finalist against the scratch folders and prints its result', async () => {
        const print = jest.fn();
        const doc = docText();
        const argv = ['--g1', configPath('g1.run.json'), '--g2', 'none', '--approval-id', APPROVAL, '--id',
            'gng-holdout-a1', '--writer', 'gng-holdout', '--out', path.join(root, 'cli-out')];
        await expect(cli.main(argv, {print, repoRoot: root, docText: doc, options: {evalDir, window, now: NOW,
            deps: {git: gitStub(doc)}}})).resolves.toBe(0);
        expect(print.mock.calls.map(c => c[0]).join('\n')).toContain('## G1: too few trades to tell');
        expect(logLines()).toHaveLength(1);
    });

    test('main reads the pre-registration under the repo root when no text is given', async () => {
        fs.mkdirSync(path.join(root, 'docs', 'go-no-go'), {recursive: true});
        fs.writeFileSync(path.join(root, 'docs', 'go-no-go', 'preregistration.md'), docText({unfilled: true}));
        await expect(cli.main(base, {repoRoot: root, options: {evalDir, window, deps: {git: gitStub('')}}}))
            .rejects.toThrow(expect.objectContaining({code: 'FREEZE_UNFILLED'}));
        expect(logLines()).toHaveLength(0);
    });
});
