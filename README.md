# Nexon

A minimal agent harness in TypeScript, with a desktop app around it. One loop, a small fixed set
of tools, and a model that decides how to go about the task: Nexon gives the model a shell, file
tools, its own context and a status line, and leaves the rest to it.

What it keeps is a short descriptive prompt and a context the model manages itself; what it adds is
a workbench for the person at the keyboard: conversations grouped by project, providers and models
picked in the composer, permission modes that stop before anything runs, and a record of what each
turn changed.

## The idea

Mainstream harnesses build in strategy rules, dozens of tools, fixed timeouts and automatic
compaction. For a frontier model these become a cage. Nexon's rule:

> give the model a shell, a few sharp tools, its own memory, and a meter, and let it decide
> everything else.

| Decision | Nexon |
|---|---|
| How to approach the task | a purely descriptive prompt, **no rules** |
| What tools to use | a small fixed set: `bash`, `read`, `write`, `edit`, `grep`, `find`, `fetch`, `websearch`, and `browser` (the desktop app's own browser) |
| How long a command runs | the model sets `timeout_s` per call |
| What stays in context | the model edits `transcript.json` itself; the harness adopts the edit |
| When the context is too long | the provider's error, then a deterministic compaction and a retry |

The kernel stays small on purpose. What Nexon adds is chosen one piece at a time, and each piece
is something the model could not do for itself: being stopped, being told why a request was
refused, reading a project's `AGENTS.md`, or handing a sub-task to a fresh context.

## The kernel

- `src/prompt.ts` — the short model-facing description and the tool specs.
- `src/tools/` — the built-in tools next to `bash`: `read` (text and images), `write`, `edit`
  (exact replacements, each old text unique in the file), `grep` and `find` (both honour
  `.gitignore`; outside a repository they walk the tree and say so), plus `fetch` and
  `websearch`. Every path is resolved inside the working
  directory; `..`, absolute paths and links that leave the folder are refused. `browser` drives
  the desktop app's own browser through a loopback bridge; a standalone service has none.
- `src/agent.ts` — the one ReAct loop: call model → run tool calls → append results → adopt any
  transcript edit → append the status line → repeat until the model replies without a tool. Also
  `send()` for interactive sessions, `interrupt()`, and mid-turn `steer()`.
- `src/transcript.ts` — the model-editable context file; the harness writes it every turn and
  adopts the model's version if it changed on disk. Invalid edits are ignored.
- `src/bash.ts` — real bash execution in its own process group with a hard timeout, environment
  filtering (drops `*KEY*`/`*SECRET*`/`*TOKEN*` by default) and middle-truncation of long output.
- `src/provider.ts` and `src/providers/` — OpenAI-compatible Chat Completions, the Responses API
  and Anthropic Messages; provider profiles with their keys in a separate, access-restricted file;
  model discovery; a per-call trace with secrets redacted.
- `src/compact.ts` — compaction after a context-overflow error, keeping the system message and the
  most recent items intact. The model may write the summary; a deterministic one is the fallback.
- `src/instructions.ts` — the project's `AGENTS.md` or `CLAUDE.md`, named in the prompt as the
  project's conventions. They rank below the person's request and below the permission rules, and
  are read only in a folder the person has trusted.
- `src/session.ts` / `src/controller.ts` — conversations (list, title, pin, archive, trash,
  per-folder trust) and the controller that turns one agent turn into the page's event stream.
- `src/snapshots.ts` — shadow-git checkpoints of the working folder for rewind. The person's own
  repository is never touched, and a folder without Git gets its changes read against them too.

## Desktop app

`desktop/` is an Electron window around `nexon web`. The page is a **React + beUI** application
(`desktop/renderer/`) built with Vite and Tailwind: the conversation, the composer, the panels and
the settings are built from beUI's agent components. The window draws **its own title bar** on
Windows and Linux; macOS keeps its native traffic lights and menu bar (`titleBarStyle: hiddenInset`).

```bash
npm run setup
npm run build
npm run desktop          # Electron window around nexon web
npm run desktop:smoke    # headless check: loads the page, prints one JSON line
```

The app asks `nexon web --background` for the local service: it reuses a healthy daemon or starts
one, and on quit it stops only the daemon it started (a `nexon web` service you started yourself
keeps running). Sessions live in `~/.nexon` (`NEXON_HOME`), one folder each, and the same folders
work with `nexon --session DIR --resume`.

`NEXON_HOME` must be on a volume where an explicit Windows ACL can be applied (NTFS or ReFS, not a
FAT/exFAT stick or a network share that ignores `icacls`): `web.json` carries the service token and
Nexon refuses to start the service when that file cannot be restricted to the current account.

### The theme

The theme is a warm-paper notebook: paper `#fbfaf5`, ink `#23262d`, a highlighter swipe `#ffe24a`,
and the pen colours of the sketchbook for states. Dark mode is the same system inverted. The saved
theme reaches the page before its first frame, so the startup screen never shows one theme and
then switches to another. The full visual system — tokens, type scale, motion, component specs,
page specs, QA checklist — is in [`design.md`](design.md).

### Conversations

The sidebar groups conversations by project. Pointing at a project's row shows a **+** that starts
a conversation in it, and its **⋯** menu offers the same and removes the project from the sidebar
without touching its folder. Pointing at a conversation shows a pin in front of its name; a pinned
conversation moves to the front of its project, and a project with a pinned conversation moves to
the front of the sidebar. Each conversation's menu has open, pin, rename, export as Markdown,
archive and delete; delete asks for a second click within three seconds and moves the conversation
to the trash rather than erasing it.

Text can be selected in the conversation and the terminal, where there is something to copy, and
nowhere else.

### The composer

Under the input sit the permission mode, the model and the context meter.

- **Model** opens a panel above the input with the providers that are set up, a search box over
  their models, and the reasoning effort as a track. A model picked there is what new
  conversations start with; the open conversation follows when the model belongs to its own
  provider. The effort can be left to the model's default or set to one of minimal, low, medium,
  high, xhigh or max — not every model has the last two, and one that does not refuses the request.
- **`/`** opens a panel with Nexon's own commands (`/init` writes an `AGENTS.md` for the project,
  `/compact` has the model summarize and shorten its context), the person's commands, and the
  skills the agent knows, narrowed by what is typed. Enter or Tab puts the choice into the prompt.
- **Permission mode** decides what happens before a command runs (below). Turning on *Full access*
  asks first: it is the one mode that stops asking, and it is shown in the warning colour.
- **Ctrl/Cmd+Enter** queues a message for the turn that is running.

Every turn that changed files ends with a change card: each file opens to a line-by-line diff. In
a Git repository the card lists what differs from the last commit; in a folder without Git it
lists what differs from the snapshot taken before the conversation's first message.

### Languages

Settings → Language offers **English, 简体中文, 日本語, 한국어, Français, Español**, plus
**Follow system** (the default). The choice is saved under `NEXON_HOME`; every string of the page
and of the beUI components is translated, and an unknown language falls back to English.

### Providers

Settings → Manage providers holds the provider profiles: where each one is, which of three formats
it speaks — Anthropic Messages (`/v1/messages`), Chat Completions (`/chat/completions`) or
Responses (`/responses`) — and its models. A profile's key is kept in `credentials.json`, apart
from everything else, in a file only the current account can read; the page is told only whether a
key exists. Each model can be tested on its own with one shortest request, so a provider that is
reachable does not hide a model that refuses every call. Models can be switched on or off all at
once, and the ones that are off are not offered to a conversation.

### Permission modes

The composer's mode menu decides what happens before a bash command runs:

| Mode | Reads inside the folder | Reads outside the folder | Changes inside the folder | Changes outside the folder (readable from the command) |
|---|---|---|---|---|
| Plan | allowed | asks first | refused, with a note | refused |
| Confirm changes (default) | allowed | asks first | asks first | refused |
| Autonomous | allowed | asks first | runs on its own | refused |
| Full access | allowed | runs on its own | runs on its own | refused |

Full access is the mode that stops asking, and it asks nothing: a command whose write location
cannot be read from its text — an interpreter, a package script, a build tool — runs there too, and
may write anywhere the person's own account can. What the text itself shows stays refused: a change
written outside the folder, a credential file, a host the allowlist does not name. A question is
never shown in a window of its own: it is the card in the conversation.

Three rules sit on top of the table. A command that reads a credential file (`credentials.json`,
`.env`, `id_rsa`, `*.pem`, `*.key`, …) is refused in **every** mode: a key that reaches the model
can be echoed into a URL on the next call. The built-in `fetch` and `websearch` tools ask for
approval in Plan and Confirm, because a URL can carry data out. A read that returns more than its
text names — a glob (`cat .e*`), a recursive search (`grep -rn`, `rg` over a folder), a history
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

Every program Nexon runs for a tool (`git`, `bash`, `gh`) is resolved to an absolute path outside
the working directory first: on Windows a bare name is looked up in the current directory, so a
repository's own `git.exe` would otherwise run with your rights. A working directory that contains
the only copy of such a program — the root of a drive, for instance — therefore has no `bash`,
`git` or `gh`.

A scheduled run has nobody at the screen to answer a card: it runs under the same hooks and an
unattended mode (`scheduled_mode` in `~/.nexon/settings.json`, `autonomous` by default) that
refuses whatever would need an approval. The one-off CLI (`nexon "task"`) uses the same mode and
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
  each skill's name, description and path — the model reads the file with `read` when it needs it.
- **Hooks** (`~/.nexon/hooks.json`, `<project>/.nexon/hooks.json`) run on `SessionStart` (once,
  before the session's first turn), `PreToolUse`, `PostToolUse` and `TurnEnd` (after every turn);
  the payload arrives as JSON on stdin. A `PreToolUse` hook that exits non-zero, times out, fails
  to start or floods its output blocks the command. Project hooks only run in a trusted folder.
- **Commands** (`~/.nexon/commands/<name>.md`, `<project>/.nexon/commands/<name>.md`) join Nexon's
  own in the composer's `/` panel; `$ARGUMENTS` and `$1..$9` expand into the prompt. A file with
  the name of a built-in command replaces it.

### Plugins

A **plugin** (`plugin.json`) packages MCP servers, skills, commands, agents and hooks so they
install, switch off and uninstall as one; Settings → Extensions lists a marketplace — a few
plugins picked from public repositories and a public catalogue — and installs one after showing
what it would bring; an installed one is compared with where it came from and offered an update
when that changed. A plugin adds no new way to run
code: its only program is an MCP server. Writing one is described in
[docs/plugins.md](docs/plugins.md).

## Install & run

```bash
npm install
npm --prefix desktop/renderer install   # the React page's dependencies
npm run build                           # compile TS -> dist/ and the page -> desktop/renderer/dist
npx tsx src/cli.ts --help
npx tsx src/cli.ts "create a file hello.txt containing hello" --session ./demo-session
```

`npm run setup` does both installs in one step.

The desktop app reads its endpoint and key from the provider profiles under `NEXON_HOME`. The
one-off CLI and the TUI read a JSON config instead (see `--help`); the API key is **never** stored
in config — it is read from the env var named by `apiKeyEnv`.

```json
{
  "model": "auto/hy4flash-free",
  "apiBase": "https://cpa.geluman.cn/magpie/v1",
  "apiKeyEnv": "HERMES_MAGPIE_API_KEY",
  "workdir": "/tmp",
  "contextWindow": 983040,
  "maxTurns": 0,
  "pricing": { "input": 0, "output": 0 }
}
```

`maxTurns` is an optional cap on one message's model loop; `0` (the default) means no cap — a long
task runs until it finishes, stalls, or hits a budget you set (`--max-turns N` sets it per run).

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
  failure isolation, timeouts, the trust gate and the child environment), the five file tools
  (path confinement, truncation, unique-match edits, `.gitignore`, image reads), tool-argument
  passthrough on every provider path, Git writes and their input validation (literal pathspecs,
  inherited `GIT_*` isolation, credential redaction), snapshot rewind and snapshot-based changes,
  the pty terminal, attachments, session search, suggestions, the trace redaction, the provider
  adapters and fallback, the CLI commands and the TUI.
- **Server tests** cover the page's protocol, the approval flow, the permission modes, the
  per-folder trust gate, the provider API (a key never appears in a response) and the theme script.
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

## When a model gets stuck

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

## Sub-agents

A model hands a task to a fresh context with the `agent` tool: `description` (a few words for the
person), `prompt` (the task, written so that someone who has read none of the conversation can do
it) and an optional `subagent_type` (the built-ins are `general-purpose` and `explore`; installed
and plugin agents are listed by name). The child runs in the same process, with its own session
folder and only its agent type's instructions plus that task — none of the conversation reaches it,
and it cannot search for it either. Its tool calls go through the same permission mode and hooks.
A sub-agent does not start one of its own: depth is 1.

A call returns at once with an `agentId`; the report arrives when the run is over, as a tool
result in a turn of its own — model output, framed, never a message of the person's. Pass
`run_in_background: false` when the next step needs the answer inside the same turn.
`send_message` says something more to an agent that finished, keeping its context.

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
LLM-written summary later. `compactionEnabled: false` turns it off. `/compact` asks the model to
do the same itself, in the way it manages its own context.

**Image input.** `ChatMessage.content` accepts OpenAI-style parts arrays, so the model can add
`{"type":"image_url","image_url":{"url":"data:... or http..."}}` to its transcript and see the
image on the next turn. The `read` tool attaches an image file the same way when the model takes
images, and says so in words when it does not. Image payloads are excluded from the
context-token estimate, and transcript validation rejects malformed image parts before they can
400 the API.

## Security

Nexon **has no sandbox**: bash runs with your permissions. Env filtering keeps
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
(`--trust`, the terminal prompt, or the dialog shown when the desktop opens the isolated folder):
a tampered tree never becomes the next run's baseline. `NEXON_HOME` must not be inside the working directory (or contain it), because a
model could otherwise rewrite the trust and settings files; such a run is refused with exit code 3.
Nexon's own scratch folders (`$NEXON_HOME/workspaces/...`) are the one exception to the "home
contains the workdir" half of that rule: they live under `NEXON_HOME` by construction, hold nothing
of the person's, and run without a trust prompt (project-level hooks, MCP servers and memory there
stay untrusted). A scratch folder that itself contains `NEXON_HOME` is still refused.

API keys live in `~/.nexon/credentials.json`, which Nexon restricts to the current account,
SYSTEM and Administrators, and refuses to read when any other account can. The permissions are
verified off the event loop, so a busy machine at startup delays a request instead of turning a
saved provider into a missing one. A page session never sees a key, and a model test or a
connection test reports a status or a reason with the key removed.

## License

MIT. Third-party components and icons are credited in `desktop/NOTICE.md`.
