import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { ChatMessage } from "./types.js";

const VALID_ROLES = new Set(["system", "user", "assistant", "tool"]);

/** Media files live beside the session log, next to the screenshots the controller saves there. */
const MEDIA_SUBDIR = path.join("log", "media");
const MEDIA_URL_PREFIX = "nexon-media:";
/** Only our own generated names are ever resolved back to a file; anything else stays a placeholder. */
const MEDIA_NAME_PATTERN = /^transcript-[a-f0-9]{32}\.(png|jpg|jpeg|webp|gif|bin)$/;
const DATA_IMAGE_URL = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i;

/** Stat fields recorded after our own writes so an unchanged file costs one stat, not a full read. */
interface FileStamp {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
}

function mediaDirFor(transcriptFile: string): string {
  return path.join(path.dirname(transcriptFile), MEDIA_SUBDIR);
}

function extensionForMime(mime: string): string {
  switch (mime.toLowerCase()) {
    case "image/png": return "png";
    case "image/jpeg": return "jpeg";
    case "image/jpg": return "jpg";
    case "image/webp": return "webp";
    case "image/gif": return "gif";
    default: return "bin";
  }
}

function sniffImageMime(bytes: Buffer): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && bytes.subarray(0, 6).toString("ascii").match(/^GIF8[79]a$/)) return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return "image/png";
}

/**
 * Walk a message tree and rewrite image_url urls. Returns the same references when nothing changes,
 * so serializing a text-only transcript adds no copies.
 */
function transformImageUrls<T>(value: T, resolve: (url: string) => string): T {
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item) => {
      const next = transformImageUrls(item, resolve);
      if (next !== item) changed = true;
      return next;
    });
    return (changed ? mapped : value) as T;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (record.type === "image_url" && record.image_url && typeof record.image_url === "object") {
      const image = record.image_url as Record<string, unknown>;
      if (typeof image.url === "string") {
        const url = resolve(image.url);
        if (url !== image.url) return { ...record, image_url: { ...image, url } } as T;
      }
      return value;
    }
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      const mapped = transformImageUrls(entry, resolve);
      if (mapped !== entry) changed = true;
      next[key] = mapped;
    }
    return (changed ? next : value) as T;
  }
  return value;
}

/** Write an image's bytes under its content hash and return the placeholder stored in the transcript. */
function persistMedia(mediaDir: string, bytes: Buffer, mime: string): string {
  const name = `transcript-${crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 32)}.${extensionForMime(mime)}`;
  const target = path.join(mediaDir, name);
  if (!fs.existsSync(target)) {
    fs.mkdirSync(mediaDir, { recursive: true });
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, target);
  }
  return `${MEDIA_URL_PREFIX}${name}`;
}

function externalizeUrl(url: string, mediaDir: string): string {
  if (!url.startsWith("data:image/")) return url;
  const match = DATA_IMAGE_URL.exec(url);
  if (!match) return url;
  return persistMedia(mediaDir, Buffer.from(match[2], "base64"), match[1]);
}

/** Resolve a placeholder back to the original data URI; invalid names and missing files stay as-is. */
const SAFE_PLACEHOLDER_IMAGE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function expandUrl(url: string, mediaDir: string): string {
  if (!url.startsWith(MEDIA_URL_PREFIX)) return url;
  const name = url.slice(MEDIA_URL_PREFIX.length);
  // Never leave a `nexon-media:` string in image_url.url (providers reject it with HTTP 400), and
  // never read outside mediaDir for a malformed name — substitute a safe blank image instead.
  if (!MEDIA_NAME_PATTERN.test(name)) return SAFE_PLACEHOLDER_IMAGE;
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(path.join(mediaDir, name));
  } catch {
    // Media file was deleted externally: substitute a tiny valid transparent PNG data URI rather than
    // leaving a `nexon-media:` URL that a provider API would reject with HTTP 400.
    return "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  }
  const ext = name.slice(name.lastIndexOf(".") + 1);
  let mime: string;
  switch (ext) {
    case "png": mime = "image/png"; break;
    case "jpg": mime = "image/jpeg"; break;
    case "jpeg": mime = "image/jpeg"; break;
    case "webp": mime = "image/webp"; break;
    case "gif": mime = "image/gif"; break;
    default: mime = sniffImageMime(bytes);
  }
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

/** Expand `nexon-media:` placeholders against `sourceSessionDir` into standard data-URI messages. */
export function expandTranscriptForSession(items: readonly ChatMessage[], sourceSessionDir: string): ChatMessage[] {
  const mediaDir = path.join(sourceSessionDir, "log", "media");
  return transformImageUrls([...items], (url) => expandUrl(url, mediaDir));
}

/** Write items with images externalized into `targetSessionDir`'s own media folder and return the JSON text. */
export function serializeTranscriptForDir(items: readonly ChatMessage[], targetSessionDir: string): string {
  const mediaDir = path.join(targetSessionDir, "log", "media");
  const view = transformImageUrls([...items], (url) => externalizeUrl(url, mediaDir));
  return JSON.stringify(view) + "\n";
}

function validContent(c: unknown): boolean {
  if (c === null || typeof c === "string") return true;
  if (!Array.isArray(c)) return false;
  return c.every((p) => p && typeof p === "object" && (
    (p.type === "text" && typeof p.text === "string") ||
    (p.type === "image_url" && p.image_url && typeof p.image_url.url === "string")
  ));
}

/** Validate a model-edited transcript: reject anything that would 400 the API. */
function validTranscript(v: unknown): v is ChatMessage[] {
  if (!Array.isArray(v) || v.length === 0) return false;
  if (v[0]?.role !== "system") return false; // system prompt must stay first
  for (const m of v) {
    if (!m || typeof m !== "object") return false;
    if (!VALID_ROLES.has(m.role)) return false;
    if (!validContent(m.content)) return false;
    if (m.role === "tool" && typeof m.tool_call_id !== "string") return false;
    if (m.tool_calls !== undefined) {
      if (!Array.isArray(m.tool_calls)) return false;
      for (const tc of m.tool_calls) {
        if (!tc || typeof tc.id !== "string" || typeof tc.name !== "string") return false;
        if (!tc.arguments || typeof tc.arguments !== "object") return false;
      }
    }
  }
  return true;
}

/**
 * The model's editable context. The framework writes items to transcript.json
 * after every turn; if the model edits that file, its version replaces the
 * in-memory transcript before the next call. The idea at the centre of this
 * harness: the model manages its own context rather than the harness
 * auto-compacting it.
 */
export class Transcript {
  readonly file: string;
  private items: ChatMessage[];
  private lastWrittenHash = "";
  /** Stat of the file as we last wrote or loaded it; equal stamp means no external edit. */
  private lastFileStamp: FileStamp | null = null;
  /** Quarter-token counts per message object; unchanged messages are counted once. */
  private readonly messageQuarters = new WeakMap<ChatMessage, number>();

  constructor(file: string, initial: ChatMessage[] = []) {
    this.file = file;
    this.items = [...initial];
  }

  get(): ChatMessage[] {
    return this.items;
  }

  /** The conversation as it is now, to put back if the model's edit to it is refused. */
  snapshot(): ChatMessage[] {
    return this.items.map((item) => ({ ...item }));
  }

  /**
   * Puts back a conversation taken by `snapshot`, and writes it out. Used when a provider refused
   * the shape of the conversation after the model edited it: the edit is the model's to make, but
   * one the provider will not take ends the turn, and the conversation before it still works.
   */
  restore(items: ChatMessage[]): void {
    this.items = items.map((item) => ({ ...item }));
    this.save();
  }

  private hash(s: string): string {
    return crypto.createHash("sha1").update(s).digest("hex");
  }

  private mediaDir(): string {
    return mediaDirFor(this.file);
  }

  private recordStamp(): void {
    try {
      const st = fs.statSync(this.file);
      this.lastFileStamp = { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, ino: st.ino };
    } catch {
      this.lastFileStamp = null;
    }
  }

  /** Load an existing transcript from disk (for --resume). */
  static load(file: string): Transcript {
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw);
    if (!validTranscript(parsed)) throw new Error(`[nexon] invalid transcript at ${file}`);
    const mediaDir = mediaDirFor(file);
    // Tool-pair repair: a crash between an assistant tool_call and its tool
    // result leaves an orphan that every OpenAI-compatible relay rejects 400.
    // Synthesize a result for each orphan so a resumed session stays valid. The call is never
    // replayed: its outcome is unknown and may have had side effects, so the model is told to
    // inspect the current state before deciding what to do. The original call id is kept.
    const items: ChatMessage[] = transformImageUrls(parsed, (url) => expandUrl(url, mediaDir));
    const answered = new Set(
      items.filter((m) => m.role === "tool" && m.tool_call_id).map((m) => m.tool_call_id),
    );
    let fixed = 0;
    for (const m of items) {
      if (m.role !== "assistant" || !m.tool_calls) continue;
      for (const tc of m.tool_calls) {
        if (!answered.has(tc.id)) {
          items.push({
            role: "tool",
            tool_call_id: tc.id,
            content: "[nexon] no result: agent stopped before returning. The outcome is unknown and may have had side effects; "
              + "inspect the current state before deciding whether to retry. / 结果未知，可能已有副作用，请先检查现状。",
          });
          answered.add(tc.id);
          fixed++;
        }
      }
    }
    const t = new Transcript(file, items);
    if (fixed > 0) t.save();
    else {
      t.lastWrittenHash = t.hash(raw);
      t.recordStamp();
    }
    return t;
  }

  /**
   * Write current items to disk atomically. Image payloads are stored as files under `log/media`
   * and referenced by placeholder, so the transcript stays small; the in-memory items keep their
   * data URIs. The hash covers the exact compact string written, so `adoptEdit` can compare it.
   */
  save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const mediaDir = this.mediaDir();
    const view = transformImageUrls(this.items, (url) => externalizeUrl(url, mediaDir));
    const raw = JSON.stringify(view) + "\n";
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, raw, "utf8");
    fs.renameSync(tmp, this.file);
    this.lastWrittenHash = this.hash(raw);
    this.recordStamp();
  }

  /**
   * Adopt an on-disk edit made by the model. Returns true if a new edit was adopted.
   * Invalid JSON / non-array is ignored (the harness's own write stays authoritative).
   */
  adoptEdit(): boolean {
    let stamp: fs.Stats;
    try {
      stamp = fs.statSync(this.file);
    } catch {
      return false;
    }
    // Fast path: the file is byte-for-byte the one we wrote or loaded. Avoid reading a large
    // transcript (and its images) on every model turn when the model has not touched it.
    const last = this.lastFileStamp;
    if (
      last !== null &&
      last.mtimeMs === stamp.mtimeMs &&
      last.ctimeMs === stamp.ctimeMs &&
      last.size === stamp.size &&
      last.ino === stamp.ino
    ) {
      return false;
    }
    let raw = "";
    try {
      raw = fs.readFileSync(this.file, "utf8");
    } catch {
      return false;
    }
    const h = this.hash(raw);
    if (h === this.lastWrittenHash) {
      this.recordStamp();
      return false; // unchanged since our write
    }
    // The model may be mid-write (non-atomic). Retry a few times so a
    // transiently incomplete JSON does not get silently overwritten by save().
    let parsed: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        parsed = JSON.parse(raw);
        break;
      } catch {
        if (attempt === 3) return false;
        // short synchronous busy-wait (a few ms) for the writer to finish
        const until = Date.now() + 3;
        while (Date.now() < until) { /* spin */ }
        try {
          raw = fs.readFileSync(this.file, "utf8");
        } catch {
          return false;
        }
      }
    }
    if (!validTranscript(parsed)) return false;
    const mediaDir = this.mediaDir();
    this.items = transformImageUrls(parsed, (url) => expandUrl(url, mediaDir));
    this.lastWrittenHash = this.hash(raw);
    this.recordStamp();
    return true;
  }

  append(msg: ChatMessage): void {
    this.items.push(msg);
  }

  /** Replace all items (used by compaction). */
  replaceAll(items: ChatMessage[]): void {
    this.items = [...items];
  }

  /**
   * Approximate context size in tokens, excluding image payloads. An ASCII character counts a
   * quarter of a token; any other code point counts a whole one. `chars / 4` under-counts Chinese,
   * Japanese and Korean text several times over (one character is one to two tokens there), which
   * would show a context that is far smaller than the one the provider bills, and a fold decided
   * on this number would come too late. Over-counting a little is the safe direction.
   */
  estimateTokens(items: ChatMessage[] = this.items): number {
    // Counted in quarter-tokens (integers): ASCII is one quarter, any other code point four.
    // Each message is counted once and kept by its object; a changed message is a new object.
    const countMessage = (message: ChatMessage): number => {
      let quarters = 0;
      const walk = (v: unknown): void => {
        if (typeof v === "string") {
          for (const character of v) quarters += (character.codePointAt(0) ?? 0) < 0x80 ? 1 : 4;
        } else if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === "object") {
          for (const [k, val] of Object.entries(v)) {
            if (k === "image_url" || k === "image") continue;
            walk(val);
          }
        }
      };
      walk(message);
      return quarters;
    };
    let quarters = 0;
    for (const message of items) {
      let counted = this.messageQuarters.get(message);
      if (counted === undefined) {
        counted = countMessage(message);
        this.messageQuarters.set(message, counted);
      }
      quarters += counted;
    }
    return Math.round(quarters / 4);
  }
}
