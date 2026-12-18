# Development & Operations

Commands for building, running, testing, packaging and releasing Nexon. The source of truth for
scripts is `package.json`; this page explains them and the order in which they matter.

## Requirements

- Node.js ≥ 20 and npm
- Git (for snapshots, diffs and change cards)
- A model endpoint configured in `NEXON_HOME` (provider profiles) or a JSON config for the CLI
- Electron 39.8.10 is installed by `npm --prefix desktop install`; the prebuilt binary is used as is

## Setup

```bash
npm run setup          # npm install && npm --prefix desktop/renderer install
npm --prefix desktop install   # Electron shell dependency (desktop/package.json)
```

## Build

```bash
npm run build:core     # tsc -p tsconfig.json && copy computer helper -> dist/
npm run build:renderer # Vite build of desktop/renderer -> desktop/renderer/dist
npm run build          # both
```

The desktop app reads the renderer bundle at startup and runs the kernel from `dist/cli.js`. After
editing `src/`, run `build:core`; after editing `desktop/renderer/src`, run `build:renderer`;
restart the app before testing the change. The renderer build typechecks first, so a type error
leaves the old bundle in place.

## Run

```bash
npm run start          # tsx src/cli.ts (CLI / TUI)
npm run web            # local web service without opening a browser
npm run desktop        # Electron window around the local service
npm run desktop:smoke  # headless check: loads the page, prints one JSON line
```

The desktop app starts or reuses `nexon web --background`; on quit it stops only the daemon it
started. Sessions and settings live in `NEXON_HOME` (default `~/.nexon`).

### CLI

```bash
nexon "create a file hello.txt containing hello" --session ./demo-session   # one-shot task
nexon web --background                                                     # the page's service
nexon stats [--json]        # sessions, turns, tokens, cost per project
nexon doctor [--network]    # config, key variable, git, disk, endpoint
nexon gc [--older-than N] [--apply]   # dry-run by default; --apply deletes
nexon update [--offline]    # reports; never installs
nexon                       # interactive TUI when the terminal allows it
```

## Tests

```bash
npm test                       # every test file, including the real-model integration
npm run test:unit              # kernel unit tests with a mock provider, no network
npm run test:server            # the page's HTTP/SSE path with a scripted model
npm run test:integration       # real model via the configured endpoint
npx tsx --test tests/<name>.test.ts   # one file
```

- **Unit tests** cover the prompt/tool shape, env filtering, truncation, cost, status line, real
  bash execution, transcript-edit validation, the loop, empty-reply detection, session resume and
  the stall guard.
- **Feature tests** cover skills, hooks, user commands, MCP, the file tools, Git writes and
  redaction, snapshots, pty, attachments, session search, suggestions, trace redaction, provider
  adapters/fallback, CLI commands, TUI, permissions, teams and browser guard.
- **Server tests** cover the page protocol, approvals, permission modes, per-folder trust, the
  provider API (a key never appears in a response) and the theme script.
- **Integration test** runs the real loop against the configured model.

## Packaging

```bash
npm run pack:dir     # unpacked build in release/win-unpacked
npm run dist:win     # NSIS + zip (unsigned unless CSC_LINK / CSC_KEY_PASSWORD are set)
npm run dist:mac     # dmg + zip
npm run dist:linux   # AppImage + deb
```

- `electron-builder.yml`'s `files` is a per-file whitelist. A new module the desktop shell loads at
  startup must be added there; `scripts/startup-chain.cjs` lists that chain and
  `scripts/release-check.cjs` fails a package that misses one.
- `npmRebuild` is off: `node-pty` ships a prebuilt binary for Electron's ABI. After an Electron
  upgrade that changes the ABI, run `npm run rebuild:electron` (needs the MSVC Spectre-mitigated
  libraries).

### Release check

```bash
node scripts/release-check.cjs release/win-unpacked
```

Checks that `app.asar` contains the shell's CommonJS marker, the licence notice, the built page
and every module on the startup chain, and that `Nexon.exe` carries a product version. Run it
before publishing a build.

### Release workflow

Release notes are bilingual (Chinese and English) and live in `CHANGELOG.md` under
`## [vX.Y.Z] - date` with `### 中文` and `### English` sections. `node scripts/gen-release-notes.mjs
vX.Y.Z` turns one entry into `release-notes.md` (GitHub `<details>` layout, Chinese open by default)
and fails when either section is missing.

`.github/workflows/release.yml` runs on `v*` tags (or `workflow_dispatch` for a build-only check):

1. `prepare` verifies the tag matches `package.json`'s version, generates the bilingual release
   notes and creates (or updates) a draft GitHub Release with those notes as its body.
2. `windows`, `macos` and `linux` jobs build in parallel: `latest.yml` for stable, `beta.yml` when
   the tag contains `-` or dispatch sets `channel=beta`; Windows runs `scripts/release-check.cjs`.
   macOS builds unsigned and non-notarized (`identity=null`, `notarize=false`) for x64 + arm64,
   producing dmg + zip + `latest-mac.yml`; Linux builds AppImage + deb + `latest-linux.yml`.
3. Each job uploads its assets (installers, blockmaps, zips, feed yml) to the draft; a final
   `checksums` job downloads the assets and uploads one `SHA256SUMS`.

A human reviews the draft and flips it to published (`gh release edit vX.Y.Z --repo
JochenYang/Nexon --draft=false --notes-file release-notes.md` — the notes file is not optional, or
the release page is empty). `.github/workflows/publish-mirror.yml` hooks `release: published` and
mirrors the published assets to ModelScope: assets first, feed yml last. It needs the repository
variable `MODELSCOPE_REPO` and secret `MODELSCOPE_TOKEN`; without them it skips with a notice.
Manual backfill: `gh workflow run publish-mirror.yml -f tag=vX.Y.Z`. Drafts are never mirrored, so
a discarded version does not reach ModelScope.

Auto-update uses `electron-updater` with ModelScope first (`https://modelscope.cn/models/jochenYang/Nexon/resolve/master`)
and GitHub Releases as the fallback; `NEXON_UPDATE_URL` or `update_url` in settings replaces both
with a single base. Check requests fall back in order when the primary does not answer, and checks
are serialized so the timer and the manual button cannot swap the feed under each other. Current
platform state: Windows is built and verified; macOS ships unsigned (no notarization yet) and
staged rollouts are deferred.

## Recovery & diagnostics

- `desktop/diagnostics.js`, `desktop/code-cache.js` and `desktop/recovery.js` handle renderer
  cache, diagnostics and startup recovery; `desktop/scripts/*` hold the probes that check them.
- `npm run desktop:cache-probe` and `npm run desktop:diagnostics-probe` exercise those paths.
