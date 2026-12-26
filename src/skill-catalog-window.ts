/**
 * The skill catalog window.
 *
 * The system prompt carries a frozen `<available_skills>` listing for the life of a window: the
 * first turn, a compaction, a context-window change or an upstream risk change starts a new one.
 * A skill added, modified or removed while the window is open does not rewrite the cached prefix;
 * it becomes a user-role reminder for the next model request instead. Delivery state (attempted,
 * told, confirmed) is persisted with the window so a restart does not repeat or lose a notice.
 *
 * Read-only paths (`preview`, `planReminder`, `exportState`, `catalogText`) never mutate state.
 */
import crypto from "node:crypto";
import { skillPrompt, type Skill } from "./skills.js";
import { availableSkillsBlock, skillCatalogReminderText } from "./prompt.js";

export interface SkillCatalogEntry {
  name: string;
  description: string;
  path: string;
  source: string;
  tier?: "always" | "default_false";
  body?: string;
  whenToUse?: string;
  error?: string;
  searchKeywords?: string[];
  routes?: string[];
  mcpServers?: string[];
}

export type SkillCatalogWindowReason =
  | "first_turn"
  | "compacted"
  | "window_changed"
  | "upstream_risk"
  | "no_state_restart";

export interface FrozenSkillCatalogEntry {
  name: string;
  description: string;
  whenToUse: string;
  path: string;
  source: string;
  tier: "always" | "default_false";
  /** Short routing triggers the skill declared; part of the digest so a route edit is a change. */
  routes: string[];
  digest: string;
}

export interface SkillCatalogDeviation {
  id: string;
  kind: "added" | "modified" | "removed";
  name: string;
  detail?: string;
}

export interface SkillCatalogReminderState {
  attempted: string[];
  told: string[];
  confirmed: string[];
}

export interface SkillCatalogWindowState {
  version: 1;
  id: string;
  reason: SkillCatalogWindowReason;
  startedAt: number;
  contextWindowTokens: number;
  upstreamRisk: string;
  fingerprint: string;
  /** The frozen `<available_skills>` block; empty when there are no visible skills. */
  catalog: string;
  entries: FrozenSkillCatalogEntry[];
  deviations: SkillCatalogDeviation[];
  reminder: SkillCatalogReminderState;
}

export interface SkillCatalogSnapshot {
  skills: readonly SkillCatalogEntry[];
  enabled?: readonly string[];
  contextWindowTokens?: number;
  maxChars?: number;
  ratio?: number;
}

export interface SkillCatalogWindowInput extends SkillCatalogSnapshot {
  now?: number;
  id?: string;
  /** Explicit upstream risk fingerprint (trust/roots); changing it starts a new window. */
  upstreamRisk?: string;
  /** Explicit reset reason, e.g. `compacted`. */
  reason?: SkillCatalogWindowReason;
  /** For restore with no saved state: a fresh session is `first_turn`, otherwise `no_state_restart`. */
  fresh?: boolean;
}

export interface SkillCatalogPreview {
  changed: boolean;
  resetReason: SkillCatalogWindowReason | null;
  newDeviations: SkillCatalogDeviation[];
  deviations: SkillCatalogDeviation[];
}

export interface SkillCatalogReminderPlan {
  text: string;
  ids: string[];
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function hash(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function visibleSkills(skills: readonly SkillCatalogEntry[], enabled: readonly string[]): SkillCatalogEntry[] {
  const on = new Set(enabled);
  return skills.filter((skill) => !skill.error && (skill.tier !== "default_false" || on.has(skill.name)));
}

function normalizedRoutes(skill: SkillCatalogEntry): string[] {
  return (skill.routes ?? []).filter((route) => typeof route === "string" && route.trim() !== "");
}

function entryDigest(skill: SkillCatalogEntry): string {
  const routes = normalizedRoutes(skill);
  return hash(JSON.stringify({
    name: skill.name,
    description: skill.description ?? "",
    whenToUse: skill.whenToUse ?? "",
    path: skill.path ?? "",
    source: skill.source ?? "",
    tier: skill.tier ?? "always",
    ...(routes.length > 0 ? { routes } : {}),
    body: hash(skill.body ?? ""),
  }));
}

function freezeEntries(skills: readonly SkillCatalogEntry[]): FrozenSkillCatalogEntry[] {
  return skills
    .map((skill) => ({
      name: skill.name,
      description: skill.description ?? "",
      whenToUse: skill.whenToUse ?? "",
      path: skill.path ?? "",
      source: skill.source ?? "",
      tier: skill.tier === "default_false" ? "default_false" as const : "always" as const,
      routes: normalizedRoutes(skill),
      digest: entryDigest(skill),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Fingerprint of the provenance surface: adding a skill in an existing source keeps it stable. */
export function upstreamRiskFingerprint(skills: readonly SkillCatalogEntry[]): string {
  const sources = [...new Set(skills.map((skill) => skill.source ?? ""))].sort();
  return hash(JSON.stringify({ version: 1, sources }));
}

/** Default risk fingerprint: provenance changes of an existing skill are compared separately. */
const DEFAULT_UPSTREAM_RISK = hash(JSON.stringify({ version: 1, sources: "default" }));

function catalogFingerprint(catalog: string, entries: readonly FrozenSkillCatalogEntry[]): string {
  return hash(JSON.stringify({ catalog, entries: entries.map((entry) => [entry.name, entry.digest]) }));
}

function renderCatalog(snapshot: SkillCatalogSnapshot, skills: readonly SkillCatalogEntry[]): string {
  const text = skillPrompt(skills as unknown as Skill[], {
    ...(snapshot.enabled !== undefined ? { enabled: snapshot.enabled } : {}),
    ...(snapshot.contextWindowTokens !== undefined ? { contextWindowTokens: snapshot.contextWindowTokens } : {}),
    ...(snapshot.maxChars !== undefined ? { maxChars: snapshot.maxChars } : {}),
    ...(snapshot.ratio !== undefined ? { ratio: snapshot.ratio } : {}),
  });
  return availableSkillsBlock(text);
}

function buildState(
  snapshot: SkillCatalogSnapshot,
  reason: SkillCatalogWindowReason,
  opts: { now?: number; id?: string; upstreamRisk?: string } = {},
): SkillCatalogWindowState {
  const enabled = snapshot.enabled ?? [];
  const visible = visibleSkills(snapshot.skills, enabled);
  const entries = freezeEntries(visible);
  const catalog = renderCatalog(snapshot, visible);
  return {
    version: 1,
    id: opts.id ?? `scw_${crypto.randomBytes(6).toString("hex")}`,
    reason,
    startedAt: opts.now ?? Date.now(),
    contextWindowTokens: snapshot.contextWindowTokens ?? 0,
    upstreamRisk: opts.upstreamRisk ?? DEFAULT_UPSTREAM_RISK,
    fingerprint: catalogFingerprint(catalog, entries),
    catalog,
    entries,
    deviations: [],
    reminder: { attempted: [], told: [], confirmed: [] },
  };
}

function deviationId(kind: SkillCatalogDeviation["kind"], name: string, digest: string): string {
  return `${kind}:${name}:${digest.slice(0, 12)}`;
}

function describeModification(before: FrozenSkillCatalogEntry, after: FrozenSkillCatalogEntry): string {
  const fields: string[] = [];
  if (before.description !== after.description) fields.push("description");
  if (before.whenToUse !== after.whenToUse) fields.push("when-to-use");
  if (before.path !== after.path) fields.push("path");
  if (JSON.stringify(before.routes) !== JSON.stringify(after.routes)) fields.push("routes");
  if (before.digest !== after.digest && fields.length === 0) fields.push("contents");
  return fields.join(", ") || "changed";
}

function diffEntries(
  frozen: readonly FrozenSkillCatalogEntry[],
  current: readonly FrozenSkillCatalogEntry[],
): SkillCatalogDeviation[] {
  const before = new Map(frozen.map((entry) => [entry.name, entry]));
  const after = new Map(current.map((entry) => [entry.name, entry]));
  const out: SkillCatalogDeviation[] = [];
  for (const entry of current) {
    if (!before.has(entry.name)) {
      out.push({ id: deviationId("added", entry.name, entry.digest), kind: "added", name: entry.name });
    }
  }
  for (const entry of current) {
    const previous = before.get(entry.name);
    if (previous && previous.digest !== entry.digest) {
      out.push({
        id: deviationId("modified", entry.name, entry.digest),
        kind: "modified",
        name: entry.name,
        detail: describeModification(previous, entry),
      });
    }
  }
  for (const entry of frozen) {
    if (!after.has(entry.name)) {
      out.push({ id: `removed:${entry.name}`, kind: "removed", name: entry.name });
    }
  }
  out.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
  return out;
}

interface ReconcileOutcome {
  resetReason: SkillCatalogWindowReason | null;
  nextState: SkillCatalogWindowState;
  newDeviations: SkillCatalogDeviation[];
  changed: boolean;
}

function computeReconcile(state: SkillCatalogWindowState, input?: SkillCatalogWindowInput): ReconcileOutcome {
  if (!input) return { resetReason: null, nextState: state, newDeviations: [], changed: false };
  const enabled = input.enabled ?? [];
  const visible = visibleSkills(input.skills, enabled);
  const currentEntries = freezeEntries(visible);

  let resetReason: SkillCatalogWindowReason | null = null;
  if (input.reason) resetReason = input.reason;
  else if (input.contextWindowTokens !== undefined && input.contextWindowTokens !== state.contextWindowTokens) {
    resetReason = "window_changed";
  } else {
    if (input.upstreamRisk !== undefined && input.upstreamRisk !== state.upstreamRisk) {
      resetReason = "upstream_risk";
    } else {
      // A skill changing provenance (source or path) is an upstream risk even when the source list
      // itself did not change.
      const before = new Map(state.entries.map((entry) => [entry.name, entry]));
      const risky = currentEntries.some((entry) => {
        const previous = before.get(entry.name);
        return previous !== undefined && (previous.source !== entry.source || previous.path !== entry.path);
      });
      if (risky) resetReason = "upstream_risk";
    }
  }

  if (resetReason) {
    const nextState = buildState(input, resetReason, {
      now: input.now,
      id: input.id,
      upstreamRisk: input.upstreamRisk,
    });
    return { resetReason, nextState, newDeviations: [], changed: true };
  }

  const deviations = diffEntries(state.entries, currentEntries);
  const currentNames = new Set(currentEntries.map((entry) => entry.name));
  const frozenNames = new Set(state.entries.map((entry) => entry.name));
  // A skill added inside this window and then deleted is a removal too: the model was told about
  // it by a reminder even though it never entered the frozen catalog.
  for (const entry of state.deviations) {
    if (entry.kind === "removed" || frozenNames.has(entry.name) || currentNames.has(entry.name)) continue;
    const id = `removed:${entry.name}`;
    if (!deviations.some((row) => row.id === id)) {
      deviations.push({ id, kind: "removed", name: entry.name });
    }
  }
  deviations.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
  const known = new Set(state.deviations.map((entry) => entry.id));
  const newDeviations = deviations.filter((entry) => !known.has(entry.id));
  if (newDeviations.length === 0) {
    return { resetReason: null, nextState: state, newDeviations: [], changed: false };
  }
  const nextState: SkillCatalogWindowState = {
    ...state,
    deviations: [...state.deviations, ...newDeviations].slice(-200),
  };
  return { resetReason: null, nextState, newDeviations, changed: true };
}

function uniquePush(target: string[], ids: readonly string[]): boolean {
  let changed = false;
  for (const id of ids) {
    if (typeof id !== "string" || id === "" || target.includes(id)) continue;
    target.push(id);
    changed = true;
  }
  return changed;
}

export class SkillCatalogWindow {
  private state: SkillCatalogWindowState;

  constructor(state: SkillCatalogWindowState) {
    this.state = clone(state);
  }

  /** Validate and restore a persisted state; null for absent or malformed state. */
  static fromState(saved: unknown): SkillCatalogWindow | null {
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return null;
    const raw = saved as Partial<SkillCatalogWindowState>;
    if (raw.version !== 1) return null;
    if (typeof raw.id !== "string" || typeof raw.reason !== "string" || typeof raw.catalog !== "string") return null;
    if (typeof raw.upstreamRisk !== "string" || typeof raw.fingerprint !== "string") return null;
    if (!Array.isArray(raw.entries) || !Array.isArray(raw.deviations)) return null;
    if (!raw.reminder || typeof raw.reminder !== "object") return null;
    const reminder = raw.reminder as Partial<SkillCatalogReminderState>;
    if (!Array.isArray(reminder.attempted) || !Array.isArray(reminder.told) || !Array.isArray(reminder.confirmed)) return null;
    const entries: FrozenSkillCatalogEntry[] = [];
    for (const entry of raw.entries) {
      if (!entry || typeof entry !== "object") return null;
      const row = entry as Partial<FrozenSkillCatalogEntry>;
      if (typeof row.name !== "string" || typeof row.digest !== "string" || typeof row.path !== "string") return null;
      entries.push({
        name: row.name,
        description: typeof row.description === "string" ? row.description : "",
        whenToUse: typeof row.whenToUse === "string" ? row.whenToUse : "",
        path: row.path,
        source: typeof row.source === "string" ? row.source : "",
        tier: row.tier === "default_false" ? "default_false" : "always",
        routes: Array.isArray(row.routes)
          ? row.routes.filter((route): route is string => typeof route === "string")
          : [],
        digest: row.digest,
      });
    }
    const deviations: SkillCatalogDeviation[] = [];
    for (const entry of raw.deviations) {
      if (!entry || typeof entry !== "object") return null;
      const row = entry as Partial<SkillCatalogDeviation>;
      if (typeof row.id !== "string" || typeof row.name !== "string") return null;
      if (row.kind !== "added" && row.kind !== "modified" && row.kind !== "removed") return null;
      deviations.push({
        id: row.id,
        kind: row.kind,
        name: row.name,
        ...(typeof row.detail === "string" ? { detail: row.detail } : {}),
      });
    }
    return new SkillCatalogWindow({
      version: 1,
      id: raw.id,
      reason: raw.reason as SkillCatalogWindowReason,
      startedAt: typeof raw.startedAt === "number" ? raw.startedAt : Date.now(),
      contextWindowTokens: typeof raw.contextWindowTokens === "number" ? raw.contextWindowTokens : 0,
      upstreamRisk: raw.upstreamRisk,
      fingerprint: raw.fingerprint,
      catalog: raw.catalog,
      entries,
      deviations,
      reminder: {
        attempted: reminder.attempted.filter((id): id is string => typeof id === "string"),
        told: reminder.told.filter((id): id is string => typeof id === "string"),
        confirmed: reminder.confirmed.filter((id): id is string => typeof id === "string"),
      },
    });
  }

  /** Open a brand-new window with an explicit reason. */
  static open(input: SkillCatalogWindowInput, reason: SkillCatalogWindowReason = "first_turn"): SkillCatalogWindow {
    return new SkillCatalogWindow(buildState(input, reason, {
      now: input.now,
      id: input.id,
      upstreamRisk: input.upstreamRisk,
    }));
  }

  /**
   * Restore a persisted window and reconcile it with the current skills. With no usable state a
   * fresh session starts `first_turn`; an existing session restarts with `no_state_restart`.
   */
  static restore(saved: unknown, input: SkillCatalogWindowInput): SkillCatalogWindow {
    const existing = SkillCatalogWindow.fromState(saved);
    if (!existing) {
      return SkillCatalogWindow.open(input, input.fresh === true ? "first_turn" : "no_state_restart");
    }
    existing.reconcile(input);
    return existing;
  }

  /** The current immutable view. */
  stateSnapshot(): SkillCatalogWindowState {
    return clone(this.state);
  }

  /** JSON-serialisable state for the session record. */
  exportState(): SkillCatalogWindowState {
    return clone(this.state);
  }

  catalogText(): string {
    return this.state.catalog;
  }

  reason(): SkillCatalogWindowReason {
    return this.state.reason;
  }

  deviations(): SkillCatalogDeviation[] {
    return clone(this.state.deviations);
  }

  reminderState(): SkillCatalogReminderState {
    return clone(this.state.reminder);
  }

  /** A read-only preview of what reconciling would change; never mutates the window. */
  preview(input: SkillCatalogWindowInput): SkillCatalogPreview {
    const outcome = computeReconcile(this.state, input);
    return {
      changed: outcome.changed,
      resetReason: outcome.resetReason,
      newDeviations: clone(outcome.newDeviations),
      deviations: clone(outcome.nextState.deviations),
    };
  }

  /** Apply the current catalog: reset on window/risk/compaction or record new deviations. */
  reconcile(input?: SkillCatalogWindowInput): SkillCatalogPreview {
    const outcome = computeReconcile(this.state, input);
    if (outcome.changed) this.state = outcome.nextState;
    return {
      changed: outcome.changed,
      resetReason: outcome.resetReason,
      newDeviations: clone(outcome.newDeviations),
      deviations: clone(this.state.deviations),
    };
  }

  /** Start a new window, e.g. after compaction. */
  reset(reason: SkillCatalogWindowReason, input: SkillCatalogWindowInput): SkillCatalogWindowState {
    this.state = buildState(input, reason, {
      now: input.now,
      id: input.id,
      upstreamRisk: input.upstreamRisk,
    });
    return this.exportState();
  }

  /**
   * Read-only reminder plan for deviations not yet confirmed. `attempted` and `told` do not hide a
   * deviation: only a confirmed delivery settles it, so a failed request retries it next call.
   */
  planReminder(): SkillCatalogReminderPlan | null {
    const confirmed = new Set(this.state.reminder.confirmed);
    const pending = this.state.deviations.filter((entry) => !confirmed.has(entry.id));
    if (pending.length === 0) return null;
    const names = (kind: SkillCatalogDeviation["kind"]): string[] =>
      [...new Set(pending.filter((entry) => entry.kind === kind).map((entry) => entry.name))].sort();
    return {
      text: skillCatalogReminderText({
        added: names("added"),
        modified: names("modified"),
        removed: names("removed"),
      }),
      ids: pending.map((entry) => entry.id),
    };
  }

  markAttempted(ids: readonly string[]): boolean {
    return uniquePush(this.state.reminder.attempted, ids);
  }

  markTold(ids: readonly string[]): boolean {
    return uniquePush(this.state.reminder.told, ids);
  }

  markConfirmed(ids: readonly string[]): boolean {
    let changed = uniquePush(this.state.reminder.told, ids);
    if (uniquePush(this.state.reminder.confirmed, ids)) changed = true;
    return changed;
  }

  /** Compact view for the session state surface. */
  summary(): Record<string, unknown> {
    return {
      id: this.state.id,
      reason: this.state.reason,
      startedAt: this.state.startedAt,
      contextWindowTokens: this.state.contextWindowTokens,
      upstreamRisk: this.state.upstreamRisk,
      fingerprint: this.state.fingerprint,
      catalogBytes: this.state.catalog.length,
      skills: this.state.entries.map((entry) => entry.name),
      routes: this.state.entries
        .filter((entry) => entry.routes.length > 0)
        .map((entry) => ({ name: entry.name, routes: [...entry.routes] })),
      deviations: clone(this.state.deviations),
      reminder: clone(this.state.reminder),
    };
  }
}

/** Convenience wrapper: restore or open a window, then reconcile with the current snapshot. */
export function restoreSkillCatalogWindow(
  saved: unknown,
  input: SkillCatalogWindowInput,
): SkillCatalogWindow {
  return SkillCatalogWindow.restore(saved, input);
}

/** Convenience wrapper: start a new window with the current snapshot. */
export function openSkillCatalogWindow(
  input: SkillCatalogWindowInput,
  reason: SkillCatalogWindowReason = "first_turn",
): SkillCatalogWindow {
  return SkillCatalogWindow.open(input, reason);
}
