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
  archive, trash) and a controller that turns one agent turn into the page's event stream.
- `src/server.ts` / `src/web.ts` — **new**: the local page's server (HTTP + SSE) and the
  `nexon web` command, speaking the same API the FreeHand page expects.
- `src/terminal.ts` — **new**: the terminal panel's shell (pipes, no pty).

## Desktop app

The `desktop/` folder is FreeHand's Electron shell with the Python service replaced by Nexon: the
window, menu, notices, recovery and the whole web appearance are kept, and the page talks to
`nexon web` instead of `freehand web`. The logo, splash, icon and wordmark are Nexon's own.

```bash
npm run build
npm run desktop          # Electron window around nexon web
npm run desktop:smoke    # headless check: loads the page, prints one JSON line
```

The app asks `nexon web --background` for the local service (starting one that outlives the
window, so a running turn keeps going when the window is closed). Sessions live in `~/.nexon`
(`NEXON_HOME`), one folder each, and the same folders work with `nexon --session DIR --resume`.

The page's chat path is implemented end to end: create/open a session, send, stream text, tool
cards, stop, queued and steering messages, title, pin, archive, delete, export, the context
drawer, file changes, a file panel, a read-only Git panel and a terminal panel. The workbench's
write-side Git actions, PTY terminals and the remaining panels are not implemented yet (see the
gap list below).

## Compared with FreeHand

The kernel idea is at parity: one loop, one `bash` tool, model-managed context, the status meter,
streaming, interrupt, steer/queue, resume and the stall guard. What FreeHand has that Nexon does
not yet:

| Area | FreeHand | Nexon now |
|---|---|---|
| Providers & sign-in | ChatGPT/Copilot OAuth, OpenAI, Anthropic, gateway, model discovery, reasoning effort | OpenAI-compatible Chat Completions; key from `apiKeyEnv` |
| MCP | stdio/HTTP servers, tool listing, calls, background daemon | none |
| Context compaction | model-written summary with an animation | deterministic serialization (no extra call) |
| Undo / rewind / branch | git snapshots, per-message rewind, branches | none |
| Call trace & transport fallback | per-call trace UI, provider fallback | none |
| Suggestions | next-question suggestions | none |
| Skills, hooks, user commands | project skills, hooks, slash commands | none (the page's `/` menu is empty) |
| Workbench terminals | pty terminals | pipe shell: plain commands work, full-screen programs do not |
| Workbench Git | stage, commit, push, PR, stash, worktrees | read-only status/log |
| Workbench panels | tasks/inbox, health diagnostics, CSV viewer | minimal health only |
| Files | previews, downloads, thumbnails, images | file list only |
| Attachments | images and files in messages | ignored by the API |
| Sessions | project grouping, pin/archive, full-text search | list, title, pin, archive, trash; no search |
| Languages | six languages | the page's translations kept; Nexon's own strings are English |
| Packaging | signed installers, auto-update | development Electron build only |
| CLI surface | interactive TUI, `stats`, `doctor`, `gc`, `update` | one-shot task + `web` |
| Trust | per-folder trust prompt | every folder is trusted |

## Install & run

```bash
npm install
npm run build          # compile TS -> dist/
npx tsx src/cli.ts --help
npx tsx src/cli.ts "create a file hello.txt containing hello" --session ./demo-session
```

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
npm test                  # 48 unit + 3 server + 1 real-model integration
npm run test:unit         # mock provider, no network
npm run test:server       # the page's HTTP/SSE path with a scripted model
npm run test:integration  # real model via existing magpie channel
```

- **Unit tests** cover the prompt/tool shape, env filtering, truncation, cost, status line,
  real bash execution (incl. `nohup` background jobs surviving), transcript-edit validation,
  the full loop (tool call → result → finish, max-turns cap, model-managed context edit),
  empty-reply detection, session resume/non-destructive reuse, and the stall guard.
- **Integration test** runs the real loop against the already-configured magpie model: it asks
  the model to create a file via `bash`, then asserts the file exists with the exact content —
  verifying the whole model→tool→result→finish path with a live API.

Verified at delivery: **51/51 unit and server tests pass** (48 unit + 3 server), `tsc` build clean,
and the desktop page was checked end to end against a scripted model (a message streams, a tool
card renders, the turn ends, and a reload shows the history). The real-model integration test was
not run in this session: `HERMES_MAGPIE_API_KEY` was not set here.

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

## License

MIT. Independent reimplementation; not affiliated with Microsoft.
