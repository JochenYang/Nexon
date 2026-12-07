# Plugins

A plugin packages the four extension points Nexon already has, so they can be installed, switched
off and removed as one:

- **MCP servers** — tools for the model.
- **Skills** — instructions the model reads itself when a task matches them.
- **Commands** — `/name` in the composer.
- **Hooks** — shell commands around lifecycle and tool events.

A plugin introduces no new way to run code: the manifest declares those four things, and the only
program in a plugin runs as an MCP server.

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
  "hooks": ["hooks/hooks.json"]
}
```

| Field | Required | What it is |
|---|---|---|
| `name` | yes | The plugin's name, and the folder it is installed into. |
| `version` | yes | Shown in the list. |
| `description` | no | One line, shown in the list and in the install preview. |
| `mcpServers` | no | An object: each key is a server name, each value has the shape of one server in `mcp.json` (below). |
| `skills` | no | Array of folders that hold skills, relative to the plugin's root. |
| `commands` | no | Array of folders that hold commands, relative to the plugin's root. |
| `hooks` | no | Array of hook files, relative to the plugin's root. |

Fields the manifest does not define are ignored. A path in `skills`, `commands` or `hooks` may not
be absolute and may not contain `..`.

## The four extension points

### MCP servers (`mcpServers`)

One server's configuration:

| Field | What it is |
|---|---|
| `type` | `"stdio"` or `"http"`. Left out, it is `http` when `url` is there and `stdio` otherwise. |
| `command` | Required for `stdio`: the program to start. |
| `args` | Array of strings: the program's arguments. |
| `env` | Object of strings. A value is either a literal or `$VAR`, read from Nexon's own environment; the variable must be set, or the server fails to start and says which one is missing. |
| `cwd` | The server's working directory. |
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
`read` when the task matches. A skill whose frontmatter is missing or broken is still listed, with
the reason, and does not hide the others.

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
└─ hooks/
   └─ hooks.json
```

`plugin.json` is the one in the manifest section, and the three extension points are the examples
above. The `npx` server needs Node and a network; to look at packaging and loading alone, leave
`mcpServers` out and the plugin still installs.

## Installing and trying it

1. Open Settings → **Extensions**.
2. Put the full path of a local folder, or an `https` git address, in **Source**.
3. **Preview** shows the manifest's name, version and description, how many of each extension point
   it brings, and how many files would be installed. This step reads in a temporary folder and
   writes nothing.
4. **Install** puts it in `~/.nexon/plugins/<name>/`; whether it is enabled, and where it came
   from, is kept in `~/.nexon/plugins.json`.
5. The list switches a plugin on and off and removes it. Every change reloads MCP for the open
   conversations; nothing needs a restart.

To see it working: open a conversation, look at the servers and tools in Settings → **Tools**, type
`/release-note 1.2.0`, and ask something the skill's description matches.

## Trust and permissions

- **An MCP server is a program.** Once installed and enabled it runs with your account's rights and
  can read your files and environment. A preview only reads the manifest and runs nothing; the
  install step is the consent.
- **Hooks are your shell commands.** A failed `PreToolUse` hook blocks the tool call.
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
| Hooks | All of them run and none replaces another; the order is the user's `hooks.json`, then plugins by name, then the project's `hooks.json`. |

## Not in this version

A plugin carries no tool runtime: to provide a tool, write an MCP server. In-process code
extensions (a worker thread talking to the host through a narrow interface) are a separate piece of
work.
