/**
 * `session_search`: look through the conversations saved under `<home>/sessions`.
 *
 * The shape follows the arguments: no arguments browses the most recently updated sessions,
 * `query` discovers across them, `sessionId` alone reads a session's head and tail, `sessionId`
 * plus `aroundMessageId` scrolls around one message, and `sessionId` plus `query` searches inside
 * that session. Everything here is read-only and local: no model call is made, and no approval is
 * asked for.
 *
 * An ordinary conversation is given the shapes that name a session and no others
 * (`requireSessionId`): the person pastes the id of the conversation they want read, and the model
 * does not get to list or search every conversation on the machine. The assistant keeps the whole
 * tool.
 *
 * Bounds are part of the contract, not a display detail: at most 20 rows per shape and at most 400
 * characters per row, so one lookup cannot take the conversation's context with it. A tool output
 * is never returned whole; a row names the session it came from and the rest stays on disk.
 */

import fs from "node:fs";
import path from "node:path";
import { SessionStore } from "../session.js";
import { redactSecrets, redactSecretsWithCount } from "../memory.js";
import { searchSessionsDetailed, type SearchHit } from "../search.js";

export const SESSION_SEARCH_MAX_ROWS = 20;
export const SESSION_SEARCH_MAX_ROW_CHARS = 400;
/** What one lookup may ask for: a short question, not a document. */
export const SESSION_SEARCH_MAX_QUERY_CHARS = 200;
export const SESSION_SEARCH_MAX_QUERY_TERMS = 8;
const DEFAULT_WINDOW = 5;
const MAX_WINDOW = 10;
const MAX_RECORD_BYTES = 8 * 1024 * 1024;
const READ_HEAD = 10;

export const SESSION_SEARCH_TOOL = {
  type: "function",
  function: {
    name: "session_search",
    description:
      "Read the conversations saved on this machine. Read-only and local. "
      + "A session id looks like mxfnm2og-7ce23a; the person pastes one when they want another conversation read. "
      + "With `sessionId` alone it reads that session's first and last messages; "
      + "with `sessionId` and `aroundMessageId` (and optional `window`) it scrolls around one message; "
      + "with `sessionId` and `query` it searches inside that one session. "
      + "Only the assistant's own conversation may also call it with no arguments, to list the most recently updated sessions, or with `query` alone, to find text across all of them; anywhere else those two shapes are refused. "
      + `Message ids look like m12. Each answer lists at most ${SESSION_SEARCH_MAX_ROWS} rows of at most ${SESSION_SEARCH_MAX_ROW_CHARS} characters, `
      + `a query is at most ${SESSION_SEARCH_MAX_QUERY_CHARS} characters and ${SESSION_SEARCH_MAX_QUERY_TERMS} terms, `
      + "and a session's full record is never returned: read it with this tool if you need more.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Text to look for; every whitespace-separated term must match." },
        sessionId: { type: "string", description: "One session id, as the person pasted it or as a browse listed it." },
        aroundMessageId: {
          type: "string",
          description: "A message id to center a scroll on (for example m12); needs sessionId.",
        },
        window: {
          type: "integer",
          description: `How many messages on each side of aroundMessageId (default ${DEFAULT_WINDOW}, at most ${MAX_WINDOW}).`,
        },
      },
      additionalProperties: false,
    },
  },
};

export interface SessionSearchOptions {
  /** The home whose `sessions/` folder is read. */
  home: string;
  /**
   * True for a conversation that may only read a session the person named: a call without a
   * `sessionId` is refused instead of listing or searching every conversation.
   */
  requireSessionId?: boolean;
}

export interface SessionSearchOutcome {
  ok: boolean;
  text: string;
}

interface MessageRow {
  id: string;
  role: string;
  text: string;
  at: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function refuse(reason: string): SessionSearchOutcome {
  return { ok: false, text: `[session_search] ${reason}` };
}

/** One line, bounded: a row and its label together never exceed the row cap. */
function clip(text: string, maxChars = SESSION_SEARCH_MAX_ROW_CHARS): string {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length <= maxChars ? flat : `${flat.slice(0, Math.max(0, maxChars - 1))}…`;
}

function when(at: number | null): string {
  if (at === null || !Number.isFinite(at) || at <= 0) return "unknown time";
  return new Date(at).toISOString();
}

function journalTime(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null;
  // Journal timestamps are seconds; a value that large is already milliseconds.
  return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
}

/**
 * The conversation messages of one session, in order, each with a stable id. Ids are positional
 * (`m1`, `m2`, … over the journal's message events), so they name the same message a later scroll
 * asks for as long as the record is not rewritten; taking a message back rewrites it, which is
 * exactly when an old id should stop resolving.
 */
function readMessages(home: string, id: string): { messages: MessageRow[] } | { error: string } {
  const dir = new SessionStore(home).dir(id);
  const journal = path.join(dir, "log", "journal.jsonl");
  let raw: string | null = null;
  try {
    const stat = fs.statSync(journal);
    if (stat.isFile()) {
      if (stat.size > MAX_RECORD_BYTES) return { error: "that session's record is too large to read here." };
      raw = fs.readFileSync(journal, "utf8");
    }
  } catch {
    raw = null;
  }
  if (raw === null) {
    // A session that was created but never answered has no journal; its transcript is the fallback.
    const transcript = path.join(dir, "transcript.json");
    try {
      const stat = fs.statSync(transcript);
      if (!stat.isFile()) return { messages: [] };
      if (stat.size > MAX_RECORD_BYTES) return { error: "that session's record is too large to read here." };
      const parsed: unknown = JSON.parse(fs.readFileSync(transcript, "utf8"));
      if (!Array.isArray(parsed)) return { messages: [] };
      const messages: MessageRow[] = [];
      for (const item of parsed) {
        if (!isRecord(item)) continue;
        const role = typeof item.role === "string" ? item.role : "";
        if (role !== "user" && role !== "assistant") continue;
        const text = typeof item.content === "string"
          ? item.content
          : Array.isArray(item.content)
            ? item.content.flatMap((part) => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [])).join("\n")
            : "";
        if (!text.trim()) continue;
        messages.push({ id: `m${messages.length + 1}`, role, text: redactSecrets(text), at: null });
      }
      return { messages };
    } catch {
      return { messages: [] };
    }
  }
  const messages: MessageRow[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // a half-written tail from a turn that was running
    }
    if (!isRecord(ev)) continue;
    const type = typeof ev.type === "string" ? ev.type : "";
    if (type === "user" || type === "assistant") {
      const text = typeof ev.text === "string" ? ev.text : "";
      if (!text.trim()) continue;
      // What a person or the model wrote is prose: the prose rules hide a credential in it without
      // touching the sentences around it.
      messages.push({ id: `m${messages.length + 1}`, role: type, text: redactSecrets(text), at: journalTime(ev.at) });
    } else if (type === "tool") {
      const output = typeof ev.output === "string" ? ev.output : "";
      const name = typeof ev.name === "string" ? ev.name : "tool";
      // What a tool printed is command-shaped text: it goes to the model the way a card shows it.
      messages.push({ id: `m${messages.length + 1}`, role: "tool", text: `[${name}] ${redactSecretsWithCount(output).text}`, at: journalTime(ev.at) });
    }
  }
  return { messages };
}

function messageLine(row: MessageRow): string {
  return clip(`- ${row.id} [${row.role}] ${when(row.at)} ${row.text}`);
}

/**
 * A title is what a person or the model wrote, and a first message that starts with
 * `GITHUB_TOKEN=…` becomes the title verbatim: it gets the same prose redaction as a message.
 */
function displayTitle(title: string | null | undefined): string {
  return redactSecrets(title ?? "").trim() || "(untitled)";
}

function browse(home: string): SessionSearchOutcome {
  // The list is what the records say: a browse reads no journal, so twenty large conversations
  // cost nothing here. How many messages one holds is answered by reading it.
  const sessions = new SessionStore(home).list().slice(0, SESSION_SEARCH_MAX_ROWS);
  if (sessions.length === 0) return { ok: true, text: "No saved sessions." };
  const lines = sessions.map((record) => clip(
    `- ${record.id} ${displayTitle(record.title)} — updated ${when(record.updated)}${record.archived ? " (archived)" : ""}`,
  ));
  return { ok: true, text: lines.join("\n") };
}

function discover(home: string, query: string): SessionSearchOutcome {
  const result = searchSessionsDetailed(home, query, { limit: SESSION_SEARCH_MAX_ROWS });
  return { ok: true, text: hitLines(result.hits) };
}

function searchInSession(home: string, sessionId: string, query: string): SessionSearchOutcome {
  const result = searchSessionsDetailed(home, query, {
    limit: SESSION_SEARCH_MAX_ROWS,
    sessionId,
    includeArchived: true,
  });
  return { ok: true, text: hitLines(result.hits) };
}

function hitLines(hits: SearchHit[]): string {
  if (hits.length === 0) return "No matches.";
  return hits.slice(0, SESSION_SEARCH_MAX_ROWS).map((hit) =>
    clip(`- ${hit.sessionId} ${displayTitle(hit.title)} — ${when(hit.at)} [${hit.kind}] ${hit.snippet}`),
  ).join("\n");
}

function readShape(home: string, sessionId: string): SessionSearchOutcome {
  const read = readMessages(home, sessionId);
  if ("error" in read) return refuse(read.error);
  const { messages } = read;
  if (messages.length === 0) return { ok: true, text: `Session ${sessionId} has no messages.` };
  const head = messages.slice(0, READ_HEAD);
  const tail = messages.length > READ_HEAD ? messages.slice(-READ_HEAD) : [];
  const lines: string[] = [];
  lines.push(`Session ${sessionId}: ${messages.length} messages.`);
  lines.push("Head:");
  lines.push(...head.map(messageLine));
  if (tail.length) {
    lines.push(`Tail (${messages.length - tail.length} earlier messages are not shown):`);
    lines.push(...tail.map(messageLine));
  }
  return { ok: true, text: lines.join("\n") };
}

function scrollShape(home: string, sessionId: string, anchor: string, window: number): SessionSearchOutcome {
  const read = readMessages(home, sessionId);
  if ("error" in read) return refuse(read.error);
  const { messages } = read;
  const at = messages.findIndex((row) => row.id === anchor);
  if (at < 0) return refuse(`that session has no message "${anchor}".`);
  const from = Math.max(0, at - window);
  const to = Math.min(messages.length, at + window + 1);
  const rows = messages.slice(from, to).slice(0, SESSION_SEARCH_MAX_ROWS);
  return {
    ok: true,
    text: [
      `Session ${sessionId}, around ${anchor} (${messages.length} messages):`,
      ...rows.map(messageLine),
    ].join("\n"),
  };
}

/** Run one call. A malformed argument is a readable refusal, never an exception. */
export function runSessionSearch(args: unknown, options: SessionSearchOptions): SessionSearchOutcome {
  if (args !== undefined && args !== null && !isRecord(args)) {
    return refuse("arguments must be an object.");
  }
  const input = isRecord(args) ? args : {};
  const rawQuery = input.query;
  const rawSession = input.sessionId;
  const rawAnchor = input.aroundMessageId;
  const rawWindow = input.window;
  if (rawQuery !== undefined && typeof rawQuery !== "string") return refuse("query must be a string.");
  if (rawSession !== undefined && typeof rawSession !== "string") return refuse("sessionId must be a string.");
  if (rawAnchor !== undefined && typeof rawAnchor !== "string" && typeof rawAnchor !== "number") {
    return refuse("aroundMessageId must be a string such as m12.");
  }
  if (rawWindow !== undefined && (typeof rawWindow !== "number" || !Number.isInteger(rawWindow))) {
    return refuse("window must be a whole number.");
  }
  const query = typeof rawQuery === "string" ? rawQuery.trim() : "";
  const sessionId = typeof rawSession === "string" ? rawSession.trim() : "";
  const anchor = rawAnchor === undefined || rawAnchor === null ? "" : String(rawAnchor).trim();
  const window = rawWindow === undefined ? DEFAULT_WINDOW : Math.min(Math.max(rawWindow as number, 1), MAX_WINDOW);

  // A lookup is a question, not a document: the search runs on this process's own thread, so what
  // it may be asked is bounded before it starts.
  if (query.length > SESSION_SEARCH_MAX_QUERY_CHARS) {
    return refuse(`query is too long (at most ${SESSION_SEARCH_MAX_QUERY_CHARS} characters).`);
  }
  if (query.split(/\s+/).filter(Boolean).length > SESSION_SEARCH_MAX_QUERY_TERMS) {
    return refuse(`query has too many terms (at most ${SESSION_SEARCH_MAX_QUERY_TERMS}).`);
  }

  if (!sessionId && (anchor || rawWindow !== undefined)) {
    return refuse("aroundMessageId and window need a sessionId.");
  }
  // A conversation that reads one session at a time names it: without an id there is nothing to
  // read, and listing or searching every conversation is the assistant's job, not this one's.
  if (options.requireSessionId === true && !sessionId) {
    return refuse("this conversation reads one session at a time: pass the session id the person gave you as sessionId.");
  }
  if (sessionId && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(sessionId)) {
    return refuse("that is not a session id.");
  }
  if (sessionId && !new SessionStore(options.home).get(sessionId)) {
    return refuse(`no session named "${sessionId}".`);
  }
  if (!sessionId && !query) return browse(options.home);
  if (!sessionId) return discover(options.home, query);
  if (anchor) return scrollShape(options.home, sessionId, anchor, window);
  if (query) return searchInSession(options.home, sessionId, query);
  return readShape(options.home, sessionId);
}
