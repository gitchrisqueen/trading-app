# CLAUDE.md

Guidance for Claude Code (and other coding agents) working in this repo.

## Purpose

A Node.js trading bot. It reads market data from Deribit (BTC futures, via
`deribit-v2-ws-gitchrisqueen`), applies the strategy in `src/tradinglogic.js`, and
serves a TradingView chart through UDF-compatible datafeeds. The strategy itself is documented
in `wiki/TradingStrategyDoc.md`.

## Stack

- Node.js, CommonJS, Express. Source in `src/` is compiled by Babel (`@babel/preset-env`,
  `@babel/preset-flow`) into `lib/` (`npm run build`); `npm start` runs `lib/app.js`.
- Flow type annotations (`npm run flow`).
- Jest + babel-jest for tests (`__tests__/`, mocks in `__mocks__/`).
- Docker image built from `Dockerfile`.
- `src/tradingview/charting_library/` and `src/tradingview/datafeeds/` are vendored TradingView
  code. Do not edit them; they are excluded from coverage.
- `src/cloudquant/` holds a separate Python strategy script (`ats.py`) and its test.

## Running

```bash
npm install
npm run startlocal        # node --watch with dotenv; logic type from package.json config.logicType
npm run build && npm start
```

The logic type (`deribit` or `none`) comes from `process.argv[2]`, then `LOGIC_TYPE`, and
defaults to `none`. Credentials and host settings are read from environment variables in
`config.js` (`DERIBIT_API_URL`, `DERIBIT_API_KEY`, `DERIBIT_API_SECRET`,
`PORT`, `HOST`). Keep them in a local `.env`; never commit real values.

## Running tests

```bash
npm test                  # Jest in parallel workers, with coverage
npm run test:serial       # the old mode: in band with --detectOpenHandles, for hunting a leaked handle
npm run testunitdebug     # unit tests only (*.unit.test.js)
npm run testintdebug      # integration tests only (*.int.test.js)
```

`*.int.test.js` files talk to the Deribit test network. Coverage thresholds are 80% global
(50% branches for `src/utils.js`), set in `jest.config.js`.

## Conventions

- Unit tests are `__tests__/<module>.unit.test.js`; integration tests are `*.int.test.js`.
- Exchange-specific code lives in its own module (`src/deribit.js`) behind
  the data-connector interface in `src/interfaces/`; UDF adapters live under `src/udf/<exchange>/`.
- CI: `.github/workflows/tradingapp_workflow.yml` runs `npm ci`, `npm run build` and `npm test` on Node 22
  and uploads coverage to Codecov. It skips docs-only changes (`*.md`, `docs/**`, `wiki/**`).
  `.github/workflows/docker.yml` builds the image on PRs when `Dockerfile`, `.dockerignore`,
  `package*.json` or root `*.js` change, and never publishes. Both cancel superseded PR runs.
  `.github/workflows/release.yml` publishes (see Releases below).
- PR titles must be Conventional Commits (`type(scope): summary`). Merges squash, so the title (for a
  one-commit PR, that commit's message) becomes the commit on master and drives the version. Types:
  `feat` is a minor bump; `fix` and `perf` are a patch; `!` after the type (`feat!:`) or a
  `BREAKING CHANGE:` footer is a major bump; `refactor`, `test`, `docs`, `build`, `ci`, `chore` and
  `revert` cut no release. `.github/workflows/pr-title.yml` checks the title (not a required check).
- Releases: `.github/workflows/release.yml` runs at minute 17 of every hour and by hand (Actions, Release,
  Run workflow). It releases only when master has a feat, fix, perf or breaking commit since the last `v*`
  tag AND Jest passed on master HEAD (the newest Jest push run; a docs-only HEAD uses the newest tested
  commit below it). It then pushes tag `vX.Y.Z`, a GitHub Release
  with generated notes, and Docker image `frostbyte07/btc-trading-app:vX.Y.Z` plus `:latest`. No release
  PR, no commit back to master, no npm publish. This is the only place that publishes the image.
  semantic-release lives in its own package, `tools/release/` (own `package.json` and lockfile, exact
  pins), not in the app's `package.json`; it is installed only by the release job.
  Undo a release: roll forward with a `fix:` PR, or fully undo in this order: disable the Release workflow,
  delete the GitHub Release, the tag and the Docker Hub `vX.Y.Z` tag, re-point `latest`, merge the fix,
  re-enable the workflow (details in `docs/releasing.md`).
- Jest mocks chalk (ESM-only) in `__mocks__/chalk.js`. Integration tests (`*.int.test.js`) skip unless
  `DERIBIT_TEST_KEY` and `DERIBIT_TEST_SECRET` are set. Coverage floors are per file in `jest.config.js`.

## graft code index and caveman style (optional tooling)

- graft is a code-graph index. This repo adds a `graft` MCP server (`.mcp.json`) and a skill (`.claude/skills/graft/`). Package: `@nanonets/graft` (install is not version-pinned). Nothing runs automatically: there are no hooks and no status line, and nothing is pre-approved.
- Install: `npm install -g @nanonets/graft`, then run `graft build` once in the repo. `graft build` creates the local `graft/` index, which is gitignored (`/graft/`) and never committed. Until it exists the skill is inert.
- Without the CLI: the `graft` MCP server fails to start and agents use normal Grep and Read. With it, Claude Code starts `graft mcp` (the `graft` binary already on your PATH, no download) only when you approve the project MCP server, under your normal permission settings.
- Opt out for yourself: decline the `graft` MCP server when Claude Code asks (or leave `graft` off PATH, or run `npm uninstall -g @nanonets/graft`). The skill then skips itself.
- Remove everything: delete `.mcp.json`, `.claude/skills/graft/`, `.ignore`, the `/graft/` line in `.gitignore`, the caveman files (`.cursor/rules/caveman.mdc`, `.windsurf/rules/caveman.md`, `.clinerules/caveman.md`) and the blocks between `<!-- caveman-begin -->` and `<!-- caveman-end -->` in `AGENTS.md` and `.github/copilot-instructions.md` (delete those two files if nothing else is in them).
- The caveman rules ask agents for terse replies. They do not apply to code, commits, PRs or docs.
