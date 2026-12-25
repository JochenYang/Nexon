/**
 * Standing approvals the person granted from an approval card. A grant is tied to one operation
 * (its tool, target and, for shell commands, the command text) and to the content fingerprint
 * the operation covered when it was approved. A changed file drops the grant and the next call
 * asks again; a grant never covers a target the approval scope cannot fingerprint.
 *
 * Only `always` grants are written to disk (`approval-grants.json`); `session` grants live in the
 * controller's memory and disappear with the session. The file stores no credentials or file
 * contents, only the identity, the fingerprint and display metadata.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { atomicWriteJson, withFileLock } from "./session.js";

export type ApprovalGrantScope = "session" | "always";

export interface ApprovalGrant {
  id: string;
  tool: string;
  label: string;
  grantKey: string;
  scope: ApprovalGrantScope;
  /** Fingerprint computed over the files or workspace the grant covered. */
  fingerprint: string;
  cwd: string;
  createdAt: number;
  expiresAt: number | null;
  sessionId?: string;
}

const MAX_GRANTS = 200;
const MAX_LABEL = 500;
const MAX_KEY = 4000;

export function approvalGrantsFile(home: string): string {
  return path.join(home, "approval-grants.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim() !== "" && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
}

function parseGrant(raw: unknown): ApprovalGrant | null {
  if (!isRecord(raw)) return null;
  const id = raw.id;
  const tool = raw.tool;
  const label = raw.label;
  const grantKey = raw.grantKey;
  const scope = raw.scope;
  const fingerprint = raw.fingerprint;
  const cwd = raw.cwd;
  const createdAt = raw.createdAt;
  const expiresAt = raw.expiresAt;
  const sessionId = raw.sessionId;
  if (!validText(id, 100) || !validText(tool, 200) || !validText(label, MAX_LABEL) || !validText(grantKey, MAX_KEY)) return null;
  if (scope !== "session" && scope !== "always") return null;
  if (!validText(fingerprint, 256) || !/^[a-f0-9]{8,256}$/i.test(fingerprint)) return null;
  if (!validText(cwd, 4096)) return null;
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt) || createdAt <= 0) return null;
  if (expiresAt !== null && (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= createdAt)) return null;
  if (sessionId !== undefined && !validText(sessionId, 300)) return null;
  return {
    id,
    tool,
    label,
    grantKey,
    scope,
    fingerprint,
    cwd,
    createdAt,
    expiresAt,
    ...(sessionId ? { sessionId } : {}),
  };
}

function isExpired(grant: ApprovalGrant, now: number): boolean {
  return grant.expiresAt !== null && grant.expiresAt <= now;
}

export function pruneApprovalGrants(grants: ApprovalGrant[], now = Date.now()): ApprovalGrant[] {
  return grants.filter((grant) => !isExpired(grant, now));
}

/** The saved always-grants and, when the file could not be read, why. */
export function storedApprovalGrants(home: string): { grants: ApprovalGrant[]; error: string | null } {
  const file = approvalGrantsFile(home);
  if (!fs.existsSync(file)) return { grants: [], error: null };
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!isRecord(raw) || !Array.isArray(raw.grants) || (raw.version !== undefined && raw.version !== 1)) {
      return { grants: [], error: "approval-grants.json has an unexpected shape" };
    }
    const grants = raw.grants.map(parseGrant).filter((grant): grant is ApprovalGrant => grant !== null && grant.scope === "always");
    return { grants: pruneApprovalGrants(grants), error: null };
  } catch (error) {
    return { grants: [], error: error instanceof Error ? error.message : String(error) };
  }
}

export function saveApprovalGrants(home: string, grants: ApprovalGrant[]): void {
  const always = pruneApprovalGrants(grants)
    .filter((grant) => grant.scope === "always")
    .slice(-MAX_GRANTS);
  atomicWriteJson(approvalGrantsFile(home), { version: 1, grants: always });
}

export function newApprovalGrant(input: Omit<ApprovalGrant, "id" | "createdAt"> & { now?: number }): ApprovalGrant {
  const now = input.now ?? Date.now();
  const { now: _now, ...rest } = input;
  return { id: crypto.randomUUID(), createdAt: now, ...rest };
}

/** Adds or replaces a grant with the same key and scope, then returns the whole list. */
export function upsertApprovalGrant(home: string, grant: ApprovalGrant): ApprovalGrant[] {
  const file = approvalGrantsFile(home);
  return withFileLock(file, () => {
    const current = storedApprovalGrants(home).grants;
    const next = current.filter((row) => !(row.grantKey === grant.grantKey && row.scope === grant.scope));
    next.push(grant);
    saveApprovalGrants(home, next);
    return storedApprovalGrants(home).grants;
  });
}

export function revokeApprovalGrant(home: string, id: string): boolean {
  const file = approvalGrantsFile(home);
  return withFileLock(file, () => {
    const current = storedApprovalGrants(home).grants;
    const next = current.filter((row) => row.id !== id);
    if (next.length === current.length) return false;
    saveApprovalGrants(home, next);
    return true;
  });
}

export function revokeAllApprovalGrants(home: string): number {
  const file = approvalGrantsFile(home);
  return withFileLock(file, () => {
    const current = storedApprovalGrants(home).grants;
    if (current.length === 0) return 0;
    saveApprovalGrants(home, []);
    return current.length;
  });
}

function foldPath(value: string): string {
  // Case folding is only right where the file system folds: Windows and (by default) macOS.
  // On a case-sensitive system two paths that differ by case are different folders.
  const resolved = path.resolve(value);
  return process.platform === "linux" ? resolved : resolved.toLowerCase();
}

/** Finds a matching grant for one request; an expired entry is dropped from the result. */
export function findApprovalGrant(
  grants: readonly ApprovalGrant[],
  match: { grantKey: string; cwd: string; sessionId?: string | null },
  now = Date.now(),
): ApprovalGrant | null {
  const cwd = foldPath(match.cwd);
  for (const grant of grants) {
    if (isExpired(grant, now)) continue;
    if (grant.grantKey !== match.grantKey) continue;
    if (foldPath(grant.cwd) !== cwd) continue;
    if (grant.scope === "session" && (match.sessionId === undefined || grant.sessionId !== match.sessionId)) continue;
    return grant;
  }
  return null;
}
