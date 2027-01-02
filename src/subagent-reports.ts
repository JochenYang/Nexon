import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Durable reports handed back by background sub-agents.
 *
 * A report is two files: its body (`<reportId>.md`) is written first, then an index record
 * (`<reportId>.json`) is committed atomically, so a crash leaves either a complete record with a
 * body or no record at all. The parent queue (`inbox.json`) holds report ids only, in the order
 * they arrived; a report stays in the queue until the parent has written its notice into the
 * session record, which is what lets the three crash windows be replayed safely.
 *
 * Every read is total: broken JSON, a link standing in for a file, an id of the wrong shape and a
 * record past the folder limit are skipped or bounded, never thrown.
 */

export const REPORT_ID_RE = /^rep_[0-9a-f]{12}$/;
/** The index file names a folder scan reads; other files (inbox, temp writes) are filtered out first. */
const REPORT_INDEX_RE = /^(rep_[0-9a-f]{12})\.json$/;
/** The queued-report limit: past it, dispatch pauses and the page is told; nothing is dropped. */
export const SUBAGENT_REPORT_CAPACITY = 500;
/** The most report records read from the folder in one pass. */
export const REPORT_FOLDER_LIMIT = 10_000;
/** The most one record may weigh: it holds only metadata, never the report body. */
const REPORT_RECORD_LIMIT = 64 * 1024;
/** The most one report body may weigh to be read back. */
const REPORT_TEXT_LIMIT = 8 * 1024 * 1024;
/** The report nonce binds a notice marker to the harness-written notice, not sub-agent text. */
const NONCE_RE = /^[0-9a-f]{1,128}$/i;
const TASK_KEY_LIMIT = 128;
const ACCEPTANCE_NOTE_LIMIT = 1024;

export type SubagentReportAcceptance = "pending" | "accepted" | "needs_work" | "stale";

const ACCEPTANCE_VALUES: readonly SubagentReportAcceptance[] = ["pending", "accepted", "needs_work", "stale"];

export interface SubagentReportInput {
  agentId: string;
  status: string;
  runId?: string;
  text: string;
}

export interface SubagentReportRecord {
  version: 1;
  reportId: string;
  agentId: string;
  runId?: string;
  status: string;
  /** The body's file name inside the reports folder. */
  textFile: string;
  textBytes: number;
  createdAt: number;
  /** False once the parent has written the notice into its transcript/journal. */
  pending: boolean;
  consumedAt: number | null;
  /**
   * Random token carried by the notice marker written for this report. It proves the marker came
   * from the harness notice, not from report text that happens to mention a report id. Absent on
   * records written before the token existed.
   */
  nonce?: string;
  /** Review verdict the parent recorded for this report, if any. */
  acceptance?: SubagentReportAcceptance;
  /** Logical task the report belongs to, so a refreshed report can be grouped with its siblings. */
  taskKey?: string;
  /** Report revision within one task, for content refreshes. */
  revision?: number;
  /** Free-form note attached to the latest acceptance verdict. */
  acceptanceNote?: string;
}

export interface SubagentReportStored {
  record: SubagentReportRecord;
  text: string;
}

/** The marker the parent writes into notice text and the journal for one report id. */
export function reportMarker(reportId: string): string {
  return `reportId: ${reportId}`;
}

/**
 * Notice text handed to the parent turn: a searchable marker followed by the child's frame.
 * The legacy form carries no nonce and stays byte-identical for existing callers.
 */
export function noticeTextForReport(reportId: string, text: string): string {
  return noticeTextFor(reportId, text);
}

/**
 * Notice text bound to a report nonce. The nonce sits on the marker line so a reader can tell a
 * harness-written notice from report text that merely quotes `reportId: rep_...`.
 */
export function noticeTextFor(reportId: string, text: string, nonce?: string): string {
  const marker = typeof nonce === "string" && nonce !== ""
    ? `${reportMarker(reportId)} nonce: ${nonce}`
    : reportMarker(reportId);
  return `${marker}\n${text}`;
}

/** Plain text of one transcript message content: a string or its text parts. */
function transcriptContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const row = part as { type?: unknown; text?: unknown };
    if (row.type === "text" && typeof row.text === "string") out += row.text;
  }
  return out;
}

/** Markers in one tool message: nonce-bearing marker lines, plus legacy bare markers at a block start. */
function markersInToolText(text: string): Array<{ reportId: string; nonce?: string }> {
  const found: Array<{ reportId: string; nonce?: string }> = [];
  const seen = new Set<string>();
  const add = (reportId: string, nonce: string | undefined): void => {
    if (seen.has(reportId)) return;
    seen.add(reportId);
    found.push(nonce === undefined ? { reportId } : { reportId, nonce });
  };
  // A nonce marker always sits on the same line as its report id; report text alone cannot know it.
  const withNonce = /reportId:\s*(rep_[0-9a-f]{12})[^\n]*?\bnonce:\s*([0-9a-f]{1,128})\b/gi;
  for (let match = withNonce.exec(text); match !== null; match = withNonce.exec(text)) {
    add(match[1], match[2]);
  }
  // Legacy notices written before nonces start with a bare marker line; body text quoting a
  // report id mid-line is not a notice marker.
  const bare = /^reportId:\s*(rep_[0-9a-f]{12})[ \t]*$/gm;
  for (let match = bare.exec(text); match !== null; match = bare.exec(text)) {
    const before = text.slice(0, match.index);
    if (match.index === 0 || /\n[ \t]*\n$/.test(before)) add(match[1], undefined);
  }
  return found;
}

/**
 * Report markers carried by the tool messages of a stored transcript. Only `role: "tool"`
 * messages are read, and a marker is trusted only with its nonce (or as a legacy bare marker at a
 * block start, which the caller accepts only for records written before nonces existed). A plain
 * chat message or a report body quoting `reportId: rep_...` never yields a marker.
 */
export function extractReportMarkersFromTranscript(
  transcriptJson: string,
): Array<{ reportId: string; nonce?: string }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(transcriptJson) as unknown;
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const found: Array<{ reportId: string; nonce?: string }> = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const message = item as { role?: unknown; content?: unknown };
    if (message.role !== "tool") continue;
    for (const marker of markersInToolText(transcriptContentText(message.content))) {
      const key = `${marker.reportId}\u0000${marker.nonce ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push(marker);
    }
  }
  return found;
}

/** Report ids carried by trusted tool-message markers in a stored transcript. */
export function adoptedReportIdsFromTranscript(transcriptJson: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const marker of extractReportMarkersFromTranscript(transcriptJson)) {
    if (seen.has(marker.reportId)) continue;
    seen.add(marker.reportId);
    ids.push(marker.reportId);
  }
  return ids;
}

/**
 * The stable identity of one report. A run's own runId wins; a callback without one (older
 * callers, external registrations) falls back to the agent id plus the report body, so a repeated
 * delivery of the same callback always hashes to the same id.
 */
export function reportIdFor(input: Pick<SubagentReportInput, "agentId" | "runId" | "text">): string {
  const runId = typeof input.runId === "string" ? input.runId.trim() : "";
  const seed = runId
    ? `run:${input.agentId}\u0000${runId}`
    : `agent:${input.agentId}\u0000${input.text}`;
  return `rep_${crypto.createHash("sha256").update(seed).digest("hex").slice(0, 12)}`;
}

/** Report ids mentioned by a journal line or transcript content, by the `reportId: rep_...` marker. */
export function reportIdsInText(text: string): string[] {
  const found = new Set<string>();
  const marker = /(?:reportId|report_id)"?\s*[:=]\s*"?(rep_[0-9a-f]{12})/gi;
  for (let match = marker.exec(text); match !== null; match = marker.exec(text)) {
    found.add(match[1]);
  }
  return [...found];
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function textOf(value: unknown, limit: number): string {
  return typeof value === "string" ? value.slice(0, limit) : "";
}

function plainFile(file: string, limit: number): { size: number } | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > limit) return null;
  return { size: stat.size };
}

/** Write one file atomically beside itself: a temporary name then a rename. */
function atomicWrite(folder: string, file: string, content: string): boolean {
  const temp = path.join(folder, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  try {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(temp, content, "utf8");
    fs.renameSync(temp, file);
    return true;
  } catch {
    try { fs.unlinkSync(temp); } catch { /* the write never landed */ }
    return false;
  }
}

function recordOf(raw: unknown, reportId: string): SubagentReportRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (row.reportId !== undefined && row.reportId !== reportId) return null;
  if (row.version !== undefined && row.version !== 1) return null;
  const agentId = typeof row.agentId === "string" && row.agentId !== "" ? row.agentId.slice(0, 64) : null;
  const status = typeof row.status === "string" && row.status !== "" ? row.status.slice(0, 32) : null;
  if (agentId === null || status === null) return null;
  const textFile = typeof row.textFile === "string" && row.textFile === `${reportId}.md`
    ? row.textFile
    : `${reportId}.md`;
  const textBytes = finite(row.textBytes) && row.textBytes >= 0 ? Math.floor(row.textBytes) : 0;
  const createdAt = finite(row.createdAt) && row.createdAt >= 0 ? row.createdAt : 0;
  const consumedAt = finite(row.consumedAt) && row.consumedAt >= 0 ? row.consumedAt : null;
  const pending = row.pending === undefined ? consumedAt === null : row.pending === true;
  const runId = typeof row.runId === "string" && row.runId !== "" ? row.runId.slice(0, 64) : undefined;
  const nonce = typeof row.nonce === "string" && NONCE_RE.test(row.nonce) ? row.nonce : undefined;
  const acceptance = typeof row.acceptance === "string"
    && (ACCEPTANCE_VALUES as readonly string[]).includes(row.acceptance)
    ? row.acceptance as SubagentReportAcceptance
    : undefined;
  const taskKey = typeof row.taskKey === "string" && row.taskKey !== ""
    ? row.taskKey.slice(0, TASK_KEY_LIMIT)
    : undefined;
  const revision = finite(row.revision) && row.revision >= 0 ? Math.floor(row.revision) : undefined;
  const acceptanceNote = typeof row.acceptanceNote === "string" && row.acceptanceNote !== ""
    ? row.acceptanceNote.slice(0, ACCEPTANCE_NOTE_LIMIT)
    : undefined;
  return {
    version: 1,
    reportId,
    agentId,
    ...(runId !== undefined ? { runId } : {}),
    status,
    textFile,
    textBytes,
    createdAt,
    pending: pending && consumedAt === null,
    consumedAt,
    ...(nonce !== undefined ? { nonce } : {}),
    ...(acceptance !== undefined ? { acceptance } : {}),
    ...(taskKey !== undefined ? { taskKey } : {}),
    ...(revision !== undefined ? { revision } : {}),
    ...(acceptanceNote !== undefined ? { acceptanceNote } : {}),
  };
}

/** Remove a regular file without ever following a symlink; missing files are ignored. */
function unlinkPlainFile(file: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return;
  try { fs.unlinkSync(file); } catch { /* best effort; the index record stays the source of truth */ }
}

/**
 * The report files for one session folder (`<sessionDir>/log/subagent-reports`). Paths are built
 * from a validated report id only; the record's `textFile` is metadata, never followed.
 */
export class SubagentReportStore {
  readonly folder: string;
  private readonly inboxFile: string;

  constructor(folder: string) {
    this.folder = folder;
    this.inboxFile = path.join(folder, "inbox.json");
  }

  recordPath(reportId: string): string {
    return path.join(this.folder, `${reportId}.json`);
  }

  textPath(reportId: string): string {
    return path.join(this.folder, `${reportId}.md`);
  }

  readRecord(reportId: string): SubagentReportRecord | null {
    if (!REPORT_ID_RE.test(reportId)) return null;
    const file = this.recordPath(reportId);
    if (!plainFile(file, REPORT_RECORD_LIMIT)) return null;
    try {
      return recordOf(JSON.parse(fs.readFileSync(file, "utf8")) as unknown, reportId);
    } catch {
      return null;
    }
  }

  readReport(reportId: string): SubagentReportStored | null {
    const record = this.readRecord(reportId);
    if (!record) return null;
    const file = this.textPath(reportId);
    if (!plainFile(file, REPORT_TEXT_LIMIT)) return null;
    try {
      return { record, text: fs.readFileSync(file, "utf8") };
    } catch {
      return null;
    }
  }

  /** Every readable report record, oldest first. A missing folder is an empty list. */
  listRecords(): SubagentReportRecord[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.folder);
    } catch {
      return [];
    }
    // Filter to index names before applying the folder limit: other files (inbox, temp writes)
    // must not push real report indexes out of the scan.
    const indexNames = names.filter((name) => REPORT_INDEX_RE.test(name)).slice(0, REPORT_FOLDER_LIMIT);
    const records: SubagentReportRecord[] = [];
    for (const name of indexNames) {
      const match = REPORT_INDEX_RE.exec(name);
      if (!match) continue;
      const record = this.readRecord(match[1]);
      if (record) records.push(record);
    }
    return records.sort((a, b) => a.createdAt - b.createdAt || a.reportId.localeCompare(b.reportId));
  }

  /** The report body path for a validated report id, or null when the id is malformed. */
  private bodyOf(reportId: string): string | null {
    const file = this.textPath(reportId);
    if (!plainFile(file, REPORT_TEXT_LIMIT)) return null;
    try {
      return fs.readFileSync(file, "utf8");
    } catch {
      return null;
    }
  }

  private buildRecord(
    input: SubagentReportInput & { reportId: string; createdAt?: number; taskKey?: string; revision?: number },
    body: string,
  ): SubagentReportRecord {
    return {
      version: 1,
      reportId: input.reportId,
      agentId: textOf(input.agentId, 64) || "unknown",
      ...(typeof input.runId === "string" && input.runId !== "" ? { runId: textOf(input.runId, 64) } : {}),
      status: textOf(input.status, 32) || "done",
      textFile: `${input.reportId}.md`,
      textBytes: Buffer.byteLength(body, "utf8"),
      createdAt: input.createdAt ?? Date.now(),
      pending: true,
      consumedAt: null,
      nonce: crypto.randomBytes(6).toString("hex"),
      ...(typeof input.taskKey === "string" && input.taskKey !== ""
        ? { taskKey: input.taskKey.slice(0, TASK_KEY_LIMIT) }
        : {}),
      ...(finite(input.revision) && input.revision >= 0 ? { revision: Math.floor(input.revision) } : {}),
    };
  }

  /**
   * Write the body first, then commit the index record atomically. An existing record is left as
   * it stands, so a retried callback cannot replace a report that already arrived.
   */
  saveReport(
    input: SubagentReportInput & { reportId: string; createdAt?: number; taskKey?: string; revision?: number },
  ): { record: SubagentReportRecord; created: boolean } | null {
    if (!REPORT_ID_RE.test(input.reportId)) return null;
    const existing = this.readRecord(input.reportId);
    if (existing) return { record: existing, created: false };
    const body = typeof input.text === "string" ? input.text : "";
    if (!atomicWrite(this.folder, this.textPath(input.reportId), body)) return null;
    const record = this.buildRecord(input, body);
    if (!atomicWrite(this.folder, this.recordPath(input.reportId), JSON.stringify(record) + "\n")) return null;
    return { record, created: true };
  }

  /**
   * Create a report or refresh an existing report's body in place. A refresh keeps the report id,
   * nonce, createdAt and consumed state so the same task's newer content replaces older content
   * without looking like a new report to the parent.
   */
  upsertReport(
    input: SubagentReportInput & { reportId: string; taskKey?: string; revision?: number },
  ): SubagentReportRecord | null {
    if (!REPORT_ID_RE.test(input.reportId)) return null;
    const body = typeof input.text === "string" ? input.text : "";
    const existing = this.readRecord(input.reportId);
    if (!existing) {
      const created = this.saveReport({ ...input, text: body });
      return created ? created.record : null;
    }
    const currentBody = this.bodyOf(input.reportId);
    const textChanged = currentBody !== body;
    if (textChanged && !atomicWrite(this.folder, this.textPath(input.reportId), body)) return null;
    const updated: SubagentReportRecord = {
      ...existing,
      ...(typeof input.agentId === "string" && input.agentId !== ""
        ? { agentId: textOf(input.agentId, 64) }
        : {}),
      ...(typeof input.runId === "string" && input.runId !== ""
        ? { runId: textOf(input.runId, 64) }
        : {}),
      ...(typeof input.status === "string" && input.status !== ""
        ? { status: textOf(input.status, 32) }
        : {}),
      ...(textChanged ? { textBytes: Buffer.byteLength(body, "utf8") } : {}),
      ...(typeof input.taskKey === "string" && input.taskKey !== ""
        ? { taskKey: input.taskKey.slice(0, TASK_KEY_LIMIT) }
        : {}),
      ...(finite(input.revision) && input.revision >= 0 ? { revision: Math.floor(input.revision) } : {}),
    };
    if (!textChanged && JSON.stringify(updated) === JSON.stringify(existing)) return existing;
    if (!atomicWrite(this.folder, this.recordPath(input.reportId), JSON.stringify(updated) + "\n")) return null;
    return updated;
  }

  /** Record the parent's acceptance verdict for one report, updating the index record atomically. */
  setAcceptance(
    reportId: string,
    verdict: SubagentReportAcceptance,
    note?: string,
  ): SubagentReportRecord | null {
    if (!REPORT_ID_RE.test(reportId)) return null;
    if (!ACCEPTANCE_VALUES.includes(verdict)) return null;
    const record = this.readRecord(reportId);
    if (!record) return null;
    const { acceptanceNote: _previousNote, ...rest } = record;
    const updated: SubagentReportRecord = {
      ...rest,
      acceptance: verdict,
      ...(typeof note === "string" && note !== ""
        ? { acceptanceNote: note.slice(0, ACCEPTANCE_NOTE_LIMIT) }
        : {}),
    };
    if (!atomicWrite(this.folder, this.recordPath(reportId), JSON.stringify(updated) + "\n")) return null;
    return updated;
  }

  /** The newest readable report for one agent, or null when the agent has none. */
  latestForAgent(agentId: string): SubagentReportStored | null {
    if (typeof agentId !== "string" || agentId === "") return null;
    const records = this.listRecords().filter((record) => record.agentId === agentId);
    for (let index = records.length - 1; index >= 0; index -= 1) {
      const stored = this.readReport(records[index].reportId);
      if (stored) return stored;
    }
    return null;
  }

  /** Read one report by id; equivalent to `readReport`. */
  findByReportId(reportId: string): SubagentReportStored | null {
    return this.readReport(reportId);
  }

  /**
   * Delete every report owned by the given agents, then drop their ids from the pending inbox and
   * write it back. Only regular files inside this store are removed: symlinks are never followed
   * and unrelated files are left alone. Returns the remaining pending inbox ids.
   */
  removeForAgents(agentIds: ReadonlySet<string>): string[] {
    const removed = new Set<string>();
    if (agentIds && typeof agentIds.has === "function") {
      for (const record of this.listRecords()) {
        if (!agentIds.has(record.agentId)) continue;
        removed.add(record.reportId);
        unlinkPlainFile(this.textPath(record.reportId));
        unlinkPlainFile(this.recordPath(record.reportId));
      }
    }
    const inbox = this.readInbox();
    const remaining = inbox.filter((reportId) => !removed.has(reportId));
    if (remaining.length !== inbox.length) this.writeInbox(remaining);
    return remaining;
  }

  /** Mark one report adopted by the parent. Returns the updated record, or null when none exists. */
  markConsumed(reportId: string, at = Date.now()): SubagentReportRecord | null {
    const record = this.readRecord(reportId);
    if (!record) return null;
    if (!record.pending && record.consumedAt !== null) return record;
    const updated: SubagentReportRecord = { ...record, pending: false, consumedAt: at };
    if (!atomicWrite(this.folder, this.recordPath(reportId), JSON.stringify(updated) + "\n")) return null;
    return updated;
  }

  readInbox(): string[] {
    if (!plainFile(this.inboxFile, REPORT_RECORD_LIMIT)) return [];
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.inboxFile, "utf8")) as unknown;
    } catch {
      return [];
    }
    const rows = Array.isArray(raw)
      ? raw
      : raw && typeof raw === "object" && Array.isArray((raw as { pending?: unknown }).pending)
        ? (raw as { pending: unknown[] }).pending
        : [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const entry of rows) {
      if (typeof entry !== "string" || !REPORT_ID_RE.test(entry) || seen.has(entry)) continue;
      seen.add(entry);
      out.push(entry);
    }
    return out;
  }

  writeInbox(ids: readonly string[]): boolean {
    const seen = new Set<string>();
    const pending: string[] = [];
    for (const id of ids) {
      if (typeof id !== "string" || !REPORT_ID_RE.test(id) || seen.has(id)) continue;
      seen.add(id);
      pending.push(id);
    }
    return atomicWrite(this.folder, this.inboxFile, JSON.stringify({ version: 1, pending }) + "\n");
  }
}
