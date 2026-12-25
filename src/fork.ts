import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  atomicWriteJson, atomicWriteText, checkWorkdirPath, flushSession, SessionStore,
  type ForkBoundary, type SessionRecord,
} from "./session.js";
import { overlapMessage, workdirOverlapsHome } from "./unattended.js";
import { SUBAGENT_ID } from "./subagent-runs.js";
import { isHarnessUserText } from "./harness-prefixes.js";
import {
  BRANCH_SUMMARY_FILE, summarizeBranchMessages,
  type BranchSummaryInfo, type BranchSummaryRecord,
} from "./compact.js";
import { expandTranscriptForSession, serializeTranscriptForDir } from "./transcript.js";
import type { ChatMessage } from "./types.js";

/** A fork request that cannot be honoured, with the HTTP status the page expects. */
export class ForkError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Options for capturing a consistent parent prefix before branching it. */
export interface ForkOptions {
  /**
   * How long to wait for the parent's live run or unfinished write to drain before refusing.
   * Zero (the default) refuses immediately instead of blocking.
   */
  drainMs?: number;
  /** Extra live-run check, for example the hub controller's busy flag. */
  isBusy?: () => boolean;
  /**
   * Optional summary of the branch being left, written beside the new session and injected into
   * its trailing context. Off by default; `true` uses the deterministic mechanical summary.
   */
  branchSummary?: boolean | {
    summarizer?: (items: ChatMessage[], info: BranchSummaryInfo) => string;
    maxChars?: number;
  };
}

function branchSummaryFor(
  options: ForkOptions,
  left: ChatMessage[],
  info: BranchSummaryInfo,
): BranchSummaryRecord | null {
  const setting = options.branchSummary;
  if (!setting) return null;
  const config = typeof setting === "object" ? setting : {};
  return summarizeBranchMessages(left, info, config);
}

interface SourceSnapshot {
  record: SessionRecord;
  /** Raw transcript file text, or null when the session has no transcript yet. */
  transcriptRaw: string | null;
  journalRaw: string;
}

const DRAIN_POLL_MS = 10;
/** One shared wait cell for bounded synchronous drain polling; no authority, just a timer. */
const drainCell = new Int32Array(new SharedArrayBuffer(4));

function waitForDrain(ms: number): void {
  if (ms > 0) Atomics.wait(drainCell, 0, 0, ms);
}

function readOptionalFile(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function fileSignature(file: string): string {
  try {
    const stat = fs.statSync(file);
    return `${stat.size}:${stat.mtimeMs}:${stat.ino ?? ""}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw err;
  }
}

function parseRecord(raw: string | null): SessionRecord | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as SessionRecord
      : null;
  } catch {
    return null;
  }
}

/** Temp/lock files left by an in-flight atomic write in the session folder. */
function activeWriteArtifacts(dir: string): string[] {
  const found: string[] = [];
  for (const folder of [dir, path.join(dir, "log")]) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && (entry.name.endsWith(".tmp") || entry.name.endsWith(".lock"))) {
        found.push(entry.name);
      }
    }
  }
  return found;
}

interface UnfinishedJournal {
  partial: boolean;
  running: boolean;
  reason: string | null;
}

/**
 * What the end of a journal says about work still in flight. A torn trailing line is an unfinished
 * write. A real controller writes a `user` event carrying `state.busy`; an unclosed one means its
 * turn is still running. Synthetic journals without that marker are left to the caller's check.
 */
function unfinishedJournal(raw: string): UnfinishedJournal {
  const chunks = raw.split("\n");
  let lastNonEmpty = -1;
  for (let line = 0; line < chunks.length; line += 1) {
    if (chunks[line].trim()) lastNonEmpty = line;
  }
  let partial = false;
  const events: Record<string, unknown>[] = [];
  for (let line = 0; line < chunks.length; line += 1) {
    const chunk = chunks[line];
    if (!chunk.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(chunk);
    } catch {
      if (line === lastNonEmpty) partial = true;
      continue;
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)
      && typeof (parsed as { type?: unknown }).type === "string") {
      events.push(parsed as Record<string, unknown>);
    }
  }
  const pendingApprovals = new Set<string>();
  const pendingAsks = new Set<string>();
  let running = false;
  for (const event of events) {
    const type = String(event.type);
    if (type === "turn_end" || type === "finish") {
      running = false;
      pendingApprovals.clear();
      pendingAsks.clear();
    } else if (type === "user") {
      const state = event.state;
      if (state && typeof state === "object" && !Array.isArray(state)
        && (state as { busy?: unknown }).busy === true) {
        running = true;
      }
    } else if (type === "approval_request" && typeof event.id === "string") {
      pendingApprovals.add(event.id);
    } else if (type === "approval_result" && typeof event.id === "string") {
      pendingApprovals.delete(event.id);
    } else if (type === "ask_request" && typeof event.id === "string") {
      pendingAsks.add(event.id);
    } else if (type === "ask_result" && typeof event.id === "string") {
      pendingAsks.delete(event.id);
    }
  }
  const waiting = pendingApprovals.size > 0 || pendingAsks.size > 0;
  const reason = partial
    ? "The parent journal ends in an incomplete write; repair it before forking."
    : running || waiting
      ? "The parent conversation is still running; stop it or drain it before forking."
      : null;
  return { partial, running: running || waiting, reason };
}

/**
 * Read a parent session as one stable, complete snapshot. The snapshot is taken from complete
 * bytes and verified with the file signatures around the read; a live writer or unfinished turn
 * is either drained within `drainMs` or refused with a conflict, never copied half-written.
 */
function captureSource(store: SessionStore, id: string, options: ForkOptions, requireIdle: boolean): SourceSnapshot {
  if (!store.get(id)) throw new ForkError(404, "No such session.");
  const dir = store.dir(id);
  const rawDrain = options.drainMs;
  const drainMs = typeof rawDrain === "number" && Number.isFinite(rawDrain) && rawDrain > 0
    ? Math.floor(rawDrain)
    : 0;
  const deadline = Date.now() + drainMs;
  for (;;) {
    let reason: string | null = null;
    if (requireIdle && options.isBusy?.() === true) {
      reason = "The parent conversation is still running; stop it or drain it before forking.";
    }
    if (reason === null && requireIdle) {
      const artifacts = activeWriteArtifacts(dir);
      if (artifacts.length > 0) {
        reason = "The parent conversation has an unfinished write; let it finish or repair it before forking.";
      }
    }
    const files = [
      path.join(dir, "info.json"),
      path.join(dir, "transcript.json"),
      path.join(dir, "log", "journal.jsonl"),
    ];
    const before = files.map(fileSignature);
    const infoRaw = readOptionalFile(files[0]);
    const transcriptRaw = readOptionalFile(files[1]);
    const journalRaw = readOptionalFile(files[2]);
    const after = files.map(fileSignature);
    if (reason === null && before.some((sig, index) => sig !== after[index])) {
      reason = "The parent conversation changed while it was being copied; retry when it is idle.";
    }
    if (reason === null) {
      const state = unfinishedJournal(journalRaw ?? "");
      if (requireIdle) reason = state.reason;
      else if (state.partial) {
        reason = "The parent journal ends in an incomplete write; repair it before forking.";
      }
    }
    if (reason === null) {
      const record = parseRecord(infoRaw);
      if (!record || record.id !== id) throw new ForkError(404, "No such session.");
      return { record, transcriptRaw, journalRaw: journalRaw ?? "" };
    }
    if (Date.now() >= deadline) throw new ForkError(409, reason);
    waitForDrain(Math.min(DRAIN_POLL_MS, Math.max(1, deadline - Date.now())));
  }
}

/** Whether a durable fork boundary record matches the journal prefix and its digest. */
function validateBoundaryShape(boundary: ForkBoundary): string | null {
  if (typeof boundary.source !== "string" || !boundary.source) return "the source session is missing";
  const before = boundary.before_user_message;
  if (before !== null && (!Number.isInteger(before) || before <= 0)) return "the message boundary is invalid";
  if (!Number.isInteger(boundary.journal_lines) || boundary.journal_lines < 0) return "the journal line count is invalid";
  if (!Number.isInteger(boundary.journal_bytes) || boundary.journal_bytes < 0) return "the journal byte count is invalid";
  if (typeof boundary.journal_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(boundary.journal_sha256)) {
    return "the journal digest is invalid";
  }
  if (!Number.isInteger(boundary.messages) || boundary.messages < 0) return "the message count is invalid";
  if (!Number.isInteger(boundary.captured_at) || boundary.captured_at <= 0) return "the capture time is invalid";
  return null;
}

function makeBoundary(
  sourceId: string,
  beforeUserMessage: unknown,
  whole: boolean,
  keptJournal: string,
  keptMessages: ChatMessage[],
  capturedAt: number,
): ForkBoundary {
  return {
    source: sourceId,
    before_user_message: whole ? null : beforeUserMessage as number,
    journal_lines: keptJournal.split("\n").filter((line) => line.trim() !== "").length,
    journal_bytes: Buffer.byteLength(keptJournal, "utf8"),
    journal_sha256: crypto.createHash("sha256").update(keptJournal, "utf8").digest("hex"),
    messages: keptMessages.length,
    captured_at: capturedAt,
  };
}

function boundaryMatches(boundary: ForkBoundary, journal: string, messages: ChatMessage[]): string | null {
  const shape = validateBoundaryShape(boundary);
  if (shape) return shape;
  if (Buffer.byteLength(journal, "utf8") !== boundary.journal_bytes) return "the inherited journal size differs";
  const digest = crypto.createHash("sha256").update(journal, "utf8").digest("hex");
  if (digest !== boundary.journal_sha256) return "the inherited journal digest differs";
  const lines = journal.split("\n").filter((line) => line.trim() !== "").length;
  if (lines !== boundary.journal_lines) return "the inherited journal line count differs";
  if (messages.length !== boundary.messages) return "the inherited message count differs";
  return null;
}

/**
 * Verify that a branch's recorded boundary still matches the inherited journal prefix at the
 * start of its journal. Later turns may append to the branch; the inherited prefix stays intact.
 */
export function verifyForkBoundary(
  store: SessionStore,
  id: string,
): { ok: true; boundary: ForkBoundary } | { ok: false; error: string } {
  const record = store.get(id);
  if (!record) return { ok: false, error: "No such session." };
  const boundary = record.fork_boundary;
  if (!boundary || typeof boundary !== "object" || Array.isArray(boundary)) {
    return { ok: false, error: "This session has no fork boundary." };
  }
  const shape = validateBoundaryShape(boundary);
  if (shape) return { ok: false, error: `The fork boundary is invalid: ${shape}.` };
  let raw: Buffer;
  try {
    raw = fs.readFileSync(path.join(store.dir(id), "log", "journal.jsonl"));
  } catch {
    return { ok: false, error: "The inherited journal is missing." };
  }
  if (raw.length < boundary.journal_bytes) {
    return { ok: false, error: "The inherited journal prefix is shorter than its boundary." };
  }
  const prefix = raw.subarray(0, boundary.journal_bytes);
  const digest = crypto.createHash("sha256").update(prefix).digest("hex");
  if (digest !== boundary.journal_sha256) {
    return { ok: false, error: "The inherited journal prefix does not match its boundary." };
  }
  const lines = prefix.toString("utf8").split("\n").filter((line) => line.trim() !== "").length;
  if (lines !== boundary.journal_lines) {
    return { ok: false, error: "The inherited journal line count does not match its boundary." };
  }
  return { ok: true, boundary };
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
 * User-role messages the harness writes into the transcript on its own are listed in
 * `harness-prefixes.ts`, which the request builder shares: what is not the person's message
 * decides both a fork's boundary and which pictures a request may not drop.
 */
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
    if (isHarnessUserText(text)) return;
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

function parseTranscript(raw: string | null): ChatMessage[] | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("The conversation transcript is not readable.");
  }
  if (!Array.isArray(parsed)) throw new Error("The conversation transcript is not readable.");
  return parsed as ChatMessage[];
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
  /** Index in the source transcript where the inherited prefix ends. */
  cut: number;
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
function pinnedBoundary(snapshot: SourceSnapshot, beforeUserMessage: unknown, strict: boolean): PinnedBoundary {
  const whole = beforeUserMessage === undefined;
  if (!whole) {
    if (typeof beforeUserMessage !== "number" || !Number.isSafeInteger(beforeUserMessage) || beforeUserMessage <= 0) {
      throw new ForkError(400, "beforeUserMessage must be a positive integer.");
    }
  }

  const messages = parseTranscript(snapshot.transcriptRaw) ?? [];
  const people = personMessages(messages);
  const journalRaw = snapshot.journalRaw;
  const journalLines = journalRaw.split("\n");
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
  // The inherited prefix must be an exact byte prefix of the stable snapshot it was cut from.
  if (!journalRaw.startsWith(keptJournal)) {
    throw new ForkError(409, "The source journal changed while the fork boundary was being cut.");
  }
  return { messages: keptMessages, journal: keptJournal, cut, keptTurns: keptPeople.length };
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
  atomicWriteJson(index, rows);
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
  options: ForkOptions = {},
): { id: string } {
  if (store.get(id)?.kind === "side") throw new ForkError(400, "A side branch cannot be forked.");
  const snapshot = captureSource(store, id, options, true);
  const record = snapshot.record;
  const sourceDir = store.dir(id);

  // The same working-directory rule `POST /api/sessions` applies, so a fork cannot be made in a
  // folder the create route would refuse.
  const check = checkWorkdirPath(record.cwd);
  if (!check.ok) throw new ForkError(400, check.error);
  if (workdirOverlapsHome(store.home, check.cwd)) {
    throw new ForkError(400, overlapMessage(store.home, check.cwd));
  }

  const whole = beforeUserMessage === undefined;
  const boundary = pinnedBoundary(snapshot, beforeUserMessage, false);
  const keptMessages = boundary.messages;
  const keptTurns = boundary.keptTurns;
  const keptJournal = boundary.journal;
  const sourceMessages = parseTranscript(snapshot.transcriptRaw) ?? [];
  const branchSummary = branchSummaryFor(
    options,
    sourceMessages.slice(boundary.cut),
    { source: id, reason: "fork", beforeUserMessage: typeof beforeUserMessage === "number" ? beforeUserMessage : null },
  );
  const forkBoundary = makeBoundary(id, beforeUserMessage, whole, keptJournal, keptMessages, Date.now());
  const boundaryProblem = boundaryMatches(forkBoundary, keptJournal, keptMessages);
  if (boundaryProblem !== null) throw new ForkError(409, `The inherited boundary could not be verified: ${boundaryProblem}.`);

  const created = store.create(record.cwd, record.project);
  const targetDir = store.dir(created.id);
  try {
    copyAttachments(sourceDir, targetDir);
    if (keptMessages.length) {
      atomicWriteText(path.join(targetDir, "transcript.json"), serializeTranscriptForDir(expandTranscriptForSession(keptMessages, sourceDir), targetDir));
    }
    atomicWriteText(path.join(targetDir, "log", "journal.jsonl"), keptJournal);
    if (branchSummary) atomicWriteJson(path.join(targetDir, BRANCH_SUMMARY_FILE), branchSummary);
    copySubagentRuns(sourceDir, targetDir, keptJournal);
    const changes: Partial<SessionRecord> = {
      title: String(record.title ?? ""),
      turns: keptTurns,
      asked: 0,
      pinned: false,
      archived: false,
      fork_boundary: forkBoundary,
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
    flushSession(targetDir);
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
  options: ForkOptions = {},
): { id: string } {
  const initial = store.get(id);
  if (!initial) throw new ForkError(404, "No such session.");
  if (initial.kind === "assistant") throw new ForkError(400, "The assistant session cannot be asked beside.");
  if (initial.kind === "side") throw new ForkError(400, "A side branch cannot be branched from.");
  const snapshot = captureSource(store, id, options, false);
  const record = snapshot.record;
  if (record.kind === "assistant") throw new ForkError(400, "The assistant session cannot be asked beside.");
  if (record.kind === "side") throw new ForkError(400, "A side branch cannot be branched from.");
  const sourceDir = store.dir(id);
  const check = checkWorkdirPath(record.cwd);
  if (!check.ok) throw new ForkError(400, check.error);
  if (workdirOverlapsHome(store.home, check.cwd)) {
    throw new ForkError(400, overlapMessage(store.home, check.cwd));
  }

  const whole = beforeUserMessage === undefined;
  const boundary = pinnedBoundary(snapshot, beforeUserMessage, true);
  const sourceMessages = parseTranscript(snapshot.transcriptRaw) ?? [];
  const branchSummary = branchSummaryFor(
    options,
    sourceMessages.slice(boundary.cut),
    { source: id, reason: "side", beforeUserMessage: typeof beforeUserMessage === "number" ? beforeUserMessage : null },
  );
  const forkBoundary = makeBoundary(id, beforeUserMessage, whole, boundary.journal, boundary.messages, Date.now());
  const boundaryProblem = boundaryMatches(forkBoundary, boundary.journal, boundary.messages);
  if (boundaryProblem !== null) throw new ForkError(409, `The inherited boundary could not be verified: ${boundaryProblem}.`);
  const created = store.create(record.cwd, record.project, { kind: "side", title: `Side: ${String(record.title ?? "")}`.trim() });
  const targetDir = store.dir(created.id);
  try {
    if (boundary.messages.length) {
      atomicWriteText(path.join(targetDir, "transcript.json"), serializeTranscriptForDir(expandTranscriptForSession(boundary.messages, sourceDir), targetDir));
    }
    atomicWriteText(path.join(targetDir, "log", "journal.jsonl"), boundary.journal);
    if (branchSummary) atomicWriteJson(path.join(targetDir, BRANCH_SUMMARY_FILE), branchSummary);
    const changes: Partial<SessionRecord> = {
      kind: "side",
      side_of: id,
      fork_boundary: forkBoundary,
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
    flushSession(targetDir);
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
