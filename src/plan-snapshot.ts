/**
 * The approved plan snapshot for one session, kept beside its transcript (`plan.json`).
 *
 * Contract:
 * - One snapshot per session: the most recent plan card decision (approve / revise / dismiss).
 * - An approved snapshot persists across restarts and is injected verbatim into every later
 *   turn until it is replaced or cleared, so the implementation turn still sees it after the
 *   mode moves out of `plan` (writing is refused in plan mode).
 * - A new approval replaces the snapshot; `clear` removes it; revise/dismiss replace the status
 *   without injecting the plan.
 * - Only `status === "approved"` is injected as immutable implementation context.
 */

import fs from "node:fs";
import path from "node:path";

export type PlanSnapshotStatus = "approved" | "revise" | "dismissed";

export interface PlanSnapshot {
  id: string;
  title: string;
  summary?: string;
  body: string;
  steps?: string[];
  status: PlanSnapshotStatus;
  /** When the plan was approved; absent for revise/dismissed snapshots. */
  approvedAt?: number;
  updatedAt: number;
}

export const PLAN_SNAPSHOT_FILE = "plan.json";
export const MAX_PLAN_SNAPSHOT_BODY_BYTES = 64 * 1024;
const MAX_STEPS = 12;
const MAX_TITLE_CHARS = 120;
const MAX_SUMMARY_CHARS = 400;
const MAX_ID_CHARS = 200;

export const APPROVED_PLAN_INSTRUCTION =
  "This plan is approved and immutable. Implement it exactly as written; do not redesign it or silently change it. "
  + "If the plan turns out to be infeasible, stop and report back to the user instead of redesigning.";

export function planSnapshotPath(sessionDir: string): string {
  return path.join(sessionDir, PLAN_SNAPSHOT_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanString(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/** Validate a raw plan payload from a card action; null when it is not a usable plan. */
export function parsePlanSnapshotPayload(raw: unknown): Omit<PlanSnapshot, "status" | "updatedAt" | "approvedAt"> | null {
  if (!isRecord(raw)) return null;
  const id = cleanString(raw.id, MAX_ID_CHARS);
  const title = cleanString(raw.title, MAX_TITLE_CHARS);
  const body = typeof raw.body === "string" ? raw.body.trim() : "";
  if (!id || !title || !body) return null;
  if (Buffer.byteLength(body, "utf8") > MAX_PLAN_SNAPSHOT_BODY_BYTES) return null;
  const summary = cleanString(raw.summary, MAX_SUMMARY_CHARS);
  let steps: string[] | undefined;
  if (Array.isArray(raw.steps)) {
    const cleaned = raw.steps
      .map((entry) => (typeof entry === "string" ? entry.trim().slice(0, 140) : ""))
      .filter(Boolean)
      .slice(0, MAX_STEPS);
    if (cleaned.length > 0) steps = cleaned;
  }
  return {
    id,
    title,
    ...(summary ? { summary } : {}),
    body,
    ...(steps ? { steps } : {}),
  };
}

/** Read the session's plan snapshot; null when absent or unreadable. */
export function readPlanSnapshot(sessionDir: string): PlanSnapshot | null {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(planSnapshotPath(sessionDir), "utf8"));
    if (!isRecord(raw)) return null;
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    const title = typeof raw.title === "string" ? raw.title.trim() : "";
    const body = typeof raw.body === "string" ? raw.body : "";
    const status = raw.status;
    if (!id || !title || !body || (status !== "approved" && status !== "revise" && status !== "dismissed")) return null;
    const summary = typeof raw.summary === "string" && raw.summary.trim() ? raw.summary.trim() : undefined;
    const steps = Array.isArray(raw.steps)
      ? raw.steps.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
      : undefined;
    const updatedAt = typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0;
    const approvedAt = typeof raw.approvedAt === "number" && Number.isFinite(raw.approvedAt) ? raw.approvedAt : undefined;
    return {
      id,
      title,
      ...(summary ? { summary } : {}),
      body,
      ...(steps && steps.length > 0 ? { steps } : {}),
      status,
      ...(approvedAt !== undefined ? { approvedAt } : {}),
      updatedAt,
    };
  } catch {
    return null;
  }
}

/** Write the snapshot atomically enough for a single writer in the session folder. */
export function writePlanSnapshot(sessionDir: string, snapshot: PlanSnapshot): void {
  fs.mkdirSync(sessionDir, { recursive: true });
  const file = planSnapshotPath(sessionDir);
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(snapshot, null, 1)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

export function clearPlanSnapshot(sessionDir: string): void {
  try {
    fs.rmSync(planSnapshotPath(sessionDir), { force: true });
  } catch {
    // A snapshot that cannot be removed is still replaced by the next action; nothing else to do.
  }
}

/**
 * The context block for an approved plan. The plan body is included verbatim between its markers;
 * the instruction says the plan is immutable and that an infeasible plan must stop and report.
 */
/** Neutralize our own block markers inside plan data, so the block cannot be closed early. */
function withoutPlanTags(text: string): string {
  return text.replace(/<\/?\s*nexon:approved_plan\b[^>]*>/gi, "[approved_plan marker removed]");
}

export function approvedPlanContextText(snapshot: PlanSnapshot): string {
  if (snapshot.status !== "approved") return "";
  const lines = [
    "<nexon:approved_plan>",
    `Approved plan: ${withoutPlanTags(snapshot.title)}`,
    APPROVED_PLAN_INSTRUCTION,
  ];
  if (snapshot.summary) lines.push(`Summary: ${withoutPlanTags(snapshot.summary)}`);
  lines.push("Plan text (verbatim):");
  lines.push(withoutPlanTags(snapshot.body));
  if (snapshot.steps?.length) {
    lines.push("Approved steps:");
    snapshot.steps.forEach((step, index) => lines.push(`${index + 1}. ${withoutPlanTags(step)}`));
  }
  lines.push("</nexon:approved_plan>");
  return lines.join("\n");
}
