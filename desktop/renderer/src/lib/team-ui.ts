/**
 * Labels and small helpers shared by the team panel, composer, and settings page, so the three
 * places that show a Worker describe its role, status, permission mode and workspace the same way.
 */

import type { TeamDefaultWorkerMode, TeamPermissionMode, TeamView, TeamWorkerView } from "../api";

export const TEAM_ROLES = ["developer", "reviewer", "tester"] as const;

export const TEAM_PERMISSION_MODES: readonly TeamPermissionMode[] = ["plan", "confirm", "autonomous", "full"];
export const TEAM_DEFAULT_MODES: readonly TeamDefaultWorkerMode[] = ["inherit", ...TEAM_PERMISSION_MODES];

export const TEAM_EFFORTS = ["", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** The role label a row shows: the built-in roles are translated, custom roles stay as typed. */
export function roleLabel(role: string, t: (key: string) => string): string {
  if (role === "developer") return t("teamRoleDeveloper");
  if (role === "reviewer") return t("teamRoleReviewer");
  if (role === "tester") return t("teamRoleTester");
  return role;
}

/** A Worker's title in the conversation header and sidebar, after the role and optional label. */
export function workerTitle(role: string, label: string): string {
  const cleanRole = role.trim() || "developer";
  const cleanLabel = label.trim();
  if (!cleanLabel || cleanLabel.toLowerCase() === cleanRole.toLowerCase()) return `Worker · ${cleanRole}`;
  return `Worker · ${cleanRole} · ${cleanLabel}`;
}

/** The permission mode name shown in the UI; `inherit` is the default-follows-Lead choice. */
export function modeLabel(mode: string, t: (key: string) => string): string {
  if (mode === "inherit") return t("teamModeInherit");
  if (mode === "plan") return t("teamModePlan");
  if (mode === "confirm") return t("teamModeConfirm");
  if (mode === "autonomous") return t("teamModeAutonomous");
  if (mode === "full") return t("teamModeFull");
  return mode;
}

export function effortLabel(effort: string, t: (key: string) => string): string {
  if (effort === "") return t("teamEffortDefault");
  if (effort === "minimal") return t("effortMinimal");
  if (effort === "low") return t("effortLow");
  if (effort === "medium") return t("effortMedium");
  if (effort === "high") return t("effortHigh");
  if (effort === "xhigh") return t("effortXhigh");
  if (effort === "max") return t("effortMax");
  return effort;
}

export function statusLabel(status: TeamWorkerView["status"], t: (key: string) => string): string {
  if (status === "running") return t("teamStatusRunning");
  if (status === "done") return t("teamStatusDone");
  if (status === "error") return t("teamStatusError");
  return t("teamStatusIdle");
}

/** The active team that belongs to a session: as its Lead, or as one of its Workers. */
export function teamForSession(teams: readonly TeamView[], sessionId: string | null | undefined): TeamView | null {
  if (!sessionId) return null;
  for (const team of teams) {
    if (team.status !== "active") continue;
    if (team.lead_session_id === sessionId) return team;
    if (team.workers.some((worker) => worker.session_id === sessionId)) return team;
  }
  return null;
}

/** The Worker that names a session, when the session is a Worker of an active team. */
export function workerForSession(teams: readonly TeamView[], sessionId: string | null | undefined): { team: TeamView; worker: TeamWorkerView } | null {
  if (!sessionId) return null;
  for (const team of teams) {
    if (team.status !== "active") continue;
    const worker = team.workers.find((row) => row.session_id === sessionId);
    if (worker) return { team, worker };
  }
  return null;
}

/** A default label per role, suffixed when the team already uses it. */
export function defaultWorkerLabel(role: string, existing: readonly string[]): string {
  const base = role.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "worker";
  const used = new Set(existing.map((label) => label.toLowerCase()));
  if (!used.has(base)) return base;
  for (let n = 2; n < 1000; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, 32 - suffix.length)}${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${base.slice(0, 24)}-${Date.now().toString(36).slice(-4)}`;
}
