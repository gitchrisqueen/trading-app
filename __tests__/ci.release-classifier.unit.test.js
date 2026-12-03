/*
 * The release pre-check (scripts/ci/is-releasable.sh) must agree with Conventional Commits:
 * feat is minor, fix and perf are patch, `!` or a BREAKING CHANGE footer is major, the rest
 * does not release.
 */
const { spawnSync } = require('child_process');
const path = require('path');

const script = path.join(__dirname, '..', 'scripts', 'ci', 'is-releasable.sh');

function releasable(message) {
    const r = spawnSync('bash', [script], { input: message, encoding: 'utf8' });
    return r.status === 0;
}

describe('scripts/ci/is-releasable.sh', () => {
    const yes = [
        'feat: add a thing',
        'feat(backtest): add a thing (#1)',
        'fix: repair it',
        'fix(engine): repair it (#2)',
        'perf(engine): faster replay',
        'refactor!: drop the old API',
        'chore(deps)!: raise the Node floor',
        'feat!: breaking feature',
        'docs: change\n\nBREAKING CHANGE: the output moved',
        'chore: tidy\n\nBREAKING-CHANGE: the flag is gone',
        'Revert "feat: add a thing"',
        'feat(a.b/c-d): scope with punctuation',
    ];
    const no = [
        'refactor: tidy',
        'test: add a case',
        'docs: update the README',
        'build: bump a dev dependency',
        'ci: change a workflow',
        'chore: housekeeping',
        'revert: undo a refactor',
        'T26b-P2: Risk-based bar for the go/no-go (#205)',
        'Fix the two high CodeQL alerts (#220)',
        'feature: not a type',
        'fixes: not a type',
        'feat add a thing',
        'feat:no space',
        'chore: mention BREAKING CHANGE mid-sentence only',
        '',
    ];

    test.each(yes)('releases: %j', (message) => {
        expect(releasable(message)).toBe(true);
    });

    test.each(no)('does not release: %j', (message) => {
        expect(releasable(message)).toBe(false);
    });
});
