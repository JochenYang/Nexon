/**
 * Coordinator tasks: independent conversations the assistant dispatches work to.
 *
 * Records live in `<NEXON_HOME>/tasks.json` as a versioned store. A task owns one session; the
 * session runs in the task's project (or a managed worktree) with its own permission gate, and
 * when a round ends the task reports back into the assistant conversation as a framed message so
 * the assistant can check the completion criteria and record a summary.
 *
 * Only tasks whose turn is actually running count toward the global execution slots (default 20,
 * setting `task_slots`). Tasks waiting for approval or an answer, failed, stopped, done awaiting
 * review and cancelled ones occupy no slot; extra tasks wait in dispatch order.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  canonicalPath, checkWorkdirPath, isScratch, isTrusted, loadSettings, nexonHome,
  type SessionRecord, type SessionStore,
} from "./session.js";
import { withFileLock } from "./file-lock.js";
import { workdirOverlapsHome } from "./unattended.js";
import { resolvesToCredential } from "./policy.js";
import { getProvider } from "./providers/store.js";
import { readVersionedJson, writeVersionedJson, type StorageSchema } from "./storage-format.js";
import { addSpaceArtifact, addSpaceSession, getSpace, listSpaceArtifacts, WorklineError } from "./workline.js";
import type { SessionController } from "./controller.js";

export const DEFAULT_TASK_SLOTS = 20;
const TASK_STORE_VERSION = 1;
const TASK_ID = /^task_[a-f0-9]{16}$/;
const TITLE_MAX = 200;
const BRIEF_MAX = 20_000;
const USER_WORDS_MAX = 8_000;
const DONE_WHEN_MAX = 4_000;
const MESSAGE_MAX = 50_000;
const REPLY_MAX = 16_000;
const ATTACHMENT_MAX = 20;
const PATH_LIST_MAX = 50;
const PATH_MAX = 1_000;

export type CoordinatorTaskStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "waiting_answer"
  | "done"
  | "failed"
  | "stopped"
  | "cancelled";

export interface TaskPathRow {
  path: string;
  note?: string;
}

export interface TaskSummaryRecord {
  conclusion: string;
  accepted: boolean;
  deliverables: TaskPathRow[];
  evidence: TaskPathRow[];
  at: number;
}

export interface TaskReportRecord {
  at: number;
  status: string;
  text: string;
}

export interface CoordinatorTask {
  id: string;
  title: string;
  brief: string;
  user_words: string;
  done_when: string;
  project: string;
  space_id: string | null;
  attachments: string[];
  worktree: boolean;
  session_id: string | null;
  cwd: string;
  /** The model and provider profile pinned to the task session; absent follows the new-session default. */
  model?: string;
  provider_id?: string | null;
  status: CoordinatorTaskStatus;
  closed: boolean;
  stop_reason: string | null;
  created_at: number;
  updated_at: number;
  queued_at: number;
  started_at: number | null;
  ended_at: number | null;
  round: number;
  last_reply: string;
  report: TaskReportRecord | null;
  summary: TaskSummaryRecord | null;
  pending_messages: string[];
}

export interface TaskStoreData {
  version: number;
  tasks: CoordinatorTask[];
}

export class TaskError extends Error {
  readonly status: number;
  readonly code: string;
  readonly extra: Record<string, unknown>;

  constructor(status: number, message: string, code = "task-invalid", extra: Record<string, unknown> = {}) {
    super(message);
    this.name = "TaskError";
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export interface TaskServiceDeps {
  home: string;
  store: SessionStore;
  createSession(cwd: string | null, opts?: { worktree?: boolean; sourceBranch?: string }): { id: string; cwd: string; worktree?: boolean; worktree_branch?: string };
  getRecord(id: string): SessionRecord | null;
  patchSession(id: string, changes: Partial<SessionRecord>): SessionRecord | null;
  deleteSession?(id: string): unknown;
  controller(id: string): SessionController | null;
  assistant(): { id: string };
}

export interface TaskServiceOptions {
  /** Override the global execution slots (tests); absent reads the `task_slots` setting. */
  slots?: number;
  now?: () => number;
  /** Turn-settlement poll timings (tests override for speed). */
  settlePoll?: { fastMs?: number; slowMs?: number; idleMs?: number; fastPolls?: number; maxPolls?: number };
}

/** Turn settlement polling after turn_end: fast ticks cover a normal async turn snapshot, slower
 *  ticks cover one long git command, and a low-frequency heartbeat stays alive afterwards so a
 *  long TurnEnd hook that emits no further event still settles when the controller finishes. */
const SETTLE_FAST_POLL_MS = 25;
const SETTLE_SLOW_POLL_MS = 250;
const SETTLE_IDLE_POLL_MS = 1000;
const SETTLE_FAST_POLLS = 40;
const SETTLE_MAX_POLLS = 280;

export interface CreateTaskInput {
  title: unknown;
  brief: unknown;
  user_words?: unknown;
  done_when: unknown;
  project?: unknown;
  /** True only when the person explicitly asked for a temporary task in the assistant workspace. */
  scratch?: unknown;
  space_id?: unknown;
  attachments?: unknown;
  worktree?: unknown;
  /** Explicit model/provider chosen for this task; omitted inherits the dispatching assistant's model. */
  model?: unknown;
  provider_id?: unknown;
}

type TaskPermissionMode = "plan" | "confirm" | "autonomous";

/**
 * A model tool can never grant `full`: a task dispatched from an assistant left in `full` still
 * starts in `confirm`, the way Team Workers do; the person can raise the task conversation's own
 * mode later.
 */
function taskModeFrom(mode: unknown): TaskPermissionMode {
  if (mode === "plan" || mode === "autonomous") return mode;
  return "confirm";
}

const TASK_STORAGE: StorageSchema<TaskStoreData> = {
  name: "tasks.json",
  currentVersion: 1,
  legacyVersion: 0,
  migrations: [{ from: 0, to: 1, description: "add storage version metadata", migrate: (data) => data }],
};

export function taskStorePath(home = nexonHome()): string {
  return path.join(home, "tasks.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function newTaskId(): string {
  return `task_${crypto.randomBytes(8).toString("hex")}`;
}

function cleanText(value: unknown, field: string, max: number, required: boolean): string {
  if (value === undefined || value === null) {
    if (required) throw new TaskError(400, `${field} is required.`, "task-invalid");
    return "";
  }
  if (typeof value !== "string") throw new TaskError(400, `${field} must be text.`, "task-invalid");
  const clean = value.trim();
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(clean)) {
    throw new TaskError(400, `${field} must not contain control characters.`, "task-invalid");
  }
  if (required && !clean) throw new TaskError(400, `${field} is required.`, "task-invalid");
  if (clean.length > max) throw new TaskError(400, `${field} may be at most ${max} characters.`, "task-invalid");
  return clean;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

function validTask(value: unknown): value is CoordinatorTask {
  if (!isRecord(value)) return false;
  if (typeof value.id !== "string" || !TASK_ID.test(value.id)) return false;
  if (typeof value.title !== "string" || typeof value.brief !== "string" || typeof value.done_when !== "string") return false;
  if (typeof value.project !== "string" || typeof value.cwd !== "string") return false;
  if (typeof value.status !== "string") return false;
  return Array.isArray(value.pending_messages);
}

function defaultTaskStore(): TaskStoreData {
  return { version: TASK_STORE_VERSION, tasks: [] };
}

export function readTaskStore(home = nexonHome()): { data: TaskStoreData; error?: string } {
  const file = taskStorePath(home);
  const read = readVersionedJson(file, TASK_STORAGE);
  if (read.status === "missing") return { data: defaultTaskStore() };
  if (read.status !== "ok" || read.data === null) {
    const fallback = read.code === "invalid-json"
      ? "tasks.json is not valid JSON"
      : read.code === "invalid-shape"
        ? "tasks.json does not hold an object"
        : `tasks.json could not be read (${read.code ?? read.status})`;
    return { data: defaultTaskStore(), error: read.error ?? fallback };
  }
  const parsed = read.data as unknown;
  if (!isRecord(parsed) || !Array.isArray(parsed.tasks) || !parsed.tasks.every(validTask)) {
    return { data: defaultTaskStore(), error: "tasks.json has an invalid tasks list" };
  }
  return { data: { version: typeof parsed.version === "number" ? parsed.version : TASK_STORE_VERSION, tasks: parsed.tasks } };
}

export function mutateTaskStore<T>(home: string, fn: (data: TaskStoreData) => T): T {
  const file = taskStorePath(home);
  return withFileLock(file, () => {
    const read = readTaskStore(home);
    if (read.error) {
      throw new TaskError(500, `${read.error}; refusing to overwrite it. Fix or remove ${file} first.`, "task-store-corrupt");
    }
    const data = read.data;
    const result = fn(data);
    data.version = TASK_STORE_VERSION;
    writeVersionedJson(file, TASK_STORAGE, data);
    return result;
  });
}

function slotsFromSettings(home: string): number {
  const raw = (loadSettings(home) as Record<string, unknown>).task_slots;
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 100 ? raw : DEFAULT_TASK_SLOTS;
}

function taskEventsPath(home: string): string {
  return path.join(home, "tasks-events.jsonl");
}

/** One line of the task audit log; a failure to append must never break the task operation. */
function logTaskEvent(home: string, action: string, task: Pick<CoordinatorTask, "id" | "session_id" | "status">, detail?: string): void {
  try {
    fs.mkdirSync(home, { recursive: true });
    fs.appendFileSync(taskEventsPath(home), `${JSON.stringify({
      at: Date.now(), action, task_id: task.id, session_id: task.session_id, status: task.status,
      ...(detail ? { detail } : {}),
    })}\n`, "utf8");
  } catch {
    // Best effort: the task record itself is the source of truth.
  }
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function taskPrompt(task: CoordinatorTask): string {
  const lines = [
    `[Coordinator task · ${task.id}]`,
    `Task: ${task.title}`,
    `Done when: ${task.done_when}`,
  ];
  if (task.user_words) lines.push(`The person's words: ${task.user_words}`);
  if (task.space_id) lines.push(`Space: ${task.space_id}`);
  lines.push(`Project: ${task.cwd}`);
  if (task.attachments.length > 0) lines.push(`Attachments:\n${task.attachments.map((row) => `- ${row}`).join("\n")}`);
  lines.push("", "Brief:", task.brief);
  lines.push(
    "",
    "Work in this conversation to complete the task. You cannot dispatch tasks from here.",
    "When you finish, reply with: what you did; evidence (commands run, checks passed, files changed); "
    + "deliverable files (final outputs) and evidence files (screenshots, logs) listed separately; "
    + "and anything unverified, blocked or still needing a decision.",
  );
  return lines.join("\n");
}

function reportMessage(task: CoordinatorTask): string {
  const status = task.status === "done" ? "done" : "failed";
  const title = task.title.replace(/\s+/g, " ").trim().slice(0, 200);
  return [
    `[Task report · ${task.id} · ${title}]`,
    `Status: ${status}`,
    `Done when: ${task.done_when}`,
    `Session: ${task.session_id ?? "(none)"} (open the task conversation for details)`,
    `Round: ${task.round}`,
    "Reply:",
    clip(task.last_reply, 8000),
    "",
    "Check the report against the completion criteria before telling the person it is done. "
    + "Record the verified conclusion and deliverables with task_summary.",
  ].join("\n");
}

function cleanPathRows(value: unknown, field: string): TaskPathRow[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new TaskError(400, `${field} must be an array of paths.`, "task-invalid");
  if (value.length > PATH_LIST_MAX) throw new TaskError(400, `${field} may list at most ${PATH_LIST_MAX} entries.`, "task-invalid");
  const seen = new Set<string>();
  const out: TaskPathRow[] = [];
  for (const row of value) {
    const record = isRecord(row) ? row : null;
    const clean = cleanText(record ? record.path : row, `${field} path`, PATH_MAX, true);
    if (seen.has(clean)) continue;
    seen.add(clean);
    const rawNote = record ? record.note : undefined;
    const note = rawNote === undefined ? "" : cleanText(rawNote, `${field} note`, 500, false);
    out.push({ path: clean, ...(note ? { note } : {}) });
  }
  return out;
}

export class CoordinatorTaskService {
  private readonly deps: TaskServiceDeps;
  private readonly home: string;
  private readonly slotsOverride: number | undefined;
  private readonly now: () => number;
  private readonly attached = new WeakSet<SessionController>();
  private readonly unsubscribes = new Map<string, () => void>();
  private readonly settling = new Set<string>();
  private readonly pendingTurnStatus = new Map<string, string>();
  private readonly settlePoll: { fastMs: number; slowMs: number; idleMs: number; fastPolls: number; maxPolls: number };
  private pumping = false;
  private closed = false;

  constructor(deps: TaskServiceDeps, opts: TaskServiceOptions = {}) {
    this.deps = deps;
    this.home = deps.home;
    this.slotsOverride = opts.slots;
    this.now = opts.now ?? (() => Date.now());
    this.settlePoll = {
      fastMs: opts.settlePoll?.fastMs ?? SETTLE_FAST_POLL_MS,
      slowMs: opts.settlePoll?.slowMs ?? SETTLE_SLOW_POLL_MS,
      idleMs: opts.settlePoll?.idleMs ?? SETTLE_IDLE_POLL_MS,
      fastPolls: opts.settlePoll?.fastPolls ?? SETTLE_FAST_POLLS,
      maxPolls: opts.settlePoll?.maxPolls ?? SETTLE_MAX_POLLS,
    };
  }

  close(): void {
    this.closed = true;
    this.pendingTurnStatus.clear();
    for (const off of this.unsubscribes.values()) {
      try { off(); } catch { /* already closed */ }
    }
    this.unsubscribes.clear();
  }

  private slots(): number {
    return this.slotsOverride ?? slotsFromSettings(this.home);
  }

  private read(): TaskStoreData {
    const read = readTaskStore(this.home);
    if (read.error) throw new TaskError(500, `${read.error}; refusing to use the task store.`, "task-store-corrupt");
    return read.data;
  }

  private mutate<T>(fn: (data: TaskStoreData) => T): T {
    return mutateTaskStore(this.home, fn);
  }

  list(): CoordinatorTask[] {
    return this.read().tasks.slice().sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
  }

  get(id: string): CoordinatorTask | null {
    if (typeof id !== "string" || !id) return null;
    return this.read().tasks.find((task) => task.id === id) ?? null;
  }

  /**
   * Restart recovery: a turn that was running when the service ended cannot be resumed, so the
   * task becomes stopped (still open for task_send); queued tasks stay queued and are dispatched
   * again in order; cancelled and accepted tasks stay closed.
   */
  restartReconcile(): { stopped: string[]; queued: string[] } {
    // No task file yet: nothing to reconcile and nothing to write on startup.
    if (!fs.existsSync(taskStorePath(this.home))) return { stopped: [], queued: [] };
    const initial = readTaskStore(this.home);
    // A corrupt or newer-version store stays untouched and read-only: it must never stop the
    // service from starting. The routes and tools report the store error when they are asked.
    if (initial.error) return { stopped: [], queued: [] };
    const active = initial.data.tasks
      .filter((task) => task.status === "running" || task.status === "waiting_approval" || task.status === "waiting_answer")
      .map((task) => task.id);
    const queued = initial.data.tasks
      .filter((task) => task.status === "queued" && !task.closed)
      .map((task) => task.id);
    if (active.length > 0) {
      const now = this.now();
      const stopped = new Set(active);
      this.mutate((data) => {
        for (const task of data.tasks) {
          if (!stopped.has(task.id)) continue;
          task.status = "stopped";
          task.stop_reason = "service_restarted";
          task.ended_at = now;
          task.updated_at = now;
        }
      });
      for (const id of active) {
        const task = this.get(id);
        if (task) logTaskEvent(this.home, "recovered_stopped", task, "the service restarted while the task was active");
      }
    }
    if (queued.length > 0) this.pumpQueue();
    return { stopped: active, queued };
  }

  /** Validate the target folder and attachments before a session or task record exists. */
  private prepareTarget(input: CreateTaskInput): {
    project: string;
    cwd: string;
    worktree: boolean;
    attachments: string[];
    spaceId: string | null;
    title: string;
    brief: string;
    userWords: string;
    doneWhen: string;
  } {
    const title = cleanText(input.title, "title", TITLE_MAX, true).replace(/\s+/g, " ").trim();
    const brief = cleanText(input.brief, "brief", BRIEF_MAX, true);
    const doneWhen = cleanText(input.done_when, "done_when", DONE_WHEN_MAX, true);
    const userWords = cleanText(input.user_words, "user_words", USER_WORDS_MAX, false);
    let project: string;
    if (input.project === undefined || input.project === null || input.project === "") {
      if (input.scratch !== true) {
        throw new TaskError(
          400,
          "project is required: pass the project folder the person chose, or set scratch to true when the person explicitly asked for a temporary task with no project.",
          "task-project-required",
        );
      }
      project = path.join(this.home, "workspaces", "assistant");
      fs.mkdirSync(project, { recursive: true });
    } else {
      const check = checkWorkdirPath(input.project);
      if (!check.ok) throw new TaskError(400, check.error, "task-project-invalid");
      project = check.cwd;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(project);
      } catch {
        throw new TaskError(400, `The project folder "${project}" does not exist.`, "task-project-invalid");
      }
      if (!stat.isDirectory()) throw new TaskError(400, `The project path "${project}" is not a folder.`, "task-project-invalid");
    }
    if (workdirOverlapsHome(this.home, project)) {
      throw new TaskError(400, "The project folder overlaps Nexon's home folder; a task cannot run there.", "task-project-overlap");
    }
    if (!isTrusted(project, this.home) && !isScratch(project, this.home)) {
      throw new TaskError(400, "The project folder is not trusted; open or trust it before dispatching a task there.", "task-project-untrusted");
    }
    const worktree = input.worktree === true;
    const spaceId = typeof input.space_id === "string" && input.space_id.trim() ? input.space_id.trim() : null;
    if (spaceId) {
      try { getSpace(this.home, spaceId); } catch (err) {
        const message = err instanceof WorklineError ? err.message : "the space could not be read.";
        throw new TaskError(400, `The space "${spaceId}" is not usable: ${message}`, "task-space-invalid");
      }
    }
    const attachments: string[] = [];
    const projectRoot = canonicalPath(project);
    const foldPath = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value);
    if (input.attachments !== undefined && input.attachments !== null) {
      if (!Array.isArray(input.attachments)) throw new TaskError(400, "attachments must be an array of paths.", "task-attachment-invalid");
      if (input.attachments.length > ATTACHMENT_MAX) throw new TaskError(400, `attachments may list at most ${ATTACHMENT_MAX} files.`, "task-attachment-invalid");
      for (const row of input.attachments) {
        if (typeof row !== "string") throw new TaskError(400, "attachments must be an array of paths.", "task-attachment-invalid");
        const raw = row.trim();
        if (!raw || raw.length > PATH_MAX || /[\u0000-\u001f\u007f]/.test(raw)) {
          throw new TaskError(400, "An attachment path is not usable.", "task-attachment-invalid");
        }
        // NTFS alternate data streams (`file.txt::$DATA`, `notes.md:stream`) name the same data as a
        // credential-shaped file under a benign-looking path.
        if (process.platform === "win32" && raw.slice(raw[1] === ":" ? 2 : 0).includes(":")) {
          throw new TaskError(400, "An attachment path must not use an alternate data stream.", "task-attachment-invalid");
        }
        const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(project, raw);
        if (resolvesToCredential(raw, project) || resolvesToCredential(resolved, project)) {
          throw new TaskError(400, "An attachment looks like a credential file and cannot be passed to a task.", "task-attachment-credential");
        }
        let stat: fs.Stats;
        let canonical: string;
        try {
          canonical = canonicalPath(resolved);
          stat = fs.statSync(canonical);
        } catch {
          throw new TaskError(400, `Attachment "${raw}" does not exist.`, "task-attachment-invalid");
        }
        if (!stat.isFile()) throw new TaskError(400, `Attachment "${raw}" is not a file.`, "task-attachment-invalid");
        const rel = path.relative(foldPath(projectRoot), foldPath(canonical));
        if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
          throw new TaskError(400, `Attachment "${raw}" must be inside the task's project folder.`, "task-attachment-outside");
        }
        if (!attachments.includes(canonical)) attachments.push(canonical);
      }
    }
    return { project, cwd: project, worktree, attachments, spaceId, title, brief, userWords, doneWhen };
  }

  /** Resolve the task session's model: explicit choice, else the assistant's current model; never invalid. */
  private resolveModel(
    input: CreateTaskInput,
    inherit?: { providerId?: string | null; model?: string },
  ): { model: string; providerId: string | null } | null {
    const explicitModel = cleanText(input.model, "model", 200, false);
    const explicitProvider = cleanText(input.provider_id, "provider_id", 128, false);
    const check = (providerId: string, model: string, strict: boolean): { model: string; providerId: string | null } | null => {
      const profile = getProvider(this.home, providerId);
      if (!profile) {
        if (strict) throw new TaskError(400, `Provider "${providerId}" does not exist.`, "task-model-invalid");
        return null;
      }
      if (profile.enabled === false) {
        if (strict) throw new TaskError(400, `Provider "${providerId}" is disabled.`, "task-model-disabled");
        return null;
      }
      const entry = profile.models?.find((row) => row.id === model);
      if (!entry || entry.enabled === false) {
        if (strict) throw new TaskError(400, `Model "${model}" is not an enabled model of provider "${profile.name}".`, "task-model-invalid");
        return null;
      }
      return { model, providerId: profile.id };
    };
    if (explicitModel || explicitProvider) {
      if (!explicitModel) {
        throw new TaskError(400, "provider_id needs a model; pass both provider_id and model or neither.", "task-model-invalid");
      }
      const providerId = explicitProvider || inherit?.providerId || "";
      if (providerId) return check(providerId, explicitModel, true);
      // No provider profile applies (legacy path): a model id alone is enough.
      return { model: explicitModel, providerId: null };
    }
    const inheritModel = typeof inherit?.model === "string" ? inherit.model.trim() : "";
    const inheritProvider = typeof inherit?.providerId === "string" ? inherit.providerId.trim() : "";
    if (!inheritModel) return null;
    if (!inheritProvider) return { model: inheritModel, providerId: null };
    return check(inheritProvider, inheritModel, false);
  }

  create(input: CreateTaskInput, opts: { mode?: string; inheritModel?: { providerId?: string | null; model?: string } } = {}): CoordinatorTask {
    const target = this.prepareTarget(input);
    const modelChoice = this.resolveModel(input, opts.inheritModel);
    const id = newTaskId();
    const mode = taskModeFrom(opts.mode);
    let made: { id: string; cwd: string; worktree?: boolean; worktree_branch?: string };
    try {
      made = this.deps.createSession(target.project, target.worktree ? { worktree: true } : {});
    } catch (err) {
      throw new TaskError(400, err instanceof Error ? err.message : String(err), "task-session-failed");
    }
    let patched: SessionRecord | null = null;
    try {
      patched = this.deps.patchSession(made.id, {
        title: target.title.slice(0, 100),
        titleLocked: true,
        task_id: id,
        mode,
        ...(modelChoice ? { model: modelChoice.model } : {}),
        ...(modelChoice?.providerId ? { provider_id: modelChoice.providerId } : {}),
      });
    } catch {
      patched = null;
    }
    const modelPinned = !modelChoice || (
      patched?.model === modelChoice.model
      && (!modelChoice.providerId || patched?.provider_id === modelChoice.providerId)
    );
    if (!patched || patched.mode !== mode || patched.task_id !== id || !modelPinned) {
      // The session never kept the restricted mode or the task link: close it instead of letting
      // a task run under a stronger mode than the one this tool may grant.
      try { this.deps.deleteSession?.(made.id); } catch { /* best effort */ }
      throw new TaskError(500, "The task session could not be initialized with its restricted mode.", "task-session-uninitialized");
    }
    if (target.spaceId) {
      try { addSpaceSession(this.home, target.spaceId, made.id); } catch { /* the space link is best effort */ }
    }
    const now = this.now();
    const task: CoordinatorTask = {
      id,
      title: target.title,
      brief: target.brief,
      user_words: target.userWords,
      done_when: target.doneWhen,
      project: target.project,
      space_id: target.spaceId,
      attachments: target.attachments,
      worktree: made.worktree === true,
      session_id: made.id,
      cwd: made.cwd,
      ...(modelChoice ? { model: modelChoice.model, provider_id: modelChoice.providerId } : {}),
      status: "queued",
      closed: false,
      stop_reason: null,
      created_at: now,
      updated_at: now,
      queued_at: now,
      started_at: null,
      ended_at: null,
      round: 0,
      last_reply: "",
      report: null,
      summary: null,
      pending_messages: [],
    };
    this.mutate((data) => { data.tasks.push(task); });
    logTaskEvent(this.home, "created", task, `project=${target.project}`);
    this.pumpQueue();
    return this.get(task.id) ?? task;
  }

  send(taskId: string, message: unknown, opts: { delivery?: unknown } = {}): CoordinatorTask {
    const clean = cleanText(message, "message", MESSAGE_MAX, true);
    const delivery = opts.delivery === "steer" ? "steer" : "queue";
    const task = this.requireTask(taskId);
    if (task.closed) throw new TaskError(409, `Task ${task.id} is closed and cannot receive more work.`, "task-closed");
    if (task.status === "cancelled") throw new TaskError(409, `Task ${task.id} was cancelled and cannot be resumed.`, "task-cancelled");
    if (task.status === "queued") {
      const next = this.mutate((data) => {
        const row = data.tasks.find((entry) => entry.id === task.id);
        if (!row) throw new TaskError(404, "No such task.", "task-not-found");
        row.pending_messages.push(clean);
        row.updated_at = this.now();
        return clone(row);
      });
      logTaskEvent(this.home, "queued_message", next);
      return next;
    }
    if (task.status === "running" || task.status === "waiting_approval" || task.status === "waiting_answer") {
      const controller = task.session_id ? this.deps.controller(task.session_id) : null;
      if (!controller) throw new TaskError(404, "The task session no longer exists.", "task-session-missing");
      this.attachController(controller);
      const sent = controller.sendExternal(clean, { source: "coordinator", mode: delivery });
      if (sent.result === "blocked" || sent.result === "empty") {
        throw new TaskError(409, sent.error ?? "The message could not be delivered to the task session.", "task-send-failed");
      }
      const next = this.mutate((data) => {
        const row = data.tasks.find((entry) => entry.id === task.id);
        if (!row) throw new TaskError(404, "No such task.", "task-not-found");
        row.updated_at = this.now();
        return clone(row);
      });
      logTaskEvent(this.home, delivery === "steer" ? "steered" : "sent", next);
      return next;
    }
    // done, failed or stopped: start a new round.
    const next = this.mutate((data) => {
      const row = data.tasks.find((entry) => entry.id === task.id);
      if (!row) throw new TaskError(404, "No such task.", "task-not-found");
      row.status = "queued";
      row.closed = false;
      row.stop_reason = null;
      row.ended_at = null;
      row.queued_at = this.now();
      row.updated_at = this.now();
      row.pending_messages.push(clean);
      return clone(row);
    });
    logTaskEvent(this.home, "requeued", next);
    this.pumpQueue();
    return this.get(task.id) ?? next;
  }

  stop(taskId: string, reason = "stopped_by_user"): CoordinatorTask {
    const task = this.requireTask(taskId);
    if (task.closed || task.status === "cancelled") {
      throw new TaskError(409, `Task ${task.id} is closed and cannot be stopped.`, "task-closed");
    }
    if (task.status !== "queued" && task.status !== "running" && task.status !== "waiting_approval" && task.status !== "waiting_answer") {
      throw new TaskError(409, `Task ${task.id} is not running.`, "task-not-active");
    }
    const controller = task.session_id ? this.deps.controller(task.session_id) : null;
    if (controller && (task.status === "running" || task.status === "waiting_approval" || task.status === "waiting_answer")) {
      controller.interrupt();
    }
    const now = this.now();
    const next = this.mutate((data) => {
      const row = data.tasks.find((entry) => entry.id === task.id);
      if (!row) throw new TaskError(404, "No such task.", "task-not-found");
      row.status = "stopped";
      row.stop_reason = reason;
      row.ended_at = now;
      row.updated_at = now;
      return clone(row);
    });
    logTaskEvent(this.home, "stopped", next, reason);
    this.pumpQueue();
    return next;
  }

  cancel(taskId: string): CoordinatorTask {
    const task = this.requireTask(taskId);
    if (task.status === "cancelled") return task;
    if (task.closed) {
      throw new TaskError(409, `Task ${task.id} is closed and cannot be cancelled.`, "task-closed");
    }
    const active = task.status === "running" || task.status === "waiting_approval" || task.status === "waiting_answer";
    const controller = task.session_id ? this.deps.controller(task.session_id) : null;
    if (controller && active) controller.interrupt();
    const now = this.now();
    const next = this.mutate((data) => {
      const row = data.tasks.find((entry) => entry.id === task.id);
      if (!row) throw new TaskError(404, "No such task.", "task-not-found");
      row.status = "cancelled";
      row.closed = true;
      row.stop_reason = "cancelled";
      row.ended_at = row.ended_at ?? now;
      row.updated_at = now;
      return clone(row);
    });
    logTaskEvent(this.home, "cancelled", next);
    this.pumpQueue();
    return next;
  }

  /** The task's session was deleted by the person: close the task instead of leaking its slot. */
  onSessionRemoved(sessionId: string): void {
    if (this.closed) return;
    const read = readTaskStore(this.home);
    if (read.error) return;
    const task = read.data.tasks.find((row) => row.session_id === sessionId);
    if (!task || task.closed || task.status === "cancelled") return;
    const now = this.now();
    const next = this.mutate((data) => {
      const row = data.tasks.find((entry) => entry.session_id === sessionId);
      if (!row || row.closed) return null;
      row.status = "failed";
      row.closed = true;
      row.stop_reason = "session_deleted";
      row.ended_at = now;
      row.updated_at = now;
      return clone(row);
    });
    if (!next) return;
    logTaskEvent(this.home, "session_deleted", next);
    this.pumpQueue();
  }

  takeOver(taskId: string): CoordinatorTask {
    const task = this.requireTask(taskId);
    if (task.closed || task.status === "cancelled") {
      throw new TaskError(409, `Task ${task.id} is already closed.`, "task-closed");
    }
    const active = task.status === "running" || task.status === "waiting_approval" || task.status === "waiting_answer";
    const controller = task.session_id ? this.deps.controller(task.session_id) : null;
    if (controller && active) controller.interrupt();
    const now = this.now();
    const next = this.mutate((data) => {
      const row = data.tasks.find((entry) => entry.id === task.id);
      if (!row) throw new TaskError(404, "No such task.", "task-not-found");
      row.status = "stopped";
      row.closed = true;
      row.stop_reason = "taken_over";
      row.ended_at = now;
      row.updated_at = now;
      return clone(row);
    });
    logTaskEvent(this.home, "taken_over", next);
    this.pumpQueue();
    return next;
  }

  summary(taskId: string, input: {
    conclusion?: unknown;
    accepted?: unknown;
    deliverables?: unknown;
    evidence?: unknown;
  } = {}): CoordinatorTask {
    const task = this.requireTask(taskId);
    if (input.conclusion === undefined) return task;
    if (task.closed) throw new TaskError(409, `Task ${task.id} is closed and its summary cannot be changed.`, "task-closed");
    const conclusion = cleanText(input.conclusion, "conclusion", BRIEF_MAX, true);
    const accepted = input.accepted === true;
    const deliverables = cleanPathRows(input.deliverables, "deliverables");
    const evidence = cleanPathRows(input.evidence, "evidence");
    if (accepted) {
      if (task.status !== "done" || !task.report) {
        throw new TaskError(409, "The task has not reported a finished round yet; only a finished report can be accepted.", "task-not-reported");
      }
    }
    const now = this.now();
    const next = this.mutate((data) => {
      const row = data.tasks.find((entry) => entry.id === task.id);
      if (!row) throw new TaskError(404, "No such task.", "task-not-found");
      row.summary = { conclusion, accepted, deliverables, evidence, at: now };
      row.closed = accepted ? true : row.closed;
      row.updated_at = now;
      return clone(row);
    });
    if (accepted && next.space_id) {
      try {
        const existing = new Set(listSpaceArtifacts(this.home, next.space_id).map((row) => row.path));
        for (const row of deliverables) {
          if (existing.has(row.path)) continue;
          addSpaceArtifact(this.home, next.space_id, {
            path: row.path,
            title: path.basename(row.path),
            kind: "deliverable",
            ...(next.session_id ? { session_id: next.session_id } : {}),
            ...(row.note ? { note: row.note } : {}),
          });
        }
      } catch {
        // The task summary is kept even when the space Library cannot be updated.
      }
    }
    logTaskEvent(this.home, accepted ? "accepted" : "summary_recorded", next);
    return next;
  }

  private requireTask(id: string): CoordinatorTask {
    const task = this.get(id);
    if (!task) throw new TaskError(404, "No such task.", "task-not-found");
    return task;
  }

  /** Subscribe to a task session's controller once; safe to call for any session. */
  attachController(controller: SessionController): void {
    if (this.attached.has(controller) || this.closed) return;
    const read = readTaskStore(this.home);
    // A corrupt task store must not stop ordinary conversations from opening; the task panel and
    // task tools report the store error when they are asked.
    if (read.error) return;
    const task = read.data.tasks.find((row) => row.session_id === controller.id);
    if (!task) return;
    this.attached.add(controller);
    const off = controller.subscribe((event) => {
      const type = String((event as { type?: unknown }).type ?? "");
      if (type === "turn_end") {
        const status = String((event as { status?: unknown }).status ?? "");
        this.settleSoon(task.id, status);
        return;
      }
      if (type === "approval_request" || type === "ask_request" || type === "approval_result"
        || type === "ask_result" || type === "state" || type === "idle" || type === "queue_changed") {
        this.syncWaiting(task.id, controller);
        // A pending settlement that stopped polling after its cap resumes on the next controller
        // event; while the controller still has work the poll simply keeps waiting.
        const pending = this.pendingTurnStatus.get(task.id);
        if (pending !== undefined && !this.settling.has(task.id)) {
          this.settleSoon(task.id, pending);
        }
      }
    });
    this.unsubscribes.set(controller.id, off);
    this.syncWaiting(task.id, controller);
  }

  private syncWaiting(taskId: string, controller: SessionController): void {
    if (this.closed) return;
    const task = this.get(taskId);
    if (!task || task.closed) return;
    // Only an active round can be waiting; a person's own turn in a finished task conversation
    // never reopens or rewrites the task.
    if (task.status !== "running" && task.status !== "waiting_approval" && task.status !== "waiting_answer") return;
    const approvals = controller.approvalOnlyPending;
    const asks = controller.askPending;
    let next: CoordinatorTaskStatus | null = null;
    if (approvals > 0) next = "waiting_approval";
    else if (asks > 0) next = "waiting_answer";
    else if ((task.status === "waiting_approval" || task.status === "waiting_answer") && controller.busy) next = "running";
    if (!next || next === task.status) return;
    const changed = next === "running" || next === "waiting_approval" || next === "waiting_answer";
    if (!changed) return;
    this.mutate((data) => {
      const row = data.tasks.find((entry) => entry.id === taskId);
      if (!row || row.closed) return;
      row.status = next as CoordinatorTaskStatus;
      row.updated_at = this.now();
    });
    if (next === "waiting_approval" || next === "waiting_answer") this.pumpQueue();
  }

  /** After turn_end: wait until the controller has finished its turn cleanup, then settle. */
  private settleSoon(taskId: string, turnStatus: string): void {
    if (this.closed) return;
    // A later turn_end inside the same window replaces the earlier status instead of being lost.
    this.pendingTurnStatus.set(taskId, turnStatus);
    this.scheduleSettlePoll(taskId, 0);
  }

  private scheduleSettlePoll(taskId: string, attempts: number): void {
    if (this.closed || this.settling.has(taskId)) return;
    this.settling.add(taskId);
    const delay = attempts < this.settlePoll.fastPolls
      ? this.settlePoll.fastMs
      : attempts < this.settlePoll.maxPolls ? this.settlePoll.slowMs : this.settlePoll.idleMs;
    const timer = setTimeout(() => {
      this.settling.delete(taskId);
      if (this.closed) return;
      let outcome: "settled" | "wait" = "wait";
      try { outcome = this.trySettle(taskId); } catch { outcome = "wait"; }
      // After the cap the heartbeat keeps polling slowly: a TurnEnd hook that runs for minutes
      // emits no event when it finishes, so the pending turn must still settle without one.
      if (outcome === "wait") this.scheduleSettlePoll(taskId, attempts + 1);
    }, delay);
    timer.unref?.();
  }

  /** Settle the task once the controller is really free; "wait" while it still has work. */
  private trySettle(taskId: string): "settled" | "wait" {
    const turnStatus = this.pendingTurnStatus.get(taskId);
    if (turnStatus === undefined) return "settled";
    const task = this.get(taskId);
    // Only a coordinator round settles; a turn the person ran themselves in a done/failed/stopped
    // task conversation does not overwrite its report or send a duplicate report.
    if (!task || !task.session_id || task.closed
      || (task.status !== "running" && task.status !== "waiting_approval" && task.status !== "waiting_answer")) {
      this.pendingTurnStatus.delete(taskId);
      return "settled";
    }
    const controller = this.deps.controller(task.session_id);
    if (!controller) {
      this.pendingTurnStatus.delete(taskId);
      this.closeMissingSession(taskId, task);
      return "settled";
    }
    if (controller.approvalOnlyPending > 0 || controller.askPending > 0) {
      // Keep the pending turn status while the person decides: the resumed turn reports its own
      // turn_end, and the poll pauses until an approval/ask event retries it.
      this.syncWaiting(taskId, controller);
      return "settled";
    }
    // turn_end is emitted before the controller finishes its cleanup: async turn snapshots,
    // TurnEnd hooks and the steer/queue handoff. Settling in that window either dropped the
    // settlement or reported a round done before a steered continuation ran.
    const active = typeof controller.hasActiveWork === "function"
      ? controller.hasActiveWork()
      : (controller.busy || Boolean(Array.isArray(controller.state().queued_messages) && (controller.state().queued_messages as unknown[]).length > 0));
    if (active) return "wait";
    this.settleTurn(taskId, turnStatus, controller);
    // Only clear the pending status after settlement is persisted; a thrown write keeps it so
    // the next poll retries instead of treating the missing pending as already settled.
    this.pendingTurnStatus.delete(taskId);
    return "settled";
  }

  private closeMissingSession(taskId: string, task: CoordinatorTask): void {
    // The task session no longer exists: close the task instead of leaving it holding a slot.
    const now = this.now();
    this.mutate((data) => {
      const row = data.tasks.find((entry) => entry.id === taskId);
      if (!row || row.closed) return;
      row.status = "failed";
      row.closed = true;
      row.stop_reason = "session_missing";
      row.ended_at = now;
      row.updated_at = now;
    });
    logTaskEvent(this.home, "session_missing", task);
    this.pumpQueue();
  }

  private settleTurn(taskId: string, turnStatus: string, controller: SessionController): void {
    if (this.closed) return;
    const now = this.now();
    const reply = controller.lastTurnReply();
    let status: CoordinatorTaskStatus;
    let reportStatus = turnStatus || "done";
    if (turnStatus === "done") {
      status = "done";
    } else if (turnStatus === "interrupted") {
      status = "stopped";
      reportStatus = "interrupted";
    } else {
      status = "failed";
      reportStatus = turnStatus || "error";
    }
    const next = this.mutate((data) => {
      const row = data.tasks.find((entry) => entry.id === taskId);
      if (!row || row.closed || row.status === "cancelled" || row.status === "stopped") return null;
      row.status = status;
      row.ended_at = now;
      row.updated_at = now;
      row.last_reply = clip(reply, REPLY_MAX);
      if (status === "done" || status === "failed") {
        row.report = { at: now, status: reportStatus, text: row.last_reply };
      } else {
        row.stop_reason = row.stop_reason ?? "interrupted";
      }
      return clone(row);
    });
    if (!next) return;
    logTaskEvent(this.home, status === "done" ? "round_done" : status === "failed" ? "round_failed" : "round_stopped", next, reportStatus);
    if (next.report && (status === "done" || status === "failed")) {
      this.deliverReport(next);
    }
    this.pumpQueue();
  }

  private deliverReport(task: CoordinatorTask): void {
    if (this.closed) return;
    try {
      const assistant = this.deps.assistant();
      const controller = this.deps.controller(assistant.id);
      if (!controller) return;
      controller.sendExternal(reportMessage(task), {
        source: "task",
        mode: "queue",
        ...(task.session_id ? { sender: { sessionId: task.session_id, role: "task", label: task.title } } : {}),
      });
      logTaskEvent(this.home, "reported", task);
    } catch (err) {
      // The report stays in the task record; the assistant can still read it with task_summary.
      logTaskEvent(this.home, "report_failed", task, err instanceof Error ? err.message : String(err));
    }
  }

  /** Start queued tasks in dispatch order while an execution slot is free. */
  pumpQueue(): void {
    if (this.closed || this.pumping) return;
    this.pumping = true;
    try {
      for (;;) {
        const data = this.read();
        const active = data.tasks.filter((row) => row.status === "running").length;
        if (active >= this.slots()) return;
        const next = data.tasks
          .filter((row) => row.status === "queued" && !row.closed && row.session_id)
          .sort((a, b) => a.queued_at - b.queued_at || a.created_at - b.created_at || a.id.localeCompare(b.id))[0];
        if (!next) return;
        const controller = this.deps.controller(next.session_id as string);
        if (!controller) {
          this.mutate((store) => {
            const row = store.tasks.find((entry) => entry.id === next.id);
            if (!row) return;
            row.status = "failed";
            row.stop_reason = "task session missing";
            row.ended_at = this.now();
            row.updated_at = this.now();
          });
          continue;
        }
        this.attachController(controller);
        const messages = next.pending_messages.length > 0 ? next.pending_messages.slice() : [];
        const text = messages.length > 0
          ? `${taskPrompt(next)}\n\nFollow-up from the coordinator:\n${messages.join("\n\n")}`
          : taskPrompt(next);
        const now = this.now();
        this.mutate((store) => {
          const row = store.tasks.find((entry) => entry.id === next.id);
          if (!row) return;
          row.status = "running";
          row.started_at = row.started_at ?? now;
          row.ended_at = null;
          row.stop_reason = null;
          row.round += 1;
          row.pending_messages = [];
          row.updated_at = now;
        });
        const sent = controller.sendExternal(text, { source: "coordinator", mode: "queue" });
        if (sent.result === "blocked" || sent.result === "empty") {
          this.mutate((store) => {
            const row = store.tasks.find((entry) => entry.id === next.id);
            if (!row) return;
            row.status = "failed";
            row.stop_reason = sent.error ?? "dispatch failed";
            row.ended_at = this.now();
            row.updated_at = this.now();
          });
          logTaskEvent(this.home, "dispatch_failed", next, sent.error);
          continue;
        }
        const started = this.get(next.id);
        if (started) logTaskEvent(this.home, "started", started, `round=${started.round}`);
      }
    } finally {
      this.pumping = false;
    }
  }
}
