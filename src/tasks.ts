/**
 * Background bash tasks: long-running commands that outlive the tool call that started them.
 *
 * A task owns a detached shell process in its own process group, a log file under the session's
 * `log/tasks/` folder and a record that the page can read. It is stopped only through the process
 * handle held in memory here — never by a pid read back from a file.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { blockedNetworkHosts } from "./policy.js";
import { resolveTrustedBinary } from "./trusted-bin.js";
import { killTaskShell, spawnTaskShell } from "./win-job-runner.js";

export type BackgroundTaskStatus = "running" | "exited" | "stopped" | "failed" | "interrupted";
export type BackgroundTaskStopReason = "exited" | "stopped_by_model" | "stopped_by_user" | "shutdown";

/**
 * Whether a task still owes a completion notice to the conversation. A notice is owed only when
 * the model neither read the finished output nor took a foreground wait, the pump has not
 * delivered it, and the person did not stop the task themselves (a user stop is never announced).
 */
export function noticeOwed(task: {
  status: string;
  notified?: boolean;
  delivered?: boolean;
  stopReason?: string;
}): boolean {
  return task.status !== "running"
    && task.notified === false
    && task.delivered !== true
    && task.stopReason !== "stopped_by_user";
}

export interface BackgroundTaskRecord {
  id: string;
  command: string;
  description: string;
  logPath: string;
  startedAt: number;
  endedAt?: number;
  exitCode?: number;
  status: BackgroundTaskStatus;
  stopReason?: BackgroundTaskStopReason;
  /**
   * The consumption latch: true once the model read this task's output itself (`task` tool
   * `output`) or took it in the foreground (`wait`). An automatic completion never writes it, and
   * a task that carries it is not announced again. Absent means nobody consumed it yet — and on a
   * record written before this field existed, that it was never asked about.
   */
  delivered?: boolean;
  /**
   * Whether the completion notice was delivered. False is written when a task ends and its notice
   * is still owed (including a task the person stopped: that notice is kept, not dropped); true
   * once it was. Absent means no notice was ever owed — an old record is never backfilled.
   */
  notified?: boolean;
}

export interface BackgroundTaskSummary extends BackgroundTaskRecord {
  /** Recent output tail, bounded; omitted from list summaries. */
  output?: string;
}

export interface BackgroundTaskStartOutcome {
  ok: boolean;
  task?: BackgroundTaskRecord;
  text: string;
}

export const TASK_ID_PATTERN = /^bg-[a-z0-9]{6,}$/;
/** Output beyond this many bytes is dropped from the log and a one-time marker is written. */
export const MAX_TASK_LOG_BYTES = 8 * 1024 * 1024;
const MAX_LIST_OUTPUT = 16_000;

interface LiveTask {
  record: BackgroundTaskRecord;
  child: ChildProcess | null;
  stream: fs.WriteStream | null;
  bytes: number;
  truncated: boolean;
  waiters: Array<(record: BackgroundTaskRecord) => void>;
  stopTimer?: NodeJS.Timeout;
  /** Shared settlement for concurrent stop() calls; resolves once the process exit is observed. */
  stopping?: Promise<BackgroundTaskRecord | null>;
}

export interface BackgroundTaskManagerOptions {
  sessionId: string;
  sessionDir: string;
  workdir: string;
  /** Called when a task starts or ends; the page refreshes its list. */
  onEvent?: (event: { type: "started" | "ended"; task: BackgroundTaskRecord }) => void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The notification text delivered to the model when a task ends. */
export function formatTaskNotice(task: BackgroundTaskRecord, tail: string): string {
  const seconds = Math.max(0, Math.round(((task.endedAt ?? Date.now()) - task.startedAt) / 1000));
  const outcome = task.stopReason === "stopped_by_model" ? "stopped by you"
    : task.stopReason === "stopped_by_user" ? "stopped by the user"
      : task.stopReason === "shutdown" ? "stopped because Nexon shut down"
        : task.exitCode === 0 ? "exited with code 0" : `exited with code ${task.exitCode ?? "unknown"}`;
  return [
    `[nexon] background task ${task.id} ended (${outcome}, ${seconds}s): ${task.description || "(no description)"}`,
    `Command: ${task.command}`,
    `Log: ${task.logPath}`,
    tail.trim() ? `Last output:\n${tail.trim()}` : "Last output: (none)",
    "Tell the user what happened if it matters; stop any task you no longer need with the task tool.",
  ].join("\n");
}

export class BackgroundTaskManager {
  private readonly sessionId: string;
  private readonly workdir: string;
  private readonly logDir: string;
  private readonly indexFile: string;
  private readonly onEvent?: BackgroundTaskManagerOptions["onEvent"];
  private readonly tasks = new Map<string, LiveTask>();
  private counter = 0;
  private closed = false;

  constructor(opts: BackgroundTaskManagerOptions) {
    this.sessionId = opts.sessionId;
    this.workdir = opts.workdir;
    this.onEvent = opts.onEvent;
    this.logDir = path.join(opts.sessionDir, "log", "tasks");
    this.indexFile = path.join(this.logDir, "index.json");
    this.load();
  }

  private load(): void {
    let rows: BackgroundTaskRecord[] = [];
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.indexFile, "utf8"));
      if (Array.isArray(parsed)) rows = parsed as BackgroundTaskRecord[];
    } catch {
      // No prior tasks.
    }
    for (const row of rows) {
      if (!row || typeof row.id !== "string" || !TASK_ID_PATTERN.test(row.id)) continue;
      // A task recorded as running when this process did not start it is gone with the old service.
      const record: BackgroundTaskRecord = row.status === "running"
        ? { ...row, status: "interrupted", endedAt: row.endedAt ?? Date.now(), stopReason: "shutdown" }
        : row;
      this.tasks.set(record.id, { record, child: null, stream: null, bytes: 0, truncated: false, waiters: [] });
    }
    if (rows.some((row) => row.status === "running")) this.persist();
  }

  private persist(): void {
    try {
      fs.mkdirSync(this.logDir, { recursive: true });
      const rows = [...this.tasks.values()].map((live) => live.record);
      fs.writeFileSync(this.indexFile, JSON.stringify(rows, null, 2), "utf8");
    } catch {
      // The history file is a convenience for the page; a failure here must not stop tasks.
    }
  }

  private nextId(): string {
    for (;;) {
      this.counter += 1;
      const id = `bg-${Date.now().toString(36)}${this.counter}`;
      if (!this.tasks.has(id)) return id;
    }
  }

  private emit(type: "started" | "ended", task: BackgroundTaskRecord): void {
    try { this.onEvent?.({ type, task: { ...task } }); } catch { /* a listener failure must not stop cleanup */ }
  }

  start(command: string, description: string, env: Record<string, string>): BackgroundTaskStartOutcome {
    if (this.closed) return { ok: false, text: "[task] the service is shutting down; nothing was started." };
    const trimmed = command.trim();
    if (!trimmed) return { ok: false, text: "[task] bash: missing command; nothing was started." };
    const blocked = blockedNetworkHosts(trimmed);
    if (blocked.length > 0) {
      return {
        ok: false,
        text: `[task] network access blocked: ${blocked.map((host) => `"${host}"`).join(", ")} is not on the network allowlist (NEXON_NETWORK_ALLOWLIST); nothing was started.`,
      };
    }
    let shell: string;
    try {
      shell = resolveTrustedBinary("bash", this.workdir);
    } catch (error) {
      return { ok: false, text: `[task] ${messageOf(error)}` };
    }
    const id = this.nextId();
    const logPath = path.join(this.logDir, `${id}.log`);
    fs.mkdirSync(this.logDir, { recursive: true });
    const record: BackgroundTaskRecord = {
      id, command: trimmed, description: String(description ?? "").trim().slice(0, 200),
      logPath, startedAt: Date.now(), status: "running",
    };
    const stream = fs.createWriteStream(logPath, { flags: "w" });
    stream.on("error", () => { /* a log write failure must not crash the service */ });
    let child: ChildProcess;
    try {
      child = spawnTaskShell(shell, trimmed, this.workdir, env);
    } catch (error) {
      stream.end();
      return { ok: false, text: `[task] could not start bash: ${messageOf(error)}` };
    }
    const live: LiveTask = { record, child, stream, bytes: 0, truncated: false, waiters: [] };
    this.tasks.set(id, live);
    const append = (chunk: Buffer): void => {
      if (live.truncated) return;
      const remaining = MAX_TASK_LOG_BYTES - live.bytes;
      if (chunk.length > remaining) {
        if (remaining > 0) stream.write(chunk.subarray(0, remaining));
        live.bytes = MAX_TASK_LOG_BYTES;
        live.truncated = true;
        stream.write(`\n[nexon] output truncated after ${MAX_TASK_LOG_BYTES} bytes; further output is not kept.\n`);
        return;
      }
      live.bytes += chunk.length;
      stream.write(chunk);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", (error) => {
      append(Buffer.from(`[nexon] bash spawn error: ${messageOf(error)}\n`, "utf8"));
      this.finish(live, undefined, "failed");
    });
    child.on("exit", (code) => {
      if (live.record.status !== "running") return;
      if (live.record.stopReason) this.finish(live, code ?? undefined, "stopped");
      else if (code === 0) this.finish(live, 0, "exited");
      else this.finish(live, code ?? undefined, "failed");
    });
    this.persist();
    this.emit("started", record);
    return {
      ok: true,
      task: { ...record },
      text: [
        `Command running in background with ID: ${id}.`,
        `Output is being written to: ${logPath}`,
        "You will be notified when it completes; do not poll it with sleep or repeated reads.",
        `Use the task tool with {"action":"output","task_id":"${id}"} to check output or {"action":"stop","task_id":"${id}"} to stop it.`,
      ].join("\n"),
    };
  }

  private finish(live: LiveTask, exitCode: number | undefined, status: "exited" | "failed" | "stopped"): void {
    if (live.record.status !== "running") return;
    if (live.stopTimer) { clearTimeout(live.stopTimer); live.stopTimer = undefined; }
    live.record.endedAt = Date.now();
    // Only a numeric code observed from the child is recorded; a signal kill leaves exitCode unknown.
    if (typeof exitCode === "number") live.record.exitCode = exitCode;
    else delete live.record.exitCode;
    live.record.status = status;
    live.record.stopReason = live.record.stopReason ?? (status === "exited" ? "exited" : status === "stopped" ? "stopped_by_user" : "exited");
    // An ended task whose completion nobody consumed owes a notice; one whose output was already
    // read owes none. A record that was never asked about stays that way: nothing is backfilled.
    if (live.record.delivered !== true && live.record.notified === undefined) live.record.notified = false;
    try { live.stream?.end(); } catch { /* already closed */ }
    live.child = null;
    this.persist();
    for (const resolve of live.waiters.splice(0)) resolve({ ...live.record });
    this.emit("ended", live.record);
  }

  get(id: string): BackgroundTaskRecord | undefined {
    const live = this.tasks.get(id);
    return live ? { ...live.record } : undefined;
  }

  list(): BackgroundTaskRecord[] {
    return [...this.tasks.values()]
      .map((live) => ({ ...live.record }))
      .sort((a, b) => {
        if ((a.status === "running") !== (b.status === "running")) return a.status === "running" ? -1 : 1;
        return b.startedAt - a.startedAt;
      });
  }

  /** Tail of a task's log, bounded to `maxChars`; `truncated` says earlier output was dropped. */
  output(id: string, maxChars = 16_000): { ok: boolean; task?: BackgroundTaskRecord; text: string; truncated: boolean } {
    const live = this.tasks.get(id);
    if (!live) return { ok: false, text: `[task] no task with ID ${id}`, truncated: false };
    let text = "";
    try {
      text = fs.readFileSync(live.record.logPath, "utf8");
    } catch {
      text = "";
    }
    const limit = Math.max(200, Math.min(maxChars, MAX_LIST_OUTPUT));
    const truncated = text.length > limit;
    if (truncated) text = `…[earlier output omitted]…\n${text.slice(-limit)}`;
    return { ok: true, task: { ...live.record }, text: text || "(no output yet)", truncated };
  }

  /**
   * The consumption latch: the model read this task's output itself, so its completion needs no
   * announcement. Only an explicit read (`task` tool `output`) or a foreground delivery (`wait`)
   * reaches here; the page reading the log does not consume anything. The latch is persisted, so a
   * restart cannot announce the same completion twice.
   */
  consume(id: string): boolean {
    const live = this.tasks.get(id);
    if (!live) return false;
    if (live.record.delivered === true) return true;
    live.record.delivered = true;
    this.persist();
    return true;
  }

  /** The completion notice of this task was delivered; it is never delivered again. */
  markNotified(id: string): boolean {
    const live = this.tasks.get(id);
    if (!live) return false;
    if (live.record.notified === true) return true;
    live.record.notified = true;
    this.persist();
    return true;
  }

  /** Ended tasks whose completion notice is still owed, oldest first. */
  undelivered(): BackgroundTaskRecord[] {
    return [...this.tasks.values()]
      .map((live) => ({ ...live.record }))
      .filter((row) => row.status !== "running" && row.notified === false && row.delivered !== true)
      .sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt));
  }

  /** Wait until a task ends or `timeoutMs` elapses; resolves with its record. */
  async wait(id: string, timeoutMs: number, signal?: AbortSignal): Promise<BackgroundTaskRecord | null> {
    const live = this.tasks.get(id);
    if (!live) return null;
    if (live.record.status !== "running") {
      // A foreground wait delivers the completion, however it ended.
      this.consume(id);
      return { ...live.record };
    }
    return await new Promise((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (live.record.status !== "running") this.consume(id);
        resolve({ ...live.record });
      };
      const onAbort = (): void => finish();
      const timer = setTimeout(finish, Math.max(0, timeoutMs));
      timer.unref?.();
      live.waiters.push(finish);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) finish();
    });
  }

  /**
   * Stop one running task; kills only the process handle this manager started and settles when the
   * process actually exits. Concurrent callers share one settlement and keep the first reason.
   */
  async stop(id: string, by: "model" | "user"): Promise<{ ok: boolean; task?: BackgroundTaskRecord; text: string }> {
    const live = this.tasks.get(id);
    if (!live) return { ok: false, text: `[task] no task with ID ${id}` };
    if (live.record.status !== "running") {
      return { ok: true, task: { ...live.record }, text: `[task] ${id} is not running (${live.record.status}).` };
    }
    if (!live.stopping) {
      live.record.stopReason = by === "model" ? "stopped_by_model" : "stopped_by_user";
      this.persist();
      live.stopping = new Promise<BackgroundTaskRecord | null>((resolve) => {
        let settled = false;
        const settle = (record: BackgroundTaskRecord | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(record);
        };
        // Backstop: a process that still has not exited after escalation is reported as a failed stop.
        const timer = setTimeout(() => {
          live.stopping = undefined;
          live.record.stopReason = undefined;
          this.persist();
          settle(null);
        }, 10_000);
        timer.unref?.();
        const onEnded = (record: BackgroundTaskRecord) => settle(record);
        live.waiters.push(onEnded);
        if (!this.kill(live)) {
          // Nothing could be signalled (or the process already exited). Drop the pending state now.
          live.waiters = live.waiters.filter((entry) => entry !== onEnded);
          live.stopping = undefined;
          if (live.record.status === "running") {
            live.record.stopReason = undefined;
            this.persist();
          }
          settle(null);
        }
      });
    }
    const task = await live.stopping;
    if (!task || task.status === "running") {
      return { ok: false, task: { ...live.record }, text: `[task] failed to stop ${id}: it is still running.` };
    }
    return { ok: true, task, text: `[task] ${id} stopped (${task.status}).` };
  }

  /** Send a termination request to the live process group/handle. Returns false when nothing can be signalled. */
  private kill(live: LiveTask): boolean {
    const child = live.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return false;
    const pid = child.pid;
    if (pid === undefined) {
      try { return child.kill("SIGKILL"); } catch { return false; }
    }
    if (process.platform === "win32") {
      return killTaskShell(child);
    }
    let sent = false;
    try { process.kill(-pid, "SIGTERM"); sent = true; } catch {
      try { sent = child.kill("SIGTERM"); } catch { sent = false; }
    }
    live.stopTimer = setTimeout(() => {
      if (live.record.status !== "running") return;
      try { process.kill(-pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } }
    }, 1000);
    live.stopTimer.unref?.();
    return sent;
  }

  /**
   * Service shutting down: stop every running task with a synchronous tree kill so no dev server
   * outlives the app. Safe to call from an exit path or an async shutdown.
   */
  shutdown(): void {
    if (this.closed) return;
    this.closed = true;
    for (const live of this.tasks.values()) {
      if (live.record.status !== "running") continue;
      live.record.stopReason = "shutdown";
      const child = live.child;
      const pid = child?.pid;
      if (child && pid !== undefined && child.exitCode === null && child.signalCode === null) {
        if (process.platform === "win32") {
          killTaskShell(child);
        } else {
          try { process.kill(-pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } }
        }
      }
      this.finish(live, undefined, "stopped");
    }
  }
}

export function isBackgroundTaskId(id: unknown): id is string {
  return typeof id === "string" && TASK_ID_PATTERN.test(id);
}
