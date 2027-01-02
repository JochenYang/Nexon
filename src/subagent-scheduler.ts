import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Identity of this host process. Every run registration this process writes carries it, so a
 * later process can tell a run this host used to own from an external run a CLI command started.
 * It is an observation label only: a registration file is something a command can write, so
 * nothing in it is ever taken as authority over a run.
 */
export const HOST_ID = crypto.randomBytes(8).toString("hex");

export type ManagedRunStatus = "running" | "stopped" | "done" | "failed" | "interrupted";

/** How many sub-agent executions one root conversation may run at once; the rest wait. */
export const MAX_CONCURRENT_SUBAGENTS = 3;
/** Requests kept out of the sub-agent pool for the main session's review and final answer. */
export const REVIEW_RESERVE_REQUESTS = 3;
/** A task that named no budget reserves at most this many requests, so it cannot starve others. */
export const DEFAULT_TASK_REQUESTS = 8;
/** A task that named no token budget reserves at most this many tokens. */
export const DEFAULT_TASK_TOKENS = 200_000;

/**
 * Process-level workspace write locks, keyed by the workspace's real path. Two conversations (or
 * two sub-agents under different controllers) writing the same folder share one lock, so writers
 * take turns even across conversations. Main-session tools and shell writes are not yet routed
 * through this lock.
 */
interface WorkspaceLockState {
  holder: string | null;
  waiters: Array<{ owner: string; resolve: (value: "granted" | "aborted") => void; signal?: AbortSignal; onAbort?: () => void }>;
}
const workspaceLocks = new Map<string, WorkspaceLockState>();
function workspaceLockFor(key: string): WorkspaceLockState {
  let state = workspaceLocks.get(key);
  if (!state) {
    state = { holder: null, waiters: [] };
    workspaceLocks.set(key, state);
  }
  return state;
}

export interface SubagentBudgetLimits {
  /** Total model requests allowed to sub-agents per conversation; 0 means no limit. */
  requests: number;
  /** Total input+output tokens allowed to sub-agents per conversation; 0 means no limit. */
  tokens: number;
  /** Requests of the request cap kept for the main session itself. */
  reviewReserveRequests: number;
}

export interface SubagentBudgetGrant {
  granted: boolean;
  requests: number;
  tokens: number;
  clamped?: boolean;
  reason?: string;
}

interface RunBudget {
  reservedRequests: number;
  reservedTokens: number;
  spentRequests: number;
  spentTokens: number;
  spentCostUsd: number;
  settled: boolean;
}

/** One execution of a sub-agent, as this process holds it. A continuation is a new runId. */
export interface ManagedRunInfo {
  runId: string;
  agentId: string;
  startedAt: number;
  /** Ends the execution the way a stopped turn does. */
  interrupt: () => void;
  status: ManagedRunStatus;
  /** Whether this run holds one of the concurrent slots. */
  slotHeld?: boolean;
  /** Whether this run holds the workspace write lock. */
  writeHeld?: boolean;
  /** Whether the run actually started its model execution (admitted past slots and write lock). */
  started?: boolean;
}

/** A fresh run id: each execution of a sub-agent (first run or continuation) gets its own. */
export function newRunId(): string {
  return `run_${crypto.randomBytes(6).toString("hex")}`;
}

/**
 * The per-root-session registry of sub-agent executions this process owns.
 *
 * The scheduler holds the only authority over a managed run's identity and terminal state: the
 * first terminal recorded wins and later stop requests or late reports cannot relabel it. Runs
 * started by another process (a CLI command) never enter this map — they stay observable through
 * their registration files and stop request file, with no send/continue/budget authority.
 */
/** A small map of relative file path -> size/mtime for a run's workspace baseline comparison. */
export type WorkspaceSnapshotMap = Map<string, string>;

/** Capture relative file sizes + mtimes under a folder, skipping session metadata and .git. */
export function captureWorkspaceSnapshot(root: string, exclude: readonly string[] = []): WorkspaceSnapshotMap {
  const skip = new Set([".git", "node_modules", ".nexon-session", ...exclude.map((p) => path.resolve(p))]);
  const out = new Map<string, string>();
  const walk = (dir: string, rel: string, budget: { n: number }): void => {
    if (budget.n++ > 20_000) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (skip.has(entry.name) || skip.has(path.join(dir, entry.name))) continue;
      const full = path.join(dir, entry.name);
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, r, budget);
      else if (entry.isFile()) {
        try {
          const st = fs.statSync(full);
          out.set(r, `${st.size}:${Math.floor(st.mtimeMs)}`);
        } catch { /* vanished mid-walk */ }
      }
    }
  };
  walk(root, "", { n: 0 });
  return out;
}

/** Paths added, removed or modified since `baseline` (capped for prompt display). */
export function workspaceSnapshotDiff(baseline: WorkspaceSnapshotMap, root: string, exclude: readonly string[] = []): string[] {
  const current = captureWorkspaceSnapshot(root, exclude);
  const changed = new Set<string>();
  for (const [file, sig] of current) {
    if (baseline.get(file) !== sig) changed.add(file);
  }
  for (const file of baseline.keys()) {
    if (!current.has(file)) changed.add(`${file} (removed)`);
  }
  return [...changed].sort().slice(0, 200);
}

export class SubagentScheduler {
  private readonly runs = new Map<string, ManagedRunInfo>();
  private readonly currentByAgent = new Map<string, string>();
  private readonly maxConcurrent: number;
  private activeSlots = 0;
  private readonly slotWaiters: Array<{ runId: string; resolve: (value: "granted" | "aborted") => void; signal?: AbortSignal; onAbort?: () => void }> = [];
  private readonly instanceId = crypto.randomBytes(6).toString("hex");
  private workspaceKey: string | undefined;

  /** Bind the shared workspace lock to this folder (called once with the effective workdir). */
  setWorkspace(workspace: string): void {
    let resolved = path.resolve(workspace);
    try { resolved = fs.realpathSync(resolved); } catch { /* a workspace that is not there yet */ }
    this.workspaceKey = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  }
  /** Conversation-level sub-agent budget: limits, reservations held by active runs, settled totals. */
  private limits: SubagentBudgetLimits = { requests: 0, tokens: 0, reviewReserveRequests: REVIEW_RESERVE_REQUESTS };
  private readonly budgets = new Map<string, RunBudget>();
  private settledRequests = 0;
  private settledTokens = 0;
  private settledCostUsd = 0;

  /** Set the conversation's caps; limits are re-read from settings at every dispatch. */
  setBudgetLimits(partial: Partial<SubagentBudgetLimits>): void {
    this.limits = {
      requests: Math.max(0, Math.floor(partial.requests ?? this.limits.requests)),
      tokens: Math.max(0, Math.floor(partial.tokens ?? this.limits.tokens)),
      reviewReserveRequests: Math.max(0, Math.floor(partial.reviewReserveRequests ?? this.limits.reviewReserveRequests)),
    };
  }

  private activeReservedRequests(): number {
    let total = 0;
    for (const budget of this.budgets.values()) if (!budget.settled) total += budget.reservedRequests;
    return total;
  }

  private activeReservedTokens(): number {
    let total = 0;
    for (const budget of this.budgets.values()) if (!budget.settled) total += budget.reservedTokens;
    return total;
  }

  /**
   * Reserve budget for one run before it starts. Availability excludes settled usage, active
   * reservations and the reserve kept for the main session. A smaller grant than asked is returned
   * clamped rather than refused; zero availability refuses the dispatch.
   */
  reserveBudget(runId: string, request: { requests?: number; tokens?: number } = {}): SubagentBudgetGrant {
    const existing = this.budgets.get(runId);
    if (existing) {
      return { granted: true, requests: existing.reservedRequests, tokens: existing.reservedTokens };
    }
    let grantedRequests = 0;
    let grantedTokens = 0;
    let clamped = false;
    if (this.limits.requests > 0) {
      const available = Math.max(0, this.limits.requests - this.limits.reviewReserveRequests - this.settledRequests - this.activeReservedRequests());
      if (available <= 0) {
        return {
          granted: false, requests: 0, tokens: 0,
          reason: `the conversation's sub-agent request budget (${this.limits.requests}) is spent; ${this.limits.reviewReserveRequests} requests stay reserved for the main session's review and final answer`,
        };
      }
      const wanted = Math.max(1, Math.floor(request.requests ?? Math.min(available, DEFAULT_TASK_REQUESTS)));
      grantedRequests = Math.min(wanted, available);
      if (grantedRequests < wanted) clamped = true;
    } else if (request.requests !== undefined) {
      // No conversation cap, but the task itself named a request budget: honor it as a cap.
      grantedRequests = Math.max(1, Math.floor(request.requests));
    }
    if (this.limits.tokens > 0) {
      const availableTokens = Math.max(0, this.limits.tokens - this.settledTokens - this.activeReservedTokens());
      if (availableTokens <= 0) {
        return { granted: false, requests: 0, tokens: 0, reason: "the conversation's sub-agent token budget is spent" };
      }
      const wantedTokens = Math.max(1, Math.floor(request.tokens ?? Math.min(availableTokens, DEFAULT_TASK_TOKENS)));
      grantedTokens = Math.min(wantedTokens, availableTokens);
      if (grantedTokens < wantedTokens) clamped = true;
    } else if (request.tokens !== undefined) {
      grantedTokens = Math.max(1, Math.floor(request.tokens));
    }
    this.budgets.set(runId, {
      reservedRequests: grantedRequests, reservedTokens: grantedTokens,
      spentRequests: 0, spentTokens: 0, spentCostUsd: 0, settled: false,
    });
    return { granted: true, requests: grantedRequests, tokens: grantedTokens, ...(clamped ? { clamped: true } : {}) };
  }

  /**
   * Check whether one more logical model call fits the run's reservation, and count it. Called
   * right before each model request of a managed run: a call past the grant is refused here and
   * the run reports what it already has instead of spending past its budget.
   */
  checkBudgetCall(runId: string, actual: { tokens?: number; costUsd?: number } = {}): { allowed: boolean; reason?: string } {
    const budget = this.budgets.get(runId);
    if (!budget || budget.settled) return { allowed: true };
    if (budget.reservedRequests > 0 && budget.spentRequests + 1 > budget.reservedRequests) {
      return { allowed: false, reason: `the task's request budget (${budget.reservedRequests}) is spent` };
    }
    if (budget.reservedTokens > 0 && (actual.tokens ?? budget.spentTokens) > budget.reservedTokens) {
      return { allowed: false, reason: `the task's token budget (${budget.reservedTokens}) is spent` };
    }
    budget.spentRequests += 1;
    if (actual.tokens !== undefined) budget.spentTokens = Math.max(budget.spentTokens, actual.tokens);
    if (actual.costUsd !== undefined) budget.spentCostUsd = Math.max(budget.spentCostUsd, actual.costUsd);
    return { allowed: true };
  }

  /**
   * Settle a run's budget once, using whichever is larger: what was consumed per call or what the
   * run's own counters report. A duplicate settle (retry, late report) changes nothing.
   */
  settleBudget(runId: string, actual: { requests: number; tokens: number; costUsd?: number }): boolean {
    const budget = this.budgets.get(runId);
    if (!budget || budget.settled) return false;
    budget.settled = true;
    this.settledRequests += Math.max(budget.spentRequests, Math.max(0, Math.floor(actual.requests)));
    this.settledTokens += Math.max(budget.spentTokens, Math.max(0, Math.floor(actual.tokens)));
    this.settledCostUsd += Math.max(budget.spentCostUsd, actual.costUsd ?? 0);
    return true;
  }

  /** Totals for tests and diagnostics: what has been spent and what is reserved right now. */
  budgetSummary(): { settledRequests: number; settledTokens: number; settledCostUsd: number; reservedRequests: number; reservedTokens: number } {
    return {
      settledRequests: this.settledRequests,
      settledTokens: this.settledTokens,
      settledCostUsd: this.settledCostUsd,
      reservedRequests: this.activeReservedRequests(),
      reservedTokens: this.activeReservedTokens(),
    };
  }

  constructor(opts: { maxConcurrent?: number; workspace?: string } = {}) {
    const wanted = opts.maxConcurrent ?? MAX_CONCURRENT_SUBAGENTS;
    this.maxConcurrent = Number.isInteger(wanted) && wanted >= 1 ? wanted : MAX_CONCURRENT_SUBAGENTS;
    if (opts.workspace) this.setWorkspace(opts.workspace);
  }

  /** Register a managed run as soon as its executor exists and its registration was written. */
  register(agentId: string, runId: string, interrupt: () => void): ManagedRunInfo {
    const info: ManagedRunInfo = { runId, agentId, startedAt: Date.now(), interrupt, status: "running" };
    this.runs.set(runId, info);
    this.currentByAgent.set(agentId, runId);
    return info;
  }

  /** How many executions are running or hold a slot right now. */
  runningCount(): number {
    return this.activeSlots;
  }

  /**
   * Wait for one of the concurrent slots. Resolves "granted" once the caller may start (the slot
   * is then held until the run settles); "aborted" when the stop signal fired first, in which case
   * nothing was consumed and no model request is made.
   */
  acquireSlot(runId: string, signal?: AbortSignal): Promise<"granted" | "aborted"> {
    if (signal?.aborted) return Promise.resolve("aborted");
    if (this.tryAcquireSlot(runId)) return Promise.resolve("granted");
    return new Promise((resolve) => {
      const waiter: (typeof this.slotWaiters)[number] = { runId, resolve, signal };
      const onAbort = (): void => {
        const at = this.slotWaiters.indexOf(waiter);
        if (at >= 0) this.slotWaiters.splice(at, 1);
        resolve("aborted");
      };
      waiter.onAbort = onAbort;
      signal?.addEventListener("abort", onAbort, { once: true });
      this.slotWaiters.push(waiter);
    });
  }

  /** Take a free slot without waiting; false means the caller must wait or give up. */
  tryAcquireSlot(runId: string): boolean {
    if (this.activeSlots >= this.maxConcurrent || this.slotWaiters.length > 0) return false;
    this.activeSlots += 1;
    const info = this.runs.get(runId);
    if (info) info.slotHeld = true;
    return true;
  }

  private releaseSlot(runId: string): void {
    const info = this.runs.get(runId);
    if (info?.slotHeld) {
      info.slotHeld = false;
      this.activeSlots = Math.max(0, this.activeSlots - 1);
    } else if (!info) {
      // A cleared run still gives its slot back if it had one.
      this.activeSlots = Math.max(0, this.activeSlots - 1);
    }
    this.wakeSlotWaiters();
  }

  private wakeSlotWaiters(): void {
    while (this.activeSlots < this.maxConcurrent && this.slotWaiters.length > 0) {
      const waiter = this.slotWaiters.shift()!;
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
      if (waiter.signal?.aborted) {
        waiter.resolve("aborted");
        continue;
      }
      this.activeSlots += 1;
      const info = this.runs.get(waiter.runId);
      if (info) info.slotHeld = true;
      waiter.resolve("granted");
    }
  }

  /**
   * Take the single workspace write lock for a write-capable run. Read-only runs never call this,
   * so they run beside a writer; a second writer waits until the holder settles.
   */
  /** The lock key this scheduler's writes use: the shared workspace path, or a private one. */
  private lockKey(): string {
    return this.workspaceKey ?? `local:${this.instanceId}`;
  }

  private ownerOf(runId: string): string {
    return `${this.instanceId}:${runId}`;
  }

  acquireWrite(runId: string, signal?: AbortSignal): Promise<"granted" | "aborted"> {
    if (signal?.aborted) return Promise.resolve("aborted");
    if (this.tryAcquireWrite(runId)) return Promise.resolve("granted");
    const state = workspaceLockFor(this.lockKey());
    const owner = this.ownerOf(runId);
    return new Promise((resolve) => {
      const waiter: WorkspaceLockState["waiters"][number] = { owner, resolve, signal };
      const onAbort = (): void => {
        const at = state.waiters.indexOf(waiter);
        if (at >= 0) state.waiters.splice(at, 1);
        resolve("aborted");
      };
      waiter.onAbort = onAbort;
      signal?.addEventListener("abort", onAbort, { once: true });
      state.waiters.push(waiter);
    });
  }

  /** Take the free write lock without waiting. */
  tryAcquireWrite(runId: string): boolean {
    const state = workspaceLockFor(this.lockKey());
    if (state.holder !== null || state.waiters.length > 0) return false;
    state.holder = this.ownerOf(runId);
    const info = this.runs.get(runId);
    if (info) info.writeHeld = true;
    return true;
  }

  private releaseWrite(runId: string): void {
    const state = workspaceLockFor(this.lockKey());
    const owner = this.ownerOf(runId);
    const info = this.runs.get(runId);
    if (info) info.writeHeld = false;
    if (state.holder !== owner) return;
    state.holder = null;
    while (state.waiters.length > 0) {
      const waiter = state.waiters.shift()!;
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
      if (waiter.signal?.aborted) {
        waiter.resolve("aborted");
        continue;
      }
      state.holder = waiter.owner;
      waiter.resolve("granted");
      break;
    }
  }

  /** Who holds the workspace write lock right now, if anyone. */
  writeOwner(): string | null {
    return workspaceLockFor(this.lockKey()).holder;
  }

  /** Take the shared workspace write lock for a main-session tool call. */
  acquireMainWrite(owner: string, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    const state = workspaceLockFor(this.lockKey());
    if (state.holder === null && state.waiters.length === 0) {
      state.holder = owner;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const waiter: WorkspaceLockState["waiters"][number] = {
        owner, resolve: (value) => resolve(value === "granted"), signal,
      };
      const onAbort = (): void => {
        const at = state.waiters.indexOf(waiter);
        if (at >= 0) state.waiters.splice(at, 1);
        resolve(false);
      };
      waiter.onAbort = onAbort;
      signal?.addEventListener("abort", onAbort, { once: true });
      state.waiters.push(waiter);
    });
  }

  /** Release a main-session write lock and hand it to the next waiter. */
  releaseMainWrite(owner: string): void {
    const state = workspaceLockFor(this.lockKey());
    if (state.holder !== owner) return;
    state.holder = null;
    while (state.waiters.length > 0) {
      const waiter = state.waiters.shift()!;
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
      if (waiter.signal?.aborted) {
        waiter.resolve("aborted");
        continue;
      }
      state.holder = waiter.owner;
      waiter.resolve("granted");
      break;
    }
  }

  /** The managed execution an agent is running now, if any. */
  markStarted(runId: string): void {
    const info = this.runs.get(runId);
    if (info) info.started = true;
  }

  /** The managed run an agent is executing now, if any. */
  currentRun(agentId: string): ManagedRunInfo | null {
    const runId = this.currentByAgent.get(agentId);
    return runId === undefined ? null : this.runs.get(runId) ?? null;
  }

  has(runId: string): boolean {
    return this.runs.has(runId);
  }

  statusOf(runId: string): ManagedRunStatus | null {
    return this.runs.get(runId)?.status ?? null;
  }

  /** Look up a managed run by its runId (active or settled and not yet forgotten). */
  runById(runId: string): ManagedRunInfo | null {
    return this.runs.get(runId) ?? null;
  }

  /** Ask the executor of a managed run to stop. False when unknown or already settled. */
  stop(runId: string): boolean {
    const info = this.runs.get(runId);
    if (!info || info.status !== "running") return false;
    info.interrupt();
    return true;
  }

  /** Record the run's terminal state once; a later terminal (or stop) cannot change it. */
  /** Listeners woken as soon as any run settles or state changes (no polling for wait_agents). */
  private readonly changeListeners = new Set<() => void>();

  /** Subscribe to run-state changes; returns an unsubscribe function. */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  }

  private notifyChange(): void {
    for (const listener of [...this.changeListeners]) {
      try { listener(); } catch { /* a listener never blocks settlement */ }
    }
  }

  settle(runId: string, status: ManagedRunStatus): boolean {
    const info = this.runs.get(runId);
    if (!info || info.status !== "running") return false;
    info.status = status;
    if (this.currentByAgent.get(info.agentId) === runId) this.currentByAgent.delete(info.agentId);
    this.releaseWrite(runId);
    this.releaseSlot(runId);
    this.notifyChange();
    return true;
  }

  /** Drop a settled run from the registry; its registration file remains the record. */
  forget(runId: string): void {
    const info = this.runs.get(runId);
    if (!info) return;
    if (this.currentByAgent.get(info.agentId) === runId) this.currentByAgent.delete(info.agentId);
    this.runs.delete(runId);
  }

  /** Interrupt every running managed run (closing the conversation). */
  stopAll(): void {
    for (const info of this.runs.values()) {
      if (info.status === "running") info.interrupt();
    }
  }

  /** Interrupt and forget every run (a cleared conversation or a disposed host). */
  clear(): void {
    this.stopAll();
    for (const runId of [...this.runs.keys()]) {
      this.releaseWrite(runId);
      this.releaseSlot(runId);
    }
    this.runs.clear();
    this.currentByAgent.clear();
    this.budgets.clear();
    this.settledRequests = 0;
    this.settledTokens = 0;
    this.settledCostUsd = 0;
    // Waiters still waiting belong to runs that are gone; let them settle as aborted.
    for (const waiter of this.slotWaiters.splice(0)) {
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
      waiter.resolve("aborted");
    }
    // The shared write lock's waiters are only removed on abort; abort signals fire via stopAll.
  }
}
