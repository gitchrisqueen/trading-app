/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The carry paper runner can never send an order (issue #338). The proof is structural, not one run:
 *
 *   1. The whole require graph of scripts/forward/carry-paper.js, followed recursively through every require() in
 *      every module (not only the ones a run reaches), never loads src/deribit.js, the deribit-v2-ws client,
 *      src/engine/livegate.js, a package, or a network module (http, https, net, tls, ...). Every require takes a
 *      string literal, so the graph read from the source is the whole graph. One process module is in it: the frozen
 *      strategy's holdout guard (src/backtest/holdout.js) runs `git rev-parse HEAD`, and that is its only call.
 *   2. The graph includes the data build's modules (scripts/forward/carry-paper-modules.js, MODULE_PATHS): the public
 *      data reader (#343), the ledger and the paper-account module (#345). A module whose file does not exist yet is
 *      listed as pending, and only those three paths may be pending. Once a file lands, the walk reads it like any
 *      other, so every check below then covers it with no change to this test.
 *   3. No module of that graph holds a `private/` method string, reads DERIBIT_API_KEY or DERIBIT_API_SECRET, or reads
 *      an environment key matching /KEY|SECRET|TOKEN/i.
 *   4. No runner module calls fetch: the only network call may be in the reader module. The runner builds the reader
 *      with the host, the timeout and the three limits only, never with `env` or `fetchImpl`: either would skip the
 *      reader's refusal of proxy and TLS overrides. Only test files may inject them.
 *
 * Since #347, #348 and #350 merged, the graph walks the real reader, ledger and paper-account module: nothing is
 * pending.
 *
 * A node child process also loads the runner and lists what it actually loaded, as a cross-check of (1). No network.
 */

const fs = require('fs');
const path = require('path');
const Module = require('module');
const {execFileSync} = require('child_process');

const {MODULE_PATHS} = require('../scripts/forward/carry-paper-modules');

const ROOT = path.join(__dirname, '..');
const ENTRY = path.join(ROOT, 'scripts', 'forward', 'carry-paper.js');
const FORBIDDEN_FILES = [path.join(ROOT, 'src', 'deribit.js'), path.join(ROOT, 'src', 'engine', 'livegate.js')];
const FORBIDDEN_NAME = /deribit-v2-ws/;
const ALLOWED_BUILTINS = new Set(['fs', 'path', 'crypto', 'os', 'url']);
// The one exception, in frozen backtest code the strategy file loads: the holdout guard reads the commit with git
const PROCESS_EXCEPTION = {file: path.join(ROOT, 'src', 'backtest', 'holdout.js'), builtin: 'child_process'};
// The data build's modules, by absolute path; the only requires allowed to be unresolved (not landed yet)
const DATA_BUILD = Object.values(MODULE_PATHS).map(p => path.join(ROOT, p));
const READER_FILE = path.join(ROOT, MODULE_PATHS.reader);

/** Strip comments so a word in a comment is neither a require nor a hit. Strings stay. */
function code(src) {
    return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

/** Every require() in a source, as {spec} for a string literal or {dynamic: text} for anything else. */
function requiresOf(src) {
    const found = [];
    const re = /\brequire\s*\(\s*([^)]*)\)/g;
    let m;
    while ((m = re.exec(code(src))) !== null) {
        const lit = /^(['"])([^'"]+)\1$/.exec(m[1].trim());
        found.push(lit ? {spec: lit[2]} : {dynamic: m[1]});
    }
    return found;
}

/** The require graph from `entry`: local files, builtins and packages, plus any non-literal require. */
function graph(entry) {
    const files = new Set();
    const builtins = new Set();
    const builtinsBy = {};
    const packages = new Set();
    const dynamic = [];
    const pending = [];
    const stack = [entry];
    while (stack.length) {
        const file = stack.pop();
        if (files.has(file)) {
            continue;
        }
        files.add(file);
        if (!file.endsWith('.js')) {
            continue;
        }
        const src = fs.readFileSync(file, 'utf8');
        if (/\bimport\s*\(/.test(code(src)) || /^\s*import\s/m.test(code(src))) {
            dynamic.push(`${file}: import`);
        }
        for (const r of requiresOf(src)) {
            if (r.dynamic !== undefined) {
                dynamic.push(`${file}: require(${r.dynamic})`);
                continue;
            }
            const name = r.spec.replace(/^node:/, '');
            if (Module.builtinModules.includes(name)) {
                builtins.add(name);
                (builtinsBy[name] = builtinsBy[name] || []).push(file);
            } else if (r.spec.startsWith('.') || r.spec.startsWith('/')) {
                const target = path.resolve(path.dirname(file), r.spec);
                const asJs = target.endsWith('.js') ? target : `${target}.js`;
                if (DATA_BUILD.includes(asJs) && !fs.existsSync(asJs)) {
                    pending.push(path.relative(ROOT, asJs));
                } else {
                    stack.push(require.resolve(r.spec, {paths: [path.dirname(file)]}));
                }
            } else {
                packages.add(r.spec);
            }
        }
    }
    return {files: [...files].sort(), builtins: [...builtins].sort(), builtinsBy, packages: [...packages].sort(),
        dynamic, pending: pending.sort()};
}

const G = graph(ENTRY);
const rel = (f) => path.relative(ROOT, f);

describe('1. the require graph', () => {
    test('is found: the runner, its modules and the frozen strategy files', () => {
        const names = G.files.map(rel);
        expect(names).toEqual(expect.arrayContaining(['scripts/forward/carry-paper.js',
            'scripts/forward/carry-paper-core.js', 'scripts/forward/carry-paper-checks.js',
            'scripts/forward/carry-paper-loop.js', 'scripts/forward/carry-paper-modules.js',
            'scripts/forward/carry-paper-interfaces.js', 'scripts/forward/carry-paper-limits.js',
            'src/strategies/carry.js', 'src/strategies/tsmom.js']));
        expect(names).not.toContain('scripts/forward/carry-paper-market.js');
    });

    test('it walks the data build\'s modules: each is in the graph once its file exists, pending until then', () => {
        const names = G.files.map(rel);
        for (const p of Object.values(MODULE_PATHS)) {
            if (fs.existsSync(path.join(ROOT, p))) {
                expect(names).toContain(p);
                expect(G.pending).not.toContain(p);
            } else {
                expect(G.pending).toContain(p);
            }
        }
        // only those three paths may be pending
        expect(G.pending.filter(p => !Object.values(MODULE_PATHS).includes(p))).toEqual([]);
    });

    test('a pending path that lands is walked: the walk reads a stand-in file at that path', () => {
        const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'graph-'));
        try {
            const entry = path.join(tmp, 'entry.js');
            fs.writeFileSync(entry, "require('./b');");
            fs.writeFileSync(path.join(tmp, 'b.js'), "require('https');");
            const g = graph(entry);
            expect(g.builtins).toEqual(['https']);
            expect(g.pending).toEqual([]);
        } finally {
            fs.rmSync(tmp, {recursive: true, force: true});
        }
    });

    test('every require takes a string literal, and there is no import(), so the graph is complete', () => {
        expect(G.dynamic).toEqual([]);
    });

    test('never loads src/deribit.js, the deribit-v2-ws client or src/engine/livegate.js', () => {
        for (const f of FORBIDDEN_FILES) {
            expect(G.files).not.toContain(f);
        }
        expect(G.files.filter(f => FORBIDDEN_NAME.test(f))).toEqual([]);
        expect(G.packages.filter(p => FORBIDDEN_NAME.test(p))).toEqual([]);
    });

    test('loads no package and no network module: only fs, path, crypto, os and url, and the one exception', () => {
        expect(G.packages).toEqual([]);
        expect(G.builtins.filter(b => !ALLOWED_BUILTINS.has(b))).toEqual([PROCESS_EXCEPTION.builtin]);
        expect(G.builtinsBy[PROCESS_EXCEPTION.builtin]).toEqual([PROCESS_EXCEPTION.file]);
    });

    test('the exception runs only `git rev-parse HEAD`, and no runner module uses a process', () => {
        const src = code(fs.readFileSync(PROCESS_EXCEPTION.file, 'utf8'));
        // A bare call (not a method such as RegExp's .exec) of any child_process function
        expect(src.match(/(?<![.\w])(execFileSync|execFile|execSync|exec|spawnSync|spawn|fork)\s*\(/g))
            .toEqual(['execFileSync(']);
        expect(src).toMatch(/execFileSync\('git', \['rev-parse', 'HEAD'\], \{/);
        expect(src).toMatch(/const \{ execFileSync \} = require\('child_process'\);/);
        for (const f of G.files.filter(x => x.includes(`${path.sep}scripts${path.sep}forward${path.sep}`))) {
            expect(code(fs.readFileSync(f, 'utf8'))).not.toMatch(/child_process|process\.binding|\beval\s*\(/);
        }
    });

    test('the graph reader itself catches what it must: a forbidden require and a dynamic one', () => {
        expect(requiresOf("const d = require('../../src/deribit');")).toEqual([{spec: '../../src/deribit'}]);
        expect(requiresOf('const m = require(name);')).toEqual([{dynamic: 'name'}]);
        expect(requiresOf("// require('https')\nconst x = 1;")).toEqual([]);
        expect(requiresOf("const u = 'https://x'; require('fs');")).toEqual([{spec: 'fs'}]);
    });

    test('cross-check: a node process that loads the runner loads none of the forbidden files or modules', () => {
        const script = `require(${JSON.stringify(ENTRY)});` +
            'process.stdout.write(JSON.stringify(Object.keys(require.cache)));';
        const loaded = JSON.parse(execFileSync(process.execPath, ['-e', script], {cwd: ROOT, encoding: 'utf8',
            env: {PATH: process.env.PATH}}));
        for (const f of FORBIDDEN_FILES) {
            expect(loaded).not.toContain(f);
        }
        expect(loaded.filter(f => FORBIDDEN_NAME.test(f) || /node_modules/.test(f))).toEqual([]);
        // Everything it loaded is in the static graph
        expect(loaded.filter(f => !G.files.includes(f))).toEqual([]);
    });
});

describe('3. no private method and no key in the graph', () => {
    test.each(G.files.map(rel))('%s holds no private/ method string and reads no API key', (file) => {
        const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
        expect(src).not.toMatch(/private\//);
        expect(src).not.toMatch(/DERIBIT_API_KEY|DERIBIT_API_SECRET/);
        expect(src).not.toMatch(/client_credentials|client_secret|public\/auth/);
    });

    test.each(G.files.map(rel))('%s reads no environment key matching /KEY|SECRET|TOKEN/i', (file) => {
        const src = code(fs.readFileSync(path.join(ROOT, file), 'utf8'));
        const reads = [...src.matchAll(/\benv\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*['"`]([^'"`]+)['"`]\s*\])/g)]
            .map(m => m[1] || m[2]);
        expect(reads.filter(k => /KEY|SECRET|TOKEN/i.test(k))).toEqual([]);
        // no computed read of process.env either (a name built at run time could be anything)
        expect(src).not.toMatch(/process\.env\s*\[\s*[^'"`\s]/);
    });

    test('the runner itself reads only CARRY_FWD_* names and TRADING_KILL_SWITCH_FILE (section 3.4)', () => {
        const src = code(fs.readFileSync(ENTRY, 'utf8'));
        const reads = [...src.matchAll(/\benv\.([A-Za-z_$][\w$]*)/g)].map(m => m[1]);
        expect(reads.length).toBeGreaterThan(0);
        expect(reads.filter(k => !/^CARRY_FWD_/.test(k) && k !== 'TRADING_KILL_SWITCH_FILE')).toEqual([]);
        expect(reads).toContain('TRADING_KILL_SWITCH_FILE');
    });
});

describe('4. the network', () => {
    test('no runner module calls fetch; only the reader module may', () => {
        const callers = G.files.filter(f => /\bfetch\s*\(|globalThis\.fetch/.test(code(fs.readFileSync(f, 'utf8'))));
        expect(callers.filter(f => f !== READER_FILE).map(rel)).toEqual([]);
    });

    test('the data build\'s modules have landed: nothing is pending, and each is in the graph', () => {
        expect(G.pending).toEqual([]);
        for (const p of Object.values(MODULE_PATHS)) {
            expect(G.files).toContain(path.join(ROOT, p));
        }
        // the reader is the only module of the graph that names fetch at all
        expect(G.files.filter(f => /\bfetch\b/.test(code(fs.readFileSync(f, 'utf8')))).map(rel))
            .toEqual([MODULE_PATHS.reader]);
    });

    test('the runner builds the reader with host, timeoutMs and the three limits only: never env or fetchImpl', () => {
        const ALLOWED = ['host', 'timeoutMs', 'maxResponseBytes', 'maxRows', 'maxBarsPerCall'];
        const calls = [];
        for (const f of G.files.filter(x => x !== READER_FILE)) {
            const src = code(fs.readFileSync(f, 'utf8'));
            expect(src).not.toMatch(/\bfetchImpl\b/);
            expect(src).not.toMatch(/(^|[{,\s])env\s*:/m);
            const re = /(?<!function\s)\bcreatePublicReader\s*\(/g;
            let m;
            while ((m = re.exec(src)) !== null) {
                // the argument must be one object literal, with no spread and no computed key
                const rest = src.slice(m.index + m[0].length);
                const lit = /^\s*\{([^{}]*)\}\s*\)/.exec(rest);
                expect(lit).not.toBeNull();
                expect(lit[1]).not.toMatch(/\.\.\.|\[/);
                const keys = lit[1].split(',').map(p => p.split(':')[0].trim()).filter(Boolean);
                calls.push({file: rel(f), keys});
            }
        }
        expect(calls).toEqual([{file: 'scripts/forward/carry-paper.js', keys: ALLOWED}]);
        // the check itself catches a forbidden key
        const probe = (text) => /^\s*\{([^{}]*)\}\s*\)/.exec(text)[1].split(',').map(p => p.split(':')[0].trim());
        expect(probe('{host: h, fetchImpl: f})')).toContain('fetchImpl');
    });

    test('the runner\'s own market client is gone: the reader of section 5.3 replaces it', () => {
        expect(fs.existsSync(path.join(ROOT, 'scripts', 'forward', 'carry-paper-market.js'))).toBe(false);
    });
});
