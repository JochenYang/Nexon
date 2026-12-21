/**
 * Read-only projection of conversation branching: where a fork or side branch came from, the
 * labels the person gave it, and a nested tree of roots and children. Nothing here mutates a
 * conversation; the only write is a branch label stored on the session record through
 * `SessionStore.patch`, so no new store format is introduced.
 */
import fs from "node:fs";
import path from "node:path";
import type { SessionRecord, SessionStore } from "./session.js";

/** A session record may carry a person-given branch label; older records simply omit it. */
export interface LabeledSessionRecord extends SessionRecord {
  branch_label?: string;
}

/** Origin of a fork or side branch as the API exposes it. */
export interface BranchOrigin {
  /** The conversation this branch was cut from. */
  source_session_id: string;
  /** The 1-based user message the branch stops before; null for a whole-prefix fork. */
  before_user_message: number | null;
  /** True for the hidden side branch opened beside a running conversation. */
  side: boolean;
  /** Person-given label, or null when none was set. */
  label: string | null;
}

export type BranchNodeKind = "root" | "fork" | "side";

export interface BranchTreeNode {
  id: string;
  title: string;
  project: string | null;
  kind: BranchNodeKind;
  side: boolean;
  source_session_id: string | null;
  before_user_message: number | null;
  label: string | null;
  archived: boolean;
  updated_at: number;
  /** First user message of this conversation's own record, or its title when there is none. */
  preview: string;
  children: BranchTreeNode[];
}

export interface SessionTreeProjection {
  roots: BranchTreeNode[];
  labels: Array<{ id: string; label: string }>;
  total: number;
}

export interface SessionTreeOptions {
  includeArchived?: boolean;
  includeAssistant?: boolean;
  previews?: boolean;
}

const LABEL_MAX = 80;
const PREVIEW_MAX = 120;
const PREVIEW_BYTES = 64 * 1024;

/** Parse a label from a request or record. Null or an empty string clears the label. */
export function parseBranchLabel(value: unknown):
  | { ok: true; label: string | null }
  | { ok: false; error: string } {
  if (value === null) return { ok: true, label: null };
  if (typeof value !== "string") {
    return { ok: false, error: "A branch label must be text or null." };
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return { ok: false, error: "A branch label must be a single line of text." };
  }
  const clean = value.trim();
  if (!clean) return { ok: true, label: null };
  if (clean.length > LABEL_MAX) {
    return { ok: false, error: `A branch label may be at most ${LABEL_MAX} characters.` };
  }
  return { ok: true, label: clean };
}

/** The valid label stored on a record, or null when absent or unreadable. */
export function labelOf(record: SessionRecord | null | undefined): string | null {
  const raw = (record as LabeledSessionRecord | null | undefined)?.branch_label;
  if (typeof raw !== "string") return null;
  const parsed = parseBranchLabel(raw);
  return parsed.ok ? parsed.label : null;
}

/**
 * The fork/side relationship of a record. A root conversation has none; a fork names the source
 * in its inherited boundary and a side branch names it in `side_of` (the same source).
 */
export function branchOriginOf(record: SessionRecord | null | undefined): BranchOrigin | null {
  if (!record) return null;
  const boundary = record.fork_boundary;
  const label = labelOf(record);
  if (record.kind === "side") {
    const source = record.side_of ?? boundary?.source ?? "";
    if (!source) return null;
    const before = typeof boundary?.before_user_message === "number"
      ? boundary.before_user_message
      : null;
    return { source_session_id: source, before_user_message: before, side: true, label };
  }
  if (boundary && typeof boundary.source === "string" && boundary.source) {
    const before = typeof boundary.before_user_message === "number"
      ? boundary.before_user_message
      : null;
    return { source_session_id: boundary.source, before_user_message: before, side: false, label };
  }
  return null;
}

/** Validate a label for one session and persist it on the record through `store.patch`. */
export function setSessionBranchLabel(
  store: SessionStore,
  id: string,
  value: unknown,
):
  | { ok: true; record: SessionRecord; branch_origin: BranchOrigin | null }
  | { ok: false; status: number; code: string; error: string } {
  const parsed = parseBranchLabel(value);
  if (!parsed.ok) {
    return { ok: false, status: 400, code: "branch-label-invalid", error: parsed.error };
  }
  const current = store.get(id);
  if (!current) {
    return { ok: false, status: 404, code: "not-found", error: "No such session." };
  }
  const changes = { branch_label: parsed.label ?? undefined } as unknown as Partial<SessionRecord>;
  const updated = store.patch(id, changes);
  if (!updated) {
    return { ok: false, status: 404, code: "not-found", error: "No such session." };
  }
  return { ok: true, record: updated, branch_origin: branchOriginOf(updated) };
}

/**
 * First user message from a journal, read with a bounded buffer: the projection lists many
 * conversations and must never read a whole long journal for one line of preview.
 */
function journalPreview(file: string): string {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    const buffer = Buffer.alloc(PREVIEW_BYTES);
    const size = fs.readSync(fd, buffer, 0, PREVIEW_BYTES, 0);
    const text = buffer.subarray(0, size).toString("utf8");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        continue; // the bounded read may stop inside a line
      }
      if (!event || typeof event !== "object" || Array.isArray(event)) continue;
      const row = event as { type?: unknown; text?: unknown; steer?: unknown; source?: unknown };
      if (row.type !== "user" || typeof row.text !== "string") continue;
      if (row.steer === true || row.source !== undefined) continue;
      const clean = row.text.replace(/\s+/g, " ").trim();
      if (clean) return clean.slice(0, PREVIEW_MAX);
    }
  } catch {
    // A missing or unreadable journal is not an error: the title stands in below.
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
  }
  return "";
}

function previewOf(record: SessionRecord, dir: string): string {
  const fromJournal = journalPreview(path.join(dir, "log", "journal.jsonl"));
  if (fromJournal) return fromJournal;
  const title = String(record.title ?? "").replace(/\s+/g, " ").trim();
  return title.slice(0, PREVIEW_MAX);
}

function parentIdOf(record: SessionRecord): string | null {
  if (record.kind === "side") return record.side_of ?? record.fork_boundary?.source ?? null;
  return record.fork_boundary?.source ?? null;
}

function kindOf(record: SessionRecord): BranchNodeKind {
  if (record.kind === "side") return "side";
  if (record.fork_boundary?.source) return "fork";
  return "root";
}

/**
 * Build the nested session tree from the store's records. Missing parents, self-parenting and
 * cycles leave a node as its own root rather than recursing forever; side branches are included
 * with `side: true` even though the ordinary session list hides them.
 */
export function buildSessionTree(
  source: Pick<SessionStore, "list" | "dir">,
  options: SessionTreeOptions = {},
): SessionTreeProjection {
  const includeArchived = options.includeArchived !== false;
  const includeAssistant = options.includeAssistant !== false;
  const previews = options.previews !== false;
  let records: SessionRecord[];
  try {
    records = source.list();
  } catch {
    return { roots: [], labels: [], total: 0 };
  }

  const usable = records.filter((record) => {
    if (!includeArchived && record.archived) return false;
    if (!includeAssistant && record.kind === "assistant") return false;
    return typeof record.id === "string" && record.id !== "";
  });
  const parentIds = new Map<string, string | null>();
  const nodes = new Map<string, BranchTreeNode>();
  for (const record of usable) {
    const parent = parentIdOf(record);
    parentIds.set(record.id, parent && parent !== record.id ? parent : null);
    nodes.set(record.id, {
      id: record.id,
      title: String(record.title ?? ""),
      project: record.project ?? null,
      kind: kindOf(record),
      side: record.kind === "side",
      source_session_id: record.kind === "side"
        ? (record.side_of ?? record.fork_boundary?.source ?? null)
        : (record.fork_boundary?.source ?? null),
      before_user_message: typeof record.fork_boundary?.before_user_message === "number"
        ? record.fork_boundary.before_user_message
        : null,
      label: labelOf(record),
      archived: record.archived === true,
      updated_at: Number.isFinite(record.updated) ? record.updated : 0,
      preview: previews ? previewOf(record, source.dir(record.id)) : "",
      children: [],
    });
  }

  const createsCycle = (childId: string, parentId: string): boolean => {
    const seen = new Set<string>([childId]);
    let cursor: string | null = parentId;
    while (cursor !== null) {
      if (seen.has(cursor)) return true;
      seen.add(cursor);
      cursor = parentIds.get(cursor) ?? null;
    }
    return false;
  };

  const roots: BranchTreeNode[] = [];
  for (const record of usable) {
    const node = nodes.get(record.id)!;
    const parentId = parentIds.get(record.id) ?? null;
    const parent = parentId !== null ? nodes.get(parentId) : undefined;
    if (parent && !createsCycle(record.id, parent.id)) parent.children.push(node);
    else roots.push(node);
  }

  const order = (a: BranchTreeNode, b: BranchTreeNode): number =>
    b.updated_at - a.updated_at || a.id.localeCompare(b.id);
  const sortSubtree = (node: BranchTreeNode): void => {
    node.children.sort(order);
    for (const child of node.children) sortSubtree(child);
  };
  roots.sort(order);
  for (const root of roots) sortSubtree(root);

  const labels = usable
    .map((record) => ({ id: record.id, label: labelOf(record) }))
    .filter((row): row is { id: string; label: string } => row.label !== null)
    .sort((a, b) => a.id.localeCompare(b.id));

  return { roots, labels, total: nodes.size };
}
