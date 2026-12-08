import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { isTrusted, nexonHome } from "./session.js";

/**
 * Cross-session memory, stored as one Markdown file per entry under
 * `<home>/memory/`, with `MEMORY.md` as the index the system prompt receives.
 *
 * Design constraints:
 *  - An entry exists because the model chose to save it (or the person did, from the settings
 *    page). Nothing here summarizes a conversation on its own: what is worth keeping is the
 *    model's judgement, and the harness only validates the file it writes.
 *  - The model reads the index (name, description, file) and opens an entry through the memory
 *    tool when it applies; bodies are never pushed into the prompt.
 *  - Memory is gated by folder trust: an untrusted folder neither injects nor
 *    writes (the same `isTrusted` semantics skills and MCP use).
 *  - A write is scanned for credential-shaped text and refused, because a
 *    memory entry is persisted into every future prompt.
 *  - File names are strict (`[a-z0-9-]`, at most 64), which is also the path
 *    traversal defense: no `..`, no separators, no absolute paths.
 *  - Writes are atomic (temporary file + rename) like the rest of `~/.nexon`.
 */

export const MAX_ENTRY_BYTES = 8 * 1024;
export const MAX_ENTRY_NAME = 64;
export const MAX_DESCRIPTION_CHARS = 200;
export const MAX_INDEX_LINES = 100;
/** How many entries the system-prompt index lists at most. */
export const MAX_PROMPT_ENTRIES = 40;
/** How many characters the system-prompt index may take at most. */
export const MAX_PROMPT_CHARS = 4_000;

export const MEMORY_TYPES = ["user", "feedback", "project", "reference"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

const NAME_RE = /^[a-z0-9-]{1,64}$/;
const INDEX_FILE = "MEMORY.md";
const FRONTMATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export interface MemoryEntry {
  name: string;
  description: string;
  type: MemoryType;
  /** File name inside the memory folder, `"<name>.md"`. */
  file: string;
  /** The entry file's size in bytes. */
  bytes: number;
}

export interface MemoryEntryInput {
  name: string;
  description?: string;
  type?: string;
  body: string;
}

export interface MemoryIndex {
  /** The exact text the system prompt receives; empty when nothing is available. */
  text: string;
  /** True when entries or characters were cut by the prompt limits. */
  truncated: boolean;
  /** How many entries exist (not how many are listed). */
  count: number;
  /** The folder the entries live in. */
  dir: string;
  /** Whether this folder's memory may be read and written at all. */
  trusted: boolean;
}

export interface MemoryOptions {
  home?: string;
  /** The folder whose trust decides whether memory is visible. Default: process.cwd(). */
  cwd?: string;
  /** Overrides the trust lookup (tests, callers that already know). */
  trusted?: boolean;
}

/** An error with the HTTP status the API should answer with. */
export class MemoryError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "MemoryError";
    this.status = status;
  }
}

/** A credential-shaped match, named for the reason but never echoing the text. */
interface SecretPattern {
  label: string;
  re: RegExp;
}

const SECRET_PATTERNS: SecretPattern[] = [
  { label: "private key", re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/ },
  { label: "API key", re: /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}\b/ },
  { label: "API key", re: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { label: "GitHub token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/ },
  { label: "AWS access key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { label: "Slack token", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/ },
  { label: "Stripe key", re: /\b[rs]k_live_[A-Za-z0-9]{20,}\b/ },
  { label: "JSON Web Token", re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { label: "bearer token", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i },
  {
    label: "credential assignment",
    re: /\b(?:api[_-]?key|secret|token|password|passwd|pwd|access[_-]?key|client[_-]?secret)\b\s*[:=]\s*["'`]?[A-Za-z0-9._~+/=-]{8,}/i,
  },
  { label: "credentials in a URL", re: /\/\/[^/\s:@]+:[^/\s@]+@[^\s/]+/ },
];

/** The same pattern with a gap allowed between its literal characters: `sk-\nlive…` is one key. */
function tolerant(re: RegExp): RegExp {
  let source = "";
  let inClass = false;
  let inQuantifier = false;
  for (let at = 0; at < re.source.length; at += 1) {
    const ch = re.source[at];
    if (ch === "\\") {
      source += re.source.slice(at, at + 2);
      at += 1;
      continue;
    }
    if (ch === "[") inClass = true;
    if (ch === "]") inClass = false;
    if (ch === "{") inQuantifier = true;
    if (ch === "}") inQuantifier = false;
    source += ch;
    // Inside a class or a quantifier a gap would change what the pattern means, so it only goes
    // after a literal that no quantifier follows.
    const next = re.source[at + 1] ?? "";
    if (!inClass && !inQuantifier && /[A-Za-z0-9-]/.test(ch) && !/[{}*+?]/.test(next)) source += "\\s*";
  }
  return new RegExp(source, re.flags);
}

const TOLERANT_PATTERNS: SecretPattern[] = SECRET_PATTERNS.map((pattern) => ({
  label: pattern.label,
  re: tolerant(pattern.re),
}));

/** The kind of credential an entry looks like, or null when it looks clean. */
export function findSecret(text: string): string | null {
  for (const pattern of [...SECRET_PATTERNS, ...TOLERANT_PATTERNS]) {
    if (pattern.re.test(text)) return pattern.label;
  }
  // A key inside a base64 blob is the same key.
  for (const blob of text.match(/[A-Za-z0-9+/]{24,}={0,2}/g) ?? []) {
    try {
      const decoded = Buffer.from(blob, "base64").toString("utf8");
      for (const pattern of SECRET_PATTERNS) {
        if (pattern.re.test(decoded)) return pattern.label;
      }
    } catch {
      // Not base64 after all.
    }
  }
  return null;
}

/** Replace credential-shaped runs with `[redacted]`; used for error summaries. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(new RegExp(pattern.re.source, `${pattern.re.flags.replace(/g/g, "")}g`), "[redacted]");
  }
  return out;
}

/**
 * Memory is per project: the service serves several folders, and each one's
 * entries must stay invisible to the others. The key is a readable slug plus a
 * path hash, so the folder name is stable across processes and cannot collide
 * with another project that shares a basename.
 */
export function projectMemoryKey(cwd: string): string {
  const resolved = path.resolve(cwd);
  // Windows paths are case-insensitive, which is also how `isTrusted` compares them.
  const identity = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const digest = crypto.createHash("sha256").update(identity).digest("hex").slice(0, 16);
  const slug = path.basename(resolved).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
  return `${slug || "project"}-${digest}`;
}

/** The folder that holds every project's memory. `home` normally is `~/.nexon`. */
export function memoryDir(home = nexonHome()): string {
  return path.join(home, "memory");
}

/** One project's entries, always under `<home>/memory/`. */
export function projectMemoryDir(home: string, cwd: string): string {
  return path.join(memoryDir(home), "projects", projectMemoryKey(cwd));
}

/** A memory name that is safe as a file name: lowercase letters, digits, dashes. */
export function isValidMemoryName(name: string): boolean {
  return NAME_RE.test(name);
}

function isMemoryType(value: unknown): value is MemoryType {
  return typeof value === "string" && (MEMORY_TYPES as readonly string[]).includes(value);
}

function oneLine(value: string, maxChars: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length <= maxChars ? flat : `${flat.slice(0, Math.max(0, maxChars - 1))}…`;
}

function writeAtomic(file: string, text: string): void {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, file);
}

/** Frontmatter is optional on read but always written; a broken file is skipped by the caller. */
function parseEntryFile(text: string): { description: string; type: MemoryType; body: string } {
  const match = FRONTMATTER.exec(text);
  let data: Record<string, unknown> = {};
  let body = text;
  if (match) {
    body = text.slice(match[0].length);
    try {
      const parsed: unknown = parseYaml(match[1]);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      // A malformed block still leaves a readable body; metadata falls back to defaults.
    }
  }
  const description = typeof data.description === "string" ? data.description : "";
  const metadata = data.metadata;
  const rawType = metadata && typeof metadata === "object" && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>).type
    : data.type;
  return {
    description,
    type: isMemoryType(rawType) ? rawType : "user",
    body: body.replace(/^\r?\n/, ""),
  };
}

/** One index line: `- [标题](文件.md) — 一句钩子`. */
export function indexLine(entry: MemoryEntry): string {
  return `- [${entry.name}](${entry.file}) — ${oneLine(entry.description || "(no description)", 160)}`;
}

export class MemoryStore {
  readonly home: string;
  readonly dir: string;
  readonly cwd: string;
  readonly trusted: boolean;

  constructor(opts: MemoryOptions = {}) {
    this.home = opts.home ?? nexonHome();
    this.cwd = path.resolve(opts.cwd ?? process.cwd());
    this.dir = projectMemoryDir(this.home, this.cwd);
    this.trusted = opts.trusted ?? isTrusted(this.cwd, this.home);
  }

  /** Entries from disk, sorted by name. An untrusted folder sees none. */
  list(): MemoryEntry[] {
    if (!this.trusted) return [];
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    const entries: MemoryEntry[] = [];
    for (const file of names) {
      if (file === INDEX_FILE || !file.endsWith(".md")) continue;
      const name = file.slice(0, -3);
      if (!isValidMemoryName(name)) continue;
      const full = path.join(this.dir, file);
      let stat: fs.Stats;
      let text: string;
      try {
        // lstat: a symlink planted in the memory folder must not leak another file.
        const checked = fs.lstatSync(full);
        if (!checked.isFile()) continue;
        stat = checked;
        text = fs.readFileSync(full, "utf8");
      } catch {
        continue;
      }
      const parsed = parseEntryFile(text);
      entries.push({ name, description: parsed.description, type: parsed.type, file, bytes: stat.size });
    }
    return entries.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** One entry's body, or null when it does not exist. */
  read(name: string): { entry: MemoryEntry; body: string } | null {
    if (!isValidMemoryName(name)) return null;
    if (!this.trusted) return null;
    const entry = this.list().find((row) => row.name === name);
    if (!entry) return null;
    let body: string;
    try {
      const parsed = parseEntryFile(fs.readFileSync(path.join(this.dir, entry.file), "utf8"));
      body = parsed.body;
    } catch {
      return null;
    }
    return { entry, body };
  }

  /**
   * The system-prompt block. The same function serves `GET /api/memory` so the
   * page and the prompt cannot drift apart.
   */
  index(): MemoryIndex {
    const entries = this.list();
    if (entries.length === 0) return { text: "", truncated: false, count: 0, dir: this.dir, trusted: this.trusted };
    const header = [
      "Entries saved in earlier sessions, one line each. Read an entry with the memory tool before relying on what it says.",
      `Memory folder: ${this.dir}`,
    ];
    const selected = entries.slice(0, MAX_PROMPT_ENTRIES);
    let truncated = selected.length < entries.length;
    let text = [...header, ...selected.map(indexLine)].join("\n");
    if (text.length > MAX_PROMPT_CHARS) {
      const marker = `\n… (memory index truncated; ${entries.length} entries in ${this.dir})`;
      text = text.slice(0, Math.max(0, MAX_PROMPT_CHARS - marker.length)) + marker;
      truncated = true;
    }
    return { text, truncated, count: entries.length, dir: this.dir, trusted: this.trusted };
  }

  /**
   * Save one entry. Validation happens before anything touches the disk:
   * name shape, description length, body size, index line count, then the
   * credential scan.
   */
  write(input: MemoryEntryInput): MemoryEntry {
    this.assertTrusted("saved");
    const name = String(input.name ?? "").trim();
    if (!isValidMemoryName(name)) {
      throw new MemoryError(
        "A memory name may only use lowercase letters, digits and dashes (at most 64 characters).",
      );
    }
    const description = String(input.description ?? "").replace(/\s+/g, " ").trim();
    if (description.length > MAX_DESCRIPTION_CHARS) {
      throw new MemoryError(`A memory description may be at most ${MAX_DESCRIPTION_CHARS} characters.`);
    }
    const type = input.type === undefined ? "user" : input.type;
    if (!isMemoryType(type)) {
      throw new MemoryError(`A memory type must be one of: ${MEMORY_TYPES.join(", ")}.`);
    }
    const body = String(input.body ?? "");
    if (!body.trim()) throw new MemoryError("A memory entry needs a body.");

    const existing = this.list();
    const already = existing.some((row) => row.name === name);
    if (!already && existing.length >= MAX_INDEX_LINES) {
      throw new MemoryError(`The memory index already holds ${MAX_INDEX_LINES} entries; remove one first.`);
    }

    const frontmatter = stringifyYaml({ name, description, metadata: { type } });
    const content = `---\n${frontmatter}---\n\n${body.trim()}\n`;
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > MAX_ENTRY_BYTES) {
      throw new MemoryError(`A memory entry may be at most ${MAX_ENTRY_BYTES} bytes (this one is ${bytes}).`);
    }

    const secret = findSecret(`${description}\n${body}`);
    if (secret) {
      throw new MemoryError(
        `This entry looks like it contains a ${secret}. Memory must not store credentials; remove it and try again.`,
      );
    }

    fs.mkdirSync(this.dir, { recursive: true });
    writeAtomic(path.join(this.dir, `${name}.md`), content);
    this.writeIndex();
    const saved = this.list().find((row) => row.name === name);
    if (!saved) throw new MemoryError("The entry could not be read back after saving.", 500);
    return saved;
  }

  /** Delete one entry. False when the name is unknown. */
  remove(name: string): boolean {
    this.assertTrusted("changed");
    if (!isValidMemoryName(name)) {
      throw new MemoryError(
        "A memory name may only use lowercase letters, digits and dashes (at most 64 characters).",
      );
    }
    const file = path.join(this.dir, `${name}.md`);
    if (!fs.existsSync(file)) return false;
    fs.rmSync(file, { force: false });
    this.writeIndex();
    return true;
  }

  /** Rewrite `MEMORY.md` from the entries actually on disk. */
  private writeIndex(): void {
    const entries = this.list();
    fs.mkdirSync(this.dir, { recursive: true });
    const text = entries.length ? entries.map(indexLine).join("\n") + "\n" : "";
    writeAtomic(path.join(this.dir, INDEX_FILE), text);
  }

  private assertTrusted(action: string): void {
    if (!this.trusted) {
      throw new MemoryError(`This folder is not trusted, so memory cannot be ${action}.`, 403);
    }
  }
}

/** The prompt block for a folder; the API and `RUNTIME_PROMPT` both call this. */
export function memoryIndexText(opts: MemoryOptions = {}): MemoryIndex {
  try {
    return new MemoryStore(opts).index();
  } catch {
    // Memory must never stop a session from starting.
    return { text: "", truncated: false, count: 0, dir: "", trusted: false };
  }
}
