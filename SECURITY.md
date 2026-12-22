# Security Policy

Nexon is a local-first, single-user agent workbench. This document states the trust boundaries the
project maintains, the surface that receives security fixes, and what is intentionally out of scope.
The runtime facts behind these boundaries live in [docs/architecture.md](docs/architecture.md#security).

## Reporting a vulnerability

Report suspected vulnerabilities privately to the maintainers (for example through the repository's
private security advisory channel). Do not open a public issue with exploit details. Include the
affected version, the configuration and permission mode, and the smallest reproduction you can share.
Please do not include real credentials, tokens, or personal data.

## Trust boundaries

- **No sandbox.** Nexon runs bash and tools with the permissions of the account that started it.
  Permission modes, approvals, env filtering and folder trust are guardrails against accidents, not
  an operating-system security boundary. Run untrusted repositories and tasks in a container or VM.
- **Folder trust.** A folder is not trusted until the person trusts it. In an untrusted folder the
  agent's tools are refused and project configuration stays inert: project-level `.nexon/mcp.json`
  servers do not start and project-level `.nexon/hooks.json` hooks do not run. Trusting a folder is
  recorded in `NEXON_HOME/trusted.json`.
- **Unattended runs.** Scheduled runs and the one-off CLI (`nexon "task"`) cannot ask for approval;
  they use `scheduled_mode` and refuse anything that would need one. A one-off run refuses an
  untrusted folder with exit code 3 unless `--trust` is passed or `y` is typed on a terminal.
- **Project tree pinning.** During a scheduled or one-off run, the project's `.nexon/` is treated as
  read-only: it is pinned by SHA-256 per file before the run and re-checked before every hook. Any
  add, remove or content change stops the run, un-trusts and quarantines the folder.
- **`NEXON_HOME` separation.** `NEXON_HOME` (default `~/.nexon`) holds settings, trust lists and
  credentials. It must not be inside the working directory, or contain it, because a model could
  otherwise rewrite those files. Such a run is refused. Nexon's own scratch workspaces under
  `NEXON_HOME/workspaces/` are the documented exception and keep project-level hooks, MCP servers
  and memory untrusted.
- **Credentials.** API keys live in `NEXON_HOME/credentials.json`, which Nexon restricts to the
  current account (and SYSTEM/Administrators on Windows) when writing. Reads do not start
  PowerShell or re-inspect Windows ACLs; POSIX still refuses a too-open credential file or
  directory. A page session never receives a key, and status or error messages redact it. Keys are
  read from the environment variable named by a provider profile, never stored in plain config.
- **Local service.** The HTTP/SSE service binds loopback only and authenticates requests with a
  per-run bearer token (kept in memory, and in a restricted `web.json` when run in the background).
  It rejects non-loopback `Host` headers and cross-origin browser requests.
- **Environment filtering.** Bash tool output filters variables whose names look like tokens or
  secrets by default. This is hygiene for accidental leaks, not a boundary against a model that can
  run commands with your account.

## Supported surface

Security fixes target the current release line of Nexon (`package.json` version), running on Node
≥ 20 with the Electron desktop shell, the CLI/TUI, and the local loopback service. Reports are most
useful when they reproduce on the latest release or the default development branch.

## Out of scope

- Sandboxing untrusted code or models: Nexon does not claim to contain arbitrary code run through
  bash or tools. Use a container, VM, or separate OS account.
- Attackers who already control the same OS account, the machine, the terminal, or the Electron
  process.
- Malicious or compromised third-party skills, hooks, commands, MCP servers, plugins, model
  providers, or browser extensions that the person chose to install or connect.
- Model mistakes or prompt injection that stay within the permissions and trust the person granted.
- Denial of service against the local machine by a task the person explicitly ran.
