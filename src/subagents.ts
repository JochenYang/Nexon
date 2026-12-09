/**
 * Named sub-agents: the two the harness always knows, and the ones the person installed in
 * `settings.json`. A name is what the model types on the delegation command line, so every
 * field here is bounded and the whole list is validated before it is written.
 */

import { getProvider } from "./providers/store.js";
import { loadSettings } from "./session.js";
import { REASONING_EFFORTS, type ReasoningEffort } from "./types.js";

/** What the model may type after `--subagent`. */
const NAME_PATTERN = /^[a-zA-Z0-9-]{3,50}$/;
const MAX_SUBAGENTS = 20;
const MAX_DESCRIPTION = 300;
const MAX_NAME = 200;
const MAX_INSTRUCTIONS = 8000;
const MAX_TOOLS = 32;
/** Covers both a built-in tool name and an MCP tool's `mcp__<server>__<tool>`. */
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

/** One sub-agent as it reaches a run: everything except where it sends to. */
export interface SubagentDefinition {
  name: string;
  description: string;
  /** Tool names it may use; null means every tool. */
  tools: string[] | null;
  instructions: string;
}

/** A sub-agent as a run sees it: the built-in or installed fields, with any override applied. */
export interface SubagentProfile extends SubagentDefinition {
  model?: string;
  provider?: string;
  effort?: ReasoningEffort;
  builtIn: boolean;
}

/** One installed sub-agent, as stored in `settings.json`. */
export interface SubagentSetting {
  name: string;
  description: string;
  model?: string;
  provider?: string;
  effort?: ReasoningEffort;
  tools?: string[];
  instructions?: string;
}

/** Where a built-in sub-agent sends to; every other field is fixed by the built-in. */
export interface SubagentOverride {
  model?: string;
  provider?: string;
  effort?: ReasoningEffort;
}

/**
 * The sub-agents every home has. The general one is the default: a delegation that names none
 * runs it on the default worker model. `explore` exists so a broad search can be delegated
 * without being able to change anything.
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
    tools: ["read", "grep", "find", "fetch", "websearch"],
    instructions: "You are a search sub-agent. Read and search only; do not write, edit or run commands that change anything. Report what you found with file paths and line numbers, then stop.",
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

function effortOf(value: unknown): ReasoningEffort | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !(REASONING_EFFORTS as readonly string[]).includes(value)) {
    throw new Error(`A sub-agent's effort must be one of ${REASONING_EFFORTS.join(", ")}.`);
  }
  return value as ReasoningEffort;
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

function instructionsOf(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length > MAX_INSTRUCTIONS) {
    throw new Error(`A sub-agent's instructions must be at most ${MAX_INSTRUCTIONS} characters.`);
  }
  // Multi-line instructions are a real shape; only the control characters that cannot appear in
  // them are dropped, and every line break is normalized to `\n`.
  const text = value
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "");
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
  return {
    name,
    description,
    ...(model !== undefined ? { model } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(instructions !== undefined ? { instructions } : {}),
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
    ...(override?.model !== undefined ? { model: override.model } : {}),
    ...(override?.provider !== undefined ? { provider: override.provider } : {}),
    ...(override?.effort !== undefined ? { effort: override.effort } : {}),
    builtIn,
  };
}

/**
 * The sub-agents a model can name: the built-ins first, then the installed ones. Read once per
 * session so the model is told the same list for the whole conversation.
 */
export function listSubagents(home: string): SubagentProfile[] {
  const overrides = readOverrides(home);
  return [
    ...BUILTIN_SUBAGENTS.map((row) => profileOf(row, true, overrides[row.name])),
    ...readSettings(home).map((row) => profileOf(
      { name: row.name, description: row.description, tools: row.tools ?? null, instructions: row.instructions ?? "" },
      false,
      { model: row.model, provider: row.provider, effort: row.effort },
    )),
  ];
}

/** One name as a run sees it, or null when the name belongs to no built-in and no installed sub-agent. */
export function resolveSubagent(home: string, name: string): SubagentProfile | null {
  const wanted = name.trim();
  // A built-in name is matched the way installation refuses it: without regard to case.
  const builtin = BUILTIN_SUBAGENTS.find((row) => row.name.toLowerCase() === wanted.toLowerCase());
  if (builtin) return profileOf(builtin, true, readOverrides(home)[builtin.name]);
  const installed = readSettings(home).find((row) => row.name === wanted);
  if (!installed) return null;
  return profileOf(
    { name: installed.name, description: installed.description, tools: installed.tools ?? null, instructions: installed.instructions ?? "" },
    false,
    { model: installed.model, provider: installed.provider, effort: installed.effort },
  );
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
