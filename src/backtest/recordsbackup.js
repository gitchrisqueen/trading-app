/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The backup of the private records store (ruling 297 (3); issue #580; docs/futures-holdout.md, "Where the T28
 * records live").
 *
 * After each store commit, `npm run eval:futures-records -- --records-dir <records-dir> --backup <backup-dir>` copies
 * the store into a private backup folder (`<backup-dir>`, mode 0700, outside this repository and outside the store):
 *
 *   <store-head>.bundle         a `git bundle` of every ref of the store (history included)
 *   <store-head>.bundle.sha256  its sha256, in `sha256sum -c` format
 *
 * A bundle over MAX_BUNDLE_BYTES (200 MB) is replaced by `<store-head>.reduced.bundle` (and its `.sha256`): a bundle of
 * ONE commit holding every tracked file except the bulk run outputs (BULK: `walkforward/`, `runs/`, `fsd-logs/`) plus
 * `records-digests.sha256`, the salted digests of every record in the format of the public hash file. The run outputs
 * themselves are then not in the backup, and the command says so.
 *
 * The backup is written under a temporary name, checked with `git bundle verify`, renamed, and its bytes are read back
 * and hashed again against the sha256 file. A backup that already exists for the same head with the same sha256 is a
 * no-op; one with another sha256 is refused and left alone. Reads no market data and writes nothing in the store or
 * in this repository. Backtest records only: nothing places an order or talks to an exchange.
 *
 * Retention (issue #611): once the new backup is written and verified, only the newest `keep` store heads' backups
 * (default 3, KEEP_DEFAULT) stay in the folder, each with its `.sha256` and its `.reduced` form if there is one, plus
 * the newest full set (a reduced bundle has no history and no run outputs). Newest
 * is by the store's own commit order. Every older set is moved to the trash with the `trash` command, one set at a
 * time, never removed: a missing `trash` command refuses (BACKUP_TRASH_MISSING) and moves nothing. A failed or
 * unverified backup throws before this step, so it moves nothing. A file that is not a backup name, a link, and a head
 * the store does not know are never touched.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {execFileSync} = require('child_process');

const records = require('./recordsstore');

/** The one documented environment variable that names the backup folder when `--backup` has no value. */
const BACKUP_ENV = 'FUTURES_RECORDS_BACKUP_DIR';
/** A bundle over this many bytes is replaced by the reduced one (ruling 297 (3): about 200 MB). */
const MAX_BUNDLE_BYTES = 200 * 1024 * 1024;
/** The digests file inside a reduced bundle. */
const DIGESTS_FILE = 'records-digests.sha256';
/** How many store heads' backups stay in the folder (issue #611). */
const KEEP_DEFAULT = 3;
/** The names of a backup's files: `<head>.bundle`, `<head>.reduced.bundle` and their `.sha256`. */
const BACKUP_NAME = /^([0-9a-f]{40}|[0-9a-f]{64})(\.reduced)?\.bundle(\.sha256)?$/;
const DOCS = 'docs/futures-holdout.md, "Where the T28 records live"';
/** Fixed identity and dates, so the reduced bundle of one store head is the same bytes every time. */
const SNAPSHOT_DATE = '2000-01-01T00:00:00Z';
const SNAPSHOT_CONFIG = ['-c', 'user.name=records-backup', '-c', 'user.email=records-backup@invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.fileMode=false', '-c', 'core.autocrlf=false'];

const fail = (code, message) => {
    throw new records.RecordsStoreError(message, code);
};

const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));

/** The sha256 of a file, read in chunks (a bundle can be hundreds of megabytes). */
function fileSha256(file) {
    const hash = crypto.createHash('sha256');
    const fd = fs.openSync(file, 'r');
    try {
        const buffer = Buffer.alloc(1 << 20);
        let n = fs.readSync(fd, buffer, 0, buffer.length, null);
        while (n > 0) {
            hash.update(buffer.subarray(0, n));
            n = fs.readSync(fd, buffer, 0, buffer.length, null);
        }
    } finally {
        fs.closeSync(fd);
    }
    return hash.digest('hex');
}

/** The backup folder: `given` (a `--backup` value), else the environment variable, else a refusal. */
function resolveBackupDir(given, env = process.env) {
    const dir = given || (env || {})[BACKUP_ENV];
    if (!dir || typeof dir !== 'string') {
        fail('BACKUP_DIR_MISSING', `Name the private backup folder: --backup <backup-dir> or ${BACKUP_ENV} (${DOCS})`);
    }
    return path.resolve(dir);
}

/**
 * The backup folder's shape. Refuses, in order:
 *   BACKUP_DIR_MISSING       the folder does not exist or is not a folder;
 *   BACKUP_DIR_MODE          its mode is not 0700 (owner only);
 *   BACKUP_DIR_INSIDE_REPO   it is inside the public repository's working tree, or holds it;
 *   BACKUP_DIR_INSIDE_STORE  it is inside the records store, or holds it.
 * @returns {string} the folder's real path
 */
function checkBackupDir(dir, {repoRoot, storeRoot}) {
    let stat;
    try {
        stat = fs.statSync(dir);
    } catch (error) {
        fail('BACKUP_DIR_MISSING', `The backup folder <backup-dir> does not exist (${error.code}) (${DOCS})`);
    }
    if (!stat.isDirectory()) fail('BACKUP_DIR_MISSING', `The backup folder <backup-dir> is not a folder (${DOCS})`);
    const mode = stat.mode & 0o777;
    if (mode !== 0o700) {
        fail('BACKUP_DIR_MODE', `The backup folder <backup-dir> has mode ${mode.toString(8).padStart(4, '0')}, not ` +
            `0700: run chmod 700 on it (${DOCS})`);
    }
    const root = fs.realpathSync(dir);
    if (records.isInside(repoRoot, root) || records.isInside(root, repoRoot)) {
        fail('BACKUP_DIR_INSIDE_REPO', 'The backup folder <backup-dir> overlaps the public repository\'s working ' +
            `tree: it must lie outside it (${DOCS})`);
    }
    if (records.isInside(storeRoot, root) || records.isInside(root, storeRoot)) {
        fail('BACKUP_DIR_INSIDE_STORE', `The backup folder <backup-dir> overlaps the records store: it must lie ` +
            `outside it (${DOCS})`);
    }
    return root;
}

/** Remove a leftover of ours, if there is one. */
const dropFile = (file) => fs.rmSync(file, {force: true});

/** The full bundle of every ref of the store, written to `file` (BACKUP_BUNDLE_FAILED when git refuses). */
function bundleStore(store, file) {
    dropFile(file);
    try {
        store.git(['-c', 'pack.threads=1', 'bundle', 'create', '-q', file, '--all']);
    } catch (error) {
        dropFile(file);
        fail('BACKUP_BUNDLE_FAILED', 'git could not bundle the records store (git\'s message is withheld: it can ' +
            `name folders): check the disk space and run git fsck in the store (${DOCS})`);
    }
}

/**
 * The reduced bundle: one commit with every tracked file outside BULK plus DIGESTS_FILE, built in a scratch folder
 * that is removed afterwards.
 */
function bundleReduced(store, file) {
    const hashes = records.computeHashes(store);
    const names = store.git(['ls-files', '-z']).split('\0').filter(Boolean).sort();
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'records-backup-'));
    const env = Object.assign(cleanEnv(), {GIT_AUTHOR_DATE: SNAPSHOT_DATE, GIT_COMMITTER_DATE: SNAPSHOT_DATE});
    const git = (args) => execFileSync('git', ['-C', scratch, ...SNAPSHOT_CONFIG, ...args], {encoding: 'utf8', env,
        stdio: ['ignore', 'pipe', 'pipe']});
    try {
        git(['init', '-q']);
        git(['symbolic-ref', 'HEAD', 'refs/heads/main']);
        for (const name of names.filter((n) => !records.BULK.some((b) => n.startsWith(b)))) {
            fs.mkdirSync(path.dirname(path.join(scratch, name)), {recursive: true});
            fs.copyFileSync(path.join(store.root, name), path.join(scratch, name));
        }
        fs.writeFileSync(path.join(scratch, DIGESTS_FILE), records.renderHashFile(hashes));
        git(['add', '-A']);
        git(['commit', '-q', '-m', `records backup, reduced, of store head ${store.head}`]);
        dropFile(file);
        git(['-c', 'pack.threads=1', 'bundle', 'create', '-q', file, '--all']);
    } catch (error) {
        dropFile(file);
        if (error instanceof records.RecordsStoreError) throw error;
        fail('BACKUP_BUNDLE_FAILED', 'git could not bundle the reduced snapshot (git\'s message is withheld: it ' +
            `can name folders): check the disk space of the temporary folder (${DOCS})`);
    } finally {
        fs.rmSync(scratch, {recursive: true, force: true});
    }
}

/** `git bundle verify` on `file` (BACKUP_VERIFY_FAILED); a full bundle must also list the store head. */
function verifyBundle(store, file, expectHead) {
    try {
        store.git(['bundle', 'verify', file]);
        if (expectHead && !store.git(['bundle', 'list-heads', file]).includes(`${expectHead} `)) {
            throw new Error('the bundle does not list the store head');
        }
    } catch (error) {
        fail('BACKUP_VERIFY_FAILED', 'git bundle verify refused the new backup (git\'s message is withheld: it can ' +
            `name folders): nothing was kept; check the disk space and run git fsck in the store (${DOCS})`);
    }
}

/** `keep` as an integer of at least 1 (BACKUP_KEEP_INVALID). */
function checkKeep(keep) {
    if (!Number.isInteger(keep) || keep < 1) {
        fail('BACKUP_KEEP_INVALID', `--keep must be a whole number of at least 1 (${DOCS})`);
    }
    return keep;
}

/** Move `files` to the trash with `command`: BACKUP_TRASH_MISSING when it is not there, else BACKUP_TRASH_FAILED. */
function trashFiles(command, files) {
    try {
        execFileSync(command, ['--', ...files], {stdio: ['ignore', 'ignore', 'ignore']});
    } catch (error) {
        if (error.code === 'ENOENT') {
            fail('BACKUP_TRASH_MISSING', 'The trash command is not installed (trash-cli): the new backup is kept and ' +
                `no older backup was moved; install trash-cli and run the backup again (${DOCS})`);
        }
        fail('BACKUP_TRASH_FAILED', 'The trash command failed (its own message is withheld: it can name folders): ' +
            'the new backup is kept; older backups may remain in <backup-dir>; run `trash -- <file>` by hand on one ' +
            `old bundle to see why, then run the backup again (${DOCS})`);
    }
}

/**
 * Keep the backups of the newest `keep` store heads in `root`, plus the newest full (not reduced) set wherever it is;
 * move every other older set (bundle and `.sha256`, full and reduced) to the trash. Newest is by the store's
 * commit order, and `head` (the backup just made) always stays. A file that is not a backup name, one that is not a
 * plain file, and a head the store does not know are left alone.
 * @returns {string[]} the names moved to the trash
 */
function pruneBackups(store, root, head, {keep, trashCommand}) {
    const order = new Map(store.git(['rev-list', '--all']).split('\n').filter(Boolean).map((h, i) => [h, i]));
    order.set(head, -1);
    const sets = new Map();
    for (const name of fs.readdirSync(root)) {
        const match = BACKUP_NAME.exec(name);
        if (!match || !order.has(match[1]) || !isFile(path.join(root, name))) continue;
        sets.set(match[1], (sets.get(match[1]) || []).concat(name));
    }
    const newestFirst = [...sets.keys()].sort((a, b) => order.get(a) - order.get(b));
    // A reduced backup has no history and no run outputs, so the newest FULL set (a bundle and its .sha256) always
    // stays, even when it is older than the newest `keep` heads: it may be the only copy of the run outputs.
    const hasFull = (h) => sets.get(h).includes(`${h}.bundle`) && sets.get(h).includes(`${h}.bundle.sha256`);
    const lastFull = newestFirst.find(hasFull);
    const trashed = [];
    for (const old of newestFirst.slice(keep).filter((h) => h !== lastFull)) {
        const names = sets.get(old).sort();
        trashFiles(trashCommand, names.map((n) => path.join(root, n)));
        trashed.push(...names);
    }
    return trashed;
}

/**
 * Back the store up (see the file comment). Refuses with checkClean's codes (the store must be a clean, committed,
 * remote-free 0700 repository outside this one), checkBackupDir's, then:
 *   BACKUP_BUNDLE_FAILED   git could not write the bundle;
 *   BACKUP_VERIFY_FAILED   `git bundle verify` refused it;
 *   BACKUP_EXISTS_DIFFERENT  a backup of this head exists with another sha256 (or without its sha256 file): left alone;
 *   BACKUP_MISMATCH        the bytes read back do not have the sha256 written;
 * and, after the backup is kept, while it moves the older sets to the trash:
 *   BACKUP_KEEP_INVALID    `keep` is not a whole number of at least 1 (checked before anything is written);
 *   BACKUP_TRASH_MISSING   the `trash` command is not installed: nothing was moved;
 *   BACKUP_TRASH_FAILED    `trash` failed.
 * @param {string} dir  the store
 * @param {string} backupDir
 * @param {{repoRoot: string, maxBytes?: number, keep?: number, trashCommand?: string}} options  `maxBytes` and
 *   `trashCommand` are for tests only
 * @returns {{head: string, file: string, sha256: string, reduced: boolean, written: boolean, trashed: string[]}}
 */
function backupStore(dir, backupDir, {repoRoot, maxBytes = MAX_BUNDLE_BYTES, keep = KEEP_DEFAULT,
    trashCommand = 'trash'}) {
    checkKeep(keep);
    const store = records.checkClean(dir, {repoRoot});
    const root = checkBackupDir(backupDir, {repoRoot, storeRoot: store.root});
    const partial = path.join(root, `${store.head}.partial`);
    let reduced = false;
    bundleStore(store, partial);
    if (fs.statSync(partial).size > maxBytes) {
        reduced = true;
        bundleReduced(store, partial);
    }
    const file = `${store.head}${reduced ? '.reduced' : ''}.bundle`;
    const final = path.join(root, file);
    const sidecar = `${final}.sha256`;
    try {
        verifyBundle(store, partial, reduced ? null : store.head);
        const sha256 = fileSha256(partial);
        const text = `${sha256}  ${file}\n`;
        const existing = [final, sidecar].filter((p) => fs.existsSync(p) || isLink(p));
        if (existing.length) {
            const same = isFile(final) && fileSha256(final) === sha256;
            if (!same || (existing.length === 2 && !(isFile(sidecar) && fs.readFileSync(sidecar, 'utf8') === text))) {
                fail('BACKUP_EXISTS_DIFFERENT', `A backup of store head ${store.head} already exists with another ` +
                    `sha256, a different .sha256 file or a link in place of the bundle: the existing files are left ` +
                    `alone and the new bundle was not kept: run sha256sum -c and git bundle verify on them; if both ` +
                    `pass, keep them, otherwise trash the bundle and its .sha256 file and run again (${DOCS})`);
            }
        }
        const written = !isFile(sidecar);
        if (!isFile(final)) fs.renameSync(partial, final);
        if (written) fs.writeFileSync(sidecar, text, {mode: 0o600, flag: 'wx'});
        fs.chmodSync(final, 0o600);
        if (fileSha256(final) !== sha256 || fs.readFileSync(sidecar, 'utf8') !== text) {
            fail('BACKUP_MISMATCH', `The backup ${file} does not have the sha256 written for it: nothing was ` +
                `removed; check the disk, then follow the recovery steps (${DOCS})`);
        }
        const trashed = pruneBackups(store, root, store.head, {keep, trashCommand});
        return {head: store.head, file, sha256, reduced, written, trashed};
    } finally {
        dropFile(partial);
    }
}

const isFile = (p) => {
    try {
        return fs.lstatSync(p).isFile();
    } catch (error) {
        return false;
    }
};
const isLink = (p) => {
    try {
        return fs.lstatSync(p).isSymbolicLink();
    } catch (error) {
        return false;
    }
};

module.exports = {backupStore, resolveBackupDir, checkBackupDir, fileSha256, BACKUP_ENV, MAX_BUNDLE_BYTES,
    DIGESTS_FILE, KEEP_DEFAULT};
