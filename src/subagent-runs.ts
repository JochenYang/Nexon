import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { truncateMiddle } from "./bash.js";
import { sanitizeText, sanitizeUrl } from "./trace.js";

/**
 * Registrations and traces written by a one-off sub-agent run. A sub-agent cannot report its state
 * through the parent's process, so it leaves files in a folder the parent names: `<id>.json` (the
 * registration), `<id>.jsonl` (each event it received) and `<id>.stop` (the parent's request that
 * it end, which only the run itself acts on). Both sides' files are read by the other process
 * while they are being written, and by the page afterwards, so every read here is total: broken
 * JSON, a half-written line, a link standing in for a file and a field out of range are skipped or
 * bounded, never thrown. A registration is a file a command can write, so nothing in it is ever
 * taken as authority over a process.
 */

export const SUBAGENT_ID = /^[0-9a-f]{12}$/;

/** The most characters of one tool output a trace page event carries; the rest is fetched by line. */
export const TRACE_OUTPUT_LIMIT = 6_000;
/**
 * The most events one read of a trace hands over. A run with hundreds of steps is read in parts,
 * each as long as the one before was full, so the first look at a long record is not one answer
 * holding all of it.
 */
export const TRACE_READ_LIMIT = 300;
/** The most characters of one line handed back whole by `line`. */
export const TRACE_LINE_LIMIT = 1_000_000;
/**
 * The most names in the folder that are looked at on one read. A conversation has a handful of
 * runs; a folder with more names than this has been filled by something else, and is not walked
 * to its end once a second.
 */
export const RUN_FOLDER_LIMIT = 2_000;
/**
 * The most a registration may weigh to be read at all. Its fields are bounded far below this, so
 * only something that is not a registration is left out: a file made large to be read once a
 * second.
 */
export const RUN_FILE_LIMIT = 256 * 1024;
/**
 * The most a trace may weigh to be read. A run's own record stays well under it (every call's
 * output is cut before it is written); past it the work is no longer shown and the registration
 * alone says how the run stands.
 */
export const TRACE_FILE_LIMIT = 64 * 1024 * 1024;
/**
 * The events of a run that are written to its trace: the ones the page draws. Everything else a
 * run reports — how a call ended, what the provider streamed, a fold's own calls — is neither
 * shown nor written down.
 */
export const TRACED_EVENTS: ReadonlySet<string> = new Set([
  "model_start", "text", "reasoning", "model_call", "tool_start", "tool_output", "tool_end", "todo",
  "context_edit", "compaction", "compaction_start", "compaction_skipped", "compaction_failed",
  "stall_warning", "stall_stop",
]);

export type SubagentStatus = "running" | "done" | "failed" | "interrupted" | "stopped";

export interface SubagentRun {
  id: string;
  /** The execution this record describes; a continuation of the same agentId has a new runId. */
  runId?: string;
  /** The host process that started the run; absent on records written before run identity existed. */
  hostId?: string;
  name: string;
  description: string;
  parent: string | null;
  pid: number | null;
  /** The tools this run actually holds, as its role ceiling assembled them. */
  tools?: string[];
  startedAt: number;
  status: SubagentStatus;
  endedAt: number | null;
  durationMs: number | null;
  toolCalls: number | null;
  modelCalls: number | null;
}

/** What the page needs to list a run: the registration without the process number. */
export interface SubagentSummary {
  id: string;
  runId?: string;
  name: string;
  description: string;
  tools?: string[];
  parent: string | null;
  startedAt: number;
  status: SubagentStatus;
  endedAt: number | null;
  durationMs: number | null;
  toolCalls: number | null;
  modelCalls: number | null;
}

/** One parsed line of a trace, with its 1-based line number in the file. */
export interface TraceRecord {
  k: string;
  d: unknown;
  at?: number;
  line: number;
}

export interface TraceRead {
  records: TraceRecord[];
  /** The last line this read got past: the next read starts after it. */
  cursor: number;
  /** The read stopped because it was full, so the record may hold more. */
  more: boolean;
}

const STATUSES = new Set<SubagentStatus>(["running", "done", "failed", "interrupted", "stopped"]);

export function runPath(folder: string, id: string): string {
  return path.join(folder, `${id}.json`);
}

export function tracePath(folder: string, id: string): string {
  return path.join(folder, `${id}.jsonl`);
}

export function newSubagentId(): string {
  return crypto.randomBytes(6).toString("hex");
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function count(value: unknown): number | null {
  if (!finite(value) || value < 0) return null;
  return Math.min(Math.floor(value), 1_000_000_000);
}

function seconds(value: unknown): number | null {
  return finite(value) && value >= 0 && value <= 1e11 ? value : null;
}

function boundedText(value: unknown, limit: number): string {
  if (typeof value !== "string") return "";
  return value.slice(0, limit);
}

function parentOf(value: unknown): string | null {
  return typeof value === "string" && SUBAGENT_ID.test(value) ? value : null;
}

function runOf(raw: unknown, id: string): SubagentRun | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  // The file name is the identity: a row whose own id disagrees with it belongs to neither.
  if (row.id !== undefined && row.id !== id) return null;
  const startedAt = seconds(row.startedAt);
  const status = typeof row.status === "string" && STATUSES.has(row.status as SubagentStatus)
    ? row.status as SubagentStatus : null;
  if (startedAt === null || status === null) return null;
  const pid = finite(row.pid) && Number.isInteger(row.pid) && row.pid > 0 ? row.pid : null;
  const tools = Array.isArray(row.tools)
    ? row.tools.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "").slice(0, 64)
    : undefined;
  const runId = typeof row.runId === "string" && /^run_[0-9a-f]{8,32}$/.test(row.runId) ? row.runId : undefined;
  const hostId = typeof row.hostId === "string" && /^[0-9a-f]{8,32}$/.test(row.hostId) ? row.hostId : undefined;
  return {
    id,
    ...(runId !== undefined ? { runId } : {}),
    ...(hostId !== undefined ? { hostId } : {}),
    name: boundedText(row.name, 120),
    description: boundedText(row.description, 200),
    ...(tools && tools.length > 0 ? { tools } : {}),
    parent: parentOf(row.parent),
    pid,
    startedAt,
    status,
    endedAt: seconds(row.endedAt),
    durationMs: count(row.durationMs),
    toolCalls: count(row.toolCalls),
    modelCalls: count(row.modelCalls),
  };
}

export function summaryOf(run: SubagentRun): SubagentSummary {
  return {
    id: run.id,
    ...(run.runId !== undefined ? { runId: run.runId } : {}),
    name: run.name, description: run.description,
    ...(run.tools && run.tools.length > 0 ? { tools: [...run.tools] } : {}),
    parent: run.parent,
    startedAt: run.startedAt, status: run.status, endedAt: run.endedAt,
    durationMs: run.durationMs, toolCalls: run.toolCalls, modelCalls: run.modelCalls,
  };
}

/** Every readable registration in the folder, oldest first. A missing folder is an empty list. */
export function readRuns(folder: string): SubagentRun[] {
  let names: string[];
  try {
    names = fs.readdirSync(folder);
  } catch {
    return [];
  }
  const runs: SubagentRun[] = [];
  // A folder holding more names than any conversation could have runs is not read to the end:
  // nothing past that number is looked for.
  for (const name of names.slice(0, RUN_FOLDER_LIMIT)) {
    const match = /^([0-9a-f]{12})\.json$/.exec(name);
    if (!match) continue;
    const file = path.join(folder, name);
    // A link, or a file past the limit, is not a registration: it is not opened at all.
    if (!plainFile(file, RUN_FILE_LIMIT)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
      const run = runOf(raw, match[1]);
      if (run) runs.push(run);
    } catch {
      // A half-written registration (it is written to a temporary name and renamed, but a disk can
      // still fail) is not a run.
    }
  }
  return runs.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
}

/** Write one registration atomically. Returns false when the folder refuses it. */
export function writeRun(folder: string, run: SubagentRun): boolean {
  if (!SUBAGENT_ID.test(run.id)) return false;
  const file = runPath(folder, run.id);
  const temp = path.join(folder, `.${run.id}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(run) + "\n", "utf8");
    fs.renameSync(temp, file);
    return true;
  } catch {
    try { fs.unlinkSync(temp); } catch { /* the write never landed */ }
    return false;
  }
}

/** Append one trace line. A write that fails is not the run's failure; the trace is best effort. */
export function appendTraceLine(file: string, k: string, d: unknown, at: number): boolean {
  let line: string;
  try {
    line = JSON.stringify({ k, d, at }) + "\n";
  } catch {
    return false;
  }
  try {
    fs.appendFileSync(file, line, "utf8");
    return true;
  } catch {
    return false;
  }
}

function atOf(record: TraceRecord): number | undefined {
  return finite(record.at) ? record.at : undefined;
}

function num(value: unknown, fallback = 0): number {
  return finite(value) ? value : fallback;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * The external pages a sub-agent's call read: only plain http(s) links count, each sanitized the
 * way the conversation's own tool events are (credentials stripped, bounded and de-duplicated).
 * A local file is working material, never a source, so entries without a link (or with a path)
 * are dropped here too.
 */
function traceSources(raw: unknown): Array<{ title: string; url: string }> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Array<{ title: string; url: string }> = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= 20) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as { title?: unknown; url?: unknown };
    if (typeof row.title !== "string" || typeof row.url !== "string") continue;
    const url = sanitizeUrl(row.url);
    if (!/^https?:\/\//i.test(url) || url.length > 2048 || seen.has(url)) continue;
    seen.add(url);
    out.push({ title: sanitizeText(row.title, 200) || url, url });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Which call a tool event belongs to, when the run recorded one. Without it the page pairs an end
 * with the last row it finds, which is the wrong row as soon as a run has parallel calls going.
 */
function callIdOf(d: Record<string, unknown>): { callId?: string } {
  return typeof d.callId === "string" && d.callId !== "" ? { callId: d.callId } : {};
}

/**
 * Read the trace as it stands. `after` skips complete lines already read; `line` picks one whole
 * line; `limit` is the most events one read converts, so a long record is handed over in parts. A
 * last line without its newline is still being written and is not read until it is complete.
 *
 * The file is read whole on every call; only the lines after `after` are taken apart. A record
 * that grows very long is therefore re-read often — while a run is going, about once a second.
 */
export function readTrace(file: string, opts: { after?: number; line?: number; limit?: number } = {}): TraceRead {
  let raw: string;
  // Past the limit, or behind a link, a trace is not read: the registration alone says how the run
  // stands, and the page shows none of the work.
  if (!plainFile(file, TRACE_FILE_LIMIT)) {
    return { records: [], cursor: Math.max(0, Math.floor(opts.after ?? 0)), more: false };
  }
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return { records: [], cursor: Math.max(0, Math.floor(opts.after ?? 0)), more: false };
  }
  // The last line is complete only when its newline is there; a partial tail is left for the next
  // read, and the cursor stays on the last line that really was complete.
  const cut = raw.endsWith("\n") ? raw.length - 1 : raw.lastIndexOf("\n");
  const complete = cut < 0 ? "" : raw.slice(0, cut);
  const lines = complete === "" ? [] : complete.split("\n");
  const wanted = opts.line !== undefined ? Math.max(1, Math.floor(opts.line)) : null;
  // Only the lines not read before are taken apart.
  const first = wanted !== null ? wanted - 1
    : Math.max(0, Math.min(lines.length, Math.floor(opts.after ?? 0)));
  const limit = wanted !== null ? 1
    : opts.limit !== undefined && Number.isFinite(opts.limit) ? Math.max(1, Math.floor(opts.limit)) : Infinity;
  const records: TraceRecord[] = [];
  for (let index = first; index < lines.length && records.length < limit; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const row = parsed as Record<string, unknown>;
    if (typeof row.k !== "string") continue;
    records.push({ k: row.k, d: row.d, at: finite(row.at) ? row.at : undefined, line: index + 1 });
  }
  // Where the next read starts: past the last event handed over, or where this one started when it
  // found none. A line that holds nothing readable is thereby passed over rather than read forever.
  const cursor = records.length > 0 ? records[records.length - 1].line : Math.max(first, wanted ?? 0);
  // A full part may have more behind it; blank lines there hold nothing and do not count as more.
  const more = records.length >= limit && lines.slice(cursor).some((line) => line.trim() !== "");
  return { records, cursor, more };
}

/**
 * The page events the controller would have emitted for the same agent events. It is a pure
 * function of the record: the live controller is not involved, so a trace can be read while the
 * run writes it and after the service restarted. `stream`, `done` and similar events have no card
 * and are dropped. `line` on every event is where its whole form can be fetched.
 *
 * It is a second mapping beside the controller's `onAgentEvent`, and the two can drift: the
 * fields are kept the same by hand. One difference is meant: a `model_call` here counts the
 * run's calls from one, where the controller numbers a conversation's turns, and the page draws
 * nothing from that number.
 */
export function traceToUiEvents(records: TraceRecord[], opts: { truncate?: boolean } = {}): Array<Record<string, unknown>> {
  const truncate = opts.truncate !== false;
  // Asked for by line, a field comes whole up to the same cap as a tool's output: one line is not
  // an answer of any size, whichever field holds the text.
  const clip = (value: string): string => (truncate || value.length <= TRACE_LINE_LIMIT ? value : truncateMiddle(value, TRACE_LINE_LIMIT).text);
  const out: Array<Record<string, unknown>> = [];
  let modelCalls = 0;
  let waitedAt: number | undefined;
  for (const record of records) {
    const d = object(record.d);
    const at = atOf(record);
    const withAt = at === undefined ? {} : { at };
    switch (record.k) {
      case "task":
        out.push({ type: "user", text: clip(str(d.text)), line: record.line, ...withAt });
        break;
      case "model_start":
        waitedAt = at;
        out.push({ type: "thinking", line: record.line, at: at ?? 0 });
        break;
      case "text":
        out.push({ type: "text", delta: clip(str(d.delta)), line: record.line, ...withAt });
        break;
      case "reasoning":
        out.push({ type: "reasoning_delta", delta: clip(str(d.delta)), line: record.line, at: waitedAt ?? at ?? 0 });
        break;
      case "model_call": {
        modelCalls += 1;
        out.push({
          type: "model_call", turn: modelCalls, at: at ?? 0, usage: d.usage ?? null,
          durationMs: num(d.durationMs), toolCalls: num(d.toolCalls),
          prefix: typeof d.prefix === "string" ? d.prefix : "first",
          prefixDiff: typeof d.prefixDiff === "string" ? d.prefixDiff : null,
          answerStartMs: finite(d.answerStartMs) ? d.answerStartMs : null,
          answerEndMs: finite(d.answerEndMs) ? d.answerEndMs : null,
          answerChars: num(d.answerChars), thinkingChars: num(d.thinkingChars),
          answerPieces: num(d.answerPieces),
          firstContentMs: finite(d.firstContentMs) ? d.firstContentMs : null,
          line: record.line,
        });
        break;
      }
      case "tool_start":
        out.push({ type: "tool_start", name: str(d.name) || "bash", args: d.args ?? {}, ...callIdOf(d), line: record.line, ...withAt });
        break;
      case "tool_output":
        out.push({ type: "tool_output", delta: clip(str(d.delta)), ...callIdOf(d), line: record.line, ...withAt });
        break;
      case "tool_end": {
        const whole = str(d.output);
        // In a listing the output is cut to what a row can hold; asked for by line it comes
        // whole, up to a cap that keeps one line from being an answer of any size.
        const cap = truncate ? TRACE_OUTPUT_LIMIT : TRACE_LINE_LIMIT;
        const cut = whole.length > cap;
        const sources = traceSources(d.sources);
        out.push({
          type: "tool_end", name: str(d.name) || "bash", args: d.args ?? {}, ...callIdOf(d),
          // Cut in the middle, as the conversation cuts a call's output: what a command said last —
          // an error, a summary — is what is most often being looked for.
          output: cut ? truncateMiddle(whole, cap).text : whole,
          ...(cut ? { truncated: true } : {}),
          ok: d.ok !== false, status: str(d.status), ...(sources ? { sources } : {}),
          line: record.line, ...withAt,
        });
        break;
      }
      case "todo":
        out.push({ type: "todo", todos: Array.isArray(d.todos) ? d.todos : [], line: record.line });
        break;
      case "context_edit":
        out.push({ type: "context_edit", you: false, tokens: num(d.tokens), line: record.line });
        break;
      case "compaction": {
        const event: Record<string, unknown> = {
          type: "compaction", removed: num(d.removed), summary: clip(str(d.summary)),
          restored: num(d.restored), at: at ?? 0, line: record.line,
        };
        if (d.automatic === true) {
          event.automatic = true;
          if (finite(d.usage)) event.usage = d.usage;
          if (finite(d.window)) event.window = d.window;
        }
        out.push(event);
        break;
      }
      case "compaction_start":
      case "compaction_skipped":
      case "compaction_failed": {
        const event: Record<string, unknown> = {
          type: record.k, automatic: d.automatic === true, at: at ?? 0, line: record.line,
        };
        if (finite(d.usage)) event.usage = d.usage;
        if (finite(d.window)) event.window = d.window;
        if (typeof d.error === "string") event.error = d.error.slice(0, 300);
        out.push(event);
        break;
      }
      case "stall_warning":
      case "stall_stop":
        out.push({ type: record.k, streak: num(d.streak), at: at ?? 0, line: record.line });
        break;
      default:
        break;
    }
  }
  return out;
}

/** Whether a process number is still living. A refused probe (EPERM) still means it exists. */
export function alive(pid: number | null): boolean {
  if (pid === null || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Where the parent's request that a run end is written; the run looks for it beside its registration. */
export function stopPath(folder: string, id: string): string {
  return path.join(folder, `${id}.stop`);
}

/**
 * Ask a run to end. The request is a file the run itself finds and acts on: it ends the way a
 * stopped turn does, with the commands it is running and its own record. Nothing here ends a
 * process, and nothing here takes a process number from a registration: a registration is a file
 * a command can write, so a forged one can ask for a stop that nobody acts on, and no more. Until
 * 2026-12-13 the parent ended the run itself by the number in its registration, which a command
 * could point at any process on the machine.
 */
export function requestStop(folder: string, id: string): boolean {
  if (!SUBAGENT_ID.test(id)) return false;
  const file = stopPath(folder, id);
  try {
    fs.mkdirSync(folder, { recursive: true });
    // Whatever stands at that name goes first — a request left over, or a link put there so that
    // this write would land somewhere else. A link is taken away as a link and never followed; a
    // folder of that name stays, and then the request is not made.
    try { fs.unlinkSync(file); } catch { /* nothing there, or a folder that is not moved */ }
    // Made as a new file and nothing else, so nothing can step in between.
    fs.writeFileSync(file, `${Date.now()}\n`, { encoding: "utf8", flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether a file may be read for what it is named: a plain file this process did not have to
 * follow a link to reach, and no larger than `limit`. A link in the folder could name anything, and
 * a file made large is read once a second.
 */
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
