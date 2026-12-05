# Nexon

A minimal agent harness in TypeScript — a faithful reimplementation of the **core** of
[microsoft/FreeHand](https://github.com/microsoft/FreeHand), the "Bitter Lesson" harness that
leaves the decisions to the model.

> Nexon is an independent reimplementation of the harness *idea*, not a port of Microsoft's
> code. It reuses no FreeHand source; it reproduces the design: ~200-word descriptive prompt,
> one `bash` tool, model-managed context, a per-turn status meter.

## The idea (from Freehand)

Mainstream harnesses build in strategy rules, dozens of tools, fixed timeouts and automatic
compaction. Freehand argues that for frontier models these become a cage. Its rule:

> give the model a shell, its own memory, and a meter, and let it decide everything else.

Nexon keeps exactly that:

| Decision | Nexon |
|---|---|
| How to approach the task | purely descriptive runtime prompt, **no rules** |
| What tools to use | **one** `bash` tool, from which the model builds what it needs |
| How long a command runs | the model sets `timeout_s` per call |
| What stays in context | the model edits `transcript.json` itself; harness adopts the edit |

## What was ported

- `src/prompt.ts` — the ~200-word model-facing description + the single `bash` tool spec.
- `src/agent.ts` — the one ReAct loop: call model → execute tool calls → append results →
  adopt any transcript edit → append status line → repeat until the model replies without a tool.
  Also `send()` for interactive sessions, `interrupt()`, and mid-turn `steer()`.
- `src/transcript.ts` — model-editable context file; harness writes it every turn, adopts the
  model's version if it changed on disk (invalid edits are ignored).
- `src/bash.ts` — real bash execution in its own process group with a hard timeout, environment
  filtering (drops `*KEY*`/`*SECRET*`/`*TOKEN*` by default) and middle-truncation of long output.
- `src/provider.ts` — OpenAI-compatible Chat Completions provider (streaming SSE + JSON fallback),
  which is how Nexon talks to any existing OpenAI-compatible model endpoint.
- `src/config.ts` / `src/meter.ts` logic — config loading, cost estimate and the one-line status
  (turn, context, tokens, cost, elapsed) appended after every turn.
- `src/session.ts` / `src/controller.ts` — **new**: an interactive session store (list, title, pin,
  archive, trash, per-folder trust) and a controller that turns one agent turn into the page's event stream.
- `src/server.ts` / `src/web.ts` — **new**: the local page's server (HTTP + SSE) and the
  `nexon web` command, speaking the same API the FreeHand page expects.
- `src/terminal.ts` / `src/pty.ts` — **new**: the terminal panel's shell; a real pty (`node-pty`,
  resize, ANSI) when the platform offers one, the pipe shell otherwise.
- `src/policy.ts` — **new**: the permission-mode classifier and the approval verdicts.
- `src/skills.ts` / `src/hooks.ts` / `src/commands.ts` — **new**: skills (read from `~/.nexon/skills`,
  then `~/.agents/skills`, then the project), hooks around tool calls, and `/name` user commands.
- `src/mcp.ts` — **new**: MCP clients (stdio and streamable HTTP), tool listing and calls; the tools
  join the agent's tool table and answer to the same permission modes.
- `src/git.ts` — **new**: the Git panel's writes (stage, unstage, discard, commit, branch, checkout,
  stash, pull, push, worktrees, per-file diff, `gh pr create`).
- `src/snapshots.ts` — **new**: shadow-git checkpoints of the working folder for rewind; the user's own
  repository is never touched.
- `src/attachments.ts` / `src/search.ts` / `src/suggestions.ts` — **new**: files and images in messages,
  full-text search across sessions, next-question suggestions.
- `src/trace.ts` / `src/providers/*` — **new**: per-call trace (redacted), model discovery,
  an Anthropic Messages adapter and a stream→JSON transport fallback.
- `src/stats.ts` / `src/doctor.ts` / `src/gc.ts` / `src/update.ts` / `src/tui.ts` — **new**: the
  `stats`, `doctor`, `gc`, `update` commands and an interactive terminal UI.
- `desktop/renderer/` — **new**: the React + beUI page (conversation, composer, panels, settings, six languages).
- `design.md` — **new**: the visual system (tokens, typography, motion, components, pages, QA, governance).

## Desktop app

`desktop/` is an Electron window around `nexon web`. The page is a **React + beUI** application
(`desktop/renderer/`) built with Vite and Tailwind: beUI's `prompt-input`, `message`,
`tool-result`, `tool-approval` and `code-block` compose the conversation; the shell, notices and
recovery stay Electron. The old FreeHand page is replaced; the service's HTTP/SSE contract is
unchanged. The window draws **its own title bar** (menus, drag region, minimize/maximize/close) on
Windows and Linux; macOS keeps its native traffic lights and menu bar (`titleBarStyle: hiddenInset`).

The theme is a warm-paper notebook: paper `#fbfaf5`, ink `#23262d`, a highlighter swipe
`#ffe24a`, and the pen colours of the sketchbook for states. The Nexon mark is one ink stroke;
the opening animation draws it and the name. Dark mode is the same system inverted. The full
visual system — tokens, type scale, motion, component specs, page specs, QA checklist — is in
[`design.md`](design.md).

```bash
npm run setup
npm run build
npm run desktop          # Electron window around nexon web
npm run desktop:smoke    # headless check: loads the page, prints one JSON line
```

The app asks `nexon web --background` for the local service: it reuses a healthy daemon or starts
one, and on quit it stops only the daemon it started (a `nexon web` service you started yourself
keeps running). Sessions live in `~/.nexon`
(`NEXON_HOME`), one folder each, and the same folders work with `nexon --session DIR --resume`.

`NEXON_HOME` must be on a volume where an explicit Windows ACL can be applied (NTFS or ReFS, not a
FAT/exFAT stick or a network share that ignores `icacls`): `web.json` carries the service token and
Nexon refuses to start the service when that file cannot be restricted to the current account.

The page's chat path is implemented end to end: create/open a session, send, stream text, tool
cards, stop, steering and queued messages (Ctrl+Enter), title, pin, archive, delete, export, the
context meter in the composer, file changes, a file panel with text/image/CSV preview and download,
a Git panel with writes (stage, unstage, discard, commit, branch, stash, pull, push, worktrees, PR),
a pty terminal, an activity panel, MCP status, per-call trace, rewind
checkpoints, session search, attachments and next-question suggestions.

The sidebar has three parts: the entries on top (new conversation, scheduled tasks, open folder),
one flat list of every conversation — newest first, each row showing its title, the project it
belongs to and how long ago it ran, with pin/archive/delete on right-click and a delete button on
hover — and settings at the bottom. Opening a folder starts a conversation in it. Settings has
seven pages: General, Appearance, Shortcuts, Models & providers, Memory (per project), Tools and
Data. A provider profile carries an **API format** — Anthropic Messages (`/v1/messages`), Chat
Completions (`/chat/completions`) or Responses (`/responses`) — and that format is what the request
path speaks.

Keyboard: Ctrl/Cmd+N new conversation, Ctrl/Cmd+, settings, Ctrl/Cmd+K command palette,
Ctrl/Cmd+B sidebar, Ctrl/Cmd+O open folder, Ctrl/Cmd+Enter queue the message, Alt+1..9 panels.

The endpoint and the key variable are deployment configuration: they come from
`$NEXON_HOME/config.json` (`~/.nexon/config.json` by default) and the page shows them read-only, so
a page session cannot point the service's key at another host. The model name can be changed from
Settings and applies to new sessions. The same file carries the rest of the harness configuration;
`contextWindow` is what the composer's context meter divides by, and with it unset the meter stays
hidden.

### Languages

Settings → Language offers **English, 简体中文, 日本語, 한국어, Français, Español**, plus
**Follow system** (the default). The choice is saved under `NEXON_HOME`; every string of the
page and of the beUI components is translated, and an unknown language falls back to English.

### Permission modes

The composer's mode menu decides what happens before a bash command runs:

| Mode | Reads inside the folder | Reads outside the folder | Changes inside the folder | Changes outside the folder |
|---|---|---|---|---|
| Plan | allowed | asks first | refused, with a note | refused |
| Confirm changes (default) | allowed | asks first | asks first | asks first |
| Autonomous | allowed | asks first | runs on its own | asks first |
| Full access | allowed | runs on its own | runs on its own | runs on its own |

Three rules sit on top of the table. A command that reads a credential file (`credentials.json`,
`.env`, `id_rsa`, `*.pem`, `*.key`, …) is refused in **every** mode: a key that reaches the model
can be echoed into a URL on the next call. The built-in `fetch` and `websearch` tools ask for
approval in Plan and Confirm, because a URL can carry data out. A read that returns more than its
text names — a glob (`cat .e*`), a recursive search (`grep -rn`, `rg` over a folder), a history
dump (`git show`, `git log -p`) or `printenv` — asks as well, because what it read cannot be judged
from the command. The credential and broad-read rules are judged on the command text: a path a
glob or a variable builds at run time is not recognised, and `Full access` does not ask.

A scheduled run has nobody at the screen to answer a card: it runs under the same hooks and an
unattended mode (`scheduled_mode` in `~/.nexon/settings.json`, `autonomous` by default) that
refuses whatever would need an approval. The one-off CLI (`nexon "task"`) uses the same mode and
the same folder-trust gate: in a folder nobody has trusted it refuses to run (exit code 3) until
`--trust` is passed or a `y` is typed on a terminal.

An approval is a card in the conversation: allow once, or deny. While it waits, stopping the
turn cancels the command. The classifier is deliberately conservative — anything it does not
recognise as read-only counts as a change. MCP tools answer to the same modes, and a
`PreToolUse` hook that fails or times out blocks the call. A folder nobody has trusted yet runs
no commands at all until the person trusts it (`~/.nexon/trusted.json`): the agent's tools are
refused, and the configuration that came *with* the repository stays inert — a project-level
`.nexon/mcp.json` does not start (and cannot replace or disable a server from your own
`~/.nexon/mcp.json`), and a project-level `.nexon/hooks.json` is listed but never executed. A
project MCP server also never sees the parent environment: it gets the SDK's safe defaults plus
the literal values in its own config, and `$VAR` references are refused there. Trusting the
folder starts its servers and hands them to the sessions that are already open. Like FreeHand,
Nexon has no sandbox: these modes are a guardrail against accidents, not a security boundary;
run untrusted work in a container.

### Skills, hooks and commands

- **Skills** are read from `~/.nexon/skills`, then `~/.agents/skills`, then `<project>/.nexon/skills`
  and `<project>/.agents/skills`; the first one wins when names collide. The system prompt lists
  each skill's name, description and path — the model reads the file with `bash` when it needs it.
- **Hooks** (`~/.nexon/hooks.json`, `<project>/.nexon/hooks.json`) run on `SessionStart` (once,
  before the session's first turn), `PreToolUse`, `PostToolUse` and `TurnEnd` (after every turn);
  the payload arrives as JSON on stdin. A `PreToolUse` hook that exits non-zero, times out, fails
  to start or floods its output blocks the command. Project hooks only run in a trusted folder.
- **Commands** (`~/.nexon/commands/<name>.md`, `<project>/.nexon/commands/<name>.md`) appear in the
  composer's `/` menu; `$ARGUMENTS` and `$1..$9` expand into the prompt.

## Compared with FreeHand

The kernel idea is at parity: one loop, one `bash` tool, model-managed context, the status meter,
streaming, interrupt, steer/queue, resume and the stall guard. What remains:

| Area | FreeHand | Nexon now |
|---|---|---|
| Providers & sign-in | ChatGPT/Copilot OAuth, OpenAI, Anthropic, gateway, model discovery, reasoning effort | OpenAI-compatible Chat Completions + Anthropic Messages adapter, model discovery, reasoning effort, stream→JSON fallback; no OAuth sign-in |
| MCP | stdio/HTTP servers, tool listing, calls, background daemon | stdio + streamable HTTP, tool listing, calls, status; no background daemon |
| Context compaction | model-written summary with an animation | model-written summary (mechanical fallback), compaction event |
| Undo / rewind / branch | git snapshots, per-message rewind, branches | shadow-git checkpoints + rewind; no session branches |
| Call trace & transport fallback | per-call trace UI, provider fallback | redacted per-call trace, stream→JSON fallback |
| Suggestions | next-question suggestions | next-question suggestions (off by default) |
| Skills, hooks, user commands | project skills, hooks, slash commands | skills, hooks, `/name` commands |
| Workbench terminals | pty terminals | pty (`node-pty`) with resize and ANSI |
| Workbench Git | stage, commit, push, PR, stash, worktrees | stage, unstage, discard, commit, branch, checkout, stash, pull, push, worktrees, PR via `gh` |
| Workbench panels | tasks/inbox, health diagnostics, CSV viewer | files, Git, terminal, context, activity, MCP, trace, checkpoints |
| Files | previews, downloads, thumbnails, images | text/image/CSV preview, download |
| Attachments | images and files in messages | images and files in messages |
| Sessions | project grouping, pin/archive, full-text search | project grouping, pin/archive/trash, full-text search |
| Languages | six languages | six languages, default follows the system |
| Packaging | signed installers, auto-update | electron-builder config (unsigned), `electron-updater` wiring without a feed |
| CLI surface | interactive TUI, `stats`, `doctor`, `gc`, `update` | one-shot task, `web`, `stats`, `doctor`, `gc`, `update`, interactive TUI |
| Trust | per-folder trust prompt | per-folder trust prompt |

## Install & run

```bash
npm install
npm --prefix desktop/renderer install   # the React page's dependencies
npm run build                           # compile TS -> dist/ and the page -> desktop/renderer/dist
npx tsx src/cli.ts --help
npx tsx src/cli.ts "create a file hello.txt containing hello" --session ./demo-session
```

`npm run setup` does both installs in one step.

Configuration is JSON (see `--help`); the API key is **never** stored in config — it is read
from the env var named by `apiKeyEnv`.

```json
{
  "model": "auto/hy4flash-free",
  "apiBase": "https://cpa.geluman.cn/magpie/v1",
  "apiKeyEnv": "HERMES_MAGPIE_API_KEY",
  "workdir": "/tmp",
  "contextWindow": 983040,
  "maxTurns": 30,
  "pricing": { "input": 0, "output": 0 }
}
```

## Tests

```bash
npm test                  # every test file, including the real-model integration
npm run test:unit         # kernel unit tests, mock provider, no network
npm run test:server       # the page's HTTP/SSE path with a scripted model
npm run test:integration  # real model via the configured endpoint
npx tsx --test tests/skills.test.ts tests/mcp.test.ts tests/git.test.ts tests/snapshots.test.ts \
  tests/pty.test.ts tests/attachments.test.ts tests/search.test.ts tests/cli-extras.test.ts \
  tests/tui.test.ts tests/provider-extra.test.ts tests/tool-arguments.test.ts tests/wiring.test.ts \
  tests/panel-strings.test.ts   # the feature modules
```

- **Unit tests** cover the prompt/tool shape, env filtering, truncation, cost, status line,
  real bash execution (incl. `nohup` background jobs surviving), transcript-edit validation,
  the full loop (tool call → result → finish, max-turns cap, model-managed context edit),
  empty-reply detection, session resume/non-destructive reuse, and the stall guard.
- **Feature tests** cover skills precedence and parsing, hooks (blocking, timeouts, payloads,
  the project-scope trust gate, bounded output), user commands, MCP (stdio and streamable HTTP,
  failure isolation, timeouts, the trust gate and the child environment), tool-argument
  passthrough on every provider path, Git writes and their input validation (literal pathspecs,
  inherited `GIT_*` isolation, credential redaction), snapshot rewind, the pty terminal,
  attachments, session search, suggestions, the trace redaction, the provider adapters and
  fallback, the CLI commands and the TUI.
- **Server tests** cover the page's protocol, the approval flow, the permission modes and the
  per-folder trust gate.
- **Integration test** runs the real loop against the configured model: it asks the model to
  create a file via `bash`, then asserts the file exists with the exact content.

## CLI

```bash
nexon "create a file hello.txt containing hello" --session ./demo-session   # one-shot task
nexon web --background                                                     # the page's service
nexon stats [--json]        # sessions, turns, tokens, cost per project
nexon doctor [--network]    # config, key variable, git, disk, endpoint
nexon gc [--older-than N] [--apply]   # dry-run by default; --apply deletes
nexon update [--offline]    # reports; never installs
nexon                       # interactive TUI when the terminal allows it
```

## Packaging

```bash
npm run pack:dir     # unpacked build in release/win-unpacked
npm run dist:win     # NSIS + zip (unsigned unless CSC_LINK/CSC_KEY_PASSWORD are set)
npm run dist:mac     # dmg + zip
npm run dist:linux   # AppImage + deb
```

The packager does not rebuild `node-pty` from source (`npmRebuild: false`): its prebuilt binary
already loads under Electron's ABI. After an Electron upgrade that changes the ABI, run
`npm run rebuild:electron` (needs the MSVC Spectre-mitigated libraries). Auto-update is wired
through `electron-updater` and only checks when a `publish` feed is configured in
`electron-builder.yml`.

## Robustness (added after real-model testing)

A model can finish the work and then spiral into read-only self-inspection
(`sed`/`grep`/`cat`/`ls`/`wc` on its own output) without ever giving the final no-tool reply.
Nexon detects this and wraps up cleanly instead of hanging until `max_turns`:

- A turn is **no-progress** only if every command signature was already seen this session,
  the model did not shrink its transcript, **and** the workspace (session dir excluded) did
  not change. Novelty + workspace change, not mere read-only-ness — so reading 20 different
  files is progress, repeating `cat out.html` five times is not.
- After `stallThreshold` (default 3) no-progress turns the harness injects a one-time nudge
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
offender's process group, and hard-bounded truncated output.

## Sub-agents (task tool, FreeHand-consistent)

FreeHand has one tool, and so does Nexon. Instead of a second first-class `task` tool (which
would bake a summarisation policy into the harness and create a second copy of every failure
mode), a model can spawn a fresh-context Nexon sub-agent **through bash**:

```bash
"$NEXON_SELF" --task-file SUBTASK.md --session sub/s1 --workdir "$PWD" --quiet
cat sub/s1/log/result.md
```

`NEXON_SELF` (the CLI path) and `NEXON_DEPTH` are injected into every tool call's env; depth is
capped by `recursionMaxDepth` (default 2). This keeps the one-loop, one-tool philosophy intact
while giving the model the context-isolation benefit of a task tool.

## Provider resilience & context management

**Streaming reconnection.** If an SSE stream drops mid-response, the accumulated text and
tool-call argument fragments are kept across reconnections (`StreamState`), so a partial
`{"command":"..."` is not lost. On reconnect, replayed tail fragments are deduplicated, so
tool arguments assemble exactly once. `streamMaxRetries` (default 3) caps reconnect attempts;
a `retry` event is emitted for observability. If nothing was collected after all retries, the
last error is thrown.

**Context compaction.** On a context-overflow API error, the harness compacts the transcript
and retries the model call (up to `compactionMaxAttempts`, default 2). Compaction keeps the
system message and the last `compactionKeepRecent` (default 12) items intact, serializes older
messages into one summary user message, and never splits an assistant tool-call from its tool
result. It is deterministic (no extra API call); a `summarizer` hook is available to plug in an
LLM-written summary later. `compactionEnabled: false` turns it off.

**Image input.** `ChatMessage.content` accepts OpenAI-style parts arrays, so the model can add
`{"type":"image_url","image_url":{"url":"data:... or http..."}}` to its transcript and see the
image on the next turn. Image payloads are excluded from the context-token estimate, and
transcript validation rejects malformed image parts before they can 400 the API.

## Security

Like Freehand, Nexon **has no sandbox**: bash runs with your permissions. Env filtering keeps
tokens out of command output by default, but that is hygiene, not a boundary. Run untrusted
tasks in a container/VM.

The page, the TUI, scheduled runs and the one-off CLI (`nexon "task"`) all go through the modes
above. An unattended run cannot ask a question, so both scheduled and one-off runs use
`scheduled_mode` (autonomous by default) and refuse anything that would need an approval. A
one-off run first passes a folder-trust gate: an untrusted folder is refused with exit code 3
unless `--trust` is passed or `y` is typed on a terminal.

During a scheduled or one-off run the project's `.nexon/` is treated as read-only. The folder is
pinned (SHA-256 per file, links refused) before the run starts and re-checked before every hook;
an add, remove or content change stops the whole run — the CLI exits 1, and a scheduled job is
disabled with the reason in `lastError`. The folder is also un-trusted and quarantined, so the next
CLI run (exit code 3) and the next scheduled run refuse it until the person trusts it again
(`--trust`, the terminal prompt, or the desktop banner): a tampered tree never becomes the next
run's baseline. `NEXON_HOME` must not be inside the working directory (or contain it), because a
model could otherwise rewrite the trust and settings files; such a run is refused with exit code 3.
Nexon's own scratch folders (`$NEXON_HOME/workspaces/...`) are the one exception to the "home
contains the workdir" half of that rule: they live under `NEXON_HOME` by construction, hold nothing
of the person's, and run without a trust prompt (project-level hooks, MCP servers and memory there
stay untrusted). A scratch folder that itself contains `NEXON_HOME` is still refused.

## License

MIT. Independent reimplementation; not affiliated with Microsoft.
