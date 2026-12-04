/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Tests for the ignore settings in jest.config.js (issue #150). A checkout can hold git worktrees below its root
 * (agent worktrees live in .claude/worktrees/). Jest must not run their tests or collect their coverage, and the
 * rule must be anchored to the checkout's own .claude/ folder, so a checkout that is itself a worktree under
 * .claude/worktrees/ still runs its own tests. The config is resolved by Jest's own normalizer, with the real
 * rootDir replaced by a temporary one.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');
const {normalize} = require('jest-config');

const baseConfig = require('../jest.config');

// Keys that point at files of this checkout; the temporary roots below do not have them.
const withoutCheckoutFiles = {...baseConfig, setupFilesAfterEnv: [], collectCoverage: false};
delete withoutCheckoutFiles.coverageThreshold;

const scratch = [];

function makeRoot(...segments) {
    const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jest-ignore-')));
    scratch.push(top);
    const root = path.join(top, ...segments);
    fs.mkdirSync(root, {recursive: true});
    return root;
}

function writeTest(root, ...segments) {
    const file = path.join(root, ...segments);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, "test('x', () => {});\n");
    return file;
}

async function resolve(root) {
    const {options} = await normalize({...withoutCheckoutFiles, rootDir: root}, {});
    return options;
}

const ignored = (patterns, file) => patterns.some((pattern) => new RegExp(pattern).test(file));

afterAll(() => {
    scratch.forEach((dir) => fs.rmSync(dir, {recursive: true, force: true}));
});

describe.each([
    ['an ordinary checkout', []],
    ['a checkout that is itself a worktree under .claude/worktrees/', ['.claude', 'worktrees', 'issue-1']],
])('resolved ignore patterns in %s', (name, segments) => {
    let root;
    let options;

    beforeAll(async () => {
        root = makeRoot(...segments);
        options = await resolve(root);
    });

    test('a test file of a nested worktree is ignored for tests, modules and coverage', () => {
        const nested = path.join(root, '.claude', 'worktrees', 'other', '__tests__', 'a.unit.test.js');
        const nestedSource = path.join(root, '.claude', 'worktrees', 'other', 'src', 'engine', 'a.js');
        expect(ignored(options.testPathIgnorePatterns, nested)).toBe(true);
        expect(ignored(options.modulePathIgnorePatterns, nested)).toBe(true);
        expect(ignored(options.coveragePathIgnorePatterns, nestedSource)).toBe(true);
    });

    test("the root's own tests and sources are not ignored", () => {
        const own = path.join(root, '__tests__', 'a.unit.test.js');
        const ownSource = path.join(root, 'src', 'engine', 'a.js');
        expect(ignored(options.testPathIgnorePatterns, own)).toBe(false);
        expect(ignored(options.modulePathIgnorePatterns, own)).toBe(false);
        expect(ignored(options.coveragePathIgnorePatterns, ownSource)).toBe(false);
    });

    test('node_modules stays ignored for tests and coverage', () => {
        expect(ignored(options.testPathIgnorePatterns, path.join(root, 'node_modules', 'x', '__tests__', 'a.test.js')))
            .toBe(true);
        expect(ignored(options.coveragePathIgnorePatterns, path.join(root, 'node_modules', 'x', 'src', 'a.js')))
            .toBe(true);
    });
});

test('a nested worktree below a root that is itself under .claude/worktrees/ is still ignored', async () => {
    const root = makeRoot('.claude', 'worktrees', 'issue-1');
    const options = await resolve(root);
    const nested = path.join(root, '.claude', 'worktrees', 'issue-2', '__tests__', 'a.unit.test.js');
    expect(ignored(options.testPathIgnorePatterns, nested)).toBe(true);
});

test('jest lists only the own tests of a checkout that has nested worktrees', () => {
    const root = makeRoot('.claude', 'worktrees', 'issue-1');
    const own = writeTest(root, '__tests__', 'own.unit.test.js');
    writeTest(root, '.claude', 'worktrees', 'other', '__tests__', 'nested.unit.test.js');
    const jestBin = path.join(__dirname, '..', 'node_modules', 'jest', 'bin', 'jest.js');
    const config = JSON.stringify({...withoutCheckoutFiles, rootDir: root});
    const result = spawnSync(process.execPath, [jestBin, '--listTests', '--config', config], {encoding: 'utf8'});
    expect(result.status).toBe(0);
    expect(result.stdout.split('\n').filter(Boolean)).toEqual([own]);
});
