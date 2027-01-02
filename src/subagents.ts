/**
 * Named sub-agents: the two the harness always knows, the person's own in `<home>/agents/*.md`
 * (the settings page edits exactly those files), and the ones an enabled plugin's agent files
 * bring. A name is what the model types on the delegation command line, so every field here is
 * bounded and a list written from the page is validated before any file is touched.
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { parseFrontmatter } from "./frontmatter.js";
import { listPluginsSafe, pluginContributions, type Plugin, type PluginManifest, type PluginOptions } from "./plugins.js";
import { getProvider } from "./providers/store.js";
import { loadSettings, saveSettings } from "./session.js";
import { isReasoningChoice, REASONING_EFFORTS, type ReasoningChoice } from "./types.js";
import { stringify as stringifyYaml } from "yaml";

/** What the model may type after `--subagent`. */
const NAME_PATTERN = /^[a-zA-Z0-9-]{3,50}$/;
/**
 * One description, from any source. It travels in the agent tool's text on every request, where
 * the total budget in `prompt.ts` bounds the list as a whole; a single description may still
 * explain at length when to use the agent.
 */
const MAX_DESCRIPTION = 4000;
const MAX_NAME = 200;
const MAX_INSTRUCTIONS = 8000;
const MAX_TOOLS = 32;
/** An agent file larger than this is not read: its instructions are bounded well below. */
const MAX_FILE_BYTES = 256 * 1024;
/**
 * How many agent files of one plugin are opened at all. A folder of files that cannot be used
 * costs a read each, on every session start and on every listing of the extensions page. This
 * bounds reading, not how many agents a plugin may offer: the prompt budget bounds the latter.
 */
const MAX_PLUGIN_AGENT_FILES = 64;
/** The same reading bound for the person's own folder, which the settings page listing also reads. */
const MAX_DIR_AGENT_FILES = 256;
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
  find: "find",
  webfetch: "fetch",
  fetch: "fetch",
  websearch: "websearch",
  memory: "memory",
  session_search: "session_search",
  bash: "bash",
  shell: "bash",
};

/** Explicit capability tier for a sub-agent, independent of the name-based role fallback. */
export type SubagentAccess = "inspect" | "verify" | "edit";

/** One sub-agent as it reaches a run: everything except where it sends to. */
export interface SubagentDefinition {
  name: string;
  description: string;
  /** Tool names it may use; null means every tool. */
  tools: string[] | null;
  instructions: string;
  /** Whether the project's instruction files (AGENTS.md / CLAUDE.md) are listed in its prompt too. */
  inheritInstructions?: boolean;
  /**
   * Explicit capability tier. Absent keeps the old name-based role ceiling; when present, the
   * effective tool set is this tier's ceiling intersected with `tools`.
   */
  access?: SubagentAccess;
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
  /** True when the profile comes from the person's own `<home>/agents` folder. */
  dir?: boolean;
  /** The folder file a directory profile was read from, by name; absent for other sources. */
  file?: string;
  /** True unless the person turned project instruction inheritance off for this sub-agent. */
  inheritInstructions: boolean;
}

/** Where a profile comes from, as the sub-agentry API reports it. */
export type SubagentSource = "builtin" | "dir" | "plugin";

/** The source of one profile: built-in first, then the person's folder, then a plugin's file. */
export function subagentSourceOf(profile: SubagentProfile): SubagentSource {
  if (profile.builtIn) return "builtin";
  if (profile.plugin !== undefined) return "plugin";
  return "dir";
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
  /** Explicit capability tier; absent keeps the old name-based role ceiling. */
  access?: SubagentAccess;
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
  "review", "tool_search", "code_index_status", "code_index_lookup", "code_index_map",
];

/** Every built-in tool name, for recognizing a directory file that names this host's own tools. */
const SUBAGENT_TOOL_NAMES: ReadonlySet<string> = new Set(SUBAGENT_ALL_TOOLS);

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

/**
 * The read-only surface of the strict `inspect` tier: reading and searching only. No shell,
 * script execution, writes or side-effecting external tools, directly or through another tool.
 */
const SUBAGENT_INSPECT_TOOLS: readonly string[] = [
  "read", "grep", "find", "code_index_status", "code_index_lookup", "code_index_map", "tool_search",
];

/**
 * Role ceilings for the explicit capability tiers. `verify` has no isolation capability yet, so
 * running repository code must be handed back to the parent session; until then it shares the
 * read-only `inspect` surface rather than claiming to be read-only while executing code.
 */
export const SUBAGENT_ACCESS_CEILINGS: Readonly<Record<SubagentAccess, readonly string[]>> = {
  inspect: SUBAGENT_INSPECT_TOOLS,
  verify: SUBAGENT_INSPECT_TOOLS,
  edit: SUBAGENT_EXECUTE_CEILING,
};

/** The tool ceiling of one explicit access tier, as a fresh array a caller may hand to an Agent. */
export function accessToolsFor(access: SubagentAccess): string[] {
  return [...SUBAGENT_ACCESS_CEILINGS[access]];
}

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

/** The effective tool list for one profile, capped by its role or explicit access tier. Null means every non-delegating tool. */
export function effectiveSubagentTools(profile: SubagentProfile | SubagentDefinition): string[] | null {
  if (profile.access !== undefined) {
    // The declared tier and the profile's own list intersect. An empty result stays an empty
    // list: falling back to null would mean every tool, the opposite of a restricted role.
    const ceiling = new Set(accessToolsFor(profile.access));
    if (profile.tools === null || profile.tools === undefined) return [...ceiling];
    return profile.tools.filter((name) => ceiling.has(name));
  }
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
  "You are a sub-agent working on a delegated task with a fresh context. No person is present in this conversation: do not ask questions or wait for confirmation; complete the task with the tools available. Report what you did, what you found, the checks you ran, the evidence for each claim, and what remains. For an inference rather than a directly observed fact, state the evidence, your reading, another reading the evidence allows, and how to tell them apart. End a non-trivial report with one line `Fastest check: <one short command or file line>, expect <result>`; skip it for a simple fact.";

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

const SUBAGENT_ACCESS: readonly SubagentAccess[] = ["inspect", "verify", "edit"];

function accessOf(value: unknown): SubagentAccess | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !SUBAGENT_ACCESS.includes(value as SubagentAccess)) {
    throw new Error(`A sub-agent's access must be one of ${SUBAGENT_ACCESS.join(", ")}.`);
  }
  return value as SubagentAccess;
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
  if (typeof value !== "string") {
    throw new Error(`A sub-agent's instructions must be at most ${MAX_INSTRUCTIONS} characters.`);
  }
  // Multi-line instructions are a real shape; only the control characters that cannot appear in
  // them are dropped. The bound judges the text as stored, the way the folder reader judges it.
  const text = normalizeInstructions(value);
  if (text.length > MAX_INSTRUCTIONS) {
    throw new Error(`A sub-agent's instructions must be at most ${MAX_INSTRUCTIONS} characters.`);
  }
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
  const access = accessOf(record.access);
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
    ...(access !== undefined ? { access } : {}),
  };
}

/**
 * The pre-folder list in `settings.json`, after shape checks; a hand-edited malformed entry is
 * ignored. Only the one-time migration into `<home>/agents` reads it now.
 */
function readLegacySettings(home: string): SubagentSetting[] {
  const raw = loadSettings(home).subagents;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: SubagentSetting[] = [];
  for (const row of raw) {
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

/**
 * The tool list an agent file declares, or null when it declares none. Names another host gives
 * a tool are mapped through `TOOL_ALIASES`; the person's own files (`nativeTools`) may also name
 * this host's tools by their own names and MCP tools as `mcp__<server>__<tool>` with their
 * spelling kept, since the settings page writes the names this host itself offered and accepts
 * every one of them. The validator and this reader must agree, or a saved entry would vanish.
 */
function fileTools(value: unknown, nativeTools: boolean): string[] | null | string {
  if (value === undefined || value === null) return null;
  // Both shapes are in use: a comma-separated line, or a list.
  const names = (typeof value === "string" ? value.split(",") : Array.isArray(value) ? value : [])
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  if (names.length === 0) return "tools must be a list of tool names";
  const mapped: string[] = [];
  for (const name of names) {
    const own = TOOL_ALIASES[name.toLowerCase()];
    if (own !== undefined) {
      if (!mapped.includes(own)) mapped.push(own);
    } else if (nativeTools && SUBAGENT_TOOL_NAMES.has(name.toLowerCase())) {
      const native = name.toLowerCase();
      if (!mapped.includes(native)) mapped.push(native);
    } else if (nativeTools && name.startsWith("mcp__") && TOOL_NAME_PATTERN.test(name)) {
      if (!mapped.includes(name)) mapped.push(name);
    }
  }
  if (mapped.length === 0) return "it names only tools this host does not have";
  return mapped.length > MAX_TOOLS ? `it names more than ${MAX_TOOLS} tools` : mapped;
}

/** One agent file as it turned out when read, before the caller stamps where it came from. */
interface AgentFileRead {
  profile: SubagentProfile | null;
  problem: string | null;
}

/**
 * Reads one agent file. `routing` decides whether the file's `model`/`provider`/`effort`/
 * `inherit_instructions` are honored: the person's own folder reads them (the settings page
 * writes them), while a plugin's file does not — such files name a model by another host's
 * alias, and honoring that would send the run somewhere the plugin never meant. `nativeTools`
 * likewise lets only the person's own files name this host's tools and MCP tools. Shape checks are the settings
 * list's; a provider that no longer exists stays readable, as it did there, and a run that
 * names the sub-agent is where the miss is reported.
 */
function readAgentFileText(
  file: string,
  taken: Set<string>,
  opts: { routing: boolean; nativeTools: boolean },
): AgentFileRead {
  const refuse = (problem: string): AgentFileRead => ({ profile: null, problem });
  let raw: string;
  try {
    // The caller saw a regular directory entry; re-check without following a link, so a link
    // swapped in since the listing is refused rather than read.
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) return refuse("not a regular file");
    if (stat.size > MAX_FILE_BYTES) {
      return refuse(`the file is larger than ${MAX_FILE_BYTES} bytes`);
    }
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    return refuse(`cannot read the file: ${err instanceof Error ? err.message : String(err)}`);
  }
  const frontmatter = parseFrontmatter(raw);
  if (frontmatter.error) return refuse(frontmatter.error);

  const name = typeof frontmatter.data.name === "string" ? frontmatter.data.name.trim() : path.basename(file, ".md");
  if (!NAME_PATTERN.test(name)) {
    return refuse(`the name "${singleLine(name).slice(0, 60)}" must be 3 to 50 letters, digits or hyphens`);
  }
  // The same two rules installation has: a built-in's name is never taken, and neither is a name
  // already in the list, which holds a directory file and an earlier plugin's file alike.
  if (isBuiltinSubagentName(name)) return refuse(`"${name}" is a built-in sub-agent name`);
  if (taken.has(name)) return refuse(`another sub-agent is already named "${name}"`);

  const description = typeof frontmatter.data.description === "string" ? singleLine(frontmatter.data.description) : "";
  if (description === "") return refuse("needs a description");
  if (description.length > MAX_DESCRIPTION) {
    return refuse(`the description is longer than ${MAX_DESCRIPTION} characters`);
  }
  const tools = fileTools(frontmatter.data.tools, opts.nativeTools);
  if (typeof tools === "string") return refuse(`tools: ${tools}`);
  const instructions = normalizeInstructions(frontmatter.body);
  if (instructions.length > MAX_INSTRUCTIONS) {
    return refuse(`the instructions are longer than ${MAX_INSTRUCTIONS} characters`);
  }

  let model: string | undefined;
  let provider: string | undefined;
  let effort: ReasoningChoice | undefined;
  let inheritInstructions = true;
  let access: SubagentAccess | undefined;
  if (opts.routing) {
    try {
      model = modelOfSetting(frontmatter.data.model);
      provider = text(frontmatter.data.provider, MAX_NAME, "A sub-agent's provider");
      if (provider !== undefined && singleLine(provider) !== provider) {
        throw new Error("A sub-agent's provider must be one line of text.");
      }
      effort = effortOf(frontmatter.data.effort);
      const inheritRaw = frontmatter.data.inherit_instructions;
      if (inheritRaw !== undefined && typeof inheritRaw !== "boolean") {
        throw new Error("A sub-agent's inherit_instructions must be a boolean.");
      }
      inheritInstructions = inheritRaw !== false;
      // The capability tier is this host's own concept; a plugin's host-neutral file keeps
      // expressing restrictions through `tools` only.
      access = accessOf(frontmatter.data.access);
    } catch (err) {
      return refuse(err instanceof Error ? err.message : String(err));
    }
  }

  taken.add(name);
  return {
    problem: null,
    profile: {
      name,
      description,
      tools,
      instructions,
      inheritInstructions,
      builtIn: false,
      ...(model !== undefined ? { model } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(access !== undefined ? { access } : {}),
    },
  };
}

function readAgentFile(plugin: Plugin, file: string, taken: Set<string>): AgentFileSlot {
  const relative = path.relative(plugin.dir, file).split(path.sep).join("/");
  const read = readAgentFileText(file, taken, { routing: false, nativeTools: false });
  return {
    plugin: plugin.name,
    file: relative,
    profile: read.profile === null ? null : { ...read.profile, plugin: plugin.name },
    problem: read.problem,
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
        // A folder of files that cannot be used would be read in full on every session start and
        // listed one line each. Past the bound one line says so for all of them.
        if (read >= MAX_PLUGIN_AGENT_FILES) {
          firstUnread ??= relative;
          continue;
        }
        read += 1;
        slots.push(readAgentFile(plugin, file, taken));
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

/* -------------------------------------------------------------------------- */
/* the person's own folder: <home>/agents/*.md                                 */
/* -------------------------------------------------------------------------- */

/** One file of the person's own folder, as it turned out when read. */
export interface SubagentDirSlot {
  /** The file, by name within the folder. */
  file: string;
  /** The sub-agent as a run sees it; null when the file contributes nothing. */
  profile: SubagentProfile | null;
  /** Why the file contributes nothing: it cannot be read, it is not valid, or its name is taken. */
  problem: string | null;
}

/** Why one file of the person's own folder contributes nothing, as the settings page shows it. */
export interface SubagentDirProblem {
  file: string;
  problem: string;
}

/** The folder the person's own sub-agents live in; the settings page edits exactly this folder. */
export function userAgentsDir(home: string): string {
  return path.join(home, "agents");
}

function builtinNames(): Set<string> {
  return new Set(BUILTIN_SUBAGENTS.map((row) => row.name));
}

/** Homes whose legacy settings list this process has already migrated (or tried to). */
const migratedHomes = new Set<string>();

/**
 * One-time migration of the old `settings.json` list into the folder. An entry the folder
 * already provides — under any file name — is skipped; one whose `<name>.md` is taken by a
 * file that provides a different name (or nothing usable) is written beside it as
 * `<name>.legacy.md`, never over it. Only once every entry is on disk is the settings key
 * cleared, so an interrupted migration loses nothing and a rerun finds the files already
 * there. A failure leaves the home unmarked, so the next read retries instead of giving up
 * for the life of the process.
 */
export function migrateLegacySubagents(home: string): void {
  if (migratedHomes.has(home)) return;
  if (loadSettings(home).subagents === undefined) {
    migratedHomes.add(home);
    return;
  }
  try {
    const root = userAgentsDir(home);
    const provided = new Set(
      scanDirAgentSlots(home, builtinNames()).flatMap((slot) => (slot.profile !== null ? [slot.profile.name] : [])),
    );
    for (const entry of readLegacySettings(home)) {
      if (provided.has(entry.name)) continue;
      let fileName = `${entry.name}.md`;
      for (let suffix = 1; fs.existsSync(path.join(root, fileName)); suffix += 1) {
        fileName = suffix === 1 ? `${entry.name}.legacy.md` : `${entry.name}.legacy-${suffix}.md`;
      }
      writeUserAgentFile(home, entry, fileName);
      provided.add(entry.name);
    }
  } catch {
    return;
  }
  migratedHomes.add(home);
  try {
    saveSettings({ subagents: null }, home);
  } catch {
    // The files are written but the key remains: unmark so the next read retries the clear
    // (the writes are seen as already provided then), rather than resurrecting in a later
    // process an entry the person has since deleted from the folder.
    migratedHomes.delete(home);
  }
}

/**
 * The person's own folder, read the way a run would: one level, plain `.md` files, a missing
 * folder is empty. `taken` holds the names that come first and grows with every file accepted.
 */
export function dirAgentSlots(home: string, taken: Set<string>): SubagentDirSlot[] {
  migrateLegacySubagents(home);
  return scanDirAgentSlots(home, taken);
}

/** The folder scan alone, without the migration a public read runs first. */
function scanDirAgentSlots(home: string, taken: Set<string>): SubagentDirSlot[] {
  const root = userAgentsDir(home);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const slots: SubagentDirSlot[] = [];
  let read = 0;
  let firstUnread: string | null = null;
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    // Only the folder's own `.md` files are sub-agents; a link is not the person's file.
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
    if (read >= MAX_DIR_AGENT_FILES) {
      firstUnread ??= entry.name;
      continue;
    }
    read += 1;
    const result = readAgentFileText(path.join(root, entry.name), taken, { routing: true, nativeTools: true });
    slots.push({
      file: entry.name,
      profile: result.profile === null ? null : { ...result.profile, dir: true, file: entry.name },
      problem: result.problem,
    });
  }
  if (firstUnread !== null) {
    slots.push({
      file: firstUnread,
      profile: null,
      problem: `more than ${MAX_DIR_AGENT_FILES} agent files were read and none more are; this one and the rest are not read`,
    });
  }
  return slots;
}

/** The valid directory profiles, in folder order, against nothing but the built-ins before them. */
function dirProfiles(home: string): SubagentProfile[] {
  return dirAgentSlots(home, builtinNames()).flatMap((slot) => (slot.profile !== null ? [slot.profile] : []));
}

/** One valid profile as a living settings entry, for the settings page and run setup. */
function settingOf(profile: SubagentProfile): SubagentSetting {
  return {
    name: profile.name,
    description: profile.description,
    ...(profile.model !== undefined ? { model: profile.model } : {}),
    ...(profile.provider !== undefined ? { provider: profile.provider } : {}),
    ...(profile.effort !== undefined ? { effort: profile.effort } : {}),
    ...(profile.tools !== null ? { tools: [...profile.tools] } : {}),
    ...(profile.instructions ? { instructions: profile.instructions } : {}),
    ...(profile.inheritInstructions ? {} : { inherit_instructions: false }),
    ...(profile.access !== undefined ? { access: profile.access } : {}),
  };
}

/** The person's own sub-agents as living settings entries, for the settings page and run setup. */
export function userSubagents(home: string): SubagentSetting[] {
  return dirProfiles(home).map(settingOf);
}

/** Why each unusable file in the person's own folder contributes nothing. */
export function subagentDirProblems(home: string): SubagentDirProblem[] {
  return dirAgentSlots(home, builtinNames()).flatMap((slot) =>
    slot.problem !== null ? [{ file: slot.file, problem: slot.problem }] : []);
}

/**
 * Both halves of the folder state from one scan, for the settings payload, which shows the
 * entries and the unusable files together and would otherwise read every file twice.
 */
export function userSubagentDirState(home: string): { subagents: SubagentSetting[]; problems: SubagentDirProblem[] } {
  const slots = dirAgentSlots(home, builtinNames());
  return {
    subagents: slots.flatMap((slot) => (slot.profile !== null ? [settingOf(slot.profile)] : [])),
    problems: slots.flatMap((slot) => (slot.problem !== null ? [{ file: slot.file, problem: slot.problem }] : [])),
  };
}

/** One settings entry as a folder file: front matter the shared reader accepts, body the instructions. */
function serializeUserAgent(setting: SubagentSetting): string {
  const data: Record<string, unknown> = { name: setting.name, description: setting.description };
  if (setting.model !== undefined) data.model = setting.model;
  if (setting.provider !== undefined) data.provider = setting.provider;
  if (setting.effort !== undefined) data.effort = setting.effort;
  if (setting.tools !== undefined) data.tools = [...setting.tools];
  if (setting.inherit_instructions === false) data.inherit_instructions = false;
  if (setting.access !== undefined) data.access = setting.access;
  const body = setting.instructions ? normalizeInstructions(setting.instructions) : "";
  return `---\n${stringifyYaml(data)}---\n${body}`;
}

/**
 * Writes one entry to the folder, atomically: a temporary sibling (never a `.md` name, so a
 * listing in between cannot see it) renamed over the target. The file name is the validated
 * sub-agent name, which carries no separator; the resolved path is checked inside the folder
 * regardless.
 */
function writeUserAgentFile(home: string, setting: SubagentSetting, fileName = `${setting.name}.md`): void {
  const root = userAgentsDir(home);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const target = path.resolve(root, fileName);
  const resolvedRoot = path.resolve(root);
  const relative = path.relative(resolvedRoot, target);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`"${setting.name}" does not name a file inside the agents folder.`);
  }
  const temp = path.join(root, `.${setting.name}.tmp-${randomUUID()}`);
  try {
    fs.writeFileSync(temp, serializeUserAgent(setting), { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(temp, target);
  } catch (err) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // The original error is the one that matters.
    }
    throw err;
  }
}

/** Whether a folder profile and a settings entry describe the same sub-agent. */
function sameUserAgent(profile: SubagentProfile, entry: SubagentSetting): boolean {
  const tools = entry.tools ?? null;
  const sameTools = tools === null && profile.tools === null
    || tools !== null && profile.tools !== null
      && tools.length === profile.tools.length
      && tools.every((name, index) => name === profile.tools?.[index]);
  return profile.description === entry.description
    && profile.model === entry.model
    && profile.provider === entry.provider
    && profile.effort === entry.effort
    && sameTools
    && profile.instructions.replace(/\s+$/, "") === (entry.instructions ?? "").replace(/\s+$/, "")
    && profile.inheritInstructions === (entry.inherit_instructions !== false)
    && profile.access === entry.access;
}

/**
 * Makes the folder match a validated settings list, as the settings page's save does. An entry
 * that would land on a file no valid profile claims — a broken hand-written file, say — refuses
 * the whole save before anything is written, so that file is never silently overwritten.
 * Otherwise unchanged entries keep their files (and their hand-written formatting), changed and
 * new entries are written, then files of entries that left the list are removed; a removal
 * that fails for anything but the file already being gone is reported, not swallowed.
 * Renaming an entry in the page is a removal plus an addition here.
 */
export function syncUserSubagents(home: string, list: SubagentSetting[]): void {
  migrateLegacySubagents(home);
  for (const entry of list) {
    if (!NAME_PATTERN.test(entry.name) || isBuiltinSubagentName(entry.name)) {
      throw new Error(`"${singleLine(entry.name).slice(0, 60)}" cannot be a sub-agent file.`);
    }
  }
  const root = userAgentsDir(home);
  const current = new Map(dirProfiles(home).map((profile) => [profile.name, profile]));
  const claimedFiles = new Set([...current.values()].map((profile) => profile.file as string));
  // Every target is settled before the first write: no refused save leaves a half-synced folder.
  const targets = new Map<string, string>();
  for (const entry of list) {
    const target = current.get(entry.name)?.file ?? `${entry.name}.md`;
    if (!claimedFiles.has(target)) {
      let present = true;
      try {
        fs.lstatSync(path.join(root, target));
      } catch {
        present = false;
      }
      if (present) {
        throw new Error(`"${target}" is already there but is not a usable sub-agent; fix or remove that file first.`);
      }
    }
    targets.set(entry.name, target);
  }
  for (const entry of list) {
    const existing = current.get(entry.name);
    if (existing !== undefined && sameUserAgent(existing, entry)) continue;
    // Keep the file a hand-written entry already lives in; a new entry gets `<name>.md`.
    writeUserAgentFile(home, entry, targets.get(entry.name));
  }
  const wanted = new Set(list.map((entry) => entry.name));
  for (const [name, profile] of current) {
    if (wanted.has(name)) continue;
    const target = path.join(root, profile.file as string);
    try {
      if (fs.lstatSync(target).isFile()) fs.rmSync(target, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
}

/** The names a plugin's file cannot have: the built-ins' and the person's own sub-agents'. */
export function takenSubagentNames(home: string): Set<string> {
  return new Set([
    ...builtinNames(),
    ...dirAgentSlots(home, builtinNames())
      .flatMap((slot) => (slot.profile !== null ? [slot.profile.name] : [])),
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
 * The sub-agents a model can name: the built-ins first, then the person's own folder, then those
 * of the user's enabled plugins. Read once per session so the model is told the same list for
 * the whole conversation.
 */
export function listSubagents(home: string, opts?: { plugins?: Plugin[] }): SubagentProfile[] {
  const overrides = readOverrides(home);
  const list: SubagentProfile[] = BUILTIN_SUBAGENTS.map((row) => profileOf(row, true, overrides[row.name]));
  const taken = new Set(list.map((row) => row.name));
  for (const slot of dirAgentSlots(home, taken)) {
    if (slot.profile !== null) list.push(slot.profile);
  }
  // A plugin's file gives way to every name above it. Only the user's own plugins are read: a
  // delegation names its sub-agent in a child process that has not decided whether the folder is
  // trusted, so a project plugin's agents are not offered here.
  const plugins = opts?.plugins ?? listPluginsSafe({ home });
  for (const slot of agentFileSlots(plugins, taken)) {
    if (slot.profile !== null) list.push(slot.profile);
  }
  return list;
}

/** One name as a run sees it, or null when the name belongs to no built-in, folder or plugin sub-agent. */
export function resolveSubagent(home: string, name: string, opts?: { plugins?: Plugin[] }): SubagentProfile | null {
  const wanted = name.trim();
  // A built-in name is matched the way installation refuses it: without regard to case.
  const builtin = BUILTIN_SUBAGENTS.find((row) => row.name.toLowerCase() === wanted.toLowerCase());
  if (builtin) return profileOf(builtin, true, readOverrides(home)[builtin.name]);
  const own = dirAgentSlots(home, builtinNames()).find((slot) => slot.profile?.name === wanted);
  if (own?.profile) return own.profile;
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
  const seen = new Set<string>();
  const out: SubagentSetting[] = [];
  for (const row of value) {
    const entry = parseSetting(row, home, true);
    // Case-insensitive: `Foo.md` and `foo.md` are one file on a case-insensitive filesystem.
    const key = entry.name.toLowerCase();
    if (seen.has(key)) throw new Error(`Two sub-agents cannot share the name "${entry.name}".`);
    seen.add(key);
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
