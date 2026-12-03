/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Issue #203: the run folder's manifest.json must carry the same git state as the trial's `started` record.
 * The run command writes the trial line to eval/trials/<writer>.jsonl first. Once that file is tracked, the line
 * makes the tree look modified, so a git status taken afterwards says dirty for a clean run. These tests run the
 * single-run and portfolio commands in a temporary git repository with a tracked ledger file. The data is the
 * synthetic scenario in a temporary folder. No network, no real-data run.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {execFileSync} = require('child_process');

const run = require('../scripts/backtest/run');
const portfolioCmd = require('../scripts/backtest/portfolio');
const {readGitState} = require('../src/backtest/trials');
const {CSV_HEADER} = require('../src/backtest/barstore');
const {scenario, warmupSentinel, TIMEFRAMES} = require('./fixtures/backtest-scenario');
const {ZONE_LINE_EXITS} = require('./fixtures/harness');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

let base;       // everything lives here, outside the repository, so run folders never dirty it
let repo;       // the temporary git repository
let trialsDir;  // <repo>/eval/trials
let manifestPath;
let s;
let originalCwd;
let n = 0;

function git(...args) {
    return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false']
        .concat(args), {cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});
}

function rawConfig(extra = {}) {
    return Object.assign({
        family: 'test-family', purpose: 'unit test',
        instrument: 'BTC-PERPETUAL',
        data: {manifest: manifestPath},
        from: new Date(s.replayFrom).toISOString(), to: new Date(s.end).toISOString(),
        timeframes: TIMEFRAMES,
        broker: {fillRule: 'trade_through', slippageTicks: 2},
        startingEquityBTC: 1,
        contextRules: 'legacy',
    }, ZONE_LINE_EXITS, extra);
}

/** What the command takes from its caller in tests: the writer, the ledger folder and the git state of the repo. */
const trialSettings = () => ({writer: 'w', trialsDir: trialsDir, git: readGitState(repo)});

/** Run the single-run command on the temporary repo's state; returns the manifest and the `started` record. */
async function runCommand(extraArgs = []) {
    n += 1;
    const cfgPath = path.join(base, `cfg-${n}.json`);
    fs.writeFileSync(cfgPath, JSON.stringify(rawConfig()));
    const out = path.join(base, 'runs');
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
        await run.main(['--config', cfgPath, '--out', out, '--run-id', `r${n}`, '--quiet'].concat(extraArgs),
            {trial: trialSettings()});
    } finally {
        log.mockRestore();
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(out, `r${n}`, 'manifest.json'), 'utf8'));
    return {manifest, started: startedRecord(manifest.trial.trial_id)};
}

function startedRecord(trialId) {
    const lines = fs.readFileSync(path.join(trialsDir, 'w.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    return lines.find(r => r.trial_id === trialId && r.stage === 'started');
}

beforeAll(() => {
    originalCwd = process.cwd();
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'backtest-manifest-git-'));
    repo = path.join(base, 'repo');
    trialsDir = path.join(repo, 'eval', 'trials');
    fs.mkdirSync(path.join(repo, 'src'), {recursive: true});
    s = scenario();
    const bars = [warmupSentinel(s.replayFrom)].concat(s.bars);
    const csv = [CSV_HEADER].concat(bars.map(b => [b.time, b.open, b.high, b.low, b.close, b.volume].join(',')))
        .join('\n') + '\n';
    fs.writeFileSync(path.join(base, 'scenario.csv'), csv);
    manifestPath = path.join(base, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify({resolution: '1', files: {'scenario.csv': {rows: bars.length,
        sha256: sha256(csv), from_ms: bars[0].time, to_ms: bars[bars.length - 1].time}}}));
    fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'module.exports = 1;\n');
    git('init', '-q');
    git('add', '-A');
    git('commit', '-q', '-m', 'code');
    // The shell the command runs in is the repository: a git call that ignores the trial's own state sees it
    process.chdir(repo);
});

afterAll(() => {
    process.chdir(originalCwd);
    fs.rmSync(base, {recursive: true, force: true});
});

describe('the manifest git state matches the trial record (#203)', () => {
    test('a first run makes the ledger file; commit it so the next line modifies a tracked file', async () => {
        const {manifest, started} = await runCommand();
        expect(started.git.dirty).toBe(false);
        expect(manifest.git).toEqual({commit: started.git.commit, dirty: false});
        git('add', '-A');
        git('commit', '-q', '-m', 'ledger');
        expect(git('ls-files', 'eval/trials/w.jsonl').trim()).toBe('eval/trials/w.jsonl');
        expect(git('status', '--porcelain').trim()).toBe('');
    });

    test('a clean tree with a tracked ledger: the trial record and the manifest both say dirty false', async () => {
        const {manifest, started} = await runCommand();
        // The line this run just wrote is a tracked modification, and the record's own check ignores it
        expect(git('status', '--porcelain').trim()).toBe('M eval/trials/w.jsonl');
        expect(started.git.dirty).toBe(false);
        expect(manifest.git.dirty).toBe(false);
        expect(manifest.git).toEqual({commit: started.git.commit, dirty: started.git.dirty});
        git('add', '-A');
        git('commit', '-q', '-m', 'ledger 2');
    });

    test('a really modified source file with --allow-dirty: both say dirty true', async () => {
        fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'module.exports = 2;\n');
        try {
            const {manifest, started} = await runCommand(['--allow-dirty']);
            expect(started.git.dirty).toBe(true);
            expect(started.git.allow_dirty).toBe(true);
            expect(started.git.dirty_paths).toEqual(['src/app.js']);
            expect(manifest.git).toEqual({commit: started.git.commit, dirty: true});
        } finally {
            git('checkout', '--', 'src/app.js');
            git('add', '-A');
            git('commit', '-q', '-m', 'ledger 3');
        }
    });

    test('the manifest names the commit the trial named, not the working directory of the process', async () => {
        // The command can run from any folder. The trial reads the repository it was given, and so does the manifest
        process.chdir(base);
        try {
            const {manifest, started} = await runCommand();
            expect(manifest.git).toEqual({commit: started.git.commit, dirty: false});
            expect(manifest.git.commit).toBe(git('rev-parse', 'HEAD').trim());
        } finally {
            process.chdir(repo);
            git('add', '-A');
            git('commit', '-q', '-m', 'ledger 4');
        }
    });

    test('the portfolio command writes each leg manifest from the same state as the leg trial record', async () => {
        const legs = [{instrument: 'BTC-PERPETUAL'}, {instrument: 'BTC-PERPETUAL'}];
        const raw = Object.assign(rawConfig(), {portfolio: {id: 'pf', legs: legs}});
        delete raw.instrument;
        const out = path.join(base, 'runs-portfolio');
        const result = await portfolioCmd.runPortfolio(raw, {out, trial: trialSettings(),
            metricsOptions: {bootstrapReps: 200}});
        expect(result.legs.map(l => l.status)).toEqual(['finished', 'finished']);
        for (const leg of result.legs) {
            const started = startedRecord(leg.manifest.trial.trial_id);
            expect(started.git.dirty).toBe(false);
            expect(leg.manifest.git).toEqual({commit: started.git.commit, dirty: false});
        }
        // The first leg's line made the ledger modified, which is what the second leg's trial would have seen
        expect(git('status', '--porcelain').trim()).toBe('M eval/trials/w.jsonl');
    });
});
