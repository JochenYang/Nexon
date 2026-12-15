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
    description: "Drive a desktop GUI application or desktop browser on the shadow desktop",
    argumentHint: "instruction",
    path: "",
    source: "builtin",
    body: [
      "The person invoked /computer to drive a desktop GUI application (or a desktop browser when requested) using the `computer` tool.",
      "If an instruction is given below, start on the shadow desktop (default): launch the target GUI app if needed (for Chrome/Edge when the person already has it open on their main desktop, pass a dedicated `--user-data-dir` so the new window stays on the shadow desktop), inspect controls with `tree` (passing `window` brings that window to the top and lists all visible windows in z-order) and prefer `invoke` / `set_value` or compact mouse/keyboard batches.",
      "If a modern custom-rendered app (e.g., WeChat 4.0, QQ Music, UWP/WinUI) exposes no usable `tree` controls and ignores shadow-desktop clicks/typing, switch to `foreground: true` with small focused batches (which asks the person before touching the live desktop and yields immediately if the user moves the mouse, types, or presses Esc). When switching to `foreground: true`, ALWAYS capture a fresh `foreground: true` `screenshot` (or `tree` with `window` to restore/focus an existing minimized foreground window) BEFORE clicking coordinates — never reuse shadow-desktop coordinates on the live screen. Use `wait` with `until_stable: true` to stop waiting as soon as the UI settles.",
      "If no instruction is given below, inspect the current shadow desktop with a `tree` + `screenshot` batch or ask which GUI task they want to run.",
      "Do not inspect processes via `bash` (`Get-Process` lists main-desktop processes, not shadow-desktop windows); use `tree` to see what windows exist on the shadow desktop.",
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
