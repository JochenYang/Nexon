import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Agent } from "./agent.js";
import { isQuarantined, isScratch, isTrusted, isUnresolvableWorkdirPath, nexonHome, loadSettings, recordTamper, trustedFile } from "./session.js";
import { readVersionedJson, writeVersionedJson, type StorageSchema } from "./storage-format.js";
import { redactSecretsWithCount } from "./memory.js";
import { loadHomeConfig } from "./config.js";
import { listHooks } from "./hooks.js";
import { pinNexonDir, unattendedHooks, wordReachingHome, workdirOverlapsHome } from "./unattended.js";
import { decide, decideBuiltinTool, hasBuiltinVerdict, MODES, type PermissionMode } from "./policy.js";
import { storedDenyRule } from "./permission-rules.js";
import { getProvider, unreadableProviderIds } from "./providers/store.js";
import { stripControls } from "./text.js";
import { isReasoningChoice, type Config } from "./types.js";

/**
 * Scheduled prompts, kept in `<home>/schedules.json` and driven by the running
 * service process.
 *
 * Semantics, deliberately:
 *  - A schedule is either a five-field cron expression or `everyMinutes`, never
 *    both. Times are epoch milliseconds in local time.
 *  - One job never runs twice at once: a trigger that finds it running is
 *    skipped and recorded, not queued.
 *  - Nothing is caught up after downtime: at start a due job records the missed
 *    run and moves on to its next future occurrence.
 *  - A job only runs in a trusted folder, and it runs under the user's hooks and
 *    an unattended permission mode (`scheduled_mode`, autonomous by default):
 *    nobody is at the screen to answer an approval card, so anything the policy
 *    would ask about is refused rather than silently allowed.
 *  - `lastError` is a short summary, redacted of credential-shaped text. Full
 *    model output is never stored here.
 */

export const MAX_SCHEDULE_PROMPT_CHARS = 8_000;
/** Longest saved-script path a schedule may target (the code tool's own limit). */
export const MAX_SCHEDULE_SCRIPT_CHARS = 400;
/** How many schedules may be kept at once; every one of them is a run that costs a model call. */
export const MAX_SCHEDULES = 50;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DEFAULT_TICK_MS = 30_000;
/** A cron search looks at most one year ahead; beyond that it is treated as unmatched. */
const MAX_CRON_SEARCH_MINUTES = 366 * 24 * 60;
const ERROR_SUMMARY_CHARS = 500;
/** A run with no event for this long is stopped: inactivity, not wall-clock. */
export const SCHEDULE_WATCHDOG_MS = 600_000;

/** What one attempt is recorded as in the ledger. */
export type ScheduleOutcome = "done" | "error" | "skipped" | "stopped";

/** What an executor reports back: the error summary ("" on success) and the run's final reply. */
export interface ScheduleRunTelemetry {
  error: string;
  reply?: string;
}

/** How the scheduler keeps a run alive and lets the watchdog stop it. */
export interface ScheduleControl {
  /** Called on every event the run produces; it postpones the inactivity watchdog. */
  alive(): void;
  signal: AbortSignal;
}

/** One line of `<home>/schedules.log.jsonl`. */
export interface ScheduleLedgerRow {
  id: string;
  at: number;
  outcome: ScheduleOutcome;
  ms: number;
  error?: string;
}

/** What a completed run delivers into the assistant conversation. */
export interface ScheduledRunDelivery {
  scheduleId: string;
  prompt: string;
  reply: string;
  ok: boolean;
  error?: string;
  at: number;
}

export class ScheduleError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "ScheduleError";
    this.status = status;
  }
}

/** A run that stopped because the project's `.nexon/` changed: the job is disabled, not retried. */
export class ScheduleTamperError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduleTamperError";
  }
}

export interface Schedule {
  id: string;
  /** Optional short display name; falls back to prompt preview in the UI. */
  name?: string | null;
  prompt: string;
  /** A saved script (allowlisted, sha256-verified by the code tool) to run instead of a prompt. */
  script?: string | null;
  cron: string | null;
  everyMinutes: number | null;
  cwd: string | null;
  enabled: boolean;
  /** `assistant` appends the prompt and the final reply to the assistant conversation. */
  deliver: "assistant" | null;
  /** Epoch milliseconds of the last completed run, or null. */
  lastRun: number | null;
  /** Epoch milliseconds of the next planned run, or null. */
  nextRun: number | null;
  lastError: string | null;
}

export interface ScheduleInput {
  id?: string;
  name?: string | null;
  prompt: string;
  script?: string | null;
  cron?: string | null;
  everyMinutes?: number | null;
  cwd?: string | null;
  enabled?: boolean;
  deliver?: "assistant" | null;
}

/** Completion event emitted for every finished scheduled or automated run (for desktop notices/toasts). */
export interface TaskCompletionNotice {
  kind: "schedule" | "automation";
  id: string;
  title: string;
  ok: boolean;
  outcome: ScheduleOutcome;
  summary: string;
  at: number;
}

export interface SchedulerOptions {
  home?: string;
  /** Runs one job, resolving to a short error summary ("" on success) or a telemetry object. */
  execute?: (job: Schedule, control: ScheduleControl) => Promise<string | ScheduleRunTelemetry>;
  /** Clock override for tests. */
  now?: () => number;
  tickMs?: number;
  /** How long a run may produce no event before it is stopped; defaults to SCHEDULE_WATCHDOG_MS. */
  watchdogMs?: number;
  /** Called once when a run stops because its `.nexon/` changed, so the page can refresh trust. */
  onTamper?: (reason: string, cwd: string) => void;
  /** Receives a completed run whose job carries `deliver: "assistant"`. */
  deliver?: (event: ScheduledRunDelivery) => void;
  /** Receives a completion notice for every finished run (whether or not `deliver` is set). */
  onComplete?: (notice: TaskCompletionNotice) => void;
}

export interface RunResult {
  ok: boolean;
  started: boolean;
  skipped: boolean;
  error?: string;
}

export function schedulesFile(home = nexonHome()): string {
  return path.join(home, "schedules.json");
}

/** Default working directory for time-triggered runs that carry no explicit folder. */
export function scheduleDefaultCwd(home: string): string {
  return path.join(home, "workspaces", "automations");
}

/** The legacy root is a bare array, so its schema uses the envelope container. */
const SCHEDULES_STORAGE: StorageSchema<Schedule[]> = {
  name: "schedules.json",
  currentVersion: 1,
  legacyVersion: 0,
  container: "envelope",
  migrations: [{ from: 0, to: 1, description: "wrap the schedule array in a versioned envelope", migrate: (data) => data }],
  validate: (data): data is Schedule[] => Array.isArray(data),
  invalidMessage: "schedules.json is not an array; starting empty",
};

/** The append-only record of every scheduled attempt. */
export function scheduleLogFile(home = nexonHome()): string {
  return path.join(home, "schedules.log.jsonl");
}

/* -------------------------------------------------------------------------- */
/* cron                                                                        */
/* -------------------------------------------------------------------------- */

export interface CronFields {
  minute: Set<number>;
  hour: Set<number>;
  dayOfMonth: Set<number>;
  month: Set<number>;
  dayOfWeek: Set<number>;
  /** Whether the day field constrains the date (anything but `*`). */
  domRestricted: boolean;
  dowRestricted: boolean;
}

function parseCronField(text: string, min: number, max: number, sundayIsSeven = false): Set<number> | null {
  const values = new Set<number>();
  for (const part of text.split(",")) {
    if (!part) return null;
    const pieces = part.split("/");
    if (pieces.length > 2) return null;
    const [range, stepText] = pieces;
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText)) return null;
      step = Number(stepText);
      if (step < 1) return null;
    }
    let start: number;
    let end: number;
    if (range === "*") {
      start = min;
      end = max;
    } else if (/^\d+$/.test(range)) {
      start = Number(range);
      end = stepText === undefined ? start : max;
    } else {
      const match = /^(\d+)-(\d+)$/.exec(range);
      if (!match) return null;
      start = Number(match[1]);
      end = Number(match[2]);
    }
    if (start < min || end > max || start > end) return null;
    for (let value = start; value <= end; value += step) {
      values.add(sundayIsSeven && value === 7 ? 0 : value);
    }
  }
  return values.size ? values : null;
}

/** Parse a standard five-field cron expression; null when it is not valid. */
export function parseCron(expression: string): CronFields | null {
  const parts = String(expression ?? "").trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const minute = parseCronField(parts[0], 0, 59);
  const hour = parseCronField(parts[1], 0, 23);
  const dayOfMonth = parseCronField(parts[2], 1, 31);
  const month = parseCronField(parts[3], 1, 12);
  const dayOfWeek = parseCronField(parts[4], 0, 7, true);
  if (!minute || !hour || !dayOfMonth || !month || !dayOfWeek) return null;
  return {
    minute,
    hour,
    dayOfMonth,
    month,
    dayOfWeek,
    domRestricted: parts[2] !== "*",
    dowRestricted: parts[4] !== "*",
  };
}

function cronMatches(fields: CronFields, date: Date): boolean {
  if (!fields.month.has(date.getMonth() + 1)) return false;
  if (!fields.hour.has(date.getHours())) return false;
  if (!fields.minute.has(date.getMinutes())) return false;
  const dom = fields.dayOfMonth.has(date.getDate());
  const dow = fields.dayOfWeek.has(date.getDay());
  // The usual cron rule: when both day fields are restricted, either may match.
  if (fields.domRestricted && fields.dowRestricted) return dom || dow;
  if (fields.domRestricted) return dom;
  if (fields.dowRestricted) return dow;
  return true;
}

/** The first matching minute strictly after `from` (epoch ms), or null. */
export function nextCronTime(fields: CronFields, from: number): number | null {
  const start = Math.floor(from / 60_000) * 60_000 + 60_000;
  for (let index = 0, at = start; index < MAX_CRON_SEARCH_MINUTES; index++, at += 60_000) {
    if (cronMatches(fields, new Date(at))) return at;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* scheduler                                                                   */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asTime(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function summarizeError(text: string): string {
  // An error is command-shaped text — a failed command line, a tool's complaint — so every shape
  // the redactor knows is hidden here, the ones that follow a space included.
  return stripControls(redactSecretsWithCount(text).text).slice(0, ERROR_SUMMARY_CHARS);
}

const summary = summarizeError;

/** Shared unattended working-directory safety gate for scheduled tasks and automations. */
export function checkUnattendedCwd(home: string, cwd: string): string {
  if (isUnresolvableWorkdirPath(cwd)) {
    return `Not run: the working directory "${cwd}" cannot be resolved safely.`;
  }
  if (workdirOverlapsHome(home, cwd)) {
    return `Not run: NEXON_HOME ("${home}") overlaps the working directory ("${cwd}").`;
  }
  if (isQuarantined(cwd, home)) {
    return `Not run: the folder "${cwd}" is quarantined after an earlier unattended run changed its .nexon/.`;
  }
  if (isTrusted(cwd, home) || isScratch(cwd, home)) return "";
  return "Not run: the folder is not trusted.";
}

/** Shared cron/interval next-run calculator. */
export function nextRunAfter(cron: string | null, everyMinutes: number | null, from: number): number | null {
  if (cron) {
    const fields = parseCron(cron);
    return fields ? nextCronTime(fields, from) : null;
  }
  if (everyMinutes) return from + everyMinutes * 60_000;
  return null;
}

/** Read recent JSONL ledger rows from the tail of a log file (capped at 256 KB), newest first. */
export function readLedgerTail<T extends { id: string }>(ledgerFile: string, id?: string, limit = 50): T[] {
  const cap = Math.max(1, Math.min(200, Math.floor(limit) || 50));
  let raw = "";
  try {
    const stat = fs.statSync(ledgerFile);
    const maxBytes = 256 * 1024;
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(ledgerFile, "r");
    try {
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      raw = buf.toString("utf8");
      if (start > 0) {
        const nl = raw.indexOf("\n");
        raw = nl >= 0 ? raw.slice(nl + 1) : "";
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
  const rows: T[] = [];
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0 && rows.length < cap; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as T;
      if (!parsed || typeof parsed !== "object" || typeof parsed.id !== "string") continue;
      if (id && parsed.id !== id) continue;
      rows.push(parsed);
    } catch {
      // skip truncated or malformed line
    }
  }
  return rows;
}

function cloneSchedule(job: Schedule): Schedule {
  return { ...job };
}

function normalize(raw: unknown): Schedule | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id : "";
  if (!ID_RE.test(id)) return null;
  const prompt = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
  const rawScript = typeof raw.script === "string" && raw.script.trim() ? raw.script.trim() : null;
  // The same rules save() applies: a hand-edited file may not smuggle an absolute or parent path
  // in, and a truncated path would name a different file.
  if (rawScript !== null && (rawScript.length > MAX_SCHEDULE_SCRIPT_CHARS
    || rawScript.includes("\0")
    || /(^|[\\/])\.\.([\\/]|$)/.test(rawScript)
    || path.isAbsolute(rawScript))) return null;
  const script = rawScript;
  if (!prompt && script === null) return null;
  const cron = typeof raw.cron === "string" && raw.cron.trim() ? raw.cron.trim() : null;
  const everyMinutes = typeof raw.everyMinutes === "number" && Number.isInteger(raw.everyMinutes) && raw.everyMinutes > 0
    ? raw.everyMinutes
    : null;
  if ((cron === null) === (everyMinutes === null)) return null;
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 120) : null;
  return {
    id,
    ...(name ? { name } : {}),
    prompt: script !== null ? "" : prompt,
    ...(script !== null ? { script } : {}),
    cron,
    everyMinutes,
    cwd: typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd : null,
    enabled: raw.enabled !== false,
    deliver: raw.deliver === "assistant" ? "assistant" : null,
    lastRun: asTime(raw.lastRun),
    nextRun: raw.enabled === false ? null : asTime(raw.nextRun),
    lastError: typeof raw.lastError === "string" && raw.lastError.trim() ? raw.lastError : null,
  };
}

/** The permission mode a scheduled run gets: `scheduled_mode` in settings.json, autonomous by default. */
export function scheduledMode(home: string): PermissionMode {
  const saved = loadSettings(home).scheduled_mode;
  if (saved === undefined || saved === null || saved === "") return "autonomous";
  // A typo in a security setting must not widen the gate: an unknown mode falls back to read-only.
  return MODES.includes(saved as PermissionMode) ? (saved as PermissionMode) : "plan";
}

/** Expand one normalized path component as a glob and ask whether it can name `name`. */
function componentMatches(name: string, component: string): boolean {
  let pattern = "^";
  let inBrace = false;
  for (let i = 0; i < component.length; i++) {
    const char = component[i];
    if (char === "*") { pattern += "[^/]*"; continue; }
    if (char === "?") { pattern += "[^/]"; continue; }
    if (char === "[") {
      const close = component.indexOf("]", i + 1);
      if (close > i + 1) {
        const body = component.slice(i + 1, close);
        pattern += `[${body.startsWith("!") ? `^${body.slice(1)}` : body}]`;
        i = close;
        continue;
      }
    }
    if (char === "{") { pattern += "(?:"; inBrace = true; continue; }
    if (char === "}" && inBrace) { pattern += ")"; inBrace = false; continue; }
    if (char === "," && inBrace) { pattern += "|"; continue; }
    pattern += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  pattern += "$";
  try {
    return new RegExp(pattern).test(name);
  } catch {
    return false;
  }
}

/**
 * Whether a command can reach the project's `.nexon/` guard in any form. Quotes, backslash
 * escapes, `$( )` wrappers and glob metacharacters are removed or expanded before the check,
 * so `.nex*`, `.[n]exon`, `.ne"xon"` and `$(pwd)/.nexon` are all recognized.
 */
export function touchesNexonDir(text: string): boolean {
  const unquoted = String(text ?? "").replace(/["'`]/g, "");
  // A backslash escapes the next character on POSIX, but separates path components on Windows:
  // deleting it there would turn `.nexon\hooks.json` into `.nexonhooks.json` and hide the folder
  // from this check, so on Windows it becomes a separator instead.
  const normalized = (process.platform === "win32"
    ? unquoted.replace(/\\/g, "/")
    : unquoted.replace(/\\(.)/g, "$1"))
    .replace(/\$\(/g, "")
    .replace(/[()]/g, "");
  return normalized.split(/[\s;&|<>=]+/).some((token) =>
    token.split(/[\\/]+/).some((part) =>
      part !== "" && (componentMatches(".nexon", part.toLowerCase())
        || componentMatches(".nexon-session", part.toLowerCase())),
    ),
  );
}

/** Whether any component of an already-absolute path names Nexon's guard folders. */
function touchesGuardPath(absolute: string): boolean {
  return absolute.split(/[\\/]+/).some((part) =>
    part !== "" && (componentMatches(".nexon", part.toLowerCase())
      || componentMatches(".nexon-session", part.toLowerCase())),
  );
}

/** Resolve the existing part of a path and join the missing tail; links are followed. */
function canonicalizeForGuard(cwd: string, raw: string): string {
  const absolute = path.resolve(cwd, raw);
  let existing = absolute;
  const rest: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(existing);
      return path.join(real, ...rest.reverse());
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return absolute;
      rest.push(path.basename(existing));
      existing = parent;
    }
  }
}

/** The path a built-in file tool would touch, or "" when the tool has none. */
function toolPathOf(tool: { name: string; args: unknown }): string {
  if (!["read", "write", "edit", "grep", "find"].includes(tool.name)) return "";
  const args = tool.args && typeof tool.args === "object" && !Array.isArray(tool.args)
    ? tool.args as Record<string, unknown>
    : {};
  if (typeof args.path === "string" && args.path.trim()) return args.path;
  return tool.name === "grep" || tool.name === "find" ? "." : "";
}

/**
 * What an unattended run does with one command. Nobody is at the screen to
 * answer an approval card, so anything the policy would ask about is refused
 * instead of silently allowed.
 */
export function unattendedVerdict(
  command: string,
  mode: PermissionMode,
  cwd: string,
  tool?: { name: string; args: unknown },
  home: string = nexonHome(),
  scope?: string,
): "allow" | { deny: string } {
  const gated = tool !== undefined && hasBuiltinVerdict(tool.name);
  const verdict = gated
    ? decideBuiltinTool(tool!.name, tool!.args, mode, cwd, undefined, home, scope)
    : decide(command, mode, cwd, undefined, home);
  if (verdict.reason === "credential") return { deny: "the unattended policy never reads credential files" };
  // A scheduled run must not be able to edit its own guard. For a tool the
  // path comes from the parsed argument, not from the display label: a JSON
  // label starts with `{`, which the token scan cannot read as `.nexon`.
  if (tool) {
    const target = toolPathOf(tool);
    if (target && touchesGuardPath(canonicalizeForGuard(cwd, target))) {
      return { deny: "the unattended policy does not allow touching .nexon/" };
    }
  } else if (touchesNexonDir(command)) {
    return { deny: "the unattended policy does not allow touching .nexon/" };
  }
  if (verdict.action === "allow") return "allow";
  if (verdict.reason === "plan") return { deny: "the unattended policy is read-only" };
  if (verdict.message) return { deny: verdict.message };
  return { deny: `the unattended policy (${mode}) does not allow this without an approval` };
}

/**
 * The gate an unattended run's agent gets: the unattended policy, and the one thing it cannot see
 * — a word that names a folder inside Nexon's own home once its links are followed.
 */
export function unattendedGate(
  command: string,
  mode: PermissionMode,
  cwd: string,
  home: string,
  tool?: { name: string; args: unknown },
  scope?: string,
): "allow" | { deny: string } {
  const verdict = unattendedVerdict(command, mode, cwd, tool, home, scope);
  // The person's own deny rules apply here as they do anywhere else; this host never asks, so an
  // allow rule has nothing to answer.
  const refused = storedDenyRule(
    home,
    tool?.name ?? "bash",
    command,
    tool && typeof tool.args === "object" && tool.args !== null && !Array.isArray(tool.args)
      ? tool.args as Record<string, unknown>
      : {},
  );
  if (refused) return { deny: refused };
  if (verdict !== "allow" || tool) return verdict;
  const word = wordReachingHome(command, cwd, home);
  return word ? { deny: `the unattended policy does not allow reaching Nexon's own home through "${word}"` } : "allow";
}

/** Runs a schedule whose target is a saved script, shaping the result like a prompt run's. */
async function scriptResult(agent: Agent, job: Schedule, signal?: AbortSignal): Promise<{ error: string; reply: string }> {
  const outcome = await agent.runSavedScript(job.script as string, undefined, signal);
  const text = outcome.text.trim();
  if (outcome.ok) return { error: "", reply: text };
  // The detail is already the whole answer; repeating it as a reply would duplicate it.
  return { error: text || "the saved script did not report a result", reply: "" };
}

/** Runs a scheduled prompt through the same Agent entry point the CLI uses. */
export async function runWithAgent(
  job: Schedule,
  home: string,
  onTamper?: (reason: string, cwd: string) => void,
  control?: ScheduleControl,
): Promise<ScheduleRunTelemetry> {
  const cwd = job.cwd ?? scheduleDefaultCwd(home);
  if (cwd === scheduleDefaultCwd(home)) fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  // Resolving a stored UNC or volume-GUID path can block the whole process, so it is refused
  // before the overlap check (which would resolve it) and before anything is read.
  if (isUnresolvableWorkdirPath(cwd)) {
    throw new Error(`the working directory "${cwd}" cannot be resolved safely; refusing to run.`);
  }
  // The same overlap check the CLI applies: a workdir that can reach NEXON_HOME lets the model
  // rewrite the trust list and the settings the run obeys.
  if (workdirOverlapsHome(home, cwd)) {
    throw new Error(
      `NEXON_HOME ("${home}") overlaps the working directory ("${cwd}"), so a model could rewrite the trust and settings files there; refusing to run.`,
    );
  }
  // The guard snapshot comes first: the hook specs below must be read from the tree the pin
  // recorded, or a repository could swap hooks.json between the pin and the list.
  const pin = pinNexonDir(cwd);
  const sessionDir = path.join(home, "scheduled", job.id);
  fs.mkdirSync(sessionDir, { recursive: true });
  // The prompt's memory index is read from the session folder's `info.json`; a scheduled run has
  // none, so without this the agent would be shown the service's own folder's memory.
  fs.writeFileSync(path.join(sessionDir, "info.json"), JSON.stringify({ cwd }) + "\n", "utf8");
  // A scheduled run must reach the endpoint and the model the user configured: the agent's own
  // defaults are the framework's, not the user's.
  const saved = loadSettings(home);
  const override: Partial<Config> = { ...loadHomeConfig(home), workdir: cwd };
  if (typeof saved.model === "string" && saved.model) override.model = saved.model;
  const effort = saved.reasoning_effort;
  if (isReasoningChoice(effort)) {
    override.reasoningEffort = effort;
  }
  const mode = scheduledMode(home);
  // The hooks a run is guarded by are fixed when it starts: a job that rewrites the project's
  // hooks.json must not be able to switch its own guard off half way through. A scratch workspace
  // is Nexon's own folder, not the person's configuration, so only a trusted folder's project hooks
  // run; the home's own hooks always do.
  const folderTrusted = isTrusted(cwd, home);
  const hookSpecs = listHooks({ cwd, home, trusted: folderTrusted })
    .filter((spec) => folderTrusted || spec.scope === "user");
  // A scheduled run must reach the provider the settings name, in this scheduler's home: without
  // both, the agent would resolve profiles from the process's default home.
  const savedProvider = typeof saved.provider === "string" ? saved.provider : "";
  if (savedProvider !== "" && !getProvider(home, savedProvider) && unreadableProviderIds(home).includes(savedProvider)) {
    // The settings name a provider whose row cannot be read: using another one would send the
    // prompt, and that provider's key, to an endpoint the user did not choose.
    throw new Error(`The selected provider "${savedProvider}" cannot be read; fix it in Settings.`);
  }
  const providerId = savedProvider !== "" && getProvider(home, savedProvider) ? savedProvider : undefined;
  // A change to the project's `.nexon/` mid-run means the guard may have been replaced: stop the
  // turn and refuse every command that follows. The reason is re-thrown after `run()` so `trigger`
  // records it as `lastError`.
  let tampered: string | null = null;
  let tamperRecordFailure: string | null = null;
  let agent: Agent | null = null;
  const hooks = unattendedHooks({
    cwd,
    home,
    specs: hookSpecs,
    pin,
    onTamper: (reason) => {
      tampered = reason;
      // The tampered tree must never become the next run's baseline. Quarantine first, then
      // withdraw trust; each write is independent so one failing does not skip the other.
      const recorded = recordTamper(cwd, home, reason);
      tamperRecordFailure = recorded.failure;
      onTamper?.(reason, cwd);
      agent?.interrupt();
      agent?.setGate(async () => ({
        deny: `the project's .nexon/ changed during this run (${stripControls(reason)}); no further commands will run`,
      }));
    },
  });
  agent = new Agent({
    sessionDir,
    task: job.prompt,
    configOverride: override,
    resume: fs.existsSync(path.join(sessionDir, "transcript.json")),
    home,
    // A scheduled run is unattended task work: no conversation review or advisor checks.
    reviewExcluded: true,
    ...(providerId ? { providerId } : {}),
    // The user's hooks guard scheduled work too: a PreToolUse hook written to stop a command must
    // not stop applying the moment nobody is watching.
    hooks,
    // Every event is what tells the watchdog that the run is still working. A long but busy run is
    // left alone; only silence stops it.
    onEvent: () => control?.alive(),
  });
  agent.setGate(async (command, tool) => unattendedGate(command, mode, cwd, home, tool, sessionDir));
  // The watchdog stops the run through the same interrupt a person would use.
  control?.signal.addEventListener("abort", () => agent?.interrupt(), { once: true });
  if (control?.signal.aborted) agent.interrupt();
  let result: { error: string; reply: string };
  try {
    // A script target runs the saved program through the code tool's path instead of prompting the
    // model; the gate, trust rules, sub-call limits and output cut are the same ones a model gets.
    // The run's own signal reaches the program, so a stop or watchdog timeout aborts it. A script
    // emits no model events, so the watchdog is told it is alive while the code tool's own
    // timeout keeps a hung program bounded.
    if (job.script) {
      const heartbeat = setInterval(() => control?.alive(), 5_000);
      heartbeat.unref?.();
      try {
        result = await scriptResult(agent, job, control?.signal);
      } finally {
        clearInterval(heartbeat);
      }
    } else {
      const run = await agent.run();
      result = { error: run.status === "done" ? "" : String(run.status), reply: String(run.reply ?? "") };
    }
  } finally {
    agent.dispose();
  }
  if (tampered !== null) {
    const stopped = `Stopped: the project's .nexon/ changed during the run (${stripControls(tampered)}).`;
    if (tamperRecordFailure !== null) {
      // Neither record could be written: the person has to remove the trust entry by hand, and the
      // job is disabled so it cannot re-pin the changed tree.
      throw new ScheduleTamperError(
        `${stopped} ${stripControls(tamperRecordFailure)}; remove "${trustedFile(home)}" by hand.`,
      );
    }
    throw new ScheduleTamperError(stopped);
  }
  const reply = String(result.reply ?? "").trim();
  if (!result.error) return { error: "", reply };
  return { error: reply ? `${result.error}: ${reply}` : result.error, reply };
}

export class Scheduler {
  readonly home: string;
  readonly file: string;
  readonly ledgerFile: string;
  private jobs: Schedule[] = [];
  private readonly execute: (job: Schedule, control: ScheduleControl) => Promise<string | ScheduleRunTelemetry>;
  private readonly clock: () => number;
  private readonly tickMs: number;
  private readonly watchdogMs: number;
  private readonly onTamper: ((reason: string, cwd: string) => void) | undefined;
  private readonly deliver: ((event: ScheduledRunDelivery) => void) | undefined;
  private readonly onComplete: ((notice: TaskCompletionNotice) => void) | undefined;
  private readonly running = new Set<string>();
  private readonly activeControllers = new Map<string, AbortController>();
  private timer: NodeJS.Timeout | null = null;
  /** A startup write that failed: tick retries it instead of running the overdue jobs late. */
  private startupPending: Schedule[] | null = null;
  /** Read errors are kept for callers that want to explain an empty list. */
  readonly loadError: string | null = null;
  /** A corrupt or future-version file is read-only: saving refuses rather than overwriting it. */
  private readonly storageReadOnly: boolean = false;

  constructor(opts: SchedulerOptions = {}) {
    this.home = opts.home ?? nexonHome();
    this.file = schedulesFile(this.home);
    this.ledgerFile = scheduleLogFile(this.home);
    this.onTamper = opts.onTamper;
    this.deliver = opts.deliver;
    this.onComplete = opts.onComplete;
    this.execute = opts.execute ?? ((job, control) => runWithAgent(job, this.home, this.onTamper, control));
    this.clock = opts.now ?? Date.now;
    this.tickMs = Math.max(1_000, opts.tickMs ?? DEFAULT_TICK_MS);
    this.watchdogMs = Math.max(1, opts.watchdogMs ?? SCHEDULE_WATCHDOG_MS);
    const read = readVersionedJson(this.file, SCHEDULES_STORAGE);
    this.storageReadOnly = read.readOnly;
    this.loadError = read.status === "ok" || read.status === "missing"
      ? null
      : read.error ?? "could not read schedules";
    if (read.status === "ok" && Array.isArray(read.data)) {
      for (const row of read.data) {
        const job = normalize(row);
        if (job) this.jobs.push(job);
      }
    }
  }

  /** The jobs as the page sees them. */
  list(): Schedule[] {
    return this.jobs.map(cloneSchedule);
  }

  get(id: string): Schedule | null {
    const job = this.jobs.find((row) => row.id === id);
    return job ? cloneSchedule(job) : null;
  }

  /** True while this id has an in-flight run. */
  isRunning(id: string): boolean {
    return this.running.has(id);
  }

  /** Stop an in-flight run for `id`; false when it is not running. */
  cancel(id: string): boolean {
    const controller = this.activeControllers.get(id);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  /** Recent ledger entries from `schedules.log.jsonl`, newest first. */
  history(id?: string, limit = 50): ScheduleLedgerRow[] {
    return readLedgerTail<ScheduleLedgerRow>(this.ledgerFile, id, limit);
  }

  /**
   * Create a schedule, or update one when `id` names an existing job. Validation
   * happens before anything is written; `cron` and `everyMinutes` are mutually
   * exclusive and one of them is required.
   */
  save(input: ScheduleInput): Schedule {
    const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
    const rawScript = typeof input.script === "string" && input.script.trim() ? input.script.trim() : null;
    if (rawScript !== null && rawScript.length > MAX_SCHEDULE_SCRIPT_CHARS) {
      throw new ScheduleError(`A scheduled script path may be at most ${MAX_SCHEDULE_SCRIPT_CHARS} characters.`);
    }
    if (rawScript !== null && (rawScript.includes("\0") || /(^|[\\/])\.\.([\\/]|$)/.test(rawScript) || path.isAbsolute(rawScript))) {
      throw new ScheduleError("A scheduled script path must be relative to an allowlisted scripts folder, without ..");
    }
    if (!prompt && rawScript === null) throw new ScheduleError("A schedule needs a prompt or a saved script.");
    if (prompt.length > MAX_SCHEDULE_PROMPT_CHARS) {
      throw new ScheduleError(`A scheduled prompt may be at most ${MAX_SCHEDULE_PROMPT_CHARS} characters.`);
    }
    // A script target and a prompt describe the same run; the script wins only because it is the
    // more specific choice. Keeping both would hide the prompt from the person who wrote it.
    const script = rawScript;

    const cronText = typeof input.cron === "string" && input.cron.trim() ? input.cron.trim() : null;
    const everyMinutes = typeof input.everyMinutes === "number" && input.everyMinutes !== null ? input.everyMinutes : null;
    if ((cronText === null) === (everyMinutes === null)) {
      throw new ScheduleError("Choose either a cron expression or everyMinutes, not both.");
    }
    if (cronText !== null && !parseCron(cronText)) {
      throw new ScheduleError("The cron expression is not valid (five fields: minute hour day month weekday).");
    }
    if (everyMinutes !== null) {
      if (!Number.isInteger(everyMinutes) || everyMinutes < 1 || everyMinutes > 525_600) {
        throw new ScheduleError("everyMinutes must be a whole number between 1 and 525600.");
      }
    }

    const existingId = typeof input.id === "string" && input.id.trim() ? input.id.trim() : "";
    let existing: Schedule | undefined;
    if (existingId) {
      if (!ID_RE.test(existingId)) throw new ScheduleError("A schedule id may only use lowercase letters, digits and dashes.");
      existing = this.jobs.find((row) => row.id === existingId);
      if (!existing) throw new ScheduleError("No such schedule.", 404);
    } else if (this.jobs.length >= MAX_SCHEDULES) {
      // A new one, not an edit: the list is bounded so that nothing can pile up runs.
      throw new ScheduleError(`At most ${MAX_SCHEDULES} schedules can be kept; delete one first.`);
    }
    const id = existing?.id ?? `${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;

    const cwd = typeof input.cwd === "string" && input.cwd.trim()
      ? path.resolve(input.cwd)
      : existing?.cwd ?? scheduleDefaultCwd(this.home);
    const enabled = input.enabled === undefined ? existing?.enabled ?? true : input.enabled === true;
    const name = input.name === undefined
      ? (existing?.name ?? null)
      : (typeof input.name === "string" && input.name.trim() ? input.name.trim().slice(0, 120) : null);
    const deliver = input.deliver === undefined
      ? existing?.deliver ?? null
      : input.deliver === "assistant" ? "assistant" : null;
    const now = this.clock();
    const draft: Schedule = {
      id,
      ...(name ? { name } : {}),
      // A script target stores no prompt: one target per schedule, so editing cannot leave a stale
      // prompt behind that the run never uses.
      prompt: script !== null ? "" : prompt,
      ...(script !== null ? { script } : {}),
      cron: cronText,
      everyMinutes,
      cwd,
      enabled,
      deliver,
      lastRun: existing?.lastRun ?? null,
      // Paused schedules carry no planned next run so the UI does not mislead the user.
      nextRun: enabled ? this.nextAfter(cronText, everyMinutes, now) : null,
      lastError: existing?.lastError ?? null,
    };

    const at = this.jobs.findIndex((row) => row.id === id);
    const next = at >= 0
      ? this.jobs.map((row, index) => (index === at ? draft : row))
      : [...this.jobs, draft];
    this.commit(next);
    return cloneSchedule(draft);
  }

  /** Delete one schedule. Throws on a malformed id; false when it is unknown. */
  remove(id: string): boolean {
    if (!ID_RE.test(id)) {
      throw new ScheduleError("A schedule id may only use lowercase letters, digits and dashes.");
    }
    const at = this.jobs.findIndex((row) => row.id === id);
    if (at < 0) return false;
    this.commit(this.jobs.filter((_, index) => index !== at));
    return true;
  }

  /**
   * Run one job now, without waiting for it. Returns at once; `skipped` says the
   * same job was already running.
   */
  runNow(id: string): RunResult {
    const job = this.get(id);
    if (!job) return { ok: false, started: false, skipped: false, error: "No such schedule." };
    if (this.running.has(id)) {
      this.noteSkip(id, this.clock());
      return { ok: true, started: false, skipped: true };
    }
    void this.trigger(job).catch(() => undefined);
    return { ok: true, started: true, skipped: false };
  }

  /**
   * One polling pass: run every enabled job whose `nextRun` is due. A job that
   * is still running is skipped and its next occurrence is planned from `at`.
   */
  async tick(at = this.clock()): Promise<void> {
    if (this.startupPending) {
      try {
        this.commit(this.startupPending);
        this.startupPending = null;
      } catch {
        // Still not writable: wait for the next tick rather than run overdue jobs late.
        return;
      }
    }
    const due = this.jobs.filter((job) => job.enabled && job.nextRun !== null && job.nextRun <= at);
    const work: Promise<void>[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];
    for (const job of due) {
      if (this.running.has(job.id)) {
        const reason = `Skipped at ${new Date(at).toISOString()}: the previous run was still in progress.`;
        skipped.push({ id: job.id, reason: summary(reason) });
        continue;
      }
      work.push(this.trigger(job));
    }
    if (skipped.length > 0) {
      const byId = new Map(skipped.map((row) => [row.id, row.reason]));
      const next = this.jobs.map((row) => {
        const reason = byId.get(row.id);
        if (reason === undefined) return row;
        return {
          ...row,
          lastError: reason,
          nextRun: this.nextAfter(row.cron, row.everyMinutes, at),
        };
      });
      this.commit(next);
      for (const row of skipped) {
        this.appendLedger({ id: row.id, at, outcome: "skipped", ms: 0, error: row.reason });
      }
    }
    await Promise.all(work);
  }

  /**
   * Start polling. A job whose next occurrence passed while the process was not
   * running is recorded as missed and never executed late.
   */
  start(): void {
    if (this.timer) return;
    const now = this.clock();
    let changed = false;
    const next = this.jobs.map((job) => {
      if (!job.enabled) return job;
      if (job.nextRun === null) {
        changed = true;
        return { ...job, nextRun: this.nextAfter(job.cron, job.everyMinutes, now) };
      }
      if (job.nextRun <= now) {
        changed = true;
        return {
          ...job,
          lastError: summary(
            `Missed a scheduled run at ${new Date(job.nextRun).toISOString()} while Nexon was not running.`,
          ),
          nextRun: this.nextAfter(job.cron, job.everyMinutes, now),
        };
      }
      return job;
    });
    if (changed) {
      try {
        this.commit(next);
      } catch {
        // Startup must not crash when the missed-run note cannot be written. Until it is written,
        // tick retries the note instead of running the overdue job late.
        this.startupPending = next;
      }
    }
    this.timer = setInterval(() => {
      void this.tick().catch(() => undefined);
    }, this.tickMs);
    // A scheduler must not keep a short-lived process (tests, `nexon web --json`) alive.
    this.timer.unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private async trigger(job: Schedule): Promise<void> {
    if (this.running.has(job.id)) return;
    this.running.add(job.id);
    const started = this.clock();
    let outcome: ScheduleOutcome = "error";
    let detail = "";
    let ms = 0;
    try {
      // At most once: the next occurrence is planned and written down before the run is dispatched,
      // so a process that crashes mid-run cannot start the same occurrence again after a restart.
      // Inside the try: a failed write must still release the running mark in finally.
      this.patch(job.id, { nextRun: this.nextAfter(job.cron, job.everyMinutes, started) });
      const cwd = job.cwd ?? scheduleDefaultCwd(this.home);
      if (cwd === scheduleDefaultCwd(this.home)) fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
      // A folder that can reach NEXON_HOME can rewrite the trust list and the settings this job
      // obeys, so it is refused with the same rule the CLI uses. An unresolvable path is refused
      // first: asking whether it overlaps would block the process. A scratch workspace needs no
      // trust: it holds nothing of the person's.
      const refusal = checkUnattendedCwd(this.home, cwd);
      if (refusal) {
        detail = refusal;
        outcome = "skipped";
      } else {
        const watchdog = this.startWatchdog();
        this.activeControllers.set(job.id, watchdog.controller);
        let result: string | ScheduleRunTelemetry;
        try {
          result = await this.execute(job, watchdog.control);
        } finally {
          this.activeControllers.delete(job.id);
          watchdog.stop();
        }
        const telemetry = typeof result === "string" ? { error: result } : result;
        const cancelled = watchdog.cancelled();
        detail = watchdog.stopped()
          ? telemetry.error || `Stopped: no activity for ${Math.round(this.watchdogMs / 1000)} seconds.`
          : cancelled
            ? telemetry.error || "Stopped by user."
            : telemetry.error;
        if (watchdog.stopped() || cancelled) outcome = "stopped";
        else if (detail) outcome = "error";
        else outcome = "done";
        if (job.deliver === "assistant" && this.deliver) {
          this.deliver({
            scheduleId: job.id,
            // What the run was asked and what it answered are command-shaped text that never went
            // through a card: they are redacted before they become part of the conversation.
            prompt: redactSecretsWithCount(job.prompt || (job.script ? `script ${job.script}` : "")).text,
            reply: redactSecretsWithCount(telemetry.reply ?? "").text,
            ok: outcome === "done",
            ...(detail ? { error: summary(detail) } : {}),
            at: this.clock(),
          });
        }
      }
      const finished = this.clock();
      ms = finished - started;
      this.patch(job.id, { lastRun: finished, lastError: detail ? summary(detail) : null });
    } catch (err) {
      const finished = this.clock();
      ms = finished - started;
      const tampered = err instanceof ScheduleTamperError;
      detail = errorMessage(err);
      outcome = "error";
      try {
        this.patch(job.id, {
          lastRun: finished,
          // A tampered run stops the job: it must not re-pin the changed tree on its next occurrence.
          nextRun: tampered ? null : this.nextAfter(job.cron, job.everyMinutes, finished),
          lastError: summary(detail),
          ...(tampered ? { enabled: false } : {}),
        });
      } catch (patchError) {
        // A second failed write (the first one is what brought us here) must not escape the run.
        detail = detail || errorMessage(patchError);
      }
    } finally {
      const doneAt = this.clock();
      this.appendLedger({ id: job.id, at: doneAt, outcome, ms, ...(detail ? { error: summary(detail) } : {}) });
      if (this.onComplete) {
        try {
          const title = job.name?.trim() || job.prompt.trim().slice(0, 60) || job.script || job.id;
          const text = detail
            ? summary(detail)
            : (outcome === "done" ? "" : outcome);
          this.onComplete({
            kind: "schedule",
            id: job.id,
            title,
            ok: outcome === "done",
            outcome,
            summary: text,
            at: doneAt,
          });
        } catch {
          // notice delivery must never fail the run
        }
      }
      this.running.delete(job.id);
    }
  }

  /**
   * The inactivity watchdog: a timer rearmed by every event the run produces. It stops the run
   * through the same signal a person's interrupt uses, and says afterwards whether it fired. A
   * long but busy run never reaches the timeout; only silence does.
   */
  private startWatchdog(): {
    controller: AbortController;
    control: ScheduleControl;
    stop: () => void;
    stopped: () => boolean;
    cancelled: () => boolean;
  } {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | null = null;
    let fired = false;
    const arm = (): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        fired = true;
        controller.abort();
      }, this.watchdogMs);
    };
    arm();
    return {
      controller,
      control: { alive: arm, signal: controller.signal },
      stop: () => { if (timer) { clearTimeout(timer); timer = null; } },
      stopped: () => fired,
      cancelled: () => controller.signal.aborted && !fired,
    };
  }

  /** Append one attempt to `<home>/schedules.log.jsonl`; a failure here never fails the run. */
  private appendLedger(row: ScheduleLedgerRow): void {
    try {
      fs.mkdirSync(path.dirname(this.ledgerFile), { recursive: true, mode: 0o700 });
      fs.appendFileSync(this.ledgerFile, `${JSON.stringify(row)}\n`, "utf8");
    } catch {
      // The ledger is a diagnostic record; the schedule itself was already updated.
    }
  }

  /** Update a job that still exists; a job deleted while running is not resurrected. */
  private patch(id: string, changes: Partial<Schedule>): void {
    const at = this.jobs.findIndex((row) => row.id === id);
    if (at < 0) return;
    this.commit(this.jobs.map((row, index) => (index === at ? { ...row, ...changes } : row)));
  }

  private noteSkip(id: string, at: number): void {
    const index = this.jobs.findIndex((row) => row.id === id);
    if (index < 0) return;
    const reason = `Skipped at ${new Date(at).toISOString()}: the previous run was still in progress.`;
    const next = this.jobs.map((row, i) => (i === index ? { ...row, lastError: summary(reason) } : row));
    this.commit(next);
    this.appendLedger({ id, at, outcome: "skipped", ms: 0, error: summary(reason) });
  }

  private nextAfter(cron: string | null, everyMinutes: number | null, from: number): number | null {
    return nextRunAfter(cron, everyMinutes, from);
  }

  /** Write `next` and only then swap it in, so a failed write leaves memory unchanged. */
  private commit(next: Schedule[]): void {
    this.persist(next);
    this.jobs = next;
  }

  private persist(list: Schedule[] = this.jobs): void {
    if (this.storageReadOnly) {
      throw new ScheduleError(
        `schedules.json is read-only until it is repaired: ${this.loadError ?? "it could not be read"}`,
      );
    }
    fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
    writeVersionedJson(this.file, SCHEDULES_STORAGE, list);
  }
}
