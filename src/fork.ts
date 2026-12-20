import fs from "node:fs";
import path from "node:path";
import { atomicWriteJson, checkWorkdirPath, SessionStore, type SessionRecord } from "./session.js";
import { overlapMessage, workdirOverlapsHome } from "./unattended.js";
import { SUBAGENT_ID } from "./subagent-runs.js";
import type { ChatMessage } from "./types.js";

/** A fork request that cannot be honoured, with the HTTP status the page expects. */
export class ForkError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface JournalUser {
  /** Zero-based line in `log/journal.jsonl`. */
  line: number;
  text: string;
}

interface PersonMessage {
  /** Index in the transcript array. */
  index: number;
  text: string;
}

/**
 * User-role messages the harness writes into the transcript on its own. They are part of the
 * model's context but not messages the person sent, so they do not count as a conversation's
 * user messages when a fork picks one out.
 */
const HARNESS_USER_PREFIXES = [
  "[nexon] turn ",
  "[nexon] earlier conversation (compacted):",
  "[nexon] the current contents of the files this session read or changed most recently,",
  "[nexon] You have repeated",
  "[harness] You have repeated",
  "[nexon] the goal reached its budget",
  "[nexon] continuation:",
  "[nexon] your previous reply was cut off at the output limit",
  "[nexon] The user rewound workspace files",
  "[nexon] message from another session",
  "[nexon] Reviewer",
];

function textOf(message: ChatMessage): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part && part.type === "text") return part.text;
    }
  }
  return "";
}

function personMessages(messages: ChatMessage[]): PersonMessage[] {
  const rows: PersonMessage[] = [];
  messages.forEach((message, index) => {
    if (message.role !== "user") return;
    const text = textOf(message);
    if (HARNESS_USER_PREFIXES.some((prefix) => text.startsWith(prefix))) return;
    rows.push({ index, text });
  });
  return rows;
}

/** The journal's user entries, in the order the page draws them. */
function journalUsers(lines: string[]): JournalUser[] {
  const rows: JournalUser[] = [];
  lines.forEach((line, index) => {
    if (!line.trim()) return;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      // A half-written last line from a turn that stopped mid-write is not an entry.
      return;
    }
    if (!event || typeof event !== "object" || Array.isArray(event)) return;
    if ((event as { type?: unknown }).type !== "user") return;
    const text = (event as { text?: unknown }).text;
    if (typeof text !== "string") return;
    rows.push({ line: index, text });
  });
  return rows;
}

/** The same repair `Transcript.load` applies: an assistant tool call without its result gets one. */
function repaired(messages: ChatMessage[]): ChatMessage[] {
  const items = messages.map((message) => ({ ...message }));
  const answered = new Set(items.filter((m) => m.role === "tool" && m.tool_call_id).map((m) => m.tool_call_id));
  for (const message of items) {
    if (message.role !== "assistant" || !message.tool_calls) continue;
    for (const call of message.tool_calls) {
      if (answered.has(call.id)) continue;
      items.push({ role: "tool", tool_call_id: call.id, content: "[nexon] no result: agent stopped before returning" });
      answered.add(call.id);
    }
  }
  return items;
}

function readTranscript(dir: string): ChatMessage[] | null {
  const file = path.join(dir, "transcript.json");
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("The conversation transcript is not readable.");
  }
  if (!Array.isArray(parsed)) throw new Error("The conversation transcript is not readable.");
  return parsed as ChatMessage[];
}

function readJournal(dir: string): { raw: string; lines: string[] } {
  const file = path.join(dir, "log", "journal.jsonl");
  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return { raw, lines: raw.split("\n") };
}

/**
 * Where the transcript must be cut so that the nth user entry in the journal is left out.
 * Ordinary messages match by their text; when a message was expanded (`/command`, `$skill`) or
 * an older one was folded away, the same ordinal is the fallback. A message no longer in the
 * context keeps the whole transcript: there is nothing there to cut.
 */
function transcriptCut(
  messages: ChatMessage[],
  people: PersonMessage[],
  users: JournalUser[],
  ordinal: number,
): number {
  const target = users[ordinal - 1];
  if (target) {
    const sameBefore = users.slice(0, ordinal - 1).filter((row) => row.text === target.text).length;
    const matches = people.filter((row) => row.text === target.text);
    if (matches[sameBefore]) return matches[sameBefore].index;
  }
  return people[ordinal - 1]?.index ?? messages.length;
}

/** What a branch keeps of the conversation it is cut from. */
interface PinnedBoundary {
  messages: ChatMessage[];
  journal: string;
  /** How many messages of the person's the prefix keeps. */
  keptTurns: number;
}

/**
 * The prefix a branch is cut at, read from the source's own files. Both the fork and the side
 * branch take their boundary from here, so the two can never drift apart.
 *
 * `strict` is the side branch's rule: the boundary it was asked for must really be in the
 * conversation's context. When it is not — the message was folded away, or the ordinal is past
 * the end — the branch is refused rather than quietly cut at an older point, because a question
 * answered from an older prefix is answered about a conversation the person did not ask about.
 */
function pinnedBoundary(sourceDir: string, beforeUserMessage: unknown, strict: boolean): PinnedBoundary {
  const whole = beforeUserMessage === undefined;
  if (!whole) {
    if (typeof beforeUserMessage !== "number" || !Number.isSafeInteger(beforeUserMessage) || beforeUserMessage <= 0) {
      throw new ForkError(400, "beforeUserMessage must be a positive integer.");
    }
  }

  const messages = readTranscript(sourceDir) ?? [];
  const people = personMessages(messages);
  const { raw: journalRaw, lines: journalLines } = readJournal(sourceDir);
  const users = journalUsers(journalLines);
  if (!whole && beforeUserMessage > Math.max(users.length, people.length)) {
    throw new ForkError(400, "beforeUserMessage is larger than the conversation's user messages.");
  }

  const target = whole ? null : users[beforeUserMessage - 1];
  const cut = whole ? messages.length : transcriptCut(messages, people, users, beforeUserMessage);
  const keptPeople = people.filter((row) => row.index < cut);
  if (strict && !whole) {
    // Every message of the person's before the boundary must still be in the context, and the
    // boundary itself must be the one that was asked for.
    if (keptPeople.length !== beforeUserMessage - 1) {
      throw new ForkError(409, "The pinned prefix of this conversation is not in its context; the side question was refused.");
    }
    // The journal keeps the command as typed while the transcript keeps its expansion, so the
    // boundary may match by ordinal when the text differs.
    const boundaryRow = people[beforeUserMessage - 1];
    const matchesText = target ? people.some((row) => row.index === cut && row.text === target.text) : true;
    const matchesOrdinal = boundaryRow !== undefined && boundaryRow.index === cut;
    if (target && !matchesText && !matchesOrdinal) {
      throw new ForkError(409, "The pinned prefix of this conversation is not in its context; the side question was refused.");
    }
  }
  const keptMessages = repaired(messages.slice(0, cut));
  const keptJournal = whole
    ? journalRaw
    : journalLines.slice(0, target ? target.line : journalLines.length).join("\n") + (target && target.line > 0 ? "\n" : "");
  return { messages: keptMessages, journal: keptJournal, keptTurns: keptPeople.length };
}

function copyAttachments(sourceDir: string, targetDir: string): void {
  const from = path.join(sourceDir, "attachments");
  if (!fs.existsSync(from)) return;
  const to = path.join(targetDir, "attachments");
  fs.cpSync(from, to, { recursive: true });
  const index = path.join(to, ".index.json");
  if (!fs.existsSync(index)) return;
  let rows: unknown;
  try {
    rows = JSON.parse(fs.readFileSync(index, "utf8"));
  } catch {
    // An unreadable index is copied as it came; the new session then lists no attachments.
    return;
  }
  if (!Array.isArray(rows)) return;
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const entry = row as { path?: unknown };
    if (typeof entry.path !== "string") continue;
    const copied = path.join(to, path.basename(entry.path));
    // Only a file that was actually copied is pointed at: a corrupt row stays ignored by the store.
    if (fs.existsSync(copied)) entry.path = copied;
  }
  fs.writeFileSync(index, JSON.stringify(rows, null, 1) + "\n", "utf8");
}

/**
 * Branch a conversation at a point in its history. The source is only read; the new session gets
 * the kept transcript and journal, the same attachments and configuration, and nothing else.
 *
 * `beforeUserMessage` is the 1-based ordinal of a user message in the journal. Absent keeps the
 * whole conversation. The caller decides whether a turn is running: a half-finished turn is never
 * forked.
 */
export function forkSession(
  store: SessionStore,
  id: string,
  beforeUserMessage: unknown,
  reasoningEffort?: string,
): { id: string } {
  const record = store.get(id);
  if (!record) throw new ForkError(404, "No such session.");
  const sourceDir = store.dir(id);

  // The same working-directory rule `POST /api/sessions` applies, so a fork cannot be made in a
  // folder the create route would refuse.
  const check = checkWorkdirPath(record.cwd);
  if (!check.ok) throw new ForkError(400, check.error);
  if (workdirOverlapsHome(store.home, check.cwd)) {
    throw new ForkError(400, overlapMessage(store.home, check.cwd));
  }

  const boundary = pinnedBoundary(sourceDir, beforeUserMessage, false);
  const keptMessages = boundary.messages;
  const keptTurns = boundary.keptTurns;
  const keptJournal = boundary.journal;

  const created = store.create(record.cwd, record.project);
  const targetDir = store.dir(created.id);
  try {
    copyAttachments(sourceDir, targetDir);
    if (keptMessages.length) atomicWriteJson(path.join(targetDir, "transcript.json"), keptMessages);
    fs.mkdirSync(path.join(targetDir, "log"), { recursive: true });
    fs.writeFileSync(path.join(targetDir, "log", "journal.jsonl"), keptJournal, "utf8");
    copySubagentRuns(sourceDir, targetDir, keptJournal);
    const changes: Partial<SessionRecord> = {
      title: String(record.title ?? ""),
      turns: keptTurns,
      asked: 0,
      pinned: false,
      archived: false,
    };
    if (typeof record.model === "string" && record.model) changes.model = record.model;
    if (typeof record.provider_id === "string" && record.provider_id) changes.provider_id = record.provider_id;
    if (typeof record.mode === "string" && record.mode) changes.mode = record.mode;
    if (Array.isArray(record.extra_dirs) && record.extra_dirs.length > 0) changes.extra_dirs = [...record.extra_dirs];
    if (typeof record.ssh_connection_id === "string" && record.ssh_connection_id) changes.ssh_connection_id = record.ssh_connection_id;
    if (record.worktree === true) changes.worktree = true;
    if (typeof record.worktree_branch === "string" && record.worktree_branch) changes.worktree_branch = record.worktree_branch;
    // An open source keeps its effort in memory; a later fork of this fork still finds it here.
    const effort = reasoningEffort ?? record.reasoning_effort;
    if (typeof effort === "string" && effort) changes.reasoning_effort = effort;
    if (!store.patch(created.id, changes)) throw new Error("The new session record could not be written.");
  } catch (err) {
    try {
      fs.rmSync(targetDir, { recursive: true, force: true });
    } catch {
      // The half-made fork stays on disk; the request still fails and nothing of the source changed.
    }
    throw err;
  }
  return { id: created.id };
}

/**
 * The hidden branch a question is asked in beside a conversation that may still be running. It
 * keeps the pinned prefix — the same boundary a fork cuts at — and nothing else: the parent's turn
 * goes on, and nothing said in the branch ever enters the parent's history.
 *
 * The prefix must really be there. When the boundary was folded away or is past the end of the
 * conversation the branch is refused; it never falls back to an older prefix, because a question
 * answered from an older context is answered about something else.
 */
export function createSideSession(
  store: SessionStore,
  id: string,
  beforeUserMessage: unknown,
): { id: string } {
  const record = store.get(id);
  if (!record) throw new ForkError(404, "No such session.");
  if (record.kind === "assistant") throw new ForkError(400, "The assistant session cannot be asked beside.");
  if (record.kind === "side") throw new ForkError(400, "A side branch cannot be branched from.");
  const sourceDir = store.dir(id);
  const check = checkWorkdirPath(record.cwd);
  if (!check.ok) throw new ForkError(400, check.error);
  if (workdirOverlapsHome(store.home, check.cwd)) {
    throw new ForkError(400, overlapMessage(store.home, check.cwd));
  }

  const boundary = pinnedBoundary(sourceDir, beforeUserMessage, true);
  const created = store.create(record.cwd, record.project, { kind: "side", title: `Side: ${String(record.title ?? "")}`.trim() });
  const targetDir = store.dir(created.id);
  try {
    if (boundary.messages.length) atomicWriteJson(path.join(targetDir, "transcript.json"), boundary.messages);
    fs.mkdirSync(path.join(targetDir, "log"), { recursive: true });
    fs.writeFileSync(path.join(targetDir, "log", "journal.jsonl"), boundary.journal, "utf8");
    const changes: Partial<SessionRecord> = {
      kind: "side",
      side_of: id,
      turns: boundary.keptTurns,
      asked: 0,
      pinned: false,
      archived: false,
    };
    if (typeof record.model === "string" && record.model) changes.model = record.model;
    if (typeof record.provider_id === "string" && record.provider_id) changes.provider_id = record.provider_id;
    if (typeof record.mode === "string" && record.mode) changes.mode = record.mode;
    if (Array.isArray(record.extra_dirs) && record.extra_dirs.length > 0) changes.extra_dirs = [...record.extra_dirs];
    if (typeof record.ssh_connection_id === "string" && record.ssh_connection_id) changes.ssh_connection_id = record.ssh_connection_id;
    if (record.worktree === true) changes.worktree = true;
    if (typeof record.worktree_branch === "string" && record.worktree_branch) changes.worktree_branch = record.worktree_branch;
    if (!store.patch(created.id, changes)) throw new Error("The side session record could not be written.");
  } catch (err) {
    try {
      fs.rmSync(targetDir, { recursive: true, force: true });
    } catch {
      // The half-made branch stays on disk; the request still fails and the source is unchanged.
    }
    throw err;
  }
  return { id: created.id };
}

/**
 * The registration and the trace of every sub-agent the kept record says was started. A
 * sub-agent's card is a line of the record, and what the card opens is kept beside the record, in
 * the conversation's own folder: without the copy the fork's cards would open nothing, and one
 * left running would say so for good. A run whose files are gone leaves a card that says it was
 * interrupted, which is what the copy's conversation makes of it when it is opened.
 */
function copySubagentRuns(sourceDir: string, targetDir: string, keptJournal: string): void {
  const ids = new Set<string>();
  for (const line of keptJournal.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as { type?: unknown; id?: unknown };
      if (row.type === "subagent_start" && typeof row.id === "string" && SUBAGENT_ID.test(row.id)) ids.add(row.id);
    } catch {
      // A line that is not an event names no run.
    }
  }
  if (ids.size === 0) return;
  const from = path.join(sourceDir, "log", "subagents");
  const to = path.join(targetDir, "log", "subagents");
  fs.mkdirSync(to, { recursive: true });
  for (const id of ids) {
    for (const name of [`${id}.json`, `${id}.jsonl`]) {
      try {
        fs.copyFileSync(path.join(from, name), path.join(to, name));
      } catch {
        // A run whose files are gone keeps its card; what it did is no longer there to show.
      }
    }
  }
}
