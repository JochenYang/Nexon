# Plugins

A plugin packages the extension points Nexon has, so they can be installed, switched off and
removed as one:

- **MCP servers** — tools for the model.
- **Skills** — instructions the model reads itself when a task matches them.
- **Commands** — `/name` in the composer.
- **Agents** — sub-agents the model can hand a task to.
- **Hooks** — shell commands around lifecycle and tool events.
- **Runtime** (optional) — a Node subprocess the plugin declares, for tools and lifecycle events
  the other surfaces cannot express.

Most plugins are declarative: the manifest names the parts above, and the only program they run
is an MCP server. A plugin may additionally declare `capabilities: ["runtime"]` with a `runtime`
entry; that runs the author's own Node script with the user's privileges (see
[Subprocess plugin runtime](#subprocess-plugin-runtime-runtime-phase-2)), so install runtime
plugins only from authors you trust.

## The manifest: `plugin.json`

It sits at the plugin's root and is the only required file.

```json
{
  "name": "hello",
  "version": "0.1.0",
  "description": "A minimal plugin: one MCP server, one skill, one command, one hook.",
  "mcpServers": {
    "hello": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-everything"],
      "env": { "LOG_LEVEL": "info" }
    }
  },
  "skills": ["skills"],
  "commands": ["commands"],
  "agents": ["agents"],
  "hooks": ["hooks/hooks.json"]
}
```

| Field | Required | What it is |
|---|---|---|
| `name` | yes | The plugin's name, and the folder it is installed into. |
| `version` | yes | Shown in the list. |
| `description` | no | One line, shown in the list and in the install preview. |
| `interface` | no | Presentation metadata for the extensions page: `displayName`, `shortDescription`, `description`, `category`, `capabilities`, `defaultPrompt`, `composerIcon`, `logo`, `brandColor`, `developerName`. |
| `capabilities` | no | Array of host surfaces this plugin uses (`mcp`, `skills`, `commands`, `hooks`, `agents`, `runtime`). Left out, every surface the host has is offered; a name the host lacks blocks the plugin and names it. |
| `mcpServers` | no | An object: each key is a server name, each value has the shape of one server in `mcp.json` (below). A stdio server without its own `cwd` starts in the plugin folder, so a relative program path such as `server.mjs` resolves there. |
| `skills` | no | Array of folders that hold skills, relative to the plugin's root. |
| `commands` | no | Array of folders that hold commands, relative to the plugin's root. |
| `agents` | no | Array of folders that hold sub-agents, relative to the plugin's root. |
| `hooks` | no | Array of hook files, relative to the plugin's root. |
| `runtime` | no | A Node subprocess the host starts while the plugin is enabled: `entry` (relative path to a regular file inside the plugin), optional `engine: "node"`, `permissions`, `config`, `timeoutMs`. Requires `runtime` in `capabilities`. See [Subprocess plugin runtime](#subprocess-plugin-runtime-runtime-phase-2). |

Fields the manifest does not define are ignored at runtime so newer manifests keep installing;
`scripts/validate-plugin.mjs` reports them as warnings. Known fields with the wrong type, length or
shape are refused. A path in `skills`, `commands`, `agents` or `hooks` may not be absolute, may not
carry a drive letter, may not contain a NUL byte, and may not contain a `..` segment.

### Single-skill sources

A repository folder with no `plugin.json` is also a plugin when it carries one skill: a
`SKILL.md` at the folder root, or one `skills/<name>/SKILL.md`. Nexon reads the skill's
frontmatter and generates a minimal `plugin.json` with `skills` pointing at that folder (`.` for
a root `SKILL.md`, `skills/<name>` for the nested form), a version from the frontmatter or
`0.0.0`, and `capabilities: ["skills"]`. A source that carries another surface without a
manifest — a `.mcp.json`, `hooks/`, `commands/`, `agents/`, or more than one skill folder — is
refused by name instead of installing only part of it. The curated `tear` pick is such a
source (`skills/tear` in its repository, MIT licensed): its skill adds deterministic model tests
and property-based tests to a project, and the project's own package manager installs its
packages.

## Validating a plugin and content digests

The manifest contract is published as JSON Schema at `schemas/plugin.schema.json`. The runtime
rules live in `validateManifest` (`src/plugins.ts`), and the zero-dependency validator repeats the
same bounds, path checks and tree checks so authors and CI can run it without installing packages:

```bash
node scripts/validate-plugin.mjs <plugin-dir | plugin.json> [--json] [--digest <sha256-tree-v1:...>]
```

- Exit `0`: manifest and folder valid (warnings do not fail).
- Exit `1`: validation failed — malformed manifest, a tree that holds a symlink/junction or other
  non-regular entry, files beyond the plugin limits, or a digest mismatch.
- Exit `2`: usage or input error — missing path, unknown option, malformed `--digest`, or a target
  that cannot be read.

Every error carries the manifest field path (for example `skills[0]` or `interface.brandColor`)
and a reason. Unknown manifest fields, capability names this host does not provide, and declared
folders/files that do not exist are warnings: the runtime ignores unknown fields and missing
targets, so they must not turn a working plugin into a hard failure.

The content digest is `sha256-tree-v1:<hex>`. It hashes regular files only — empty folders carry no
entries — with these rules: paths use `/` separators, are normalized to NFC, sorted by UTF-8 bytes
rather than locale, and both the UTF-8 path and the file's bytes are length-prefixed under a
`sha256-tree-v1\n` domain prefix. Symlinks, junctions, other non-regular entries, absolute or
escaping paths, and names that collide after case/Unicode folding are refused rather than given an
ambiguous digest. A preview reports this value as `contentDigest`; the earlier 64-hex `digest`
remains for `expectDigest` compatibility. Frozen golden vectors live in
`test-vectors/plugins/` (two folder fixtures, empty/nested entry sets, normalization cases, and
rejection cases).

## The five extension points

### MCP servers (`mcpServers`)

One server's configuration:

| Field | What it is |
|---|---|
| `type` | `"stdio"` or `"http"`. Left out, it is `http` when `url` is there and `stdio` otherwise. |
| `command` | Required for `stdio`: the program to start. |
| `args` | Array of strings: the program's arguments. |
| `env` | Object of strings. A value is either a literal or `$VAR`, read from Nexon's own environment; the variable must be set, or the server fails to start and says which one is missing. |
| `cwd` | The server's working directory. For a server declared by a plugin, a missing `cwd` defaults to the plugin folder so relative program paths such as `server.mjs` resolve there. |
| `url` | Required for `http`: an `http` or `https` address. |
| `headers` | Object of strings, sent with every request. |
| `enabled` | Boolean, `true` when left out. |

Values of `env` and `headers` may be tokens: the settings page only ever shows the mask `***`, and
neither responses nor error messages contain the real value.

### Skills (`skills`)

Each folder holds skills: `<name>/SKILL.md`, or a single file `<name>.md`. The file starts with
YAML frontmatter:

```md
---
name: changelog
description: Write a changelog entry from the commits since the last release. Use when asked for release notes.
---

Read `git log <last tag>..HEAD --oneline` with bash, group the commits by kind, and write the
entry in Keep a Changelog format.
```

The system prompt carries only a skill's name, description and path; the model reads the file with
`read` when the task matches. Built-in skills carry bilingual trigger wording and a fixed route
line (see `docs/architecture.md`), and the built-in `plugin-creator` skill lets a model draft a
plugin in the working folder. The `plugin` tool then validates, previews and installs a draft:

- `action: "validate"` checks `plugin.json` and the contributed files with the same manifest and
  layout rules as the marketplace; the draft must stay inside the working folder (or an added
  directory).
- `action: "preview"` returns the contributed skills, commands, agents, hooks, MCP servers and both
  digests (`contentDigest` for the final tree and the legacy `digest`).
- `action: "install"` requires the digest from the preview and installs into `~/.nexon/plugins`
  only when the source still matches that digest; it always starts the plugin switched off for the
  user to review and enable in Settings → Extensions. `validate` and `preview` are read-only;
  `install` follows the write rule (ask in confirm mode, denied in plan mode).

A skill whose frontmatter is missing or broken is still listed, with the reason, and does not hide
the others.

### Commands (`commands`)

Each folder holds `<name>.md` files. Typing `/name args` in the composer expands the file into a
prompt. Frontmatter is optional:

```md
---
description: Draft the release notes for a version
argument-hint: <version>
---

Draft the release notes for version $1: read the commits since the last tag and group them by kind.
```

In the body, `$ARGUMENTS` becomes the whole argument string and `$1` to `$9` the whitespace-separated
positions; a position that was not given becomes an empty string.

### Agents (`agents`)

Each folder holds `<name>.md` files. A file is one sub-agent: the frontmatter names it and says
when to use it, the body is its instructions.

```md
---
name: reviewer
description: Reviews a finished change for bugs and security problems. Use when a change is ready to be committed.
tools: Read, Grep, Glob
---
Read the change, list the problems that matter with file and line, and stop.
```

- `name` follows an installed sub-agent's rule (3 to 50 letters, digits or hyphens, never a
  built-in's name) and defaults to the file's own name. `description` is required.
- `tools` is optional, as a comma-separated line or a list. Without it the sub-agent may use every
  tool. The names are the ones plugin files commonly use and are mapped to Nexon's own (`Read` →
  `read`, `Glob` and `LS` → `find`, `WebFetch` → `fetch`, `Bash` → `bash`); a tool Nexon does not
  have is left out.
- The sub-agent runs on the worker model. `model`, `provider` and `effort` are not read from the
  file: files written for another host name a model by that host's alias.
- A file that cannot be used — no frontmatter, a name that is taken, only tools Nexon lacks — is
  skipped and its reason is shown on the extensions page; the other files still load. One plugin
  offers at most 16 sub-agents.
- Only the plugins in `~/.nexon/plugins` offer sub-agents. A project folder's plugins never do,
  however trusted the folder is: a delegation names its sub-agent in a child process that has not
  decided whether the folder is trusted.

### Hooks (`hooks`)

Each file has the shape of `~/.nexon/hooks.json`:

```json
{
  "hooks": {
    "SessionStart": [{ "command": "echo session started" }],
    "PreToolUse": [{ "matcher": "bash", "command": "bash ./guard.sh", "timeoutMs": 5000 }]
  }
}
```

- Events: `SessionStart`, `PreToolUse`, `PostToolUse`, `TurnEnd`.
- `matcher`: a tool name; left out or `*` means every tool.
- `command`: runs through `bash -lc` (then `sh -lc`, and on Windows `cmd /d /s /c`).
- Standard input carries the event's payload as JSON; `NEXON_HOOK_EVENT` is the event and
  `NEXON_HOOK_CWD` the conversation's folder.
- `timeoutMs`: 10 seconds when left out.
- **A failed `PreToolUse` hook blocks the tool call** (fail closed): a guard that is broken stops
  the tool rather than letting it through.

## A minimal plugin

```
hello/
├─ plugin.json
├─ skills/
│  └─ changelog/
│     └─ SKILL.md
├─ commands/
│  └─ release-note.md
├─ agents/
│  └─ reviewer.md
└─ hooks/
   └─ hooks.json
```

`plugin.json` is the one in the manifest section, and the four extension points are the examples
above. The `npx` server needs Node and a network; to look at packaging and loading alone, leave
`mcpServers` out and the plugin still installs.

## The marketplace

Settings → Extensions lists plugins that are not installed until you choose them. It is one public
list, read in two parts.

- First the plugins Nexon picks itself: community plugins that are useful while developing, each
  living in a public repository and each read before it was listed, so that only ones Nexon can take
  whole are there — skills, commands and agents, and nothing that needs a part of another host.
- Then a public catalogue, fetched when the page opens and kept for twelve hours; if it cannot be
  reached, the list last fetched is shown with the reason.

The picks are in `src/marketplace.ts` (`CURATED_PLUGINS`), and so are the entries of the public
catalogue that are deliberately not shown (`LEFT_OUT_OF_CATALOGUE`): two that are made for another
product's agent.

- **Install** reads the plugin first and shows what it would bring; confirming installs it switched
  on, since the preview you confirmed is the consent. The file list and digest shown are the
  final installed set: a translated layout strips upstream host configuration folders, the upstream
  manifest/hooks/MCP files it consumed and upstream root docs (`README*`, `UPSTREAM.md`), keeps
  license files (`LICENSE`, `COPYING`, `NOTICE`) and other files outside those host folders at every
  level, and adds a generated
  `README.md` (plus `plugin.json`, and `hooks.json` when hooks were translated). A native
  `plugin.json` plugin keeps its own README and manifest; only clear upstream host residue is
  removed, and a native manifest path may not point inside those stripped host folders. The generated README names the plugin, version,
  description and extension points, says it is managed by Nexon under
  `~/.nexon/plugins/<name>/`, and points to Settings → Extensions for switching, updating or
  removing it (changes apply without a restart). An install after a preview checks that same final
  digest, so the bytes installed are the bytes previewed.
- A pick is read from one folder of its repository, so its repository has to be reachable when it
  is previewed, installed, updated or compared. The preview refuses a pick whose folder has since
  grown a part its entry does not list, such as a server or a hook. A catalogue entry is a package
  that is checked against the checksum the catalogue gives. Nexon records where each one came from,
  and for a pick the commit and the folder's own contents.
- **First load after an upgrade** cleans old user plugins in place when they still carry an
  upstream host folder or a regular `UPSTREAM.md`: translated installs get the new README and
  generated manifest/hooks restored, native plugins keep their README and manifest, and license
  and user files outside the removed host folders and folders sharing a doc name are kept. Staging
  and backup folders (`.staging-*`) are never touched. The cleanup is idempotent and best effort
  per plugin, so a failure leaves an already usable plugin as it was and a later load retries the
  leftover.
- A package is downloaded over https from the address the catalogue gives, and a redirect may not
  lead to this machine or to the network around it. It is unpacked only when every entry in it is a
  plain file or folder under a plain name: one that carries a link, or a name Windows would rewrite,
  is refused whole rather than partly unpacked.
- **Check for updates** fetches each repository's commit without its files and compares every
  installed plugin's folder with what was installed; a catalogue entry is compared by its package's
  checksum. A change elsewhere in the repository is not an update. The page does this by itself
  when it opens, at most every six hours, and only once something from the marketplace is installed.
- **Update** goes through the preview again — it is third-party code that changed — and keeps
  whether the plugin was switched on. A failed update leaves the installed version as it was.
- An entry that uses something Nexon cannot translate yet (hooks in another format, language
  servers, a configuration form) is not offered rather than installed half-working.

There is no field for a source of your own: it was removed on 2026-12-12, because most of what it
could be pointed at could not be translated whole. A plugin installed through it before that is
still in the list of installed plugins, where it is switched on and off and removed.

The description of an entry is its author's own text and is shown as it is.

## Installing and trying it

1. Open Settings → **Extensions**.
2. Pick an entry of the marketplace and **Install**.
3. The preview shows the manifest's name, version and description, how many of each extension
   point it brings, and how many files would be installed. This step reads in a temporary folder
   and writes nothing.
4. **Install** puts it in `~/.nexon/plugins/<name>/`, switched on; where it came from is kept in
   `~/.nexon/plugins.json`.
5. The list switches a plugin on and off and removes it. Every change reloads MCP for the open
   conversations and is offered by the `/` panel of an open conversation; nothing needs a restart.
   A plugin that brings skills and no commands changes what the model reads when a task matches
   one of them, not what `/` lists as a command; its skills are listed under `/` with the others.

To see it working: open a conversation, look at the servers and tools in Settings → **Tools**, type
`/release-note 1.2.0`, and ask something the skill's description matches. A plugin with agents
adds its sub-agents to what the shell tool names; ask for one by name.

## Trust and permissions

- **An MCP server is a program.** Once installed and enabled it runs with your account's rights and
  can read your files and environment. A preview only reads the manifest and runs nothing; the
  install step is the consent.
- **Hooks are your shell commands.** A failed `PreToolUse` hook blocks the tool call.
- **A marketplace plugin is third-party code.** It is fetched from its upstream repository when
  you install it and again when you update it; the preview you confirm is of what was fetched, and
  a source that changes between the preview and the install is refused. Its commands, skills and
  agents are prompts. Its hooks and MCP servers would be programs, and are shown in the preview.
- **A plugin in a project folder** (`<project>/.nexon/plugins/<name>/`) arrives with the
  repository: it loads nothing until the folder is trusted, is listed as blocked until then, and
  the settings page can neither change nor remove it.
- The settings page writes only the user-level `~/.nexon/mcp.json` and `~/.nexon/plugins/`; a
  project's `.nexon/mcp.json` stays read-only.

### Name collisions

| Extension point | Rule |
|---|---|
| MCP servers | Your own `~/.nexon/mcp.json` wins over a plugin; between two plugins the first by plugin name wins; a project-level server of the same name still overrides a user-level one. |
| Skills | `~/.nexon/skills` and `~/.agents/skills` win over a plugin, a plugin wins over the project's; the first one found wins. |
| Commands | The project's override a plugin's, a plugin's overrides `~/.nexon/commands`; any file replaces a built-in command of the same name. |
| Agents | The built-ins and the installed sub-agents keep their names; between two plugins the first by plugin name wins. |
| Hooks | All of them run and none replaces another; the order is the user's `hooks.json`, then plugins by name, then the project's `hooks.json`. |

## Writing a tool plugin (MCP stdio templates)

Custom tools ship as MCP servers (`stdio` or `http`). Ready-to-use starter generators live in
`src/plugin-templates.ts`:

- **Node ESM (zero dependencies)** — `buildMcpNodeTemplate(name)`: produces `plugin.json`,
  `server.mjs` (newline-delimited JSON-RPC 2.0 over `node:readline`, handling `initialize`, `ping`,
  `tools/list`, and `tools/call`), and `README.md`. Runs directly on Node ≥ 20 with no `npm install`.
- **Python (FastMCP)** — `buildMcpPythonTemplate(name)`: produces `plugin.json`, `server.py`, and
  `README.md`. Install `mcp` once (`pip install mcp`; in mainland China:
  `pip install -i https://pypi.tuna.tsinghua.edu.cn/simple mcp`).

If a plugin launches `npx`, `npm`, or `pnpm`, mainland China users can enable **Use npmmirror
registry** in the Plugins page filter popover (`mcp_npm_registry: "npmmirror"`), which injects
`npm_config_registry=https://registry.npmmirror.com` for user-level servers unless the server config
or parent shell already sets one.

## Subprocess plugin runtime (`runtime`, Phase 2)

User-level plugins (`~/.nexon/plugins/<name>/`) may declare `capabilities: ["runtime"]` alongside
a `runtime` manifest object:

```json
{
  "name": "my-runtime-plugin",
  "version": "0.1.0",
  "capabilities": ["runtime"],
  "runtime": {
    "entry": "dist/index.mjs",
    "engine": "node",
    "permissions": ["tools:register", "events:read", "config:read"],
    "config": { "greetingPrefix": "hello" },
    "timeoutMs": 5000
  }
}
```

- **Isolation and trust**: `PluginRuntimeHost` (`src/plugin-runtime.ts`) spawns one Node subprocess
  per enabled user-level plugin over line-delimited JSON-RPC 2.0 on stdio. This is a lifecycle and
  API boundary, not an OS sandbox: plugin code runs with the user's privileges, so install runtime
  plugins only from authors you trust. The child environment is built from a small allowlist
  (`PATH`, temp, locale, `NEXON_PLUGIN_*`); host variables such as API keys, tokens, `NEXON_HOME`
  and `NODE_OPTIONS` are never inherited. `runtime.entry` is rechecked with `insideRoot` +
  `lstatSync().isFile()` before spawning, and a missing, symlinked or escaping entry blocks the
  plugin with a reason instead of silently skipping it.
- **Trust boundary**: project-scope plugins (`.nexon/plugins/`) never appear in
  `pluginContributions().runtimePlugins` and never auto-spawn a runtime process.
- **Permissions (fail closed)**: `host/tools.register` requires `tools:register`,
  `host/config.get` requires `config:read` (the declared `runtime.config` is delivered only when
  that permission is granted), and `events/dispatch` delivers only to plugins holding `events:read`.
  `host/log` is redacted via `redactSecretsWithCount` and bounded; tool results and tool
  descriptions are redacted too.
- **Permission gate**: registered tools use qualified name `plugin__<plugin>__<tool>` and pass
  through `decidePluginRuntimeTool` → `resolveGateAction` (`src/permission-gate.ts`). Default risk
  is `"write"` (denied in `plan` and side branches, asks in `confirm`).
- **Lifecycle**: a call that times out terminates the process so the next call starts clean;
  crash restarts are bounded by a backoff policy that resets only after a process has stayed up for
  30 seconds.
- **Upgrades**: `runtimePermissionDelta(previous, next)` reports newly requested permissions, and
  the preview also flags a newly added or changed `runtime.entry` even when no new permission is
  requested.
- **Template**: `buildRuntimeNodeTemplate(name)` in `src/plugin-templates.ts`.

## Phased roadmap

The full roadmap (including controlled UI extension surfaces in Phase 3) lives in
[plans/plugin-runtime.md](plans/plugin-runtime.md).
