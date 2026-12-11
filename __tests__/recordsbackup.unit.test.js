/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The backup of the private records store (issue #580, ruling 297 (3)): `--backup` writes a git bundle of the store
 * and its sha256, checks both, and refuses an unsafe store or folder. Temporary git repositories and synthetic
 * files only; no market data and no network.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {execFileSync} = require('child_process');

const records = require('../src/backtest/recordsstore');
const backup = require('../src/backtest/recordsbackup');
const recordsCli = require('../scripts/eval/futures-records');
const {git, makeStore, addSalt, commitAll, makePublicRepo} = require('./fixtures/records-store');

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const made = [];

afterEach(() => jest.restoreAllMocks());
afterAll(() => {
    for (const dir of made) fs.rmSync(dir, {recursive: true, force: true});
});

const keep = (dir) => {
    made.push(dir);
    return dir;
};
const write = (dir, rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), {recursive: true});
    fs.writeFileSync(path.join(dir, rel), text);
};
const codeOf = (fn) => {
    try {
        fn();
    } catch (error) {
        return error.code || error.message;
    }
    return 'ok';
};
/** A private backup folder: a new temporary folder, mode 0700. */
const makeBackupDir = (parent = os.tmpdir()) => {
    const dir = keep(fs.mkdtempSync(path.join(parent, 'records-backup-test-')));
    fs.chmodSync(dir, 0o700);
    return dir;
};

/** A synthetic store with a salt, small records and bulk run outputs, committed. */
function makeFilledStore() {
    const store = keep(makeStore());
    addSalt(store);
    write(store, 'eval/futures-access.jsonl', '{"line":1}\n');
    write(store, 'eval/futures-holdout/record.json', '{"synthetic":true}\n');
    write(store, 'walkforward/w1/progress.json', '{"state":"done"}\n');
    write(store, 'runs/r1/manifest.json', '{"run":"r1"}\n');
    write(store, 'fsd-logs/cell.log', 'synthetic log\n');
    return {store, head: commitAll(store)};
}

describe('a backup of a store', () => {
    test('writes the bundle and its sha256, which check out and verify', () => {
        const {store, head} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        const result = backup.backupStore(store, dest, {repoRoot: pub});
        expect(result).toEqual({head, file: `${head}.bundle`, sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
            reduced: false, written: true, trashed: []});
        expect(fs.readdirSync(dest).sort()).toEqual([`${head}.bundle`, `${head}.bundle.sha256`]);
        const bytes = fs.readFileSync(path.join(dest, `${head}.bundle`));
        expect(sha256(bytes)).toBe(result.sha256);
        expect(fs.readFileSync(path.join(dest, `${head}.bundle.sha256`), 'utf8'))
            .toBe(`${result.sha256}  ${head}.bundle\n`);
        expect(fs.statSync(path.join(dest, `${head}.bundle`)).mode & 0o777).toBe(0o600);
        expect(git(store, 'bundle', 'verify', path.join(dest, `${head}.bundle`))).toBeDefined();
        // The bundle clones back to the same head and the same files, bulk outputs included
        const clone = path.join(keep(fs.mkdtempSync(path.join(os.tmpdir(), 'records-clone-'))), 'c');
        execFileSync('git', ['clone', '-q', path.join(dest, `${head}.bundle`), clone]);
        expect(git(clone, 'rev-parse', 'HEAD').trim()).toBe(head);
        expect(fs.existsSync(path.join(clone, 'walkforward/w1/progress.json'))).toBe(true);
    });

    test('writes nothing in the store or the public repository', () => {
        const {store} = makeFilledStore();
        const pub = keep(makePublicRepo());
        backup.backupStore(store, makeBackupDir(), {repoRoot: pub});
        expect(git(store, 'status', '--porcelain', '--untracked-files=all', '--ignored')).toBe('');
        expect(git(pub, 'status', '--porcelain', '--untracked-files=all', '--ignored')).toBe('');
    });

    test('a second run for the same head is a no-op; a new store commit makes a second backup', () => {
        const {store, head} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        const first = backup.backupStore(store, dest, {repoRoot: pub});
        const mtime = fs.statSync(path.join(dest, `${head}.bundle`)).mtimeMs;
        const again = backup.backupStore(store, dest, {repoRoot: pub});
        expect(again).toEqual(Object.assign({}, first, {written: false, trashed: []}));
        expect(fs.statSync(path.join(dest, `${head}.bundle`)).mtimeMs).toBe(mtime);
        write(store, 'eval/futures-holdout/record2.json', '{"synthetic":2}\n');
        const next = commitAll(store);
        const second = backup.backupStore(store, dest, {repoRoot: pub});
        expect(second.head).toBe(next);
        expect(fs.readdirSync(dest)).toHaveLength(4);
    });

    test('the same store head backs up to the same bundle bytes (bundle of one head is repeatable)', () => {
        const {store} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const a = backup.backupStore(store, makeBackupDir(), {repoRoot: pub});
        const b = backup.backupStore(store, makeBackupDir(), {repoRoot: pub});
        expect(a.sha256).toBe(b.sha256);
    });
});

describe('the reduced backup of a store whose run outputs are too big', () => {
    test('a lowered size limit gives the small records and the salted digests, without the run outputs', () => {
        const {store, head} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        const result = backup.backupStore(store, dest, {repoRoot: pub, maxBytes: 1});
        expect(result).toMatchObject({head, file: `${head}.reduced.bundle`, reduced: true, written: true});
        expect(fs.readdirSync(dest).sort()).toEqual([`${head}.reduced.bundle`, `${head}.reduced.bundle.sha256`]);
        expect(sha256(fs.readFileSync(path.join(dest, result.file)))).toBe(result.sha256);
        const clone = path.join(keep(fs.mkdtempSync(path.join(os.tmpdir(), 'records-clone-'))), 'c');
        execFileSync('git', ['clone', '-q', path.join(dest, result.file), clone]);
        const files = git(clone, 'ls-files').split('\n').filter(Boolean);
        expect(files).toEqual(['eval/futures-access.jsonl', 'eval/futures-holdout/record.json',
            backup.DIGESTS_FILE, 'records.salt'].sort());
        // The digests are those of the store, in the public hash format
        const digests = records.parseHashFile(fs.readFileSync(path.join(clone, backup.DIGESTS_FILE), 'utf8'));
        const now = records.computeHashes(records.checkClean(store, {repoRoot: pub}));
        expect(digests.head).toBe(head);
        expect([...digests.entries]).toEqual([...now.entries]);
        expect(digests.entries.has('walkforward/')).toBe(true);
    });

    test('the reduced bundle of a head is repeatable and a no-op the second time', () => {
        const {store} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        const first = backup.backupStore(store, dest, {repoRoot: pub, maxBytes: 1});
        const again = backup.backupStore(store, dest, {repoRoot: pub, maxBytes: 1});
        expect(again).toEqual(Object.assign({}, first, {written: false, trashed: []}));
        const other = backup.backupStore(store, makeBackupDir(), {repoRoot: pub, maxBytes: 1});
        expect(other.sha256).toBe(first.sha256);
    });

    test('the command says the run outputs are not in the backup', () => {
        const {store} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const out = [];
        expect(recordsCli.run(['--records-dir', store, '--backup', makeBackupDir()], (m) => out.push(m),
            {repoRoot: pub, maxBackupBytes: 1})).toBe(0);
        expect(out).toHaveLength(1);
        expect(out[0]).toMatch(/REDUCED: the store's run outputs \(fsd-logs\/, runs\/, walkforward\/\) are over the/);
        expect(out[0]).toMatch(/records-digests\.sha256/);
    });
});

describe('what the backup refuses', () => {
    test('a store that is not clean, committed, remote-free, 0700 or outside the repository', () => {
        const {store} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        write(store, 'eval/untracked.json', '{}\n');
        expect(codeOf(() => backup.backupStore(store, dest, {repoRoot: pub}))).toBe('RECORDS_DIRTY');
        fs.rmSync(path.join(store, 'eval/untracked.json'));
        git(store, 'remote', 'add', 'origin', 'https://example.invalid/x.git');
        expect(codeOf(() => backup.backupStore(store, dest, {repoRoot: pub}))).toBe('RECORDS_HAS_REMOTE');
        git(store, 'remote', 'remove', 'origin');
        fs.chmodSync(store, 0o755);
        expect(codeOf(() => backup.backupStore(store, dest, {repoRoot: pub}))).toBe('RECORDS_DIR_MODE');
        fs.chmodSync(store, 0o700);
        const empty = keep(makeStore());
        expect(codeOf(() => backup.backupStore(empty, dest, {repoRoot: pub}))).toBe('RECORDS_NO_COMMIT');
        expect(codeOf(() => backup.backupStore(path.join(store, 'nope'), dest, {repoRoot: pub})))
            .toBe('RECORDS_DIR_MISSING');
        expect(fs.readdirSync(dest)).toEqual([]);
    });

    test('a backup folder that is missing, not a folder, not 0700, inside the repository or inside the store', () => {
        const {store} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        expect(codeOf(() => backup.backupStore(store, path.join(dest, 'nope'), {repoRoot: pub})))
            .toBe('BACKUP_DIR_MISSING');
        write(dest, 'file.txt', 'x');
        expect(codeOf(() => backup.backupStore(store, path.join(dest, 'file.txt'), {repoRoot: pub})))
            .toBe('BACKUP_DIR_MISSING');
        fs.chmodSync(dest, 0o755);
        expect(codeOf(() => backup.backupStore(store, dest, {repoRoot: pub}))).toBe('BACKUP_DIR_MODE');
        fs.chmodSync(dest, 0o750);
        expect(codeOf(() => backup.backupStore(store, dest, {repoRoot: pub}))).toBe('BACKUP_DIR_MODE');
        fs.chmodSync(dest, 0o700);

        const inRepo = path.join(pub, 'backups');
        fs.mkdirSync(inRepo, {mode: 0o700});
        expect(codeOf(() => backup.backupStore(store, inRepo, {repoRoot: pub}))).toBe('BACKUP_DIR_INSIDE_REPO');
        // A folder that holds the repository
        const holder = makeBackupDir();
        const nested = path.join(holder, 'repo');
        fs.mkdirSync(nested);
        expect(codeOf(() => backup.backupStore(store, holder, {repoRoot: nested}))).toBe('BACKUP_DIR_INSIDE_REPO');

        const inStore = path.join(store, 'backups');
        fs.mkdirSync(inStore, {mode: 0o700});
        expect(codeOf(() => backup.backupStore(store, inStore, {repoRoot: pub}))).toBe('BACKUP_DIR_INSIDE_STORE');
        // A folder that holds the store
        const holdsStore = makeBackupDir();
        const innerStore = path.join(holdsStore, 'store');
        makeStore(innerStore);
        addSalt(innerStore);
        commitAll(innerStore);
        expect(codeOf(() => backup.backupStore(innerStore, holdsStore, {repoRoot: pub})))
            .toBe('BACKUP_DIR_INSIDE_STORE');
        // A symbolic link into the repository does not get round the check
        const link = path.join(makeBackupDir(), 'link');
        fs.symlinkSync(inRepo, link);
        expect(codeOf(() => backup.backupStore(store, link, {repoRoot: pub}))).toBe('BACKUP_DIR_INSIDE_REPO');
        expect(fs.readdirSync(inRepo)).toEqual([]);
        expect(fs.readdirSync(inStore)).toEqual([]);
    });

    test('a backup of the head that exists with another sha256 is refused and left alone', () => {
        const {store, head} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        backup.backupStore(store, dest, {repoRoot: pub});
        const bundle = path.join(dest, `${head}.bundle`);
        fs.writeFileSync(bundle, 'not the bundle');
        const before = fs.readFileSync(bundle, 'utf8');
        let message = '';
        try {
            backup.backupStore(store, dest, {repoRoot: pub});
        } catch (error) {
            expect(error.code).toBe('BACKUP_EXISTS_DIFFERENT');
            message = error.message;
        }
        expect(message).toContain('existing files are left alone');
        expect(message).toContain('the new bundle was not kept');
        expect(message).toContain('if both pass, keep them, otherwise trash the bundle and its .sha256 file');
        expect(message).not.toMatch(/compare|rejected/);
        for (const real of [dest, store, os.tmpdir()]) expect(message).not.toContain(real);
        expect(fs.readFileSync(bundle, 'utf8')).toBe(before);
        expect(fs.readdirSync(dest).sort()).toEqual([`${head}.bundle`, `${head}.bundle.sha256`]);
    });

    test('a different sha256 file, a missing one or a link where the bundle goes is refused', () => {
        const {store, head} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        const first = backup.backupStore(store, dest, {repoRoot: pub});
        const sidecar = path.join(dest, `${head}.bundle.sha256`);
        fs.writeFileSync(sidecar, `${'0'.repeat(64)}  ${first.file}\n`);
        expect(codeOf(() => backup.backupStore(store, dest, {repoRoot: pub}))).toBe('BACKUP_EXISTS_DIFFERENT');
        expect(fs.readFileSync(sidecar, 'utf8')).toBe(`${'0'.repeat(64)}  ${first.file}\n`);
        fs.rmSync(sidecar);
        // The bundle without its sha256 file is finished, not guessed at
        expect(codeOf(() => backup.backupStore(store, dest, {repoRoot: pub}))).toBe('ok');
        expect(fs.readFileSync(sidecar, 'utf8')).toBe(`${first.sha256}  ${first.file}\n`);

        const other = makeBackupDir();
        fs.symlinkSync(path.join(dest, first.file), path.join(other, first.file));
        expect(codeOf(() => backup.backupStore(store, other, {repoRoot: pub}))).toBe('BACKUP_EXISTS_DIFFERENT');
        expect(fs.readdirSync(other)).toEqual([first.file]);
    });

    test('a backup whose bytes do not read back with the sha256 written is refused', () => {
        const {store, head} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        const final = path.join(dest, `${head}.bundle`);
        const real = fs.chmodSync;
        jest.spyOn(fs, 'chmodSync').mockImplementation((p, mode) => {
            if (p === final) fs.appendFileSync(final, 'flipped');
            return real(p, mode);
        });
        expect(codeOf(() => backup.backupStore(store, dest, {repoRoot: pub}))).toBe('BACKUP_MISMATCH');
        // Nothing is removed: the bad file stays for a person to look at
        expect(fs.existsSync(final)).toBe(true);
    });

    test('git failing to bundle or to verify is refused and leaves no partial file', () => {
        const {store, head} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        const clean = records.checkClean(store, {repoRoot: pub});
        // The stderr names the folders: no message may carry it
        const leaky = `fatal: cannot write ${dest}/${head}.partial in ${store} (${os.tmpdir()})`;
        const failing = (word) => jest.spyOn(records, 'checkClean').mockReturnValue(Object.assign({}, clean, {
            git: (args) => {
                if (args.includes(word)) throw Object.assign(new Error(leaky), {stderr: leaky});
                return clean.git(args);
            },
        }));
        const messageOf = (fn) => {
            try {
                fn();
            } catch (error) {
                return `${error.code}: ${error.message}`;
            }
            return 'ok';
        };
        failing('create');
        const bundleMessage = messageOf(() => backup.backupStore(store, dest, {repoRoot: pub}));
        expect(bundleMessage).toMatch(/^BACKUP_BUNDLE_FAILED: /);
        jest.restoreAllMocks();
        failing('verify');
        const verifyMessage = messageOf(() => backup.backupStore(store, dest, {repoRoot: pub}));
        expect(verifyMessage).toMatch(/^BACKUP_VERIFY_FAILED: /);
        for (const message of [bundleMessage, verifyMessage]) {
            for (const real of [dest, store, os.tmpdir(), 'cannot write']) expect(message).not.toContain(real);
        }
        // Nor does the command's output
        const out = [];
        expect(recordsCli.run(['--records-dir', store, '--backup', dest], (m) => out.push(m), {repoRoot: pub}))
            .toBe(1);
        expect(out.join('\n')).not.toContain(dest);
        expect(out.join('\n')).not.toContain(store);
        jest.restoreAllMocks();
        // A bundle that does not list the store head is refused too
        jest.spyOn(records, 'checkClean').mockReturnValue(Object.assign({}, clean, {
            git: (args) => (args.includes('list-heads') ? '' : clean.git(args)),
        }));
        expect(codeOf(() => backup.backupStore(store, dest, {repoRoot: pub}))).toBe('BACKUP_VERIFY_FAILED');
        expect(fs.readdirSync(dest)).toEqual([]);
        expect(head).toBe(clean.head);
    });

    test('git failing to bundle the reduced snapshot is refused and removes the scratch folder', () => {
        const {store} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        const scratchBefore = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('records-backup-') &&
            !n.startsWith('records-backup-test-'));
        jest.spyOn(fs, 'copyFileSync').mockImplementation(() => {
            throw new Error('boom');
        });
        expect(codeOf(() => backup.backupStore(store, dest, {repoRoot: pub, maxBytes: 1})))
            .toBe('BACKUP_BUNDLE_FAILED');
        const scratchAfter = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('records-backup-') &&
            !n.startsWith('records-backup-test-'));
        expect(scratchAfter).toEqual(scratchBefore);
        expect(fs.readdirSync(dest)).toEqual([]);
    });
});

describe('where the backup folder comes from', () => {
    test('--backup first, then the variable, else BACKUP_DIR_MISSING', () => {
        expect(backup.resolveBackupDir('a', {[backup.BACKUP_ENV]: 'b'})).toBe(path.resolve('a'));
        expect(backup.resolveBackupDir(undefined, {[backup.BACKUP_ENV]: 'b'})).toBe(path.resolve('b'));
        expect(codeOf(() => backup.resolveBackupDir('', {}))).toBe('BACKUP_DIR_MISSING');
        expect(codeOf(() => backup.resolveBackupDir(undefined, undefined))).toBe('BACKUP_DIR_MISSING');
    });

    test('the file sha256 reads a file in chunks', () => {
        const dir = keep(fs.mkdtempSync(path.join(os.tmpdir(), 'records-sha-')));
        const big = Buffer.alloc((1 << 20) * 2 + 5, 7);
        fs.writeFileSync(path.join(dir, 'f'), big);
        expect(backup.fileSha256(path.join(dir, 'f'))).toBe(sha256(big));
        fs.writeFileSync(path.join(dir, 'e'), '');
        expect(backup.fileSha256(path.join(dir, 'e'))).toBe(sha256(''));
    });
});

describe('the records command, --backup', () => {
    test('backs up to the folder it is given, and says what it wrote and that it checked it', () => {
        const {store, head} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        const out = [];
        expect(recordsCli.run(['--records-dir', store, '--backup', dest], (m) => out.push(m), {repoRoot: pub}))
            .toBe(0);
        expect(out).toHaveLength(1);
        expect(out[0]).toMatch(new RegExp(`^Backed up the records store \\(store head ${head}\\) as ` +
            `${head}\\.bundle, sha256 [0-9a-f]{64} \\(read back and compared, git bundle verified\\)\\.$`));
        // The report names no folder
        expect(out[0]).not.toContain(dest);
        expect(out[0]).not.toContain(store);
        const again = [];
        expect(recordsCli.run(['--records-dir', store, '--backup', dest], (m) => again.push(m), {repoRoot: pub}))
            .toBe(0);
        expect(again[0]).toMatch(/already exists as .* with the same sha256: nothing written/);
    });

    test('takes the folder from the environment variable when --backup has no value', () => {
        const {store} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        const env = {[backup.BACKUP_ENV]: dest};
        const out = [];
        expect(recordsCli.run(['--records-dir', store, '--backup'], (m) => out.push(m), {repoRoot: pub, env}))
            .toBe(0);
        expect(fs.readdirSync(dest)).toHaveLength(2);
        // Another flag after it is not its value
        expect(recordsCli.run(['--backup', '--records-dir', store], (m) => out.push(m), {repoRoot: pub, env}))
            .toBe(0);
        expect(out[1]).toMatch(/already exists/);
    });

    test('prints a refusal code and exits 1; with no folder named it refuses BACKUP_DIR_MISSING', () => {
        const {store} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const out = [];
        expect(recordsCli.run(['--records-dir', store, '--backup'], (m) => out.push(m), {repoRoot: pub, env: {}}))
            .toBe(1);
        expect(out[0]).toMatch(/^\[futures-records\] BACKUP_DIR_MISSING: /);
        const inRepo = path.join(pub, 'b');
        fs.mkdirSync(inRepo, {mode: 0o700});
        expect(recordsCli.run(['--records-dir', store, '--backup', inRepo], (m) => out.push(m), {repoRoot: pub}))
            .toBe(1);
        expect(out[1]).toMatch(/^\[futures-records\] BACKUP_DIR_INSIDE_REPO: /);
    });

    test('is one mode: it cannot be combined with another', () => {
        const out = [];
        expect(recordsCli.run(['--check', '--backup', 'x'], (m) => out.push(m))).toBe(1);
        expect(recordsCli.run(['--backup', 'x', '--write'], (m) => out.push(m))).toBe(1);
        expect(recordsCli.run(['--backup', 'x', '--backup', 'y'], (m) => out.push(m))).toBe(1);
        expect(out.every((m) => m.startsWith('usage:'))).toBe(true);
        expect(recordsCli.parseArgs(['--backup', 'x', '--records-dir', 'r']))
            .toEqual({mode: 'backup', backupDir: 'x', recordsDir: 'r'});
    });
});

/** A stand-in for `trash`: moves each file it is given into `trashDir` and logs its calls. Never the real trash. */
function makeTrashStub(mode = 'ok') {
    const dir = keep(fs.mkdtempSync(path.join(os.tmpdir(), 'records-trash-stub-')));
    const trashDir = path.join(dir, 'bin');
    fs.mkdirSync(trashDir);
    const log = path.join(dir, 'calls.log');
    const script = path.join(dir, 'trash');
    const body = mode === 'fail' ? 'exit 3\n'
        : `echo "$@" >> '${log}'\nfor f in "$@"; do [ "$f" = -- ] || mv "$f" '${trashDir}/'; done\n`;
    fs.writeFileSync(script, `#!/bin/sh\n${body}`, {mode: 0o755});
    return {script, trashDir, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n')
        .filter(Boolean) : [])};
}

/** Commit `n` more times in the store, backing up after each; returns the heads, oldest first. */
function backUpMany(store, pub, dest, n, options = {}) {
    const heads = [];
    for (let i = 0; i < n; i++) {
        write(store, `eval/futures-holdout/r${Date.now()}-${heads.length}-${Math.random()}.json`, '{"n":1}\n');
        heads.push(commitAll(store));
        backup.backupStore(store, dest, Object.assign({repoRoot: pub}, options));
    }
    return heads;
}
const names = (head) => [`${head}.bundle`, `${head}.bundle.sha256`];
const commitNew = (store, name) => {
    write(store, `eval/futures-holdout/${name}.json`, `{"name":"${name}"}\n`);
    return commitAll(store);
};

describe('keeping only the newest backups', () => {
    test('5 backups, keep 3 by default: the 2 oldest sets go to the trash, nothing is removed', () => {
        const {store} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        const stub = makeTrashStub();
        const heads = backUpMany(store, pub, dest, 5, {trashCommand: stub.script});
        expect(fs.readdirSync(dest).sort()).toEqual(heads.slice(2).flatMap(names).sort());
        expect(fs.readdirSync(stub.trashDir).sort()).toEqual(heads.slice(0, 2).flatMap(names).sort());
        // One call per old set, each with both of its files
        expect(stub.calls()).toHaveLength(2);
        expect(stub.calls()[0]).toContain(`${heads[0]}.bundle.sha256`);
        // The kept bundles still verify
        for (const head of heads.slice(2)) {
            expect(git(store, 'bundle', 'verify', path.join(dest, `${head}.bundle`))).toBeDefined();
        }
    });

    test('the command names what was trashed; a run with nothing old trashes nothing', () => {
        const {store} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        const stub = makeTrashStub();
        const heads = backUpMany(store, pub, dest, 3, {trashCommand: stub.script});
        expect(stub.calls()).toEqual([]);
        commitNew(store, 'more');
        const out = [];
        expect(recordsCli.run(['--records-dir', store, '--backup', dest], (m) => out.push(m),
            {repoRoot: pub, trashCommand: stub.script})).toBe(0);
        expect(out[0]).toContain('Moved to the trash, as older than the newest backups kept: ' +
            `${names(heads[0]).join(', ')}.`);
        expect(out[0]).not.toContain(dest);
    });

    test('--keep n keeps n; keep 1 leaves only the new backup', () => {
        const {store} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        const stub = makeTrashStub();
        const heads = backUpMany(store, pub, dest, 4, {keep: 2, trashCommand: stub.script});
        expect(fs.readdirSync(dest).sort()).toEqual(heads.slice(2).flatMap(names).sort());
        const last = commitNew(store, 'last');
        const out = [];
        expect(recordsCli.run(['--records-dir', store, '--backup', dest, '--keep', '1'], (m) => out.push(m),
            {repoRoot: pub, trashCommand: stub.script})).toBe(0);
        expect(fs.readdirSync(dest).sort()).toEqual(names(last).sort());
    });

    test('the newest full set always stays; a reduced set goes with its head, with a full one of the same head', () => {
        const {store} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        const stub = makeTrashStub();
        const first = commitNew(store, 'a');
        backup.backupStore(store, dest, {repoRoot: pub, maxBytes: 1, keep: 9, trashCommand: stub.script});
        backup.backupStore(store, dest, {repoRoot: pub, keep: 9, trashCommand: stub.script});
        const firstFiles = [`${first}.bundle`, `${first}.bundle.sha256`, `${first}.reduced.bundle`,
            `${first}.reduced.bundle.sha256`];
        expect(fs.readdirSync(dest).sort()).toEqual(firstFiles);
        const later = backUpMany(store, pub, dest, 3, {maxBytes: 1, trashCommand: stub.script});
        const reducedNames = (h) => [`${h}.reduced.bundle`, `${h}.reduced.bundle.sha256`];
        // The newest full set stays although it is older than the 3 reduced ones: they hold no run outputs
        expect(fs.readdirSync(dest).sort()).toEqual([...firstFiles, ...later.flatMap(reducedNames)].sort());
        expect(fs.readdirSync(stub.trashDir)).toEqual([]);
        // A newer full backup releases it: the old full and the oldest reduced set go to the trash
        const fullHead = commitNew(store, 'full');
        backup.backupStore(store, dest, {repoRoot: pub, trashCommand: stub.script});
        expect(fs.readdirSync(dest).sort()).toEqual([...names(fullHead), ...later.slice(1).flatMap(reducedNames)]
            .sort());
        expect(fs.readdirSync(stub.trashDir).sort()).toEqual([...firstFiles, ...reducedNames(later[0])].sort());
    });

    test('newest is by the store commit order, not by file time', () => {
        const {store} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        const stub = makeTrashStub();
        const heads = backUpMany(store, pub, dest, 3, {trashCommand: stub.script});
        // Make the newest bundle look the oldest by file time
        const past = new Date('2001-01-01T00:00:00Z');
        for (const n of names(heads[2])) fs.utimesSync(path.join(dest, n), past, past);
        const next = commitNew(store, 'n');
        backup.backupStore(store, dest, {repoRoot: pub, keep: 2, trashCommand: stub.script});
        expect(fs.readdirSync(dest).sort()).toEqual([...names(heads[2]), ...names(next)].sort());
    });

    test('the backup just made is never moved', () => {
        const {store} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        const stub = makeTrashStub();
        const heads = backUpMany(store, pub, dest, 2, {trashCommand: stub.script});
        git(store, 'branch', 'side', heads[0]);
        const head = commitNew(store, 's');
        backup.backupStore(store, dest, {repoRoot: pub, keep: 1, trashCommand: stub.script});
        expect(fs.readdirSync(dest).sort()).toEqual(names(head).sort());
    });

    test('files that are not backups, links, and heads the store does not know are left alone', () => {
        const {store} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        const stub = makeTrashStub();
        const stranger = 'f'.repeat(40);
        write(dest, 'notes.txt', 'mine\n');
        write(dest, `${stranger}.bundle`, 'x');
        write(dest, `${stranger}.bundle.sha256`, 'x');
        const heads = backUpMany(store, pub, dest, 3, {trashCommand: stub.script});
        fs.symlinkSync(path.join(dest, 'notes.txt'), path.join(dest, `${heads[0]}.reduced.bundle`));
        commitNew(store, 'z');
        backup.backupStore(store, dest, {repoRoot: pub, keep: 1, trashCommand: stub.script});
        expect(fs.readdirSync(dest)).toEqual(expect.arrayContaining(['notes.txt', `${stranger}.bundle`,
            `${stranger}.bundle.sha256`, `${heads[0]}.reduced.bundle`]));
        expect(fs.readdirSync(stub.trashDir)).not.toContain(`${heads[0]}.reduced.bundle`);
        expect(fs.readdirSync(stub.trashDir)).toContain(`${heads[0]}.bundle`);
    });

    test('a second run is idempotent: same files, nothing more trashed', () => {
        const {store} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        const stub = makeTrashStub();
        backUpMany(store, pub, dest, 5, {trashCommand: stub.script});
        const before = fs.readdirSync(dest).sort();
        const calls = stub.calls().length;
        const again = backup.backupStore(store, dest, {repoRoot: pub, trashCommand: stub.script});
        expect(again.written).toBe(false);
        expect(again.trashed).toEqual([]);
        expect(fs.readdirSync(dest).sort()).toEqual(before);
        expect(stub.calls()).toHaveLength(calls);
    });
});

describe('what the retention refuses, and what it leaves alone', () => {
    test('a missing trash command refuses with BACKUP_TRASH_MISSING and moves nothing; the new backup stays', () => {
        const {store} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        const stub = makeTrashStub();
        const heads = backUpMany(store, pub, dest, 3, {trashCommand: stub.script});
        const head = commitNew(store, 'm');
        const missing = path.join(os.tmpdir(), 'no-such-trash-command-for-tests');
        expect(codeOf(() => backup.backupStore(store, dest, {repoRoot: pub, trashCommand: missing})))
            .toBe('BACKUP_TRASH_MISSING');
        expect(fs.readdirSync(dest).sort()).toEqual([...heads, head].flatMap(names).sort());
        expect(fs.readdirSync(stub.trashDir)).toEqual([]);
        const out = [];
        expect(recordsCli.run(['--records-dir', store, '--backup', dest], (m) => out.push(m),
            {repoRoot: pub, trashCommand: missing})).toBe(1);
        expect(out[0]).toMatch(/^\[futures-records\] BACKUP_TRASH_MISSING: /);
    });

    test('a trash command that fails refuses with BACKUP_TRASH_FAILED', () => {
        const {store} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        const heads = backUpMany(store, pub, dest, 2, {keep: 5});
        commitNew(store, 'f');
        const failing = makeTrashStub('fail');
        expect(codeOf(() => backup.backupStore(store, dest, {repoRoot: pub, keep: 1, trashCommand: failing.script})))
            .toBe('BACKUP_TRASH_FAILED');
        expect(fs.readdirSync(dest)).toEqual(expect.arrayContaining(names(heads[0])));
    });

    test('a failed or refused backup moves nothing', () => {
        const {store} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        const stub = makeTrashStub();
        const heads = backUpMany(store, pub, dest, 3, {trashCommand: stub.script});
        commitNew(store, 'v');
        const spy = jest.spyOn(fs, 'renameSync').mockImplementation(() => {
            throw new Error('disk');
        });
        expect(() => backup.backupStore(store, dest, {repoRoot: pub, keep: 1, trashCommand: stub.script})).toThrow();
        spy.mockRestore();
        // A dirty store is refused before anything is written or moved
        write(store, 'dirty.txt', 'x');
        expect(codeOf(() => backup.backupStore(store, dest, {repoRoot: pub, keep: 1, trashCommand: stub.script})))
            .toMatch(/^RECORDS_/);
        expect(fs.readdirSync(dest).sort()).toEqual(heads.flatMap(names).sort());
        expect(stub.calls()).toEqual([]);
    });

    test('keep must be a whole number of at least 1, checked before anything is written', () => {
        const {store} = makeFilledStore();
        const pub = keep(makePublicRepo());
        const dest = makeBackupDir();
        for (const bad of [0, -1, 1.5, '3', NaN]) {
            expect(codeOf(() => backup.backupStore(store, dest, {repoRoot: pub, keep: bad})))
                .toBe('BACKUP_KEEP_INVALID');
        }
        expect(fs.readdirSync(dest)).toEqual([]);
        expect(backup.KEEP_DEFAULT).toBe(3);
    });

    test('--keep is read only with --backup, once, and as a whole number of at least 1', () => {
        expect(recordsCli.parseArgs(['--backup', 'x', '--keep', '2', '--records-dir', 'r']))
            .toEqual({mode: 'backup', backupDir: 'x', keep: 2, recordsDir: 'r'});
        for (const bad of [['--check', '--keep', '2'], ['--keep', '2'], ['--backup', '--keep', '0'],
            ['--backup', '--keep', 'x'], ['--backup', '--keep', '1.5'], ['--backup', '--keep', '1', '--keep', '2'],
            ['--backup', '--keep']]) {
            expect(() => recordsCli.parseArgs(bad)).toThrow();
        }
    });
});
