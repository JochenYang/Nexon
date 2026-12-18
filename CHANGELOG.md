# Changelog

## 1.0.0 — 2026-12-18

First public release.

### Added

- Minimal TypeScript agent harness: one ReAct loop, model-managed transcript, built-in file tools
  (`read`, `write`, `edit`, `grep`, `find`), `bash`, `fetch`, `websearch`, `browser`, memory,
  scheduling and session search.
- Provider profiles for Anthropic Messages, Chat Completions and Responses, with per-model tests,
  model discovery, reasoning-effort selection and a redacted call trace.
- Permission modes (Plan, Confirm changes, Autonomous, Full access), in-conversation approval
  cards, folder trust, credential-file refusal and unattended-run guards.
- Desktop app (Electron + React + beUI): custom title bar, conversation sidebar, composer panels,
  change cards, terminal dock, right-hand panels (files, git, review, context, trace, sub-agents,
  teams, browser, MCP, snapshots), settings pages by capability, six UI languages.
- Sub-agents, persistent Agent Teams, skills, hooks, commands, MCP servers and plugins with a
  marketplace.
- Cross-session memory, scheduled runs, SSH connections, built-in browser with persistent login and
  an optional Chrome / Edge extension bridge.
- Automatic update chain with GitHub Releases and ModelScope mirror feeds.
- Documentation set: multilingual READMEs, documentation index, architecture and development
  guides, design system and plan index.
