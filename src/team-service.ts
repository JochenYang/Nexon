import fs from "node:fs";
import path from "node:path";
import { oneLine } from "./text.js";
import { teamPromptText, teamStateText } from "./prompt.js";
import type { SessionController } from "./controller.js";
import type { SessionRecord, SessionStore } from "./session.js";
import { isTrusted } from "./session.js";
import { resolvesToCredential } from "./policy.js";
import { getProvider } from "./providers/store.js";
import type { TeamMessageSender } from "./agent.js";
import {
  MAX_TEAMS,
  MAX_SAVED_TEMPLATES,
  MAX_TEAM_REPORTS,
  TeamError,
  newReportId,
  newTeamId,
  newWorkerId,
  normalizeWorkerSpec,
  readTeamStore,
  savedTeamsToJson,
  savedTeamToJson,
  teamLinkForRecord,
  validateSavedTemplates,
  validateTeamSettings,
  mutateTeamStore,
  isTeamPermissionMode,
  isTeamWorkerDefaultMode,
  type SavedTeamView,
  type TeamLink,
  type TeamPermissionMode,
  type TeamReport,
  type TeamReportKind,
  type TeamSettings,
  type TeamStoreData,
  type TeamView,
  type TeamWorkerSpec,
  type TeamWorkerStatus,
  type TeamWorkerView,
} from "./team.js";

/** Unclaimed conclusions kept per team: a Worker cannot grow the pending list without bound. */
const MAX_PENDING_REPORTS_PER_TEAM = 100;
import {
  TEAM_LEAD_TOOL_NAMES,
  TEAM_WORKER_TOOL_NAMES,
  teamLeadToolDefinitions,
  teamWorkerToolDefinitions,
} from "./team-tools.js";
import {
  BUILTIN_TEAM_TEMPLATES,
  builtinTeamTemplate,
  builtinTemplateToSaved,
  enabledBuiltinTemplateIds,
  isBuiltinTemplateCommand,
  type BuiltinTeamTemplate,
} from "./team-templates.js";

export interface TeamServiceDeps {
  home: string;
  store: SessionStore;
  createSession(cwd: string | null, opts?: { worktree?: boolean; sourceBranch?: string }): { id: string; cwd: string; worktree?: boolean; worktree_branch?: string };
  getRecord(id: string): SessionRecord | null;
  patchSession(id: string, changes: Partial<SessionRecord>): SessionRecord | null;
  controller(id: string): SessionController | null;
  archiveWorkerSession(id: string): { ok: boolean; error?: string; worktree?: { kept: boolean; reason?: string } };
  deleteSession?(id: string): unknown;
  notifyTeamChanged?(team: TeamView | null, sessionIds: string[]): void;
  refreshTeamContext?(sessionId: string): void;
  /** An already-open controller, without creating one (restart reconciliation). */
  peekController?(id: string): SessionController | null;
  /** Close and forget an idle Worker's controller when nothing is viewing it; false if busy/viewed. */
  releaseController?(id: string): boolean;
}

export interface CreateWorkerResult {
  ok: boolean;
  role: string;
  label: string;
  worker?: TeamWorkerView;
  worker_id?: string;
  session_id?: string;
  initial_task_state?: string;
  queued_message_id?: string;
  error?: string;
}

export interface CreateWorkersResult {
  team: TeamView;
  results: CreateWorkerResult[];
  softWarning?: string;
}

export interface SendReceipt {
  worker_id: string;
  session_id: string;
  wake_kind: "started" | "queued" | "steered";
  queued_message_id?: string;
  queued_count?: number;
}

export interface InterruptReceipt {
  worker_id: string;
  session_id: string;
  stop_outcome: "requested" | "no-active-turn";
  wake_kind?: "started" | "queued" | "steered";
  queued_message_id?: string;
}

export interface ArchiveResult {
  ok: boolean;
  worker_id: string;
  session_id: string;
  error?: string;
  worktree?: { kept: boolean; reason?: string };
}

export interface StoreLeadReportReceipt {
  worker_id: string;
  session_id: string;
  kind: TeamReportKind;
  report_id: string;
  stored: true;
  pending: true;
  review: boolean;
}

export interface ClaimReportsReceipt {
  team_id: string;
  claimed: TeamReport[];
  already_claimed: string[];
  missing: string[];
  pending_count: number;
  delivered: boolean;
}

export interface PendingReportsPayload {
  team_id: string;
  reports: TeamReport[];
  count: number;
}

interface WorkerLocation {
  team: TeamView;
  worker: TeamWorkerView;
}

const RELEVANT_EVENTS = new Set(["user", "tool_start", "queue_changed", "unqueued", "turn_end", "idle"]);
const MAX_MESSAGE_CHARS = 50_000;
const REVIEW_ROLE = /(?:^|[-_\s])(?:verif\w*|review\w*|audit\w*)(?:$|[-_\s])/i;

/** Review/verification Workers produce review conclusions; their reports use the same claim gate. */
function isReviewWorker(role: string, label: string): boolean {
  return REVIEW_ROLE.test(role) || REVIEW_ROLE.test(label);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function workerTitle(role: string, label: string): string {
  return label === role ? `Worker · ${role}` : `Worker · ${role} · ${label}`;
}

function oneLineBrackets(value: string): string {
  return oneLine(value).replace(/[[\]]/g, "");
}

function leadMessagePrefix(title: string): string {
  const clean = oneLineBrackets(title).slice(0, 80);
  return clean ? `[From Lead · ${clean}]` : "[From Lead]";
}

function workerMessagePrefix(role: string, label: string): string {
  return `[From Worker · ${oneLineBrackets(role).slice(0, 32)} · ${oneLineBrackets(label).slice(0, 32)}]`;
}

function messageForLead(title: string, message: string): string {
  return `${leadMessagePrefix(title)} ${message}`;
}

function resolveWorkerMode(
  explicit: TeamPermissionMode | undefined,
  fromTemplate: boolean,
  allowFullFromTemplate: boolean,
  teamDefault: string,
  leadMode: string,
): TeamPermissionMode {
  if (explicit !== undefined) {
    // A template's full mode does not take effect until it is explicitly allowed on creation.
    if (fromTemplate && explicit === "full" && !allowFullFromTemplate) return "confirm";
    return explicit;
  }
  if (isTeamWorkerDefaultMode(teamDefault) && teamDefault !== "inherit") return teamDefault;
  const lead = isTeamPermissionMode(leadMode) ? leadMode : "confirm";
  return lead === "full" ? "confirm" : lead;
}

/** Validate a provider reference; a missing or disabled profile is refused before a session exists. */
function checkProvider(home: string, providerId: string | undefined): void {
  if (!providerId) return;
  const provider = getProvider(home, providerId);
  if (!provider) throw new TeamError(400, `Provider "${providerId}" does not exist.`, "provider-not-found");
  if (provider.enabled === false) throw new TeamError(400, `Provider "${providerId}" is disabled.`, "provider-disabled");
}

/**
 * Drives the Agent Teams lifecycle on top of SessionStore and SessionController. Every method is
 * synchronous: the whole operation (store write, session creation, controller attach, dispatch)
 * runs in one event-loop turn, so two requests in this process cannot interleave mid-batch, while
 * the file lock protects writes against another process.
 */
export class TeamService {
  private readonly deps: TeamServiceDeps;
  private readonly home: string;
  private readonly attached = new WeakSet<SessionController>();
  private readonly unsubscribes = new Map<string, () => void>();
  /** Worker ids that already sent an explicit report in the current turn. */
  private readonly explicitReports = new Set<string>();
  /** In-memory last-activity clock per open controller, for idle release. */
  private readonly lastActivity = new Map<string, number>();

  constructor(deps: TeamServiceDeps) {
    this.deps = deps;
    this.home = deps.home;
  }

  close(): void {
    for (const off of this.unsubscribes.values()) {
      try { off(); } catch { /* already closed */ }
    }
    this.unsubscribes.clear();
    this.lastActivity.clear();
  }

  /** Forget a controller that was closed by idle release; the next use opens a fresh one. */
  forgetController(sessionId: string): void {
    const off = this.unsubscribes.get(sessionId);
    if (off) {
      try { off(); } catch { /* already closed */ }
      this.unsubscribes.delete(sessionId);
    }
    this.lastActivity.delete(sessionId);
  }

  /**
   * Close idle Worker controllers after the configured quiet minutes (0 keeps them open). The
   * session, transcript and worktree stay; only the in-memory controller is dropped, so the next
   * message opens it again. A busy or currently viewed Worker is never released.
   */
  sweepIdleWorkers(now = Date.now()): number {
    const read = this.readData();
    if (read.error) return 0;
    const minutes = read.data.settings.worker_idle_release_minutes;
    if (typeof minutes !== "number" || minutes <= 0) return 0;
    if (!this.deps.releaseController) return 0;
    const cutoff = now - minutes * 60_000;
    let released = 0;
    for (const team of read.data.teams) {
      if (team.status !== "active") continue;
      for (const worker of team.workers) {
        const controller = this.deps.peekController?.(worker.session_id) ?? null;
        if (!controller || controller.hasActiveWork()) continue;
        const last = this.lastActivity.get(worker.session_id);
        if (last === undefined || last > cutoff) continue;
        if (this.deps.releaseController(worker.session_id)) {
          this.forgetController(worker.session_id);
          released += 1;
        }
      }
    }
    return released;
  }

  // ---------------------------------------------------------------- lookups

  private readData(): { data: TeamStoreData; error?: string } {
    return readTeamStore(this.home);
  }

  private requireOpenTeam(leadSessionId: string): TeamView {
    const read = this.readData();
    if (read.error) throw new TeamError(500, `${read.error}; refusing to change the team store.`, "team-store-corrupt");
    const team = read.data.teams.find((row) => row.status === "active" && row.lead_session_id === leadSessionId);
    if (!team) throw new TeamError(409, "No active team for this Lead session.", "team-not-active");
    return clone(team);
  }

  /** Resolve a template id from the user's table first, then the enabled built-in catalog. */
  private templateFor(id: string, data: TeamStoreData): { template: SavedTeamView; builtin: boolean } {
    const user = data.saved_teams.find((row) => row.id === id);
    if (user) return { template: user, builtin: false };
    const builtin = builtinTeamTemplate(id);
    if (!builtin) throw new TeamError(404, "No saved team template with that id.", "team-template-not-found");
    if (!enabledBuiltinTemplateIds(data.settings).includes(id)) {
      throw new TeamError(409, "This built-in team template is disabled; enable it in Settings → Team first.", "team-template-disabled");
    }
    return { template: builtinTemplateToSaved(builtin), builtin: true };
  }

  /** The built-in catalog with each preset's current enabled flag for Settings → Team. */
  private builtinTemplatesPayload(settings: TeamSettings): Record<string, unknown>[] {
    const enabled = new Set(enabledBuiltinTemplateIds(settings));
    return BUILTIN_TEAM_TEMPLATES.map((row: BuiltinTeamTemplate) => ({
      ...savedTeamToJson(builtinTemplateToSaved(row)),
      name_key: row.nameKey,
      description_key: row.descriptionKey,
      source: "builtin",
      enabled: enabled.has(row.id),
    }));
  }

  /** The active team this session is Lead or Worker of; null outside a team or after it ended. */  activeTeamFor(sessionId: string): TeamView | null {    const read = this.readData();
    if (read.error) return null;
    const team = read.data.teams.find((row) => row.status === "active"
      && (row.lead_session_id === sessionId || row.workers.some((worker) => worker.session_id === sessionId)));
    return team ? clone(team) : null;
  }

  private locateWorker(team: TeamView, target: unknown): TeamWorkerView {
    const wanted = String(target ?? "").trim();
    if (!wanted) throw new TeamError(400, "A worker id, label or role is required.", "worker-required");
    const byId = team.workers.find((worker) => worker.id === wanted);
    if (byId) return byId;
    const lower = wanted.toLowerCase();
    const byLabel = team.workers.find((worker) => worker.label.toLowerCase() === lower);
    if (byLabel) return byLabel;
    const byRole = team.workers.filter((worker) => worker.role.toLowerCase() === lower);
    if (byRole.length === 1) return byRole[0];
    if (byRole.length > 1) {
      throw new TeamError(409, `Several workers have role "${wanted}"; name one by worker_id or label.`, "worker-ambiguous");
    }
    throw new TeamError(404, `No worker in this team matches "${wanted.slice(0, 80)}".`, "worker-not-found");
  }

  resolveWorker(leadSessionId: string, target: string): { team: TeamView; worker: TeamWorkerView } {
    const team = this.requireOpenTeam(leadSessionId);
    const worker = this.locateWorker(team, target);
    return { team, worker };
  }

  private workerLocationForSession(sessionId: string): WorkerLocation | null {
    const read = this.readData();
    if (read.error) return null;
    for (const team of read.data.teams) {
      if (team.status !== "active") continue;
      const worker = team.workers.find((row) => row.session_id === sessionId);
      if (worker) return { team: clone(team), worker: clone(worker) };
    }
    return null;
  }

  /** The recognized tool definitions, call dispatcher and prompt for one session. */
  teamContextFor(sessionId: string): {
    definitions: unknown[];
    call: (name: string, args: unknown, signal?: AbortSignal) => Promise<{ ok: boolean; text: string }>;
    prompt: string;
    state?: string;
    link: TeamLink;
    describe?: (name: string, args: unknown) => string | undefined;
  } | null {
    const record = this.deps.getRecord(sessionId);
    const link = teamLinkForRecord(record);
    if (!record || !link) return null;
    const read = this.readData();
    if (read.error) return null;
    const team = read.data.teams.find((row) => row.id === link.team_id && row.status === "active");
    if (!team) return null;
    if (link.role === "lead" || team.lead_session_id === sessionId) {
      if (team.lead_session_id !== sessionId) return null;
      const leadLink: TeamLink = { team_id: team.id, role: "lead" };
      const pendingReports = read.data.reports.filter((report) => report.team_id === team.id && report.status === "pending").length;
      const prompt = teamPromptText(leadLink);
      const state = teamStateText(leadLink, {
        members: team.workers.map((worker) => ({
          worker_id: worker.id, role: worker.role, label: worker.label, status: worker.status,
        })),
        pendingReports,
      });
      return {
        link: leadLink,
        prompt,
        ...(state ? { state } : {}),
        definitions: teamLeadToolDefinitions(),
        call: (name, args, signal) => this.callLeadTool(sessionId, name, args, signal),
        describe: (name, args) => this.describeLeadTool(name, args),
      };
    }
    const worker = team.workers.find((row) => row.session_id === sessionId);
    if (!worker) return null;
    const workerLink: TeamLink = {
      team_id: team.id,
      role: "worker",
      lead_session_id: team.lead_session_id,
      worker_id: worker.id,
      role_name: worker.role,
      label: worker.label,
      ...(worker.role_prompt ?? record.team?.role_prompt
        ? { role_prompt: worker.role_prompt ?? record.team?.role_prompt }
        : {}),
    };
    return {
      link: workerLink,
      prompt: teamPromptText(workerLink),
      definitions: teamWorkerToolDefinitions(),
      call: (name, args) => this.callWorkerTool(sessionId, name, args),
    };
  }

  // ---------------------------------------------------------------- tools

  private async callLeadTool(
    leadSessionId: string,
    name: string,
    args: unknown,
    _signal?: AbortSignal,
  ): Promise<{ ok: boolean; text: string }> {
    if (!(TEAM_LEAD_TOOL_NAMES as readonly string[]).includes(name)) {
      return { ok: false, text: `[nexon] "${name}" is not a Lead team tool.` };
    }
    const row = isRecord(args) ? args : {};
    try {
      let result: unknown;
      if (name === "start_team") {
        const mode = typeof row.default_worker_mode === "string" ? row.default_worker_mode : undefined;
        if (mode === "full") {
          throw new TeamError(403, "A model tool cannot set the team default to full access; the person must choose it in Team settings.", "team-full-refused");
        }
        const saved = typeof row.saved_team_id === "string" && row.saved_team_id.trim()
          ? row.saved_team_id.trim() : undefined;
        if (saved) {
          const read = this.readData();
          if (read.error) throw new TeamError(500, `${read.error}; refusing to change the team store.`, "team-store-corrupt");
          const template = this.templateFor(saved, read.data).template;
          if (template.members.length > read.data.settings.worker_hard_limit) {
            throw new TeamError(409, `This template has ${template.members.length} member(s) and the hard limit is ${read.data.settings.worker_hard_limit}.`, "team-worker-limit");
          }
        }
        const team = this.startTeam(leadSessionId, mode ? { default_worker_mode: mode } : {});
        if (saved) {
          const created = this.createWorkers(leadSessionId, [], { savedTeamId: saved, fromTool: true });
          result = { team: created.team, results: created.results };
        } else {
          result = { team };
        }
      } else if (name === "create_workers") {
        const workers = row.workers === undefined ? [] : row.workers;
        if (!Array.isArray(workers)) throw new TeamError(400, "workers must be an array.", "team-invalid");
        const saved = typeof row.saved_team_id === "string" && row.saved_team_id.trim()
          ? row.saved_team_id.trim() : undefined;
        result = this.createWorkers(leadSessionId, workers as TeamWorkerSpec[], { ...(saved ? { savedTeamId: saved } : {}), fromTool: true });
      } else if (name === "send_to_worker") {
        if (typeof row.worker !== "string" || typeof row.message !== "string") {
          throw new TeamError(400, "send_to_worker needs worker and message.", "team-invalid");
        }
        result = this.sendToWorker(leadSessionId, row.worker, row.message, {
          delivery: row.delivery === "steer" ? "steer" : "queue",
        });
      } else if (name === "interrupt_worker") {
        if (typeof row.worker !== "string" || typeof row.message !== "string") {
          throw new TeamError(400, "interrupt_worker needs worker and message.", "team-invalid");
        }
        result = this.interruptWorker(leadSessionId, row.worker, row.message);
      } else if (name === "list_workers") {
        result = this.listWorkers(leadSessionId);
      } else if (name === "claim_reports") {
        if (row.report_ids !== undefined && !Array.isArray(row.report_ids)) {
          throw new TeamError(400, "report_ids must be an array of conclusion ids.", "team-invalid");
        }
        const reportIds = Array.isArray(row.report_ids)
          ? row.report_ids.map((id) => {
            if (typeof id !== "string" || id.trim() === "") {
              throw new TeamError(400, "report_ids must contain only non-empty strings.", "team-invalid");
            }
            return id.trim();
          })
          : undefined;
        result = this.claimReports(leadSessionId, reportIds, { deliver: false });
      } else if (name === "team_control") {
        if (typeof row.action !== "string") throw new TeamError(400, "team_control needs an action.", "team-invalid");
        const changes = isRecord(row.changes) ? row.changes : undefined;
        if (row.action === "update" && (changes?.mode === "full" || changes?.mode === "")) {
          throw new TeamError(403, "A model tool cannot grant full access; the person must set it in the team panel.", "team-full-refused");
        }
        result = this.control(leadSessionId, row.action, {
          worker: typeof row.worker === "string" ? row.worker : undefined,
          changes: row.changes,
          queueId: typeof row.queue_id === "string" ? row.queue_id : undefined,
          queueIds: Array.isArray(row.queue_ids) ? row.queue_ids.filter((id): id is string => typeof id === "string") : undefined,
          message: typeof row.message === "string" ? row.message : undefined,
          direction: typeof row.direction === "string" ? row.direction : undefined,
          position: typeof row.position === "number" ? row.position : undefined,
        });
      } else {
        return { ok: false, text: `[nexon] unknown team tool "${name}".` };
      }
      const text = JSON.stringify(result);
      return { ok: true, text: text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text };
    } catch (err) {
      const message = err instanceof TeamError ? err.message : errorText(err);
      return { ok: false, text: `[nexon] ${message}` };
    }
  }

  /**
   * Readable summary for an approval card: the template and member roles, modes, directories,
   * models and first tasks the call would actually create or change.
   */
  private describeLeadTool(name: string, args: unknown): string | undefined {
    const row = isRecord(args) ? args : {};
    const clean = (value: unknown, max = 80): string => oneLine(String(value ?? "")).slice(0, max);
    const specText = (raw: unknown, index: number): string => {
      if (!isRecord(raw)) return `#${index + 1}`;
      const bits = [`role=${clean(raw.role)}`, `label=${clean(raw.label)}`];
      if (typeof raw.mode === "string" && raw.mode) bits.push(`mode=${clean(raw.mode, 20)}`);
      if (raw.worktree === true) {
        bits.push(`worktree${typeof raw.source_branch === "string" && raw.source_branch ? `(${clean(raw.source_branch)})` : ""}`);
      }
      if (typeof raw.working_dir === "string" && raw.working_dir) bits.push(`dir=${clean(raw.working_dir, 200)}`);
      if (typeof raw.model === "string" && raw.model) bits.push(`model=${clean(raw.model)}`);
      if (typeof raw.initial_task === "string" && raw.initial_task.trim()) {
        bits.push(`task="${clean(raw.initial_task.trim(), 60)}"`);
      }
      return `#${index + 1} ${bits.join(" ")}`;
    };
    if (name === "start_team" || name === "create_workers") {
      const bits: string[] = [];
      if (typeof row.default_worker_mode === "string" && row.default_worker_mode) {
        bits.push(`default_mode=${clean(row.default_worker_mode, 20)}`);
      }
      const saved = typeof row.saved_team_id === "string" ? row.saved_team_id.trim() : "";
      if (saved) {
        const read = this.readData();
        const template = read.error ? undefined : read.data.saved_teams.find((entry) => entry.id === saved);
        bits.push(template
          ? `template "${clean(template.name)}": ${template.members.slice(0, 50).map(specText).join("; ")}`
          : `template ${clean(saved)}`);
      }
      if (Array.isArray(row.workers)) bits.push(`workers: ${row.workers.slice(0, 50).map(specText).join("; ")}`);
      return bits.length ? `${name}: ${bits.join(" | ")}` : undefined;
    }
    if (name === "team_control" && row.action === "update" && typeof row.worker === "string" && isRecord(row.changes)) {
      return `team_control update ${clean(row.worker)}: ${Object.entries(row.changes)
        .map(([key, value]) => `${clean(key, 30)}=${clean(value, 80)}`).join(", ")}`;
    }
    if (name === "team_control" && (row.action === "queue_edit" || row.action === "queue_merge" || row.action === "queue_top" || row.action === "queue_move")) {
      const target = typeof row.worker === "string" ? clean(row.worker) : "";
      const extra = row.action === "queue_edit" && typeof row.message === "string"
        ? ` text="${clean(row.message)}"`
        : row.action === "queue_merge" && Array.isArray(row.queue_ids)
          ? ` ids=${row.queue_ids.slice(0, 20).map((id) => clean(id, 64)).join(",")}`
          : row.action === "queue_move"
            ? ` direction=${clean(row.direction ?? row.position ?? "", 20)}`
            : "";
      return `team_control ${row.action} ${target}${extra}`;
    }
    return undefined;
  }

  private async callWorkerTool(
    workerSessionId: string,
    name: string,
    args: unknown,
  ): Promise<{ ok: boolean; text: string }> {
    if (!(TEAM_WORKER_TOOL_NAMES as readonly string[]).includes(name)) {
      return { ok: false, text: `[nexon] "${name}" is not available to a Worker; Workers cannot create teams or Workers.` };
    }
    const row = isRecord(args) ? args : {};
    try {
      if (name === "read_lead") {
        const location = this.workerLocationForSession(workerSessionId);
        if (!location) throw new TeamError(409, "This conversation is not an active Worker.", "worker-not-found");
        const lead = this.deps.getRecord(location.team.lead_session_id);
        if (!lead) throw new TeamError(404, "The Lead session no longer exists.", "lead-not-found");
        const rawLimit = typeof row.limit === "number" && Number.isFinite(row.limit) ? Math.trunc(row.limit) : 12;
        const limit = Math.max(1, Math.min(30, rawLimit));
        const history: Array<{ role: string; text: string; at?: number; from?: string; sender?: unknown }> = [];
        const controller = this.deps.peekController?.(lead.id) ?? null;
        // The Lead's held journal lines go to disk first: the Worker reads the file below.
        controller?.syncJournal();
        try {
          const journal = path.join(this.deps.store.dir(lead.id), "log", "journal.jsonl");
          // Read only the tail of a possibly large journal: the bounded result must not cost a
          // whole-file synchronous parse on every Worker call.
          const size = fs.statSync(journal).size;
          const maxBytes = 256 * 1024;
          const start = Math.max(0, size - maxBytes);
          const length = size - start;
          const buffer = Buffer.alloc(length);
          const fd = fs.openSync(journal, "r");
          try { fs.readSync(fd, buffer, 0, length, start); } finally { fs.closeSync(fd); }
          let raw = buffer.toString("utf8");
          if (start > 0) {
            const newline = raw.indexOf("\n");
            raw = newline >= 0 ? raw.slice(newline + 1) : "";
          }
          const rows: Array<{ role: string; text: string; at?: number; n?: number }> = [];
          const teamCreatedAt = location.team.created_at / 1000;
          const withdrawn = new Set<number>();
          for (const line of raw.split(/\r?\n/)) {
            if (!line.trim()) continue;
            let event: Record<string, unknown>;
            try { event = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
            if (event.type === "steer_withdrawn" && typeof event.n === "number") {
              withdrawn.add(event.n);
              continue;
            }
            // Only the Lead's own visible replies after this team was opened: the person's private
            // messages and other Workers' reports are not the Worker's to read.
            if (event.type !== "assistant") continue;
            if (typeof event.at === "number" && event.at + 1 < teamCreatedAt) continue;
            const text = typeof event.text === "string" ? event.text.trim() : "";
            if (!text) continue;
            rows.push({
              role: "assistant",
              text: text.length > 1500 ? `${text.slice(0, 1497)}...` : text,
              ...(typeof event.at === "number" && Number.isFinite(event.at) ? { at: event.at } : {}),
            });
          }
          history.push(...rows.filter((row) => row.n === undefined || !withdrawn.has(row.n)).slice(-limit));
        } catch { /* a Lead without a journal yet has no history to read */ }
        if (history.length === 0) {
          // A provider that answered without streaming leaves no assistant journal row; the
          // controller still holds its last reply in memory, so the Worker sees that instead.
          const reply = controller?.lastTurnReply().trim() ?? "";
          if (reply) history.push({ role: "assistant", text: reply.length > 1500 ? `${reply.slice(0, 1497)}...` : reply });
        }
        const queue = { total: 0, from_worker: 0, from_lead: 0 };
        if (controller) {
          const state = controller.state();
          const raw = Array.isArray(state.queued_messages) ? state.queued_messages as Array<Record<string, unknown>> : [];
          for (const entry of raw) {
            if (entry.source === "worker") { queue.from_worker += 1; queue.total += 1; }
            else if (entry.source === "lead") { queue.from_lead += 1; queue.total += 1; }
          }
        }
        const text = JSON.stringify({
          lead: {
            session_id: lead.id,
            title: lead.title ?? "",
            mode: lead.mode ?? "confirm",
            cwd: lead.cwd,
            archived: lead.archived === true,
            busy: controller?.busy === true,
          },
          history,
          queue,
        });
        return { ok: true, text: text.length > MAX_MESSAGE_CHARS * 2 ? `${text.slice(0, MAX_MESSAGE_CHARS * 2)}...` : text };
      }
      if (typeof row.message !== "string" || !row.message.trim()) {
        throw new TeamError(400, "send_to_lead needs a non-empty message.", "team-invalid");
      }
      const kind = row.kind === "question" || row.kind === "progress" ? row.kind : "report";
      const receipt = this.sendToLead(workerSessionId, row.message, kind);
      const text = JSON.stringify(receipt);
      return { ok: true, text: text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text };
    } catch (err) {
      return { ok: false, text: `[nexon] ${err instanceof TeamError ? err.message : errorText(err)}` };
    }
  }

  // ---------------------------------------------------------------- lifecycle

  startTeam(leadSessionId: string, opts: { default_worker_mode?: string } = {}): TeamView {
    const record = this.deps.getRecord(leadSessionId);
    if (!record) throw new TeamError(404, "No such Lead session.", "session-not-found");
    if (record.archived || record.kind === "assistant") {
      throw new TeamError(409, "This conversation cannot start a team.", "team-session-unavailable");
    }
    const priorLink = teamLinkForRecord(record);
    if (priorLink?.role === "worker") {
      throw new TeamError(409, "A Worker cannot start a team (no nested teams).", "team-nested");
    }
    if (record.mode === "plan") {
      throw new TeamError(409, "Plan mode cannot start a team; switch this conversation to another mode first.", "team-plan-mode");
    }
    if (opts.default_worker_mode !== undefined && !isTeamWorkerDefaultMode(opts.default_worker_mode)) {
      throw new TeamError(400, "default_worker_mode is not valid.", "team-invalid");
    }
    const created = mutateTeamStore(this.home, (data) => {
      if (data.teams.length >= MAX_TEAMS) {
        throw new TeamError(400, `At most ${MAX_TEAMS} teams may be stored.`, "team-limit");
      }
      const conflict = data.teams.find((row) => row.status === "active"
        && (row.lead_session_id === leadSessionId || row.workers.some((worker) => worker.session_id === leadSessionId)));
      if (conflict) {
        throw new TeamError(409, "This conversation already has an active team.", "team-active");
      }
      const nested = data.teams.find((row) => row.workers.some((worker) => worker.session_id === leadSessionId));
      if (nested) throw new TeamError(409, "A Worker cannot start a team (no nested teams).", "team-nested");
      const mode = opts.default_worker_mode ?? data.settings.default_worker_mode;
      if (!isTeamWorkerDefaultMode(mode)) throw new TeamError(400, "default_worker_mode is not valid.", "team-invalid");
      const now = Date.now();
      const team: TeamView = {
        id: newTeamId(),
        lead_session_id: leadSessionId,
        status: "active",
        default_worker_mode: mode,
        created_at: now,
        updated_at: now,
        workers: [],
      };
      data.teams.push(team);
      return clone(team);
    });
    const leadLink: TeamLink = { team_id: created.id, role: "lead" };
    const patched = this.deps.patchSession(leadSessionId, { team: leadLink });
    if (!patched) {
      // The session vanished between the check and the write: drop the team rather than leave it.
      try {
        mutateTeamStore(this.home, (data) => {
          data.teams = data.teams.filter((row) => row.id !== created.id);
        });
      } catch { /* best effort */ }
      throw new TeamError(404, "The Lead session no longer exists.", "session-not-found");
    }
    this.notifyChanged(created);
    return created;
  }

  createWorkers(
    leadSessionId: string,
    specs: TeamWorkerSpec[],
    opts: { savedTeamId?: string; allowFullFromTemplate?: boolean; fromTool?: boolean } = {},
  ): CreateWorkersResult {
    if (!Array.isArray(specs)) throw new TeamError(400, "workers must be an array.", "team-invalid");
    const lead = this.deps.getRecord(leadSessionId);
    if (!lead) throw new TeamError(404, "No such Lead session.", "session-not-found");
    if (lead.archived || lead.kind === "assistant") {
      throw new TeamError(409, "This conversation cannot start or join a team.", "team-session-unavailable");
    }
    if (lead.team?.role === "worker") {
      throw new TeamError(409, "A Worker cannot create Workers (no nested teams).", "team-nested");
    }
    if (lead.mode === "plan") {
      throw new TeamError(409, "Plan mode cannot create Workers; switch this conversation to another mode first.", "team-plan-mode");
    }
    const read = this.readData();
    if (read.error) throw new TeamError(500, `${read.error}; refusing to change the team store.`, "team-store-corrupt");
    const team = read.data.teams.find((row) => row.status === "active" && row.lead_session_id === leadSessionId);
    if (!team) throw new TeamError(409, "No active team for this Lead session.", "team-not-active");
    const settings = read.data.settings;
    const template = opts.savedTeamId
      ? this.templateFor(opts.savedTeamId, read.data).template
      : undefined;
    const candidates: Array<{ spec: TeamWorkerSpec; fromTemplate: boolean }> = [];
    const results: CreateWorkerResult[] = [];
    const usedLabels = new Set(team.workers.map((worker) => worker.label.toLowerCase()));
    const uniqueLabel = (base: string): string => {
      if (!usedLabels.has(base)) {
        usedLabels.add(base);
        return base;
      }
      for (let index = 2; index < 1000; index += 1) {
        const suffix = `-${index}`;
        const candidate = `${base.slice(0, Math.max(1, 32 - suffix.length))}${suffix}`.toLowerCase();
        if (!usedLabels.has(candidate)) {
          usedLabels.add(candidate);
          return candidate;
        }
      }
      throw new TeamError(400, `Could not derive a unique label from "${base}".`, "team-invalid");
    };
    if (template) {
      template.members.forEach((member, index) => {
        try {
          const normalized = normalizeWorkerSpec(member, this.home, `template member ${index + 1}`);
          normalized.label = uniqueLabel(normalized.label.toLowerCase());
          candidates.push({ spec: normalized, fromTemplate: true });
        } catch (err) {
          results.push({ ok: false, role: String(member.role ?? ""), label: String(member.label ?? ""), error: errorText(err) });
        }
      });
    }
    specs.forEach((raw, index) => {
      let normalized: TeamWorkerSpec;
      try {
        normalized = normalizeWorkerSpec(raw, this.home, `worker ${index + 1}`);
      } catch (err) {
        const row: Record<string, unknown> = isRecord(raw) ? (raw as Record<string, unknown>) : {};
        results.push({
          ok: false,
          role: typeof row.role === "string" ? row.role : "",
          label: typeof row.label === "string" ? row.label : "",
          error: errorText(err),
        });
        return;
      }
      if (usedLabels.has(normalized.label)) {
        results.push({
          ok: false, role: normalized.role, label: normalized.label,
          error: `The label "${normalized.label}" is already used in this team.`,
        });
        return;
      }
      usedLabels.add(normalized.label);
      candidates.push({ spec: normalized, fromTemplate: false });
    });
    if (candidates.length === 0 && results.length === 0) {
      throw new TeamError(400, "At least one Worker is required.", "team-invalid");
    }
    const existing = team.workers.length;
    const hard = settings.worker_hard_limit;
    const soft = settings.worker_soft_limit;
    if (existing + candidates.length > hard) {
      const remaining = Math.max(0, hard - existing);
      throw new TeamError(
        409,
        `This team has ${existing} worker(s) and the hard limit is ${hard}; ${remaining} slot(s) remain.`,
        "team-worker-limit",
      );
    }
    const softWarning = existing + candidates.length > soft
      ? `This team will have ${existing + candidates.length} workers, above the soft limit of ${soft}.`
      : undefined;
    for (const candidate of candidates) {
      const spec = candidate.spec;
      if (spec.workdir && resolvesToCredential(spec.workdir, this.home)) {
        results.push({ ok: false, role: spec.role, label: spec.label, error: "That working directory is a credential location and cannot be used." });
        continue;
      }
      if (opts.fromTool && spec.workdir && !isTrusted(spec.workdir, this.home)) {
        results.push({ ok: false, role: spec.role, label: spec.label, error: "That working directory is not trusted; the person must open or trust it first." });
        continue;
      }
      if (candidate.fromTemplate && spec.workdir && !isTrusted(spec.workdir, this.home)) {
        results.push({ ok: false, role: spec.role, label: spec.label, error: "That template working directory is not trusted; open or trust it first." });
        continue;
      }
      const mode = resolveWorkerMode(
        spec.mode, candidate.fromTemplate, opts.allowFullFromTemplate === true,
        team.default_worker_mode, lead.mode ?? "confirm",
      );
      if (opts.fromTool && mode === "full") {
        results.push({ ok: false, role: spec.role, label: spec.label, error: "Full access cannot be granted by a model tool; the person must set it in the team panel." });
        continue;
      }
      let sessionInfo: { id: string; cwd: string; worktree?: boolean; worktree_branch?: string };
      try {
        checkProvider(this.home, spec.providerId);
        const baseCwd = spec.workdir ?? lead.cwd;
        sessionInfo = this.deps.createSession(baseCwd || lead.cwd, {
          worktree: spec.worktree === true,
          ...(spec.worktree === true && spec.sourceBranch ? { sourceBranch: spec.sourceBranch } : {}),
        });
      } catch (err) {
        results.push({ ok: false, role: spec.role, label: spec.label, error: errorText(err) });
        continue;
      }
      const sessionId = sessionInfo.id;
      const workerId = newWorkerId();
      let worker: TeamWorkerView;
      let initialTask: { result: string; queueId?: string; error?: string } | undefined;
      try {
        const patch: Partial<SessionRecord> = {
          title: workerTitle(spec.role, spec.label),
          titleLocked: true,
          mode,
          ...(spec.model !== undefined ? { model: spec.model } : {}),
          ...(spec.providerId !== undefined ? { provider_id: spec.providerId } : {}),
          ...(spec.effort !== undefined ? { reasoning_effort: spec.effort } : {}),
          team: {
            team_id: team.id,
            role: "worker",
            lead_session_id: leadSessionId,
            worker_id: workerId,
            role_name: spec.role,
            label: spec.label,
            ...(spec.rolePrompt !== undefined ? { role_prompt: spec.rolePrompt } : {}),
          },
        };
        if (spec.worktree !== true && path.resolve(sessionInfo.cwd) === path.resolve(lead.cwd) && lead.extra_dirs?.length) {
          patch.extra_dirs = [...lead.extra_dirs];
        }
        if (!this.deps.patchSession(sessionId, patch)) {
          throw new Error("The Worker session record disappeared before it could be linked.");
        }
        const now = Date.now();
        const stored = this.deps.getRecord(sessionId);
        worker = {
          id: workerId,
          session_id: sessionId,
          role: spec.role,
          label: spec.label,
          status: "idle",
          focused: false,
          queued_count: 0,
          queued: [],
          model: stored?.model ?? spec.model ?? "",
          provider_id: stored?.provider_id ?? spec.providerId ?? "",
          effort: stored?.reasoning_effort ?? spec.effort ?? "",
          mode: stored?.mode ?? mode,
          cwd: sessionInfo.cwd,
          worktree: sessionInfo.worktree === true,
          worktree_branch: sessionInfo.worktree_branch ?? "",
          ...(spec.rolePrompt !== undefined ? { role_prompt: spec.rolePrompt } : {}),
          created_at: now,
          updated_at: now,
        };
        mutateTeamStore(this.home, (data) => {
          const current = data.teams.find((row) => row.id === team.id);
          if (!current || current.status !== "active") {
            throw new TeamError(409, "The team is no longer active.", "team-not-active");
          }
          if (!current.workers.some((row) => row.id === workerId)) {
            worker.focused = current.workers.length === 0;
            current.workers.push(clone(worker));
            current.updated_at = now;
          }
        });
        // Building the controller validates the session's model/provider before it is announced.
        if (spec.initialTask) {
          const controller = this.deps.controller(sessionId);
          if (!controller) throw new Error("The Worker controller could not be opened.");
          const sent = controller.sendExternal(messageForLead(lead.title, spec.initialTask), {
            source: "lead",
            sender: { sessionId: leadSessionId },
            mode: "queue",
          });
          initialTask = { result: sent.result, queueId: sent.queueId, error: sent.error };
          if (sent.result === "blocked" || sent.result === "empty") {
            throw new Error(sent.error ?? "The initial task could not be sent.");
          }
          if (sent.result === "started") {
            this.applyWorkerRuntime(team.id, workerId, (row) => {
              if (row.status === "running") return false;
              row.status = "running";
              return true;
            }, false);
          }
          this.syncWorkerQueue(team.id, workerId, controller, false);
        }
      } catch (err) {
        // A per-worker failure leaves the rest of the batch untouched and cleans up this one.
        try {
          mutateTeamStore(this.home, (data) => {
            const current = data.teams.find((row) => row.id === team.id);
            if (!current) return;
            const before = current.workers.length;
            current.workers = current.workers.filter((row) => row.id !== workerId);
            if (current.workers.length !== before) {
              if (!current.workers.some((row) => row.focused) && current.workers.length > 0) {
                current.workers[0].focused = true;
              }
              current.updated_at = Date.now();
            }
          });
        } catch { /* best effort */ }
        try {
          if (this.deps.deleteSession) this.deps.deleteSession(sessionId);
          else this.deps.store.remove(sessionId);
        } catch { /* best effort */ }
        results.push({ ok: false, role: spec.role, label: spec.label, error: errorText(err) });
        continue;
      }
      const currentWorker = this.workerFromStore(team.id, workerId) ?? worker;
      results.push({
        ok: true,
        role: spec.role,
        label: spec.label,
        worker: currentWorker,
        worker_id: workerId,
        session_id: sessionId,
        ...(initialTask ? {
          initial_task_state: initialTask.result,
          ...(initialTask.queueId ? { queued_message_id: initialTask.queueId } : {}),
        } : {}),
      });
    }
    const finalRead = this.readData();
    const finalTeam = finalRead.error
      ? clone(team)
      : clone(finalRead.data.teams.find((row) => row.id === team.id) ?? team);
    if (finalTeam.workers.length > team.workers.length || results.some((row) => row.ok)) {
      this.notifyChanged(finalTeam);
    }
    return { team: finalTeam, results, ...(softWarning ? { softWarning } : {}) };
  }

  private workerFromStore(teamId: string, workerId: string): TeamWorkerView | null {
    const read = this.readData();
    if (read.error) return null;
    const team = read.data.teams.find((row) => row.id === teamId);
    const worker = team?.workers.find((row) => row.id === workerId);
    return worker ? clone(worker) : null;
  }

  private teamFromStore(teamId: string): TeamView | null {
    const read = this.readData();
    if (read.error) return null;
    const team = read.data.teams.find((row) => row.id === teamId);
    return team ? clone(team) : null;
  }

  // ---------------------------------------------------------------- messaging

  sendToWorker(
    leadSessionId: string,
    target: string,
    message: string,
    opts: { delivery?: "queue" | "steer" } = {},
  ): { worker: TeamWorkerView; team: TeamView; receipt: SendReceipt } {
    const clean = String(message ?? "").trim();
    if (!clean) throw new TeamError(400, "A message is required.", "team-invalid");
    if (clean.length > MAX_MESSAGE_CHARS) throw new TeamError(400, `The message exceeds ${MAX_MESSAGE_CHARS} characters.`, "team-invalid");
    const { team, worker } = this.resolveWorker(leadSessionId, target);
    const lead = this.deps.getRecord(leadSessionId);
    const controller = this.deps.controller(worker.session_id);
    if (!controller) throw new TeamError(409, "The Worker session is not available.", "worker-session-unavailable");
    const sent = controller.sendExternal(messageForLead(lead?.title ?? "", clean), {
      source: "lead",
      sender: { sessionId: leadSessionId },
      mode: opts.delivery === "steer" ? "steer" : "queue",
    });
    if (sent.result === "blocked") throw new TeamError(409, sent.error ?? "This Worker cannot receive messages.", "team-blocked");
    if (sent.result === "empty") throw new TeamError(400, "A message is required.", "team-invalid");
    const wakeKind: SendReceipt["wake_kind"] =
      sent.result === "started" ? "started" : sent.result === "steered" ? "steered" : "queued";
    this.applyWorkerRuntime(team.id, worker.id, (row) => {
      let changed = false;
      if (wakeKind === "started" && row.status !== "running") { row.status = "running"; changed = true; }
      return changed;
    }, false);
    this.syncWorkerQueue(team.id, worker.id, controller, false);
    const refreshed = this.workerFromStore(team.id, worker.id) ?? worker;
    const refreshedTeam = this.teamFromStore(team.id) ?? team;
    this.notifyChanged(refreshedTeam);
    return {
      worker: refreshed,
      team: refreshedTeam,
      receipt: {
        worker_id: worker.id,
        session_id: worker.session_id,
        wake_kind: wakeKind,
        ...(sent.queueId ? { queued_message_id: sent.queueId } : {}),
        queued_count: refreshed.queued_count,
      },
    };
  }

  interruptWorker(
    leadSessionId: string,
    target: string,
    message: string,
  ): { worker: TeamWorkerView; team: TeamView; receipt: InterruptReceipt } {
    const clean = String(message ?? "").trim();
    if (!clean) throw new TeamError(400, "A replacement message is required.", "team-invalid");
    if (clean.length > MAX_MESSAGE_CHARS) throw new TeamError(400, `The message exceeds ${MAX_MESSAGE_CHARS} characters.`, "team-invalid");
    const { team, worker } = this.resolveWorker(leadSessionId, target);
    const lead = this.deps.getRecord(leadSessionId);
    const controller = this.deps.controller(worker.session_id);
    if (!controller) throw new TeamError(409, "The Worker session is not available.", "worker-session-unavailable");
    const wasBusy = controller.busy;
    // Register the replacement before stopping, so a stopped turn cannot swallow the new task.
    const sent = controller.sendExternal(messageForLead(lead?.title ?? "", clean), {
      source: "lead",
      sender: { sessionId: leadSessionId },
      mode: "queue",
      priority: true,
    });
    if (sent.result === "blocked") throw new TeamError(409, sent.error ?? "This Worker cannot receive messages.", "team-blocked");
    if (sent.result === "empty") throw new TeamError(400, "A replacement message is required.", "team-invalid");
    if (wasBusy) controller.interrupt();
    const stopOutcome: InterruptReceipt["stop_outcome"] = wasBusy ? "requested" : "no-active-turn";
    const wakeKind = sent.result === "started" ? "started" : sent.result === "steered" ? "steered" : "queued";
    this.applyWorkerRuntime(team.id, worker.id, (row) => {
      const nextStatus = wakeKind === "started" ? "running" : row.status;
      if (row.status === nextStatus) return false;
      row.status = nextStatus;
      return true;
    }, false);
    this.syncWorkerQueue(team.id, worker.id, controller, false);
    const refreshed = this.workerFromStore(team.id, worker.id) ?? worker;
    const refreshedTeam = this.teamFromStore(team.id) ?? team;
    this.notifyChanged(refreshedTeam);
    return {
      worker: refreshed,
      team: refreshedTeam,
      receipt: {
        worker_id: worker.id,
        session_id: worker.session_id,
        stop_outcome: stopOutcome,
        ...(sent.queueId ? { queued_message_id: sent.queueId } : {}),
        wake_kind: wakeKind,
      },
    };
  }

  listWorkers(leadSessionId: string): {
    team: TeamView;
    workers: TeamWorkerView[];
    lead: { session_id: string; title: string; mode: string; cwd: string };
    pending_reports_count: number;
  } {
    const team = this.requireOpenTeam(leadSessionId);
    const read = this.readData();
    const pendingCount = read.error ? 0 : read.data.reports.filter((report) => report.team_id === team.id && report.status === "pending").length;
    const lead = this.deps.getRecord(leadSessionId);
    const workers = team.workers.map((worker) => {
      const controller = this.deps.peekController?.(worker.session_id) ?? null;
      if (!controller) return worker;
      const queued = this.queuedSnapshot(controller.state());
      return { ...worker, queued, queued_count: queued.length };
    });
    return {
      team: { ...team, workers, pending_reports_count: pendingCount },
      workers,
      lead: {
        session_id: leadSessionId,
        title: lead?.title ?? "",
        mode: lead?.mode ?? "confirm",
        cwd: lead?.cwd ?? "",
      },
      pending_reports_count: pendingCount,
    };
  }

  sendToLead(
    workerSessionId: string,
    message: string,
    kind: TeamReportKind = "report",
  ): StoreLeadReportReceipt {
    return this.storeLeadReport(workerSessionId, message, kind, true);
  }

  /**
   * Store a Worker conclusion without delivering it to the Lead. Only an explicit claim
   * (`claimReports`) puts it into the Lead's conversation; the stored record survives restarts.
   */
  private storeLeadReport(
    workerSessionId: string,
    message: string,
    kind: TeamReportKind,
    markExplicit: boolean,
  ): StoreLeadReportReceipt {
    if (kind !== "report" && kind !== "question" && kind !== "progress") {
      throw new TeamError(400, "kind must be report, question or progress.", "team-invalid");
    }
    const clean = String(message ?? "").trim();
    if (!clean) throw new TeamError(400, "A message is required.", "team-invalid");
    if (clean.length > MAX_MESSAGE_CHARS) throw new TeamError(400, `The message exceeds ${MAX_MESSAGE_CHARS} characters.`, "team-invalid");
    const record = this.deps.getRecord(workerSessionId);
    const link = teamLinkForRecord(record);
    if (!link || link.role !== "worker") {
      throw new TeamError(409, "This session is not a Worker in a team.", "worker-not-in-team");
    }
    const stored = mutateTeamStore(this.home, (data) => {
      const team = data.teams.find((row) => row.id === link.team_id && row.status === "active");
      if (!team) throw new TeamError(409, "The team is no longer active.", "team-not-active");
      const worker = team.workers.find((row) => row.session_id === workerSessionId)
        ?? (link.worker_id ? team.workers.find((row) => row.id === link.worker_id) : undefined);
      if (!worker) throw new TeamError(409, "This Worker is no longer on the team.", "worker-not-found");
      const pendingForTeam = data.reports.filter((row) => row.team_id === team.id && row.status === "pending").length;
      if (pendingForTeam >= MAX_PENDING_REPORTS_PER_TEAM) {
        throw new TeamError(409, "Too many unclaimed conclusions are waiting; the Lead must claim them before more arrive.", "reports-pending-full");
      }
      const now = Date.now();
      const report: TeamReport = {
        id: newReportId(),
        team_id: team.id,
        worker_id: worker.id,
        session_id: workerSessionId,
        role: worker.role,
        label: worker.label,
        kind,
        text: clean,
        review: isReviewWorker(worker.role, worker.label),
        status: "pending",
        created_at: now,
      };
      data.reports.push(report);
      if (data.reports.length > MAX_TEAM_REPORTS) {
        // Keep unclaimed conclusions forever; only old claimed rows make room for new ones.
        let excess = data.reports.length - MAX_TEAM_REPORTS;
        data.reports = data.reports.filter((row) => {
          if (excess > 0 && row.status === "claimed") {
            excess -= 1;
            return false;
          }
          return true;
        });
      }
      if (kind === "report") {
        worker.last_report_at = now;
        worker.updated_at = now;
      }
      team.updated_at = now;
      return { report: clone(report), team: clone(team) };
    });
    if (markExplicit && kind === "report") this.explicitReports.add(stored.report.worker_id);
    this.notifyChanged(stored.team);
    this.wakeLeadForStoredReport(stored.team, stored.report);
    return {
      worker_id: stored.report.worker_id,
      session_id: workerSessionId,
      kind,
      report_id: stored.report.id,
      stored: true,
      pending: true,
      review: stored.report.review,
    };
  }

  /**
   * Wake the Lead when a conclusion is stored. The notice names the Worker and says a conclusion
   * is waiting; it never carries the conclusion's text, so the claim gate stays closed while an
   * idle Lead is no longer left waiting for a report that no longer arrives by itself.
   */
  private wakeLeadForStoredReport(team: { lead_session_id: string }, report: TeamReport): void {
    const controller = this.deps.controller(team.lead_session_id);
    if (!controller) return;
    const what = report.kind === "progress" ? "progress update" : report.kind;
    // The claim prefix belongs to a delivered conclusion, so the notice names the Worker without it.
    const who = `Worker ${oneLineBrackets(report.role).slice(0, 32)} (${oneLineBrackets(report.label).slice(0, 32)})`;
    const notice = `[nexon] team notice: a ${what} from ${who} is stored and waiting. `
      + "Call claim_reports to read it; its text is not in your context yet.";
    try {
      controller.sendExternal(notice, { source: "worker", mode: "queue" });
    } catch {
      // The conclusion is stored either way; the person can claim it from the team panel.
    }
  }

  /** Conclusions stored for the active team whose Lead is `leadSessionId`; unclaimed only. */
  listPendingReports(leadSessionId: string): PendingReportsPayload {
    if (typeof leadSessionId !== "string" || leadSessionId.trim() === "") {
      throw new TeamError(400, "session_id is required.", "team-invalid");
    }
    const team = this.requireOpenTeam(leadSessionId);
    const read = this.readData();
    if (read.error) throw new TeamError(500, `${read.error}; refusing to read the team store.`, "team-store-corrupt");
    const reports = read.data.reports
      .filter((report) => report.team_id === team.id && report.status === "pending")
      .map((report) => clone(report));
    return { team_id: team.id, reports, count: reports.length };
  }

  /**
   * Claim stored conclusions for the Lead. Claiming marks them read and delivers each one once;
   * repeating a claim is idempotent and never delivers a conclusion a second time. The Lead's own
   * `claim_reports` tool passes `deliver: false` because its tool result is the delivery.
   */
  claimReports(
    leadSessionId: string,
    reportIds?: readonly string[],
    opts: { deliver?: boolean } = {},
  ): ClaimReportsReceipt {
    if (typeof leadSessionId !== "string" || leadSessionId.trim() === "") {
      throw new TeamError(400, "session_id is required.", "team-invalid");
    }
    let wanted: Set<string> | undefined;
    if (reportIds !== undefined) {
      if (!Array.isArray(reportIds) || reportIds.length > 200
        || reportIds.some((id) => typeof id !== "string" || id.trim() === "")) {
        throw new TeamError(400, "report_ids must be an array of at most 200 non-empty strings.", "team-invalid");
      }
      wanted = new Set(reportIds.map((id) => id.trim()));
    }
    const team = this.requireOpenTeam(leadSessionId);
    const read = this.readData();
    if (read.error) throw new TeamError(500, `${read.error}; refusing to change the team store.`, "team-store-corrupt");
    const scoped = read.data.reports.filter((report) => report.team_id === team.id);
    const selected = wanted ? scoped.filter((report) => wanted.has(report.id)) : scoped;
    const pending = selected.filter((report) => report.status === "pending").map((report) => clone(report));
    const already = selected.filter((report) => report.status === "claimed").map((report) => report.id);
    const known = new Set(scoped.map((report) => report.id));
    const missing = wanted ? [...wanted].filter((id) => !known.has(id)) : [];
    const remaining = scoped.filter((report) => report.status === "pending").length - pending.length;
    if (pending.length === 0) {
      return { team_id: team.id, claimed: [], already_claimed: already, missing, pending_count: remaining, delivered: false };
    }
    const deliver = opts.deliver !== false;
    let controller: SessionController | null = null;
    if (deliver) {
      controller = this.deps.controller(team.lead_session_id);
      if (!controller) throw new TeamError(409, "The Lead session is not available.", "lead-session-unavailable");
    }
    const now = Date.now();
    // Mark claimed before delivering: a crash after the claim loses a report rather than sending
    // it twice, and a failed delivery puts the rows back to pending.
    const claimed = mutateTeamStore(this.home, (data) => {
      const current = data.teams.find((row) => row.id === team.id);
      if (!current || current.status !== "active") throw new TeamError(409, "The team is no longer active.", "team-not-active");
      const out: TeamReport[] = [];
      for (const report of data.reports) {
        if (report.team_id !== team.id || report.status !== "pending") continue;
        if (wanted && !wanted.has(report.id)) continue;
        report.status = "claimed";
        report.claimed_at = now;
        out.push(clone(report));
      }
      current.updated_at = now;
      return out;
    });
    try {
      if (deliver && controller) {
        for (const report of claimed) {
          // Lines after the first are indented, so no line of a Worker's conclusion can stand at
          // column zero as a host line or another speaker's prefix.
          const [firstLine = "", ...restLines] = report.text.split(/\r?\n/);
          const framed = `${firstLine}${restLines.map((line) => `\n  ${line}`).join("")}`;
          const prefixed = `${workerMessagePrefix(report.role, report.label)} ${framed}`;
          const sender: TeamMessageSender = {
            workerId: report.worker_id,
            sessionId: report.session_id,
            role: report.role,
            label: report.label,
          };
          const sent = controller.sendExternal(prefixed, { source: "worker", sender, mode: "queue" });
          if (sent.result === "blocked") throw new TeamError(409, sent.error ?? "The Lead cannot receive the report.", "team-blocked");
          if (sent.result === "empty") throw new TeamError(400, "A message is required.", "team-invalid");
        }
      }
    } catch (err) {
      const ids = new Set(claimed.map((row) => row.id));
      try {
        mutateTeamStore(this.home, (data) => {
          for (const report of data.reports) {
            if (ids.has(report.id) && report.status === "claimed" && report.claimed_at === now) {
              report.status = "pending";
              delete report.claimed_at;
            }
          }
        });
      } catch {
        // The claim stays; the Lead can see it was claimed even though delivery failed.
      }
      throw err instanceof TeamError ? err : new TeamError(409, err instanceof Error ? err.message : String(err), "report-delivery-failed");
    }
    const refreshedTeam = this.teamFromStore(team.id) ?? team;
    this.notifyChanged(refreshedTeam);
    const afterRead = this.readData();
    const pendingCount = afterRead.error
      ? 0
      : afterRead.data.reports.filter((report) => report.team_id === team.id && report.status === "pending").length;
    return {
      team_id: team.id,
      claimed,
      already_claimed: already,
      missing,
      pending_count: pendingCount,
      delivered: deliver,
    };
  }

  // ---------------------------------------------------------------- control

  control(
    leadSessionId: string,
    action: string,
    args: {
      worker?: string; changes?: unknown; queueId?: string; queueIds?: string[];
      message?: string; direction?: string; position?: number;
    } = {},
  ): Record<string, unknown> {
    if (typeof action !== "string" || action === "") throw new TeamError(400, "An action is required.", "team-invalid");
    const team = this.requireOpenTeam(leadSessionId);
    if (action === "end") {
      const results: ArchiveResult[] = [];
      for (const worker of [...team.workers]) {
        results.push(this.archiveOne(leadSessionId, team.id, worker));
      }
      const now = Date.now();
      const updated = mutateTeamStore(this.home, (data) => {
        const current = data.teams.find((row) => row.id === team.id);
        if (!current) return null;
        current.status = "completed";
        current.updated_at = now;
        return clone(current);
      }) ?? this.teamFromStore(team.id) ?? team;
      if (this.deps.getRecord(leadSessionId)?.team) {
        this.deps.patchSession(leadSessionId, { team: undefined });
      }
      this.notifyChanged(updated);
      return { team: updated, results };
    }
    const workerTarget = args.worker ?? "";
    if (action === "idle") {
      const { team: currentTeam, worker } = this.resolveWorker(leadSessionId, workerTarget);
      const controller = this.deps.controller(worker.session_id);
      if (controller?.busy) controller.interrupt();
      this.applyWorkerRuntime(currentTeam.id, worker.id, (row) => {
        if (row.status === "idle") return false;
        row.status = "idle";
        return true;
      }, false);
      if (controller) this.syncWorkerQueue(currentTeam.id, worker.id, controller, false);
      const refreshedTeam = this.teamFromStore(currentTeam.id) ?? currentTeam;
      const refreshed = this.workerFromStore(currentTeam.id, worker.id) ?? worker;
      this.notifyChanged(refreshedTeam);
      return { team: refreshedTeam, worker: refreshed };
    }
    if (action === "archive") {
      const { team: currentTeam, worker } = this.resolveWorker(leadSessionId, workerTarget);
      const result = this.archiveOne(leadSessionId, currentTeam.id, worker);
      if (!result.ok) throw new TeamError(409, result.error ?? "Could not archive the Worker.", "archive-failed");
      const refreshedTeam = this.teamFromStore(currentTeam.id) ?? currentTeam;
      this.notifyChanged(refreshedTeam);
      return { team: refreshedTeam, ...result };
    }
    if (action === "focus") {
      const { team: currentTeam, worker } = this.resolveWorker(leadSessionId, workerTarget);
      const updated = mutateTeamStore(this.home, (data) => {
        const current = data.teams.find((row) => row.id === currentTeam.id);
        if (!current) throw new TeamError(409, "The team is no longer active.", "team-not-active");
        const now = Date.now();
        for (const row of current.workers) {
          const focused = row.id === worker.id;
          if (row.focused !== focused) {
            row.focused = focused;
            row.updated_at = now;
          }
        }
        current.updated_at = now;
        return clone(current);
      });
      this.notifyChanged(updated, false);
      return { team: updated, worker: this.workerFromStore(currentTeam.id, worker.id) ?? worker };
    }
    if (action === "update") {
      const { team: currentTeam, worker } = this.resolveWorker(leadSessionId, workerTarget);
      const changes = args.changes;
      if (!isRecord(changes)) throw new TeamError(400, "update needs a changes object.", "team-invalid");
      const allowed = new Set(["role", "label", "model", "provider_id", "effort", "mode", "role_prompt"]);
      for (const key of Object.keys(changes)) {
        if (!allowed.has(key)) throw new TeamError(400, `changes.${key} is not an editable Worker field.`, "team-invalid");
      }
      if (Object.keys(changes).length === 0) throw new TeamError(400, "update needs at least one change.", "team-invalid");
      const merged: Record<string, unknown> = {
        role: worker.role,
        label: worker.label,
        ...(worker.model ? { model: worker.model } : {}),
        ...(worker.provider_id ? { provider_id: worker.provider_id } : {}),
        ...(worker.effort ? { effort: worker.effort } : {}),
        ...(worker.role_prompt ? { role_prompt: worker.role_prompt } : {}),
      };
      if (!("mode" in changes)) {
        merged.mode = isTeamPermissionMode(worker.mode) ? worker.mode : "confirm";
      }
      for (const key of Object.keys(changes)) merged[key] = changes[key];
      const finalSpec = normalizeWorkerSpec(merged, this.home, "worker update");
      checkProvider(this.home, finalSpec.providerId);
      const leadRecord = this.deps.getRecord(leadSessionId);
      const resolvedMode = "mode" in changes && finalSpec.mode === undefined
        ? resolveWorkerMode(undefined, false, false, currentTeam.default_worker_mode, leadRecord?.mode ?? "confirm")
        : finalSpec.mode;
      const duplicate = currentTeam.workers.some((row) => row.id !== worker.id && row.label === finalSpec.label);
      if (duplicate) {
        throw new TeamError(409, `The label "${finalSpec.label}" is already used in this team.`, "team-label-duplicate");
      }
      const previousRole = worker.role;
      const previousLabel = worker.label;
      const previousRolePrompt = worker.role_prompt ?? "";
      const patch: Partial<SessionRecord> = {
        ...("mode" in changes ? { mode: resolvedMode } : {}),
        ...("model" in changes ? { model: finalSpec.model } : {}),
        ...("provider_id" in changes ? { provider_id: finalSpec.providerId } : {}),
        ...("effort" in changes ? { reasoning_effort: finalSpec.effort } : {}),
      };
      if (finalSpec.role !== previousRole || finalSpec.label !== previousLabel || (finalSpec.rolePrompt ?? "") !== previousRolePrompt) {
        patch.title = workerTitle(finalSpec.role, finalSpec.label);
        patch.titleLocked = true;
        patch.team = {
          team_id: currentTeam.id,
          role: "worker",
          lead_session_id: leadSessionId,
          worker_id: worker.id,
          role_name: finalSpec.role,
          label: finalSpec.label,
          ...(finalSpec.rolePrompt !== undefined ? { role_prompt: finalSpec.rolePrompt } : {}),
        };
      }
      if (Object.keys(patch).length > 0 && !this.deps.patchSession(worker.session_id, patch)) {
        throw new TeamError(404, "The Worker session no longer exists.", "session-not-found");
      }
      const updated = mutateTeamStore(this.home, (data) => {
        const current = data.teams.find((row) => row.id === currentTeam.id);
        if (!current) throw new TeamError(409, "The team is no longer active.", "team-not-active");
        const row = current.workers.find((entry) => entry.id === worker.id);
        if (!row) throw new TeamError(404, "The Worker is no longer on the team.", "worker-not-found");
        row.role = finalSpec.role;
        row.label = finalSpec.label;
        row.model = finalSpec.model ?? "";
        row.provider_id = finalSpec.providerId ?? "";
        row.effort = finalSpec.effort ?? "";
        row.mode = resolvedMode ?? row.mode;
        row.role_prompt = finalSpec.rolePrompt ?? "";
        row.updated_at = Date.now();
        current.updated_at = row.updated_at;
        return clone(current);
      });
      this.notifyChanged(updated);
      return { team: updated, worker: this.workerFromStore(currentTeam.id, worker.id) ?? worker };
    }
    const queueInput = (): string => {
      if (typeof args.queueId !== "string" || args.queueId === "") {
        throw new TeamError(400, "queue_id is required.", "team-invalid");
      }
      return args.queueId;
    };
    if (action === "queue_edit" || action === "queue_merge" || action === "queue_top" || action === "queue_move") {
      const { team: currentTeam, worker } = this.resolveWorker(leadSessionId, workerTarget);
      const controller = this.deps.controller(worker.session_id);
      if (!controller) throw new TeamError(409, "The Worker session is not available.", "worker-session-unavailable");
      const queued = this.queuedSnapshot(controller.state());
      const refresh = () => {
        this.syncWorkerQueue(currentTeam.id, worker.id, controller, false);
        const refreshedTeam = this.teamFromStore(currentTeam.id) ?? currentTeam;
        const refreshed = this.workerFromStore(currentTeam.id, worker.id) ?? worker;
        this.notifyChanged(refreshedTeam);
        return { refreshedTeam, refreshed };
      };
      if (action === "queue_edit") {
        const id = queueInput();
        if (!queued.some((row) => row.id === id)) throw new TeamError(404, "That message is not queued for this Worker.", "queue-not-found");
        const existing = queued.find((row) => row.id === id)!;
        const clean = String(args.message ?? "").trim();
        if (!clean) throw new TeamError(400, "The replacement text is required.", "team-invalid");
        const prefix = /^\[From (?:Lead|Worker)[^\]]*\]\s*/.exec(existing.text)?.[0] ?? "";
        const finalText = prefix && !clean.startsWith(prefix) ? `${prefix}${clean}` : clean;
        if (finalText.length > MAX_MESSAGE_CHARS) throw new TeamError(400, `The message exceeds ${MAX_MESSAGE_CHARS} characters.`, "team-invalid");
        const edited = controller.editExternalQueued(id, finalText);
        if (!edited.ok) throw new TeamError(edited.code === "queue-not-found" ? 404 : 409, edited.error, edited.code);
        const { refreshedTeam, refreshed } = refresh();
        return { team: refreshedTeam, worker: refreshed, edited: id, text: edited.entry.text };
      }
      if (action === "queue_merge") {
        const ids = Array.isArray(args.queueIds) ? args.queueIds : [];
        if (ids.length < 2 || ids.some((id) => typeof id !== "string" || id === "")) {
          throw new TeamError(400, "queue_ids must name at least two queued messages.", "team-invalid");
        }
        if (ids.some((id) => !queued.some((row) => row.id === id))) {
          throw new TeamError(404, "A message named for merging is not queued for this Worker.", "queue-not-found");
        }
        const merged = controller.mergeExternalQueued(ids as string[], MAX_MESSAGE_CHARS);
        if (!merged.ok) throw new TeamError(merged.code === "queue-not-found" ? 404 : 409, merged.error, merged.code);
        const { refreshedTeam, refreshed } = refresh();
        return { team: refreshedTeam, worker: refreshed, merged: merged.id, removed: merged.removed };
      }
      const id = queueInput();
      if (!queued.some((row) => row.id === id)) throw new TeamError(404, "That message is not queued for this Worker.", "queue-not-found");
      const state = controller.state();
      const raw = Array.isArray(state.queued_messages) ? state.queued_messages as Array<{ id?: unknown }> : [];
      const allIds = raw.map((row) => typeof row.id === "string" ? row.id : "").filter(Boolean);
      // Reorder only the team's own queued entries inside the slots they already occupy, so a
      // person's hidden queued messages keep their exact positions and relative order.
      const visibleIds = queued.map((row) => row.id);
      const at = visibleIds.indexOf(id);
      if (at < 0) throw new TeamError(404, "That message is not queued for this Worker.", "queue-not-found");
      let target = at;
      if (action === "queue_top") target = 0;
      else {
        const direction = typeof args.direction === "string" ? args.direction : "";
        if (direction === "top") target = 0;
        else if (direction === "bottom") target = visibleIds.length - 1;
        else if (direction === "up") target = Math.max(0, at - 1);
        else if (direction === "down") target = Math.min(visibleIds.length - 1, at + 1);
        else if (typeof args.position === "number" && Number.isFinite(args.position)) {
          target = Math.max(0, Math.min(visibleIds.length - 1, Math.trunc(args.position)));
        } else {
          throw new TeamError(400, "queue_move needs a direction (up, down, top, bottom) or position.", "team-invalid");
        }
      }
      if (target !== at) {
        const nextVisible = [...visibleIds];
        nextVisible.splice(at, 1);
        nextVisible.splice(target, 0, id);
        const visibleSet = new Set(visibleIds);
        let visibleIndex = 0;
        const next = allIds.map((entry) => visibleSet.has(entry) ? nextVisible[visibleIndex++] : entry);
        const moved = controller.reorderQueue(next);
        if (!moved.ok) throw new TeamError(moved.code === "queue-mismatch" ? 409 : 400, moved.error, moved.code);
      }
      const { refreshedTeam, refreshed } = refresh();
      return { team: refreshedTeam, worker: refreshed, moved: id, position: target };
    }
    if (action === "queue_cancel" || action === "queue_promote") {
      if (typeof args.queueId !== "string" || args.queueId === "") {
        throw new TeamError(400, "queue_id is required.", "team-invalid");
      }
      const { team: currentTeam, worker } = this.resolveWorker(leadSessionId, workerTarget);
      const controller = this.deps.controller(worker.session_id);
      if (!controller) throw new TeamError(409, "The Worker session is not available.", "worker-session-unavailable");
      const queued = this.queuedSnapshot(controller.state());
      if (!queued.some((row) => row.id === args.queueId)) {
        throw new TeamError(404, "That message is not queued for this Worker.", "queue-not-found");
      }
      if (action === "queue_cancel") {
        controller.unqueue("", args.queueId);
        this.syncWorkerQueue(currentTeam.id, worker.id, controller, false);
        const refreshedTeam = this.teamFromStore(currentTeam.id) ?? currentTeam;
        const refreshed = this.workerFromStore(currentTeam.id, worker.id) ?? worker;
        this.notifyChanged(refreshedTeam);
        return { team: refreshedTeam, worker: refreshed, removed: args.queueId };
      }
      const promoted = controller.promoteQueue(args.queueId);
      if (!promoted.ok) {
        const status = promoted.code === "queue-idle" || promoted.code === "queue-attachments" ? 409 : 400;
        throw new TeamError(status, promoted.error, promoted.code);
      }
      this.applyWorkerRuntime(currentTeam.id, worker.id, (row) => {
        if (row.status === "running") return false;
        row.status = "running";
        return true;
      }, false);
      this.syncWorkerQueue(currentTeam.id, worker.id, controller, false);
      const refreshedTeam = this.teamFromStore(currentTeam.id) ?? currentTeam;
      const refreshed = this.workerFromStore(currentTeam.id, worker.id) ?? worker;
      this.notifyChanged(refreshedTeam);
      return { team: refreshedTeam, worker: refreshed, promoted: args.queueId, n: promoted.n };
    }
    throw new TeamError(400, `Unknown team control action "${action.slice(0, 40)}".`, "team-invalid");
  }

  private archiveOne(leadSessionId: string, teamId: string, worker: TeamWorkerView): ArchiveResult {
    const archived = this.deps.archiveWorkerSession(worker.session_id);
    if (!archived.ok) {
      return {
        ok: false, worker_id: worker.id, session_id: worker.session_id,
        error: archived.error ?? "Could not archive the Worker session.",
        ...(archived.worktree ? { worktree: archived.worktree } : {}),
      };
    }
    // Archive session closes its controller; clear the link even if the caller's archive did not.
    const record = this.deps.getRecord(worker.session_id);
    if (record?.team) this.deps.patchSession(worker.session_id, { team: undefined });
    this.explicitReports.delete(worker.id);
    try {
      mutateTeamStore(this.home, (data) => {
        const current = data.teams.find((row) => row.id === teamId);
        if (!current) return;
        const at = current.workers.findIndex((row) => row.id === worker.id);
        if (at >= 0) current.workers.splice(at, 1);
        if (worker.focused && current.workers.length > 0 && !current.workers.some((row) => row.focused)) {
          const first = current.workers[0];
          first.focused = true;
          first.updated_at = Date.now();
        }
        current.updated_at = Date.now();
      });
    } catch { /* the session is archived; the team view may still show the row until reload */ }
    return {
      ok: true,
      worker_id: worker.id,
      session_id: worker.session_id,
      ...(archived.worktree ? { worktree: archived.worktree } : {}),
    };
  }

  // ---------------------------------------------------------------- controller events

  attachController(controller: SessionController): void {
    if (this.attached.has(controller)) return;
    this.attached.add(controller);
    this.lastActivity.set(controller.id, Date.now());
    const previous = this.unsubscribes.get(controller.id);
    if (previous) {
      try { previous(); } catch { /* already closed */ }
    }
    const off = controller.subscribe((event) => {
      try {
        this.onControllerEvent(controller, event);
      } catch {
        // A broken team store must never take down the session's event stream.
      }
    });
    this.unsubscribes.set(controller.id, off);
  }

  private onControllerEvent(controller: SessionController, event: { type?: string; [key: string]: unknown }): void {
    const type = typeof event.type === "string" ? event.type : "";
    if (!RELEVANT_EVENTS.has(type)) return;
    this.lastActivity.set(controller.id, Date.now());
    const located = this.workerLocationForSession(controller.id);
    if (!located) return;
    const { team, worker } = located;
    if (type === "user" || type === "tool_start") {
      if (!controller.busy) return;
      const changed = this.applyWorkerRuntime(team.id, worker.id, (row) => {
        if (row.status === "running") return false;
        row.status = "running";
        return true;
      }, false);
      if (changed) this.afterRuntimeChange(team.id);
      return;
    }
    if (type === "turn_end") {
      const rawStatus = typeof event.status === "string" ? event.status : "error";
      const status: TeamWorkerStatus = rawStatus === "done" ? "done"
        : rawStatus === "interrupted" ? "idle"
          : rawStatus === "error" || rawStatus.startsWith("stopped_") ? "error"
            : "idle";
      const explicit = this.explicitReports.delete(worker.id);
      const queued = this.queuedSnapshot(controller.state());
      this.applyWorkerRuntime(team.id, worker.id, (row) => {
        let changed = false;
        if (row.status !== status) { row.status = status; changed = true; }
        if (JSON.stringify(row.queued) !== JSON.stringify(queued)) { row.queued = queued; changed = true; }
        if (row.queued_count !== queued.length) { row.queued_count = queued.length; changed = true; }
        return changed;
      }, false);
      if (rawStatus !== "interrupted" && !explicit) {
        const reply = controller.lastTurnReply().trim();
        const summary = typeof event.summary === "string" ? event.summary.trim() : "";
        let report: string;
        if (rawStatus === "done") report = reply || "The Worker finished its turn with no final reply.";
        else if (reply) report = `Worker stopped (${rawStatus}):\n${reply}`;
        else report = `Worker stopped (${rawStatus})${summary ? `: ${summary}` : "."}`;
        try {
          this.storeLeadReport(controller.id, report, "report", false);
        } catch { /* the Worker's own status is already recorded */ }
      }
      this.afterRuntimeChange(team.id);
      return;
    }
    if (type === "idle") {
      const queued = this.queuedSnapshot(isRecord(event.state) ? event.state : controller.state());
      this.applyWorkerRuntime(team.id, worker.id, (row) => {
        let changed = false;
        if (row.status === "running") {
          const outcome = controller.lastStatus;
          row.status = outcome === "error" ? "error" : outcome === "done" ? "done" : "idle";
          changed = true;
        }
        if (JSON.stringify(row.queued) !== JSON.stringify(queued)) { row.queued = queued; changed = true; }
        if (row.queued_count !== queued.length) { row.queued_count = queued.length; changed = true; }
        return changed;
      }, false);
      this.afterRuntimeChange(team.id);
      return;
    }
    // queue_changed / unqueued: keep the displayed queue snapshot in step with the controller.
    const state = isRecord(event.state) ? event.state : controller.state();
    const queued = this.queuedSnapshot(state);
    const changed = this.applyWorkerRuntime(team.id, worker.id, (row) => {
      let dirty = false;
      if (JSON.stringify(row.queued) !== JSON.stringify(queued)) { row.queued = queued; dirty = true; }
      if (row.queued_count !== queued.length) { row.queued_count = queued.length; dirty = true; }
      if (dirty && row.status === "idle" && controller.busy) { row.status = "running"; }
      return dirty;
    }, false);
    if (changed) this.afterRuntimeChange(team.id);
  }

  private afterRuntimeChange(teamId: string): void {
    const team = this.teamFromStore(teamId);
    if (team) this.notifyChanged(team, true);
  }

  // ---------------------------------------------------------------- helpers

  private queuedSnapshot(state: Record<string, unknown>): TeamWorkerView["queued"] {
    const raw = Array.isArray(state.queued_messages) ? state.queued_messages : [];
    const rows: TeamWorkerView["queued"] = [];
    for (const entry of raw) {
      if (!isRecord(entry)) continue;
      const id = typeof entry.id === "string" ? entry.id : "";
      if (!id) continue;
      const source = entry.source === "lead" || entry.source === "worker" ? entry.source : undefined;
      // A person's own queued messages are not the team's to read or manage.
      if (!source) continue;
      rows.push({
        id,
        text: typeof entry.text === "string" ? entry.text.slice(0, MAX_MESSAGE_CHARS) : "",
        mode: typeof entry.mode === "string" ? entry.mode : "queue",
        source,
      });
    }
    return rows;
  }

  private syncWorkerQueue(teamId: string, workerId: string, controller: SessionController | null, announce: boolean): void {
    if (!controller) return;
    const queued = this.queuedSnapshot(controller.state());
    const changed = this.applyWorkerRuntime(teamId, workerId, (row) => {
      let dirty = false;
      if (JSON.stringify(row.queued) !== JSON.stringify(queued)) { row.queued = queued; dirty = true; }
      if (row.queued_count !== queued.length) { row.queued_count = queued.length; dirty = true; }
      return dirty;
    }, false);
    if (changed && announce) this.afterRuntimeChange(teamId);
  }

  /** Mutate one worker row only when something actually changed; returns true when written. */
  private applyWorkerRuntime(
    teamId: string,
    workerId: string,
    mutate: (worker: TeamWorkerView) => boolean,
    announce: boolean,
  ): boolean {
    const read = this.readData();
    if (read.error) throw new TeamError(500, read.error, "team-store-corrupt");
    const preview = read.data.teams.find((row) => row.id === teamId)?.workers.find((row) => row.id === workerId);
    if (!preview) return false;
    if (!mutate(preview)) return false;
    const now = Date.now();
    mutateTeamStore(this.home, (data) => {
      const current = data.teams.find((row) => row.id === teamId);
      const row = current?.workers.find((entry) => entry.id === workerId);
      if (!current || !row) return;
      mutate(row);
      row.updated_at = now;
      current.updated_at = now;
    });
    if (announce) this.afterRuntimeChange(teamId);
    return true;
  }

  private refresh(sessionId: string): void {
    // Only an already-open controller is refreshed: touching one here would create sessions the
    // person never opened (and load their model/provider) on every team update.
    const controller = this.deps.peekController
      ? this.deps.peekController(sessionId)
      : null;
    if (!controller) return;
    controller.setTeamContext(this.teamContextFor(sessionId));
  }

  /** Refresh team contexts and notify open pages when membership, status or a report changed. */
  private notifyChanged(team: TeamView | null, emit = true): void {
    const ids = new Set<string>();
    if (team) {
      ids.add(team.lead_session_id);
      for (const worker of team.workers) ids.add(worker.session_id);
    }
    for (const id of ids) {
      try { this.refresh(id); } catch { /* a session that cannot open keeps its old context */ }
    }
    if (!emit) return;
    if (this.deps.notifyTeamChanged) {
      this.deps.notifyTeamChanged(team, [...ids]);
      return;
    }
    for (const id of ids) {
      try {
        this.deps.controller(id)?.recordEvent({ type: "team_changed", team_id: team?.id ?? null, at: Date.now() / 1000 });
      } catch { /* best effort */ }
    }
  }

  // ---------------------------------------------------------------- removal / restart

  /** A session is being archived or deleted: drop it from the team, or end the Lead's team. */
  onSessionRemoved(sessionId: string): void {
    const read = this.readData();
    if (read.error) return;
    const record = this.deps.getRecord(sessionId);
    const link = teamLinkForRecord(record);
    const workerTeam = read.data.teams.find((row) => row.workers.some((worker) => worker.session_id === sessionId));
    if (workerTeam && (link?.role !== "lead" && workerTeam.lead_session_id !== sessionId)) {
      const worker = workerTeam.workers.find((row) => row.session_id === sessionId);
      if (worker) {
        this.explicitReports.delete(worker.id);
        try {
          mutateTeamStore(this.home, (data) => {
            const current = data.teams.find((row) => row.id === workerTeam.id);
            if (!current) return;
            const at = current.workers.findIndex((row) => row.session_id === sessionId);
            if (at < 0) return;
            const wasFocused = current.workers[at].focused;
            current.workers.splice(at, 1);
            if (wasFocused && current.workers.length > 0 && !current.workers.some((row) => row.focused)) {
              current.workers[0].focused = true;
              current.workers[0].updated_at = Date.now();
            }
            current.updated_at = Date.now();
          });
        } catch { /* best effort */ }
        if (record?.team) {
          try { this.deps.patchSession(sessionId, { team: undefined }); } catch { /* best effort */ }
        }
        const after = this.teamFromStore(workerTeam.id);
        if (after) this.notifyChanged(after);
        return;
      }
    }
    const leadTeams = read.data.teams.filter((row) => row.status === "active" && row.lead_session_id === sessionId);
    if (leadTeams.length === 0) {
      if (link?.role === "worker" && record?.team) {
        try { this.deps.patchSession(sessionId, { team: undefined }); } catch { /* best effort */ }
      }
      return;
    }
    for (const leadTeam of leadTeams) {
      const remaining: TeamWorkerView[] = [];
      for (const worker of [...leadTeam.workers]) {
        const archived = this.deps.archiveWorkerSession(worker.session_id);
        if (archived.ok) {
          this.explicitReports.delete(worker.id);
          const workerRecord = this.deps.getRecord(worker.session_id);
          if (workerRecord?.team) {
            try { this.deps.patchSession(worker.session_id, { team: undefined }); } catch { /* best effort */ }
          }
        } else {
          remaining.push(worker);
        }
      }
      let updated: TeamView | null = null;
      try {
        updated = mutateTeamStore(this.home, (data) => {
          const current = data.teams.find((row) => row.id === leadTeam.id);
          if (!current) return null;
          if (current.status === "active") current.status = "cancelled";
          current.workers = current.workers.filter((worker) => remaining.some((row) => row.id === worker.id));
          current.updated_at = Date.now();
          return clone(current);
        });
      } catch {
        updated = this.teamFromStore(leadTeam.id);
      }
      if (updated) this.notifyChanged(updated);
    }
    if (record?.team) {
      try { this.deps.patchSession(sessionId, { team: undefined }); } catch { /* best effort */ }
    }
  }

  /**
   * Reconcile persisted teams against the sessions that exist at service start. Running Workers
   * without a live busy controller become idle (never a ghost spinner), removed/archived Worker
   * sessions leave their team, and a team whose Lead is gone is cancelled. Nothing is re-sent or
   * auto-started.
   */
  restartReconcile(): void {
    const read = this.readData();
    if (read.error) return;
    const orphanLinks = new Set<string>();
    let anyChange = false;
    try {
      mutateTeamStore(this.home, (data) => {
        for (const team of data.teams) {
          if (team.status !== "active") continue;
          const lead = this.deps.getRecord(team.lead_session_id);
          if (!lead || lead.archived) {
            team.status = "cancelled";
            team.updated_at = Date.now();
            anyChange = true;
            for (const worker of team.workers) {
              if (this.deps.getRecord(worker.session_id)) orphanLinks.add(worker.session_id);
            }
            continue;
          }
          const kept: TeamWorkerView[] = [];
          for (const worker of team.workers) {
            const record = this.deps.getRecord(worker.session_id);
            if (!record || record.archived) {
              anyChange = true;
              if (record) orphanLinks.add(worker.session_id);
              continue;
            }
            const controller = this.deps.peekController?.(worker.session_id) ?? null;
            const live = controller?.busy === true;
            if (!live && worker.status === "running") {
              worker.status = "idle";
              worker.updated_at = Date.now();
              anyChange = true;
            }
            if (!live && (worker.queued_count !== 0 || worker.queued.length > 0)) {
              worker.queued_count = 0;
              worker.queued = [];
              worker.updated_at = Date.now();
              anyChange = true;
            }
            kept.push(worker);
          }
          if (kept.length !== team.workers.length) {
            team.workers = kept;
            if (!team.workers.some((row) => row.focused) && team.workers.length > 0) {
              team.workers[0].focused = true;
            }
            team.updated_at = Date.now();
            anyChange = true;
          }
        }
      });
    } catch {
      return;
    }
    for (const id of orphanLinks) {
      try {
        if (this.deps.getRecord(id)?.team) {
          this.deps.patchSession(id, { team: undefined });
          anyChange = true;
        }
      } catch { /* best effort */ }
    }
    void anyChange;
  }

  // ---------------------------------------------------------------- settings / templates

  readTeamsPayload(): { teams: TeamView[]; templates: Record<string, unknown>[]; builtin_templates: Record<string, unknown>[]; settings: TeamSettings; error?: string } {
    const read = this.readData();
    const pending = new Map<string, number>();
    for (const report of read.data.reports) {
      if (report.status === "pending") pending.set(report.team_id, (pending.get(report.team_id) ?? 0) + 1);
    }
    return {
      teams: read.data.teams.map((team) => ({ ...team, pending_reports_count: pending.get(team.id) ?? 0 })),
      templates: savedTeamsToJson(read.data.saved_teams),
      builtin_templates: this.builtinTemplatesPayload(read.data.settings),
      settings: read.data.settings,
      ...(read.error ? { error: read.error } : {}),
    };
  }

  saveSettings(input: unknown): TeamSettings {
    const settings = validateTeamSettings(input);
    mutateTeamStore(this.home, (data) => {
      data.settings = settings;
    });
    return settings;
  }

  /** Replace the template table under revision conflict protection; returns API JSON templates. */
  saveTemplates(input: unknown): Record<string, unknown>[] {
    const saved = mutateTeamStore(this.home, (data) => {
      const next = validateSavedTemplates(input, this.home, data.saved_teams);
      data.saved_teams = next;
      return next;
    });
    return saved.map((row) => savedTeamToJson(row));
  }

  /** Portable snapshot of saved team templates for moving between projects or machines. */
  exportTemplates(): { version: 1; templates: Array<{ name: string; command?: string; description?: string; members: unknown }> } {
    const read = this.readData();
    if (read.error) throw new TeamError(500, `${read.error}; refusing to read the team store.`, "team-store-corrupt");
    return {
      version: 1,
      templates: read.data.saved_teams.map((row) => ({
        name: row.name,
        ...(row.command !== undefined ? { command: row.command } : {}),
        ...(row.description !== undefined ? { description: row.description } : {}),
        // Local folders and provider ids are machine-specific; a portable export leaves them out
        // so importing elsewhere inherits the local defaults instead of failing on a foreign path.
        members: (savedTeamToJson(row).members as Array<Record<string, unknown>>).map((member) => {
          const clean = { ...member };
          delete clean.working_dir;
          delete clean.provider_id;
          return clean;
        }),
      })),
    };
  }

  /** Import portable templates as new entries; duplicate names get a numeric suffix. */
  importTemplates(input: unknown): { templates: Record<string, unknown>[]; imported: number } {
    if (!isRecord(input) || !Array.isArray(input.templates)) {
      throw new TeamError(400, "Import needs a templates array.", "team-template-invalid");
    }
    if (input.templates.length === 0) throw new TeamError(400, "No templates to import.", "team-template-invalid");
    if (input.templates.length > 100) throw new TeamError(400, "At most 100 templates can be imported at once.", "team-template-invalid");
    const raw = input.templates;
    const saved = mutateTeamStore(this.home, (data) => {
      const existing = data.saved_teams;
      if (existing.length + raw.length > MAX_SAVED_TEMPLATES) {
        throw new TeamError(400, `At most ${MAX_SAVED_TEMPLATES} saved team templates may be stored.`, "team-limit");
      }
      const names = new Set(existing.map((row) => row.name.toLowerCase()));
      const commands = new Set<string>([
        ...BUILTIN_TEAM_TEMPLATES.map((row) => row.command),
        ...existing.flatMap((row) => (row.command ? [row.command.toLowerCase()] : [])),
      ]);
      const inputs: Array<{ name: string; command?: string; description?: string; members: unknown }> = [];
      raw.forEach((row, index) => {
        if (!isRecord(row)) throw new TeamError(400, `template ${index + 1}: must be an object.`, "team-template-invalid");
        const name = typeof row.name === "string" && row.name.trim() ? row.name.trim().slice(0, 80) : "";
        if (!name) throw new TeamError(400, `template ${index + 1}: name is required.`, "team-template-invalid");
        if (!Array.isArray(row.members)) throw new TeamError(400, `template ${index + 1}: members must be an array.`, "team-template-invalid");
        let unique = name;
        for (let n = 2; names.has(unique.toLowerCase()); n += 1) unique = `${name.slice(0, 70)} (${n})`;
        names.add(unique.toLowerCase());
        let command: string | undefined;
        if (typeof row.command === "string") {
          const candidate = row.command.trim().toLowerCase();
          if (/^[a-z0-9_-]{1,24}$/.test(candidate) && !commands.has(candidate) && !isBuiltinTemplateCommand(candidate)) {
            command = candidate;
            commands.add(candidate);
          }
        }
        const description = typeof row.description === "string" && row.description.trim()
          ? row.description.trim().slice(0, 240) : undefined;
        inputs.push({
          name: unique,
          ...(command ? { command } : {}),
          ...(description ? { description } : {}),
          members: row.members,
        });
      });
      const added = validateSavedTemplates(inputs, this.home, []);
      const next = [...existing, ...added];
      data.saved_teams = next;
      return { next, count: added.length };
    });
    return { templates: saved.next.map(savedTeamToJson), imported: saved.count };
  }
}
