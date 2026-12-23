/**
 * Named sub-agents: the two the harness always knows, the ones the person installed in
 * `settings.json`, and the ones an enabled plugin's agent files bring. A name is what the model
 * types on the delegation command line, so every field here is bounded and the whole list is
 * validated before it is written.
 */

import fs from "node:fs";
import path from "node:path";
import { parseFrontmatter } from "./frontmatter.js";
import { listPluginsSafe, pluginContributions, type Plugin, type PluginManifest, type PluginOptions } from "./plugins.js";
import { getProvider } from "./providers/store.js";
import { loadSettings } from "./session.js";
import { isReasoningChoice, REASONING_EFFORTS, type ReasoningChoice } from "./types.js";

/** What the model may type after `--subagent`. */
const NAME_PATTERN = /^[a-zA-Z0-9-]{3,50}$/;
const MAX_SUBAGENTS = 20;
const MAX_DESCRIPTION = 300;
/**
 * The description of a plugin's agent file. It is written by the plugin, not typed on a command
 * line, and the established ones explain when to use the agent with examples, so it is longer
 * than an installed one's.
 */
const MAX_FILE_DESCRIPTION = 4000;
const MAX_NAME = 200;
const MAX_INSTRUCTIONS = 8000;
const MAX_TOOLS = 32;
/** An agent file larger than this is not read: its instructions are bounded well below. */
const MAX_FILE_BYTES = 256 * 1024;
/**
 * How many sub-agents one plugin may bring. Each one's description is in the shell tool's text
 * on every call, so a folder of many files would grow every request.
 */
const MAX_PLUGIN_AGENTS = 16;
/**
 * How many agent files of one plugin are opened at all. A folder of files that cannot be used
 * costs a read each, on every session start and on every listing of the extensions page.
 */
const MAX_PLUGIN_AGENT_FILES = 64;
/** Covers both a built-in tool name and an MCP tool's `mcp__<server>__<tool>`. */
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

/**
 * The tool names a plugin's agent file may name, by the name this host gives the same tool. Such
 * files are written for several hosts, each with its own names. One with no counterpart here is
 * left out, so an agent ends up with fewer tools than it asked for, never with a different one.
 */
const TOOL_ALIASES: Readonly<Record<string, string>> = {
  read: "read",
  edit: "edit",
  multiedit: "edit",
  write: "write",
  grep: "grep",
  glob: "find",
  ls: "find",
  webfetch: "fetch",
  websearch: "websearch",
  bash: "bash",
  shell: "bash",
};

/** One sub-agent as it reaches a run: everything except where it sends to. */
export interface SubagentDefinition {
  name: string;
  description: string;
  /** Tool names it may use; null means every tool. */
  tools: string[] | null;
  instructions: string;
  /** Whether the project's instruction files (AGENTS.md / CLAUDE.md) are listed in its prompt too. */
  inheritInstructions?: boolean;
}

/**
 * A sub-agent as a run sees it: the built-in or installed fields, with any override applied.
 * `plugin` names the plugin whose agent file it comes from.
 */
export interface SubagentProfile extends SubagentDefinition {
  model?: string;
  provider?: string;
  effort?: ReasoningChoice;
  builtIn: boolean;
  plugin?: string;
  /** True unless the person turned project instruction inheritance off for this sub-agent. */
  inheritInstructions: boolean;
}

/** One agent file of a plugin, as it turned out when read. */
export interface AgentFileSlot {
  /** The plugin the file belongs to. */
  plugin: string;
  /** The file, relative to the plugin folder, with `/` separators. */
  file: string;
  /** The sub-agent as a run sees it; null when the file contributes nothing. */
  profile: SubagentProfile | null;
  /** Why the file contributes nothing: it cannot be read, it is not valid, or its name is taken. */
  problem: string | null;
}

/** One installed sub-agent, as stored in `settings.json`. */
export interface SubagentSetting {
  name: string;
  description: string;
  model?: string;
  provider?: string;
  effort?: ReasoningChoice;
  tools?: string[];
  instructions?: string;
  /** False stops the project's AGENTS.md / CLAUDE.md list from reaching this sub-agent. */
  inherit_instructions?: boolean;
}

/** Where a built-in sub-agent sends to; every other field is fixed by the built-in. */
export interface SubagentOverride {
  model?: string;
  provider?: string;
  effort?: ReasoningChoice;
}

/**
 * Role → tool ceiling. Every assembly path (in-process delegation and the shell's `--subagent`)
 * calls these pure functions, so the same role can never get two different tool surfaces.
 * Exploration and verification still hold the command line; "read-only" is enforced by their
 * prompt and the permission layer, not by removing `bash`.
 */
export type SubagentRole = "execute" | "explore" | "verify";

/** Every built-in tool name a sub-agent can hold, in the prompt's stable order. */
export const SUBAGENT_ALL_TOOLS: readonly string[] = [
  "agent", "send_message", "goal", "task", "ask", "render_widget", "present_plan", "update_steps",
  "computer", "browser", "bash", "code", "read", "write", "edit", "grep", "find",
  "fetch", "websearch", "memory", "skill_search", "session_search", "schedule", "plugin",
  "review", "tool_search",
];

const SUBAGENT_DELEGATION_TOOLS: ReadonlySet<string> = new Set(["agent", "send_message"]);
const SUBAGENT_READ_ONLY_EXCLUDED: ReadonlySet<string> = new Set([
  "write", "edit", "agent", "send_message", "ask", "computer", "browser", "plugin",
]);

export const SUBAGENT_EXECUTE_CEILING: readonly string[] = SUBAGENT_ALL_TOOLS
  .filter((name) => !SUBAGENT_DELEGATION_TOOLS.has(name));
export const SUBAGENT_READ_ONLY_CEILING: readonly string[] = SUBAGENT_ALL_TOOLS
  .filter((name) => !SUBAGENT_READ_ONLY_EXCLUDED.has(name));

export const SUBAGENT_ROLE_CEILINGS: Readonly<Record<SubagentRole, readonly string[]>> = {
  execute: SUBAGENT_EXECUTE_CEILING,
  explore: SUBAGENT_READ_ONLY_CEILING,
  verify: SUBAGENT_READ_ONLY_CEILING,
};

/** The ceiling for one role, as a fresh array a caller may hand to an Agent. */
export function subagentToolCeiling(role: SubagentRole): string[] {
  return [...SUBAGENT_ROLE_CEILINGS[role]];
}

/** Alias kept for callers that name the role first. */
export function toolsForSubagentRole(role: SubagentRole): string[] {
  return subagentToolCeiling(role);
}

/** Classify a sub-agent by its name: exploration and verification share the read-only ceiling. */
export function subagentRoleFor(profile: { name?: string } | string): SubagentRole {
  const name = (typeof profile === "string" ? profile : profile.name ?? "").trim().toLowerCase();
  if (name === "explore" || /(?:^|[-_\s])explor\w*(?:$|[-_\s])/.test(name)) return "explore";
  if (/(?:^|[-_\s])(?:verif\w*|review\w*|audit\w*)(?:$|[-_\s])/.test(name)) return "verify";
  return "execute";
}

/** The effective tool list for one profile, capped by its role. Null means every non-delegating tool. */
export function effectiveSubagentTools(profile: SubagentProfile | SubagentDefinition): string[] | null {
  const role = subagentRoleFor(profile);
  const ceiling = subagentToolCeiling(role);
  if (profile.tools === null) return role === "execute" ? null : ceiling;
  if (role === "execute") return profile.tools.filter((name) => !SUBAGENT_DELEGATION_TOOLS.has(name));
  const allowed = new Set(ceiling);
  return profile.tools.filter((name) => allowed.has(name));
}

/** The concrete tool surface reported on `subagent_start` and in sub-agent state. */
export function subagentToolsFor(profile: SubagentProfile | SubagentDefinition): string[] {
  const effective = effectiveSubagentTools(profile);
  if (effective !== null) return effective;
  return subagentToolCeiling(subagentRoleFor(profile));
}

/** What every delegated sub-agent is told about its role, before its profile instructions. */
export const SUBAGENT_IDENTITY =
  "You are a sub-agent working on a delegated task with a fresh context. No person is present in this conversation: do not ask questions or wait for confirmation; complete the task with the tools available, then report what you did, what you found, any checks run, and what remains.";

/**
 * The sub-agents every home has. The general one is the default: a delegation that names none
 * runs it on the default worker model. `explore` exists so a broad search can be delegated
 * without write or edit tools.
 */
export const BUILTIN_SUBAGENTS: readonly SubagentDefinition[] = [
  {
    name: "general-purpose",
    description: "General-purpose sub-agent for multi-step tasks: it searches, reads, changes files and runs commands, then reports back.",
    tools: null,
    instructions: "",
  },
  {
    name: "explore",
    description: "Read-only sub-agent for broad searches: it locates code and answers from what it reads, and changes nothing.",
    tools: [...SUBAGENT_READ_ONLY_CEILING],
    instructions: "You are a search sub-agent. Read and search only; do not write, edit or run commands that change anything. You may run commands to inspect the project, but keep them read-only. Report what you found with file paths and line numbers, then stop.",
  },
];

export function isBuiltinSubagent(name: string): boolean {
  return BUILTIN_SUBAGENTS.some((row) => row.name === name);
}

/** Whether a name is taken by a built-in, ignoring case: `Explore` must not be installed. */
function isBuiltinSubagentName(name: string): boolean {
  const wanted = name.trim().toLowerCase();
  return BUILTIN_SUBAGENTS.some((row) => row.name.toLowerCase() === wanted);
}

/** Free text as one line: control characters and line breaks become spaces, then collapse. */
export function singleLine(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();
}

/** A model name as stored: one line, bounded, and never carrying a control character into a report. */
function modelOfSetting(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const line = typeof value === "string" ? singleLine(value) : "";
  if (!line || line.length > MAX_NAME) {
    throw new Error(`A sub-agent's model must be a non-empty name of at most ${MAX_NAME} characters.`);
  }
  return line;
}

function text(value: unknown, max: number, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(`${label} must be a non-empty name of at most ${max} characters.`);
  }
  return value.trim();
}

function effortOf(value: unknown): ReasoningChoice | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isReasoningChoice(value)) {
    throw new Error(`A sub-agent's effort must be one of ${REASONING_EFFORTS.join(", ")}, off.`);
  }
  return value;
}

function toolsOf(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_TOOLS) {
    throw new Error(`A sub-agent's tools must be a list of 1 to ${MAX_TOOLS} names.`);
  }
  return value.map((entry) => {
    if (typeof entry !== "string" || !TOOL_NAME_PATTERN.test(entry)) {
      throw new Error("A sub-agent's tool names may only hold letters, digits, underscores and hyphens.");
    }
    return entry;
  });
}

/** Instructions as stored: line breaks normalized to `\n`, the control characters that cannot appear in them dropped. */
function normalizeInstructions(value: string): string {
  return value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "");
}

function instructionsOf(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length > MAX_INSTRUCTIONS) {
    throw new Error(`A sub-agent's instructions must be at most ${MAX_INSTRUCTIONS} characters.`);
  }
  // Multi-line instructions are a real shape; only the control characters that cannot appear in
  // them are dropped.
  const text = normalizeInstructions(value);
  return text.trim() ? text : undefined;
}

/**
 * A provider a run can actually reach. A profile that is missing or switched off would make the
 * sub-agent fail the moment it starts, so it is refused where the list is written, not later.
 */
function checkProvider(home: string, id: string): void {
  const profile = getProvider(home, id);
  if (profile === null || profile.enabled === false) {
    throw new Error("A sub-agent's provider must be a provider that is stored and switched on.");
  }
}

function parseSetting(row: unknown, home: string, requireProvider: boolean): SubagentSetting {
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    throw new Error("Each installed sub-agent must be an object.");
  }
  const record = row as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name.trim() : "";
  if (!NAME_PATTERN.test(name)) {
    throw new Error("A sub-agent's name must be 3 to 50 letters, digits or hyphens.");
  }
  if (isBuiltinSubagentName(name)) {
    throw new Error(`"${name}" is a built-in sub-agent name.`);
  }
  const description = typeof record.description === "string" ? singleLine(record.description) : "";
  if (!description || description.length > MAX_DESCRIPTION) {
    throw new Error(`A sub-agent needs a description of at most ${MAX_DESCRIPTION} characters.`);
  }
  const model = modelOfSetting(record.model);
  const provider = text(record.provider, MAX_NAME, "A sub-agent's provider");
  if (provider !== undefined && requireProvider) checkProvider(home, provider);
  const effort = effortOf(record.effort);
  const tools = toolsOf(record.tools);
  const instructions = instructionsOf(record.instructions);
  const inheritRaw = record.inherit_instructions;
  if (inheritRaw !== undefined && typeof inheritRaw !== "boolean") {
    throw new Error("A sub-agent's inherit_instructions must be a boolean.");
  }
  const inheritInstructions = inheritRaw === undefined ? true : inheritRaw;
  return {
    name,
    description,
    ...(model !== undefined ? { model } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(instructions !== undefined ? { instructions } : {}),
    ...(inheritInstructions ? {} : { inherit_instructions: false }),
  };
}

/** The installed list after shape checks; a hand-edited malformed entry is ignored. */
function readSettings(home: string): SubagentSetting[] {
  const raw = loadSettings(home).subagents;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: SubagentSetting[] = [];
  for (const row of raw) {
    if (out.length >= MAX_SUBAGENTS) break;
    let entry: SubagentSetting;
    try {
      // A stale provider stays readable here: the page must show what is on disk, and a run that
      // names the sub-agent is the place a missing profile is reported, not a silent fallback.
      entry = parseSetting(row, home, false);
    } catch {
      continue;
    }
    if (seen.has(entry.name)) continue;
    seen.add(entry.name);
    out.push(entry);
  }
  return out;
}

function readOverrides(home: string): Record<string, SubagentOverride> {
  const raw = loadSettings(home).subagent_overrides;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, SubagentOverride> = {};
  for (const [name, row] of Object.entries(raw as Record<string, unknown>)) {
    if (!isBuiltinSubagent(name)) continue;
    // The general sub-agent has one source: `worker_model`, `worker_provider` and `worker_effort`.
    // An old or hand-edited override for it is ignored rather than shadowing those fields.
    if (name === "general-purpose") continue;
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const record = row as Record<string, unknown>;
    try {
      const model = modelOfSetting(record.model);
      const provider = text(record.provider, MAX_NAME, "A sub-agent's provider");
      const effort = effortOf(record.effort);
      if (model === undefined && provider === undefined && effort === undefined) continue;
      out[name] = {
        ...(model !== undefined ? { model } : {}),
        ...(provider !== undefined ? { provider } : {}),
        ...(effort !== undefined ? { effort } : {}),
      };
    } catch {
      continue;
    }
  }
  return out;
}

/** The installed sub-agents as the page reads them. */
export function installedSubagents(home: string): SubagentSetting[] {
  return readSettings(home);
}

/** What the person changed about the built-in sub-agents. */
export function installedSubagentOverrides(home: string): Record<string, SubagentOverride> {
  return readOverrides(home);
}

function profileOf(definition: SubagentDefinition, builtIn: boolean, override?: SubagentOverride): SubagentProfile {
  return {
    name: definition.name,
    description: definition.description,
    tools: definition.tools === null ? null : [...definition.tools],
    instructions: definition.instructions,
    inheritInstructions: definition.inheritInstructions !== false,
    ...(override?.model !== undefined ? { model: override.model } : {}),
    ...(override?.provider !== undefined ? { provider: override.provider } : {}),
    ...(override?.effort !== undefined ? { effort: override.effort } : {}),
    builtIn,
  };
}

/* -------------------------------------------------------------------------- */
/* plugin agent files                                                          */
/* -------------------------------------------------------------------------- */

/** The tool list an agent file declares, or null when it declares none. */
function fileTools(value: unknown): string[] | null | string {
  if (value === undefined || value === null) return null;
  // Both shapes are in use: a comma-separated line, or a list.
  const names = (typeof value === "string" ? value.split(",") : Array.isArray(value) ? value : [])
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== "");
  if (names.length === 0) return "tools must be a list of tool names";
  const mapped: string[] = [];
  for (const name of names) {
    const own = TOOL_ALIASES[name];
    if (own !== undefined && !mapped.includes(own)) mapped.push(own);
  }
  if (mapped.length === 0) return "it names only tools this host does not have";
  return mapped.length > MAX_TOOLS ? `it names more than ${MAX_TOOLS} tools` : mapped;
}

function readAgentFile(plugin: Plugin, file: string, taken: Set<string>): AgentFileSlot {
  const slot: AgentFileSlot = {
    plugin: plugin.name,
    file: path.relative(plugin.dir, file).split(path.sep).join("/"),
    profile: null,
    problem: null,
  };
  const refuse = (problem: string): AgentFileSlot => ({ ...slot, problem });
  let text: string;
  try {
    // The entry was already seen to be a regular file, so a link is not followed here.
    if (fs.statSync(file).size > MAX_FILE_BYTES) {
      return refuse(`the file is larger than ${MAX_FILE_BYTES} bytes`);
    }
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    return refuse(`cannot read the file: ${err instanceof Error ? err.message : String(err)}`);
  }
  const frontmatter = parseFrontmatter(text);
  if (frontmatter.error) return refuse(frontmatter.error);

  const name = typeof frontmatter.data.name === "string" ? frontmatter.data.name.trim() : path.basename(file, ".md");
  if (!NAME_PATTERN.test(name)) {
    return refuse(`the name "${singleLine(name).slice(0, 60)}" must be 3 to 50 letters, digits or hyphens`);
  }
  // The same two rules installation has: a built-in's name is never taken, and neither is a name
  // already in the list, which holds an installed sub-agent and an earlier plugin's file alike.
  if (isBuiltinSubagentName(name)) return refuse(`"${name}" is a built-in sub-agent name`);
  if (taken.has(name)) return refuse(`another sub-agent is already named "${name}"`);

  const description = typeof frontmatter.data.description === "string" ? singleLine(frontmatter.data.description) : "";
  if (description === "") return refuse("needs a description");
  if (description.length > MAX_FILE_DESCRIPTION) {
    return refuse(`the description is longer than ${MAX_FILE_DESCRIPTION} characters`);
  }
  const tools = fileTools(frontmatter.data.tools);
  if (typeof tools === "string") return refuse(`tools: ${tools}`);
  const instructions = normalizeInstructions(frontmatter.body);
  if (instructions.length > MAX_INSTRUCTIONS) {
    return refuse(`the instructions are longer than ${MAX_INSTRUCTIONS} characters`);
  }

  // A file's `model`, `provider` and `effort` are not read: files written for other hosts name a
  // model by that host's alias, so the sub-agent runs on the worker model, as an installed one
  // without a model does.
  taken.add(name);
  return {
    ...slot,
    profile: {
      name,
      description,
      tools,
      instructions,
      inheritInstructions: true,
      builtIn: false,
      plugin: plugin.name,
    },
  };
}

/**
 * The agent files of enabled plugins that load, in the order the host would offer them. `taken`
 * holds the names that come first — the built-ins and the installed ones — and grows with every
 * file accepted here, so between two plugins the first by plugin name wins a shared name.
 */
export function agentFileSlots(plugins: Plugin[], taken: Set<string>): AgentFileSlot[] {
  const slots: AgentFileSlot[] = [];
  const active = plugins
    .filter((plugin) => plugin.enabled && plugin.blocked === undefined)
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const plugin of active) {
    let offered = 0;
    let read = 0;
    let firstUnread: string | null = null;
    for (const root of pluginContributions([plugin]).agentRoots) {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        // Only the plugin's own `.md` files are agents; a link is not the plugin's file.
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
        const file = path.join(root, entry.name);
        const relative = path.relative(plugin.dir, file).split(path.sep).join("/");
        if (offered >= MAX_PLUGIN_AGENTS) {
          slots.push({ plugin: plugin.name, file: relative, profile: null, problem: `the plugin brings more than ${MAX_PLUGIN_AGENTS} agents; this one is not read` });
          continue;
        }
        // A folder of files that cannot be used would be read in full on every session start and
        // listed one line each. Past the bound one line says so for all of them.
        if (read >= MAX_PLUGIN_AGENT_FILES) {
          firstUnread ??= relative;
          continue;
        }
        read += 1;
        const slot = readAgentFile(plugin, file, taken);
        if (slot.profile !== null) offered += 1;
        slots.push(slot);
      }
    }
    if (firstUnread !== null) {
      slots.push({
        plugin: plugin.name,
        file: firstUnread,
        profile: null,
        problem: `more than ${MAX_PLUGIN_AGENT_FILES} agent files were read and none more are; this one and the rest are not read`,
      });
    }
  }
  return slots;
}

/** The names a plugin's file cannot have: the built-ins' and the installed sub-agents'. */
export function takenSubagentNames(home: string): Set<string> {
  return new Set([
    ...BUILTIN_SUBAGENTS.map((row) => row.name),
    ...readSettings(home).map((row) => row.name),
  ]);
}

/** The agent files of one folder that is not installed yet, as a preview reads them. */
export function agentFilesOf(dir: string, manifest: PluginManifest, taken: Set<string>): AgentFileSlot[] {
  return agentFileSlots([{ name: manifest.name, version: manifest.version, dir, scope: "user", enabled: true, source: "", manifest }], taken);
}

/** Reads an agent folder the way the sub-agent module would, for a source that is not installed yet. */
export function pluginAgentsHook(home: string): NonNullable<PluginOptions["agents"]> {
  return (root, manifest) => {
    const slots = agentFilesOf(root, manifest, takenSubagentNames(home));
    return {
      names: slots.flatMap((slot) => (slot.profile !== null ? [slot.profile.name] : [])),
      problems: slots.flatMap((slot) => (slot.problem !== null ? [`${slot.file}: ${slot.problem}`] : [])),
    };
  };
}

/**
 * The sub-agents a model can name: the built-ins first, then the installed ones, then those of
 * the user's enabled plugins. Read once per session so the model is told the same list for the
 * whole conversation.
 */
export function listSubagents(home: string, opts?: { plugins?: Plugin[] }): SubagentProfile[] {
  const overrides = readOverrides(home);
  const list: SubagentProfile[] = [
    ...BUILTIN_SUBAGENTS.map((row) => profileOf(row, true, overrides[row.name])),
    ...readSettings(home).map((row) => profileOf(
      {
        name: row.name,
        description: row.description,
        tools: row.tools ?? null,
        instructions: row.instructions ?? "",
        inheritInstructions: row.inherit_instructions !== false,
      },
      false,
      { model: row.model, provider: row.provider, effort: row.effort },
    )),
  ];
  // A plugin's file gives way to every name above it. Only the user's own plugins are read: a
  // delegation names its sub-agent in a child process that has not decided whether the folder is
  // trusted, so a project plugin's agents are not offered here.
  const taken = new Set(list.map((row) => row.name));
  const plugins = opts?.plugins ?? listPluginsSafe({ home });
  for (const slot of agentFileSlots(plugins, taken)) {
    if (slot.profile !== null) list.push(slot.profile);
  }
  return list;
}

/** One name as a run sees it, or null when the name belongs to no built-in, installed or plugin sub-agent. */
export function resolveSubagent(home: string, name: string, opts?: { plugins?: Plugin[] }): SubagentProfile | null {
  const wanted = name.trim();
  // A built-in name is matched the way installation refuses it: without regard to case.
  const builtin = BUILTIN_SUBAGENTS.find((row) => row.name.toLowerCase() === wanted.toLowerCase());
  if (builtin) return profileOf(builtin, true, readOverrides(home)[builtin.name]);
  const installed = readSettings(home).find((row) => row.name === wanted);
  if (installed) {
    return profileOf(
      {
        name: installed.name,
        description: installed.description,
        tools: installed.tools ?? null,
        instructions: installed.instructions ?? "",
        inheritInstructions: installed.inherit_instructions !== false,
      },
      false,
      { model: installed.model, provider: installed.provider, effort: installed.effort },
    );
  }
  return listSubagents(home, opts).find((row) => row.plugin !== undefined && row.name === wanted) ?? null;
}

/**
 * The `subagents` setting, refused as a whole unless every entry is usable: saving a list with one
 * bad row would leave the page showing a sub-agent a run cannot start. `null` and `[]` clear it.
 */
export function validateSubagents(value: unknown, home: string): SubagentSetting[] | null {
  if (value === null) return null;
  if (!Array.isArray(value)) throw new Error("subagents must be a list of sub-agents.");
  if (value.length === 0) return null;
  if (value.length > MAX_SUBAGENTS) throw new Error(`At most ${MAX_SUBAGENTS} sub-agents can be installed.`);
  const seen = new Set<string>();
  const out: SubagentSetting[] = [];
  for (const row of value) {
    const entry = parseSetting(row, home, true);
    if (seen.has(entry.name)) throw new Error(`Two sub-agents cannot share the name "${entry.name}".`);
    seen.add(entry.name);
    out.push(entry);
  }
  return out;
}

/**
 * The `subagent_overrides` setting. Only a built-in other than the general one can be overridden,
 * and only where it sends to; `null` and `{}` clear it. The general sub-agent's model, provider
 * and effort have exactly one source: `worker_model`, `worker_provider`, `worker_effort`.
 */
export function validateSubagentOverrides(value: unknown, home: string): Record<string, SubagentOverride> | null {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("subagent_overrides must be an object keyed by a built-in sub-agent name.");
  }
  const out: Record<string, SubagentOverride> = {};
  for (const [name, row] of Object.entries(value as Record<string, unknown>)) {
    if (!isBuiltinSubagent(name)) {
      // The key comes from the page, so it is echoed for the person to find it; it is made one
      // line and cut, so a huge or control-bearing key cannot forge or flood the response.
      throw new Error(`"${singleLine(name).slice(0, 40)}" is not a built-in sub-agent.`);
    }
    if (name === "general-purpose") {
      throw new Error('"general-purpose" is configured by worker_model, worker_provider and worker_effort, not by an override.');
    }
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new Error(`The override for "${name}" must be an object.`);
    }
    const record = row as Record<string, unknown>;
    const model = modelOfSetting(record.model);
    const provider = text(record.provider, MAX_NAME, "A sub-agent's provider");
    if (provider !== undefined) checkProvider(home, provider);
    const effort = effortOf(record.effort);
    if (model === undefined && provider === undefined && effort === undefined) continue;
    out[name] = {
      ...(model !== undefined ? { model } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(effort !== undefined ? { effort } : {}),
    };
  }
  return Object.keys(out).length ? out : null;
}
