/**
 * Code index: one manager per process, one worker thread per authorised project folder.
 *
 * The manager owns every index under `<home>/code-index/indexes/`, starts a project's worker only
 * after the caller has checked the folder is trusted, and never walks up to a parent repository
 * (the session's own folder is the root). A project's worker is reused by every session on the
 * same folder; builds run one at a time across projects so a large repository cannot saturate
 * the machine.
 *
 * What the model sees is read-only: `lookup`, `map` and `status` never change settings or delete
 * another project's index. Refreshing, rebuilding and deleting are the person's actions in the
 * settings page, which call the manager's administrative methods.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";

import { codeIndexCapability, engineRoot } from "./engine.js";
import { codeIndexSettings } from "./settings.js";
import { checkWorkdirPath, isScratch, isTrusted, loadSettings } from "../session.js";
import { gitEnvironment, resolveTrustedBinary } from "../trusted-bin.js";

export type CodeIndexToolName = "code_index_status" | "code_index_lookup" | "code_index_map";

export interface CodeIndexConfig {
  autoIndex: boolean;
  minFilesToAutoIndex: number;
  maxFiles: number;
  exclude: string[];
  maxIdleDays: number;
  maxTotalMB: number;
}

export interface CodeIndexStatus {
  state: string;
  reason: string | null;
  reasonDetail: string | null;
  filesTotal: number;
  filesDone: number;
  symbols: number;
  building: boolean;
  syncing: boolean;
  dirty: number;
  parseErrors: number;
  error?: string | null;
  indexedAt?: number;
  stale?: number;
}

export interface CodeIndexEntry {
  key: string;
  root: string | null;
  state: string;
  files: number;
  filesDone: number;
  symbols: number;
  bytes: number;
  lastUsedAt: number;
  inUse: boolean;
  orphan: boolean;
  error?: string;
}

/** The session-facing state: what the composer status chip and the settings page show. */
export interface CodeIndexProjectView {
  /** Whether indexing may run for this session's folder at all, and why not. */
  indexed: boolean;
  reason: string;
  root: string;
  key: string;
  capability: { ok: boolean; reason: string };
  status: CodeIndexStatus | null;
  /** Whether this project has a worker loaded in memory now. */
  active: boolean;
}

export interface CodeIndexStoreView {
  dir: string;
  entries: CodeIndexEntry[];
  policy: { maxIdleDays: number; maxTotalMB: number };
}

export class CodeIndexRuntimeError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = "CodeIndexRuntimeError";
    this.code = code;
  }
}

interface WorkerReply {
  type: "reply";
  id: number;
  ok: boolean;
  value?: unknown;
  error?: string;
}

interface WorkerProgress {
  type: "progress";
  progress: { filesTotal?: number; filesDone?: number; state?: string };
}

interface WorkerPermit {
  type: "permit-acquire" | "permit-release";
}

type ProgressListener = (progress: { filesTotal: number; filesDone: number; state: string }) => void;

/** Idle projects whose worker is reclaimed after this long without a query or refresh. */
const IDLE_WORKER_MS = 10 * 60_000;
/** How many project workers may stay warm at once; the rest are reclaimed when idle. */
const MAX_WARM_PROJECTS = 3;

/**
 * One project's worker connection. Requests are numbered and resolved by id; a worker that dies
 * rejects everything in flight so a caller never waits forever, and the next request starts a
 * fresh worker (the index on disk is recovered by the engine).
 */
class ProjectWorker {
  readonly root: string;
  readonly key: string;
  readonly configKey: string;
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>();
  private starting: Promise<void> | null = null;
  private closed = false;
  private readonly listeners = new Set<ProgressListener>();
  private lastProgress: { filesTotal: number; filesDone: number; state: string } | null = null;
  /** The moment of the last query/refresh/dirty mark; status polls do not count as use. */
  private lastUsedAt = Date.now();

  private waitForPrior: Promise<void> | null;

  constructor(
    root: string,
    key: string,
    private readonly dataDir: string,
    private readonly config: CodeIndexConfig,
    private readonly onPermitAcquire: () => void,
    private readonly onPermitRelease: () => void,
    waitForPrior: Promise<void> | null = null,
  ) {
    this.root = root;
    this.key = key;
    this.configKey = JSON.stringify(config);
    this.lastUsedAt = Date.now();
    this.waitForPrior = waitForPrior;
  }

  /** Whether this worker holds requests in flight (it must not be reclaimed then). */
  busy(): boolean {
    return this.pending.size > 0 || this.starting !== null;
  }

  /** Whether this worker has been idle past the limit. */
  idleFor(now: number): number {
    return now - this.lastUsedAt;
  }

  isClosed(): boolean {
    return this.closed;
  }

  lastUsed(): number {
    return this.lastUsedAt;
  }

  /** Ask the worker (outside the request queue) to take the cross-project build permit. */
  grantBuildPermit(): void {
    this.worker?.postMessage({ type: "permit-grant" });
  }

  onProgress(listener: ProgressListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  progress(): { filesTotal: number; filesDone: number; state: string } | null {
    return this.lastProgress;
  }

  private async ensureStarted(): Promise<void> {
    if (this.closed) throw new CodeIndexRuntimeError("the code index worker is closed", "closed");
    if (this.worker) return;
    this.starting ??= this.start().finally(() => { this.starting = null; });
    await this.starting;
    if (this.closed) throw new CodeIndexRuntimeError("the code index worker is closed", "closed");
  }

  /**
   * The engine config for this project: the person's index options plus the host-resolved git
   * binary and cleaned git environment, so the engine never resolves git from the folder or runs
   * repository-configured helpers (hooks, fsmonitor) when listing files.
   */
  private runtimeConfig(): Record<string, unknown> {
    let gitPath: string | null = null;
    let gitEnv: Record<string, string> | null = null;
    try {
      gitPath = resolveTrustedBinary("git", this.root);
      const env = gitEnvironment(undefined, this.root);
      gitEnv = {};
      for (const [key, value] of Object.entries(env)) {
        if (typeof value === "string") gitEnv[key] = value;
      }
    } catch {
      gitPath = null;
      gitEnv = null;
    }
    return { ...this.config, gitPath, gitEnv };
  }

  /** A lock file this process left behind (worker crashed or was terminated) is ours to remove. */
  private releaseOwnLock(): void {
    const file = path.join(this.dataDir, "indexes", this.key, "lock");
    try {
      if (fs.readFileSync(file, "utf8").trim() === String(process.pid)) fs.rmSync(file, { force: true });
    } catch {
      // absent or unreadable: nothing to release
    }
  }

  private async start(): Promise<void> {
    // A replaced worker of the same project may still be shutting down (its build in flight or
    // its database handle open): wait for it before touching the lock or opening the database.
    if (this.waitForPrior) {
      await this.waitForPrior.catch(() => undefined);
      this.waitForPrior = null;
    }
    this.releaseOwnLock();
    return new Promise((resolve, reject) => {
      const root = engineRoot();
      if (root === null) {
        reject(new CodeIndexRuntimeError("the code-index engine resources are missing from this installation", "unavailable"));
        return;
      }
      let worker: Worker;
      try {
        worker = new Worker(new URL("./engine-worker.js", import.meta.url), {
          workerData: { mode: "project", engineRoot: root, root: this.root, dataDir: this.dataDir, config: this.runtimeConfig() },
          resourceLimits: { maxOldGenerationSizeMb: 1024 },
        });
      } catch (err) {
        reject(new CodeIndexRuntimeError(`cannot start the code-index worker (${err instanceof Error ? err.message : String(err)})`, "start-failed"));
        return;
      }
      let settled = false;
      const readyTimer = setTimeout(() => {
        if (!settled) fail(new CodeIndexRuntimeError("the code-index worker did not start in time", "start-timeout"));
      }, 30_000);
      const fail = (err: Error): void => {
        if (!settled) {
          settled = true;
          clearTimeout(readyTimer);
          try { void worker.terminate(); } catch { /* already gone */ }
          reject(err);
        }
        this.crash(err);
      };
      worker.once("message", (message: unknown) => {
        const row = message as { type?: string } | null;
        if (row?.type === "ready" && !settled) {
          settled = true;
          clearTimeout(readyTimer);
          if (this.closed) {
            try { void worker.terminate(); } catch { /* already gone */ }
            reject(new CodeIndexRuntimeError("the code index worker is closed", "closed"));
            return;
          }
          this.worker = worker;
          // The worker must not keep a short-lived process (a one-off CLI run, a test) alive
          // between requests; a pending request refs it and the last reply unrefs it again.
          if (this.pending.size === 0) worker.unref?.();
          resolve();
        }
      });
      worker.on("message", (message: unknown) => {
        if (settled && this.worker !== worker) return;
        const row = message as WorkerReply | WorkerProgress | WorkerPermit | null;
        if (row?.type === "permit-acquire") {
          this.onPermitAcquire();
          return;
        }
        if (row?.type === "permit-release") {
          this.onPermitRelease();
          return;
        }
        if (row?.type === "progress") {
          const p = row.progress;
          this.lastProgress = {
            filesTotal: Number(p.filesTotal) || 0,
            filesDone: Number(p.filesDone) || 0,
            state: typeof p.state === "string" ? p.state : "building",
          };
          for (const listener of this.listeners) {
            try { listener(this.lastProgress); } catch { /* a listener's failure is its own */ }
          }
          return;
        }
        if (row?.type === "reply") {
          const pending = this.pending.get(row.id);
          if (!pending) return;
          this.pending.delete(row.id);
          clearTimeout(pending.timer);
          if (this.pending.size === 0) this.worker?.unref?.();
          if (row.ok) pending.resolve(row.value);
          else pending.reject(new CodeIndexRuntimeError(row.error ?? "code-index worker error", "worker"));
        }
      });
      worker.once("error", (err: Error) => {
        if (settled && this.worker !== worker) return;
        fail(new CodeIndexRuntimeError(`the code-index worker failed (${err.message})`, "worker-failed"));
      });
      worker.once("exit", (code: number) => {
        if (!settled) fail(new CodeIndexRuntimeError(`the code-index worker stopped during startup (exit ${code})`, "worker-failed"));
        else if (this.worker === worker && !this.closed) this.crash(new CodeIndexRuntimeError(`the code-index worker exited unexpectedly (exit ${code})`, "worker-crashed"));
      });
    });
  }

  private crash(err: Error): void {
    const old = this.worker;
    this.worker = null;
    this.lastProgress = null;
    if (old) {
      void old.terminate().catch(() => undefined);
      // A crashed worker will never send its permit back; tell the host so the next project can build.
      this.onPermitRelease();
    }
    this.releaseOwnLock();
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(err);
    }
  }

  async request<T>(op: string, payload: Record<string, unknown> = {}, timeoutMs = 60_000): Promise<T> {
    await this.ensureStarted();
    const worker = this.worker;
    if (!worker) throw new CodeIndexRuntimeError("the code-index worker is not running", "worker");
    // A query, refresh or dirty mark is real use; a status poll only watches.
    if (op !== "status") this.lastUsedAt = Date.now();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (this.pending.size === 0) this.worker?.unref?.();
        reject(new CodeIndexRuntimeError(`the code-index worker did not answer ${op} in time`, "timeout"));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject, timer });
      worker.ref?.();
      worker.postMessage({ id, op, ...payload });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    // A worker still starting must be waited for, or it would come up after close returned and
    // outlive the manager.
    await this.starting?.catch(() => undefined);
    const worker = this.worker;
    if (!worker) {
      this.releaseOwnLock();
      this.crash(new CodeIndexRuntimeError("the code index worker is closed", "closed"));
      return;
    }
    worker.ref?.();
    // Ask the worker to close its indexer (database handle and lock) before terminating it.
    try {
      const id = this.nextId++;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3000);
        this.pending.set(id, {
          resolve: () => { clearTimeout(timer); resolve(); },
          reject: () => { clearTimeout(timer); resolve(); },
          timer,
        });
        worker.postMessage({ id, op: "close" });
      });
    } catch {
      // The terminate below still ends it.
    }
    this.worker = null;
    try { await worker.terminate(); } catch { /* already gone */ }
    this.releaseOwnLock();
    this.crash(new CodeIndexRuntimeError("the code index worker is closed", "closed"));
  }
}

function foldPath(value: string): string {
  const p = path.resolve(value).split(path.sep).join("/").replace(/\/+$/, "");
  return process.platform === "win32" ? p.toLowerCase() : p;
}

/** Why a folder is never indexed, or null when it may be. */
export function scopeRefusal(root: string, home: string): string | null {
  // Lexical validation first: a UNC share, device path or relative path must never reach a
  // filesystem call (a remote path can block the event loop while Windows resolves it).
  const checked = checkWorkdirPath(root);
  if (!checked.ok) return checked.error;
  root = checked.cwd;
  // Rules that depend on the path alone are judged before touching the disk: a store or scratch
  // folder that does not exist yet is still refused for what it is.
  const lexical = foldPath(root);
  const parsed = path.parse(path.resolve(root));
  if (lexical === foldPath(parsed.root)) return "a drive root is never indexed";
  if (lexical === foldPath(home)) return "a home folder is never indexed";
  if (lexical.includes("/.nexon/workspaces/") || lexical.endsWith("/.nexon/workspaces")) return "a temporary workspace is never indexed";
  const storeLexical = foldPath(path.join(home, "code-index"));
  if (lexical === storeLexical || lexical.startsWith(`${storeLexical}/`)) return "the index store itself is never indexed";
  let resolved: string;
  try {
    resolved = fs.realpathSync.native(root);
  } catch {
    return "the folder does not exist";
  }
  const norm = foldPath(resolved);
  if (norm === foldPath(os.homedir()) || norm === foldPath(safeRealpath(home))) return "a home folder is never indexed";
  const store = foldPath(path.join(home, "code-index"));
  if (norm === store || norm.startsWith(`${store}/`)) return "the index store itself is never indexed";
  if (isScratch(resolved, home)) return "a temporary workspace is never indexed";
  try {
    if (!fs.statSync(resolved).isDirectory()) return "the path is not a folder";
  } catch {
    return "the folder does not exist";
  }
  return null;
}

/** Same key derivation as the engine's `projectKey`: sha256 of the normalised path, first 16 hex. */
export function projectKeyFor(root: string): string {
  const folded = foldPath(safeRealpath(root));
  return createHash("sha256").update(folded).digest("hex").slice(0, 16);
}

/**
 * The process-wide code index manager. The service creates one per Nexon home and hands it to
 * every session; a standalone CLI/TUI run creates its own for its folder.
 */
export class CodeIndexManager {
  readonly home: string;
  private readonly dir: string;
  private readonly workers = new Map<string, ProjectWorker>();
  /** A close of a replaced/reaped worker, awaited by the next worker of the same key. */
  private readonly closing = new Map<string, Promise<void>>();
  private starts = 0;
  private readonly configProvider: () => CodeIndexConfig;
  private closed = false;
  /** Project keys whose worker has a build queued or running from the settings page. */
  private readonly building = new Set<string>();
  /** Project keys whose index is being removed right now; no worker may start meanwhile. */
  private readonly removing = new Set<string>();
  /** One cross-project build permit at a time; the queue of workers waiting for it. */
  private permitHolder: ProjectWorker | null = null;
  private readonly permitQueue: ProjectWorker[] = [];
  /** Metrics for tests: how many builds held the permit at once (peak must be 1). */
  private permitPeak = 0;
  private permitGrants = 0;
  private permitActive = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly idleLimitMs: number;
  /** Short-lived cache of the store listing, so polling does not rescan the disk each time. */
  private storeCache: { at: number; value: CodeIndexStoreView } | null = null;

  constructor(options: { home: string; config?: () => CodeIndexConfig; idleLimitMs?: number }) {
    this.home = options.home;
    this.dir = path.join(options.home, "code-index");
    this.configProvider = options.config ?? (() => codeIndexSettings(loadSettings(options.home)));
    this.idleLimitMs = options.idleLimitMs ?? IDLE_WORKER_MS;
    const timer = setInterval(() => { this.reapIdleWorkers(); }, 60_000);
    timer.unref?.();
    this.idleTimer = timer;
  }

  // ---- cross-project build permit ------------------------------------------------------------

  /** A worker asked for the build permit: grant it at once when free, else queue it. */
  private requestPermit(worker: ProjectWorker): void {
    if (this.closed) return;
    // A worker already replaced or reaped must never take a permit.
    if (worker.isClosed() || this.workers.get(worker.key) !== worker) return;
    if (this.permitHolder === null && this.permitQueue.length === 0) {
      this.permitHolder = worker;
      this.permitGrants += 1;
      this.permitActive += 1;
      this.permitPeak = Math.max(this.permitPeak, this.permitActive);
      worker.grantBuildPermit();
      return;
    }
    // A duplicate acquire from the holder is ignored; any other worker queues once.
    if (this.permitHolder === worker) return;
    if (!this.permitQueue.includes(worker)) this.permitQueue.push(worker);
  }

  /** A worker finished its build (or died): pass the permit to the next waiter. */
  private releasePermit(worker: ProjectWorker): void {
    if (this.permitHolder !== worker) {
      const at = this.permitQueue.indexOf(worker);
      if (at >= 0) this.permitQueue.splice(at, 1);
      if (this.permitHolder === null && this.permitActive > 0) this.permitActive = 0;
      return;
    }
    this.permitHolder = null;
    this.permitActive = Math.max(0, this.permitActive - 1);
    let next = this.permitQueue.shift();
    while (next && (next.isClosed() || this.workers.get(next.key) !== next)) next = this.permitQueue.shift();
    if (next) {
      this.permitHolder = next;
      this.permitGrants += 1;
      this.permitActive += 1;
      this.permitPeak = Math.max(this.permitPeak, this.permitActive);
      next.grantBuildPermit();
    }
  }

  /**
   * Forget a worker that is going away (reaped, replaced, removed). A waiter leaves the queue
   * at once; a holder keeps the permit until its build ends or the thread is terminated, so no
   * other project starts a build while the old build may still be running.
   */
  private dropWorker(worker: ProjectWorker): void {
    if (this.workers.get(worker.key) === worker) this.workers.delete(worker.key);
    if (this.permitHolder !== worker) this.releasePermit(worker);
    if (this.building.has(worker.key)) this.building.delete(worker.key);
  }

  /** Remember a close in progress for its key until it settles (so a successor can await it). */
  private trackClosing(key: string, closing: Promise<void>): void {
    this.closing.set(key, closing);
    void closing.finally(() => {
      if (this.closing.get(key) === closing) this.closing.delete(key);
    });
  }

  /** Close workers that have been idle too long, and keep at most MAX_WARM_PROJECTS warm. */
  private reapIdleWorkers(): void {
    if (this.closed) return;
    const now = Date.now();
    const warm: ProjectWorker[] = [];
    for (const [key, worker] of [...this.workers]) {
      // A worker waiting for the build permit is about to build: never reclaim it.
      if (worker.busy() || this.building.has(key) || this.permitHolder === worker || this.permitQueue.includes(worker)) continue;
      if (worker.idleFor(now) > this.idleLimitMs) {
        this.workers.delete(key);
        this.dropWorker(worker);
        this.trackClosing(key, worker.close().catch(() => undefined));
      } else {
        warm.push(worker);
      }
    }
    if (warm.length > MAX_WARM_PROJECTS) {
      warm.sort((a, b) => a.lastUsed() - b.lastUsed());
      for (const worker of warm.slice(0, warm.length - MAX_WARM_PROJECTS)) {
        this.workers.delete(worker.key);
        this.dropWorker(worker);
        this.trackClosing(worker.key, worker.close().catch(() => undefined));
      }
    }
  }

  /** For tests: run the idle reaper now. */
  reapIdleNow(): void {
    this.reapIdleWorkers();
  }

  /** For tests and diagnostics: which project holds the build permit and how many wait. */
  permitState(): { holder: string | null; waiting: number; grants: number; peak: number } {
    return { holder: this.permitHolder?.key ?? null, waiting: this.permitQueue.length, grants: this.permitGrants, peak: this.permitPeak };
  }

  /** For tests: how many workers are kept warm right now. */
  warmCount(): number {
    return this.workers.size;
  }

  /** For tests: how many project workers this manager has created so far. */
  workerStarts(): number {
    return this.starts;
  }

  /** For tests: the effective idle limit in ms. */
  idleLimit(): number {
    return this.idleLimitMs;
  }

  storeDir(): string {
    return this.dir;
  }

  private keyOf(root: string): string | null {
    return scopeRefusal(root, this.home) === null ? projectKeyFor(root) : null;
  }

  /** Whether this folder may be indexed and has a running worker. */
  isActive(root: string): boolean {
    const key = this.keyOf(root);
    return key !== null && this.workers.has(key);
  }

  /** Get or start the worker for a folder; null when the folder is out of scope. */
  private worker(root: string): ProjectWorker | null {
    if (this.closed || scopeRefusal(root, this.home) !== null) return null;
    try {
      if (!isTrusted(root, this.home)) return null;
    } catch {
      return null;
    }
    const resolved = safeRealpath(root);
    const key = projectKeyFor(resolved);
    if (this.removing.has(key)) return null;
    const config = this.configProvider();
    let worker = this.workers.get(key);
    if (worker && worker.configKey !== JSON.stringify(config)) {
      // Index options changed since this worker started: close it and start one with the new
      // options on the next request (its database stays; the settings apply from here on). The
      // new worker waits for the old one's close to finish before opening the database or
      // touching the lock, so an in-flight build of the old worker is not overlapped.
      this.workers.delete(key);
      this.dropWorker(worker);
      const closing = worker.close().catch(() => undefined);
      this.trackClosing(key, closing);
      worker = undefined;
    }
    if (!worker) {
      let created: ProjectWorker | null = null;
      const prior = this.closing.get(key) ?? null;
      created = new ProjectWorker(
        resolved, key, this.dir, config,
        () => { if (created) this.requestPermit(created); },
        () => { if (created) this.releasePermit(created); },
        prior,
      );
      this.workers.set(key, created);
      this.starts += 1;
      worker = created;
    }
    return worker;
  }

  /** Whether the engine can run here; the cached capability check. */
  capability(): Promise<{ ok: boolean; reason: string }> {
    return codeIndexCapability();
  }

  /** The view one session's folder gets: scope, capability and live status. */
  async projectView(root: string): Promise<CodeIndexProjectView> {
    const capability = await this.capability();
    const refusal = scopeRefusal(root, this.home);
    const key = refusal === null ? projectKeyFor(root) : "";
    // Reading a project's view must not start a worker or create its index directory: only an
    // already running worker answers live, otherwise the stored status file is shown.
    const existing = refusal === null && capability.ok ? this.workers.get(key) ?? null : null;
    let status: CodeIndexStatus | null = null;
    if (existing) {
      const progress = existing.progress();
      let timer: NodeJS.Timeout | undefined;
      try {
        // A long build queues other requests in the worker, so an unanswered status falls back to
        // the latest build progress instead of making the chip or settings page wait on it.
        const answered = await Promise.race([
          existing.request<CodeIndexStatus>("status", {}, 15_000),
          new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 800); }),
        ]);
        if (answered) {
          status = answered;
          if (progress && progress.state === "building" && status.state === "building") {
            status = { ...status, state: "building", building: true, filesTotal: progress.filesTotal, filesDone: progress.filesDone };
          }
        } else if (progress && progress.state === "building") {
          status = {
            state: "building", reason: null, reasonDetail: null, building: true, syncing: false, dirty: 0, parseErrors: 0,
            filesTotal: progress.filesTotal, filesDone: progress.filesDone, symbols: 0,
          };
        } else {
          status = this.storedStatus(key);
        }
      } catch (err) {
        status = {
          state: "error", reason: "worker-error", reasonDetail: err instanceof Error ? err.message : String(err),
          filesTotal: 0, filesDone: 0, symbols: 0, building: false, syncing: false, dirty: 0, parseErrors: 0,
        };
      } finally {
        if (timer) clearTimeout(timer);
      }
    } else if (refusal === null && capability.ok) {
      status = this.storedStatus(key);
    }
    return {
      indexed: refusal === null && capability.ok,
      reason: refusal ?? (capability.ok ? "" : capability.reason),
      root: refusal === null ? safeRealpath(root) : root,
      key,
      capability,
      status,
      active: existing !== null,
    };
  }

  /** The status file's view for a project with no worker running; null when never indexed. */
  private storedStatus(key: string): CodeIndexStatus | null {
    if (!PROJECT_KEY.test(key)) return null;
    const dir = path.join(this.dir, "indexes", key);
    const stored = readStatusJson(path.join(dir, "status.json"));
    if (!stored) return null;
    return {
      state: typeof stored.state === "string" ? stored.state : "empty",
      reason: typeof stored.reason === "string" ? stored.reason : null,
      reasonDetail: typeof stored.reasonDetail === "string" ? stored.reasonDetail : null,
      filesTotal: Number(stored.filesTotal) || 0,
      filesDone: Number(stored.filesDone) || 0,
      symbols: Number(stored.symbols) || 0,
      building: false,
      syncing: false,
      dirty: Number(stored.stale) || 0,
      parseErrors: 0,
      error: typeof stored.error === "string" ? stored.error : null,
      indexedAt: Number(stored.indexedAt) || 0,
    };
  }

  /** Ensure the index is fresh; starts a background build when allowed (first open of a project). */
  async ensureFresh(root: string, options: { maxWaitMs?: number; force?: boolean } = {}): Promise<CodeIndexProjectView> {
    const worker = this.worker(root);
    if (worker) {
      try {
        await worker.request("fresh", { maxWaitMs: options.maxWaitMs ?? 1, force: options.force === true }, 30_000);
      } catch {
        // The view below reports the worker's state; a failed refresh must not throw out of a query.
      }
    }
    return this.projectView(root);
  }

  /** Run one of the three read-only tools against a session folder. */
  async runTool(name: CodeIndexToolName, args: unknown, root: string, signal?: AbortSignal): Promise<{ ok: boolean; text: string }> {
    if (signal?.aborted) return { ok: false, text: `[${name}] cancelled.` };
    const capability = await this.capability();
    if (!capability.ok) return { ok: false, text: `[${name}] the code index is unavailable: ${capability.reason}.` };
    const refusal = scopeRefusal(root, this.home);
    if (refusal !== null) return { ok: false, text: `[${name}] code indexing is not available for this folder: ${refusal}.` };
    if (!isTrusted(root, this.home)) return { ok: false, text: `[${name}] code indexing is not available for this folder: it is not trusted yet.` };
    const worker = this.worker(root);
    if (!worker) return { ok: false, text: `[${name}] code indexing could not start for this folder.` };
    const timeout = name === "code_index_status" ? 40_000 : 90_000;
    return worker.request<{ ok: boolean; text: string }>("tool", { args: { name, args } }, timeout);
  }

  /** A person-initiated incremental refresh from the settings page; starts a build when one is due. */
  async refresh(root: string): Promise<CodeIndexProjectView> {
    const worker = this.worker(root);
    if (worker) {
      await worker.request("fresh", { maxWaitMs: 20_000, force: true }, 60_000).catch(() => undefined);
    }
    // A folder below the auto-index thresholds stays empty on a plain refresh; a person asking
    // explicitly for a refresh expects the index to exist, so build it once here.
    const view = await this.projectView(root);
    if (view.status?.state === "empty" && view.indexed) {
      await this.rebuild(root).catch(() => undefined);
      return this.projectView(root);
    }
    return view;
  }

  /**
   * A person-initiated full rebuild from the settings page. The cross-project build permit in
   * the worker serializes it with every other project's build (automatic or manual).
   */
  rebuild(root: string): Promise<CodeIndexStatus | null> {
    const worker = this.worker(root);
    if (!worker) return Promise.resolve(null);
    const key = worker.key;
    this.building.add(key);
    return worker.request<CodeIndexStatus>("build", {}, 1_800_000).finally(() => {
      this.building.delete(key);
    });
  }

  /** Mark edited paths dirty in the project's index (used after a successful write/edit). */
  markDirty(root: string, absolutePaths: string[]): void {
    const key = this.keyOf(root);
    if (key === null) return;
    const worker = this.workers.get(key);
    if (!worker) return;
    const rels: string[] = [];
    for (const absolute of absolutePaths) {
      // The folder may be reached through an 8.3 short name or a link; the worker's root is the
      // resolved path, so the edited file is resolved the same way before taking its relative path.
      const rel = path.relative(worker.root, safeRealpath(path.resolve(absolute))).split(path.sep).join("/");
      if (rel && rel !== ".." && !rel.startsWith("../") && !path.isAbsolute(rel)) rels.push(rel);
    }
    if (rels.length === 0) return;
    // Fire and forget: a dirty mark only accelerates the next refresh; a failed mark is harmless.
    void worker.request("dirty", { paths: rels }, 10_000).catch(() => undefined);
  }

  /** Subscribe to build progress of a project; returns an unsubscribe. */
  onProgress(root: string, listener: ProgressListener): () => void {
    const worker = this.worker(root);
    return worker ? worker.onProgress(listener) : () => undefined;
  }

  /** Every index on disk with what it holds, from its status.json (no worker started). */
  listStore(): CodeIndexStoreView {
    const now = Date.now();
    if (this.storeCache !== null && now - this.storeCache.at < 5_000) return this.storeCache.value;
    const value = this.scanStore();
    this.storeCache = { at: now, value };
    return value;
  }

  /** Drop the short listing cache after a management action. */
  private invalidateStore(): void {
    this.storeCache = null;
  }

  private scanStore(): CodeIndexStoreView {
    const indexesDir = path.join(this.dir, "indexes");
    const entries: CodeIndexEntry[] = [];
    let names: fs.Dirent[] = [];
    try {
      names = fs.readdirSync(indexesDir, { withFileTypes: true });
    } catch {
      names = [];
    }
    for (const dirent of names) {
      if (!dirent.isDirectory() || !PROJECT_KEY.test(dirent.name)) continue;
      const dir = path.join(indexesDir, dirent.name);
      const status = readStatusJson(path.join(dir, "status.json"));
      const root = typeof status?.root === "string" && status.root ? status.root : null;
      const live = this.workers.get(dirent.name);
      entries.push({
        key: dirent.name,
        root,
        state: typeof status?.state === "string" ? status.state : "unknown",
        files: Number(status?.filesTotal) || 0,
        filesDone: Number(status?.filesDone) || 0,
        symbols: Number(status?.symbols) || 0,
        bytes: dirBytes(dir),
        lastUsedAt: lastUsedAt(dir, status),
        inUse: this.building.has(dirent.name) || (live !== undefined && live.progress()?.state === "building"),
        orphan: root !== null && !fs.existsSync(root),
      });
    }
    entries.sort((a, b) => a.lastUsedAt - b.lastUsedAt || a.key.localeCompare(b.key));
    const config = this.configProvider();
    return { dir: this.dir, entries, policy: { maxIdleDays: config.maxIdleDays, maxTotalMB: config.maxTotalMB } };
  }

  /**
   * Delete the index of one project (its worker is closed first so its database handle is
   * released). Refuses the project that is building right now.
   */
  async remove(root: string): Promise<{ ok: boolean; error?: string }> {
    return this.removeKey(projectKeyFor(root));
  }

  /**
   * Delete an index by its key. Used for stored entries whose project folder is gone or no longer
   * trusted: removing derived data needs no access to the folder itself.
   */
  async removeByKey(key: string): Promise<{ ok: boolean; error?: string }> {
    if (!PROJECT_KEY.test(key)) return { ok: false, error: "not an index of this store" };
    return this.removeKey(key);
  }

  /**
   * Why this index must not be deleted right now, or null when deletion may proceed: a build in
   * this process, a worker that is still shutting down, or another live process's write lock.
   */
  private removalBlock(key: string): string | null {
    if (this.building.has(key)) return "the index is being built right now; wait for it to finish";
    const live = this.workers.get(key);
    if (live?.progress()?.state === "building") return "the index is being built right now; wait for it to finish";
    if (this.closing.has(key)) return "the index is being closed right now; try again in a moment";
    if (this.lockBusy(key)) return "another Nexon process is writing this index right now; try again later";
    return null;
  }

  /**
   * Delete one index after the same checks the cleanup plan uses. The checks run before the
   * worker is closed so a lock held by another process is never torn down under it, and again
   * after the worker released its own lock in case another process took it meanwhile.
   */
  private async deleteKey(key: string): Promise<{ ok: boolean; error?: string }> {
    if (this.removing.has(key)) return { ok: false, error: "the index is being removed right now; try again in a moment" };
    const blocked = this.removalBlock(key);
    if (blocked) return { ok: false, error: blocked };
    // No new worker may start (and recreate the directory) while the removal is under way.
    this.removing.add(key);
    try {
      const worker = this.workers.get(key);
      if (worker) {
        this.workers.delete(key);
        this.dropWorker(worker);
        await worker.close();
      }
      const locked = this.removalBlock(key);
      if (locked) return { ok: false, error: locked };
      this.invalidateStore();
      return removeKeyDir(path.join(this.dir, "indexes"), key);
    } finally {
      this.invalidateStore();
      this.removing.delete(key);
    }
  }

  private async removeKey(key: string): Promise<{ ok: boolean; error?: string }> {
    return this.deleteKey(key);
  }

  /** Whether another live process currently holds this index's write lock. */
  private lockBusy(key: string): boolean {
    try {
      const text = fs.readFileSync(path.join(this.dir, "indexes", key, "lock"), "utf8").trim();
      if (text === "") return true; // a lock just being created
      const pid = Number.parseInt(text, 10);
      if (!Number.isInteger(pid) || pid <= 0) return true;
      if (pid === process.pid) return false; // our own worker's lock: handled by building/progress checks
      try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === "EPERM"; }
    } catch (err) {
      // A missing lock file means free; an unreadable one stays on the safe side (held).
      const code = (err as NodeJS.ErrnoException).code;
      return code !== "ENOENT" && code !== "ENOTDIR";
    }
  }

  /** Delete the indexes matching a cleanup policy (idle days and/or total size). */
  /** The entries a cleanup with this policy would remove; the settings preview uses the same plan. */
  sweepPlan(options: { maxIdleDays: number; maxTotalMB: number; keep?: string[] }): CodeIndexEntry[] {
    const store = this.listStore();
    const keep = new Set(options.keep ?? []);
    const now = Date.now();
    const day = 24 * 60 * 60_000;
    const ordered = [...store.entries].sort((a, b) => a.lastUsedAt - b.lastUsedAt || a.key.localeCompare(b.key));
    let total = ordered.reduce((sum, entry) => sum + entry.bytes, 0);
    const due: CodeIndexEntry[] = [];
    for (const entry of ordered) {
      if (keep.has(entry.key) || this.building.has(entry.key)) continue;
      // An index that is being built right now (a background build reports progress) is never a
      // removal candidate.
      const live = this.workers.get(entry.key);
      if (entry.inUse || live?.progress()?.state === "building") continue;
      // Another Nexon process is writing this index right now: removing its database under it
      // would tear the other process's build; leave it for a later cleanup.
      if (this.lockBusy(entry.key)) continue;
      const idle = options.maxIdleDays > 0 && now - entry.lastUsedAt > options.maxIdleDays * day;
      const over = options.maxTotalMB > 0 && total > options.maxTotalMB * 1024 * 1024;
      if (idle || over) {
        due.push(entry);
        total -= entry.bytes;
      }
    }
    return due;
  }

  async sweep(options: { maxIdleDays: number; maxTotalMB: number; keep?: string[] }): Promise<{ removed: CodeIndexEntry[]; busy: CodeIndexEntry[] }> {
    const due = this.sweepPlan(options);
    const removed: CodeIndexEntry[] = [];
    const busy: CodeIndexEntry[] = [];
    for (const entry of due) {
      const result = await this.deleteKey(entry.key);
      if (result.ok) removed.push(entry);
      else busy.push({ ...entry, error: result.error });
    }
    return { removed, busy };
  }

  /** Stop every worker (waits for close) and refuse later work. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.idleTimer) { clearInterval(this.idleTimer); this.idleTimer = null; }
    const workers = [...this.workers.values()];
    this.workers.clear();
    this.permitHolder = null;
    this.permitQueue.length = 0;
    this.storeCache = null;
    const closing = [...this.closing.values()];
    this.closing.clear();
    await Promise.allSettled([...workers.map((worker) => worker.close()), ...closing]);
  }
}

const managers = new Map<string, CodeIndexManager>();

/**
 * The manager shared by everything in this process that works on the same Nexon home: the
 * service, its sessions and sub-agents all reach the same project workers and the same build
 * queue. Different homes (profiles, tests) get their own manager.
 */
export function codeIndexManager(home: string): CodeIndexManager {
  const key = foldPath(home);
  let manager = managers.get(key);
  if (!manager) {
    manager = new CodeIndexManager({ home });
    managers.set(key, manager);
  }
  return manager;
}

/** Close and forget the manager of one Nexon home (a hub shutting down). */
export async function closeCodeIndexManager(home: string): Promise<void> {
  const key = foldPath(home);
  const manager = managers.get(key);
  if (!manager) return;
  managers.delete(key);
  await manager.close();
}

/** Test seam: close and forget every manager this process created. */
export async function closeCodeIndexManagers(): Promise<void> {
  const all = [...managers.values()];
  managers.clear();
  await Promise.allSettled(all.map((manager) => manager.close()));
}

const PROJECT_KEY = /^[0-9a-f]{16}$/;

function safeRealpath(value: string): string {
  try {
    return fs.realpathSync.native(value);
  } catch {
    return value;
  }
}

function readStatusJson(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function dirBytes(dir: string): number {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    try {
      if (entry.isDirectory()) total += dirBytes(full);
      else if (entry.isFile()) total += fs.statSync(full).size;
    } catch {
      // A file that vanished while measuring just counts as zero.
    }
  }
  return total;
}

function lastUsedAt(dir: string, status: Record<string, unknown> | null): number {
  let last = Number(status?.indexedAt) || 0;
  try { last = Math.max(last, fs.statSync(path.join(dir, "status.json")).mtimeMs); } catch { /* missing */ }
  try { last = Math.max(last, Number(fs.readFileSync(path.join(dir, "used.at"), "utf8")) || 0); } catch { /* no stamp */ }
  return last;
}

function removeKeyDir(indexesDir: string, key: string): { ok: boolean; error?: string } {
  if (!PROJECT_KEY.test(key) || path.dirname(path.resolve(path.join(indexesDir, key))) !== path.resolve(indexesDir)) {
    return { ok: false, error: "not an index of this store" };
  }
  try {
    fs.rmSync(path.join(indexesDir, key), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
