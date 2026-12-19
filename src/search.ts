import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { redactSecrets, redactSecretsWithCount } from "./memory.js";

/**
 * Full-text search over saved sessions. There is no index on purpose: session
 * folders are small and self-describing, and a stale index would silently lie.
 * The preferred source is `log/journal.jsonl` (per-message timestamps); a
 * session without a journal falls back to `transcript.json`.
 */
export interface SearchHit {
  sessionId: string;
  title: string;
  /** Milliseconds since the epoch (journal seconds are normalized to ms). */
  at: number;
  kind: "user" | "assistant" | "tool" | "note";
  snippet: string;
}

export interface SearchOptions {
  limit?: number;
  includeArchived?: boolean;
  /** Restrict the scan to one session, for the assistant's session-in-session search. */
  sessionId?: string;
  signal?: AbortSignal;
}

export interface SearchSkipStats {
  /** Session folders whose info.json or transcript.json could not be read. */
  skippedSessions: number;
  /** Record files over the 5 MB per-file cap (or otherwise unreadable). */
  skippedFiles: number;
}

export interface SearchResult {
  hits: SearchHit[];
  stats: SearchSkipStats;
}

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const SNIPPET_RADIUS = 60;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function abortError(): Error {
  const err = new Error("Search aborted.");
  err.name = "AbortError";
  return err;
}

function emptyResult(): SearchResult {
  return { hits: [], stats: { skippedSessions: 0, skippedFiles: 0 } };
}

function queryTerms(query: string): string[] {
  const seen = new Set<string>();
  for (const raw of query.trim().split(/\s+/)) {
    const term = raw.trim();
    if (term) seen.add(term);
  }
  return [...seen];
}

function fileSize(file: string): number | null {
  try {
    const st = fs.statSync(file);
    return st.isFile() ? st.size : null;
  } catch {
    return null;
  }
}

/** Iterate a file line by line without loading it whole; decoded across chunks. */
function forEachLine(file: string, onLine: (line: string) => void): void {
  const fd = fs.openSync(file, "r");
  const decoder = new StringDecoder("utf8");
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let rest = "";
    for (;;) {
      const read = fs.readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      rest += decoder.write(buf.subarray(0, read));
      let nl = rest.indexOf("\n");
      while (nl >= 0) {
        const line = rest.slice(0, nl);
        rest = rest.slice(nl + 1);
        onLine(line);
        nl = rest.indexOf("\n");
      }
    }
    rest += decoder.end();
    if (rest) onLine(rest);
  } finally {
    fs.closeSync(fd);
  }
}

function escapeControls(s: string): string {
  let out = "";
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return out;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function makeSnippet(text: string, terms: string[]): string | null {
  let index = -1;
  let length = 0;
  for (const term of terms) {
    // Locate the term in `text` itself. An index taken from a case-folded copy
    // addresses different characters whenever folding changes length (e.g.
    // "İ".toLowerCase() is two code units), so the window below was cut from
    // the wrong place and the highlight landed off the match. The `i` flag is
    // also what the highlight below uses, so a hit is always highlighted.
    const found = new RegExp(escapeRegExp(term), "i").exec(text);
    if (!found) return null; // a multi-word query requires every term
    if (index < 0 || found.index < index) {
      index = found.index;
      length = found[0].length;
    }
  }
  if (index < 0) return null;
  const start = Math.max(0, index - SNIPPET_RADIUS);
  const end = Math.min(text.length, index + length + SNIPPET_RADIUS);
  const lead = start > 0 ? "…" : "";
  const trail = end < text.length ? "…" : "";
  const raw = lead + escapeControls(text.slice(start, end)) + trail;
  const pattern = new RegExp(`(${terms.map(escapeRegExp).sort((a, b) => b.length - a.length).join("|")})`, "gi");
  return raw.replace(pattern, "⟦$1⟧");
}

function journalEntry(ev: JsonObject, fallbackAt: number): { kind: SearchHit["kind"]; text: string; at: number } | null {
  const type = typeof ev.type === "string" ? ev.type : "";
  // A sub-agent's cards are not text the person wrote or the model answered: their name and task
  // are not search hits, and a journal that carries them must read exactly as it did before.
  if (type === "subagent_start" || type === "subagent_end") return null;
  const pieces: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value === "string" && value.trim()) pieces.push(value);
  };
  /** What a card hid from the page stays hidden in the snippet: the record keeps the command as written. */
  const addCommand = (value: unknown): void => {
    if (typeof value === "string" && value.trim()) pieces.push(redactSecretsWithCount(value).text);
  };
  /** What a person or the model wrote is prose: the prose rules hide a credential in it and leave the sentences around it. */
  const addProse = (value: unknown): void => {
    if (typeof value === "string" && value.trim()) pieces.push(redactSecrets(value));
  };
  addProse(ev.text);
  addProse(ev.summary);
  addProse(ev.note);
  add(ev.name);
  addCommand(ev.command);
  if (isObject(ev.args)) {
    addCommand(ev.args.command);
    addCommand(ev.args.description);
  }
  addCommand(ev.output);
  if (pieces.length === 0) return null;
  const kind: SearchHit["kind"] =
    type === "user" ? "user" : type === "assistant" ? "assistant" : type === "tool" ? "tool" : "note";
  const rawAt = typeof ev.at === "number" && Number.isFinite(ev.at) ? ev.at : 0;
  // Journal timestamps are seconds; session records are milliseconds.
  const at = rawAt > 0 ? (rawAt < 1e12 ? Math.round(rawAt * 1000) : Math.round(rawAt)) : fallbackAt;
  return { kind, text: pieces.join("\n"), at };
}

function transcriptText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const pieces: string[] = [];
  for (const part of content) {
    if (!isObject(part)) continue;
    if (part.type === "text" && typeof part.text === "string") pieces.push(part.text);
  }
  return pieces.join("\n");
}

function transcriptEntries(messages: unknown, fallbackAt: number): { kind: SearchHit["kind"]; text: string; at: number }[] {
  if (!Array.isArray(messages)) return [];
  const out: { kind: SearchHit["kind"]; text: string; at: number }[] = [];
  for (const item of messages) {
    if (!isObject(item)) continue;
    const role = typeof item.role === "string" ? item.role : "";
    const kind: SearchHit["kind"] =
      role === "user" ? "user" : role === "assistant" ? "assistant" : role === "tool" ? "tool" : "note";
    const pieces: string[] = [];
    const body = transcriptText(item.content);
    // A tool result is command-shaped text, whatever the words in it: it goes in redacted. What a
    // person or the model wrote is prose, and a credential in it is hidden the same way.
    if (body) pieces.push(role === "tool" ? redactSecretsWithCount(body).text : redactSecrets(body));
    if (Array.isArray(item.tool_calls)) {
      for (const call of item.tool_calls) {
        if (!isObject(call)) continue;
        if (isObject(call.arguments)) {
          if (typeof call.arguments.command === "string") pieces.push(redactSecretsWithCount(call.arguments.command).text);
          if (typeof call.arguments.description === "string") pieces.push(redactSecretsWithCount(call.arguments.description).text);
        }
      }
    }
    if (pieces.length === 0) continue;
    out.push({ kind, text: pieces.join("\n"), at: fallbackAt });
  }
  return out;
}

/**
 * Search every session under `<home>/sessions/`. Matching is case-insensitive;
 * every whitespace-separated term must appear in the same record. Results are
 * newest first and capped by `limit` (default 50).
 */
export function searchSessionsDetailed(home: string, query: string, opts: SearchOptions = {}): SearchResult {
  if (typeof home !== "string" || !home.trim()) throw new TypeError("home must be a non-empty path.");
  if (typeof query !== "string") throw new TypeError("query must be a string.");
  if (opts.signal?.aborted) throw abortError();
  const terms = queryTerms(query);
  if (terms.length === 0) return emptyResult();

  const requestedLimit = typeof opts.limit === "number" && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : DEFAULT_LIMIT;
  const limit = Math.min(Math.max(requestedLimit, 1), MAX_LIMIT);
  const includeArchived = opts.includeArchived === true;
  const onlySession = typeof opts.sessionId === "string" && opts.sessionId.trim() ? opts.sessionId.trim() : "";
  const result = emptyResult();
  const sessionsDir = path.join(home, "sessions");

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return result; // No sessions yet is not an error.
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (opts.signal?.aborted) throw abortError();
    const id = entry.name;
    if (onlySession && id !== onlySession) continue;
    const dir = path.join(sessionsDir, id);
    let info: JsonObject;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, "info.json"), "utf8"));
      if (!isObject(parsed)) {
        result.stats.skippedSessions += 1;
        continue;
      }
      info = parsed;
    } catch {
      result.stats.skippedSessions += 1;
      continue;
    }
    if (info.archived === true && !includeArchived) continue;
    // A hidden side branch is not a conversation the person can search.
    if (info.kind === "side") continue;
    const title = typeof info.title === "string" && info.title.trim() ? info.title : id;
    const fallbackAt =
      (typeof info.updated === "number" && Number.isFinite(info.updated) ? info.updated : 0) ||
      (typeof info.created === "number" && Number.isFinite(info.created) ? info.created : 0);

    const journal = path.join(dir, "log", "journal.jsonl");
    const transcript = path.join(dir, "transcript.json");
    const journalSize = fileSize(journal);
    const transcriptSize = fileSize(transcript);

    const records: { kind: SearchHit["kind"]; text: string; at: number }[] = [];
    let scanned = false;

    if (journalSize !== null) {
      if (journalSize > MAX_FILE_BYTES) {
        result.stats.skippedFiles += 1;
      } else {
        scanned = true;
        try {
          forEachLine(journal, (line) => {
            if (opts.signal?.aborted) throw abortError();
            const trimmed = line.trim();
            if (!trimmed) return;
            let parsed: unknown;
            try { parsed = JSON.parse(trimmed); } catch { return; } // half-written tail
            if (!isObject(parsed)) return;
            const record = journalEntry(parsed, fallbackAt);
            if (record) records.push(record);
          });
        } catch (err) {
          if (err instanceof Error && err.name === "AbortError") throw err;
          result.stats.skippedFiles += 1;
          records.length = 0;
          scanned = false;
        }
      }
    }

    // Prefer the journal's timestamps, but an empty journal (or one that could
    // not be scanned) should not hide a transcript that does have content.
    if ((!scanned || records.length === 0) && transcriptSize !== null) {
      if (transcriptSize > MAX_FILE_BYTES) {
        result.stats.skippedFiles += 1;
      } else {
        try {
          const parsed: unknown = JSON.parse(fs.readFileSync(transcript, "utf8"));
          if (!Array.isArray(parsed)) {
            result.stats.skippedSessions += 1;
          } else {
            records.push(...transcriptEntries(parsed, fallbackAt));
          }
        } catch {
          result.stats.skippedSessions += 1;
        }
      }
    }

    for (const record of records) {
      if (opts.signal?.aborted) throw abortError();
      const snippet = makeSnippet(record.text, terms);
      if (!snippet) continue;
      result.hits.push({ sessionId: id, title, at: record.at, kind: record.kind, snippet });
    }
  }

  result.hits.sort((a, b) => b.at - a.at);
  if (result.hits.length > limit) result.hits.length = limit;
  return result;
}

/** Convenience wrapper for callers that only need the hits. */
export function searchSessions(home: string, query: string, opts: SearchOptions = {}): SearchHit[] {
  return searchSessionsDetailed(home, query, opts).hits;
}
