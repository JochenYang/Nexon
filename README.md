<p align="center">
  <img src="desktop/build/nexon-logo.svg" width="320" alt="Nexon" />
</p>

<p align="center">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-23262d?style=flat-square" />
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A520-23262d?style=flat-square" />
  <img alt="Electron" src="https://img.shields.io/badge/electron-39.8.10-23262d?style=flat-square" />
  <img alt="TypeScript" src="https://img.shields.io/badge/typescript-5.7-23262d?style=flat-square" />
  <img alt="Platforms" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-23262d?style=flat-square" />
</p>

<p align="center">
  <b>English</b> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.fr.md">Français</a> · <a href="README.es.md">Español</a>
</p>

# Nexon

**Autonomous work, steered by you.**

Nexon is a personal agent harness and desktop workbench built to work alongside you. It understands intent, plans ahead, and carries tasks through inside your real workspace—while keeping every step, change, and boundary transparent and under your control.

What it keeps is a short descriptive prompt and a context the model manages itself; what it adds is
a workbench for the person at the keyboard: conversations grouped by project, providers and models
picked in the composer, permission modes that stop before anything runs, and a record of what each
turn changed.

## The idea

Mainstream harnesses build in strategy rules, dozens of tools, fixed timeouts and automatic
compaction. For a frontier model these become a cage. Nexon's rule:

> Trust the model's judgment. Turn intent into real work. Keep the final say.

| Decision | Nexon |
|---|---|
| How to approach the task | a purely descriptive prompt, **no rules** |
| What tools to use | the tools a task needs: built-ins such as `bash`, `read`, `write`, `edit`, `grep`, `find`, `fetch`, `websearch`, `browser`, `code` and `plugin`, plus skills, sub-agents and MCP loaded as needed |
| How long a command runs | the model sets `timeout_s` per call |
| What stays in context | the model edits `transcript.json` itself; the harness adopts the edit |
| When the context is too long | the provider's error, then a deterministic compaction and a retry |

The kernel is a mature runtime rather than a thin wrapper: it carries the tools, context
management, permission boundaries and extension points real work requires. What Nexon adds is
chosen one piece at a time, and each piece is something the model could not do for itself: being
stopped, being told why a request was refused, reading a project's `AGENTS.md`, handing a
sub-task to a fresh context, or packaging a workflow as a plugin.

## What you get

- **Kernel** — one ReAct loop, model-managed transcript, real bash in its own process group, a
  stall guard that ends read-only spirals, and compaction on context overflow.
- **Desktop app** — an Electron window around the local service: a React + beUI page with its own
  title bar, conversation sidebar, composer panels, terminal, browser and right-hand tools.
- **Providers** — Anthropic Messages, Chat Completions and Responses in one profile list; keys in
  an access-restricted file; per-model tests; model discovery.
- **Permission modes** — Plan, Confirm changes, Autonomous and Full access, with approvals shown as
  cards in the conversation and a folder-trust gate for one-off and scheduled runs.
- **Sub-agents and Agent Teams** — one-shot delegated runs with their own context, plus persistent
  Lead/Worker collaboration with shared worktrees.
- **Extensions** — skills, hooks, commands, MCP servers and plugins installable as one unit; see
  [docs/plugins.md](docs/plugins.md).
- **Memory, schedules, SSH and a built-in browser** — cross-session memory, scheduled runs,
  remote connections and a persistent-login browser panel driven by the `browser` tool.

## Quick start

```bash
npm run setup          # install root and renderer dependencies
npm run build          # compile TS -> dist/ and the page -> desktop/renderer/dist
npm run desktop        # Electron window around nexon web
npm run desktop:smoke  # headless check: loads the page, prints one JSON line
```

The app asks `nexon web --background` for the local service: it reuses a healthy daemon or starts
one, and on quit it stops only the daemon it started. Sessions live in `~/.nexon` (`NEXON_HOME`),
one folder each, and the same folders work with `nexon --session DIR --resume`.

`NEXON_HOME` must be on a volume where an explicit Windows ACL can be applied (NTFS or ReFS, not a
FAT/exFAT stick or a network share that ignores `icacls`): `web.json` carries the service token and
Nexon applies its DACL before writing the token. Reads do not run PowerShell or re-inspect ACLs;
those restrictions are applied on write.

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

### Tests

```bash
npm test                  # every test file, including the real-model integration
npm run test:unit         # kernel unit tests, mock provider, no network
npm run test:server       # the page's HTTP/SSE path with a scripted model
npm run test:integration  # real model via the configured endpoint
```

See [docs/development.md](docs/development.md) for the full command list, test coverage notes and
packaging.

### Packaging

```bash
npm run pack:dir     # unpacked build in release/win-unpacked
npm run dist:win     # NSIS + zip (unsigned unless CSC_LINK / CSC_KEY_PASSWORD are set)
npm run dist:mac     # dmg + zip
npm run dist:linux   # AppImage + deb
```

Auto-update is wired through `electron-updater` and only checks when a `publish` feed is configured
in `electron-builder.yml`. Details live in [docs/development.md](docs/development.md#release-workflow).

## Documentation

| Document | What it covers |
|---|---|
| [docs/README.md](docs/README.md) | Documentation index and single sources of truth |
| [docs/architecture.md](docs/architecture.md) | Kernel and desktop layout, permission model, runtime behaviour, security, packaging constraints |
| [docs/development.md](docs/development.md) | Setup, build, tests, packaging, release check and workflow |
| [docs/plugins.md](docs/plugins.md) | Plugin manifest and extension points |
| [design.md](design.md) | The visual system: tokens, type scale, motion, components, page specs, QA checklist |
| [docs/plans/README.md](docs/plans/README.md) | Status index of task plans |
| [AGENTS.md](AGENTS.md) | Entry point and hard rules for agents working in this repository |

## Security

Nexon **has no sandbox**: bash runs with your permissions. Env filtering keeps tokens out of command
output by default, but that is hygiene, not a boundary. Run untrusted tasks in a container/VM. The
permission modes, folder-trust gate, credential handling and `.nexon/` quarantine are described in
[docs/architecture.md](docs/architecture.md#security).

## License

MIT — see [LICENSE](LICENSE). Third-party components, icons and fonts are credited in
[desktop/NOTICE.md](desktop/NOTICE.md).
