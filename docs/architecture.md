# Architecture

Nexon is a TypeScript agent harness (`src/`) with an Electron desktop shell (`desktop/`) around a
local HTTP/SSE service. This page is the single source of current facts about how the pieces fit,
their boundaries, and their security model. Commands live in
[development.md](development.md); the visual system lives in [design.md](../design.md); extension
format lives in [plugins.md](plugins.md).

## Repository layout

| Area | Location | What it is |
|---|---|---|
| Kernel | `src/` | The agent loop, tools, providers, sessions, permissions, scheduler, teams, HTTP service |
| Providers | `src/providers/` | Protocol adapters: Anthropic Messages, Chat Completions, Responses, Gemini API, Gemini Interactions |
| Built-in tools | `src/tools/` | `read`, `write`, `edit`, `grep`, `find`, `fetch`, `websearch`, `browser`, `memory`, `schedule`, `plugin`, `update_steps`, `ask`, `render_widget`, `present_plan`, session search, assistant-only `nexon_config` and spaces (`space_*`) / coordinator tasks (`task_*`) |
| Desktop shell | `desktop/` | Electron main process, preloads, browser extension bridge, guard, updater wiring |
| Desktop UI | `desktop/renderer/` | React + beUI page (conversation, composer, panels, settings) |
| Tests | `tests/` | Node test runner suites (unit, server, feature, integration) |
| Scripts | `scripts/` | Build helper copy, startup-chain list, packaged-build check |
| Plans | `docs/plans/` | Task plans with status; see [plans/README.md](plans/README.md) |
| Work records | `.devflow/` | Local-only notes and review rounds (gitignored, not current facts) |

## The kernel

- `src/prompt.ts` — the model-facing description (Nexon's desktop workbench identity and the behaviour contracts) and the tool specs. The behaviour contracts are separate pure sections (`Scope / Implementation / Validation / Communication / Independent judgment` plus a closing paragraph) so they can be reviewed and tested alone, and the default prompt stays within its 150–680 word budget. Conditional guidance names only tools offered in the current surface: single file-tool guidance is composed from the file tools actually present (read, search, write/edit), `present_plan` for reviewable plan cards, `update_steps` for the live step checklist, public pages via `browser` versus loopback/private services via `bash`, `code` for batched reads/searches/edits, and the durable context snapshots plus goal/environment/status tail as harness-managed editable context. The descriptions of `agent` and `bash` state background behaviour only when the session can deliver background reports or tasks, and `code` describes the resident worker whose documented state persists across calls. The ending states language and verification rules, including exercising real UI behaviour before claiming completion, independent evidence, stop conditions and independent judgment.
- `src/tools/` — the built-in tools next to `bash`: `read` (text and images), `write`, `edit`
  (exact replacements, each old text unique in the file), `grep` and `find` (both honour
  `.gitignore`; outside a repository they walk the tree and say so), plus `fetch` (GET, or POST
  with a UTF-8 JSON body up to 64 KiB) and `websearch`.
  Every path is resolved inside the working directory; `..`, `~` and links that leave the folder
  are refused. An absolute path is accepted only inside an added directory, or inside the
  session's own `artifacts/` folder for `read` and `grep` alone (a read-only root that `write`,
  `edit` and `find` never gain). `browser` drives the desktop app's own browser through a loopback
  bridge; a standalone service has none. The extension bridge pairs each extension instance once
  through a desktop confirmation (a one-time code shown in the extension popup, 403
  `pairing_required`/`pairing_pending`/`pairing_denied` until confirmed; the token is bound to the
  instance and persisted in `userData/extension-pairing.json`), caps a WebSocket message at 4 MiB,
  serializes commands per tab, binds each session to its own tab and verifies the active tab and
  document before and after a screenshot (`target_changed` discards the frame). Both the extension
  and the built-in browser refuse non-http(s), loopback, private, link-local and metadata URLs on
  the navigation boundary (`desktop/extension/guard.js`, `desktop/browser-guard.js`); the built-in
  browser also enforces the service's network allowlist. The extension's allowlist lives in its
  own storage and is not synced with `NEXON_NETWORK_ALLOWLIST`, MV3 has no blocking webRequest so a
  user-triggered navigation is redirected at the webNavigation event boundary, and the URL host is
  checked before DNS resolution, so a hostname that resolves to a private address remains a
  documented residual risk (see the plan's Deferred table).
- `src/tools/steps.ts` — the `update_steps` tool keeps the model's live step checklist: every call
  sends the full ordered list (at most 24 steps, guidance is 3–8 deliverable phases; each title plus
  status `pending`, `in_progress`, `done`, `skipped` or `failed`), replaces the previous list and
  maps onto the session todo statuses so the page's TodoList updates as the tool runs, not only
  after the reply. A large request is planned by phase rather than by every edit, and a list near
  the ceiling drops finished phases instead of refusing the update. When an open list goes 8
  top-level successful tool calls without an `update_steps` call, the next tool result carries a bounded
  `[nexon] step check` note with the current checklist; failed or denied results never carry it,
  and a successful update, a finished list, `syncTodos()` or a
  new turn resets the count. When a reply tries to finish the turn while steps are still open, the
  harness sends one bounded `[nexon] step finish` reminder per unchanged checklist (skipped for a
  stopped turn, a spent budget or completed goal, plan mode, a plan card, and a tool round the
  policy or approval refused immediately before the reply; a new turn resets the key). It is read-only and allowed in
  every permission mode. The legacy assistant `todo` fence still parses for older transcripts;
  resume and retract recompute the plan from successful `update_steps` results (or legacy fences).
  A fold keeps the list at the fold in the summary's Host Checkpoint (up to 24 steps), and a
  resume replays later updates on top of it; a call's result is paired with the reply that made
  the call, so a reused call id cannot shadow an earlier update. The page's manual edit (mark done
  or dismiss) names the list it was made on and a stale edit is refused with the current list
  instead of overwriting newer progress; an unchanged model list leaves the manual edit standing,
  and a changed one replaces it. The step-check note lists unfinished steps first.
- `src/tools/native-search.ts` — optional native engines behind the same tools: a bundled,
  checksum-pinned ripgrep binary answers `grep` for literal patterns and JavaScript-compatible
  regular expressions (other syntax falls back so semantics match), and `bfs` answers the
  non-git walk shared by `grep` and `find` on macOS/Linux when installed. They only replace
  matching/listing; the tools keep their arguments, security checks, output format and fallback
  to their built-in implementation. `native_search`
  (Settings → Tools, on by default) is read when a session starts, so a change applies to new or
  cold-resumed sessions while an open one keeps its setting; Windows `find` always uses the
  built-in walk.
- `src/code-index/` — the optional code index (off by default; `code_index_enabled`): a tree-sitter
  index (35 language rows via bundled wasm grammars) lives under `<Nexon home>/code-index/indexes/`
  and is owned by `CodeIndexManager`, one per process and Nexon home. Each trusted local project
  gets one worker thread (`engine-worker.ts`) holding its SQLite database (`node:sqlite`, FTS5)
  and indexer; the engine is plain ESM under `resources/code-index/` (shipped unpacked as
  `resources/code-index` by the packager). The three built-in tools `code_index_lookup`
  (search/symbol/callers/callees/impact/outline/cycles/affected), `code_index_map` and
  `code_index_status` are read-only and offered only when the capability is on, the folder is
  trusted and local (an SSH workspace has no local index), and Node/Electron can run SQLite + FTS5
  + the wasm parser (`engine.ts` probes once; `codeIndexUsableSync` gates the tool list). The
  indexed root is the session's own folder — never a parent repository — and credential-shaped
  files (`.env*`, keys, `.ssh`, `.aws`) are excluded before they reach the database or a body read.
  A session on a trusted project starts its index in the background when the session opens; a
  successful `write`/`edit` marks the file dirty so the next lookup syncs just that file. The model
  gets one short state note when the index becomes ready or starts building, and a static line in
  the system prompt points to the tools. Indexes are managed in Settings → Capabilities → Code
  index (state, refresh, rebuild, store listing, cleanup policy, two-step removal) and shown as a
  composer status chip; the model cannot delete or rebuild indexes. Builds are serialized across
  projects; clearing the hub closes all workers.
- `src/agent.ts` — the one ReAct loop: call model → run tool calls → append results → adopt any
  transcript edit → append the status line → repeat until the model replies without a tool. Also
  `send()` for interactive sessions, `interrupt()`, and mid-turn `steer()`. Its stateless context
  helpers (read-only shell classification, step-wise old tool-result folding, token trimming,
  safe output filenames and request-prefix fingerprints) live in `src/agent-context-utils.ts`
  and are re-exported from `agent.ts`.
- `src/transcript.ts` — the model-editable context file; the harness writes it every round and
  adopts the model's version if it changed on disk. Invalid edits are ignored. On disk the JSON is
  compact (no indentation) and `data:image/*` payloads are externalized by sha256 under
  `log/media/transcript-*.png` (stored as `nexon-media:<name>` placeholders, expanded back to data
  URIs on load and before sending to the provider); forks re-materialize images into their own
  media folder. Rollback note: the on-disk `nexon-media:` format is one-way — code from before this
  change does not expand those placeholders. Before reverting to an older build, re-save sessions
  through the new `Transcript.load` so images are inlined back into `transcript.json`. `adoptEdit()` skips reading the file when its size, mtime, ctime and inode match the
  last write, falling back to full sha1 comparison when metadata changes. Old oversized tool
  results outside the recent 24-item tail can be folded into artifact receipts that name a
  readable file, while `tool_result_fold` (Settings → Tools, on by default) is on. A pass
  runs only when the calibrated context reaches 80% of the compaction threshold and the pass
  can save at least `max(16k, 10% of the threshold)` tokens. Whole-request calibration can
  discount local text savings but cannot inflate them. Planning scans eligible results newest
  first and stops once the target is met, preserving the longest possible earlier prefix.
  A pass below the target writes nothing and leaves history byte-stable. While the window is unknown the 64K-token growth
  step remains as the backstop, with the same 16k minimum. `read` and `grep` open a receipt's file
  by its absolute path (see `src/tools/` above); the path is written with `/` separators because
  the model pastes it into a string. The conversation line for a fold reads "Folded N earlier
  tool outputs" and carries `source: tool_result_fold` with `foldedCount` in the journal, apart
  from the line for the model trimming its own `transcript.json`.
- `src/bash.ts` — real bash execution in its own process group with a hard timeout, environment
  filtering (drops `*KEY*`/`*SECRET*`/`*TOKEN*` by default) and middle-truncation of long output.
  Commands that pass the policy layer's read-only classification (`inspectCommand` non-mutating,
  non-opaque, non-destructive, plus bare PATH command names and no background `&`, `--ext-diff` or
  `shopt -s`) may run concurrently in a single model reply and run via `bash -c` (skipping login
  profiles) without streamed `tool_output` chunks; other bash commands run sequentially with `-lc`.
  Git environment facts for the trailing context are cached for 15s and refreshed after any
  mutating tool round or git-mutating bash command.
- `src/provider.ts` and `src/providers/` — OpenAI-compatible Chat Completions, the Responses API
  and Anthropic Messages; provider profiles with their keys in a separate, access-restricted file;
  model discovery; a per-call trace with secrets redacted.
- `src/compact.ts` — compaction after a context-overflow error, keeping the system message and the
  most recent items intact. The model may write the summary; a deterministic one is the fallback.
  Summaries follow an eight-section checkpoint protocol (`exact` or `soft_fallback` with
  diagnostics), candidates degrade deterministically (strip media, strip old tool results, minimal
  user-word skeleton), and admission measures the before/after footprint before the fold is
  committed; host-projected Todo, running-work, background-task, sub-agent and recent-file facts are
  appended without relying on model prose. Legacy summaries still fold.
- `src/context-usage.ts` — six-component request breakdown (`SYSTEM_PROMPT`, `MEMORY`, `TOOLS`,
  `SKILLS`, `MESSAGES`, `OTHER`) with `local_estimate` or `provider_usage_anchored` count source.
  Provider usage anchors the total and later context growth is appended until compaction, reset or
  another rewrite invalidates the anchor; exposed as `snapshot` on `/api/sessions/:id/context` and
  `context_usage` on session state, and shown in the Context panel. Each `model_call` is journalled
  with its local total, and a reopened session's anchor is rebuilt from that pair, so the meter
  shows what the next request will hold rather than a rescaled whole (a session reopened without it
  read about three points high, 92.7% for a real 89.96%). A resumed session's system prompt keeps
  one copy of the skill catalogue and of the project instructions line: the blocks between their
  markers are replaced in place and a repeated one is dropped, where an earlier version appended a
  second copy on every reopen.
- `src/exec-protocol.ts` — the versioned machine execution protocol (`schemaVersion: 1`) for
  non-interactive CLI runs: a stable `ExecResult` envelope and JSONL events, `--output-format`,
  `--output-schema`, `--output-last-message`, and fixed exit codes (see
  [development.md](development.md#cli)); `sdk/index.ts` is the thin argv-only client over it.
- `src/command-catalog.ts` — one catalog for user commands and application actions with category,
  discoverability, visibility, run availability and side-question whitelist rules; pure builders
  for the desktop slash panel, side panel and TUI.
- `src/instructions.ts` — the project's `AGENTS.md` or `CLAUDE.md`, named in the prompt as the
  project's conventions. They rank below the person's request and below the permission rules, and
  are read only in a folder the person has trusted.
- `src/session.ts` / `src/controller.ts` — conversations (list, title, pin, archive, trash,
  per-folder trust) and the controller that turns one agent turn into the page's event stream.
- `src/snapshots.ts` — shadow-git checkpoints of the working folder for rewind. The person's own
  repository is never touched, and a folder without Git gets its changes read against them too.

Additional modules: `src/server.ts` and `src/web.ts` (the local HTTP/SSE service and page
protocol), `src/policy.ts` / `src/permission-rules.ts` / `src/approval-preview.ts` /
`src/approval-description.ts` / `src/approval-grants.ts` (permission modes, approval
classification and plain-language description, and standing approvals stored in
`approval-grants.json`), `src/preview-types.ts` (the preview descriptor and CSP),
`src/team*.ts` (persistent Agent Teams), `src/subagents.ts` /
`src/subagent-runs.ts` (sub-agents), `src/mcp.ts`, `src/plugins.ts`, `src/marketplace.ts`,
`src/scheduler.ts` (scheduled runs), `src/memory.ts` (cross-session memory), `src/memory-ledger.ts`
(append-only working-state ledger), `src/git.ts`,
`src/diff.ts` / `src/review.ts` (change cards and review), `src/ssh-*.ts` (SSH connections),
`src/terminal.ts` / `src/pty.ts` (terminal panel); a terminal panel whose stream and polling both
fail says the link was lost and reconnects to the same shell on request, and a shell the service no
longer has offers a fresh start instead.

SSH connections are remote capabilities, not the session's working folder: `bash` and the built-in
file tools always run on this computer, and bound hosts are reached through the dedicated
`ssh_exec` / `ssh_read` / `ssh_write` tools (plus local `scp`/`rsync` commands for deployment).
A connection stores an optional `shell` (`posix` default, `cmd` or `powershell`) that controls how
remote commands are launched, plus optional group, tags and note; a connection test result is
persisted on the record after a manual or automatic probe. A conversation may bind one default host
and additional hosts, unbind one or all, and carry a session-level remote working directory
override; a blank new conversation preselects a connection from a draft and the composer picker
shows only the server name. The settings page owns editing, delete confirmation, field errors and
a temporary command console; the first connection to a host still asks for explicit confirmation.

## The desktop shell

`desktop/` is an Electron window around `nexon web`. The page is a **React + beUI** application
built with Vite and Tailwind: the conversation, the composer, the panels and the settings are built
from beUI's agent components. The window draws **its own title bar** on Windows and Linux; macOS
keeps its native traffic lights and menu bar (`titleBarStyle: hiddenInset`).

The app asks `nexon web --background` for the local service: it reuses a healthy daemon or starts
one, and on quit it stops only the daemon it started (a `nexon web` service you started yourself
keeps running). Sessions live in `~/.nexon` (`NEXON_HOME`), one folder each, and the same folders
work with `nexon --session DIR --resume`.

`NEXON_HOME` must be on a volume where an explicit Windows ACL can be applied (NTFS or ReFS, not a
FAT/exFAT stick or a network share that ignores `icacls`): `web.json` carries the service token and
Nexon applies its DACL before writing the token. Reads do not run PowerShell or re-inspect ACLs;
those restrictions are applied on write.

The shell keeps its own modules on the startup chain (`main.js` → `app-main.js` → `preload.js`,
browser bridge/guard/touch, code cache, recovery, notices); `scripts/startup-chain.cjs` lists them and
`scripts/release-check.cjs` fails the build if any is missing from `app.asar`. The packaging file
list in `electron-builder.yml` is a per-file whitelist — a new desktop module must be added there.

**Taskbar dot.** On Windows the app's taskbar button carries a small status dot
(`desktop/taskbar-badge.js`: a 16-point overlay with a 3.5-point radius, drawn at 1x and 2x and
centred where Windows 11 lays an overlay, towards the bottom right on Windows 10): orange when a
conversation waits on the person (a pending approval or question), the error colour when one ended
with an error unseen, green when one replied unseen. The most urgent wins the one dot and the
overlay's description counts them. The page is the only source: `lib/taskbar-badge.ts` keeps which
conversations ended out of sight and reports counts over IPC. The shell validates and deduplicates
reports. The global event stream sends `session_attention` on user messages (including steering),
notice turns, approval and question changes, and turn end. It carries only the session ID, busy flag,
pending count and optional `turn_outcome`. The outcome marks a finished reply even while busy. There
is no separate idle frame on this stream. A busy overview row includes `turn_outcome` during snapshot
saving so it cannot undo a completion.
Live changes received during an overview request take precedence over that snapshot. Opening a conversation clears its unseen end,
a wait clears when it is answered, and the dot does not follow the notification settings. While
something runs the page keeps refreshing the overview when hidden, so the dot hears of a
conversation ending out of sight. The page coalesces overview refreshes: a trigger during an
in-flight request reuses that request and schedules one trailing refresh. Scheduled and automation
completions are not counted: they have their own notices.

**Right-hand panels and Git.** `src/preview-types.ts` is the single preview description: the
file kinds and extensions, the `PREVIEW_ASSET` allowlist, the `previewDescriptor` sent with a
`GET /api/workbench/file` response (renderer, header actions, frame `sandbox`/`allow`/
`referrerpolicy`), the HTML document CSP, the `<base>` injection and the link/form navigation
guard. The Files panel draws the preview shell from that descriptor: back/forward history of
opened paths (`lib/preview-history.ts`), refresh, copy path, browser open, download, full screen,
and an `Ask Nexon` action that prefills the composer without sending; browser open and download
are gated by the descriptor's action list, and a page or SVG cut at 200KB says so. HTML pages open
in a script-allowed, same-origin-free iframe from `GET /api/workbench/file-preview?cwd=…&path=…`;
SVG stays a script-free frame; PDF, media and markdown use their own renderers. Assets load through
`GET /api/workbench/file-dir/<dir>/<capability>/<relative path>`, where the capability is an
expiring HMAC of the folder path (a sandboxed frame sends no cookie for its subresource requests).
Only files inside that folder after links/junctions are followed are served, markup is refused,
and preview answers carry `CSP: sandbox`/`nosniff`/`Referrer-Policy: no-referrer`,
`Permissions-Policy` with camera/microphone/geolocation/payment/usb/serial/bluetooth denied, and
`Cross-Origin-Resource-Policy: same-origin` (assets use `cross-origin` so the sandboxed frame's
opaque origin can load them; PDF and media inline responses carry the same `Permissions-Policy`
and `Referrer-Policy`). The **Git** panel has **Changes**, **Graph**, **Branches**, **Stash**,
**Worktrees** and **PR** tabs. The **Graph** tab requests commits from
`GET /api/workbench/git-commits` (bounded by `maxCount`/`skip`) and draws a structured SVG lane
graph (`desktop/renderer/src/panels/git-commit-graph.tsx`) with lanes, merge edges, refs and
subjects; the Review panel's graph button opens the same graph component over the current folder.
The workbench git and review HTTP routes (`statusAsync`, `reviewAsync`, `diffAsync`,
`commitGraphAsync` in `src/git.ts`, backed by async child processes) run independent git queries
concurrently instead of serial `spawnSync` on the service event loop; worktrees, remotes and stashes
are cached for 10s and invalidated after git write actions, and untracked review patches run with
bounded concurrency. Untracked patches past the batch cap and patches over the size cap are left
out of the listing with `patchOmitted` (`limit` or `too-large`) and loaded on first open through
`reviewFilePatch` (`/api/workbench/git-file-patch`); a diff that is still too large says so. The
Review panel re-reads all four sources on open or a turn refresh, but its
8-second background poll only reloads the currently selected source. Vite content-hashed files under
`/assets/` are served with `Cache-Control: public, max-age=31536000, immutable` while HTML and
`/api/boot.js` remain `no-store`; shiki core and its regex engine are dynamically imported so
`vendor-shiki` is loaded on demand rather than preloaded on first paint.

The Git panel fetches status when a session opens into a cache (`primeGitStatus`), renders the
cached status immediately, refreshes in the background and clears the previous folder's status when
the folder changes. Pull/push are exposed in the panel header when a remote and upstream exist;
push can set the upstream branch. The Review panel re-reads the selected source every 8 seconds
while idle, keeps the current rows on screen during a re-read, and offers the shared graph without
dropping its diff lists.

**Settings interactions.** Settings pages use beUI's `StatefulButton` for asynchronous actions
through the shared `ActionButton`: a press enters the disabled loading state, then shows a short
success or failure state before restoring the label; confirmation buttons show an inline loader
while the confirmed request runs. Actions that open a dialog or present their result immediately
(for example fetching a provider's model list) remain plain buttons. Provider connection tests
color their result green on success and pink on failure. The model editor dialog keeps its title
and footer fixed while the form body scrolls, with a taller viewport cap and a footer separator. The
default file opener keeps its page choice in the page (`localStorage`, `file-opener.ts`), including
the `custom` option: choosing it opens the shell's native application picker (`pick-application`
IPC, filtered to `.exe` on Windows and starting in `/Applications` on macOS), saves the absolute
application path as the `file_opener_custom_app` setting, and the service validates the saved path
and launches it directly (argument array; `open -a` for macOS `.app` bundles, no shell
concatenation). Clearing the setting returns to the system default.

The shared "Open" menu (`components/open-file-menu.tsx`) appears on the file preview header
(`OpenFileSplitButton`), file-row popover menus (`OpenFileRowMenuItems`) and the ChangedFile / Review
external-open controls (`OpenFileMenuButton`). Its primary button follows the Settings default
opener; selecting an application from the menu opens that one file only and never writes
`nexon.fileOpener`. On Windows, `GET /api/workbench/file-apps` returns applications from the Shell's
`SHAssocEnumHandlers` (`src/file-apps.ts` + `src/file-open-helper.mjs` running `file-open-helper.exe`:
precompiled at build time via `scripts/precompile-file-open-helper.mjs` into `resources/file-open-helper/`
and shipped in `win.extraResources` on Windows, falling back to a per-process temp-dir compile of
`file-open-helper.cs` when running unpackaged, and pre-warmed in the background when the server starts): localized names, default flags from
`QueryCurrentDefault(AL_EFFECTIVE)`, PNG icons resolved through `SHLoadIndirectString` and
`SHDefExtractIconW` (including packaged apps), and opaque SHA-256 candidate ids. Opening by candidate
id re-enumerates associations on the server and invokes the Shell handler with an `IDataObject` from
`IShellItem::BindToHandler`, never a command string. `action: "choose"` runs `SHOpenWithDialog`
(`OAIF_EXEC`) in a separate one-shot process so its modal dialog never blocks the resident helper.
Every `file-apps` route checks `checkWorkdirPath`, `readableFolder` and `insideRoot`; executable-like
suffixes require `confirmed: true`. Candidates whose target executable no longer exists are dropped.
Because Windows also registers `.ts` (TypeScript) as MPEG-2 transport-stream video, candidates are
tagged by handler shell verbs (`play`/`enqueue`/`playlist`) and registered `Capabilities\FileAssociations`
extension sets (without relying on product names) as `mediaPlayer` or `mediaEditor`, then filtered by
file purpose: code/text excludes both media players and media-only suites, images exclude media players,
and audio/video files keep players; the OS Open With dialog (`choose`) remains available unfiltered.
On macOS, `src/file-open-darwin.mjs` uses system `osascript` (JXA `NSWorkspace.URLsForApplicationsToOpenURL`
and `URLForApplicationToOpenURL`) to list associated `.app` bundles and the default app, renders icons
from each bundle's `.icns` via system `sips`, and opens a chosen app via `open -a <bundle> <file>` with an
argv array (candidate ids are SHA-256 of the bundle path and are re-verified against NSWorkspace on open).
`choose` on macOS opens a native `NSOpenPanel` restricted to `.app` bundles. macOS executable application
bundles (`.app`) and executable-like suffixes (`.command`, `.scpt`, `.workflow`, `.pkg`, etc.) require the
same confirmation as Windows scripts.
`file:save-as` (Electron IPC, `desktop/file-export.js`) streams the
original bytes from `/api/workbench/download` (which streams with `Content-Length` and RFC 5987
filename encoding) into the user's chosen Save-dialog path, and falls back to a browser download on
plain Web.
`default_mode` in Settings is persisted as `settings.json` and injected into new session records;
the blank-page composer mirrors it until the person manually changes the mode. The mode chosen on
the blank page is written once when a new conversation is created; later messages and interrupted
turns do not write the page's mode state back, so a conversation keeps the mode it was started or
switched with.
Every persisted setting is described once in `src/settings-schema.ts` (key, kind, enum/range,
default, project-override rule, JSON Schema export); the session key set and the generic settings
route derive from it. A trusted folder's `.nexon/settings.json` may override the overridable keys
(scalars replace; incremental arrays accept `+name` / `-name` entries); `GET /api/settings` carries
`settings_sources` and `settings_diagnostics`, and the settings window shows a folder note when a
folder overrides settings or its file has problems. Permission and review automation keys
(`default_mode`, `review_mode`, `auto_review_approvals`) are user-only and cannot be raised by a
project file. Writes still go to the user-level file.
Settings search covers every labelled setting of every page: picking a result opens its page (and
the inner tab it names, such as a model tab), scrolls to the matching row and briefly outlines it.
A narrow window (below the `md` breakpoint) swaps the sidebar for a page picker with back and
search controls. A failed page read shows an inline alert with a retry action, while invalid number
fields keep their text, show a field-level error and offer a reset-to-default action; the default
model and reviewer model pickers are searchable comboboxes. The blank page and the model menu both
offer a direct path to the provider settings when no provider is configured.

### The theme

The theme is a warm-paper notebook: paper `#fbfaf5`, ink `#23262d`, a highlighter swipe `#ffe24a`,
and the pen colours of the sketchbook for states. Dark mode is the same system inverted. The saved
theme reaches the page before its first frame, so the startup screen never shows one theme and
then switches to another. The window's own paint, before the page has drawn anything, is the saved
theme's `--background` too (`desktop/window-paint.js`); only a theme set to follow the system uses
the system's mode, so a light theme no longer flashes dark at start on a dark system. The full
visual system — tokens, type scale, motion, component specs, page specs, QA checklist — is in
[`design.md`](../design.md).

### Conversations

The sidebar groups conversations by project. Pointing at a project's row shows a **+** that starts
a conversation in it, and its **⋯** menu offers the same and removes the project from the sidebar
without touching its folder. Pointing at a conversation shows a pin in front of its name; a pinned
conversation moves to the front of its project, and a project with a pinned conversation moves to
the front of the sidebar. Each conversation's menu has open, pin, rename, export as Markdown,
archive and delete; delete asks for a second click within three seconds and moves the conversation
to `<home>/trash/<id>-<base36 timestamp>` rather than erasing it. Settings → 会话与工作区 (`DataPage`
section `sessions`) lists `<home>/trash` via `GET /api/trash`, restores one entry back to `sessions/`
via `POST /api/trash/restore` (renaming to a fresh id on collision, never overwriting an existing
session), and permanently removes one or all via `POST /api/trash/purge`. Trash endpoints reject
non-basename names and refuse symbolic links; junctions/links in `trash` are unlinked, never
traversed. `trash_auto_clean` (Settings → 会话与工作区, off by default) runs `maybeAutoCleanTrash`
from `src/gc.ts` on service startup (30s grace) and hourly to purge only trash folders older than
`trash_retention_days` (1–365, default 30), never touching active sessions. Which projects (and which sidebar sections) are folded is
saved in `sidebar_fold` in `NEXON_HOME/settings.json`, never in `localStorage` — the desktop window
loads `http://127.0.0.1:<port>` on a fresh port each launch, so `localStorage` is a new origin every
time. A folded project stays folded across restarts even when the conversation open at startup
belongs to it; opening a conversation row explicitly from the sidebar (click, Enter or search)
unfolds its project, and a restored or programmatically selected session does not.

The top navigation (new task, Nex 精灵, scheduled tasks, automations, plugins, and code review;
a folder is chosen on the new-task composer rather than from its own destination) is configurable: the **More** menu at the end of the list holds destinations hidden
from the sidebar, and its **Customize sidebar** entry opens an in-place editor that reorders
destinations (drag or the focused handle's arrow / Home / End keys), hides or shows them, resets
to the default, cancels the draft (Escape or the Cancel button) or saves with Done. The layout is
stored as `sidebar_layout: { order, hidden }` in `NEXON_HOME/settings.json` (`POST /api/settings`,
sanitized server-side: unknown ids dropped, duplicates removed, hidden restricted to the order),
independent of `sidebar_fold`; an empty or missing layout reads as the default order with code
review inside More. Destinations a saved layout never named keep their default visibility, so an
older layout does not lose a destination added later. Hiding every destination still leaves More
available; a refused save keeps the editor open with its message.

Text can be selected in the conversation and the terminal, where there is something to copy, and
nowhere else.

A **side question** is a hidden branch of the conversation: it copies the pinned boundary prefix
(the same boundary definition a fork uses), runs its own turn, and never writes into the
conversation it was asked from — the running turn is not interrupted. A boundary that is missing or
incomplete is refused; the branch never falls back to an older prefix. One conversation has at most
one branch, and it goes on: a question asked again is answered on the same branch, so what was
asked before is still there. The inherited prefix is model context only: the branch controller
filters it out of `history()`, so the panel shows only what was asked and answered on the branch.
A side branch may offer and run only the read-only tools `read`, `grep` and `find`; any other tool
is refused at the execution gate (and is not offered in the tool list), and its system prompt says
so. Every provider call made for a side branch suppresses provider-side native search, and the
branch skips conversation naming, memory extraction and automatic turn-complete callbacks so a
side question has no side effects outside its own branch. The branch does not inherit the review
advisor and is filtered out of every session list on the service side. Nothing in the page destroys it: closing its panel keeps it, and it goes when the
conversation it sits beside is deleted. `side_questions` (Settings → Sessions, off by default)
shows the entry beside the composer; the UI, panel tab and settings card all use the same name
("Side question" / 「旁路提问」) in all six languages. The panel opens in the right column beside
the conversation, streams what the branch produces as it arrives, says whether the parent turn is
running, and offers the slash panel with what a branch can be sent — skills, sub-agents, the
person's own commands and the built-ins that only direct a tool; the commands that run a
conversation itself (team, goal, compact, init, worktree) are not offered there. Its rows are drawn
with the conversation's own step components (`desktop/renderer/src/components/thread-steps.tsx`:
the same icons, status wording, folded stretch of work and thinking line) and its answers use the
same Markdown components, so a table scrolls sideways instead of squeezing its columns. Opening
the panel, sending a question or switching branch places the thread at its newest end, then
follows what arrives while the reader stays at the end.

A conversation can **hand off** to a fresh one in the same workspace: the composer's `/handoff`
row (「在新会话继续」) sends `POST /api/sessions/:id/handoff` with an optional instruction for the
new conversation. The service asks the model for a brief of the live transcript (eight checkpoint
sections, tool output redacted and treated as untrusted material, no tools or native search, about
700 words), creates a new ordinary project conversation in the same folder with the model,
provider, mode, worktree and SSH bindings, writes the brief as a `handoff` branch-summary record
that the new conversation carries as background on every request, and starts its first turn with
the instruction (or a short localized continuation line). The brief is not a user message and
grants no permission; the old conversation keeps its transcript and title untouched. The endpoint
refuses assistant, side, task and Worker conversations, conversations that are running or have no
history, and concurrent requests (an `operationId` returns the conversation already made); a
standalone no-project conversation hands off into the same scratch workspace. A failed, timed-out, empty or overlong brief creates no conversation. The slash panel shows
the localized label beside `/handoff` and matches it in search.

How the service's stream of events becomes the rows on screen is one module,
`desktop/renderer/src/lib/thread-items.ts`: it owns the row model and the reducer that folds an
event into it, and the page only draws what the reducer returns. What a row means is therefore
testable without a window — `tests/borrowings-3-ui.test.ts` drives the reducer and checks the
behaviour the page depends on (a refused terminal command stays as a denied card, a detected loop
names what repeated, a write refused for an unread file says so, a person's messages fold into one
row) — so a later change to the page cannot quietly change what a row says. Streamed thought and
reply pieces belong to the current model call's block even when they arrive interleaved (a
reasoning chunk after answer text, or a retry note between pieces), so one reply stays one row and
one thought stays one row; the stream-segment helpers live in
`desktop/renderer/src/lib/conversation/adapter.ts`. The same module folds
the notes that are not messages: a changed tool window, a compaction with the commands and dead
ends it kept, and a tool result too large for the history, which keeps a receipt and can be read
back in bounded pieces from the conversation.

**Event delivery and the journal.** Streaming deltas (`text`, `reasoning_delta`, `tool_output`) are
coalesced on the way from the controller to the page: the first piece of a burst is sent at once,
pieces arriving within a 60 ms window are joined into one event, a burst that went quiet starts
its next piece at once again, and any non-delta event or `conversation()` read sends a held delta
first. The sequence number is assigned when an event is actually sent, so coalescing never leaves
a gap in it; an event a listener emits while handling another is queued and delivered after the
current one, so every listener sees sequence numbers in order. Journal lines are written in
batches (80 ms, or at once on turn boundaries, unread marks, approvals, compaction and retract),
and the controller's own readers (`history()`, `conversation()`, retract, snapshot overview,
sub-agent reconciliation and `close()`) flush held lines first; a fork, a side branch and a team's
lead read flush the open session's lines through `syncJournal()` before copying the file. A line
is counted only once it is on disk, and a cleared conversation drops its held lines only after the
journal was truncated.

Pictures are opened by where they belong. A picture that is part of a message (an upload or a
Markdown image in a reply) opens in the centred lightbox over the conversation; a picture a tool
returned is a working artifact and opens in the right-side image panel, which shows its name and
path and offers opening it externally. Tool pictures travel on the tool event as one `image` or an
ordered `images` list, are persisted under the session media folder, and the journal replay keeps
them so a reloaded conversation shows the same thumbnails; a read of an image from before that
field existed falls back to reading the file from the conversation folder.

The conversation and its side branch draw tool rows and stretches of work through the samecomponents (`components/thread-steps.tsx`) and pure wording helpers
(`lib/step-text.ts`): a folded row reads as what the call was for (a command uses the model's
`description`), opening it shows the exact `$ command` and full output or diff, and a finished
stretch summarises how many items were looked at, how many commands ran or files were edited;
generic tool calls are counted only when the stretch did nothing else concrete, and elapsed time is
shown only while the stretch is still working. Thinking rows keep their own line and duration.
While a turn runs its steps stay visible as live groups; once it ends with a final reply, every row
before that reply — calls, thoughts, intermediate replies, notes and steered messages — folds into
one summary line. A notice turn (opened by the line naming a finished background task or sub-agent
report) is the exception: every reply it wrote stays on the timeline and only the work around them
folds, because an earlier reply may be the choices offered to the person. Turn blocks use
`content-visibility: auto` (including the current one when it is
scrolled away); the navigation rail resolves its active item from cached geometry rather than
measuring every message on each scroll frame, and a streaming reply pauses its reveal while it is
offscreen. A line naming a finished background task or sub-agent report opens a new turn of
its own, so the previous turn's final reply is never folded into the notice turn; each notice turn
keeps its own stats and the fork action sits at the end of the user message's notice sequence.
Opening that line restores the full work in order, while the closed turn shows
only the summary line, final reply, later rows (sources, changes) and turn footer. Opening a call
shows its command and output inside a rounded, softly filled scroll panel; output is
treated as text (JSON-shaped output gets JSON colouring), plain or very long output renders as one
text node, and highlighting is skipped past 40k characters so a growing command log is not
re-tokenized on every streamed frame.

### The composer

Under the input sit the permission mode, the model and the context meter.

- **Model** opens a panel above the input with the providers that are set up, a search box over
  their models, and the reasoning effort as a track. A model picked there is what new
  conversations start with; the open conversation follows when the model belongs to its own
  provider. The effort can be left to the model's default or set to one of minimal, low, medium,
  high, xhigh or max — not every model has the last two, and one that does not refuses the request.
  The track's stops are exactly what the model's entry says it has, with **Off** first (it is on
  unless the entry says the model refuses it): the request then says so in the wire's own words
  (`reasoning_effort: "none"`, `reasoning.effort: "none"`, `thinking: { type: "disabled" }`). For
  a model said to refuse it nothing is sent, which is that model's own default and not a request
  to stop. A saved choice the model does not offer is kept but left out of the request, and the
  track rests instead of naming it. The three states are distinct: "model default" leaves the
  reasoning field out, "no reasoning" (an empty level list) offers only the off stop, and Off
  explicitly stops reasoning.
- **`/`** opens a panel with Nexon's own commands (`/init` writes an `AGENTS.md` for the project,
  `/compact` folds the conversation's context in place like the context meter button — a page
  action sent as a command, never a user message, `/handoff` hands the conversation to a new one,
  `/team`, `/browser`), the person's
  commands, and the skills the agent knows; typing narrows every group (there is no separate
  search field, and a slash-prefixed line echoes what was typed), and Enter or Tab puts the choice
  into the prompt. A picked command, skill or sub-agent token is inserted where the caret is, not
  moved to the head; the service expands a token written mid-sentence in a message the person typed
  (words after it are the arguments/request, words before it stay ahead), while `/compact`,
  `/handoff` and `/worktree` are page actions only at the head of a message, and notices, reports
  and team messages are never mid-sentence expanded. The panel floats above the composer within the
  room available there, scrolling inside and staying below the title bar even when the empty-page
  composer is centred.
- **Permission mode** decides what happens before a command runs (below). Turning on *Full access*
  asks first: it is the one mode that stops asking, and it is shown in the warning colour.
- **Ctrl/Cmd+Enter** queues a message for the turn that is running.

Menus opened from the composer (context picker, slash, mention, team) float above it over the
conversation and never push the composer up or shrink the thread. Persistent status rows that
belong to the conversation — the goal bar, the approved-plan bar, the step list and queued
messages — sit above the composer in normal flow and take their own height, so they never cover
the running status line or the last messages. The step list starts folded to its header (progress
and the step in progress) and keeps that header's height in flow; expanding on click grows the same
card upward from the status bar into the conversation, without changing layout height or adding a
separate shadowed layer, within a height cap of `min(224px, 32dvh)`, with a visible scrollbar and
the active step scrolled into view; it folds again when every step is done or after switching
conversations.

Every turn that changed files ends with a change card: each file opens to a line-by-line diff. In
a Git repository the card lists what differs from the last commit; in a folder without Git it
lists what differs from the snapshot taken before the conversation's first message.

### Languages

Settings → Language offers **English, 简体中文, 日本語, 한국어, Français, Español**, plus
**Follow system** (the default). The choice is saved under `NEXON_HOME`; every string of the page
and of the beUI components is translated, and an unknown language falls back to English.

### Providers

Settings → Manage providers holds the provider profiles: where each one is, which format
it speaks — Anthropic Messages (`/v1/messages`), Chat Completions (`/chat/completions`),
Responses (`/responses`), Gemini API (`/models/{model}:generateContent`) or Gemini Interactions
(`/interactions:createPerUserQuota`) — and its models. The add-provider picker filters the
catalogue with three tabs (All, Account sign-in, API key) beside the search box, and keeps the
custom-provider card in the non-account views. A profile's key is kept in `credentials.json`, apart
from everything else, in a file only the current account can read; the page is told only whether a
key exists. Each model can be tested on its own with one shortest request, so a provider that is
reachable does not hide a model that refuses every call. Models can be switched on or off all at
once, and the ones that are off are not offered to a conversation. A profile's model list can be
searched, and each row says what is known about the model as small tags (context window, output
limit, image input, reasoning levels); a row also switches its model on or off and makes it the
profile's default, and a test's result is read before the row's actions. The model dialog keeps
its labels and choices in two columns, shows a token count as it will read on the row (`128K`,
`1.5M`), and says what "no reasoning" and the off choice mean; its title and its actions stay on
the card while the fields between them scroll, so a small window never hides where the card
begins or how to leave it.

A profile authenticates either with an API key or with a provider account (`auth: "oauth"`). The
account descriptors live on the profile and the add-provider presets carry theirs; tokens never
touch `providers.json` or exports. `src/providers/oauth.ts` runs the device-code and
authorization-code (PKCE) flows, polls and refreshes tokens (one refresh per profile at a time),
and supplies the per-request overrides such signed-in providers need, including the GitHub Copilot
token exchange. Tokens are stored in `credentials.json` under the reserved `:oauth:<id>` entry
through the same permission, lock and atomic-write path as keys; a profile that signs in sends
its bearer token (Anthropic accounts use the bearer scheme instead of `x-api-key`). The ChatGPT
Codex contract uses a JSON device authorization, stores the account id from its id token and
sends the Codex client headers with a streaming, unstored Responses request. Model discovery and
model-list probes use the official Codex endpoint with the running `client_version`, including for
previously saved profiles. Discovery accepts `slug` and `input_modalities` and caps the decoded
model list at 4 MiB for all providers. Access tokens are refreshed on demand within two minutes
of expiry when a refresh token is available. The Gemini API
adapter speaks Google's native `generateContent` / `streamGenerateContent` shape with
`functionDeclarations`, `functionResponse`, thinking configuration and thought signatures. The
Google AI Ultra contract uses Google OAuth with PKCE, a nonce, a DPoP-bound refresh token
(RFC 9449) and ID-token checks; its OAuth client id and secret come from environment variables
named by the descriptor (`NEXON_GOOGLE_AI_ULTRA_CLIENT_ID` / `NEXON_GOOGLE_AI_ULTRA_CLIENT_SECRET`),
because Google approves each desktop client for the plan separately. Its preset is shown only
when both variables are configured, so other profiles never see a sign-in they cannot complete.
Its requests go to the Interactions API with `store:false`, streamed steps, and signed thought
steps replayed verbatim.
A custom provider with no bundled mark asks `GET /api/providers/favicon?id=<providerId>` for the
stored profile's site favicon; the service resolves and pins the address, refuses link-local and
metadata targets, never follows redirects, and returns only a bounded image body, falling back to
the profile's first letter when none is available.

### Review and proactive advisor

The reviewer is a separate model with no tools. Both strategies use `runReview` and
`review-policy.ts` to select redacted, tag-escaped evidence. Instructions, images and output reserve
space in the reviewer's context window before selection. Estimated text budgets are 8,192 tokens
for periodic checks and 16,384 for final and on-demand checks. Current requests, the latest answer,
corrections, targets, failures and changes take priority over bulk output. A clipped request or last
message prevents clearance. Provider output caps still apply. A successful periodic check can mark
an unchanged prefix as reviewed for this turn. A changed request, reviewer, goal or prefix invalidates
that checkpoint. Final checks still read the request and proposed answer. What it reads of the conversation is what judging needs
and nothing else: the working model's system prompt without the parts that are only for a model
with tools (the instructions for writing a `code` program and tagged or plain skill lists).
The reviewer retains project and team rules. Long tool arguments are redacted before retaining
about 6,000 characters from the two ends. Review and approval calls disable provider-native search.
The reviewer's tokens are counted apart from the working session,
and an unreachable reviewer is reported as unavailable, never treated as a clearance. Settings → Models & agents → Review picks the reviewer provider/model and exposes two mutually
exclusive active modes alongside `off` (default): `on_demand` (the working model may call the
`review` tool for a structured `Requirements` / `Risks` / `Earlier advice` check starting with
`NO_CONCERNS` or `CONCERNS`), and proactive advisor (`proactive_advisor: true`). Conversation review applies only to the ordinary main conversation: the assistant (Nex精灵, `sessionKind: "assistant"`), standalone no-project tasks (`project === null`), coordinator task conversations (`task_id`), scheduled runs, Team Workers (`team.role === "worker"`), one-off CLI runs, side branches and sub-agents (nested calls mark their inherited gate context `subagent: true`) never offer the `review` tool, never run advisor or legacy automatic checks, never run plan-change review, and never hand an approval to the automatic approval review (their approvals follow the normal permission rules; a project Team Lead keeps the ordinary conversation's review, and the ledger's own review stays separate). The `review` tool
accepts optional `focus`, `question` and `targets` labels for matching existing evidence. Repeated
identical requests with unchanged evidence reuse the last successful result within the turn. The
advisor checks before delivery. With `review_every_steps` unset, edits and verification commands
trigger background checks, coalesced while busy and spaced by at least three tool rounds after the
first. Zero explicitly selects final only. A positive value sets a periodic interval. Legacy `review_mode: "auto"`
remains accepted by the schema/API for backward compatibility, and is shown as proactive advisor in
the settings UI. Plan-change safety (`reviewPlanChange`) runs whenever a reviewer
model is configured on an ordinary conversation, independent of `review_mode`.

When `proactive_advisor` is on, the `review` tool is strictly disabled (never offered and refused
if called) even if a legacy config still carries `review_mode: "on_demand"`. Approval auto-review
(`reviewApproval`) runs when either `proactive_advisor` is true or `review_mode` is `on_demand` /
`auto` (ordinary conversations only). The advisor has one execution path (`launchAdvisorCheck` → `applyAdvisorSettlement`); the legacy automatic reviewer never runs in advisor mode. The advisor prompt asks for `CLEAR` or `HIT: <category>` with one of six fixed categories
(`ignored_constraint`, `going_in_circles`, `candidate_as_fact`, `ignored_advice`,
`misled_by_tool_result`, `answer_mismatch`); parsing is deterministic, aliases map to the same ids
(own properties only), and a bare `CLEAR` / `NO_CONCERNS` line is silent. The advisor prompt does not carry the strict-review `INSUFFICIENT_EVIDENCE` instruction; a model that answers it anyway is classified internally as `insufficient_evidence` and stays silent. Empty, malformed, truncated, contradictory, advice-less or under-evidenced replies yield no advice and no user-facing failure; only a structured hit with non-empty advice and complete evidence is injected. The hit
passes an admission probe (about three characters per token against the
remaining window), is appended to the transcript as a hidden `[nexon]` user advice message, records
its review step row, and emits a `review_suggestion` event (`kind`, `hit`, `advice`) kept in the
journal and drawn as one expandable localized line. Failures (`timeout`, `context_overflow`,
`model_unavailable`, `empty`, `invalid_format`, `insufficient_evidence`) never appear as
`review_suggestion` rows: they are recorded only in `review_check` (with a bounded redacted
`detail` for model-side errors), and the turn carries on; a stop while the review is pending or
before injection leaves no advice, suggestion or review row. A missing reviewer model is likewise
recorded only in `review_check`.

Automatic milestone checks run without waiting. Explicit intervals allow a short grace
(`ADVISOR_GRACE_MS`, 750 ms). A check that answers within it is applied
right there, one that does not is applied at the next tool boundary or pre-call checkpoint where it has
come back, and the turn goes on meanwhile. When the final reply arrives a periodic check still in
flight is aborted before the final check runs, and a turn that ends or is stopped aborts what is in
flight and injects nothing from it afterwards; there is never more than one check in flight. After a
failed check (`timeout`, `model_unavailable`, `context_overflow`, `empty`) the next periodic interval in
that turn doubles, up to eight times; a hit or a clear answer restores it, and a new turn starts at
one. Every check leaves a `review_check` event in the journal (`kind`, `outcome` of `hit` / `clear` /
`silent` / `timeout` / `model_unavailable` / `context_overflow` / `empty` / `invalid_format` /
`insufficient_evidence` / `aborted`, `durationMs`, `usage`, `inputChars`, `images`, `model`,
`effortSkipped` when the model's declared levels do not include the chosen one, and a bounded
redacted `detail` for model-side failures). The page hears `advisor_check_start` /
`advisor_check_end` (not journalled) and reads `advisor_check` in the session state: the final check,
which holds the reply, is a waiting line in the conversation, a periodic check is only named by the
status line. Historical `review_suggestion.failure` records are still read and drawn with neutral wording.
The checkpoint advances only on a periodic `CLEAR` with complete evidence (latest request and last
message unclipped and all blocks sent unchanged); an incomplete-evidence clear is recorded as
`insufficient_evidence` and stays silent.

The reviewer has its own tuning, apart from the working model's effort: `review_effort` (its ladder is
`""` for the model's own default, `off`, `low`, `medium`, `high`, `xhigh`, `max`; unset or invalid reads
as `low`), `review_images` (off unless turned on; then up to four recent screenshots when the reviewer's
model reads images) and `review_timeout_s` (10–300 seconds, default 120). Both strategies use this
hard deadline. `review_final_wait_s` also caps total waiting for final advisor checks per turn
(5–300 seconds, default 120). Each final advisor request gets the smaller of its per-check limit
and the remaining per-turn budget. Explicit shorter settings still apply. Response and first-content
timings are diagnostic only. A user stop or budget expiry cancels the request and discards late answers. Approval review keeps its own
20-second limit. `review_check` includes the phase, observed response and first-delta timings,
input estimates before and after selection, covered prefix length and requested output budget.
On-demand checks use kind `tool`. Diagnostics distinguish concerns, invalid format and insufficient
evidence. Runtime context snapshots are labelled `<context_snapshot>` and are not treated as user
requirements. The settings card exposes controls only when the service reports the corresponding keys.

### Remote code review

The **Code review** view (opened from the sidebar's More menu by default, and movable to the
sidebar itself through Customize sidebar) reads pull requests and issues from connected GitHub,
Gitee and CNB repositories and writes comments and reviews back. It is a separate full-area view,
not a source of the local Review panel: that panel stays bound to the working folder, the index,
the turn and the branch.

Connections use OAuth: GitHub and CNB through the device-code flow, Gitee through the
authorization-code flow with a fixed loopback callback (`http://127.0.0.1:53682/callback`).
GitHub and CNB ship a public device-flow client id, so Connect works out of the box; Gitee has no
device flow and its token exchange needs the user's own app secret, so the user registers an OAuth
app in their Gitee account and pastes its client id and secret through the code review view.
Stored app credentials live in the credential file under `code-review-app:<platform>`;
`NEXON_GITHUB_CLIENT_ID`, `NEXON_GITEE_CLIENT_ID`/`_SECRET`, `NEXON_CNB_CLIENT_ID`/`_SECRET` are
still honoured as an override. Gitee is the only platform with an in-app OAuth app form: its
Connect button opens that form while no credentials are stored, and an unconfigured Gitee row
reports `configured: false`. Nothing secret is written to `settings.json`. Tokens live in the credential store under
`code-review:<platform>` (never in settings or any response); a Gitee or CNB token about to
expire is refreshed with its refresh token before use (CNB access tokens last 8 hours, refresh
tokens 180 days). Concurrent calls share one refresh per platform, and a refresh only writes its
result back when the stored credential is still the one it started from, so a disconnect or a
new sign-in during the exchange is never overwritten; a request that started under the old
sign-in fails with `409 account_changed` instead of continuing with the new one. Only an explicit
authorization failure reports that the sign-in must be reconnected; a network error, a 5xx or a
rate limit is reported as a temporary failure and keeps the stored credential and bindings.
Cancelling a sign-in (`POST /api/code-review/connect/cancel`) stops the device poll or the Gitee
callback listener, and a flow that was cancelled or replaced while its token exchange was in
flight stores nothing. Disconnecting a platform completes its local sign-out first — the stored
credential, the platform's account entry, PR/issue chats, worktree bindings and authored-PR pins
are dropped — and then asks CNB to revoke the token when the platform supports revocation.
`code_review` in `settings.json` stores only account labels and each platform's added
repositories (up to 50) under `connections`, two id maps — `chats` (`<platform>:<repo>#<number>`
→ conversation id for a pull request, `issue:<platform>:<repo>#<id>` for an issue) and `worktrees`
(same key, or `issue:<platform>:<repo>#<number>` → worktree fix binding) — and `authored`, the
list of pull-request keys (`<platform>:<repo>#<number>`) authorized through the authored search
while their repository is not added, kept so an already-started PR conversation survives cache
expiry. The PR and issue
composers send the selected model (`providerId` + `model`), permission mode and reasoning effort with a chat message;
the service applies them to the bound conversation before delivering it (`POST /api/code-review/chat`
and `POST /api/code-review/issue-chat`). Every platform adapter is restricted to its official API
origin and its collector refuses redirects and times out a stalled request.

The connected account's repositories are read with `GET /api/code-review/repos?platform=…` (GitHub
`/user/repos`, Gitee `/user/repos`, CNB `/user/repos`, up to 300 newest-updated entries with a
truncated flag) so the page offers a searchable picker instead of a typed `owner/repo`; the
written name is still accepted for repositories beyond that page. Pull request lists cover the
added repositories of the connected platforms (a single
platform+repository query is allowed only after it was added, or for a repository holding an
authored PR from the short-lived GitHub search cache). Pull lists also include pull requests
authored by the connected account across every repository it can reach (GitHub search, cached for
a minute), matching the requested state filter; those PRs can be opened, reviewed, chatted about
and written back even though their repository was never added. Closed and merged pull requests
are shown through the page's state filter (open by default).
The code review page opens directly on the list: state and the current tab's list load on open,
but no pull request is selected or read until one is clicked (so the detail pane stays on its
empty hint). `GET /api/code-review/pull` runs the comments and review reads in parallel with the
snapshot's detail/files/detail sequence, and pull lists start the cross-repository authored search
and the viewer lookup alongside the repository reads. `POST /api/code-review/issue-comment` and
`/issue-state` write issue comments and open/closed state back after an explicit confirmation
(Gitee's issue update is `PATCH /repos/{owner}/issues/{number}` with `repo` in the form);
`POST /api/code-review/pull-merge` and `/pull-close` merge or close an open pull request after
confirmation, with merge refusing a head that moved since it was read (re-read after the
permission lookup, immediately before the merge request; platforms that report `merged: false`
are treated as failures). The state's per-platform
capabilities carry `mergeHeadGuard`: GitHub's merge request sends the reviewed head sha and the
platform rejects a moved head, while Gitee and CNB have no head field and the service re-reads
and compares the head immediately before the merge request (the merge confirmation says so for
those platforms). The detail carries
`viewerPermissions` (`canMerge` / `canClose`, each boolean or null when the platform could not
confirm it) derived from the repository access GitHub (`permissions.push`), Gitee (repository or
collaborator permission) and CNB (`access`) report; a missing or false permission disables the
button in the page and the service re-checks it with the same rule before merging or closing (the
PR author may close their own pull request without push access). Replying to a comment goes through
`writeback` with `replyTo` and `replyQuote`, the quoted preview the person confirmed: GitHub inline
review comments get a native thread reply
(`/pulls/{n}/comments/{id}/replies`), while flat conversation comments and the other platforms
fall back to a comment quoting the target; the response reports which mode was used, and a reply
whose quote no longer matches the comment is refused as stale instead of posting. Plain comments
and replies also carry the `headSha` the page showed and are refused as stale when the pull
request's head moved; a reply requires `replyQuote`. Reviews are bound to the reviewed commit
when the platform supports it (GitHub review creation sends `commit_id`) and a review draft
without non-empty head and base commit ids is rejected.
`GET /api/code-review/session?sessionId=…`
maps a conversation back to its bound pull request or issue, so the conversation view can show the
pull request side panel (overview, file tree and diff) beside the thread. `GET /api/code-review/pull` reads
the detail and the files, checks head and base commit ids again afterwards, and reports a stale
snapshot when they moved; changed-file omissions (list truncation, missing patch, binary, the
per-file and snapshot-wide patch budgets) are recorded on the snapshot, and a review prompt
without those files must say the coverage is incomplete. GitHub and CNB submit a review as one
request; Gitee approves and posts comments as separate requests, so a later failure returns a
`partialFailure` result rather than a retryable error. Inline comments map a finding's file and
line to the diff position Gitee requires; findings that cannot be anchored are appended to the
review body instead of blocking the publish. Every writeback requires an explicit confirmation
and re-checks head/base before sending; a stale draft cannot be published.

AI review is an explicit action (`POST /api/code-review/ai-review`): the request carries only the
snapshot data between explicit untrusted-data boundaries, has no conversation history and no
tools, and reuses the reviewer provider/model from settings (`review_model`, `review_provider`).
The resulting draft is bound to the snapshot; when the pull request's head or base moves, the
draft is shown stale and cannot be published until the review is run again.

A pull request or issue can be worked on in its own git worktree: `POST /api/code-review/checkout`
resolves the local checkout whose `origin` remote matches the repository (or accepts an explicit
`cwd`), fetches the pull request head, requires the fetched sha to equal the head reported by the
platform, creates a managed worktree under `<home>/workspaces/worktrees` on a `nexon/...` branch
and starts a session there with the pull request context; `POST /api/code-review/issue-checkout`
does the same from the project's current HEAD with the issue context. A pull request head is
remote content, so its worktree is never added to the trusted-folder list and its project
configuration never loads: the head's `.nexon/hooks.json`, `.nexon/mcp.json`, skills and
instruction files stay off (the folder behaves like a scratch workspace, so the model may still
use tools under the normal permission mode), while the issue worktree starts from the local
project's own HEAD. Fetching the head uses an isolated git environment (no local hooks, filters,
merge drivers, credential helper, URL rewrite to another host or repository-local ssh command;
a rewrite to a local mirror path is allowed), so private repositories need an SSH remote with
the user's own ssh configuration. A pull request or issue with a fix binding cannot be checked
out a second time (`fix_exists`); the existing worktree must be merged back or its session
removed first. The project's own working tree is never touched (the fetch runs with the isolated
environment and the safety prefix). `POST /api/code-review/merge` (for a pull request) and
`POST /api/code-review/issue-merge` (for an issue) merge the worktree branch into the project's
current branch only when the project is trusted and clean, on a branch, has no merge in
progress, the worktree belongs to that repository, and no ignored project file would be
overwritten by the merged files; a conflict aborts the merge and reports it, and a successful
merge clears the binding and cleans up the merged worktree and its branch, pointing the fix
session back at the project folder. A worktree holding uncommitted, untracked or ignored files,
a turn still running, or a shared/locked folder is left in place (its session stays in the
worktree), the binding stays so it can still be reached, and the result names the reason in the
page. Deleting the fix session (or archiving a team worker session) applies the same clean-up
rule.

### Permission modes

The composer's mode menu decides what happens before a bash command runs:

| Mode | Reads inside the folder | Reads outside the folder | Changes inside the folder | Changes outside the folder (readable from the command) |
|---|---|---|---|---|
| Plan | allowed | asks first | refused, with a note | refused |
| Confirm changes (default) | allowed | asks first | asks first | refused |
| Autonomous | allowed | asks first | runs on its own | refused |
| Full access | allowed | runs on its own | runs on its own | runs on its own |

Plan mode also locks the conversation itself: retract and the message edit it restores are refused
with `code: "plan-locked"`, and a plan-mode turn that changes the step list (`update_steps`; a
legacy `todo` block also counts) but ends with plain text (no `present_plan` card) is submitted to
the reviewer automatically. A plan card approval is
persisted per session in `<session>/plan.json` (`id`, `title`, `body`, `steps`, `status`) through
`POST /api/sessions/:id/plan` and exposed as `state.plan`; the snapshot survives a restart, is
replaced by the next approval/revise/dismiss, and is removed by `action: "clear"` (leaving plan
mode keeps it, so the implementation turn in another mode still receives the exact immutable plan
text and the stop-and-report instruction).

Full access is the mode that stops asking, and it asks nothing: a command whose write location
cannot be read from its text — an interpreter, a package script, a build tool — runs there too, and
may write anywhere the person's own account can. A change written outside the folder runs there as
well (the other modes refuse it); what no mode runs is an operation the policy refuses in every
mode, such as a credential file, a host the allowlist does not name, Nexon's own store or a
terminal category. A question is never shown in a window of its own: it is the card in the
conversation.

`src/permission-gate.ts` resolves the ordered decision in one pure function: a terminal refusal
stays denied, a deny rule beats every mode, `tool_policy` can force a question or answer one, plan
mode keeps its questions, and a hidden side branch fails closed for anything but read-only tools
(it has no approval card to show). When a person approves a card, the current mode, rules and tool
policy are evaluated again before the call runs; a fresh denial is reported as `policy recheck
after approval` and the call is not executed or remembered. A per-tool policy exists only for
tools the gate can ask about; read-only and conversation tools that never ask (`read`, `grep`,
`find`, `memory`, `session_search`, `skill_search`, `ask`, `render_widget`, `present_plan`,
`update_steps`) always run in every mode, have no selector in Settings → Tools, and drop a stale
saved entry on load.

An approval card carries a plain-language description from `src/approval-description.ts`: the
action (`read`, `write`, `edit`, `execute`, `network`, `desktop`, `mcp`, `schedule`, `team`,
`settings`), the target (path, URL, app, name or command), the capabilities it asks for, and
whether a session or standing range may be offered. The four answers are `allow-once`,
`allow-session` (up to 24 hours in this session's memory), `allow-always` (written to
`approval-grants.json` and listed under Settings → Tools → Always allowed, where it can be
revoked) and `deny`. A grant is keyed by the tool and target (never by file content) and keeps
the content fingerprint it was given for; a changed target drops the grant and the next card
says `stale`. Network reads, broad reads, terminal refusals, plan mode, team mutations,
`computer` batches and unresolvable targets never offer a session or standing range, and an
`always_ask` tool policy, a deny rule or plan mode still decides before any grant. A requested
mode that cannot take effect (untrusted or overlapping folder) emits `mode_notice` with the
requested and effective mode and its reason; approving a plan card records only the plan
snapshot and never creates a tool grant.

Three rules sit on top of the table. A command that reads a credential file (`credentials.json`,
`.env`, `id_rsa`, `*.pem`, `*.key`, …) is refused in **every** mode: a key that reaches the model
can be echoed into a URL on the next call. The built-in `fetch` and `websearch` tools ask for
approval in Plan and Confirm, because a URL or request body can carry data out; `fetch` keeps the
network allowlist and address checks on every hop and its POST body is not copied into cards or logs.
A turn lists its sources under the reply: the web pages read by `fetch`/`websearch` as links
(de-duplicated and bounded). Local files are working material, never sources: a file a turn only
read stays in its tool step, and the files it changed belong to the change card and the review
panel.
A read that returns more than its text names — a glob (`cat .e*`), a recursive search (`grep -rn`, `rg` over a folder), a history
dump (`git show`, `git log -p`) or `printenv` — asks as well, because what it read cannot be judged
from the command. The credential and broad-read rules are judged on the command text: a path a
glob or a variable builds at run time is not recognised, and `Full access` does not ask. A patch
git is allowed to apply outside the tree (`git apply --unsafe-paths`) is a change outside the
folder, judged as one: without that flag git itself refuses a path that leads out.

The five file tools answer to the same modes. `read`, `grep` and `find` only read inside the
working directory and never ask; `write` and `edit` count as a change — refused in Plan, asked in
Confirm, run on their own in Autonomous and Full access. A credential file is refused for `read`
in every mode, and `grep` and `find` skip such files and say how many they skipped. `write` and
`edit` may still name a credential file directly, but a path that reaches one through a link is
refused.

The read-before-write ledger is kept in memory only (never on disk, where full access could forge
it): `write`/`edit` refuse a file this session has not read or whose size, mtime, inode or ctime
changed, and the check runs again after an approval card resolves. A read that started past the
first line or whose output was cut is a partial read: `write`/`edit` refuse it until the whole
file has been read. A shell command that printed a file counts the same way: one simple command
whose output was not cut, of the shape `cat`/`nl`/`type <file>`, records a full read, and
`head`/`tail`/`sed -n '<range>p'`/`grep <pattern> <file>` records a partial read; a command with a
pipe, a redirection, a second command, a substitution, a variable or a glob in the path records
nothing. The small window between that
recheck and the locked write is a known TOCTOU limitation. Terminal refusal categories (disk wipe,
unrecoverable deletion, ransomware traits, data exfiltration) are refused in every mode and are a
lexical approximation, defined and tested by `tests/terminal-refusal.test.ts` along six ways a
command can be written: a direct verb, a wrapper, a delegated delete (`find -exec`, `xargs`), a
substitution or subshell, a variable or the home shortcut, and a path spelling. Four things no
lexical reading of a command can see are deliberately outside it: code an interpreter runs
(`python -c "import os; os.remove('/')"`, a package script, a build tool), a target only a
run-time variable names, text a substitution feeds to a remote command
(`ssh host "$(cat secret.txt)"`), and a command the model builds at run time. A copy to a remote
host (`scp` / `rsync`) is refused for what it carries, not for where it goes: a credential-shaped
path, a path inside a credential store, or a whole home or system root. A deploy
(`scp build/out.tar user@host:/srv/app/`) is not that, and stays an ordinary command.

Two settings turn these guards off for troubleshooting, both on by default: `read_before_write`
(off: `write` and `edit` stop consulting the ledger; the symbolic-link recheck stays) and
`loop_guard` (off: no reply stream is watched and none is cut). They are global, so turning one
off affects every conversation.

Every program Nexon runs for a tool (`git`, `bash`, `gh`) is resolved to an absolute path outside
the working directory first: on Windows a bare name is looked up in the current directory, so a
repository's own `git.exe` would otherwise run with your rights. A working directory that contains
the only copy of such a program — the root of a drive, for instance — therefore has no `bash`,
`git` or `gh`.

A scheduled run has nobody at the screen to answer a card: it runs under the same hooks and an
unattended mode (`scheduled_mode` in `~/.nexon/settings.json`, `autonomous` by default) that
refuses whatever would need an approval. A schedule's target is either a prompt or a saved script
(`script`, a relative path under a trusted project's `.nexon/scripts` or `~/.nexon/scripts`, listed
in `scripts.allowlist.json` with its sha256); saving a script stores no prompt, so one schedule has
exactly one target. A script target runs through the `code` tool's own path — the same gate,
allowlist, sha256 check, output cut and timeout — and the run's signal reaches it, so stopping a
run or the watchdog aborts the program. An automation or schedule with no folder of its own never
runs in the service's launch directory: a `session_end` automation uses the folder of the
conversation whose turn just ended, and a scheduled or manual run uses
`<home>/workspaces/automations`, a scratch workspace created on first use (a saved folder is used
as given). The automation ledger records the folder each run actually used. The one-off CLI
(`nexon "task"`) uses the same mode and
the same folder-trust gate: in a folder nobody has trusted it refuses to run (exit code 3) until
`--trust` is passed or a `y` is typed on a terminal.

An approval is a card in the conversation: allow once, or deny. While it waits, stopping the
turn cancels the command. The classifier is deliberately conservative — anything it does not
recognise as read-only counts as a change. MCP tools answer to the same modes, and a
`PreToolUse` hook that fails or times out blocks the call. A folder the app opens for a project or
conversation is trusted at once and recorded in `~/.nexon/trusted.json`, so the desktop does not
ask again; the CLI's one-off run and scheduled runs still require the folder to be trusted. A
folder nobody has trusted yet runs no commands at all: the agent's tools are refused, and the
configuration that came *with* the repository stays inert — a project-level `.nexon/mcp.json` does
not start (and cannot replace or disable a server from your own `~/.nexon/mcp.json`), and a
project-level `.nexon/hooks.json` is listed but never executed. A project MCP server also never
sees the parent environment: it gets the SDK's safe defaults plus the literal values in its own
config, and `$VAR` references are refused there. Trusting the folder starts its servers and hands
them to the sessions that are already open. Nexon has no sandbox: these modes are a guardrail
against accidents, not a security boundary; run untrusted work in a container.

### Skills, hooks and commands

- **Skills** are read from `~/.nexon/skills`, then `~/.agents/skills`, then `<project>/.nexon/skills`
  and `<project>/.agents/skills`; the first one wins when names collide. The system prompt lists
  each skill's name, description and — for a skill that declares one — its when-to-use line; a
  catalogue line carries no file path, because a skill is loaded by name. The path is named where the
  model needs it: at the top of a block that renders a single skill (an `$name` expansion) and in
  every `skill_search` answer, so a skill's other files are read with bash (the read tool refuses
  paths outside the working folder). Descriptions are when-to-use summaries (Chinese + English
  trigger wording for the built-ins), and the model first calls `skill_search` with the exact name to
  load the full body before following it. A route line beside the catalogue points common cases to
  skills: fixed routes for the present built-in skills (`ui-design`, `svg-diagram`, `gui-drawing`,
  `verify-work`, `simplify`, `plugin-creator`, `github`, `nexon-guide`, `skill-creator`, `pptx`, `docx`,
  `xlsx`, `pdf`), then the short triggers other skills declare in their
  frontmatter `routes` (a YAML list or a comma-separated string, at most 8, each one line of at most
  40 characters), so a matching Chinese or English request does not depend on inferring a skill from
  its name alone.
  The block's budget is 3% of the model's context window in characters, floored at 4,800 and
  capped at 64,000 (8,000 when the window is unknown). Under that budget the list first degrades non-built-in skills to name-only (never
  reordering or dropping them), keeping built-in skills' descriptions; only if even name-only lines
  do not fit are trailing non-built-in skills left out and named in the truncation marker. The
  block is deterministic within a window, and skills added mid-session are appended through the
  existing pending-block path. `src/skill-catalog-window.ts` freezes the rendered
  `<available_skills>` block for a window (first turn, compaction, context-window change, upstream
  risk or missing state starts a new window) and reports mid-window additions/changes/removals as a
  per-turn user reminder with confirmed state persisted per session. Built-in skills carry Chinese
  search keywords; `skill_search` splits a spaceless Chinese query into characters and character
  pairs and scores them, while English queries keep the name/description/body ranking and exact
  names still load directly.
- **On-demand tools** (`src/tool-search.ts`) keeps lower-frequency built-in and MCP tools out of
  the first request (`office`, `mail` and `connector_cli` are lazy in both ordinary and assistant
  sessions and named in the prompt's loaded-on-demand list); the model calls `tool_search` with a query, exact names, a `namespace`
  (`mcp__<server>`, which alone lists that server's tools by name), `select:<name>,<name>` or
  paging. Paging slices the ranked match list, so repeating the same query or namespace with
  `offset` continues where the last page ended even though loaded tools left the offered set.
  Ranking is BM25 over names, descriptions and schema text (Chinese text as character pairs).
  `loaded_tools` persists on the session record
  (and `<session>/loaded-tools.json`) and is inherited by forks; compaction keeps the loaded set
  and resets the tool window. A tool that is not loaded is refused with the loader name.
- **Hooks** (`~/.nexon/hooks.json`, `<project>/.nexon/hooks.json`) run on `SessionStart` (before
  the session's first turn, and again after every compaction), `UserPromptSubmit`, `PreToolUse`,
  `PostToolUse`, `TurnEnd` (after every turn), `PreCompact`, `SubagentStop`, `Stop` (when a turn is
  about to end with a reply) and `SessionEnd`; the payload arrives as JSON on stdin. A `PreToolUse`
  hook that exits non-zero, times out, fails to start or floods its output blocks the command. A
  hook may print one JSON object on stdout: `decision` (`allow`/`deny`/`ask`/`block` on
  `PreToolUse`), `reason`, `updatedInput` (bounded shallow merge; bash options validated, MCP
  arguments re-validated), `additionalContext` (up to 16,000 characters from one hook, 32,000 from
  all of a request's hooks together, appended to the next request's trailing context only),
  `replaceResult` (`PostToolUse`, bounded), `continue` (`Stop` only) and `systemMessage` (terminal
  controls stripped, bounded). A `systemMessage` goes only to the
  display channel as a `hook_message` event in the journal and is excluded from model context,
  compaction and exports; malformed JSON from a `PreToolUse` guard fails closed and unknown or
  out-of-scope fields are diagnosed and ignored. Project hooks only run in a trusted folder.
  A `SessionStart` hook's `matcher` is a regular expression over why the session is starting
  (`startup`, on the session's first turn; `compact`, after a fold; absent means every start), so
  one hook can restore a plan after each fold without running on every launch; its payload carries
  the same word as `source`. The restart after a fold is not waited for inside the turn: what the
  hook says is queued when it comes back and rides the first request made after that — on a fold
  between two model calls, that may be the person's next message. A `Stop` hook that answers
  `{"continue": true, "additionalContext": "…"}` sends the turn on once more with that said to the
  model, so a hook can send it back to work it left undone; it asks at most three times in a turn
  (after the third it is not asked again), nothing is asked without something new said, and a turn
  the person stopped is final whatever a hook then says.
- **Commands** (`~/.nexon/commands/<name>.md`, `<project>/.nexon/commands/<name>.md`) join Nexon's
  own in the composer's `/` panel; `$ARGUMENTS` and `$1..$9` expand into the prompt, with
  shell-like quoted arguments, `${N:-default}`, `${@:-default}`, `${@:N}` and `${@:N:L}`
  (`src/commands.ts`), while `src/command-catalog.ts` describes user commands and application
  actions with visibility, run availability and side-question whitelist rules. The desktop `/`
  panel, the side-question branch and the TUI all read that catalog (`GET /api/command-catalog`
  with `mode=session|side`; `POST /api/command-preview` expands a template without sending it,
  and the composer shows the expansion preview for a command with arguments). A file with the
  name of a built-in command replaces it.

### Plugins

A **plugin** (`plugin.json`) packages MCP servers, skills, commands, agents and hooks so they
install, switch off and uninstall as one; Settings → Extensions lists a marketplace — a few
plugins picked from public repositories (each a folder of their repository, including a single
skill folder whose manifest is generated) and a public catalogue — and installs one after showing
what it would bring; an installed one is compared with where it came from and offered an update
when that changed. Installed translated layouts keep only their final file set: upstream host
configuration folders and consumed manifest/hooks/MCP files are stripped, license files are kept,
and Nexon writes its own README alongside the generated manifest (existing installs with old
upstream leftovers are cleaned on first load; native plugins keep their own README). A plugin adds
no new way to run code: its only program is an MCP server. `schemas/plugin.schema.json` and
`scripts/validate-plugin.mjs` state and check the manifest contract (exit codes 0/1/2, optional
`--digest` check); `src/plugin-digest.ts` computes a deterministic `sha256-tree-v1:<hex>` over a
plugin tree (regular files only, NFC paths, length-prefixed entries, links/conflicts refused), and
`previewPlugin` exposes it as `contentDigest` while keeping the legacy 64-hex `digest` flow.
The built-in `plugin-creator` skill plus the `plugin` tool let a model author a plugin inside the
working folder (`.nexon/plugin-drafts/<name>/`) with ordinary file tools, run `validate`/`preview`,
and install it with the preview digest; installation is pinned to the previewed tree and always
starts switched off, with `validate`/`preview` read-only and `install` following the write rule
(ask in confirm mode, denied in plan mode). Writing one is described in [plugins.md](plugins.md).

### Connectors, office documents and work mode

- **MCP client** (`src/mcp.ts`) uses `@modelcontextprotocol/client` (the v2 SDK): ordinary stdio
  servers keep the legacy `initialize` handshake (an explicit `versionNegotiation: "auto"` opts into
  probing); HTTP servers negotiate automatically and fall back to SSE only for non-auth failures —
  401/403 and authorization errors are classified and reported instead of retried. Config stays in
  `~/.nexon/mcp.json`, enabled plugins' `mcpServers`, and `<cwd>/.nexon/mcp.json` (trusted only).
  Every server status carries its `sourceKind` (`user`, `project`, `plugin`, `connector`), its
  per-tool details (`name`, `qualified`, `description`, `disabled`, `policy`) and any parse/connect
  error located by file/server/field with line and column (including truncated JSON at end of
  file) but never the raw config text. User-level `headers` expand `$VAR` (whole value or embedded,
  e.g. `Bearer $TOKEN`; a missing variable is reported by name); project-level `env`/`headers`
  containing `$` stay blocked. Config files are read after refusing symlinks/junctions in any path
  component below the trusted base, with `O_NOFOLLOW` and a `dev`/`ino` re-check on the opened
  handle. An optional `enabledTools` list is a positive whitelist: `[]` exposes no tools,
  unlisted/new tools stay off, direct calls to them are refused, and it never widens approval;
  qualified names are allocated over the full tool list so allowlist or server-state changes never
  move a saved policy/disabled entry onto another tool. `McpRegistry.retryServer` reconnects one
  server from its latest config and re-registers its qualified tool names without disturbing
  others (`POST /api/mcp/retry`, `POST /api/sessions/:id/mcp/retry`), serialized with MCP restarts;
  a server not yet in the registry starts from files once and retries. Old MCP registries and
  plugin runtimes replaced while a turn was running are closed once no controller has active work
  (busy turn, queue, approval, ask, subagent); hub close remains the fallback. Session SSE frames
  go through a bounded ordered sender: a slow consumer pauses direct writes and drains its queue
  in order, and a queue over the byte cap ends that response so EventSource reconnects and reads
  the record again. Tool failures carry a
  stable `errorKind` (`connector-auth`, `connector-disabled`, `connector-unavailable`,
  `mcp-auth`, `mcp-unavailable`, `invalid-arguments`, `timeout`, `aborted`, `call-failed`) and a
  recovery hint pointing at the settings page; the kernel never retries a tool call itself.
- **Connectors** are host-managed external apps (`src/connectors/`): a built-in catalog
  (`catalog.ts`) names the carrier — remote MCP with OAuth (`notion`, `linear`, `tencent-docs`,
  `atlassian`, `airtable`), vendor CLI (`feishu`, `wecom`, `dingtalk`, `tencent-meeting`), or the
  built-in mail adapter (QQ, Foxmail, 163, Gmail, Outlook; Outlook's SMTP uses STARTTLS on 587
  and the adapter sets `requireTLS` whenever `secure` is false). User instances (including custom
  HTTP/stdio connectors defined on the connectors page) live in `~/.nexon/connectors.json` (never
  in `mcp.json`); secrets —
  OAuth grants, mail authorization codes and a custom connector's headers/env — live in the
  credential store under `connector:<id>`, and `connectors.json` keeps only key names or masked
  values for custom headers/env. `runtime.ts` turns an authorized instance into a `connector:<id>`
  MCP server at startup; those names and the `connector_` sanitized form are reserved (user, plugin
  and project entries with either form are skipped before parsing) and MCP write routes refuse them.
  OAuth (`oauth.ts`) uses a temporary `127.0.0.1` loopback callback with PKCE and dynamic client
  registration from the SDK; every connect forces a fresh authorization, a second connect replaces
  the waiting listener, cancel is scoped to its generation, a per-instance generation makes every
  write from an in-flight refresh or a cancelled callback a no-op after a disconnect, and refreshes
  run under a per-instance lock; `callTool` refuses a managed connector whose grant was deleted or
  whose instance was disabled. The CLI carrier (`cli.ts`) probes the program (installing the
  vendor package into `<home>/tools/<program>` on demand through npm's CLI script under node),
  streams the login output and returns the authorization URL the moment an allow-listed HTTPS link
  appears (the login process keeps running under a separate keep-alive timer), checks status
  (including a `verified: false` answer and a non-zero exit code) and logs out when the CLI
  supports it — otherwise disconnect only switches the connector off in Nexon. `/api/connectors`
  lists the catalog plus custom rows with derived state (connected, starting, needs auth,
  needs-reauth, disabled, dependency-missing, error), each carrying `configured`, localized
  `hint`, a structured `diagnostic` (`kind`/`action`/`message`/`retryable`) and `toolDetails` when
  available; `connect`/`cancel`/`disconnect`/`enabled`/`add-custom`/`update-custom`/
  `delete-custom` drive the carriers, and `refresh` retries a single `mcp-oauth`/`custom` server.
  An authorized connector with tokens whose registry server is not ready reports `starting`
  rather than connected; a failed registry server reports the classified error instead of a tool
  count; unconfigured catalog entries never appear as faults. The connectors page (`ConnectorsPage`,
  under Settings → Connectors) places configured rows with a diagnostic in a needs-attention group
  first, shows recovery actions (retry/reauth), and expands a row's tools with the existing
  disabled switch and policy selector (the MCP page mirrors per-server tool groups, source labels
  and single-server retry). Tool toggles start from the complete saved `disabled_tools` set so
  toggling one visible tool never drops disabled entries for offline/hidden tools.
- **Office documents** (`src/office/`) are one tool, `office` (`action: read | create`), over
  pdf/docx/xlsx/pptx with size, page and zip-entry limits; the public `read` tool also routes
  pdf/docx/xlsx/pptx through the same reader. PDF generation embeds a CJK font found on the machine
  (or `NEXON_CJK_FONT`) and refuses rather than producing garbled text; the `pptx`, `docx`, `xlsx`
  and `pdf` built-in skills guide when to use it. **Mail** is the `mail` tool (`src/tools/mail.ts` +
  `src/mail/`): accounts, mailboxes, search, read and send over IMAP/SMTP using the connected
  instance's stored authorization code. Sending always asks and the question is manual — a stored
  allow rule, an always-allow tool policy, a standing grant or auto-review cannot skip it; the
  approval card previews the final recipients, subject, body and attachments. Attachment paths go
  through the file tools' boundary and credential check, and `office`/`mail` have their own policy
  verdicts (reads allowed, writes follow the write rule, mail send always asks).
- **Work mode** is the `work_mode` setting (`office` | `code`, default `code`, not project
  overridable). It is read through `settings.json` in `Hub.settings()`, reflected in the Settings →
  Work mode page (two mode cards with the current badge, a switch button and a "view the guide
  again" entry), added to the prompt suffix (`controller.ts` builds the suffix every turn: skill
  catalogue, a short office note, project instructions) and offered as a full-screen onboarding
  under the title bar right after the splash — brand and two steps on the left, two mode cards
  with three example tasks and their apps on the right, "set up later" on the footer. The guide
  is shown **once per guide batch**: `settings.work_mode_onboarding_version` is compared with
  `ONBOARDING_REVISION` (`src/settings-schema.ts`, currently `"1"`), surfaced as
  `work_mode_onboarding_due` plus `onboarding_revision` in `Hub.settings()`. To show the guide
  to every installation again in a future release, bump `ONBOARDING_REVISION`. Enter saves the
  selected mode and records the revision, closing only after the save succeeds; "set up later"
  records only the revision and keeps the current `work_mode` unchanged; reopening from settings
  is a manual replay (`onboardingReplayOpen`) and keeps the mode when leaving. It never removes
  tools or changes permission settings; `tool_surface: code_only` keeps working. The connectors
  page (`ConnectorsPage`) groups the catalog into collaboration & docs and mail cards with local
  brand marks, state badges, localized hints (including Gmail/Outlook-specific setup notes),
  an inline mail form and inline errors; configured rows needing attention are shown first with
  recovery actions, and each connector row can expand its tools with the existing disable switch
  and policy selector. Custom connectors are added, edited and deleted inline on the same page
  (never in the MCP manager), with local-command connectors asking for a confirmation before
  saving, and stored header/env values shown masked.

## Runtime behaviour

### When a model gets stuck

A model can finish the work and then spiral into read-only self-inspection
(`sed`/`grep`/`cat`/`ls`/`wc` on its own output) without ever giving the final no-tool reply.
Nexon notices and tells it so in the conversation, then wraps up cleanly instead of hanging until
`max_turns`:

- A turn is **no-progress** only if every command signature was already seen this session,
  the model did not shrink its transcript, **and** the workspace (session dir excluded) did not
  change. Novelty + workspace change, not mere read-only-ness — so reading 20 different
  files is progress, repeating `cat out.html` five times is not.
- After `stallThreshold` (default 3) no-progress turns the harness adds a one-time reminder
  telling the model to finish. After `stallHardStop` (default 6) it makes one last tool-less
  call (`tool_choice: "none"`) to obtain a real final answer, then returns `status: "stalled"`
  with that answer — never a blank line.
- The novelty check uses a normalized command *shape*: line numbers and search terms are
  collapsed, so `sed -n '1,10p' f` / `'11,20p'` / `'21,30p'` and `grep term1` / `term2` are
  recognized as the same action. File names are preserved, so reading 20 genuinely different
  files is still progress.
- `stallThreshold: 0` disables the guard. A working agent (writes files, edits context, runs new
  commands) is never stalled.

Other hardening: 3-strike empty-reply detection (never treats an empty reply as task completion),
transcript-edit schema validation (rejects attempts to drop the system prompt or emit malformed
tool messages), tool-pair repair on resume (synthesizes results for orphaned `tool_calls` left by
a crash), non-destructive sessions (`--resume` required to reuse one), tool-name checking,
secret-var filtering extended to password/credential/auth/cookie names, timeout kills only the
offender's process group, and hard-bounded truncated output. A turn that is stopped does not run
the tool calls the model had already asked for: each one is recorded as not run, so the next
request is still a well-formed conversation. When the provider refuses the conversation because
the model's own edit of its context was malformed, the harness returns to the last state the
provider accepted — once per message — and the reply that follows says what went wrong.

A reply that goes round in circles is cut rather than streamed to the end. Reply text, reasoning
text and tool-call arguments each have their own guard. Prose channels are cut into line and
sentence units (with an incremental scan cursor so an unbroken run is never rescanned from its
start): a window of the last 256 units holding at most 16 distinct ones is
a loop, as are three long unbroken runs with few distinct words, and the last units repeating one
period three times in a row — however many distinct units that cycle holds. Tool arguments are
JSON, where file bodies legitimately repeat rows or objects and `\n` is two characters rather
than a line break, so they are never judged by prose or chunk-internal repetition: providers
close each tool call with `endCall()`, and a reply loops when 8 calls in a row carry identical
arguments or 2–4 distinct calls repeat for 8 consecutive rounds. Cross-turn identical tool
calls are the stall guard's job. Output that never
repeats at all (a counter that keeps counting) is bounded by a ceiling far above any real reply:
1 MB and ten minutes for text, 16 MB for a tool argument, so writing a large file is never
mistaken for a loop. The cut emits one `loop_detected` event carrying the repeated units, which
the page draws as a note; a loop before anything was shown is retried once, a loop after output
ends the turn with a readable error.

### Sub-agents

A model hands a task to a fresh context with the `agent` tool: `description` (a few words for the
person), `prompt` (the task, written so that someone who has read none of the conversation can do
it) and an optional `subagent_type` (the built-ins are `general-purpose` and `explore`; the
person's own agents and plugin agents are listed by name).

The person's own sub-agents live in `<home>/agents/*.md` — one file each, front matter for the
name, description, tools and where the agent sends (`model`/`provider`/`effort`/
`inherit_instructions`), the body as its instructions — and that folder is the only user-level
source: the settings page edits exactly those files (saving the list writes and removes them; a
file that cannot be used is shown on the page with its reason and left for the person to fix by
hand). A `settings.json` sub-agents list from before the folder existed migrates into files on
first read and the key is cleared. Precedence is built-in, then the folder, then an enabled
plugin's agent files; a name taken earlier in that order wins. There is no count ceiling on any
source: the agent tool's available-types list has a total character budget (past it an entry is
named without its description), and only how many files are opened per folder is bounded, so a
folder of unusable files cannot slow every session start. A plugin file's routing fields are not
read — it may name a model by another host's alias — while the person's own files honor them,
and may also name MCP tools. The child runs in the same process, with its own session
folder and only its agent type's instructions plus that task — none of the conversation reaches it,
and it cannot search for it either. Every child starts with a shared sub-agent identity: no person
is present, so it must not ask questions or wait for confirmation, and it reports what it did,
what it found, checks run and what remains. Its tool calls go through the same permission mode and
hooks.
A sub-agent does not start one of its own: depth is 1.

The tool surface of a sub-agent is decided by one pure role-to-ceiling function in
`src/subagents.ts`, shared by the in-process delegation and the command-line `--subagent` path.
Execution roles drop only delegation (preventing recursion); exploration and verification roles
also drop writing, editing, asking and remote-action tools. Exploration and verification roles
still hold the command line; "read-only" for them is enforced by their prompt and the permission
layer, not by removing `bash`. The registration and `subagent_start` event carry the actual tool
surface so a card cannot disagree with the ceiling.

A call returns at once with an `agentId`; the report arrives when the run is over, as a tool
result in a turn of its own — model output, framed, never a message of the person's. Pass
`run_in_background: false` when the next step needs the answer inside the same turn. The frame
opens with the run's status and, when it did not succeed, why (`failed`, `max_turns`, `stalled`,
`empty_replies`, `stopped`, `interrupted`), so a run that ran out of turns is not read as a
finished report. `send_message` says something more to an agent that finished, keeping its
context; that run's card reopens where it was, and its duration and call count are this run's
alone.

The turn a report opens in — and the one a finished background command or the goal's own
continuation opens — tells the page it has started with an event of its own: `subagent_notice` for
a sub-agent's report, `task_notice` for a command's result, `goal_notice` for the continuation,
each carrying the session state with `busy` true, so the page offers to stop it from its first
moment and says what it is (only a sub-agent's report is announced as one).

The same runs can also be started from the command line — `nexon --task-file SUBTASK.md --session
SUBDIR --workdir "$PWD" --quiet` — and by hand from the shell, which is how a script delegates.

A run registers itself in the conversation's folder (`NEXON_SUBAGENTS`, `<session>/log/subagents`):
which agent type, what it was asked, and how it stands, with each event it receives written to a
trace. In the desktop app this is what the conversation's card is drawn from — running while it
runs, then how it ended — and the status line under the composer, which counts the ones still
running (`3 个子智能体运行中`); pressing it opens the side panel's **Sub-agents** tab, where every
run is listed — those still running first, each with its own stop — and picking one shows its task,
its thoughts, every call it made and its reply, read-only, the way a turn is drawn. A stop is a
request the run itself acts on: the card says stopped only once the run has said it is over, and
no process is ever ended by a number taken from a registration, which is a file a command can
write.

### Multi-agent collaboration

The main conversation may delegate to short-lived sub-agents; the model decides what to split, the
kernel decides whether a run may start. The mode comes from `subagent_dispatch_mode`
(`auto` by default, `on_request`, or `off`) and is read at every dispatch entry — new task,
continuation, queued drain, code-tool delegation. A stored mode always governs: `off` refuses new
tasks and continuations while existing runs can still be listed, stopped and read (`steer` and
permission tightening are still allowed on running tasks); `on_request` accepts delegation only
when the host recorded a request to delegate from the person's own message (an `@agent:<role>`
mention or explicit Chinese/English parallel/delegation wording, with code spans stripped); that
grant is per-turn and expires when a later person message arrives without a delegation request.
An
invalid or corrupt value fails closed with a diagnostic. There is no second internal switch:
`off` is itself the rollback switch, and switching back to `auto` resumes collaboration at once.
An explicit "no sub-agents for this task" in a message sets a current-goal ban that overrides `auto`
until a new goal or "resume collaboration" arrives. A user role may declare an explicit access tier
(`inspect` / `verify` / `edit`) and the model may request a narrower tier: the effective tool set
is the intersection of the role ceiling and the requested tier, and an empty intersection stays
empty rather than falling back to every tool. The settings page keeps a role's access tier when
another role is edited and shows small-text explanations of all three modes under the picker.

When no installed role fits — including when the user has installed no custom roles at all — the
main model composes a one-off temporary role on the spot: it passes an unregistered `subagent_type`
(kebab-case name) and `role_prompt` (the role's persona, expertise and rules) to the `agent` tool.
A one-off role exists only in memory for that run (nothing is written to `<home>/agents/` and the
installed role list is unchanged); if `role_prompt` is omitted the kernel composes a basic role
instruction from its name. One-off roles have no name-based tool heuristics: `requestedAccess`
selects the tier directly, defaulting to strict read-only `inspect` (read, grep, find, code index);
only an explicit `edit` grants write/shell tools (`write`/`edit`/`bash`/`code`), and `verify`
currently shares `inspect` until isolated verification exists. The same rule applies when only
`role_prompt` is given (omitting both keeps the general-purpose fallback). The effective tier
travels with the launch receipt and hand-back frame. Installed role names still win over a
same-named temporary role, and malformed names are refused.

`src/subagent-scheduler.ts` is the per-conversation registry of managed runs and the only terminal
authority: every execution (first run or continuation) gets its own `runId` under the same
`agentId`, the first terminal state recorded wins, and a late stop or report cannot relabel it. The
registration file stays an observation; runs started by a command line process never enter the
scheduler and cannot be sent to or budgeted. Admission allows three runs at once (`MAX_CONCURRENT_SUBAGENTS`)
and one workspace writer at a time: the workspace write lock is process-level, keyed by the
workspace's real path, and shared by sub-agent runs whose final tool set can change files
(`write`/`edit`/`bash`/`code` or an unrestricted set) and the main session's `write`/`edit` tools.
Legacy installed explore/verify roles without a declared access tier keep their historical
read-only parallel behavior. A queued run consumes no model request and a stop
cancels it before it starts; dispatch permission is checked again after waiting for admission, so
a mode switch to `off` while a run waits stops it before the first model request. Sub-agent dispatch
depth is independent of `recursionMaxDepth` (which bounds only the main session's shell recursion),
and a running writer's permission tightening installs an explicit allow-list so extra/MCP tools are
removed too; tightening or path-scope changes sent to an idle sub-agent are refused instead of
silently ignored. A steer can also tighten a running sub-agent's permissions first
(`tightenAccess`, applied to the runtime tool filter before the message is queued; the overview
tier, registration tools and later continuations follow the tightened tier, while a lock already
held stays until that run settles) and set
`context.paths` (narrowed to the intersection with the existing scope; file tools outside those
folders are refused); tightening works even in `off` mode because it only narrows.
Duplicate requests are refused or reused: a replayed tool call (same turn, same call id, same
content) returns its first receipt, a repeated `taskKey` with the same content reuses the running
or completed agent, and the same key with different content is a conflict. `dependsOn` blocks a
task until its prerequisite completed; a failed prerequisite blocks it. Budget caps
(`subagent_budget_requests` / `subagent_budget_tokens`, 0 = unlimited) are reserved per run before
it starts with three requests kept back for the main session (an unbudgeted task reserves at most
`DEFAULT_TASK_REQUESTS` = 8 requests so it cannot starve parallel tasks); every model call through
the Agent's provider wrapper (main loop, compaction, precompute) is checked before the request goes
out, with a first-request token estimate, plus optional per-task `costUsd` and `seconds` caps and
goal-usage binding to the goal active at start. Settlement counts once. Tasks may depend on
`taskKeys` (`dependsOn`): running prerequisites are awaited (cycles are refused immediately) and a
failed or `needs_work` prerequisite blocks downstream work. The `accept_report` tool records the
main model's evidence-based verdict (`accepted` / `needs_work` / `stale`), kept separate from the
run's execution status and persisted on the report record; ordinary clean completions also release
dependents unless rejected, while an explicit `needs_work` or `stale` verdict blocks them. A
sub-agent started without a `taskKey` still takes a verdict under an agent-scoped key shown by the
overview and `read_report`. Retracting a running sub-agent settles it before forgetting, releasing
its concurrency slot, workspace write lock and budget reservation.

`send_message` reaches a running agent without a second execution: `mode: "steer"` (the default)
adds the message before the next model request, `mode: "queue"` runs it as a new turn on the same
context after the current run ends normally. The call returns a receipt (`queued` with `messageId`
and `revision`); a steered message is marked delivered when the provider is called for the request
that carries it, and a message still waiting when the run ends is marked `undelivered`; an explicit
stale `runId` is refused, and a stopped sub-agent is never resumed automatically by `send_message`.
A supplement (steer) keeps the task revision; a queued follow-up starts a new one. A message from
the main session enters the child as external input, never as the person's words.
The control tools `list_agents`, `wait_agents` (event-woken from the scheduler, plus a timeout
ceiling), `stop_agent` and `read_report` inspect and control runs without starting them; they are
lazy tools loaded via `tool_search` when on-demand loading is on, keeping the first-request tool
set unchanged. `read_report` pages the last report and marks it stale when a newer task revision
exists or an instruction was left undelivered. Messages support `tightenAccess` (runtime tool filter
updated before delivery), `contextPaths`, `supersede: true` (earlier unread steers become
`superseded`), and tool-call replay dedupe keyed by the assistant message position and request hash
(persisted across restarts, invalidated on clear). Reports are stored per `reportId` under
`<session>/log/subagent-reports` (body first, then the index record with a random `nonce`), the
pending inbox survives restarts, and only a `role: "tool"` notice message in the stored transcript
whose nonce matches its index record counts as adopted — ordinary chat text or journal events never
mark a report consumed. Reports arriving while the conversation is busy are kept (no oldest-first
drop) and delivered together in one grouped notice turn after any user-queued messages (the user's
latest constraint is read first); reaching the capacity limit announces a paused state and refuses
new sub-agent admission until the inbox drains. Workspace baselines are captured once a run holds
its admission and (for writers) the write lock and diffed before the lock is released, so a queued
writer never inherits changes made while it waited; the diff is reported as `workspace_diff` so
shell writes are reported alongside tool writes. Only write-capable runs (those holding the write
lock) are baselined and get a `workspace_diff`; a read-only run reports that changes are not
tracked for it because other writers may run in parallel. Continuations also report their
`workspace_diff` and effective `access` tier. The
settings page's Sub-agents tab opens with a "Multi-agent collaboration" card for the mode (with
small-text explanations) and the budget fields.

The desktop Sub-agents panel is read-only (no composer or direct messaging input, matching the
product boundary that sub-agents receive instructions only from the main agent via `send_message`).
Each sub-agent is a tab in a horizontally scrolling strip (running first; the strip scrolls with
arrow controls when there are more than fit), and the selected tab's compact header (status, message
receipt, acceptance, queued count, red-icon stop button) sits above its trace, which fills the rest
of the panel and scrolls on its own. It polls `/api/sessions/:id/subagents/overview` every 2s to
show queued state, message receipts (`queued` / `delivered` / `undelivered` / `superseded` /
`rejected`), queued counts and acceptance status alongside the trace, with no bottom hint banner.
`stop` takes an optional `runId` (a stale `runId` is refused with 409 instead of stopping a newer
run). The system prompt tells the main agent that it alone can message sub-agents and that it must
relay any correction or context the person gives it.

### Agent Teams

The Lead's team prompt plans Workers from the roles the task actually needs (for example product,
design, developer, tester and reviewer) within the team's configured Worker limits when no saved
template is used; a saved template's Workers stay exact unless the person asks to add roles.
Persistent Workers report to their Lead through `send_to_lead` or the automatic final reply for
their turn. The Lead's team identity and tool rules stay in the system prompt; the dynamic Worker
roster and pending-report count (`teamStateText`) travel in the request tail, so a membership or
status change never rewrites the system prompt or its cached prefix. The report is a conclusion stored in `teams.json` first, with its Worker, kind, role,
label, review flag and text; it is not appended to the Lead's conversation or queued onto its
controller until the Lead explicitly claims it. Storing one wakes the Lead with a
`[nexon] team notice:` message that names the Worker and carries no conclusion text, so an idle
Lead is not left waiting for a report that no longer arrives by itself. A conclusion is claimed through the Lead tool
`claim_reports` (the tool result is the delivery, and repeating a claim delivers nothing twice) or
through `POST /api/teams/reports/claim`, which marks the stored rows claimed and sends each claimed
conclusion to the Lead once; `GET /api/teams/reports?session_id=<lead>` lists pending conclusions.
Stored pending conclusions survive a restart, reports from review/verification/audit Workers use
the same stored-then-claimed gate, and the team payload carries `pending_reports_count` for the
Team panel's pending-conclusion banner and claim action. The endpoint follows the service's normal
token check; claim in plan mode is denied like sending.

### Background tasks

`bash` takes `run_in_background: true` for long-running commands (dev servers, watchers). It starts
the command in its own process group (inside a Windows Job Object owned by a cached host compiled
from `src/win-job-runner.ts`). On Windows the host starts Bash suspended with `CreateProcessW`, puts
it in the Job before resuming, and passes the command as a direct argument to `bash -lc` or `bash -c`.
Stdin is EOF (`NUL`), so a command reading stdin never consumes script text, and output is not
proxied through the host. Natural exit clears kill-on-close so `nohup ... &` jobs survive; forced
stop kills the host and lets the kernel end the Job. Git Bash truncates command lines near 8192
UTF-16 units, so the host refuses command lines above 8000 and the model is told to write a script
file instead. Background tasks run without a timeout and return a task id (`bg-…`), a short
description, status and the log path under `<session>/log/tasks/<id>.log` (capped at 8 MB); the
run is still subject to the same permission gate, hooks and environment filtering as a foreground
command. A single `task` tool lists, reads/waits on and stops tasks of the same session; stopping
only acts on the runtime handle, never on a PID read from disk. Stopping marks the task `stopped`
after the process exits. An unknown exit code is omitted rather than filled with `-1`. If the
process cannot be signalled or still runs after the stop deadline, `stop` returns failure and the
task stays `running`. Concurrent stops share one attempt. A failed attempt releases its waiter and
allows a fresh stop. For foreground commands, the execution timeout and cancellation listener end
at process exit, before the brief wait for trailing output. The cached Windows host binary
is verified against its SHA-256 manifest and PE header in a user-only cache directory before use. On exit a task emits one
`background_task_end` event (reason `exited`, `stopped_by_model`, `stopped_by_user` or
`interrupted`); when the session is idle the event opens a turn in the same way a sub-agent
report does, and a running turn queues it for the turn's end. Running tasks stay in the
compaction summary and are ended when the service shuts down; a crashed service leaves entries
marked `interrupted`. The desktop shell shows a running count chip under the composer, opens a
**Tasks** panel (list, status, expandable log tail, stop) and raises a completion notice whose
title is the conversation's name and whose body says a background task finished. Notification
preferences (mode, task notices, sound) live on the separate **Notifications** settings page
(`notify`, `notify_tasks`, `notify_sound`). Closing the main window disposes any hidden notice
window and awaits service shutdown (with a force-exit deadline), so Electron and the local
service exit cleanly even after a notice was shown.

A completion notice does not mark its task consumed: only reading a finished task's output
explicitly, or a foreground hand-over, writes that latch (peeking at a still-running task's log
does not), and the latch is persisted, so a notice is delivered at most once even across a
restart. A task the person stopped never wakes the conversation again, and owes no notice. One
predicate `noticeOwed(record)` (in `src/tasks.ts`) defines what is owed: `status !== "running"`,
`notified === false`, `delivered !== true` and `stopReason !== "stopped_by_user"`. The panel's
badge, the bottom background-tasks status chip (`counts.undelivered`) and the notice pump all use
it; `unread` results are counted separately in `unread` and never read as an undelivered notice.
The panel also no longer duplicates the
tasks already drawn as cards in the unified background-work list. Notices are rate-limited per
conversation and a
failed delivery retries and then cools down; undelivered notices are kept on disk, so a restart
does not lose them. Session state carries `tasks { running, undelivered, confirming }`: right
after a turn ends `confirming` is set, and the panel says it is still confirming instead of
showing no task at all.

### Goals and their budget

A goal is an objective that outlives one turn, with caps on seconds, tokens and model requests
(`src/goal.ts`). Every model call the goal pays for counts against it: the main loop, reviews,
compaction summaries in every shape, session naming, memory extraction, and the sub-agents' own
usage. When a cap is reached the harness delivers one closing turn — tool definitions stay declared
with `tool_choice: "none"` and no tool is run, so the model can only say what was done, what was
not, and why it stopped, while the cached tools/system prefix still matches. Raising a cap
takes a person: `POST /api/sessions/:id/goal/budget` (the goal bar's budget editor) is the only way
to loosen one, the model's `goal` tool can only tighten, and an automatic continuation, a
scheduled run, a sub-agent or a background notice can never change it. Session state carries
`goalStop` — which cap stopped the last turn, and when — and it clears when the person changes the
budget or drops the goal.

### Provider resilience & context management

**Streaming reconnection.** If an SSE stream drops mid-response, the accumulated text and
tool-call argument fragments are kept across reconnections (`StreamState`), so a partial
`{"command":"..."` is not lost. On reconnect, replayed tail fragments are deduplicated, so
tool arguments assemble exactly once. `streamMaxRetries` (default 3) caps reconnect attempts;
a `retry` event is emitted for observability. If nothing was collected after all retries, the
last error is thrown.

**Retry waits.** A retry's wait is taken in one priority: a millisecond header
(`retry-after-ms`), then `Retry-After` seconds or an HTTP date, then a natural-language hint in the
error body, and only for a rate limit the rate-limit reset headers; a server-specified wait is
capped. `x-should-retry: false` vetoes the retry. Time spent waiting for the network is counted in
its own window and does not spend the retry budget; a timer that fires far past its delay (the
system slept) resets the window. Every adapter emits a `retry` event carrying the wait and its
source, and the conversation shows a line naming that source or "waiting for the network".

**Output limit.** A reply cut at the model's output limit is asked to continue from where it
stopped, keeping the text that arrived; when the cut happened while writing a tool call, the
unfinished call is dropped and the model is asked to send it again in full — a half-written call is
never run. Continuations are counted for the whole turn (not per tool round) and fail the turn
explicitly after three; each recovery is reported on the event stream and as a note saying which of
the two cases happened.

**Context compaction.** On a context-overflow API error, the harness compacts the transcript
and retries the model call (up to `compactionMaxAttempts`, default 2). Automatic compaction also
runs when a successful call reaches the configured share of the window: `auto_compact_threshold`
defaults to 85% and settings offer 80% / 85% / 90% / 95% as alternatives; only a whole number of
percent is a threshold, and anything else reads as the default. The check is also made before a
call once the session already holds a history long enough to fold (a first message on its own is
never folded before its first call). The isolated summary request, made when the summary cannot
share the main request's prefix, ends when the person stops the turn instead of running to its
timeout. Compaction keeps the
system message and the last `compactionKeepRecent` (default 12) items intact, serializes older
messages into one summary user message, and never splits an assistant tool-call from its tool
result. A `summarizer` hook may write a model summary (the controller supplies one); the
deterministic mechanical summary is the fallback, and `/compact` uses the transcript-level fold
with the same restoration rules. `compactionEnabled: false` turns overflow recovery off; the
automatic fold is governed by `auto_compact`.

When the context is within a lead of the automatic threshold (12% of the threshold, between 8K
and 60K tokens, capped at a quarter of the threshold), the agent writes the next fold's summary
in the background on the same shared prefix, instead of waiting until the threshold is crossed.
The answer is held, not applied: swapping it in early would rewrite the cached prefix. When the
fold becomes due it uses the held text only if the transcript prefix before its cut is unchanged,
the cut is still the plain `compactionKeepRecent` cut (not moved by the tail token budget or a
split turn), and the tail has not outgrown the retention budget; otherwise the fold writes its own
summary as before. The background call is a paid model call (counted in the session totals and
cost, with `fold_call` carrying `background: true`), is not started once the turn's cost, token or
goal budget is spent, is bounded to two failed attempts per cycle, and is cancelled on stop, reset
or close. While a fold runs the message area note and the bottom-left status both read
「正在压缩上下文」 and the fold text uses the body size; the `compaction_start` event carries the
start time so the status counts from when the fold began.

**Image input.** `ChatMessage.content` accepts OpenAI-style parts arrays, so the model can add
`{"type":"image_url","image_url":{"url":"data:... or http..."}}` to its transcript and see the
image on the next turn. The `read` tool attaches an image file the same way when the model takes
images, and says so in words when it does not. Image payloads are excluded from the
context-token estimate, and transcript validation rejects malformed image parts before they can
400 the API.

**Media budgets and degradation.** One shared media policy defines the inline image MIME
whitelist, the model capability gate, and the three limits in Settings → Models (`Attachments and
media`): `media_max_image_bytes`, `media_max_images_per_request`, and
`media_max_request_body_bytes`. An unsupported image type, a model that does not accept images,
or an image over the inline ceiling stays stored as a file and reaches the model as an ordinary
path reference with an enumerated degrade reason; nothing is hard-rejected at upload or silently
dropped when a message is sent. Every degradation is reported as a `media_degraded` event with
its reason and omitted count, and the page shows it on the attachment, in the conversation note,
or on the tool row.

Per-request image limiting runs on a copy of the request: over the cap, oldest images are dropped
until the request reaches `imageLowWater(cap)` — a quarter of the cap, at least two pictures and
never more than half — each becomes a fixed text placeholder marked `history_image_dropped`, and
earlier messages keep their bytes so the request prefix stays cache-stable. A prune rewrites an
old message and a provider's prefix cache ends at the first message that changed, so every prune
re-bills everything after the oldest picture it dropped; the deeper mark is what makes prunes
rarer (at the default cap of 12, once per ten new pictures instead of once per seven), where a
higher cap would not, since each prune would then re-bill a longer stretch. When a new tool
image crosses the transcript byte cap, the agent reserves the latest person's images and the
incoming payload first. It leaves history untouched if they cannot fit. Otherwise it retires old
images in one batch toward a 75% byte high-water mark and the count low-water mark. Before each model
round the agent also applies that same low-water
prune to the transcript itself, so the hysteresis persists: the first over-cap boundary emits one
`media_degraded` note (`images_per_request_exceeded`) with the omitted count, and later calls
append new images normally without repeating the notice until the next boundary. The page keeps
the original tool images and only the model-visible transcript carries placeholders; the note says
so. If the serialized request body exceeds the configured byte budget,
history images are dropped from oldest until it fits; if a provider still answers 413 or
`request_too_large`/payload-too-large, the harness removes the remaining history media and resends
once. The pictures in the person's latest message are never dropped by any of these: when they
alone do not fit the byte budget the request is refused with the reason, and a 413 on such a
request is not answered by resending without them. A name or path in a degrade notice is flattened
to one line with no control characters.

**Prompt caching.** Requests keep the system prompt, tool definitions and transcript as a stable
prefix; the stored transcript's status line is excluded from that prefix. Stable context that
changes rarely — the plan line, approved plan, project instructions and memory index — is stored
as durable marked user snapshots in the transcript: a section is appended only when its text
changes, and its latest snapshot supersedes earlier ones while earlier messages keep their exact
bytes, so unchanged context stays in the cached prefix instead of being re-sent every call. Before
each model round `requestMessages()` sends the transcript without framework status lines, then
appends **one** short live tail carrying the goal block, the freshly read environment block and the
current status line. Because that tail is rebuilt per call, a changing status line or environment
never moves an earlier message; the Agent passes `cacheTail` (the actual number of trailing
messages added, 0 or 1, plus an optional final note) and a stable per-conversation `cacheKey` to
the provider. Environment context is rebuilt before each model round, so files written by the
previous round's tools are reflected in the next request's environment (git status included) while
staying after the cache breakpoint. Anthropic Messages marks the last client tool, the system
block and the last stable history block with ephemeral `cache_control`, allowing at most four
breakpoints including caller-supplied marks. A wholly dynamic tail gets no conversation mark.

The root conversation persists a random identity in `cache-affinity.json`. Resume reuses it,
`resetTranscript` rotates it, and sub-agents inherit the root identity. A hash of the identity
provides a routing hint. Cache hit rates depend on the endpoint and workload.

- `sessionAffinity` applies to Chat Completions, Responses and Anthropic Messages. `auto` sends
  `x-opencode-session` only to HTTPS Go gateway URLs on `opencode.ai`. The
  provider name and ID do not authorize this header. `on` additionally sends `x-session-id` on
  other endpoints. `off` disables both headers.
- `promptCacheKey` controls the body field independently for API key and OAuth profiles. In `auto`,
  Responses sends `prompt_cache_key` to any endpoint. Chat sends it to the official OpenAI endpoint
  or hosts listed in `NEXON_PROMPT_CACHE_KEY_HOSTS` (comma-separated hostnames or `*.example.com`).
  `on` requests the field on both protocols and `off` disables it.
- If an endpoint explicitly rejects `prompt_cache_key` on Responses or `cache_control` on Messages,
  each affected request can retry once without the field before emitting output. Later calls on
  that provider instance omit the unsupported field only when the error explicitly reports an
  unknown/unrecognized field by its complete name. Invalid values or placement alone retry once
  for that request and do not disable caching. Messages checks tools, system and message blocks.
  Cache and media retries preserve earlier omissions in either order, including history images
  trimmed to meet the request budget. Responses treats `error: null` as absence of error.

The Chat Completions
wire strips internal fields (`line`, `native`, `nativeModel`) so identical conversations send
byte-identical bodies. Goal-budget wrap-up calls keep the tool definitions declared and send
`tool_choice: "none"` instead of an empty tool list, keeping the tools prefix cache-compatible.
Review and approval requests reuse the same cache key and transcript-prefix structure.

**The tool window.** A session declares its tools from a window: the definition array a request
carries stays byte-identical while the tool set is the one the window started with, so the request
prefix keeps its cache. A tool that disappears keeps its declaration slot and a call to it returns
a readable "currently unavailable" instead of an unknown-tool error. A tool that appears — one
`tool_search` loaded — has to be declared or the model could never call it, so it starts a new
window (one cache miss) and the conversation gets a line naming the tools that arrived; a changed
inline definition resets the window the same way, and a compaction starts a fresh one. The window's
id and whether the list is frozen are in session state. `tool_window_freeze` (Settings → Tools,
on by default) turns the freeze off and restores the old behaviour of sending the live list on
every call.

**Tool results as artifacts.** A result larger than the per-tool inline limit is written to
`<sessionDir>/artifacts/` and the transcript keeps a receipt — id, byte size, digest and path —
plus a bounded preview, so a huge output costs the context a few lines instead of everything.
Local Bash output over the inline limit streams to its `log/outputs` file while the command runs
(only a bounded head/tail preview stays in memory), then the artifact is copied from that file in
chunks; spill write failures or outputs over the artifact limit fall back to the bounded preview.
`GET /api/sessions/<id>/artifacts/<artifactId>?offset=&limit=` reads one piece by character
offset and answers with the next offset and whether more remains; the conversation's tool row can
open the file or read it on in place. When the folder refuses the write, the result degrades to a
head-and-tail preview and nothing is lost. `tool_inline_limit` (Settings → Tools) sets the limit
in bytes; empty means each tool's own default.

**Code mode results.** The `code` tool's program runs the file and search tools as plain functions
in a resident child process kept for the conversation (`CodeWorker` in `src/code-runner.ts`).
Independent reads and searches run together up to four at a time; writes and
edits run one at a time in call order and block later calls until they finish. Time spent in a
pre-tool hook or waiting for an approval pauses the program's wall clock rather than consuming its
timeout. Each sub-call that finishes successfully is recorded; when the program fails, times out or
is stopped, the result lists those completed sub-calls so the model does not run them again.
Inside a program the tools return working data rather than model-facing text: a read may return
the whole file up to 3 MiB / 100,000 lines and other sub-call results up to the program's bridge
budget before the usual artifact cut applies; `tools.<name>.safe(args)` resolves to
`{ ok, text, facts }` on both success and failure, so one failing call in a loop does not discard
the rest and the older throwing form stays available. Background `bash.json` returns `task_id`
and `status`. `task.json` lists this session's tasks, reads output or stops a task. A successful
lookup can return `failed` and a nonzero `exitCode`. `[code] done` reports only program completion,
`[subcalls]` reports each tool invocation and the task ID survives a later program error. Only the
model-facing summary omits `approval: "allowed"` and `truncated: false`. The program receives
success facts through `.safe()` and can resume work by ID without parsing the text receipt.
If a PostToolUse hook replaces a launch, list or stop result, `.json()` falls back to
`{ ok, text, facts }`; a started launch keeps `facts.backgroundTaskId` for cleanup.
`store(key, value, desc?)` and `load(key)` keep JSON-serializable values across `code` calls in the
same session (in memory, bounded per value and key count); a program's writes are committed when it
reports its own result, including when it throws, and discarded when it is stopped or times out.
The sandbox context itself also survives between runs: `state` is an in-memory object whose values
and closures persist across `code` calls in the conversation, while per-run logs, `inspect`
selections, tool definitions and timeouts start fresh each time. `resetState()` clears `state`'s
own enumerable properties (not `globalThis`); a timeout, abort, crash or idle recycle (10 minutes)
kills the worker and the next run starts with empty state and tells the model that it was cleared.
`state` is not rolled back when a conversation retracts or rewinds messages, like `store`. The
worker is closed when the conversation closes or its transcript is reset; sub-agents and scheduled
runs close their worker when the run ends.
A result larger than the inline cap is shortened by shape — long strings keep their ends with the
omitted count, arrays keep their first and last items, objects their first and last keys, and deep
nesting is folded — while the full value goes through the artifact path (receipt included) for
bounded reading; a result within the cap is unchanged. The tool row shows how many sub-calls were
already done. The system prompt carries a generated `tools:sdk` block (`src/code-sdk.ts`) listing
the tools `code` can call in lexicographic order with one-line descriptions and TypeScript-style
parameter/return signatures, so the model programs against the actual schema and the block stays
byte-stable across lazy loads. `tool_search` and program `search` append new signatures as a
`tool-sdk` context snapshot after all tool results. Each snapshot adds to earlier declarations
(it does not replace them), and partial MCP loads list flat `tools["mcp__..."]` signatures so a
server namespace is not redefined per batch. Compaction merges them into the rebuilt SDK. The
reviewer receives runtime snapshots in `<context_snapshot>` blocks, separate from `<user>` text.
In `code_only` the direct declarations stay stable for inner tools. Standard mode still declares
new direct tools immediately and records the resulting `tools` prefix change. `inspect(...values)` shows selected text/objects and
inner images (`images` array) explicitly; once a program calls `inspect`, only the inspected
images are attached to the outer result, while a program that never calls it keeps the automatic
attachment. `tools.<name>.json(args)` resolves the structured value a tool returns (for example a
computer batch's elements and tree) instead of its text. MCP tools are reachable both by their
flat name (`tools["mcp__server__tool"]`) and by namespace (`tools.server.tool`); the SDK collapses
them into one section per server so a large server does not repeat a full signature per tool.
Arguments may contain promises: they are awaited before the tool receives them, so a forgotten
`await` inside an argument does not send an empty object, while a cycle is reported instead of
hanging. A call to a name that does not exist reports the available tool names and the closest
matches. `await search(query)` inside a program runs the same loader as `tool_search`: the names it
returns are mounted for the rest of that run and stay loaded for the model afterwards. In the
main conversation (extended code tools on), a program also has `await agent(prompt, opts)` —
a foreground sub-agent whose report comes back as text through the normal `agent` path — and
`await llm(prompt, opts)` — one model call with no tools or history (`system` optional), counted
in the session's token and cost totals. Each code run may call `agent` at most 2 times and `llm`
at most 8; after a usage or rate-limit error, further helper calls in that run fail immediately.
Sub-agents do not get these helpers. `llm(prompt, { schema })` accepts a JSON Schema object:
the local validator (`src/json-schema.ts`) checks the schema up front, asks for a JSON value,
parses and validates the reply, and retries with the validation errors (`retries` 0–3, default
1) before throwing; the program receives the parsed value rather than text. The validator
supports `type`, `enum`, `const`, `properties`, `required`, `additionalProperties`, `items`,
`prefixItems`, `additionalItems`, `contains`, length/size/item/property bounds, `uniqueItems`
(canonical comparison of the whole array), numeric bounds/`multipleOf`, `allOf`/`anyOf`/`oneOf`/
`not` and local `$ref`/`$defs`; any other keyword (including `pattern`, `format`, `if`/`then`/
`else`, `propertyNames`) is refused at compile time rather than silently ignored, and dangling
refs are resolved before a model call. A code run allows at most 8 `llm()` calls and 16
provider attempts in total (schema retries included). The SDK preamble carries the usage rule as well:
`agent()` only when the person asks for parallel sub-agents or the task clearly needs several
independent workers, `llm()` to classify, extract, summarize or verify text the script already
has.
`tool_surface` (Settings → Tools, project-overridable) can be set to `code_only`: in the main
conversation with extended code tools available, only `code` and the interactive control tools
(`ask`, `present_plan`, `update_steps`, `render_widget`, `goal`, `agent`, `send_message`, `task`,
`skill_search`, `plugin`, `tool_search`, `review`, team and coordinator tools) are declared at top
level, and every operational tool is called inside a program as `tools.<name>`. A direct call to
a hidden operational tool is refused with that instruction. The main tool guidance itself states
the code-only routing (so the model does not try direct `fetch`/`websearch` calls and waste a
round), in addition to the note at the top of the SDK section. The SDK lists the callable inner set,
adds a routing note, refreshes after `tool_search` loads a tool, and keeps each tool compact (one
line description and one signature). Sub-agents, side questions and sessions with extended code
tools off keep the standard surface.

**Desktop control.** `src/computer.ts` and its resident helpers (`computer-helper.mjs` for
Windows, `computer-helper-linux.mjs` for X11) drive the visible desktop in batches with the same
approval, takeover and forbidden-action boundaries described on the tool. `move` accepts either
screenshot pixels or a relative `dx`/`dy` displacement; key chords share one alias normalizer
(`src/computer-keys.mjs`) for numpad/keypad/KP names, arrow names, page keys, minus/plus and
common spellings. On Windows, `activate` brings a visible window matched by title (or the last
target) to the foreground and reports `foregroundChanged`, and `tree` with `show_diff: true`
returns a line-level diff keyed by runtime id against the previous read of the same window,
falling back to the full tree on the first read, truncation, window or limit changes; other
platforms refuse both actions. A batch also returns a structured object (`width`, `height`,
`elements`, `tree`, `changed`, `activated`, …) for `code` programs, serialized as JSON across the
sandbox boundary so no host object enters the program's realm. Each successful batch keeps its
screenshot per conversation scope (last two frames); the next result attaches up to two earlier
frames ahead of the current screenshot, oldest first, skipping frames identical to the current or
each other, with an age label and the actions that produced each frame (`history` in the
structured object; the current picture stays last so transcript and compaction pruning drop older
history frames first). Clearing, retracting or closing a conversation drops its kept frames, stall
counter and recent-action log while leaving the element table, tree and snapshot numbers as they
were. When the same screen-changing action leaves the screen unchanged twice in a row
(`changed: false`, `invoke get_text` and read-only batches excluded) or the same failed
`element_id` is refused with `stale_target` twice in a row (identified by the action at the
helper's `ran` index, never by the whole batch and never when `ran` is missing), the result text
says `stalled` and tells the model to re-read the screen and change target or approach, and the
structured object carries `stalled` and `stallCount`; a visible change or any other intervening
batch clears the run. While a turn that used foreground
control waits on an approval, an `ask` question or an automatic plan review, the desktop HUD
shows a paused state (cool gray, "等待你的确认/回答/正在评审方案") and freezes its hide timer
until the last overlapping wait ends; a session with no foreground control never opens the HUD.
The overlay window spans every display (`desktopBounds` unions the DIP bounds), and the helper
reports the target window's rectangle with its `start` event (`target`, physical screen pixels):
`rectToDip` converts it through Electron's `screenToDipPoint` (falling back to the primary
display's ratio) into the overlay's own coordinates, and the overlay draws a breathing border
there with a small "Nexon" badge, grey while paused and amber on takeover. The border is removed
at each batch end (the HUD stays while the model thinks) and both hide when the turn ends; the
HUD stays centred on the primary display rather than the union. Content protection stays on.
Known limits: one overlay window spanning displays with different scale factors lays out DOM
pixels at the window's own DPI, so a target on a differently scaled display can misalign (per-
display windows would fix it); and the Windows helper still captures and injects in the primary
display's coordinate space (`GetSystemMetrics(SM_CXSCREEN/SM_CYSCREEN)`), so actions on
secondary displays are not yet supported.

**Per-app session grants.** The Windows helper reports the target application's identity — the
foreground window's executable path (fallback to the last target when nothing eligible is in
front) and the process start time, summarized as a key (`appIdentityKey`). A probe request
(`{ "target": true }`) returns it; a batch may carry `expectedAppKey`, which the helper checks at
batch start and again before every mutating action (or `tree` naming a window, up to an explicit
in-batch retarget), refusing with "the target application changed since it was approved" when it
does not match; coordinate actions also verify the window under every screen point they touch,
a plain `tree` verifies its selected target window, and `element_id` actions verify the owner of
the element table or tree runtime ids (`#N` and tree ids are tracked separately); Linux/X11 has
no identity and fails a keyed batch closed. The approval card summary includes the `windows` of
`tree` actions and the `launches` path/arguments, so a batch that retargets is readable before
approval. In the two modes that may show an approval card,
`src/agent.ts` probes the identity before gating a `computer` batch and always calls the gate:
a matching session grant for that exact key passes `sessionGranted` in the gate context, and the
controller accepts it only for the mode's ordinary `confirm` policy question after folder trust,
deny rules, always-ask tool policies and automatic review have had their say; risky batches and
batches that can switch apps (`computerBatchRetargets` is true for `launch`, `activate` and
`tree` with a `window`) never receive `sessionGranted` and never offer a scope. A missing or
changed key asks again. The approval card names the app (`app`) and, for a grantable batch,
offers "Allow for this session" (`session_scope`, sent as `outcome: "allow-scope"`): the
controller invokes the gate context's `allowScope` only after the post-approval policy recheck
passes, and never remembers a computer batch in the cross-session approval ledger. Grants live
only in the agent's memory, keyed by executable path + start time, dropped on dispose, on a new
process start for the same executable, and listed/cleared through `GET /api/computer/grants` and
`POST /api/computer/grants/clear` (the "会话应用授权" card on Settings → Computer lists every
active session's grants with the session identified). Risky batches (risky control names, line
breaks in typed text, close/quit/delete chords) and batches that retarget the desktop always ask
in `confirm` mode and never offer the session scope. In `autonomous` mode the same risky batches
ask (and unattended runs refuse them), while a batch that retargets the desktop without a risky
action follows the ordinary autonomous rule and runs; `full` asks nothing. A batch that launches,
activates or reads another window is still bound to the new target's identity by the helper
after the retarget, so its following actions cannot drift onto a different application.

**UIA patterns and background actions.** `src/computer-uia.cs` advertises and runs the patterns
that do not need foreground focus: `invoke`, `toggle`, `select`, `expand`, `collapse`,
`scroll_into_view` (ScrollItem), `set_range` (RangeValue with a numeric `value`), and `get_text`
(TextPattern, returned as `[ui-text]` in the batch result). `set_value` also falls back to
RangeValue for numeric controls. `background: true` is accepted only on `invoke`/`set_value`;
it skips the foreground-window identity check and pointer checks while keeping the element-owner
app check when a session app key (`expectedAppKey`) is present (without one, the normal
permission gate still decides), and unsupported controls or actions report an explicit error.
The element table and tree list only actions the control can actually run (read-only ranges do
not advertise `set_range`/`set_value`). Known limit: `focus` cannot run in the background
and is refused when `background: true`.

**What a summary keeps.** A compaction's summary carries the commands worth reusing and the dead
ends already ruled out as their own sections, with credential values redacted and images reduced
to file names, so what the fold dropped can still be copied out of the conversation. Framework
context snapshots and status lines are excluded from the summary input, from post-turn memory
extraction and from the source anchor chosen for ledger rows. When the model writes the summary, the request reuses the main request's prefix where it can; a provider
that refuses that shared-prefix shape gets the same summary request isolated and retried. The
compaction event says whether the prefix was reused, and `compact_model` (Settings → General)
picks the model that writes summaries; empty follows the conversation's model.

**What a turn is told.** Every turn carries the whole memory index and the team prompt block, so an
entry never depends on having been read earlier. Beside them the kernel keeps a baseline of what
was already delivered: it moves only once the block *and* the user message after it are both in the
transcript, so a model that never saw a change is told again on the next turn. Any compaction, a
retraction, a transcript reset, an adopted external edit and a fresh fork clear the baseline, and
every entry counts as new again. The baseline lives with the session record, so it survives a
restart. Session state carries `injection { added, total, full, addedEntries, entries }`, which the
Context panel shows as "N new since the last turn" — with "baseline reset" when the whole set
counts as new — and every entry one click away. Sending only the changes would need the change
block to be kept in the transcript; until it is, the request stays whole.

**Working-state ledger.** `working_ledger` (Settings → Memory) is off by default. When on, post-turn
memory extraction and manual memory writes append rows to `<scope>/ledger.jsonl` instead of
rewriting or deleting memory files; rows fall into four classes (`correction`, `constraint`,
`open-question`, `context-gap`), anchor their source message (session id, message index, excerpt)
and carry an idempotency operation id. Rows are never deleted: closing or superseding appends a
status event with a close reason, so `GET /api/memory/ledger` keeps the full history grouped by
status and `POST /api/memory/ledger/status` changes status; `DELETE /api/memory/:name` closes the
active row instead of erasing it. A pre-write review runs through `src/review.ts`; a denial keeps
the row out of the ledger, while a timeout or unavailable reviewer passes and writes a line to
`ledger-review.log`. A row's name is one line, and the credential check covers the name,
description, body and source excerpt. Active rows are replayed into the memory context block and the session's
injection surface (`state.ledger`, `state.injection`, and the Context panel) when the setting is on.
Memory entries also record `metadata.source` (`user` or `assistant`), an optional
`metadata.confirmed` boolean and an `metadata.anchor` (`sessionId`, `messageIndex`, `excerpt`) so
the memory tool's read output keeps the person's own words, their confirmation and the assistant's
inference apart. Extraction prompts give the day's date and ask for relative dates as absolute
`YYYY-MM-DD`, and each existing entry is listed with a bounded preview of its current body (400
characters per entry, 12,000 in total) so an update under the same name keeps still-true details;
extraction asks for a short `evidence` quote; after parsing, an entry that claims
`source: user` or `confirmed: true` without the quote or any shared word/CJK bigram in the person's
messages is downgraded to an unconfirmed `assistant` entry. A fact only a tool or the assistant
printed therefore never becomes the person's own statement.

### Branches, rewinds, worklines and background work

- **Branches and rewinds.** `src/branch-tree.ts` projects where a fork or side branch came from
  (`branch_origin` on session state and rows), stores an optional `branch_label` on the record
  through the existing patch path, and builds the read-only `GET /api/session-tree` projection
  (roots, forks, side branches, previews; cycles refused). `rewindPreview` and `rewind` take
  `scope: "conversation" | "files" | "both"` (legacy `mode: "retract"` maps to `both`); the preview
  always reports both the file changes and the removed-message impact, and the Checkpoints panel
  lets the person pick the scope before confirming. Conversation-only rewind checks no file list
  and touches no file.
- **Unified background work.** `src/background-work.ts` projects background tasks, team Workers
  and sub-agents into one list with a status priority (waiting, running, failed, interrupted,
  stopped, done, idle), a wait reason, a tool count where the source has one and an `unread` flag.
  One session has `GET /api/sessions/:id/background-work`, the whole service
  `GET /api/background-work`; the Tasks panel shows the unified rows plus their original lists.
  User stop (`POST /api/sessions/:id/background-work/stop`, and per-task/per-subagent stop) cancels
  every running item, suppresses its completion notice and keeps the stopped result unread until
  marked read (`POST .../background-work/read`), persisted through journal events.
- **Worklines (Spaces).** `src/workline.ts` keeps each Space under
  `<NEXON_HOME>/spaces/<id>/`: `space.json` (name, objective, projects, sessions), `context.md`
  with a `revision` metadata file whose writes require the expected revision, `context-archive/`
  for archived briefs, and `artifacts.json` for the deliverable Library. IDs reject traversal and
  Windows reserved names; writes are locked and atomic. `writeSpaceContext` accepts either full
  `content` or partial Markdown `sections` (`{ heading, content }` patches matched outside code
  fences; empty content deletes a section, unmatched headings append). `tidySpaceContext` /
  `spacesNeedingTidy` / `runSpaceTidyPass` enforce strict length reduction, soft-limit compliance
  (`12,000` chars), revision matching, and preservation of locked panel headings (`## 最新进展`,
  `## 推进建议`), archiving the prior brief (up to 10 snapshots) before replacing it. `/api/spaces`
  exposes create/update, context read/write (`PUT /api/spaces/:id/context`, 409 `revision-conflict`), tidy candidates
  (`GET /api/spaces/tidy-candidates`), checked tidy (`PUT /api/spaces/:id/context/tidy`), session
  membership and artifacts; the Spaces panel shows the brief's `最新进展` / `推进建议` sections
  above the full editor. The assistant conversation alone is offered the `space_*` tools
  (`src/tools/space.ts`): reads are always allowed, writes follow the permission mode, and a brief
  write requires the revision it read so a stale write returns the latest content instead of
  overwriting a person's edit. Other conversations and task sessions never see these tools.
- **Coordinator tasks.** `src/coordinator-tasks.ts` keeps dispatched tasks in
  `<NEXON_HOME>/tasks.json` (versioned store, atomic writes) with one independent session each.
  The assistant alone holds the `task_*` tools (`src/tools/coordinator.ts`): `task_create` requires
  an explicit project chosen by the person (absolute, trusted or scratch, not overlapping
  `NEXON_HOME`; `scratch: true` is allowed only for an explicitly requested temporary task),
  checks attachments (inside the project, no alternate data streams or credential shapes) and
  worktree availability before creating the session; the task session inherits the assistant's
  mode but never `full` (it starts in `confirm` when the assistant is in `full`), and task/space
  mutating tools are never remembered as standing approvals. `task_create` also accepts optional
  `model`/`provider_id`: without them the task inherits the assistant's current model/provider,
  and an explicit choice is validated against an enabled provider and its enabled models.
  `task_send` supports `queue` (next
  turn) or `steer` (current turn), `task_stop` keeps the task open, `task_cancel` closes it
  permanently, `task_take_over` closes it for the coordinator, and `task_summary` records the
  verified conclusion with deliverables and evidence apart. Only tasks whose turn is running take
  a slot (setting `task_slots`, default 20); waiting for approval or an answer, failed, stopped,
  done-awaiting-review and cancelled tasks take none, and extra tasks wait in dispatch order.
  Task sessions carry `task_id`, appear in their own sidebar "Dispatched tasks" group
  (`overview.dispatched`), and never hold the coordinator tools, so dispatch depth is 1. A
  finished round reports into the assistant conversation as a framed `task` message; a person's
  own turn in a finished task conversation does not rewrite the report. Deleting a task session
  closes its task and frees its slot; a corrupt or newer tasks.json stays read-only and never
  blocks service startup. `/api/tasks` exposes the list, one task, stop, cancel, take-over and
  send; task events append to `<NEXON_HOME>/tasks-events.jsonl`. The Tasks panel shows a
  "Dispatched tasks" area with each task's status, space, open-session, stop, cancel, continue and
  recorded conclusion. The assistant conversation also has "Start new segment"
  (`POST /api/assistant/new-segment`): before archiving the current assistant session (history
  stays on disk and searchable) and activating a fresh one, `src/assistant-backup.ts` snapshots
  `spaces/`, `tasks.json`, `tasks-events.jsonl` and `memory/global/` under
  `<NEXON_HOME>/assistant-backups/<id>/` (retaining up to 20 backups, skipping symlinks).
  The assistant's conversation is named by the page in the page's language wherever it is said —
  the sidebar entry, the title bar, a completion notice — whatever its record was written with,
  so a notice never calls it by an older or another language's name. It is not offered side
  questions: the service refuses them for the assistant's conversation, and the composer never
  shows the entry there.
  `GET /api/assistant/backups`, `POST /api/assistant/backups` and
  `POST /api/assistant/backups/restore` expose listing, manual backup and reversible restore
  (which snapshots current state as `pre-restore` first and refuses while the assistant or tasks
  are running). Coordinator tools use a layered per-turn budget: inspection reads (`space_list`,
  `space_get`, `space_context_read`) share the counted cap (default 6, midpoint reminder at 3),
  while coordination writes (`task_*`, `space_create`, `space_update`, `space_context_write`)
  remain free up to a runaway safety cap (default 24 total calls).
- **Assistant configuration (`nexon_config`).** The assistant conversation alone is offered
  `nexon_config` (`src/tools/nexon-config.ts`), a whitelisted action tool over the service's own
  HTTP API called through the hub's loopback address with its bearer token. Reads (`settings_get`,
  `mcp_list`, `plugins_list`, `providers_list`, `provider_templates`, `skills_list`,
  `personalization_get`) are allowed in every mode; writes (`settings_set`, `mcp_add`/`update`/
  `remove`, `plugin_enable`/`disable`/`remove`, `provider_save`/`set_key`/`clear_key`/`delete`/
  `default_model`/`probe`, `personalization_set`) follow the write rule. A provider key is only
  written by `provider_set_key` and never read back or echoed; approval cards, journals and
  traces show `***` for keys and MCP `env`/`headers` values.
- **New conversation page.** With no conversation open, the page hides the conversation header and
  shows a large brand mark over a composer that sits above the vertical centre (no slogan or
  principle cards). Between them sits a single-sentence greeting that scales like a headline
  (22–30 px) and follows the local time of day (early/morning/noon/afternoon/evening/night,
  `src/lib/greeting.ts`). Under the composer
a directory row shows the current scope: the remembered recent project (global `recent_project` in
`NEXON_HOME/settings.json`, delivered in the boot script so the first frame has it; an empty value
records the explicit choice of a temporary workspace) or a temporary workspace, with a picker for
recent projects, choosing a
  folder, or no project, and the full path at the right. The sidebar "New task" entry opens this
  blank page directly (no project picker popup); the desktop shell always launches on this blank
  page instead of restoring the previous conversation, while reopening a conversation from the
  sidebar still loads it. Sending the first message creates the conversation
  in that folder. A model picked in the blank-page composer is kept as a draft, applied to that
  new conversation via `api.config(id, "model", ...)`, and never writes the supplier default; only
  Settings → Models changes the default model for new conversations. When a conversation with a
  scrollable transcript takes over from the blank page or from a short conversation without one,
  the message scroller itself animates in from its bottom edge (`clip-path` + opacity, 320 ms,
  skipped under reduced motion); a swap between two already scrollable conversations does not
  replay it.
- **Code tool orchestration.** `src/code-runner.ts` runs sub-calls from a `code` program through
  the agent's own tool path (permission gate, approvals, hooks) with configurable parallel limit,
  exclusive write/bash sub-calls, structured facts (approval, truncation, background task, error
  code), bridge byte budget, approval-wait timer pause, and saved scripts under the project/user/
  skill `scripts/` roots gated by an allowlist and SHA-256. Images returned by inner file reads
  are collected from the inner tool messages, attached to the outer code result (subject to the
  same model-capability and transcript-budget rules as direct tool results), and published on the
  code tool event as `images` for the row's thumbnails. Optional capability suppression
  (`src/capability.ts`) and a tool input/result review port (`src/tool-review.ts`) are injected
  explicitly; both default to no change. `src/telemetry.ts` records turn spans and
  tool/compact/retry events only when a `TelemetryContext` is injected.

### Profiles, versioned storage, telemetry and evaluation

- **Named profiles.** `NEXON_PROFILE` or `--profile NAME` resolves the state folder to
  `<NEXON_HOME|~/.nexon>/profiles/<lowercase>` (`src/profile.ts`). Names are path-segment-safe
  (no separators, traversal, absolute paths, trailing dots, control characters or Windows device
  names such as `CON`/`NUL`/`COM1`); an invalid value fails with a clear error and never falls
  back to the default folder. The CLI applies the flag before any home access; the main
  subsystems resolve the same home. A daemon spawned from a background start receives the resolved
  `NEXON_HOME` without `NEXON_PROFILE`, so the profile is never applied twice.
- **Versioned storage.** `src/storage-format.ts` writes `schemaVersion` metadata, runs registered
  migrations with a `.v<from>.bak` backup of the original bytes, preserves corrupt files beside
  the store (`.corrupt.bak`) and marks them read-only so callers report the backup path and refuse
  to overwrite them. `info.json`, `settings.json`, `teams.json`, `schedules.json` and
  `automations.json` (envelope) use it, and a corrupt or future-version schedules/automations file
  is read-only: saving refuses rather than overwriting it. A failed write
  leaves the in-memory list unchanged (the candidate list is written before it is swapped in). Persisting a migration takes the same file lock as writers and reports a conflict instead
  of overwriting a concurrent update. `nexon doctor` and `/api/state` expose session storage
  diagnostics (corrupt, read-only records with their backup paths). Settings gain
  `DELETE /api/settings/override` to remove one key from a trusted folder's `.nexon/settings.json`,
  restoring inheritance; the settings page lists folder overrides with a restore action.
- **Retention.** `src/gc.ts` applies a shared retention policy (age, count and byte limits for
  sessions and trash) in dry-run or apply mode, never deleting pinned, busy or unreadable items.
- **Telemetry and eval.** `TelemetryContext` has no global state and ships no-op and in-memory
  collectors; spans link only through explicit parents, attributes are size-bounded and errors
  redacted, and any future upload projection requires opt-in plus the fixed counts/attribute
  allowlist. `src/eval-runner.ts` and `scripts/evals/run-eval.mjs` run paired scripted arms into a
  deterministic report and fail explicitly when an arm or reply is missing.

## Security

Nexon **has no sandbox**: bash runs with your permissions. Env filtering keeps
tokens out of command output by default, but that is hygiene, not a boundary. Run untrusted
tasks in a container/VM.

The page, the TUI, scheduled runs and the one-off CLI (`nexon "task"`) all go through the modes
above. The TUI refuses a folder that overlaps `NEXON_HOME` or is not trusted, re-checks stored rules
and tool policies after an approval, and only offers project commands from a trusted folder. An unattended run cannot ask a question, so both scheduled and one-off runs use
`scheduled_mode` (autonomous by default) and refuse anything that would need an approval. A
one-off run first passes a folder-trust gate: an untrusted folder is refused with exit code 3
unless `--trust` is passed or `y` is typed on a terminal.

During a scheduled or one-off run the project's `.nexon/` is treated as read-only. The folder is
pinned (SHA-256 per file, links refused) before the run starts and re-checked before every hook;
an add, remove or content change stops the whole run — the CLI exits 1, and a scheduled job is
disabled with the reason in `lastError`. The folder is also un-trusted and quarantined, so the next
CLI run (exit code 3) and the next scheduled run refuse it until the person trusts it again
(`--trust`, the terminal prompt, or the dialog shown when the desktop opens the isolated folder):
a tampered tree never becomes the next run's baseline. `NEXON_HOME` must not be inside the working directory (or contain it), because a
model could otherwise rewrite the trust and settings files; such a run is refused with exit code 3.
Nexon's own scratch folders (`$NEXON_HOME/workspaces/...`) are the one exception to the "home
contains the workdir" half of that rule: they live under `NEXON_HOME` by construction, hold nothing
of the person's, and run without a trust prompt (project-level hooks, MCP servers and memory there
stay untrusted). A scratch folder that itself contains `NEXON_HOME` is still refused.

API keys live in `~/.nexon/credentials.json`, which Nexon restricts to the current account,
SYSTEM and Administrators when writing. Reads rely on the restrictions applied at write time and
never start PowerShell or inspect Windows ACLs, so opening a conversation is a plain file read.
POSIX reads still refuse a symlink, wrong owner, or too-open credential file/directory (0600 file
inside a 0700 directory); Windows relies on the DACL applied on write. `src/providers/store.ts`
serializes credential read-modify-write behind a private file lock and writes atomically without
truncating the target. `web.json` records a per-start token
alongside pid/started (old records without the token are still matched by pid), so a reused pid
is not mistaken for the same daemon; `/api/ping` reports the same token and an outdated daemon is
signalled only after the token still matches. A page session never sees a key, and a model test or a
connection test reports a status or a reason with the key removed.

## Packaging constraints

- `electron-builder.yml` lists `files` as a per-file whitelist; any new module the shell loads at
  startup must be added there or the packaged app fails before its window appears.
- `desktop/package.json` must be packaged (it carries the shell's CommonJS marker).
- `npmRebuild` is off: `node-pty` ships a prebuilt binary for Electron's ABI. After an Electron
  upgrade that changes the ABI, run `npm run rebuild:electron` (needs the MSVC Spectre-mitigated
  libraries).
- `node scripts/release-check.cjs <unpacked-dir>` verifies the ASAR contents, startup chain,
  licence notice and exe version before a build is published.
