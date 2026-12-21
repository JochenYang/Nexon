import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { ChatMessage } from "./types.js";

const VALID_ROLES = new Set(["system", "user", "assistant", "tool"]);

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

  /** Load an existing transcript from disk (for --resume). */
  static load(file: string): Transcript {
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw);
    if (!validTranscript(parsed)) throw new Error(`[nexon] invalid transcript at ${file}`);
    // Tool-pair repair: a crash between an assistant tool_call and its tool
    // result leaves an orphan that every OpenAI-compatible relay rejects 400.
    // Synthesize a result for each orphan so a resumed session stays valid. The call is never
    // replayed: its outcome is unknown and may have had side effects, so the model is told to
    // inspect the current state before deciding what to do. The original call id is kept.
    const items: ChatMessage[] = parsed;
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
    else t.lastWrittenHash = t.hash(raw);
    return t;
  }

  /** Write current items to disk atomically. */
  save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const raw = JSON.stringify(this.items, null, 1) + "\n";
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, raw, "utf8");
    fs.renameSync(tmp, this.file);
    this.lastWrittenHash = this.hash(raw);
  }

  /**
   * Adopt an on-disk edit made by the model. Returns true if a new edit was adopted.
   * Invalid JSON / non-array is ignored (the harness's own write stays authoritative).
   */
  adoptEdit(): boolean {
    let raw = "";
    try {
      raw = fs.readFileSync(this.file, "utf8");
    } catch {
      return false;
    }
    const h = this.hash(raw);
    if (h === this.lastWrittenHash) return false; // unchanged since our write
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
    this.items = parsed;
    this.lastWrittenHash = this.hash(raw);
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
