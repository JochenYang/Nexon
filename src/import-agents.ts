/**
 * Importing configuration a person already keeps for other agents on this machine.
 *
 * Discovery is read-only and bounded: it looks at hidden folders in the user's home (and one level
 * of `.config` below it) for MCP server files, skill folders and instruction files, and reports
 * what it found without starting anything or exposing secret values. Import runs the selection
 * through the same validation Nexon uses for its own settings, never overwrites an existing
 * entry, and leaves anything not selected untouched.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { INSTRUCTION_FILES, updateGlobalInstructions } from "./instructions.js";
import { redactSecrets } from "./memory.js";
import {
  parseServerConfig,
  serverConfigEntry,
  updateUserMcpConfig,
  type McpServerConfig,
} from "./mcp.js";

export type ImportKind = "mcp" | "skill" | "instructions";
/** Known skip reasons the page can translate; other skips carry a backend message only. */
export type ImportReasonCode = "not-available" | "already-configured" | "already-installed" | "already-imported";

export interface ImportItem {
  /** Stable within its source: `<kind>:<name>`. */
  id: string;
  kind: ImportKind;
  name: string;
  /** Safe one-line summary; never carries env/header/URL secret values. */
  detail: string;
}

export interface ImportSource {
  /** Stable id: the source folder's path relative to the user's home, with `/` separators. */
  id: string;
  label: string;
  items: ImportItem[];
}

export interface ImportSelection {
  source: string;
  items: string[];
}

export interface ImportOutcome {
  imported: Array<{ kind: ImportKind; name: string; source: string }>;
  skipped: Array<{ kind: ImportKind; name: string; source: string; reason: string; code?: ImportReasonCode }>;
}

interface RawItem extends ImportItem {
  /** The config file an MCP item was read from. */
  configFile?: string;
  /** The raw MCP server entry; never shown to the page. */
  raw?: unknown;
  /** The skill folder or instruction file on disk. */
  file?: string;
}

interface RawSource {
  id: string;
  label: string;
  items: RawItem[];
}

const MAX_CANDIDATE_ROOTS = 80;
const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_SKILL_FILE_BYTES = 512 * 1024;
const MAX_INSTRUCTION_BYTES = 512 * 1024;
const MAX_COPY_FILES = 200;
const MAX_COPY_BYTES = 5 * 1024 * 1024;
const MAX_COPY_DEPTH = 8;
/** Across every candidate folder: how many config/skill files one scan may read and how big. */
const SCAN_MAX_FILES = 160;
const SCAN_MAX_BYTES = 8 * 1024 * 1024;
const SCAN_MAX_FILES_PER_ROOT = 40;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MCP_FILES = ["mcp.json", ".mcp.json", "mcp_servers.json", "settings.json", "config.json"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A regular file that is not a link: the scanner never follows links out of a candidate folder. */
function regularFile(file: string, maxBytes: number): fs.Stats | null {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return stat;
  } catch {
    return null;
  }
}

interface ScanBudget {
  files: number;
  bytes: number;
}

/**
 * Reads a small regular text file for scanning. The lstat never follows links, and the opened
 * handle is checked with fstat and compared with that lstat so a path swapped for a link between
 * the two is not followed either. `budget` caps the total files and bytes one scan may read.
 */
function readBoundedText(file: string, maxBytes: number, budget?: ScanBudget): string | null {
  if (budget && (budget.files >= SCAN_MAX_FILES || budget.bytes >= SCAN_MAX_BYTES)) return null;
  let before: fs.Stats;
  try {
    before = fs.lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.size > maxBytes) return null;
  } catch {
    return null;
  }
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.size > maxBytes) return null;
    if (before.ino !== 0 && opened.ino !== 0 && opened.ino !== before.ino) return null;
    if (budget) {
      if (budget.bytes + opened.size > SCAN_MAX_BYTES) return null;
      budget.files += 1;
      budget.bytes += opened.size;
    }
    const buffer = Buffer.allocUnsafe(opened.size);
    let read = 0;
    while (read < opened.size) {
      const n = fs.readSync(fd, buffer, read, opened.size - read, read);
      if (n <= 0) break;
      read += n;
    }
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
  }
}

/** A real folder that is not a link. */
function realDir(dir: string): boolean {
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

function clip(text: string, max = 200): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}

/** A safe summary of an MCP entry: the program and arguments, or the URL without credentials/query. */
function mcpDetail(raw: unknown): string {
  if (!isRecord(raw)) return "MCP server";
  if (typeof raw.url === "string") {
    try {
      const parsed = new URL(raw.url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        // Scheme and host only: a token can sit in the path just as easily as in the query.
        return clip(`url: ${parsed.protocol}//${parsed.host}`);
      }
    } catch {
      // Fall through to the generic word below; the raw value may hold a secret.
    }
    return "url: (remote server)";
  }
  if (typeof raw.command === "string") {
    const args = Array.isArray(raw.args) ? raw.args : [];
    // Argument values can carry tokens under any flag name; only their count is shown.
    return clip(`command: ${raw.command}${args.length > 0 ? ` (+${args.length} args)` : ""}`);
  }
  return "MCP server";
}

function skillDescription(text: string): string {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (front) {
    const line = /^description:\s*(.+)$/m.exec(front[1] ?? "");
    if (line?.[1]) return clip(redactSecrets(line[1].trim().replace(/^["']|["']$/g, "")), 160);
  }
  return "Skill";
}

function scanRoot(root: string, id: string, label: string, budget: ScanBudget): RawSource | null {
  const items: RawItem[] = [];
  const seen = new Set<string>();
  const push = (item: RawItem): void => {
    if (items.length >= 200 || seen.has(item.id)) return;
    seen.add(item.id);
    items.push(item);
  };

  // Well-known file names first, then any other direct JSON file in the folder (a tool's own
  // single-file config, hidden or not). Only an object with `mcpServers` counts; the rest is
  // ignored, and both the name count and the actual reads are capped.
  const configNames: string[] = [];
  const addConfig = (name: string): void => {
    if (configNames.length >= SCAN_MAX_FILES_PER_ROOT || configNames.includes(name)) return;
    if (regularFile(path.join(root, name), MAX_CONFIG_BYTES) === null) return;
    configNames.push(name);
  };
  for (const name of MCP_FILES) addConfig(name);
  try {
    const direct = fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.isSymbolicLink() && entry.name.toLowerCase().endsWith(".json"))
      .map((entry) => entry.name)
      .sort();
    for (const name of direct) addConfig(name);
  } catch {
    // An unreadable folder still contributes its well-known files checked above.
  }

  for (const name of configNames) {
    const file = path.join(root, name);
    const text = readBoundedText(file, MAX_CONFIG_BYTES, budget);
    if (text === null) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) continue;
    for (const [server, raw] of Object.entries(parsed.mcpServers)) {
      if (!isRecord(raw)) continue;
      push({ id: `mcp:${server}`, kind: "mcp", name: server, detail: mcpDetail(raw), configFile: file, raw });
    }
  }

  const skillRoot = path.basename(root).toLowerCase() === "skills" ? root : path.join(root, "skills");
  if (realDir(skillRoot)) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(skillRoot, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !NAME_RE.test(entry.name)) continue;
      const dir = path.join(skillRoot, entry.name);
      const file = path.join(dir, "SKILL.md");
      if (regularFile(file, MAX_SKILL_FILE_BYTES) === null) continue;
      const text = readBoundedText(file, MAX_SKILL_FILE_BYTES, budget);
      if (text === null) continue;
      push({ id: `skill:${entry.name}`, kind: "skill", name: entry.name, detail: skillDescription(text), file: dir });
    }
  }

  for (const name of INSTRUCTION_FILES) {
    const file = path.join(root, name);
    const stat = regularFile(file, MAX_INSTRUCTION_BYTES);
    if (stat === null) continue;
    push({ id: `instructions:${name}`, kind: "instructions", name, detail: `${stat.size} bytes`, file });
  }

  return items.length > 0 ? { id, label, items } : null;
}

function candidateRoots(userHome: string): Array<{ dir: string; id: string; label: string }> {
  const roots: Array<{ dir: string; id: string; label: string }> = [];
  const add = (dir: string, id: string, label: string): void => {
    if (roots.length >= MAX_CANDIDATE_ROOTS) return;
    if (!realDir(dir)) return;
    if (roots.some((row) => row.dir.toLowerCase() === dir.toLowerCase())) return;
    roots.push({ dir, id, label });
  };
  add(userHome, ".", "(home)");
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(userHome, { withFileTypes: true });
  } catch {
    entries = [];
  }
  const hidden = entries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && entry.name.startsWith(".")
      && entry.name !== ".nexon" && entry.name !== ".git" && entry.name !== ".agents")
    .map((entry) => entry.name)
    .sort();
  for (const name of hidden) add(path.join(userHome, name), name, name);
  const configDir = path.join(userHome, ".config");
  if (realDir(configDir)) {
    try {
      for (const entry of fs.readdirSync(configDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name === "nexon") continue;
        add(path.join(configDir, entry.name), `.config/${entry.name}`, `.config/${entry.name}`);
      }
    } catch {
      // An unreadable .config contributes nothing.
    }
  }
  return roots;
}

function scan(userHome: string): RawSource[] {
  const out: RawSource[] = [];
  const budget: ScanBudget = { files: 0, bytes: 0 };
  for (const root of candidateRoots(userHome)) {
    const source = scanRoot(root.dir, root.id, root.label, budget);
    if (source) out.push(source);
  }
  return out;
}

/** Lists what other agents' config folders on this machine hold, without changing anything. */
export function discoverAgentImports(opts: { userHome?: string } = {}): ImportSource[] {
  const userHome = path.resolve(opts.userHome ?? os.homedir());
  return scan(userHome).map((source) => ({
    id: source.id,
    label: source.label,
    items: source.items.map(({ id, kind, name, detail }) => ({ id, kind, name, detail })),
  }));
}

function copySkillDir(srcDir: string, target: string): void {
  let files = 0;
  let bytes = 0;
  const walk = (from: string, to: string, depth: number): void => {
    if (depth > MAX_COPY_DEPTH) throw new Error("the skill folder is nested too deeply");
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const fromPath = path.join(from, entry.name);
      const toPath = path.join(to, entry.name);
      const stat = fs.lstatSync(fromPath);
      if (stat.isSymbolicLink()) throw new Error(`the skill folder contains a link (${entry.name})`);
      if (stat.isDirectory()) {
        walk(fromPath, toPath, depth + 1);
      } else if (stat.isFile()) {
        files += 1;
        bytes += stat.size;
        if (files > MAX_COPY_FILES) throw new Error(`the skill has more than ${MAX_COPY_FILES} files`);
        if (bytes > MAX_COPY_BYTES) throw new Error(`the skill is larger than ${MAX_COPY_BYTES} bytes`);
        fs.writeFileSync(toPath, fs.readFileSync(fromPath));
      } else {
        throw new Error(`the skill folder contains an unsupported entry (${entry.name})`);
      }
    }
  };
  walk(srcDir, target, 0);
}

/**
 * Appends one source's instructions to the person's global AGENTS.md through the same validated,
 * locked, atomic write the personalization page uses. An exact earlier block from the same source
 * is not repeated; the same words appearing incidentally elsewhere do not count.
 */
function appendInstructions(home: string, sourceLabel: string, content: string): boolean {
  const marker = `<!-- imported from ${sourceLabel.replace(/[\r\n]+/g, " ").replace(/--+/g, "-")} -->`;
  // Line endings are normalized before the block is written and compared, so a CRLF source file
  // deduplicates against the LF file read back.
  const trimmed = content.replace(/\r\n?/g, "\n").trim();
  let changed = false;
  updateGlobalInstructions(home, (state) => {
    if (state.problem) {
      throw new Error(`the existing AGENTS.md cannot be updated because ${state.problem}; edit it directly`);
    }
    if (state.truncated) {
      throw new Error(`the existing AGENTS.md is longer than ${state.maxChars} characters; shorten it to at most ${state.maxChars} characters before importing`);
    }
    const block = `${marker}\n${trimmed}\n`;
    if (!state.exists) {
      changed = true;
      return block;
    }
    const existing = state.instructions.replace(/\r\n?/g, "\n");
    const needle = `${marker}\n${trimmed}`;
    for (let at = existing.indexOf(needle); at >= 0; at = existing.indexOf(needle, at + 1)) {
      const after = existing.charAt(at + needle.length);
      if (after === "" || after === "\n") return null;
    }
    changed = true;
    return existing.trim() === "" ? block : `${existing.trimEnd()}\n\n${block}`;
  });
  return changed;
}

/** Applies the selected items. Selections are matched against a fresh scan, never raw paths. */
export function importAgentItems(opts: {
  home: string;
  userHome?: string;
  selections: ImportSelection[];
}): ImportOutcome {
  const home = path.resolve(opts.home);
  const userHome = path.resolve(opts.userHome ?? os.homedir());
  const sources = new Map(scan(userHome).map((source) => [source.id, source]));
  const outcome: ImportOutcome = { imported: [], skipped: [] };
  const done = new Set<string>();

  for (const selection of Array.isArray(opts.selections) ? opts.selections : []) {
    if (!isRecord(selection) || typeof selection.source !== "string" || !Array.isArray(selection.items)) continue;
    const source = sources.get(selection.source);
    for (const wanted of selection.items) {
      if (typeof wanted !== "string") continue;
      const key = `${selection.source}\u0000${wanted}`;
      if (done.has(key)) continue;
      done.add(key);
      const item = source?.items.find((row) => row.id === wanted);
      const colon = wanted.indexOf(":");
      const fallbackKind = (wanted.slice(0, colon) === "skill" || wanted.slice(0, colon) === "instructions" ? wanted.slice(0, colon) : "mcp") as ImportKind;
      const fallbackName = colon >= 0 ? wanted.slice(colon + 1) : wanted;
      const base = { source: selection.source, ...(item ? { kind: item.kind, name: item.name } : { kind: fallbackKind, name: fallbackName }) };
      if (!source || !item) {
        outcome.skipped.push({ ...base, reason: "no longer available", code: "not-available" });
        continue;
      }
      try {
        if (item.kind === "mcp") {
          if (!NAME_RE.test(item.name)) throw new Error("the server name is not usable");
          const file = item.configFile ?? "mcp.json";
          const config: McpServerConfig = parseServerConfig(file, item.name, item.raw, "user");
          let added = false;
          updateUserMcpConfig(home, (servers) => {
            if (Object.hasOwn(servers, item.name)) return;
            servers[item.name] = serverConfigEntry(config);
            added = true;
          });
          if (added) outcome.imported.push(base);
          else outcome.skipped.push({ ...base, reason: "already configured in Nexon", code: "already-configured" });
        } else if (item.kind === "skill") {
          if (!NAME_RE.test(item.name) || !item.file) throw new Error("the skill name is not usable");
          const skillsRoot = path.join(home, "skills");
          const target = path.join(skillsRoot, item.name);
          if (fs.existsSync(target)) {
            outcome.skipped.push({ ...base, reason: "already installed", code: "already-installed" });
            continue;
          }
          fs.mkdirSync(skillsRoot, { recursive: true });
          const temp = path.join(skillsRoot, `.import-${crypto.randomBytes(6).toString("hex")}`);
          try {
            copySkillDir(item.file, temp);
            if (fs.existsSync(target)) throw Object.assign(new Error("already installed"), { alreadyThere: true });
            fs.renameSync(temp, target);
          } catch (err) {
            try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* gone */ }
            if (isRecord(err) && (err as { alreadyThere?: unknown }).alreadyThere === true) {
              outcome.skipped.push({ ...base, reason: "already installed", code: "already-installed" });
              continue;
            }
            throw err;
          }
          outcome.imported.push(base);
        } else {
          if (!item.file) throw new Error("the instruction file is missing");
          const content = fs.readFileSync(item.file, "utf8");
          if (content.trim() === "") throw new Error("the instruction file is empty");
          const changed = appendInstructions(home, source.label, content);
          if (changed) outcome.imported.push(base);
          else outcome.skipped.push({ ...base, reason: "already imported", code: "already-imported" });
        }
      } catch (err) {
        outcome.skipped.push({ ...base, reason: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  return outcome;
}
