import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { listPluginsSafe, pluginContributions, type Plugin } from "./plugins.js";

/**
 * User commands are prompt templates expanded by the CLI/web composer when the
 * person types `/name args`. Unlike skills, project commands override user
 * commands: a repo should be able to redefine `/review` for itself.
 */
export interface UserCommand {
  name: string;
  description: string;
  argumentHint?: string;
  /** Absolute path to the command's .md file; empty for one Nexon itself offers. */
  path: string;
  source: "builtin" | "nexon" | "plugin" | "project";
  body: string;
  error?: string;
}

/**
 * The commands Nexon itself offers, in every folder. Each is a prompt like any other command's: the
 * model reads it and decides how to go about it. A file of the same name in a commands folder
 * replaces one, as a project may redefine `/review`.
 */
const BUILTIN_COMMANDS: UserCommand[] = [
  {
    name: "init",
    description: "Write AGENTS.md for this project: what it is, how to build, test and run it",
    path: "",
    source: "builtin",
    body: [
      "Write an AGENTS.md file at the root of this project for an agent that will work here later.",
      "Read what the project already has — its README, its build and test scripts, its existing",
      "conventions — and if an AGENTS.md exists, update it rather than replace what is still true.",
      "Keep it under 40 lines: what the project is, the commands to build, test and run it, and the",
      "conventions to follow. Do not describe files an agent can read for itself.",
    ].join("\n"),
  },
  {
    name: "team",
    description: "Start or use an Agent Team: delegate to persistent Worker sessions",
    argumentHint: "[team template] [task]",
    path: "",
    source: "builtin",
    body: [
      "The person invoked /team: they want an Agent Team, with this conversation as the Lead and",
      "persistent Worker sessions for the work. Workers are real, independent sessions — not one-off",
      "sub-agents; use the team tools (start_team, create_workers, send_to_worker, interrupt_worker,",
      "list_workers, team_control) rather than the agent tool for them. Tool confirmation and the",
      "permission mode still apply; never bypass a confirmation card.",
      "If the words after the command begin with the name or alias of an enabled saved team template, open the team",
      "with that template's saved_team_id; otherwise plan the team yourself from the task: choose 1-3 Worker roles,",
      "create them in one create_workers call, and dispatch their work with send_to_worker. When a task is clear,",
      "do not ask the person whether to create Workers or to approve a role plan — only ask when the task itself is missing.",
      "When tasks are given, plan briefly and dispatch them with send_to_worker (queue by default;",
      "steer only corrections; interrupt_worker to replace a running task). Create Workers only when",
      "the request needs them and batch creation in one create_workers call.",
      "When nothing follows the command, ask what the person wants the team to do instead of creating Workers blindly.",
      "Do not use team tools for a request that only asks for a one-off sub-agent.",
      "",
      "Arguments: $ARGUMENTS",
    ].join("\n"),
  },
  {
    name: "browser",
    description: "Use the browser tool for a web task (not computer use)",
    argumentHint: "instruction or url",
    path: "",
    source: "builtin",
    body: [
      "The person invoked /browser to handle a web task with the `browser` tool, not with",
      "`computer` desktop control. Use `browser` for web pages and web tasks: open, read, click, type,",
      "scroll, back, forward, reload, wait and stop (let Settings choose the default target unless the",
      "person explicitly asks for built-in, Chrome, or Edge). Never use `computer` to drive a desktop",
      "browser for this request; the existing URL restrictions, approvals and permission mode still apply.",
      "If an instruction or URL is given below, act on it with `browser`; keep each step small and",
      "read the result before the next action.",
      "If nothing is given, ask which page or task the person wants, or open a browser page and",
      "wait for their address or instruction.",
      "",
      "Instruction: $ARGUMENTS",
    ].join("\n"),
  },
  {
    name: "compact",
    description: "Have the model summarize the conversation so far and shorten its own context",
    path: "",
    source: "builtin",
    body: [
      "Your context is getting long. Summarize the conversation so far — the goal, what was decided,",
      "what was changed, and what is still open — then replace the older messages in your context",
      "file with that summary, keeping the most recent exchange intact, and continue from there.",
    ].join("\n"),
  },
  {
    name: "goal",
    description: "Keep one objective for this conversation across turns, with the caps you stated",
    argumentHint: "objective",
    path: "",
    source: "builtin",
    body: [
      "This command is about the goal of this conversation, which the goal tool keeps across turns.",
      "When words follow the command, they are the objective: call the goal tool with action \"set\" and",
      "those words as the objective, exactly as the person wrote them. Put a cap on it only when the",
      "objective states a number of hours, tokens or requests, and only the caps it states. Then begin",
      "working toward it in this same reply.",
      "When nothing follows, or the words only ask what the goal is, call the goal tool with action \"get\"",
      "and tell the person the objective, its status, and how much of each cap has been used.",
      "When the words say the work is finished, call the goal tool with action \"status\" and status",
      "\"complete\" only if the evidence shows every part of the objective is done; otherwise say what",
      "is left and keep the goal active.",
      "When the words say to set the goal aside for now, call \"pause\"; to pick it up again, \"resume\";",
      "to change what it asks or its caps, \"edit\" with the new objective or caps (usage is kept); to",
      "drop it entirely, \"clear\".",
      "",
      "Person's arguments: $ARGUMENTS",
    ].join("\n"),
  },
  {
    name: "computer",
    description: "Drive a desktop GUI application or desktop browser",
    argumentHint: "instruction",
    path: "",
    source: "builtin",
    body: [
      "The person invoked /computer to drive a desktop GUI application (or a desktop browser when requested) using the `computer` tool.",
      "If an instruction is given below: the batch drives the visible desktop with the real mouse and keyboard. Launch the target GUI app if it is not open, inspect the current screen with a `tree` + `screenshot` batch, and prefer `invoke` / `set_value` or element-table `element_id` actions, falling back to compact mouse/keyboard batches. The helper refuses input while the person is using the mouse or keyboard, stops (takeover) if physical input or Esc arrives, and never touches Nexon's own window.",
      "If no instruction is given below, inspect the current desktop with a `tree` + `screenshot` batch or ask which GUI task they want to run.",
      "Use `wait` with `until_stable: true` to stop waiting as soon as the UI settles, and check the screenshot and element table after each batch.",
      "Remember: for ordinary web tasks without a desktop-browser request, prefer the built-in `browser` tool; never touch password/credential prompts.",
      "",
      "Instruction: $ARGUMENTS",
    ].join("\n"),
  },
];

interface ParsedCommandFile {
  data: Record<string, unknown>;
  body: string;
  error?: string;
}

interface CommandRoot {
  path: string;
  source: UserCommand["source"];
}

const FRONTMATTER_OPEN = /^---[ \t]*\r?\n/;
const FRONTMATTER_BLOCK = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const PLACEHOLDER = /\$(ARGUMENTS|[1-9])(?!\d)/g;

function nexonHome(opts?: { home?: string }): string {
  return opts?.home ?? process.env.NEXON_HOME ?? path.join(os.homedir(), ".nexon");
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function realpathOrNull(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

function isWithin(rootReal: string, targetReal: string): boolean {
  const rel = path.relative(rootReal, targetReal);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Commands may omit frontmatter: the body alone is a complete template. Only a
 * present-but-broken block is an error.
 */
function parseFrontmatter(text: string): ParsedCommandFile {
  if (!FRONTMATTER_OPEN.test(text)) return { data: {}, body: text };
  const match = FRONTMATTER_BLOCK.exec(text);
  if (!match) return { data: {}, body: text, error: "unterminated YAML frontmatter (no closing '---')" };
  const body = text.slice(match[0].length);
  let parsed: unknown;
  try {
    parsed = parseYaml(match[1]);
  } catch (err) {
    return { data: {}, body, error: `invalid YAML frontmatter: ${errorMessage(err)}` };
  }
  if (parsed === null || parsed === undefined) return { data: {}, body };
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    return { data: {}, body, error: "YAML frontmatter must be a mapping of field names to values" };
  }
  return { data: parsed as Record<string, unknown>, body };
}

function readCommandFile(file: string, name: string, source: UserCommand["source"]): UserCommand {
  const base: UserCommand = { name, description: "", path: file, source, body: "" };
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    return { ...base, error: `cannot read command file: ${errorMessage(err)}` };
  }
  const frontmatter = parseFrontmatter(text);
  const description = typeof frontmatter.data.description === "string" ? frontmatter.data.description.trim() : "";
  const hint = frontmatter.data["argument-hint"];
  const argumentHint = typeof hint === "string" && hint.trim() !== "" ? hint.trim() : undefined;
  return {
    ...base,
    description,
    ...(argumentHint ? { argumentHint } : {}),
    body: frontmatter.body,
    ...(frontmatter.error ? { error: frontmatter.error } : {}),
  };
}

function scanRoot(root: string, source: UserCommand["source"]): UserCommand[] {
  const rootReal = realpathOrNull(root);
  if (!rootReal) return []; // missing directory is normal: no commands installed
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  const commands: UserCommand[] = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(".md")) continue;
    const file = path.join(root, entry.name);
    const fileReal = realpathOrNull(file);
    if (!fileReal) continue; // broken symlink or vanished entry
    let stat: fs.Stats;
    try {
      stat = fs.statSync(fileReal);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    const name = entry.name.slice(0, -3);
    if (!name) continue;
    if (!isWithin(rootReal, fileReal)) {
      commands.push({
        name,
        description: "",
        path: file,
        source,
        body: "",
        error: `skipped '${entry.name}': resolved path ${fileReal} is outside command root ${rootReal}`,
      });
      continue;
    }
    commands.push(readCommandFile(file, name, source));
  }
  return commands;
}

/** Discovered commands, sorted by name. Later roots (project) override earlier ones, and every folder overrides what Nexon offers. */
export function listCommands(opts?: {
  cwd?: string;
  home?: string;
  /** Only a trusted folder's project plugins contribute; project command folders themselves are unchanged. */
  trusted?: boolean;
  /** A snapshot to use instead of reading the plugins again. */
  plugins?: Plugin[];
}): UserCommand[] {
  const cwd = path.resolve(opts?.cwd ?? process.cwd());
  const roots: CommandRoot[] = [
    { path: path.join(nexonHome(opts), "commands"), source: "nexon" },
  ];
  // A plugin's commands override the person's own file of the same name, as a folder's would;
  // the project's own folder still overrides both, which is the rule every root below keeps.
  const plugins = opts?.plugins ?? listPluginsSafe({
    cwd,
    home: nexonHome(opts),
    trusted: opts?.trusted === true,
  });
  for (const root of pluginContributions(plugins).commandRoots) {
    roots.push({ path: root, source: "plugin" });
  }
  roots.push({ path: path.join(cwd, ".nexon", "commands"), source: "project" });

  const byName = new Map<string, UserCommand>();
  for (const command of BUILTIN_COMMANDS) byName.set(command.name, command);
  const seenRoots = new Set<string>();
  for (const root of roots) {
    const key = path.resolve(root.path);
    if (seenRoots.has(key)) continue;
    seenRoots.add(key);
    for (const command of scanRoot(root.path, root.source)) byName.set(command.name, command);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Replaces `$ARGUMENTS` with the raw argument string and `$1..$9` with
 * whitespace-separated positions. Missing positions become empty strings. The
 * single pass avoids re-expanding placeholders that appear inside the user's
 * own arguments.
 */
export function expandCommand(command: UserCommand, args: string): string {
  const raw = args.trim();
  const positional = raw === "" ? [] : raw.split(/\s+/);
  return command.body.replace(PLACEHOLDER, (_match, key: string) => {
    if (key === "ARGUMENTS") return raw;
    return positional[Number(key) - 1] ?? "";
  });
}
