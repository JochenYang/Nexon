import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseFrontmatter } from "./frontmatter.js";
import { listPluginsSafe, pluginContributions, type Plugin } from "./plugins.js";
import { builtinSkills } from "./builtin-skills.js";
import { resolveNexonHome } from "./profile.js";

/**
 * Skills are prompt-time instructions discovered on disk. They are deliberately
 * cheap to list: the system prompt only sees name/description/when-to-use/routes,
 * and the model loads a skill by name through skill_search when one applies. The
 * file path is named only when a single skill is rendered, so the model can find
 * a skill's auxiliary files after loading it.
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
  /** `frontmatter.when_to_use` (or `whenToUse`): one line saying when the skill applies. */
  whenToUse?: string;
  /** Explicit search keywords (`keywords` / `searchKeywords`); built-ins carry Chinese terms. */
  searchKeywords?: string[];
  /** Short trigger phrases (`routes`): each is one line of at most 40 characters in the routing line. */
  routes?: string[];
  /** `frontmatter.requires_mcp` (or `mcp`): MCP server names this skill relies on. Empty when none. */
  mcpServers?: string[];
  /** Human-readable reason the entry could not be used. The entry is still listed. */
  error?: string;
}

/** Keywords a skill declares for search: a YAML list or a comma-separated string. */
function listedKeywords(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[,\uFF0C\u3001\n]/) : [];
  const keywords: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const keyword = entry.trim();
    if (keyword && !keywords.includes(keyword)) keywords.push(keyword);
  }
  return keywords.slice(0, 32);
}

/** Maximum entries in `frontmatter.routes`, each flattened to one line of at most 40 characters. */
const MAX_SKILL_ROUTES = 8;
const MAX_ROUTE_CHARS = 40;

/**
 * Trigger phrases a skill declares for the catalogue routing line: a YAML list or a comma-separated
 * string. Each phrase is flattened to one line and capped, so a declared route stays a short trigger
 * rather than a paragraph beside the catalogue.
 */
function listedRoutes(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[,\uFF0C\u3001\n]/) : [];
  const routes: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const route = entry.replace(/\s+/g, " ").trim().slice(0, MAX_ROUTE_CHARS).trim();
    if (route && !routes.includes(route)) routes.push(route);
  }
  return routes.slice(0, MAX_SKILL_ROUTES);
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
  return opts?.home ?? resolveNexonHome();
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
  const rawWhen = frontmatter.data.when_to_use ?? frontmatter.data.whenToUse;
  const whenToUse = typeof rawWhen === "string" ? rawWhen.trim() : "";
  const searchKeywords = listedKeywords(
    frontmatter.data.keywords ?? frontmatter.data.search_keywords ?? frontmatter.data.searchKeywords,
  );
  const routes = listedRoutes(frontmatter.data.routes);
  return {
    ...base,
    // Keep frontmatter `name` when it is a usable skill token (or when the directory itself is not);
    // fall back to the directory/file basename when frontmatter uses a display title with spaces.
    name: declaredName && (validDeclared || !validInput) ? declaredName : input.name,
    description,
    body: frontmatter.body,
    tier,
    ...(whenToUse ? { whenToUse } : {}),
    ...(searchKeywords.length > 0 ? { searchKeywords } : {}),
    ...(routes.length > 0 ? { routes } : {}),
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
  // A root can itself be one skill folder: a single-skill plugin maps its own root so SKILL.md
  // sits there beside the plugin's README and reference files, which are not skills of their own.
  // A shared skills root that also holds child skill folders keeps scanning those instead, so a
  // stray SKILL.md at the root cannot hide every installed skill.
  const hasNestedSkill = entries.some((entry) => {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) return false;
    try {
      return fs.statSync(path.join(root, entry.name, "SKILL.md")).isFile();
    } catch {
      return false;
    }
  });
  const selfFile = path.join(root, "SKILL.md");
  const selfReal = realpathOrNull(selfFile);
  if (selfReal !== null && !hasNestedSkill) {
    let selfStat: fs.Stats | null = null;
    try {
      selfStat = fs.statSync(selfReal);
    } catch {
      selfStat = null;
    }
    if (selfStat !== null && selfStat.isFile()) {
      const name = path.basename(root);
      if (seen.has(name)) return;
      seen.add(name);
      if (!isWithin(rootReal, selfReal)) {
        found.push(escapingEntry(rootReal, selfFile, selfReal, name, root, source));
        return;
      }
      found.push(readSkillFile({ name, file: selfFile, dir: root, source }));
      return;
    }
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

const SKILL_PROMPT_HEADER =
  "Skills: when a request matches a skill's when-to-use, even partially, FIRST call skill_search with the skill's exact name (when offered) to load the full instructions, then do the work. Do not answer from the description alone. Descriptions are summaries only; load the full body with skill_search before following it; skill files outside the working folder need bash.";

/**
 * Routing hints for the catalogue. Fixed hints for Nexon's built-in skills come first, then the
 * short triggers any skill declares in `frontmatter.routes`. Like a plugin's session-start
 * reminder, they sit beside the frozen catalogue so a common request reaches the right skill
 * without waiting for the model to infer it from a name alone; the line is part of the frozen
 * block, so it does not rewrite the prompt prefix per turn. Only skills in this session are named.
 */
const BUILTIN_SKILL_ROUTES: ReadonlyArray<{ name: string; when: string }> = [
  { name: "ui-design", when: "界面/网页/组件设计 UI/web design" },
  { name: "svg-diagram", when: "架构/流程图 diagrams" },
  { name: "gui-drawing", when: "画布绘图 canvas drawing" },
  { name: "verify-work", when: "完成前实测 real-surface verification" },
  { name: "simplify", when: "清理改动 diff cleanup" },
  { name: "plugin-creator", when: "创建/修改插件 plugin creation" },
  { name: "github", when: "GitHub PR/Issue gh" },
  { name: "feishu", when: "飞书消息/文档/日历 lark-cli" },
  { name: "wecom", when: "企业微信邮件/日程/会议 wecom-cli" },
  { name: "nexon-guide", when: "Nexon 配置排错" },
  { name: "skill-creator", when: "写 SKILL.md" },
  { name: "pptx", when: "演示文稿 PPT" },
  { name: "docx", when: "Word 文档" },
  { name: "xlsx", when: "电子表格 Excel" },
  { name: "pdf", when: "PDF 文档" },
];

function skillRoutingLine(skills: readonly Skill[]): string {
  const builtinPresent = new Set(
    skills.filter((skill) => skill.source === "builtin" && !skill.error).map((skill) => skill.name),
  );
  const routes: string[] = [];
  for (const route of BUILTIN_SKILL_ROUTES) {
    if (builtinPresent.has(route.name)) routes.push(`${route.when} → ${route.name}`);
  }
  const declaredNames = new Set<string>();
  for (const skill of skills) {
    if (skill.error || skill.source === "builtin" || !skill.routes?.length) continue;
    if (declaredNames.has(skill.name)) continue;
    declaredNames.add(skill.name);
    for (const route of skill.routes) routes.push(`${oneLine(route, MAX_ROUTE_CHARS)} → ${skill.name}`);
  }
  if (routes.length === 0) return "";
  return `Routes (load with skill_search(name) first): ${routes.join("; ")}.`;
}
const SKILL_DEGRADED_NOTE =
  "Some skills are listed by name only over budget; call skill_search with their name for the full text; other files: bash.";
const SKILL_TRUNCATED = "… (skill list truncated)";

export type SkillPresentation = "description" | "name-only";

export interface SkillPromptEntry {
  name: string;
  presentation: SkillPresentation;
}

export interface SkillPromptResult {
  text: string;
  /** True when the block degraded skills to name-only or left skills out. */
  truncated: boolean;
  /** True when at least one listed skill is shown by name only instead of with its description. */
  degraded: boolean;
  /** Names of usable skills that did not fit even as a name-only line. */
  omitted: string[];
  entries: SkillPromptEntry[];
}

export interface SkillView extends Skill {
  whenToUse: string;
  searchKeywords: string[];
  routes: string[];
  presentation: SkillPresentation;
}

export interface SkillListPayload {
  skills: SkillView[];
  prompt: { truncated: boolean; degraded: boolean; omitted: string[] };
}

/**
 * The system-prompt block: names, descriptions and when-to-use lines only; a skill's line never
 * repeats its absolute path, because the catalogue is loaded by name and the path is repeated on
 * every line otherwise. A single-skill block (an `$name` expansion) starts with the skill's file
 * path so the model can reach the skill's auxiliary files. Full bodies are intentionally excluded
 * so the transcript stays small and the model loads a skill on demand.
 *
 * Built-in skills are protected first: they keep their description under budget pressure. Other
 * skills degrade to a name-only line before anything is dropped, preserving their relative order;
 * only when even the name-only list cannot fit are trailing non-built-in skills left out and named
 * in the truncation marker. The block is deterministic, so an unchanged skill list yields the same
 * bytes on every turn.
 *
 * The size limit is a share of the model's context window when the caller knows it: the block is
 * counted in characters, so the window is taken in tokens and multiplied by a rough
 * characters-per-token estimate. The share is bounded below and above so a small window still
 * has room for the built-in lines, when-to-use lines and degradation notes. Without a window the
 * fixed cap is used.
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
/**
 * 3% of the window. The listing is what tells the model a skill exists and when it applies; a
 * share that degrades a normal library to name-only lines hides skills the model would have used,
 * for a saving of a few thousand tokens on a large window. The ceiling grows with it so a large
 * window can keep a real library's descriptions instead of degrading them.
 */
const DEFAULT_SKILL_RATIO = 0.03;
/**
 * A caller that does not know the window sees a fixed cap. Kept modest because the window is
 * unknown, but large enough that a typical installed library stays described instead of degraded.
 */
const DEFAULT_SKILL_MAX_CHARS = 8000;
/**
 * The window-based budget never drops below this, so a small window still holds the built-in
 * skills with their descriptions, when-to-use lines, the read-body instruction and the degraded
 * note/marker; it never grows past the ceiling, so the block cannot crowd out the conversation on
 * a very large window. The floor was 2,000 before when-to-use lines and the read-body sentence
 * were added; 3,000 held the six original built-ins, 3,800 the nine, and 4,800 holds the thirteen
 * (github, nexon-guide, skill-creator and the four office skills) with their full lines.
 */
const SKILL_BUDGET_FLOOR = 4800;
const SKILL_BUDGET_CEILING = 64000;

/**
 * The character cap for one prompt block, from an explicit cap or a share of the window.
 * Window form: `min(64000, max(4800, floor(tokens × 4 chars/token × ratio)))`.
 * At 200k tokens that is 24,000 characters; at 8k it is the floor.
 */
function skillBudget(opts?: SkillPromptOptions): number {
  if (opts?.maxChars !== undefined) return Math.max(0, opts.maxChars);
  const window = opts?.contextWindowTokens;
  if (window === undefined || !Number.isFinite(window) || window <= 0) return DEFAULT_SKILL_MAX_CHARS;
  const ratio = opts?.ratio === undefined || !Number.isFinite(opts.ratio) ? DEFAULT_SKILL_RATIO : Math.max(0, opts.ratio);
  const share = Math.floor(window * CHARS_PER_TOKEN * ratio);
  return Math.min(SKILL_BUDGET_CEILING, Math.max(SKILL_BUDGET_FLOOR, share));
}

interface RenderedSkill {
  order: number;
  skill: Skill;
  full: string;
  nameOnly: string;
}

function renderSkill(skill: Skill, order: number): RenderedSkill {
  const name = oneLine(skill.name, 120);
  const description = skill.description ? oneLine(skill.description, 300) : "(no description)";
  // Only a skill that says when it applies gets the segment. Repeating the description there would
  // spend the block's budget twice on the same sentence, and the description already says it.
  const when = skill.whenToUse?.trim() ? oneLine(skill.whenToUse, 200) : "";
  return {
    order,
    skill,
    full: when ? `- ${name}: ${description} [when to use: ${when}]` : `- ${name}: ${description}`,
    nameOnly: `- ${name}`,
  };
}

export function skillPromptResult(skills: Skill[], opts?: SkillPromptOptions): SkillPromptResult {
  const enabled = new Set(opts?.enabled ?? []);
  const usable = skills.filter((skill) => (
    !skill.error && (skill.tier !== "default_false" || enabled.has(skill.name))
  ));
  if (usable.length === 0) {
    return { text: "", truncated: false, degraded: false, omitted: [], entries: [] };
  }
  const maxChars = skillBudget(opts);
  const items = usable.map((skill, order) => renderSkill(skill, order));
  // A catalogue block drops the repeated absolute path, but a single-skill block (the `$name`
  // expansion) opens with the skill's file so the model can read its auxiliary files with bash.
  const single = usable.length === 1 && usable[0] ? usable[0] : null;
  const skillFileHeader = single && !single.path.startsWith("builtin://") ? `Skill file: ${single.path}` : "";
  const included = items.slice();
  // Built-ins are protected first: every non-built-in description is given up before any
  // non-built-in line is left out, and no built-in is left out while another can be kept.
  const described = new Set<RenderedSkill>(items);
  const omitted: RenderedSkill[] = [];

  const omittedMarker = (names: string[], extra: number): string => {
    const shown = names.join(", ");
    const more = extra > 0 ? `${shown ? ", " : ""}… +${extra} more` : "";
    return `… (skill list truncated; left out: ${shown}${more})`;
  };

  const render = (names = omitted.map((item) => item.skill.name), extra = 0): string => {
    const degraded = included.some((item) => !described.has(item));
    const lines = included.map((item) => (described.has(item) ? item.full : item.nameOnly));
    const marker = omitted.length > 0
      ? omittedMarker(names, extra)
      : degraded
        ? SKILL_TRUNCATED
        : "";
    return [
      skillFileHeader,
      SKILL_PROMPT_HEADER,
      skillRoutingLine(included.map((item) => item.skill)),
      ...(degraded ? [SKILL_DEGRADED_NOTE] : []),
      ...lines,
      ...(marker ? [marker] : []),
    ].filter(Boolean).join("\n");
  };

  // Try the full block first; over budget, give up non-built-in descriptions from the end (the
  // relative order never changes) while protected built-ins keep theirs.
  if (render().length > maxChars) {
    for (let index = included.length - 1; index >= 0 && render().length > maxChars; index--) {
      const item = included[index];
      if (item && item.skill.source !== "builtin") described.delete(item);
    }
  }

  // Still over budget: leave out trailing non-built-in skills, naming them in the marker.
  while (render().length > maxChars) {
    let dropAt = -1;
    for (let index = included.length - 1; index >= 0; index--) {
      if (included[index]?.skill.source !== "builtin") {
        dropAt = index;
        break;
      }
    }
    if (dropAt < 0) break;
    const [dropped] = included.splice(dropAt, 1);
    if (dropped) omitted.unshift(dropped);
  }

  let text = render();
  if (text.length > maxChars && omitted.length > 0) {
    // Name as many left-out skills as fit; when even that is too long, keep the marker itself and
    // count the rest instead of exceeding the budget.
    const all = omitted.map((item) => item.skill.name);
    let best = "";
    for (let count = all.length; count >= 0; count--) {
      const candidate = render(all.slice(0, count), all.length - count);
      if (candidate.length <= maxChars) {
        best = candidate;
        break;
      }
    }
    if (best) text = best;
  }
  if (text.length > maxChars) text = text.slice(0, maxChars);

  const degraded = included.some((item) => !described.has(item));
  const omittedNames = omitted.map((item) => item.skill.name);
  const entries: SkillPromptEntry[] = items.map((item) => ({
    name: item.skill.name,
    presentation: included.includes(item) && described.has(item) ? "description" : "name-only",
  }));
  return {
    text,
    truncated: degraded || omitted.length > 0,
    degraded,
    omitted: omittedNames,
    entries,
  };
}

export function skillPrompt(skills: Skill[], opts?: SkillPromptOptions): string {
  return skillPromptResult(skills, opts).text;
}

/** The settings page's skill list: each skill's current prompt presentation plus block status. */
export function skillListPayload(skills: Skill[], opts?: SkillPromptOptions): SkillListPayload {
  const result = skillPromptResult(skills, opts);
  const presentations = new Map(result.entries.map((entry) => [entry.name, entry.presentation]));
  const omitted = new Set(result.omitted);
  return {
    skills: skills.map((skill) => ({
      ...skill,
      whenToUse: skill.whenToUse ?? "",
      searchKeywords: skill.searchKeywords ?? [],
      routes: skill.routes ?? [],
      presentation: omitted.has(skill.name) ? "name-only" : presentations.get(skill.name) ?? "name-only",
    })),
    prompt: {
      truncated: result.truncated,
      degraded: result.degraded,
      omitted: result.omitted,
    },
  };
}

export interface SkillSearchOptions {
  /** Words matched against name, description and body. */
  query?: string;
  /** Exact skill name to load directly. */
  name?: string;
  /** `default_false` skills the person turned on; the rest stay out unless named directly. */
  enabled?: string[];
}

const CJK_QUERY = /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+$/;

/** A query with no spaces made only of CJK characters, which whitespace splitting cannot tokenize. */
function isCjkQuery(query: string): boolean {
  return CJK_QUERY.test(query);
}

/**
 * Scores a Chinese query by its whole string plus adjacent character pairs (and single characters
 * when the query is one character). Matching against curated keywords carries the most weight, so
 * an unrelated Chinese prompt stays at zero instead of matching a stray common character.
 */
function scoreCjkQuery(skill: Skill, query: string): number {
  const nameLower = skill.name.toLowerCase();
  const description = skill.description.toLowerCase();
  const body = skill.body.toLowerCase();
  const keywords = (skill.searchKeywords ?? []).map((keyword) => keyword.toLowerCase()).join("\n");
  const chars = [...query];
  const bigrams: string[] = [];
  for (let index = 0; index + 1 < chars.length; index++) {
    bigrams.push(`${chars[index]}${chars[index + 1]}`);
  }
  let score = 0;
  if (keywords.includes(query)) score += 12;
  if (nameLower.includes(query)) score += 10;
  if (description.includes(query)) score += 8;
  if (body.includes(query)) score += 4;
  for (const gram of bigrams) {
    if (keywords.includes(gram)) score += 6;
    if (nameLower.includes(gram)) score += 4;
    if (description.includes(gram)) score += 3;
    if (body.includes(gram)) score += 1;
  }
  for (const char of chars) {
    if (keywords.includes(char)) score += 2;
    if (nameLower.includes(char)) score += 2;
    if (description.includes(char)) score += 1;
  }
  return score;
}

const CJK_MIN_SCORE = 4;

/**
 * Finds skills for the `skill_search` tool: an exact name returns that skill, otherwise words rank
 * name, description and body matches. Chinese queries without spaces are also split into
 * characters and character pairs and scored against search keywords. `default_false` skills are
 * hidden unless the person enabled them or the caller named the skill exactly.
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
  if (isCjkQuery(query)) {
    // A Chinese query that is a skill's own name takes that skill and nothing else.
    const exactQuery = visible.find((skill) => skill.name.toLowerCase() === query);
    if (exactQuery) return [exactQuery];
    const scoredCjk: Array<{ skill: Skill; score: number }> = [];
    for (const skill of visible) {
      const score = scoreCjkQuery(skill, query);
      if (score >= CJK_MIN_SCORE) scoredCjk.push({ skill, score });
    }
    scoredCjk.sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));
    return scoredCjk.slice(0, 5).map((row) => row.skill);
  }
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
