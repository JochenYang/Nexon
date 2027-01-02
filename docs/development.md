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
npm run build:core     # verify bundled search engine, tsc -> dist/, copy computer helper
npm run build:renderer # Vite build of desktop/renderer -> desktop/renderer/dist
npm run build          # both
```

`build:core` first runs `scripts/fetch-native-search.mjs`: it verifies each platform's bundled
ripgrep binary in `resources/native-search/` against `manifest.json` (downloading and checksum-
checking a missing or mismatched file from the pinned release) and marks Unix binaries executable.
The enhanced search setting uses that binary for `grep` (and for `find` outside git on macOS/Linux
when `bfs` is installed); without an engine the tools keep their built-in implementation.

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
nexon exec "task" --output-format json --output-schema ./schema.json        # machine result
nexon exec "task" --output-format stream-json --output-last-message ./last.txt
nexon web --background                                                     # the page's service
nexon stats [--json]        # sessions, turns, tokens, cost per project
nexon doctor [--network]    # config, key variable, git, disk, endpoint
nexon gc [--older-than N] [--apply]   # dry-run by default; --apply deletes
nexon update [--offline]    # reports; never installs
nexon                       # interactive TUI when the terminal allows it
```

`--profile NAME` (or `NEXON_PROFILE`) selects an isolated state folder under
`<NEXON_HOME>/profiles/<name>`; invalid names exit with status 2 instead of falling back.

`--output-format text` is the default; `json` writes one `ExecResult` envelope with
`schemaVersion: 1`, and `stream-json` writes one JSONL event per line followed by that result.
`--output-schema` validates the final answer against a JSON Schema subset; exit codes distinguish
success (0), run failure (1), usage/schema definition error (2), refused folder (3), tamper write
failure (4), output-schema mismatch (5) and last-message write failure (6). `sdk/index.ts` is the
thin TypeScript client over this protocol (`NexonClient`, `Thread`, `run`, `runStreamed`,
`resumeThread`); it invokes the CLI with argv and never reads private storage.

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
- **Multi-agent collaboration tests** live in `tests/multi-agent-*.test.ts` (run explicitly with
  `npx tsx --import ./tests/fixtures/test-isolation.ts --test --test-concurrency=1 tests/multi-agent-*.test.ts`;
  `test:unit` and `test:server` only run their single entry file). They use scripted providers and
  controllable gates (no network, no paid model calls) to cover run identity and stop races,
  message steering/queueing and receipts, report persistence and crash recovery windows,
  dispatch modes and role access tiers, routing and budgets, admission/concurrency/dedupe and the
  shared workspace write lock, control tools, dependencies and acceptance verdicts, settings and
  fork isolation. Real-model and real-window checks are recorded separately under
  `.devflow/multi-agent-collaboration/`. The single dispatch switch is `subagent_dispatch_mode`
  (`auto` by default; `off` freezes new admission and queued continuations while keeping in-flight
  runs viewable, stoppable and steerable).
- **Integration test** runs the real loop against the configured model.
- **Isolation**: `npm test`, `test:unit` and `test:server` load `tests/fixtures/test-isolation.ts`,
  which creates a temporary `NEXON_HOME`, clears proxy variables, points git at empty global
  config, and installs `tests/fixtures/network-guard.ts` (non-loopback `fetch`/`net.connect`
  attempts fail with `ERR_NEXON_TEST_NETWORK_BLOCKED`; loopback and `NEXON_TEST_NETWORK_ALLOWLIST`
  are allowed. `test:integration` and `NEXON_TEST_ALLOW_NETWORK=1` bypass it for real endpoints).
- **Release tests** (`tests/release-pipeline.test.ts`) pin the release-chain invariants that broke
  earlier releases — workflow steps, builder config, mirror script, update feed and version
  sources. Any repeated bug or blocking release/build failure gets a deterministic test here or in
  its feature suite instead of a prose reminder; the test must fail when the fix is removed.
- **Harness and cache tests** cover the tool pipeline and error codes
  (`tests/harness-pipeline.test.ts`), config validation/catalog (`tests/config-validation.test.ts`),
  session durability (`tests/session-durability.test.ts`), fork boundaries
  (`tests/fork-boundary.test.ts`), hook isolation (`tests/hooks-isolation.test.ts`), on-demand tool
  loading (`tests/tool-loading.test.ts`), prompt caching (`tests/prompt-cache.test.ts`,
  `tests/provider-extra.test.ts`), and the desktop follow-up behaviours in
  `tests/desktop-harness-followup.test.ts` (side-question read-only tools and filtered history,
  goal/context single trailing message, custom opener path validation and settings API).

### Quality gates

```bash
node scripts/run-gates.mjs             # static + types + config-validation + harness-gates + deps + deps-pinned + structure
node scripts/run-gates.mjs --list      # list gate names and descriptions
node scripts/run-gates.mjs --only deps,deps-pinned  # source imports and dependency versions
node scripts/run-gates.mjs --only structure         # structure rules (AST)
npm run lint:rules                     # structure rules standalone; --list / --only id1,id2
node scripts/perf-gate.mjs             # per-user-path synthetic benchmarks -> .tmp/perf-gate.json
node scripts/perf-gate.mjs --list      # list benchmark paths
```

`run-gates.mjs` runs gates one at a time and stops at the first failure; `perf-gate.mjs` runs each
path in an independent child process with a fixed seed so two runs can be compared. Paths cover
command policy, transcript budget, config loading, session open/history replay (`session-open`),
long-session event replay and streamed text deltas (`stream-long-session`), context usage over a
long message list (`context-long`), large bash output spilling (`tool-output`), session overview
listing (`overview-scale`) and code worker lifecycle (`worker-lifecycle`); select a subset with
`node scripts/perf-gate.mjs --only session-open,tool-output`. Every record carries a checksum
derived from deterministic inputs/outcomes so equal seeds compare across runs, plus a
`memoryAfter` snapshot (`rss`, `heapUsed`, `external` in bytes) taken after timing and assertions —
it is a post-run reading, not a peak measurement. The `deps`
gate uses `scripts/check-deps.mjs` (TypeScript compiler API) to require every external import under
`src/` to be declared in `package.json`; `deps-pinned` checks version specs are explicit semver
ranges or exact versions (no `*`/`latest`/URLs/`file:`/`workspace:`). The `structure` gate uses
`scripts/check-structure.mjs` (TypeScript AST) to enforce the executable skeleton: page-layer JSX
must use beUI controls and semantic color tokens, renderer code stays off Node/Electron builtins
and the shared API bridge, the kernel stays Electron-free, Electron webPreferences stay hardened,
and source code avoids explicit `any`. Each rule declares its own directory scope, so the UI rules
are rolled out one directory at a time (currently `desktop/renderer/src/panels`); list them with
`npm run lint:rules -- --list` and add fixture cases in `tests/structure-rules.test.ts`.
Security boundaries and out-of-scope reports are documented in [SECURITY.md](../SECURITY.md).
`tests/prompt-cache.test.ts` covers the cache-tail marker, placement of the status line and
protocol-specific cache key defaults. `tests/agent-cache-contract.test.ts` checks session identity,
resuming tool declarations and review evidence. `tests/session-affinity.test.ts` and
`tests/provider-cache-routing.test.ts` exercise provider routing and explicit breakpoints.
Further suites cover the contracts added with the harness batch: command catalog/template
expansion (`tests/commands.test.ts`, `tests/command-catalog.test.ts`), rewind scope and branch
projection (`tests/rewind-scope.test.ts`, `tests/branch-tree.test.ts`), unified background work
and Spaces (`tests/background-work.test.ts`, `tests/workline.test.ts`), code tool orchestration
and capability/tool-review ports (`tests/code-tool.test.ts`, `tests/conformance-code.test.ts`,
`tests/conformance-permissions.test.ts`, `tests/tool-review.test.ts`), profiles and versioned
storage (`tests/profile.test.ts`, `tests/storage-migration.test.ts`,
`tests/storage-callers.test.ts`), telemetry/eval (`tests/telemetry.test.ts`,
`tests/telemetry-hotpath.test.ts`) and the settings real-window probe
(`node desktop/scripts/settings-probe.js`, which prints one line per check and leaves no daemon
behind). Offline evaluations run with `node scripts/evals/run-eval.mjs --out <report.json>`.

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
- The bundled search engine is copied outside the archive by each target's `extraResources`
  (`win`, `mac`, `linux`) from `resources/native-search/<platform>-<arch>` to
  `resources/native-search/`, together with its `LICENSE-MIT` and `UNLICENSE` texts. Update the
  pin in `resources/native-search/manifest.json` and run `npm run native:search` after bumping
  ripgrep; `tests/packaging.test.ts` checks the mapping and the checksums, and `release-check.cjs`
  checks the packaged binary and licence texts exist.

### Release check

```bash
node scripts/release-check.cjs release/win-unpacked
```

Checks that `app.asar` contains the shell's CommonJS marker, the licence notice, the built page
and every module on the startup chain, that `resources/native-search/rg` (or `rg.exe`) and its
licence texts were copied, and that `Nexon.exe` carries a product version. Run it before
publishing a build.

### How to ship a release

The release is driven by a version tag (`vX.Y.Z`). `package.json` is the single version source:
the service reads it (`src/server.ts`), electron-builder names artifacts and the update feed from it,
and the workflow refuses a tag that does not match it.

Versioning follows **decimal-carry** (`X.Y.Z`, each segment one digit 0-9, no leading zeros):
incrementing a segment past 9 rolls it to 0 and carries 1 to the left (`1.0.9 → 1.1.0`,
`1.8.9 → 1.9.0`, `1.9.0 → 2.0.0`, `1.9.9 → 2.0.0`). Release notes follow **Keep a Changelog
1.1.0**; prerelease suffixes keep SemVer ordering (`-beta.N`):

| Change group in `## [Unreleased]` | Decimal-carry increment | Command |
|---|---|---|
| `Fixed` / `Security` (backward-compatible bug fixes) | `Z + 1`, 9 carries left (`patch`) | `npm run version:bump -- patch` |
| `Added` / `Changed` / `Deprecated` (backward-compatible) | `Y + 1`, carries into `X` (`minor`) | `npm run version:bump -- minor` |
| `Removed` or breaking `Changed` (`BREAKING`) | `X + 1`, `Y = 0`, `Z = 0` (`major`) | `npm run version:bump -- major` |
| Beta pre-release (`X.Y.Z-beta.N`) | `-beta.1` → `-beta.2` | `npm run version:bump -- preminor --pre beta` / `prerelease` |
| Auto-infer from `CHANGELOG.md` `## [Unreleased]` | Mapped from groups above | `npm run version:bump -- auto` |

`9.9.9` has no next version; every core segment must stay a single digit. `minor` may jump by
passing an explicit higher target when a release is a larger feature step (for example `1.2.0`).
`1.10.0` (2026-12-23) was published before this rule was restored and is treated as a legacy
mistake; the corrected release is `2.0.0`.

`npm run version:bump -- <target>` updates `package.json`, `desktop/package.json` and
`desktop/renderer/package.json` together, rejects downgrades, and promotes non-empty
`## [Unreleased]` entries in `CHANGELOG.md` into `## [<version>] - YYYY-MM-DD` (plus bottom
compare links). An explicit string (e.g. `1.1.0` or `1.1.0-beta.1`) also works; pass
`--dry-run` to preview first, and run `npm run version:check -- v<version>` to verify all
manifests, single-digit segments, tag match, and bilingual `CHANGELOG.md` entries.

#### 1. Prepare the change

- [ ] The change is committed on `main`, tests pass (`npm test`; targeted tests + `npm run build`
      are enough while iterating) and the desktop app has been checked in a real window for UI
      changes.
- [ ] Record user-visible changes under `## [Unreleased]` in `CHANGELOG.md` using bilingual
      subsections (`### 中文` / `### English`, optionally grouped by `#### Added`, `#### Changed`,
      `#### Deprecated`, `#### Removed`, `#### Fixed`, `#### Security`). Both sections are required;
      `scripts/gen-release-notes.mjs` fails the release when one is missing.
- [ ] Bump the version (and promote `[Unreleased]`): `npm run version:bump -- auto` (or pass
      `patch` / `minor` / `major` / `preminor --pre beta` / `1.1.0`).

```markdown
## [1.1.0] - 2026-12-20

### 中文

#### Added
- 一句话说明本次对用户可见的新增能力。

### English

#### Added
- One sentence describing the user-visible addition.
```

- [ ] Verify locally and preview the notes: `npm run version:check -- v1.1.0` and
      `node scripts/gen-release-notes.mjs v1.1.0` (`release-notes.md`, gitignored). It renders
      Chinese open and English folded under `<details>`.

#### 2. Tag and let CI build

```bash
git add -A
git commit -m "chore(release): v1.1.0"
git push origin main
git tag -a v1.1.0 -m "Nexon v1.1.0"
git push origin v1.1.0
```

The tag push starts `.github/workflows/release.yml`:

1. `prepare` runs `node scripts/bump-version.mjs --check "${GITHUB_REF_NAME}"` (all three
   package manifests match the tag, strict SemVer, valid `CHANGELOG.md` entry), regenerates
   `release-notes.md`, and creates (or updates) a **draft** GitHub Release with those notes as its
   body.
2. `windows`, `macos` and `linux` build in parallel and upload their assets to the draft; a final
   `checksums` job downloads them and uploads one `SHA256SUMS`.
   - Windows: NSIS exe + `.blockmap` + zip + `latest.yml`; `scripts/release-check.cjs` runs first.
   - macOS: x64 + arm64 dmg + zip + `latest-mac.yml` (unsigned and non-notarized: `identity=null`,
     `notarize=false`; first launch needs the user's confirmation).
   - Linux: AppImage + deb + `latest-linux.yml` (node-pty is rebuilt for Electron on Linux).
   - A tag containing `-` (e.g. `v1.1.0-beta.1`) builds the beta feed (`beta*.yml`) and marks the
     release prerelease; a plain tag builds the stable feed (`latest*.yml`).
3. Follow it with `gh run watch <run-id> -R JochenYang/Nexon --exit-status` or
   `gh run list -R JochenYang/Nexon --limit 5`.

#### 3. Review the draft, then publish

```bash
gh release view v1.1.0 -R JochenYang/Nexon --json isDraft,assets
# after reviewing the assets and body:
node scripts/gen-release-notes.mjs v1.1.0
gh release edit v1.1.0 --repo JochenYang/Nexon --draft=false --notes-file release-notes.md
```

`--notes-file` is not optional: flipping the draft without it leaves the release page empty.
Publishing fires `release: published`, which starts `.github/workflows/publish-mirror.yml`; drafts
are never mirrored, so a discarded version never reaches ModelScope.

#### 4. Verify the mirror and the update feed

`publish-mirror.yml` downloads the published assets and uploads them to the ModelScope repository
`https://www.modelscope.cn/models/jochenYang/Nexon` root (assets first, `*.yml` feed files last). It
uses the repository variable `MODELSCOPE_REPO` (`jochenYang/Nexon`) and secret `MODELSCOPE_TOKEN`;
without them it skips with a notice. A failed or missed run can be backfilled:

```bash
gh workflow run publish-mirror.yml -R JochenYang/Nexon -f tag=v1.1.0
```

Check the feed resolves (200/206) and lists the new version:

```bash
curl -sI https://www.modelscope.cn/models/jochenYang/Nexon/resolve/master/latest.yml
curl -s https://www.modelscope.cn/models/jochenYang/Nexon/resolve/master/latest.yml | head -5
```

Clients check ModelScope first (`https://modelscope.cn/models/jochenYang/Nexon/resolve/master`)
and fall back to GitHub Releases; `update_channel=beta` reads `beta*.yml`. `NEXON_UPDATE_URL` or
`update_url` in settings replaces both with a single base. Check requests fall back in order when
the primary does not answer, and checks are serialized so the timer and the manual button cannot
swap the feed under each other. Auto-update uses `electron-updater` (`allowDowngrade` stays off).

The desktop shell starts checks 30 seconds after launch, every six hours, and when a window regains
focus or the system resumes (throttled to 30 minutes). `desktop/update-flow.js` holds the pure
state machine (`idle / checking / current / available / downloading / downloaded / error`), the
per-version ready-toast dedupe and the download fallback (one retry on the next feed base); the
settings page shows the current version, source, last check and download status, and the install
button. The downloaded toast appears once per version; quitting the app installs automatically.

#### Fixing a bad tag before it is published

Delete the draft release and the remote tag, then recreate the tag on the fixed commit and push it:

```bash
gh release delete v1.1.0 -R JochenYang/Nexon --yes --cleanup-tag
git tag -d v1.1.0
git tag -a v1.1.0 -m "Nexon v1.1.0"
git push origin v1.1.0
```

Once a release is published, clients refuse downgrades: ship a higher version with the fix rather
than moving the published tag. macOS notarization and staged rollouts are still deferred.

## Recovery & diagnostics

- `desktop/diagnostics.js`, `desktop/code-cache.js` and `desktop/recovery.js` handle renderer
  cache, diagnostics and startup recovery; `desktop/scripts/*` hold the probes that check them.
- `npm run desktop:cache-probe` and `npm run desktop:diagnostics-probe` exercise those paths.
- A scripted smoke/state run can start in a small project with `NEXON_DESKTOP_FOLDER=<dir>` (used
  with `NEXON_BIN=desktop/scripts/mock-service.mjs` and an isolated `NEXON_HOME`), so the first
  snapshot does not scan the home folder; `tests/enhanced-search.test.ts` and
  `tests/step-text.test.ts` cover the search engine switch and run-row wording without a window.

## Harness engineering rules

These rules govern kernel changes that touch tool calls, approvals, session events, persistence and
the model request. They exist so a green unit test cannot hide a broken product path.

### Durable events and replay

- **Model-visible means logged.** Anything that reaches a model request must be reconstructable
  from the session log; new model-visible input needs a durable event.
- Classify each event as **surface** (feeds model history and replay) or **log-only** (audit,
  attempts, diagnostics). Log-only events never enter model history; replay and history derive
  from the same durable settlement, not from a second in-memory copy.
- Live stream chunks are transient. Persist one settled message or attempt record before the UI
  treats the turn as committed; a crash before settlement must leave no partial message in history.
- A missing tool result after a failed step is recorded explicitly so the next request sees a
  complete exchange instead of an unmatched call.
- Fork and export cut at an explicit boundary marker, wait for any parent writer to drain, and
  label inherited history separately from live work. Committed persistence files are immutable;
  repair only a bounded, unsealed tail.

### Tool execution pipeline

- Split tool execution into ordered stages: **pre-execute** (validate and optionally rewrite
  arguments), **monotonic guards** (credential, sandbox, path and permission checks that must not
  be reordered or skipped by later stages), **execute** (timeout and cancellation wrapper around
  the tool body), **post-execute** (policy transforms), and a **finalize** step that enforces
  content invariants on every outcome, including failures.
- Keep the model-facing schema separate from host-only metadata. Project tool definitions through
  an explicit allowlist; timeout, concurrency and presenter fields never leak into a request.
- Tool timeouts are cooperative: a tool that declares one must forward its cancellation signal and
  settle its owned work before returning.
- UI presentation derives from immutable call arguments and the durable result record, never from
  live closures, so a card renders the same on replay as it did live.
- Tool failures are typed and coded. Expected failures (refused path, missing file, nonzero exit,
  timeout) carry a stable code; the UI and retry logic route on the code, not on message text.

### Approvals and policy

- Approval has closed outcomes: allow once, allow for this scope, deny, and no answer (timeout or
  closed window). Anything but an explicit allow is a denial.
- Permission policy and the conversation's permission mode are orthogonal: a rule's effect is
  classified independently, then combined with the mode; one path must not silently override the
  other.
- Every approval and refusal writes an audit pair to the log. Audit events are log-only and never
  enter model history.
- Policy failures state the rule and the actionable alternative; a refusal that invites blind
  retries costs turns. Credential and terminal refusals hold in every mode, full access included.

### Configuration, state and lifecycle

- Keep one source of truth per fact and compute derived values; do not mirror stored state into a
  second read path.
- Make invalid states unrepresentable at typed boundaries. Validate external input at the edge
  (config files, model/tool JSON, durable files, process and wire boundaries) and trust
  TypeScript inside the process.
- Misconfiguration fails loud at load time when self-contained, or at the earliest resolvable
  point otherwise. Unknown config keys and invalid values name the field; defaults resolve in one
  explicit place instead of hidden fallbacks inside execution.
- Registrations are reversible: every hook, tool, provider or extension registers through a
  disposer, unload removes its contribution, and a failing hook is isolated from the main loop
  while the failure is recorded.
- On-demand tool loading must re-register after reconnect and keep the prompt consistent with the
  tools actually offered; an unloaded tool is not advertised as available.

### Testing and performance evidence

- Verify the world, not the agent's self-report: re-read files, re-run commands or inspect
  persisted state; assert untouched files stay byte-identical.
- Prefer the real entry path over a hand-built harness. Mock only the expensive or
  non-deterministic boundary (model, network, clock); keep the tool pipeline, policy, session log
  and persistence real.
- Every regression test must fail when its fix is removed; a guard that can pass for every input
  is not a guard. Prove the failing case before restoring the fix.
- Tests own every resource they create (ports, temp folders, child processes) and release it in
  teardown even on failure; a test that passes only alone is a test defect.
- Gate performance by user path with synthetic inputs, fixed seeds and time/heap/scaling budgets
  measured in an isolated process; record the numbers so a later run can be compared. Keep
  source-plane tests and built-artifact checks separate so stale builds cannot mask a failure.
- Prefer CSS and browser mechanisms for layout and motion; do not calibrate layout in JavaScript
  on every frame. When a number must stay visually anchored, keep the node mounted in place and
  animate only independent layers.
