import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  nexonHome,
} from "./session.js";
import { readVersionedJson, writeVersionedJson, type StorageSchema } from "./storage-format.js";
import { redactSecretsWithCount } from "./memory.js";
import {
  checkUnattendedCwd,
  nextRunAfter,
  parseCron,
  readLedgerTail,
  runWithAgent,
  scheduleDefaultCwd,
  ScheduleTamperError,
  SCHEDULE_WATCHDOG_MS,
  summarizeError,
  type RunResult,
  type Schedule,
  type ScheduleControl,
  type ScheduledRunDelivery,
  type ScheduleOutcome,
  type ScheduleRunTelemetry,
  type TaskCompletionNotice,
} from "./scheduler.js";

/**
 * Multi-step automations persisted in `<home>/automations.json` with an append-only
 * execution ledger at `<home>/automations.log.jsonl`.
 *
 * Triggers:
 *  - `schedule`: five-field cron or `everyMinutes` (reusing the scheduler's parser & safety gate).
 *  - `manual`: run on demand from the Automations workbench.
 *  - `session_end`: triggered when a foreground session completes a turn matching `cwd` (or globally).
 */

export type AutomationTrigger = "schedule" | "manual" | "session_end";

export interface AutomationStep {
  title: string;
  prompt: string;
}

export interface Automation {
  id: string;
  name: string;
  description: string | null;
  trigger: AutomationTrigger;
  cron: string | null;
  everyMinutes: number | null;
  cwd: string | null;
  steps: AutomationStep[];
  deliver: "assistant" | null;
  enabled: boolean;
  lastRun: number | null;
  nextRun: number | null;
  lastError: string | null;
  lastOutcome: ScheduleOutcome | null;
  runCount: number;
}

export interface AutomationInput {
  id?: string;
  name: string;
  description?: string | null;
  trigger: AutomationTrigger;
  cron?: string | null;
  everyMinutes?: number | null;
  cwd?: string | null;
  steps: AutomationStep[];
  deliver?: "assistant" | null;
  enabled?: boolean;
}

export interface AutomationLedgerRow {
  id: string;
  at: number;
  outcome: ScheduleOutcome;
  trigger: AutomationTrigger;
  ms: number;
  error?: string;
  /** Working directory the run actually used. */
  cwd?: string;
}

export interface AutomationManagerOptions {
  home?: string;
  execute?: (job: Schedule, control: ScheduleControl) => Promise<string | ScheduleRunTelemetry>;
  now?: () => number;
  tickMs?: number;
  watchdogMs?: number;
  onTamper?: (reason: string, cwd: string) => void;
  deliver?: (event: ScheduledRunDelivery) => void;
  onComplete?: (notice: TaskCompletionNotice) => void;
}

export class AutomationError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "AutomationError";
    this.status = status;
  }
}

export const MAX_AUTOMATIONS = 50;
export const MAX_AUTOMATION_STEPS = 8;
const MAX_STEP_PROMPT_CHARS = 4_000;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DEFAULT_TICK_MS = 30_000;
const SESSION_END_COOLDOWN_MS = 10_000;

export function automationsFile(home = nexonHome()): string {
  return path.join(home, "automations.json");
}

/** Default working directory for automations that carry no folder and inherit none. */
export function automationDefaultCwd(home: string): string {
  return scheduleDefaultCwd(home);
}

export function automationsLogFile(home = nexonHome()): string {
  return path.join(home, "automations.log.jsonl");
}

/** The legacy root is a bare array, so its schema uses the envelope container. */
const AUTOMATIONS_STORAGE: StorageSchema<Automation[]> = {
  name: "automations.json",
  currentVersion: 1,
  legacyVersion: 0,
  container: "envelope",
  migrations: [{ from: 0, to: 1, description: "wrap the automation array in a versioned envelope", migrate: (data) => data }],
  validate: (data): data is Automation[] => Array.isArray(data),
  invalidMessage: "automations.json is not an array; starting empty",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asTime(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function normalizeTrigger(value: unknown): AutomationTrigger | null {
  if (value === "schedule" || value === "manual" || value === "session_end") return value;
  return null;
}

function normalizeOutcome(value: unknown): ScheduleOutcome | null {
  if (value === "done" || value === "error" || value === "skipped" || value === "stopped") return value;
  return null;
}

function normalizeSteps(raw: unknown): AutomationStep[] {
  if (!Array.isArray(raw)) return [];
  const out: AutomationStep[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const prompt = typeof item.prompt === "string" ? item.prompt.trim().slice(0, MAX_STEP_PROMPT_CHARS) : "";
    if (!prompt) continue;
    const titleRaw = typeof item.title === "string" ? item.title.trim() : "";
    const title = titleRaw ? titleRaw.slice(0, 120) : `Step ${out.length + 1}`;
    out.push({ title, prompt });
    if (out.length >= MAX_AUTOMATION_STEPS) break;
  }
  return out;
}

function normalizeAutomation(raw: unknown): Automation | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id : "";
  if (!ID_RE.test(id)) return null;
  const name = typeof raw.name === "string" ? raw.name.trim().slice(0, 120) : "";
  if (!name) return null;
  const trigger = normalizeTrigger(raw.trigger);
  if (!trigger) return null;
  const steps = normalizeSteps(raw.steps);
  if (steps.length === 0) return null;
  const cron = trigger === "schedule" && typeof raw.cron === "string" && raw.cron.trim() ? raw.cron.trim() : null;
  const everyMinutes = trigger === "schedule" && typeof raw.everyMinutes === "number" && Number.isInteger(raw.everyMinutes) && raw.everyMinutes > 0
    ? raw.everyMinutes
    : null;
  if (trigger === "schedule" && (cron === null) === (everyMinutes === null)) return null;
  const enabled = raw.enabled !== false;
  return {
    id,
    name,
    description: typeof raw.description === "string" && raw.description.trim() ? raw.description.trim().slice(0, 300) : null,
    trigger,
    cron,
    everyMinutes,
    cwd: typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd : null,
    steps,
    deliver: raw.deliver === "assistant" ? "assistant" : null,
    enabled,
    lastRun: asTime(raw.lastRun),
    nextRun: trigger === "schedule" && enabled ? asTime(raw.nextRun) : null,
    lastError: typeof raw.lastError === "string" && raw.lastError.trim() ? raw.lastError : null,
    lastOutcome: normalizeOutcome(raw.lastOutcome),
    runCount: typeof raw.runCount === "number" && Number.isInteger(raw.runCount) && raw.runCount >= 0 ? raw.runCount : 0,
  };
}

function cloneAutomation(item: Automation): Automation {
  return { ...item, steps: item.steps.map((s) => ({ ...s })) };
}

/** Compile multi-step automation into one ordered instruction prompt. */
export function compileAutomationPrompt(automation: Automation): string {
  if (automation.steps.length === 1) {
    return automation.steps[0].prompt;
  }
  const lines = [
    `Run automation "${automation.name}" step by step in order. Summarize each step's outcome concisely at the end.`,
    "",
  ];
  automation.steps.forEach((step, index) => {
    lines.push(`## Step ${index + 1}: ${step.title}`);
    lines.push(step.prompt);
    lines.push("");
  });
  return lines.join("\n").trim();
}

export class AutomationManager {
  readonly home: string;
  readonly file: string;
  readonly ledgerFile: string;
  readonly loadError: string | null = null;
  /** A corrupt or future-version file is read-only: saving refuses rather than overwriting it. */
  private readonly storageReadOnly: boolean = false;
  private items: Automation[] = [];
  private readonly execute: (job: Schedule, control: ScheduleControl) => Promise<string | ScheduleRunTelemetry>;
  private readonly clock: () => number;
  private readonly tickMs: number;
  private readonly watchdogMs: number;
  private readonly onTamper: ((reason: string, cwd: string) => void) | undefined;
  private readonly deliver: ((event: ScheduledRunDelivery) => void) | undefined;
  private readonly onComplete: ((notice: TaskCompletionNotice) => void) | undefined;
  private readonly running = new Set<string>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly lastSessionTrigger = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  /** A startup write that failed: tick retries it instead of running the overdue rules late. */
  private startupPending: Automation[] | null = null;

  constructor(opts: AutomationManagerOptions = {}) {
    this.home = opts.home ?? nexonHome();
    this.file = automationsFile(this.home);
    this.ledgerFile = automationsLogFile(this.home);
    this.onTamper = opts.onTamper;
    this.deliver = opts.deliver;
    this.onComplete = opts.onComplete;
    this.execute = opts.execute ?? ((job, control) => runWithAgent(job, this.home, this.onTamper, control));
    this.clock = opts.now ?? Date.now;
    this.tickMs = Math.max(1_000, opts.tickMs ?? DEFAULT_TICK_MS);
    this.watchdogMs = Math.max(1, opts.watchdogMs ?? SCHEDULE_WATCHDOG_MS);
    const read = readVersionedJson(this.file, AUTOMATIONS_STORAGE);
    this.storageReadOnly = read.readOnly;
    this.loadError = read.status === "ok" || read.status === "missing"
      ? null
      : read.error ?? "could not read automations";
    if (read.status === "ok" && Array.isArray(read.data)) {
      for (const row of read.data) {
        const parsed = normalizeAutomation(row);
        if (parsed) this.items.push(parsed);
      }
    }
  }

  list(): Array<Automation & { running: boolean }> {
    return this.items.map((item) => ({ ...cloneAutomation(item), running: this.running.has(item.id) }));
  }

  get(id: string): Automation | null {
    const found = this.items.find((row) => row.id === id);
    return found ? cloneAutomation(found) : null;
  }

  isRunning(id: string): boolean {
    return this.running.has(id);
  }

  cancel(id: string): boolean {
    const controller = this.activeControllers.get(id);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  save(input: AutomationInput): Automation {
    const name = typeof input.name === "string" ? input.name.trim().slice(0, 120) : "";
    if (!name) throw new AutomationError("An automation needs a name.");
    const trigger = normalizeTrigger(input.trigger);
    if (!trigger) throw new AutomationError("trigger must be schedule, manual or session_end.");
    const steps = normalizeSteps(input.steps);
    if (steps.length === 0) throw new AutomationError("An automation needs at least one step with a prompt.");

    let cronText: string | null = null;
    let everyMinutes: number | null = null;
    if (trigger === "schedule") {
      cronText = typeof input.cron === "string" && input.cron.trim() ? input.cron.trim() : null;
      everyMinutes = typeof input.everyMinutes === "number" ? input.everyMinutes : null;
      if ((cronText === null) === (everyMinutes === null)) {
        throw new AutomationError("Scheduled automations need either a cron expression or everyMinutes.");
      }
      if (cronText !== null && !parseCron(cronText)) {
        throw new AutomationError("The cron expression is not valid (five fields: minute hour day month weekday).");
      }
      if (everyMinutes !== null && (!Number.isInteger(everyMinutes) || everyMinutes < 1 || everyMinutes > 525_600)) {
        throw new AutomationError("everyMinutes must be a whole number between 1 and 525600.");
      }
    }

    const existingId = typeof input.id === "string" && input.id.trim() ? input.id.trim() : "";
    let existing: Automation | undefined;
    if (existingId) {
      if (!ID_RE.test(existingId)) throw new AutomationError("Invalid automation id.");
      existing = this.items.find((row) => row.id === existingId);
      if (!existing) throw new AutomationError("No such automation.", 404);
    } else if (this.items.length >= MAX_AUTOMATIONS) {
      throw new AutomationError(`At most ${MAX_AUTOMATIONS} automations can be kept; delete one first.`);
    }

    const id = existing?.id ?? `auto-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
    const enabled = input.enabled === undefined ? (existing?.enabled ?? true) : input.enabled === true;
    const cwd = input.cwd === undefined
      ? (existing?.cwd ?? null)
      : (typeof input.cwd === "string" && input.cwd.trim() ? path.resolve(input.cwd) : null);
    const description = input.description === undefined
      ? (existing?.description ?? null)
      : (typeof input.description === "string" && input.description.trim() ? input.description.trim().slice(0, 300) : null);
    const deliver = input.deliver === undefined
      ? (existing?.deliver ?? null)
      : (input.deliver === "assistant" ? "assistant" : null);
    const now = this.clock();

    const draft: Automation = {
      id,
      name,
      description,
      trigger,
      cron: cronText,
      everyMinutes,
      cwd,
      steps,
      deliver,
      enabled,
      lastRun: existing?.lastRun ?? null,
      nextRun: trigger === "schedule" && enabled ? this.nextAfter(cronText, everyMinutes, now) : null,
      lastError: existing?.lastError ?? null,
      lastOutcome: existing?.lastOutcome ?? null,
      runCount: existing?.runCount ?? 0,
    };

    const at = this.items.findIndex((row) => row.id === id);
    const next = at >= 0
      ? this.items.map((row, index) => (index === at ? draft : row))
      : [...this.items, draft];
    this.commit(next);
    return cloneAutomation(draft);
  }

  remove(id: string): boolean {
    if (!ID_RE.test(id)) throw new AutomationError("Invalid automation id.");
    this.assertWritable();
    const at = this.items.findIndex((row) => row.id === id);
    if (at < 0) return false;
    this.commit(this.items.filter((_, index) => index !== at));
    return true;
  }

  runNow(id: string): RunResult {
    const item = this.get(id);
    if (!item) return { ok: false, started: false, skipped: false, error: "No such automation." };
    if (this.running.has(id)) {
      this.appendLedger({
        id,
        at: this.clock(),
        outcome: "skipped",
        trigger: item.trigger,
        ms: 0,
        error: "Already running.",
        cwd: item.cwd ?? automationDefaultCwd(this.home),
      });
      return { ok: true, started: false, skipped: true };
    }
    void this.trigger(item, item.trigger).catch(() => undefined);
    return { ok: true, started: true, skipped: false };
  }

  /** Trigger enabled `session_end` automations matching the session's working directory. */
  onSessionTurnEnd(cwd: string): void {
    const now = this.clock();
    const resolved = cwd ? path.resolve(cwd) : "";
    for (const item of this.items) {
      if (!item.enabled || item.trigger !== "session_end") continue;
      if (item.cwd && resolved && path.resolve(item.cwd).toLowerCase() !== resolved.toLowerCase()) continue;
      const lastAt = this.lastSessionTrigger.get(item.id) ?? 0;
      if (now - lastAt < SESSION_END_COOLDOWN_MS) continue;
      if (this.running.has(item.id)) continue;
      this.lastSessionTrigger.set(item.id, now);
      void this.trigger(cloneAutomation(item), "session_end", resolved || undefined).catch(() => undefined);
    }
  }

  async tick(at = this.clock()): Promise<void> {
    if (this.startupPending) {
      try {
        this.commit(this.startupPending);
        this.startupPending = null;
      } catch {
        // Still not writable: wait for the next tick rather than run overdue rules late.
        return;
      }
    }
    const due = this.items.filter((row) => row.enabled && row.trigger === "schedule" && row.nextRun !== null && row.nextRun <= at);
    const work: Promise<void>[] = [];
    const skipped: Array<{ id: string; error: string }> = [];
    for (const item of due) {
      if (this.running.has(item.id)) {
        const error = "Previous run still in progress.";
        skipped.push({ id: item.id, error });
        continue;
      }
      work.push(this.trigger(cloneAutomation(item), "schedule"));
    }
    if (skipped.length > 0) {
      const byId = new Map(skipped.map((row) => [row.id, row.error]));
      const next = this.items.map((row) => {
        const error = byId.get(row.id);
        if (error === undefined) return row;
        return { ...row, nextRun: this.nextAfter(row.cron, row.everyMinutes, at) };
      });
      this.commit(next);
      for (const row of skipped) {
        const item = this.items.find((entry) => entry.id === row.id);
        this.appendLedger({
          id: row.id,
          at,
          outcome: "skipped",
          trigger: "schedule",
          ms: 0,
          error: row.error,
          ...(item?.cwd ? { cwd: item.cwd } : {}),
        });
      }
    }
    await Promise.all(work);
  }

  start(): void {
    if (this.timer) return;
    const now = this.clock();
    let next = this.items;
    let changed = false;
    next = this.items.map((item) => {
      if (!item.enabled || item.trigger !== "schedule") return item;
      if (item.nextRun !== null && item.nextRun > now) return item;
      changed = true;
      if (item.nextRun !== null) {
        return {
          ...item,
          lastError: summarizeError(`Missed scheduled run at ${new Date(item.nextRun).toISOString()} while Nexon was not running.`),
          lastOutcome: "skipped" as const,
          nextRun: this.nextAfter(item.cron, item.everyMinutes, now),
        };
      }
      return { ...item, nextRun: this.nextAfter(item.cron, item.everyMinutes, now) };
    });
    if (changed) {
      try {
        this.commit(next);
      } catch {
        // Startup must not crash when the missed-run note cannot be written. Until it is written,
        // tick retries the note instead of running the overdue rule late.
        this.startupPending = next;
      }
    }
    this.timer = setInterval(() => {
      void this.tick().catch(() => undefined);
    }, this.tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  history(id?: string, limit = 50): AutomationLedgerRow[] {
    return readLedgerTail<AutomationLedgerRow>(this.ledgerFile, id, limit);
  }

  private async trigger(item: Automation, trigger: AutomationTrigger, contextCwd?: string): Promise<void> {
    if (this.running.has(item.id)) return;
    this.running.add(item.id);
    const started = this.clock();
    const usesDefaultCwd = item.cwd === null && contextCwd === undefined;
    const cwd = item.cwd ?? contextCwd ?? automationDefaultCwd(this.home);
    let outcome: ScheduleOutcome = "error";
    let detail = "";
    let ms = 0;

    try {
      if (trigger === "schedule") {
        this.patch(item.id, { nextRun: this.nextAfter(item.cron, item.everyMinutes, started) });
      }
      // The default scratch folder sits inside NEXON_HOME; it must exist before the trust gate runs.
      if (usesDefaultCwd) fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
      const refusal = checkUnattendedCwd(this.home, cwd);
      if (refusal) {
        detail = refusal;
        outcome = "skipped";
      } else {
        const controller = new AbortController();
        let fired = false;
        let watchdog: NodeJS.Timeout | null = null;
        const arm = () => {
          if (watchdog) clearTimeout(watchdog);
          watchdog = setTimeout(() => {
            fired = true;
            controller.abort();
          }, this.watchdogMs);
        };
        arm();
        this.activeControllers.set(item.id, controller);
        const prompt = compileAutomationPrompt(item);
        const scheduleLike: Schedule = {
          id: item.id,
          name: item.name,
          prompt,
          cron: item.cron,
          everyMinutes: item.everyMinutes,
          cwd,
          enabled: item.enabled,
          deliver: item.deliver,
          lastRun: item.lastRun,
          nextRun: item.nextRun,
          lastError: item.lastError,
        };
        let result: string | ScheduleRunTelemetry;
        try {
          result = await this.execute(scheduleLike, { alive: arm, signal: controller.signal });
        } finally {
          if (watchdog) clearTimeout(watchdog);
          this.activeControllers.delete(item.id);
        }
        const telemetry = typeof result === "string" ? { error: result } : result;
        if (fired) {
          outcome = "stopped";
          detail = telemetry.error || `Stopped: no activity for ${Math.round(this.watchdogMs / 1000)} seconds.`;
        } else if (controller.signal.aborted) {
          outcome = "stopped";
          detail = telemetry.error || "Stopped by user.";
        } else if (telemetry.error) {
          outcome = "error";
          detail = telemetry.error;
        } else {
          outcome = "done";
          detail = "";
        }
        if (item.deliver === "assistant" && this.deliver) {
          this.deliver({
            scheduleId: item.id,
            prompt: redactSecretsWithCount(`[${item.name}] ${prompt}`).text,
            reply: redactSecretsWithCount(telemetry.reply ?? "").text,
            ok: outcome === "done",
            ...(detail ? { error: summarizeError(detail) } : {}),
            at: this.clock(),
          });
        }
      }
      const finished = this.clock();
      ms = finished - started;
      const current = this.items.find((row) => row.id === item.id);
      this.patch(item.id, {
        lastRun: finished,
        lastOutcome: outcome,
        lastError: detail ? summarizeError(detail) : null,
        runCount: (current?.runCount ?? item.runCount) + 1,
      });
    } catch (err) {
      const finished = this.clock();
      ms = finished - started;
      const tampered = err instanceof ScheduleTamperError;
      detail = err instanceof Error ? err.message : String(err);
      outcome = "error";
      const current = this.items.find((row) => row.id === item.id);
      try {
        this.patch(item.id, {
          lastRun: finished,
          lastOutcome: outcome,
          lastError: summarizeError(detail),
          runCount: (current?.runCount ?? item.runCount) + 1,
          ...(tampered ? { enabled: false, nextRun: null } : {}),
        });
      } catch (patchError) {
        // A second failed write (the first one is what brought us here) must not escape the run.
        detail = detail || (patchError instanceof Error ? patchError.message : String(patchError));
      }
    } finally {
      const doneAt = this.clock();
      this.appendLedger({
        id: item.id,
        at: doneAt,
        outcome,
        trigger,
        ms,
        cwd,
        ...(detail ? { error: summarizeError(detail) } : {}),
      });
      if (this.onComplete) {
        try {
          this.onComplete({
            kind: "automation",
            id: item.id,
            title: item.name,
            ok: outcome === "done",
            outcome,
            summary: detail ? summarizeError(detail) : "",
            at: doneAt,
          });
        } catch {
          // notice delivery must never fail the run
        }
      }
      this.running.delete(item.id);
    }
  }

  private nextAfter(cron: string | null, everyMinutes: number | null, from: number): number | null {
    return nextRunAfter(cron, everyMinutes, from);
  }

  private patch(id: string, changes: Partial<Automation>): void {
    const at = this.items.findIndex((row) => row.id === id);
    if (at < 0) return;
    this.commit(this.items.map((row, index) => (index === at ? { ...row, ...changes } : row)));
  }

  private appendLedger(row: AutomationLedgerRow): void {
    try {
      fs.mkdirSync(path.dirname(this.ledgerFile), { recursive: true, mode: 0o700 });
      fs.appendFileSync(this.ledgerFile, `${JSON.stringify(row)}\n`, "utf8");
    } catch {
      // diagnostic ledger write must not break the run
    }
  }

  /** Write `next` and only then swap it in, so a failed write leaves memory unchanged. */
  private commit(next: Automation[]): void {
    this.persist(next);
    this.items = next;
  }

  private assertWritable(): void {
    if (this.storageReadOnly) {
      throw new AutomationError(
        `automations.json is read-only until it is repaired: ${this.loadError ?? "it could not be read"}`,
      );
    }
  }

  private persist(list: Automation[] = this.items): void {
    this.assertWritable();
    fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
    writeVersionedJson(this.file, AUTOMATIONS_STORAGE, list);
  }
}
