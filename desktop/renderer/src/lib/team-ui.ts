/**
 * Labels and small helpers shared by the team panel, composer, and settings page, so the three
 * places that show a Worker describe its role, status, permission mode and workspace the same way.
 */

import type { SavedTeamView, TeamDefaultWorkerMode, TeamPermissionMode, TeamView, TeamWorkerView } from "../api";

export const TEAM_ROLES = ["developer", "reviewer", "tester", "product", "designer", "researcher", "analyst", "writer", "editor"] as const;

/** Default role guidance offered in the Worker form; it is appended to the generic team prompt. */
export const ROLE_RESPONSIBILITY_DEFAULTS: Record<string, string> = {
  product: "Clarify the goal, users, requirements and acceptance criteria, then give a concise product brief and priorities. Do not change code unless the Lead explicitly asks.",
  designer: "Propose concrete interface, interaction and content decisions from the requirements, including states, edge cases and accessibility. Do not change code unless the Lead explicitly asks.",
  developer: "Implement the requested change with focused, maintainable code, follow the project's conventions, and report the files changed and any checks run.",
  tester: "Derive tests from the requirements, run the project's test command, and report exact commands, failures and uncovered risks. Do not change production code unless asked.",
  reviewer: "Inspect the implementation and tests against the requirements and report concrete issues with file and line references. Do not modify files; a read-only review reports evidence only.",
  researcher: "Gather relevant facts from the project and available sources, separate evidence from assumptions, and present a concise summary with sources or locations.",
  analyst: "Inspect the data or codebase, calculate and verify results, and report the method, findings and limitations with reproducible evidence.",
  writer: "Produce clear, well-structured prose for the requested audience, keep facts accurate, and report what was produced and where it was saved.",
  editor: "Improve structure, clarity, consistency and accuracy without changing the intended meaning; report the edits made and any open questions.",
  verifier: "Independently check the fix or output against the stated requirements, reproduce the relevant path, and report evidence for whether it passes.",
};

export function defaultRolePrompt(role: string): string {
  return ROLE_RESPONSIBILITY_DEFAULTS[role.trim().toLowerCase()] ?? "";
}

/** A template's display name; built-in presets carry a localization key. */
export function templateName(template: Pick<SavedTeamView, "name" | "name_key">, t: (key: string) => string): string {
  return template.name_key ? t(template.name_key) : template.name;
}

export function templateDescription(
  template: Pick<SavedTeamView, "description" | "description_key">,
  t: (key: string) => string,
): string {
  if (template.description_key) return t(template.description_key);
  return template.description ?? "";
}

/** Enabled built-in presets in the same shape as user templates, for pickers and creation dialogs. */
export function selectableTemplates(
  payload: { templates?: readonly SavedTeamView[]; builtin_templates?: readonly SavedTeamView[] } | null | undefined,
): SavedTeamView[] {
  return [
    ...(payload?.templates ?? []),
    ...((payload?.builtin_templates ?? []).filter((row) => row.enabled === true)),
  ];
}

export const TEAM_PERMISSION_MODES: readonly TeamPermissionMode[] = ["plan", "confirm", "autonomous", "full"];
export const TEAM_DEFAULT_MODES: readonly TeamDefaultWorkerMode[] = ["inherit", ...TEAM_PERMISSION_MODES];

export const TEAM_EFFORTS = ["", "off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** The role label a row shows: the built-in roles are translated, custom roles stay as typed. */
export function roleLabel(role: string, t: (key: string) => string): string {
  if (role === "developer") return t("teamRoleDeveloper");
  if (role === "reviewer") return t("teamRoleReviewer");
  if (role === "tester") return t("teamRoleTester");
  if (role === "product") return t("teamRoleProduct");
  if (role === "designer") return t("teamRoleDesigner");
  if (role === "researcher") return t("teamRoleResearcher");
  if (role === "analyst") return t("teamRoleAnalyst");
  if (role === "writer") return t("teamRoleWriter");
  if (role === "editor") return t("teamRoleEditor");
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
  if (effort === "off") return t("effortOff");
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
