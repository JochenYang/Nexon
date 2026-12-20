import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { ContentPart } from "./types.js";
import {
  attachmentDegradeReason,
  DEFAULT_MEDIA_LIMITS,
  degradedFileReference,
  isInlineImageMime,
  type MediaDegradeReason,
} from "./media.js";

/**
 * Files the person attached to one session. Everything lives under
 * `<sessionDir>/attachments/`, so a session folder stays portable and the
 * model can read a binary by path with bash instead of receiving it inline.
 */
export interface Attachment {
  id: string;
  name: string;
  path: string;
  bytes: number;
  mime: string;
  kind: "image" | "text" | "file";
  createdAt: number;
  /** Present when the service knows this attachment cannot travel inline; not persisted. */
  degraded_reason?: MediaDegradeReason;
}

export interface AttachmentLimits {
  /** Largest single upload in bytes (default 20 MB). */
  maxBytes?: number;
  /** Most attachments kept at once (default 8). */
  maxCount?: number;
  /** How many characters of a text attachment are inlined (default 200k). */
  maxTextChars?: number;
  /** Largest image kept inline in bytes (default 20 MB); larger images become path references. */
  maxImageBytes?: number;
}

export interface AttachmentContentOptions {
  /** Whether the model accepts inline images; false degrades each image to a path reference. */
  takesImages?: boolean;
  /** Override the single-image inline limit for this call. */
  maxImageBytes?: number;
}

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_COUNT = 8;
const DEFAULT_MAX_TEXT_CHARS = 200_000;
const INDEX_NAME = ".index.json";
const MAX_NAME_CHARS = 120;
/** Leading bytes inspected to classify an upload. */
const HEAD_BYTES = 4096;

/** MIME types that are safe to inline as text in a chat message. */
const TEXT_MIMES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/x-javascript",
  "application/ecmascript",
  "application/x-sh",
  "application/x-yaml",
  "application/yaml",
  "application/toml",
  "application/sql",
  "application/x-httpd-php",
]);

const EXT_MIME: Record<string, string> = {
  // Images.
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  // Text-like.
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".json": "application/json",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".csv": "text/csv",
  ".log": "text/plain",
  ".ini": "text/plain",
  ".cfg": "text/plain",
  ".conf": "text/plain",
  ".env": "text/plain",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".toml": "application/toml",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".jsx": "text/plain",
  ".ts": "text/plain",
  ".tsx": "text/plain",
  ".sh": "application/x-sh",
  ".bash": "application/x-sh",
  ".py": "text/x-python",
  ".go": "text/plain",
  ".rs": "text/plain",
  ".c": "text/plain",
  ".h": "text/plain",
  ".cpp": "text/plain",
  ".hpp": "text/plain",
  ".java": "text/plain",
  ".rb": "text/plain",
  ".php": "text/plain",
  ".sql": "text/plain",
  // Common binary types (kept as paths, never inlined).
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;

/** Keep letters, digits, dots, dashes, underscores and CJK characters. */
const NAME_RE = /[^A-Za-z0-9._\-\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/g;

function positiveInt(value: unknown, fallback: number, label: string): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || !Number.isInteger(value)) {
    throw new TypeError(`${label} must be a positive integer.`);
  }
  return value;
}

/**
 * Guess a MIME type: an explicit declaration wins, then the extension, then
 * magic bytes. Uploaded content is never executed or interpreted.
 */
export function sniffMime(name: string, declared?: string, head?: Buffer): string {
  if (typeof declared === "string") {
    const base = declared.split(";")[0].trim().toLowerCase();
    if (MIME_RE.test(base)) return base;
  }
  const ext = path.extname(typeof name === "string" ? name : "").toLowerCase();
  const byExt = EXT_MIME[ext];
  if (byExt) return byExt;
  if (head && head.length >= 4) {
    const magic = sniffMagic(head);
    if (magic) return magic;
  }
  return "application/octet-stream";
}

function sniffMagic(head: Buffer): string | null {
  const b = head;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && b.toString("ascii", 0, 4) === "GIF8") return "image/gif";
  if (b.length >= 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (b.toString("ascii", 0, 4) === "%PDF") return "application/pdf";
  if (b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) return "application/zip";
  if (b[0] === 0x1f && b[1] === 0x8b) return "application/gzip";
  if (b[0] === 0x42 && b[1] === 0x4d) return "image/bmp";
  return null;
}

function isTextMime(mime: string): boolean {
  return mime.startsWith("text/") || mime.endsWith("+json") || mime.endsWith("+xml") || TEXT_MIMES.has(mime);
}

/**
 * True when the leading bytes look like SVG: `<svg`, or an `<?xml` declaration
 * followed by `<svg`, after an optional byte-order mark and leading whitespace.
 * A `<!-- -->`/`<!DOCTYPE>` prologue is accepted too, and UTF-16 content is
 * matched by ignoring the NUL padding between its code units, so neither a
 * prologue nor a re-encoding gets an SVG past this check.
 */
function looksLikeSvg(head: Buffer): boolean {
  if (!Buffer.isBuffer(head) || head.length === 0) return false;
  let start = 0;
  if (head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) start = 3;
  else if (head.length >= 2 && ((head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff))) start = 2;
  const text = head.subarray(start).toString("latin1").replace(/\0/g, "").replace(/^\s+/, "");
  // Real image magic (PNG/JPEG/GIF/WebP/BMP) never starts with `<`, so requiring
  // markup here keeps genuine images classified as images.
  if (!text.startsWith("<")) return false;
  return /<svg[\s/>]/i.test(text);
}

function kindOf(mime: string, head: Buffer): Attachment["kind"] {
  // The bytes win over the declared MIME: SVG is XML and can carry script, so
  // content that looks like SVG is never handed to the model as an image_url,
  // whatever MIME the uploader or the extension claimed.
  if (looksLikeSvg(head)) {
    // A UTF-16 SVG is still never an image, but the UTF-8 reader cannot render
    // it, so it stays a path reference instead of inlining as mojibake.
    return head.includes(0) ? "file" : "text";
  }
  if (mime === "image/svg+xml") return "text";
  // Only whitelisted image types are media; any other image/* degrades to an ordinary file so
  // neither the model nor the page mistakes it for a format that can travel inline.
  if (mime.startsWith("image/")) return isInlineImageMime(mime) ? "image" : "file";
  if (!isTextMime(mime)) return "file";
  // A declared text MIME must not make a binary inline as text.
  if (head.includes(0)) return "file";
  return "text";
}

/** Reduce a user-supplied file name to one safe path segment. */
function cleanName(raw: string): string {
  const slashed = typeof raw === "string" ? raw.replace(/\\/g, "/") : "";
  const base = slashed.slice(slashed.lastIndexOf("/") + 1);
  let safe = base.replace(NAME_RE, "").replace(/^\.+/, "");
  if (!safe) safe = "file";
  if (safe.length > MAX_NAME_CHARS) {
    const dot = safe.lastIndexOf(".");
    const ext = dot > 0 && safe.length - dot <= 10 ? safe.slice(dot) : "";
    const stem = dot > 0 ? safe.slice(0, dot) : safe;
    safe = stem.slice(0, MAX_NAME_CHARS - ext.length) + ext;
  }
  // Windows reserves these names even with an extension.
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(safe)) safe = `_${safe}`;
  return safe;
}

function insideDir(dir: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(candidate));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function decodeBase64(name: string, data: string): { buf: Buffer; mime?: string } {
  let payload = data;
  let mime: string | undefined;
  if (/^data:/i.test(payload)) {
    const comma = payload.indexOf(",");
    if (comma < 0) throw new Error(`Invalid data URL for "${name}": missing comma.`);
    const meta = payload.slice(5, comma);
    payload = payload.slice(comma + 1);
    if (!/;base64$/i.test(meta)) {
      throw new Error(`Invalid data URL for "${name}": only base64 payloads are supported (data:<mime>;base64,...).`);
    }
    const metaMime = meta.replace(/;base64$/i, "");
    if (metaMime) mime = metaMime;
  }
  const clean = payload.replace(/\s+/g, "");
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    throw new Error(`Invalid base64 data for "${name}": expected padded base64 characters only.`);
  }
  return { buf: Buffer.from(clean, "base64"), mime };
}

function isAttachment(value: unknown): value is Attachment {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" && v.id.length > 0 &&
    typeof v.name === "string" && v.name.length > 0 &&
    typeof v.path === "string" && v.path.length > 0 &&
    typeof v.bytes === "number" && Number.isFinite(v.bytes) && v.bytes >= 0 &&
    typeof v.mime === "string" && MIME_RE.test(v.mime) &&
    (v.kind === "image" || v.kind === "text" || v.kind === "file") &&
    typeof v.createdAt === "number" && Number.isFinite(v.createdAt)
  );
}

/**
 * One session's uploads. Metadata is mirrored to `.index.json` so a restarted
 * server still lists attachments; the files themselves are the source of truth.
 */
export class AttachmentStore {
  private readonly dir: string;
  private limits: Required<AttachmentLimits>;
  private readonly items = new Map<string, Attachment>();

  constructor(sessionDir: string, limits: AttachmentLimits = {}) {
    if (typeof sessionDir !== "string" || !sessionDir.trim()) {
      throw new TypeError("sessionDir must be a non-empty path.");
    }
    this.dir = path.resolve(sessionDir, "attachments");
    this.limits = {
      maxBytes: positiveInt(limits.maxBytes, DEFAULT_MAX_BYTES, "maxBytes"),
      maxCount: positiveInt(limits.maxCount, DEFAULT_MAX_COUNT, "maxCount"),
      maxTextChars: positiveInt(limits.maxTextChars, DEFAULT_MAX_TEXT_CHARS, "maxTextChars"),
      maxImageBytes: positiveInt(limits.maxImageBytes, DEFAULT_MEDIA_LIMITS.maxImageBytes, "maxImageBytes"),
    };
    fs.mkdirSync(this.dir, { recursive: true });
    this.loadIndex();
  }

  /** Apply changed limits to later uploads and message parts without reopening the session. */
  setLimits(next: AttachmentLimits): void {
    if (next.maxBytes !== undefined) this.limits.maxBytes = positiveInt(next.maxBytes, this.limits.maxBytes, "maxBytes");
    if (next.maxCount !== undefined) this.limits.maxCount = positiveInt(next.maxCount, this.limits.maxCount, "maxCount");
    if (next.maxTextChars !== undefined) this.limits.maxTextChars = positiveInt(next.maxTextChars, this.limits.maxTextChars, "maxTextChars");
    if (next.maxImageBytes !== undefined) this.limits.maxImageBytes = positiveInt(next.maxImageBytes, this.limits.maxImageBytes, "maxImageBytes");
  }

  currentLimits(): Required<AttachmentLimits> {
    return { ...this.limits };
  }

  private indexFile(): string {
    return path.join(this.dir, INDEX_NAME);
  }

  private loadIndex(): void {
    let raw = "";
    try {
      raw = fs.readFileSync(this.indexFile(), "utf8");
    } catch {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return; // A damaged index is not worth failing the whole session over.
    }
    if (!Array.isArray(parsed)) return;
    for (const entry of parsed) {
      if (!isAttachment(entry)) continue;
      // A persisted path is untrusted too: never let it point outside this store.
      if (!insideDir(this.dir, entry.path)) continue;
      if (!fs.existsSync(entry.path)) continue;
      this.items.set(entry.id, entry);
    }
  }

  private saveIndex(): void {
    const raw = JSON.stringify([...this.items.values()], null, 1) + "\n";
    const file = this.indexFile();
    const tmp = `${file}.tmp`;
    try {
      fs.writeFileSync(tmp, raw, "utf8");
      fs.renameSync(tmp, file);
    } catch (err) {
      throw new Error(`Failed to save attachment index at ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private uniqueName(name: string): string {
    const ext = path.extname(name);
    const stem = ext ? name.slice(0, -ext.length) : name;
    let candidate = name;
    let n = 1;
    while (fs.existsSync(path.join(this.dir, candidate))) {
      candidate = `${stem}-${n}${ext}`;
      n += 1;
    }
    return candidate;
  }

  /**
   * Create the file and write it in one atomic-ish step. `wx` fails on an
   * existing name instead of overwriting it, so two writers cannot clobber
   * each other; a collision simply moves on to the next suffix.
   */
  private writeUnique(name: string, buf: Buffer): string {
    let candidate = this.uniqueName(name);
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      const target = path.join(this.dir, candidate);
      if (!insideDir(this.dir, target)) {
        throw new Error(`Refusing to write attachment outside ${this.dir}.`);
      }
      let fd: number | null = null;
      try {
        fd = fs.openSync(target, "wx");
        fs.writeFileSync(fd, buf);
        return target;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") {
          throw new Error(
            `Failed to write attachment "${name}" to ${target}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        candidate = this.uniqueName(name);
      } finally {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch { /* already closed by a failed write */ }
        }
      }
    }
    throw new Error(`Failed to find a free attachment name for "${name}".`);
  }

  /** Save one upload. `data` is a Buffer or base64 (optionally a data: URL). */
  add(name: string, data: string | Buffer, mime?: string): Attachment {
    if (this.items.size >= this.limits.maxCount) {
      throw new Error(
        `Attachment limit reached: ${this.items.size} of ${this.limits.maxCount} slots are used. Remove an attachment before adding another.`,
      );
    }
    if (typeof name !== "string") throw new TypeError("Attachment name must be a string.");
    let buf: Buffer;
    let dataMime: string | undefined;
    if (Buffer.isBuffer(data)) {
      buf = data;
    } else if (typeof data === "string") {
      const decoded = decodeBase64(name, data);
      buf = decoded.buf;
      dataMime = decoded.mime;
    } else {
      throw new TypeError("Attachment data must be a Buffer or a base64 string.");
    }
    if (buf.length > this.limits.maxBytes) {
      throw new Error(
        `Attachment "${cleanName(name)}" is ${buf.length} bytes, over the ${this.limits.maxBytes}-byte limit.`,
      );
    }
    const safeName = cleanName(name);
    const resolvedMime = sniffMime(safeName, mime || dataMime, buf.subarray(0, HEAD_BYTES));
    const target = this.writeUnique(safeName, buf);
    if (!insideDir(this.dir, target)) {
      throw new Error(`Refusing to write attachment outside ${this.dir}.`);
    }
    const record: Attachment = {
      id: crypto.randomUUID(),
      name: path.basename(target),
      path: target,
      bytes: buf.length,
      mime: resolvedMime,
      kind: kindOf(resolvedMime, buf.subarray(0, HEAD_BYTES)),
      createdAt: Date.now(),
    };
    this.items.set(record.id, record);
    this.saveIndex();
    return { ...record };
  }

  list(): Attachment[] {
    return [...this.items.values()].map((a) => ({ ...a }));
  }

  get(id: string): Attachment | null {
    if (typeof id !== "string") return null;
    const found = this.items.get(id);
    return found ? { ...found } : null;
  }

  remove(id: string): boolean {
    if (typeof id !== "string") return false;
    const found = this.items.get(id);
    if (!found) return false;
    if (!insideDir(this.dir, found.path)) {
      // Corrupt index entry: forget it rather than delete an arbitrary path.
      this.items.delete(id);
      this.saveIndex();
      return false;
    }
    fs.rmSync(found.path, { force: true });
    this.items.delete(id);
    this.saveIndex();
    return true;
  }

  clear(): void {
    this.items.clear();
    fs.rmSync(this.dir, { recursive: true, force: true });
    fs.mkdirSync(this.dir, { recursive: true });
  }

  /**
   * Turn the pending message into OpenAI Chat Completions parts. Text always
   * comes first; images become data URLs; text files inline with an explicit
   * truncation marker; everything else is only referenced by path. Exactly one
   * part is emitted per stored attachment, in insertion order.
   */
  contentParts(text: string, options: AttachmentContentOptions = {}): ContentPart[] {
    const parts: ContentPart[] = [];
    if (typeof text === "string" && text.length > 0) {
      parts.push({ type: "text", text });
    }
    const takesImages = options.takesImages !== false;
    const maxImageBytes = typeof options.maxImageBytes === "number" && Number.isFinite(options.maxImageBytes) && options.maxImageBytes > 0
      ? options.maxImageBytes
      : this.limits.maxImageBytes;
    for (const item of this.items.values()) {
      // Re-derive the kind from the bytes: the stored `kind`/`mime` came from
      // uploader-controlled data and from an index that may predate this rule,
      // so nothing downstream may turn SVG into an image data URL.
      const kind = this.kindOnDisk(item);
      if (kind === "image") {
        const reason = attachmentDegradeReason(
          { kind, mime: item.mime, bytes: item.bytes },
          { takesImages, maxImageBytes },
        );
        if (reason) {
          parts.push(degradedFileReference(reason, item));
          continue;
        }
        let payload: Buffer;
        try {
          payload = fs.readFileSync(item.path);
        } catch (err) {
          throw new Error(`Failed to read image attachment "${item.name}" at ${item.path}: ${err instanceof Error ? err.message : String(err)}`);
        }
        parts.push({
          type: "image_url",
          image_url: { url: `data:${item.mime};base64,${payload.toString("base64")}`, detail: "auto" },
        });
        continue;
      }
      if (kind === "text") {
        const { text: body, truncated } = this.readText(item);
        const note = truncated
          ? `\n… [truncated: showing the first ${this.limits.maxTextChars} of ${item.bytes} bytes]`
          : "";
        parts.push({ type: "text", text: `File ${item.name}:\n${body}${note}` });
        continue;
      }
      const reason = attachmentDegradeReason(
        { kind, mime: item.mime, bytes: item.bytes },
        { takesImages, maxImageBytes },
      );
      if (reason) {
        parts.push(degradedFileReference(reason, item));
        continue;
      }
      parts.push({ type: "text", text: `Attachment "${item.name}" 已保存到 ${item.path}，可用 bash 读取。` });
    }
    return parts;
  }

  /**
   * The kind to use when building message parts, derived from the file's own
   * leading bytes. An unreadable file keeps its stored kind: the read paths in
   * `contentParts` report that failure with a better message.
   */
  private kindOnDisk(item: Attachment): Attachment["kind"] {
    let head: Buffer;
    try {
      const fd = fs.openSync(item.path, "r");
      try {
        head = Buffer.allocUnsafe(HEAD_BYTES);
        const read = fs.readSync(fd, head, 0, head.length, 0);
        head = head.subarray(0, read);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return item.kind;
    }
    return kindOf(item.mime, head);
  }

  private readText(item: Attachment): { text: string; truncated: boolean } {
    // Read at most maxTextChars worth of UTF-8 (4 bytes per code point is the
    // worst case), so a large text file never lands in memory in full.
    const byteLimit = this.limits.maxTextChars * 4;
    let fd: number | null = null;
    try {
      fd = fs.openSync(item.path, "r");
      const buf = Buffer.allocUnsafe(Math.min(byteLimit, item.bytes));
      const read = fs.readSync(fd, buf, 0, buf.length, 0);
      const decoded = buf.subarray(0, read).toString("utf8");
      const truncated = item.bytes > read || decoded.length > this.limits.maxTextChars;
      return { text: decoded.slice(0, this.limits.maxTextChars), truncated };
    } catch (err) {
      throw new Error(`Failed to read text attachment "${item.name}" at ${item.path}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (fd !== null) fs.closeSync(fd);
    }
  }
}
