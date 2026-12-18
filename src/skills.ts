import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseFrontmatter } from "./frontmatter.js";
import { listPluginsSafe, pluginContributions, type Plugin } from "./plugins.js";
import { builtinSkills } from "./builtin-skills.js";

/**
 * Skills are prompt-time instructions discovered on disk. They are deliberately
 * cheap to list: the system prompt only sees name/description/path, and the
 * model reads the file with bash when a skill actually applies.
 *
 * A project's own skills are its configuration, like its hooks: their names and descriptions reach
 * the model's context, so an untrusted folder's skills are not read at all.
 */
export type SkillSource = "builtin" | "nexon" | "agents" | "plugin" | "project";

/**
 * How a skill is offered to the model. `always` entries are listed in the system prompt;
 * `default_false` entries are kept out of it until the person turns the skill on for the session.
 */
export type SkillTier = "always" | "default_false";

export interface Skill {
  /** Directory name or file basename; on conflicts the higher-priority root wins. */
  name: string;
  /** `frontmatter.description`, empty when absent. */
  description: string;
  /** Absolute path to SKILL.md (or the single-file .md). */
  path: string;
  /** Absolute path of the containing directory. */
  dir: string;
  source: SkillSource;
  /** Everything after the frontmatter block. */
  body: string;
  /** `frontmatter.tier`; absent or unrecognized means `always`, so existing skills keep showing. */
  tier: SkillTier;
  /** `frontmatter.requires_mcp` (or `mcp`): MCP server names this skill relies on. Empty when none. */
  mcpServers?: string[];
  /** Human-readable reason the entry could not be used. The entry is still listed. */
  error?: string;
}

/** MCP server names a skill declares it needs: a YAML list or a comma-separated string. */
function listedMcpServers(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  const names: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const name = entry.trim();
    if (name && !names.includes(name)) names.push(name);
  }
  return names.slice(0, 32);
}

/** Where to look, and whether the folder's own configuration counts as the person's. */
export interface SkillOptions {
  cwd?: string;
  home?: string;
  /** Only a trusted folder's `.nexon/skills` and `.agents/skills` are read. */
  trusted?: boolean;
  /** A snapshot to use instead of reading the plugins again. */
  plugins?: Plugin[];
  /** Include Nexon's built-in skills (user/plugin/project skills still take precedence on name collisions). */
  includeBuiltin?: boolean;
}

interface ScanRoot {
  path: string;
  source: SkillSource;
}

function nexonHome(opts?: { home?: string }): string {
  return opts?.home ?? process.env.NEXON_HOME ?? path.join(os.homedir(), ".nexon");
}

/** Discovery order is also precedence order: the first root that defines a name wins. */
export function skillRoots(opts?: SkillOptions): ScanRoot[] {
  const cwd = path.resolve(opts?.cwd ?? process.cwd());
  const roots: ScanRoot[] = [
    { path: path.join(nexonHome(opts), "skills"), source: "nexon" },
    { path: path.join(os.homedir(), ".agents", "skills"), source: "agents" },
  ];
  // A plugin's roots sit between the person's own skills and the folder's: installed plugins are
  // the person's configuration, the repository's own files are not until the folder is trusted.
  const plugins = opts?.plugins ?? listPluginsSafe({
    cwd,
    home: nexonHome(opts),
    trusted: opts?.trusted === true,
  });
  for (const root of pluginContributions(plugins).skillRoots) {
    roots.push({ path: root, source: "plugin" });
  }
  // Fail closed: a folder whose configuration is not the person's contributes nothing.
  if (opts?.trusted === true) {
    roots.push({ path: path.join(cwd, ".nexon", "skills"), source: "project" });
    roots.push({ path: path.join(cwd, ".agents", "skills"), source: "project" });
  }
  return roots;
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

/** True when `target` (both already resolved) is the root itself or below it. */
function isWithin(rootReal: string, targetReal: string): boolean {
  const rel = path.relative(rootReal, targetReal);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

interface ReadSkillInput {
  name: string;
  file: string;
  dir: string;
  source: SkillSource;
}

function readSkillFile(input: ReadSkillInput): Skill {
  const base: Skill = {
    name: input.name,
    description: "",
    path: input.file,
    dir: input.dir,
    source: input.source,
    body: "",
    tier: "always",
  };
  let text: string;
  try {
    text = fs.readFileSync(input.file, "utf8");
  } catch (err) {
    return { ...base, error: `cannot read skill file: ${errorMessage(err)}` };
  }
  const frontmatter = parseFrontmatter(text);
  const declaredName = typeof frontmatter.data.name === "string" ? frontmatter.data.name.trim() : "";
  const validDeclared = /^[A-Za-z0-9._-]+$/.test(declaredName);
  const validInput = /^[A-Za-z0-9._-]+$/.test(input.name);
  const description = typeof frontmatter.data.description === "string" ? frontmatter.data.description.trim() : "";
  // The tier is read from the same frontmatter block as the name and the description. A value
  // other than the one known name is not an error: a skill written before tiers existed has none,
  // and those must keep being listed exactly as they were.
  const tier: SkillTier = frontmatter.data.tier === "default_false" ? "default_false" : "always";
  const mcpServers = listedMcpServers(frontmatter.data.requires_mcp ?? frontmatter.data.mcp);
  return {
    ...base,
    // Keep frontmatter `name` when it is a usable skill token (or when the directory itself is not);
    // fall back to the directory/file basename when frontmatter uses a display title with spaces.
    name: declaredName && (validDeclared || !validInput) ? declaredName : input.name,
    description,
    body: frontmatter.body,
    tier,
    ...(mcpServers.length > 0 ? { mcpServers } : {}),
    ...(frontmatter.error ? { error: frontmatter.error } : {}),
  };
}

function escapingEntry(
  rootReal: string,
  entryPath: string,
  entryReal: string,
  name: string,
  dir: string,
  source: SkillSource,
): Skill {
  return {
    name,
    description: "",
    path: entryPath,
    dir,
    source,
    body: "",
    tier: "always",
    error: `skipped '${name}': resolved path ${entryReal} is outside skill root ${rootReal}`,
  };
}

/**
 * Reads one root. `seen` carries names across roots so later roots cannot
 * override an earlier one; within a root, entries are visited in sorted name
 * order so `<name>/SKILL.md` wins over `<name>.md`.
 */
function scanRoot(root: string, source: SkillSource, seen: Set<string>, found: Skill[]): void {
  const rootReal = realpathOrNull(root);
  if (!rootReal) return; // missing root is normal: no skills installed there
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const entryPath = path.join(root, entry.name);
    const entryReal = realpathOrNull(entryPath);
    if (!entryReal) continue; // broken symlink or vanished entry

    let stat: fs.Stats;
    try {
      stat = fs.statSync(entryReal);
    } catch {
      continue;
    }
    const isDir = stat.isDirectory();
    const isMarkdownFile = stat.isFile() && entry.name.endsWith(".md");
    if (!isDir && !isMarkdownFile) continue;
    const fallbackName = isDir ? entry.name : entry.name.slice(0, -3);
    if (!fallbackName || seen.has(fallbackName)) continue;

    if (!isWithin(rootReal, entryReal)) {
      seen.add(fallbackName);
      found.push(escapingEntry(rootReal, entryPath, entryReal, fallbackName, root, source));
      continue;
    }

    if (isDir) {
      const skillFile = path.join(entryPath, "SKILL.md");
      const skillReal = realpathOrNull(skillFile);
      if (!skillReal) continue; // a directory without SKILL.md is not a skill
      seen.add(entry.name);
      if (!isWithin(rootReal, skillReal)) {
        found.push(escapingEntry(rootReal, skillFile, skillReal, entry.name, entryPath, source));
        continue;
      }
      found.push(readSkillFile({ name: entry.name, file: skillFile, dir: entryPath, source }));
    } else {
      seen.add(fallbackName);
      found.push(readSkillFile({ name: fallbackName, file: entryPath, dir: root, source }));
    }
  }
}

export function listSkills(opts?: SkillOptions): Skill[] {
  const seen = new Set<string>();
  const found: Skill[] = [];
  for (const root of skillRoots(opts)) scanRoot(root.path, root.source, seen, found);
  // Frontmatter `name` can differ from the directory name; dedupe again on the
  // effective name so a later root still cannot shadow the first one.
  const byName = new Set<string>();
  const result: Skill[] = [];
  for (const skill of found) {
    if (byName.has(skill.name)) continue;
    byName.add(skill.name);
    result.push(skill);
  }
  if (opts?.includeBuiltin === true) {
    for (const skill of builtinSkills()) {
      if (byName.has(skill.name)) continue;
      byName.add(skill.name);
      result.push(skill);
    }
  }
  return result;
}

/** Loads one usable skill by name. Unusable (errored) entries resolve to null. */
export function readSkill(name: string, opts?: SkillOptions): Skill | null {
  return listSkills(opts).find((skill) => skill.name === name && !skill.error) ?? null;
}

/**
 * Expand a leading `$skill` into that skill's prompt block, with the user's
 * remaining text appended verbatim on its own line. Returns null when no
 * usable skill carries the name, so callers can send the message unchanged.
 */
export function expandSkill(
  name: string,
  args: string,
  opts?: SkillOptions,
): string | null {
  const skill = readSkill(name, { ...opts, includeBuiltin: opts?.includeBuiltin ?? true });
  if (!skill) return null;
  // Typing `$name` is the person naming this skill directly, so a `default_false` entry is listed
  // even though it stays out of the standing prompt.
  const prompt = skillPrompt([skill], { enabled: [skill.name] });
  return args.trim() === "" ? prompt : `${prompt}\n${args}`;
}

function oneLine(value: string, maxChars: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length <= maxChars ? flat : `${flat.slice(0, Math.max(0, maxChars - 1))}…`;
}

function clampText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = "\n… (skill list truncated)";
  if (maxChars <= marker.length) return text.slice(0, Math.max(0, maxChars));
  return text.slice(0, maxChars - marker.length) + marker;
}

/**
 * The system-prompt block: names, descriptions and paths only. Full bodies are
 * intentionally excluded so the transcript stays small and the model reads a
 * skill on demand.
 *
 * The size limit is a share of the model's context window when the caller knows it: the block is
 * counted in characters, so the window is taken in tokens and multiplied by a rough
 * characters-per-token estimate. The share is bounded below and above so a small window still
 * has room for a usable list and a large one cannot take over the prompt. Without a window the
 * old fixed cap is used, which keeps the prompt of an existing session byte-for-byte the same.
 */
export interface SkillPromptOptions {
  /** Explicit character cap; when present it wins over the window-based budget. */
  maxChars?: number;
  /** Model context window in tokens. Absent means the fixed cap. */
  contextWindowTokens?: number;
  /** Share of the window the block may take; default `DEFAULT_SKILL_RATIO`. */
  ratio?: number;
  /** `default_false` skills the person turned on for this session; all others stay hidden. */
  enabled?: readonly string[];
}

/** A rough characters-per-token estimate, used only to turn a token window into a character cap. */
const CHARS_PER_TOKEN = 4;
/** 0.5% of a 200k-token window is the 4,000 characters the block used before this option existed. */
const DEFAULT_SKILL_RATIO = 0.005;
/** Kept identical to the old cap so a caller that passes no window sees no change. */
const DEFAULT_SKILL_MAX_CHARS = 4000;
/**
 * The window-based budget never drops below this, so a small window still has a usable list
 * (0.5% of an 8k-token window would otherwise be 160 characters), and never grows past the
 * ceiling, so the block cannot crowd out the conversation on a very large window.
 */
const SKILL_BUDGET_FLOOR = 2000;
const SKILL_BUDGET_CEILING = 8000;

/**
 * The character cap for one prompt block, from an explicit cap or a share of the window.
 * Window form: `min(8000, max(2000, floor(tokens × 4 chars/token × ratio)))`.
 * At 200k tokens that is the same 4,000 characters the fixed cap gave; at 8k it is the floor.
 */
function skillBudget(opts?: SkillPromptOptions): number {
  if (opts?.maxChars !== undefined) return Math.max(0, opts.maxChars);
  const window = opts?.contextWindowTokens;
  if (window === undefined || !Number.isFinite(window) || window <= 0) return DEFAULT_SKILL_MAX_CHARS;
  const ratio = opts?.ratio === undefined || !Number.isFinite(opts.ratio) ? DEFAULT_SKILL_RATIO : Math.max(0, opts.ratio);
  const share = Math.floor(window * CHARS_PER_TOKEN * ratio);
  return Math.min(SKILL_BUDGET_CEILING, Math.max(SKILL_BUDGET_FLOOR, share));
}

export function skillPrompt(skills: Skill[], opts?: SkillPromptOptions): string {
  const enabled = new Set(opts?.enabled ?? []);
  const usable = skills.filter((skill) => (
    !skill.error && (skill.tier !== "default_false" || enabled.has(skill.name))
  ));
  if (usable.length === 0) return "";
  const maxChars = skillBudget(opts);
  const lines = usable.map((skill) => {
    const description = skill.description ? oneLine(skill.description, 300) : "(no description)";
    return `- ${oneLine(skill.name, 120)}: ${description} (${skill.path})`;
  });
  const text = [
    "Skills: when a description matches the task, call skill_search with its name when that tool is offered, or read that file, before following it. Do not assume its contents.",
    ...lines,
  ].join("\n");
  return clampText(text, maxChars);
}

export interface SkillSearchOptions {
  /** Words matched against name, description and body. */
  query?: string;
  /** Exact skill name to load directly. */
  name?: string;
  /** `default_false` skills the person turned on; the rest stay out unless named directly. */
  enabled?: string[];
}

/**
 * Finds skills for the `skill_search` tool: an exact name returns that skill, otherwise words rank
 * name, description and body matches. `default_false` skills are hidden unless the person enabled
 * them or the caller named the skill exactly.
 */
export function searchSkills(skills: Skill[], opts: SkillSearchOptions = {}): Skill[] {
  const enabled = new Set(opts.enabled ?? []);
  const usable = skills.filter((skill) => !skill.error);
  const name = (opts.name ?? "").trim().toLowerCase();
  const query = (opts.query ?? "").trim().toLowerCase();
  if (name) {
    const exact = usable.find((skill) => skill.name.toLowerCase() === name);
    if (exact) return [exact];
    // A name that is not a skill is not a request for every skill: with no query, nothing matches.
    if (!query) return [];
  }
  const visible = usable.filter((skill) => skill.tier !== "default_false" || enabled.has(skill.name));
  if (!query) return visible.slice(0, 20);
  const terms = query.split(/\s+/).filter(Boolean).slice(0, 8);
  const scored: Array<{ skill: Skill; score: number }> = [];
  for (const skill of visible) {
    const nameLower = skill.name.toLowerCase();
    const description = skill.description.toLowerCase();
    const body = skill.body.toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (nameLower === term) score += 12;
      else if (nameLower.includes(term)) score += 8;
      if (description.includes(term)) score += 4;
      if (body.includes(term)) score += 1;
    }
    if (nameLower === query) score += 20;
    if (score > 0) scored.push({ skill, score });
  }
  scored.sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));
  return scored.slice(0, 5).map((row) => row.skill);
}
