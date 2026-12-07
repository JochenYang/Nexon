import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { listPluginsSafe, pluginContributions, type Plugin } from "./plugins.js";

/**
 * Skills are prompt-time instructions discovered on disk. They are deliberately
 * cheap to list: the system prompt only sees name/description/path, and the
 * model reads the file with bash when a skill actually applies.
 *
 * A project's own skills are its configuration, like its hooks: their names and descriptions reach
 * the model's context, so an untrusted folder's skills are not read at all.
 */
export type SkillSource = "nexon" | "agents" | "plugin" | "project";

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
  /** Human-readable reason the entry could not be used. The entry is still listed. */
  error?: string;
}

/** Where to look, and whether the folder's own configuration counts as the person's. */
export interface SkillOptions {
  cwd?: string;
  home?: string;
  /** Only a trusted folder's `.nexon/skills` and `.agents/skills` are read. */
  trusted?: boolean;
  /** A snapshot to use instead of reading the plugins again. */
  plugins?: Plugin[];
}

interface ScanRoot {
  path: string;
  source: SkillSource;
}

interface ParsedFrontmatter {
  data: Record<string, unknown>;
  body: string;
  error?: string;
}

const FRONTMATTER_OPEN = /^---\s*\r?\n/;
const FRONTMATTER_BLOCK = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/;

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

/**
 * Frontmatter is optional YAML between leading `---` fences. A missing or
 * malformed block is reported on the entry instead of aborting discovery,
 * because one broken skill must not hide the others.
 */
function parseFrontmatter(text: string): ParsedFrontmatter {
  if (!FRONTMATTER_OPEN.test(text)) {
    return { data: {}, body: text, error: "missing YAML frontmatter (a leading '---' block is required)" };
  }
  const match = FRONTMATTER_BLOCK.exec(text);
  if (!match) {
    return { data: {}, body: text, error: "unterminated YAML frontmatter (no closing '---')" };
  }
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
  };
  let text: string;
  try {
    text = fs.readFileSync(input.file, "utf8");
  } catch (err) {
    return { ...base, error: `cannot read skill file: ${errorMessage(err)}` };
  }
  const frontmatter = parseFrontmatter(text);
  const declaredName = typeof frontmatter.data.name === "string" ? frontmatter.data.name.trim() : "";
  const description = typeof frontmatter.data.description === "string" ? frontmatter.data.description.trim() : "";
  return {
    ...base,
    name: declaredName || input.name,
    description,
    body: frontmatter.body,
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
  const skill = readSkill(name, opts);
  if (!skill) return null;
  const prompt = skillPrompt([skill]);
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
 */
export function skillPrompt(skills: Skill[], opts?: { maxChars?: number }): string {
  const usable = skills.filter((skill) => !skill.error);
  if (usable.length === 0) return "";
  const maxChars = Math.max(0, opts?.maxChars ?? 4000);
  const lines = usable.map((skill) => {
    const description = skill.description ? oneLine(skill.description, 300) : "(no description)";
    return `- ${oneLine(skill.name, 120)}: ${description} (${skill.path})`;
  });
  const text = [
    "Skills: when a description matches the task, read that file with bash before following it. Do not assume its contents.",
    ...lines,
  ].join("\n");
  return clampText(text, maxChars);
}
