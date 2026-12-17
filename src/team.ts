import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { oneLine } from "./text.js";
import { isReasoningEffort } from "./provider.js";
import { getProvider } from "./providers/store.js";
import { overlapMessage, workdirOverlapsHome } from "./unattended.js";
import {
  atomicWriteJson,
  checkWorkdirPath,
  nexonHome,
  withFileLock,
} from "./session.js";

/**
 * Agent Teams: a Lead session plus persistent Worker sessions, kept in `<home>/teams.json`.
 *
 * This module owns the stored shapes, validation and the atomic read-modify-write cycle. The
 * service that drives controllers lives in `team-service.ts`; keeping storage here means a corrupt
 * file is detected before any caller can overwrite it.
 */

export type TeamPermissionMode = "plan" | "confirm" | "autonomous" | "full";
export type TeamWorkerDefaultMode = "inherit" | TeamPermissionMode;
export type TeamWorkerStatus = "idle" | "running" | "done" | "error";
export type TeamStatus = "active" | "completed" | "cancelled";

export interface TeamSettings {
  worker_soft_limit: number;
  worker_hard_limit: number;
  default_worker_mode: TeamWorkerDefaultMode;
  /** Close an idle Worker's controller after this many minutes; 0 keeps it open. */
  worker_idle_release_minutes: number;
}

/** A worker as a caller names it (internal camelCase shape is converted to JSON snake_case). */
export interface TeamWorkerSpec {
  role: string;
  label: string;
  model?: string;
  providerId?: string;
  effort?: string;
  mode?: TeamPermissionMode;
  workdir?: string;
  worktree?: boolean;
  sourceBranch?: string;
  initialTask?: string;
}

/** One member saved in a reusable team template: the same fields as a worker spec. */
export type SavedTeamMember = TeamWorkerSpec;

export interface TeamQueuedMessage {
  id: string;
  text: string;
  mode: string;
  source?: "lead" | "worker";
}

export interface TeamWorkerView {
  id: string;
  session_id: string;
  role: string;
  label: string;
  status: TeamWorkerStatus;
  focused: boolean;
  queued_count: number;
  queued: TeamQueuedMessage[];
  model: string;
  provider_id: string;
  effort: string;
  mode: string;
  cwd: string;
  worktree: boolean;
  worktree_branch: string;
  last_report_at?: number;
  created_at: number;
  updated_at: number;
}

export interface TeamView {
  id: string;
  lead_session_id: string;
  status: TeamStatus;
  default_worker_mode: TeamWorkerDefaultMode;
  created_at: number;
  updated_at: number;
  workers: TeamWorkerView[];
}

export interface SavedTeamView {
  id: string;
  name: string;
  revision: number;
  members: SavedTeamMember[];
  created_at: number;
  updated_at: number;
}

/** The minimal team link stored on a session record (`SessionRecord.team`). */
export interface TeamLink {
  team_id: string;
  role: "lead" | "worker";
  lead_session_id?: string;
  worker_id?: string;
  role_name?: string;
  label?: string;
}

export interface TeamStoreData {
  version: number;
  teams: TeamView[];
  saved_teams: SavedTeamView[];
  settings: TeamSettings;
}

export const TEAM_PERMISSION_MODES: readonly TeamPermissionMode[] = ["plan", "confirm", "autonomous", "full"];
export const TEAM_WORKER_DEFAULT_MODES: readonly TeamWorkerDefaultMode[] = ["inherit", ...TEAM_PERMISSION_MODES];

export const DEFAULT_TEAM_SETTINGS: TeamSettings = {
  worker_soft_limit: 5,
  worker_hard_limit: 8,
  default_worker_mode: "inherit",
  worker_idle_release_minutes: 30,
};

export const MAX_TEAMS = 200;
export const MAX_SAVED_TEMPLATES = 500;
export const MAX_TEMPLATE_MEMBERS = 32;
const TEAM_STORE_VERSION = 1;

const LABEL = /^[a-z0-9_-]{1,32}$/i;
const SINGLE_LINE_MAX = { model: 200, provider: 128, effort: 32, branch: 200 } as const;
const INITIAL_TASK_MAX = 20_000;
const TEMPLATE_NAME_MAX = 80;

/** An error with an HTTP status and stable code, so routes and tools answer the same thing. */
export class TeamError extends Error {
  readonly status: number;
  readonly code: string;
  readonly extra: Record<string, unknown>;

  constructor(status: number, message: string, code = "team-error", extra: Record<string, unknown> = {}) {
    super(message);
    this.name = "TeamError";
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function isTeamPermissionMode(value: unknown): value is TeamPermissionMode {
  return typeof value === "string" && (TEAM_PERMISSION_MODES as readonly string[]).includes(value);
}

export function isTeamWorkerDefaultMode(value: unknown): value is TeamWorkerDefaultMode {
  return typeof value === "string" && (TEAM_WORKER_DEFAULT_MODES as readonly string[]).includes(value);
}

export function teamStorePath(home = nexonHome()): string {
  return path.join(home, "teams.json");
}

export function defaultTeamSettings(): TeamSettings {
  return { ...DEFAULT_TEAM_SETTINGS };
}

export function defaultTeamStoreData(): TeamStoreData {
  return { version: TEAM_STORE_VERSION, teams: [], saved_teams: [], settings: defaultTeamSettings() };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}

export function newTeamId(): string {
  return newId("team");
}

export function newWorkerId(): string {
  return newId("worker");
}

export function newSavedTeamId(): string {
  return newId("saved");
}

/** One normalised optional line of text: trimmed, no controls, bounded. */
function optionalLine(value: unknown, field: string, max: number, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new TeamError(400, `${label}: ${field} must be a string.`, "team-invalid");
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  if (/[\r\n\t\u0000-\u001f\u007f]/.test(value)) {
    throw new TeamError(400, `${label}: ${field} must be a single line.`, "team-invalid");
  }
  if (trimmed.length > max) {
    throw new TeamError(400, `${label}: ${field} must be at most ${max} characters.`, "team-invalid");
  }
  return trimmed;
}

/** Validate and normalise settings as a whole table; missing fields take their defaults. */
export function validateTeamSettings(input: unknown): TeamSettings {
  if (!isRecord(input)) throw new TeamError(400, "Team settings must be an object.", "team-invalid");
  const rawSoft = input.worker_soft_limit === undefined ? DEFAULT_TEAM_SETTINGS.worker_soft_limit : input.worker_soft_limit;
  const rawHard = input.worker_hard_limit === undefined ? DEFAULT_TEAM_SETTINGS.worker_hard_limit : input.worker_hard_limit;
  const rawMode = input.default_worker_mode === undefined ? DEFAULT_TEAM_SETTINGS.default_worker_mode : input.default_worker_mode;
  const rawIdle = input.worker_idle_release_minutes === undefined
    ? DEFAULT_TEAM_SETTINGS.worker_idle_release_minutes : input.worker_idle_release_minutes;
  if (typeof rawSoft !== "number" || !Number.isInteger(rawSoft) || rawSoft < 1 || rawSoft > 16) {
    throw new TeamError(400, "worker_soft_limit must be an integer from 1 to 16.", "team-settings-invalid");
  }
  if (typeof rawHard !== "number" || !Number.isInteger(rawHard) || rawHard < 1 || rawHard > 32) {
    throw new TeamError(400, "worker_hard_limit must be an integer from 1 to 32.", "team-settings-invalid");
  }
  if (rawSoft > rawHard) {
    throw new TeamError(400, "worker_soft_limit must not exceed worker_hard_limit.", "team-settings-invalid");
  }
  if (!isTeamWorkerDefaultMode(rawMode)) {
    throw new TeamError(
      400,
      'default_worker_mode must be "inherit", "plan", "confirm", "autonomous" or "full".',
      "team-settings-invalid",
    );
  }
  if (typeof rawIdle !== "number" || !Number.isInteger(rawIdle) || rawIdle < 0 || rawIdle > 1440) {
    throw new TeamError(400, "worker_idle_release_minutes must be an integer from 0 to 1440.", "team-settings-invalid");
  }
  return {
    worker_soft_limit: rawSoft,
    worker_hard_limit: rawHard,
    default_worker_mode: rawMode,
    worker_idle_release_minutes: rawIdle,
  };
}

/**
 * Accepts both the API's snake_case fields and the internal camelCase fields, so routes, model
 * tools and direct service callers are validated by one function.
 */
export function normalizeWorkerSpec(input: unknown, home: string, label = "worker"): TeamWorkerSpec {
  if (!isRecord(input)) throw new TeamError(400, `${label}: a worker must be an object.`, "team-invalid");
  const rawRole = input.role;
  if (typeof rawRole !== "string") throw new TeamError(400, `${label}: role must be a non-empty string.`, "team-invalid");
  const role = oneLine(rawRole);
  if (role === "" || role.length > 32) {
    throw new TeamError(400, `${label}: role must be 1 to 32 characters on one line.`, "team-invalid");
  }
  const rawLabel = input.label;
  if (typeof rawLabel !== "string" || !LABEL.test(rawLabel.trim())) {
    throw new TeamError(400, `${label}: label must be 1 to 32 letters, digits, "_" or "-".`, "team-invalid");
  }
  const normalizedLabel = rawLabel.trim().toLowerCase();

  const model = optionalLine(input.model, "model", SINGLE_LINE_MAX.model, label);
  const providerId = optionalLine(
    input.provider_id !== undefined ? input.provider_id : input.providerId,
    "provider_id", SINGLE_LINE_MAX.provider, label,
  );
  const effort = optionalLine(input.effort, "effort", SINGLE_LINE_MAX.effort, label);
  if (effort !== undefined && !isReasoningEffort(effort)) {
    throw new TeamError(400, `${label}: effort must be one of the supported reasoning efforts.`, "team-invalid");
  }
  const rawMode = input.mode;
  let mode: TeamPermissionMode | undefined;
  if (rawMode !== undefined && rawMode !== null && rawMode !== "") {
    if (!isTeamPermissionMode(rawMode)) {
      throw new TeamError(400, `${label}: mode must be plan, confirm, autonomous or full.`, "team-invalid");
    }
    mode = rawMode;
  }
  const rawWorkdir = input.working_dir !== undefined ? input.working_dir : input.workdir;
  let workdir: string | undefined;
  if (rawWorkdir !== undefined && rawWorkdir !== null) {
    const check = checkWorkdirPath(rawWorkdir);
    if (!check.ok) throw new TeamError(400, `${label}: ${check.error}`, "team-invalid");
    if (workdirOverlapsHome(home, check.cwd)) {
      throw new TeamError(400, `${label}: ${overlapMessage(home, check.cwd)}`, "team-invalid");
    }
    workdir = check.cwd;
  }
  const rawWorktree = input.worktree;
  let worktree: boolean | undefined;
  if (rawWorktree !== undefined && rawWorktree !== null) {
    if (typeof rawWorktree !== "boolean") {
      throw new TeamError(400, `${label}: worktree must be a boolean.`, "team-invalid");
    }
    worktree = rawWorktree;
  }
  const sourceBranch = optionalLine(
    input.source_branch !== undefined ? input.source_branch : input.sourceBranch,
    "source_branch", SINGLE_LINE_MAX.branch, label,
  );
  const rawTask = input.initial_task !== undefined ? input.initial_task : input.initialTask;
  let initialTask: string | undefined;
  if (rawTask !== undefined && rawTask !== null) {
    if (typeof rawTask !== "string") {
      throw new TeamError(400, `${label}: initial_task must be a string.`, "team-invalid");
    }
    const task = rawTask.trim();
    if (task.length > INITIAL_TASK_MAX) {
      throw new TeamError(400, `${label}: initial_task must be at most ${INITIAL_TASK_MAX} characters.`, "team-invalid");
    }
    if (task !== "") initialTask = task;
  }
  return {
    role,
    label: normalizedLabel,
    ...(model !== undefined ? { model } : {}),
    ...(providerId !== undefined ? { providerId } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(workdir !== undefined ? { workdir } : {}),
    ...(worktree !== undefined ? { worktree } : {}),
    ...(sourceBranch !== undefined ? { sourceBranch } : {}),
    ...(initialTask !== undefined ? { initialTask } : {}),
  };
}

export function validateWorkerSpec(spec: TeamWorkerSpec, home: string): TeamWorkerSpec {
  return normalizeWorkerSpec(spec, home);
}

/** A spec in the API's snake_case field names. */
export function workerSpecToJson(spec: TeamWorkerSpec): Record<string, unknown> {
  return {
    role: spec.role,
    label: spec.label,
    ...(spec.model !== undefined ? { model: spec.model } : {}),
    ...(spec.providerId !== undefined ? { provider_id: spec.providerId } : {}),
    ...(spec.effort !== undefined ? { effort: spec.effort } : {}),
    ...(spec.mode !== undefined ? { mode: spec.mode } : {}),
    ...(spec.workdir !== undefined ? { working_dir: spec.workdir } : {}),
    ...(spec.worktree !== undefined ? { worktree: spec.worktree } : {}),
    ...(spec.sourceBranch !== undefined ? { source_branch: spec.sourceBranch } : {}),
    ...(spec.initialTask !== undefined ? { initial_task: spec.initialTask } : {}),
  };
}

/** A saved member in the API's snake_case field names. */
export function memberToJson(member: SavedTeamMember): Record<string, unknown> {
  return workerSpecToJson(member);
}

/** A saved template in the API's shape (members included, snake_case). */
export function savedTeamToJson(view: SavedTeamView): Record<string, unknown> {
  return {
    id: view.id,
    name: view.name,
    revision: view.revision,
    members: view.members.map(memberToJson),
    created_at: view.created_at,
    updated_at: view.updated_at,
  };
}

export function savedTeamsToJson(views: readonly SavedTeamView[]): Record<string, unknown>[] {
  return views.map(savedTeamToJson);
}

function normalizeSavedInput(
  input: unknown,
  home: string,
  label: string,
): { id?: string; name: string; revision?: number; members: SavedTeamMember[] } {
  if (!isRecord(input)) throw new TeamError(400, `${label}: a template must be an object.`, "team-template-invalid");
  const rawName = input.name;
  if (typeof rawName !== "string" || oneLine(rawName) === "" || oneLine(rawName).length > TEMPLATE_NAME_MAX) {
    throw new TeamError(400, `${label}: name must be 1 to ${TEMPLATE_NAME_MAX} characters on one line.`, "team-template-invalid");
  }
  const name = oneLine(rawName);
  let id: string | undefined;
  if (input.id !== undefined && input.id !== null && input.id !== "") {
    if (typeof input.id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(input.id)) {
      throw new TeamError(400, `${label}: id is not valid.`, "team-template-invalid");
    }
    id = input.id;
  }
  let revision: number | undefined;
  if (input.revision !== undefined && input.revision !== null) {
    if (typeof input.revision !== "number" || !Number.isInteger(input.revision) || input.revision < 1) {
      throw new TeamError(400, `${label}: revision must be a positive integer.`, "team-template-invalid");
    }
    revision = input.revision;
  }
  const rawMembers = input.members;
  if (!Array.isArray(rawMembers)) {
    throw new TeamError(400, `${label}: members must be an array.`, "team-template-invalid");
  }
  if (rawMembers.length === 0) {
    throw new TeamError(400, `${label}: a template needs at least one member.`, "team-template-invalid");
  }
  if (rawMembers.length > MAX_TEMPLATE_MEMBERS) {
    throw new TeamError(400, `${label}: a template may hold at most ${MAX_TEMPLATE_MEMBERS} members.`, "team-template-invalid");
  }
  const members: SavedTeamMember[] = [];
  const labels = new Set<string>();
  rawMembers.forEach((member, index) => {
    const normalized = normalizeWorkerSpec(member, home, `${label} member ${index + 1}`);
    if (normalized.providerId !== undefined) {
      const provider = getProvider(home, normalized.providerId);
      if (!provider) {
        throw new TeamError(400, `${label}: provider "${normalized.providerId}" does not exist.`, "provider-not-found");
      }
      if (provider.enabled === false) {
        throw new TeamError(400, `${label}: provider "${normalized.providerId}" is disabled.`, "provider-disabled");
      }
    }
    if (labels.has(normalized.label)) {
      throw new TeamError(400, `${label}: duplicate label "${normalized.label}".`, "team-template-invalid");
    }
    labels.add(normalized.label);
    members.push(normalized);
  });
  return { ...(id !== undefined ? { id } : {}), name, ...(revision !== undefined ? { revision } : {}), members };
}

/**
 * Normalise a whole templates table. Existing ids keep their creation time and revision unless
 * their content changed (then the revision increments). A client revision that does not match the
 * stored one is a conflict, not an overwrite: `extra.templates` carries the current table.
 */
export function validateSavedTemplates(
  input: unknown,
  home: string,
  current: readonly SavedTeamView[] = [],
): SavedTeamView[] {
  if (!Array.isArray(input)) {
    throw new TeamError(400, "templates must be an array.", "team-template-invalid");
  }
  if (input.length > MAX_SAVED_TEMPLATES) {
    throw new TeamError(400, `At most ${MAX_SAVED_TEMPLATES} templates may be saved.`, "team-template-invalid");
  }
  const now = Date.now();
  const existingById = new Map(current.map((row) => [row.id, row]));
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const out: SavedTeamView[] = [];
  input.forEach((raw, index) => {
    const label = `template ${index + 1}`;
    const parsed = normalizeSavedInput(raw, home, label);
    const existing = parsed.id !== undefined ? existingById.get(parsed.id) : undefined;
    if (parsed.id !== undefined) {
      if (seenIds.has(parsed.id)) {
        throw new TeamError(400, `${label}: duplicate template id "${parsed.id}".`, "team-template-invalid");
      }
      seenIds.add(parsed.id);
    }
    if (seenNames.has(parsed.name.toLowerCase())) {
      throw new TeamError(400, `${label}: duplicate template name "${parsed.name}".`, "team-template-invalid");
    }
    seenNames.add(parsed.name.toLowerCase());
    if (existing) {
      if (parsed.revision !== existing.revision) {
        throw new TeamError(
          409,
          `Template "${existing.name}" was changed elsewhere (revision ${existing.revision}, sent ${parsed.revision}). Reload and try again.`,
          "revision-conflict",
          { templates: savedTeamsToJson(current) },
        );
      }
      const unchanged = existing.name === parsed.name
        && JSON.stringify(existing.members) === JSON.stringify(parsed.members);
      out.push({
        id: existing.id,
        name: parsed.name,
        revision: unchanged ? existing.revision : existing.revision + 1,
        members: parsed.members,
        created_at: existing.created_at,
        updated_at: unchanged ? existing.updated_at : now,
      });
      return;
    }
    // An id naming no stored template is treated as new under that id only when it did not claim
    // to be an existing revision; a revision with no row means the client's table is stale.
    if (parsed.id !== undefined && parsed.revision !== undefined && parsed.revision > 1) {
      throw new TeamError(
        409,
        `Template "${parsed.name}" was not found at revision ${parsed.revision}. Reload and try again.`,
        "revision-conflict",
        { templates: savedTeamsToJson(current) },
      );
    }
    out.push({
      id: parsed.id ?? newSavedTeamId(),
      name: parsed.name,
      revision: 1,
      members: parsed.members,
      created_at: now,
      updated_at: now,
    });
  });
  return out;
}

function validTeamView(value: unknown): value is TeamView {
  if (!isRecord(value)) return false;
  if (typeof value.id !== "string" || typeof value.lead_session_id !== "string") return false;
  if (value.status !== "active" && value.status !== "completed" && value.status !== "cancelled") return false;
  if (!isTeamWorkerDefaultMode(value.default_worker_mode)) return false;
  if (!Array.isArray(value.workers)) return false;
  return value.workers.every((worker) => isRecord(worker)
    && typeof worker.id === "string"
    && typeof worker.session_id === "string"
    && typeof worker.role === "string"
    && typeof worker.label === "string");
}

function validSavedTeamView(value: unknown): value is SavedTeamView {
  if (!isRecord(value)) return false;
  if (typeof value.id !== "string" || typeof value.name !== "string") return false;
  if (typeof value.revision !== "number" || !Number.isInteger(value.revision) || value.revision < 1) return false;
  if (!Array.isArray(value.members)) return false;
  return value.members.every((member) => isRecord(member) && typeof member.role === "string" && typeof member.label === "string");
}

/**
 * Read the store. A missing file is an empty store; an unreadable or malformed one is reported as
 * `error` and returns defaults, and `mutateTeamStore` refuses to write over it.
 */
export function readTeamStore(home = nexonHome()): { data: TeamStoreData; error?: string } {
  const file = teamStorePath(home);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { data: defaultTeamStoreData() };
    }
    return {
      data: defaultTeamStoreData(),
      error: `teams.json could not be read (${(err as NodeJS.ErrnoException).code ?? "error"})`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { data: defaultTeamStoreData(), error: "teams.json is not valid JSON" };
  }
  if (!isRecord(parsed)) {
    return { data: defaultTeamStoreData(), error: "teams.json does not hold an object" };
  }
  const teams = parsed.teams === undefined ? [] : parsed.teams;
  const saved = parsed.saved_teams === undefined ? [] : parsed.saved_teams;
  if (!Array.isArray(teams) || !teams.every(validTeamView)) {
    return { data: defaultTeamStoreData(), error: "teams.json has an invalid teams list" };
  }
  if (!Array.isArray(saved) || !saved.every(validSavedTeamView)) {
    return { data: defaultTeamStoreData(), error: "teams.json has an invalid saved_teams list" };
  }
  let settings: TeamSettings;
  try {
    settings = validateTeamSettings(parsed.settings === undefined ? {} : parsed.settings);
  } catch {
    return { data: defaultTeamStoreData(), error: "teams.json has invalid settings" };
  }
  return {
    data: {
      version: typeof parsed.version === "number" ? parsed.version : TEAM_STORE_VERSION,
      teams: teams as TeamView[],
      saved_teams: saved as SavedTeamView[],
      settings,
    },
  };
}

/**
 * Locked read-modify-write. The callback mutates the data it is handed and returns the result; a
 * throw leaves the file untouched. A corrupt store is never silently replaced.
 */
export function mutateTeamStore<T>(home: string, fn: (data: TeamStoreData) => T): T {
  const file = teamStorePath(home);
  return withFileLock(file, () => {
    const read = readTeamStore(home);
    if (read.error) {
      throw new TeamError(
        500,
        `${read.error}; refusing to overwrite it. Fix or remove ${file} first.`,
        "team-store-corrupt",
      );
    }
    const data = read.data;
    const result = fn(data);
    data.version = TEAM_STORE_VERSION;
    atomicWriteJson(file, data);
    return result;
  });
}

/** The team link stored on a session record, if any. */
export function teamLinkForRecord(record: { team?: TeamLink } | null | undefined): TeamLink | null {
  return record?.team ?? null;
}
