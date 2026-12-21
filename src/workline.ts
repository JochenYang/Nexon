/**
 * Space / workline storage: one folder per space under `<NEXON_HOME>/spaces/<id>/`.
 *
 * Each space keeps `space.json` (objective, projects, session membership), `context.md` with
 * `context.meta.json` (monotonic revision, expected-revision conflict), and `artifacts.json` (the
 * deliverable Library). IDs are validated before any path is built, every write is atomic, and
 * read-modify-write cycles run under the shared file lock so two windows cannot drop each other's
 * changes.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWriteJson, atomicWriteText, withFileLock } from "./session.js";

export class WorklineError extends Error {
  readonly status: number;
  readonly code: string;
  readonly extra: Record<string, unknown>;

  constructor(status: number, message: string, code = "space-invalid", extra: Record<string, unknown> = {}) {
    super(message);
    this.name = "WorklineError";
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export interface WorklineSpace {
  version: 1;
  id: string;
  name: string;
  objective: string;
  projects: string[];
  sessions: string[];
  created_at: number;
  updated_at: number;
}

export interface WorklineArtifact {
  id: string;
  title: string;
  path: string;
  kind: string;
  session_id?: string;
  note?: string;
  added_at: number;
}

export interface WorklineContext {
  content: string;
  revision: number;
  updated_at: number;
}

export interface WorklineBundle {
  space: WorklineSpace;
  context: WorklineContext;
  artifacts: WorklineArtifact[];
}

const SPACE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const ARTIFACT_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const NAME_MAX = 120;
const OBJECTIVE_MAX = 4_000;
const CONTEXT_MAX = 1_000_000;
const PROJECT_MAX_ITEMS = 64;
const PROJECT_MAX_LEN = 500;
const SESSION_MAX_ITEMS = 512;
const ARTIFACT_MAX_ITEMS = 500;
const ARTIFACT_PATH_MAX = 1_000;
const ARTIFACT_TITLE_MAX = 200;
const ARTIFACT_KIND_MAX = 40;
const ARTIFACT_NOTE_MAX = 2_000;
const SPACE_VERSION = 1;

function spacesRoot(home: string): string {
  return path.join(home, "spaces");
}

/** Whether an id names a space folder safely on every supported platform. */
export function isSpaceId(value: unknown): value is string {
  if (typeof value !== "string" || !SPACE_ID.test(value)) return false;
  if (value.includes("..")) return false;
  return !WINDOWS_RESERVED.test(value);
}

export function isSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID.test(value);
}

function assertSpaceId(id: unknown): string {
  if (!isSpaceId(id)) {
    throw new WorklineError(400, "The space id contains characters that are not allowed.", "space-invalid");
  }
  return id;
}

function spaceDir(home: string, id: unknown): string {
  const clean = assertSpaceId(id);
  const root = path.resolve(spacesRoot(home));
  const dir = path.resolve(root, clean);
  if (!dir.startsWith(root + path.sep)) {
    throw new WorklineError(400, "The space id escapes the spaces folder.", "space-invalid");
  }
  return dir;
}

function newSpaceId(): string {
  return `sp-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
}

function newArtifactId(): string {
  return `art-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
}

function hasControl(value: string, allowNewlines = false): boolean {
  if (allowNewlines) return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
  return /[\u0000-\u001f\u007f]/.test(value);
}

function cleanLine(value: unknown, field: string, max: number, required: boolean): string {
  if (value === undefined || value === null) {
    if (required) throw new WorklineError(400, `${field} is required.`, "space-invalid");
    return "";
  }
  if (typeof value !== "string") {
    throw new WorklineError(400, `${field} must be text.`, "space-invalid");
  }
  const clean = value.trim();
  if (hasControl(clean)) {
    throw new WorklineError(400, `${field} must not contain control characters.`, "space-invalid");
  }
  if (required && !clean) throw new WorklineError(400, `${field} is required.`, "space-invalid");
  if (clean.length > max) {
    throw new WorklineError(400, `${field} may be at most ${max} characters.`, "space-invalid");
  }
  return clean;
}

function cleanObjective(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") {
    throw new WorklineError(400, "objective must be text.", "space-invalid");
  }
  const clean = value.trim();
  if (hasControl(clean, true)) {
    throw new WorklineError(400, "objective must not contain control characters.", "space-invalid");
  }
  if (clean.length > OBJECTIVE_MAX) {
    throw new WorklineError(400, `objective may be at most ${OBJECTIVE_MAX} characters.`, "space-invalid");
  }
  return clean;
}

function cleanProjects(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new WorklineError(400, "projects must be an array of folder paths.", "space-invalid");
  }
  if (value.length > PROJECT_MAX_ITEMS) {
    throw new WorklineError(400, `projects may list at most ${PROJECT_MAX_ITEMS} folders.`, "space-invalid");
  }
  const seen = new Set<string>();
  const projects: string[] = [];
  for (const row of value) {
    const clean = cleanLine(row, "A project path", PROJECT_MAX_LEN, true);
    if (seen.has(clean)) continue;
    seen.add(clean);
    projects.push(clean);
  }
  return projects;
}

function cleanSessionId(value: unknown): string {
  if (!isSessionId(value)) {
    throw new WorklineError(400, "A session id contains characters that are not allowed.", "session-invalid");
  }
  return value;
}

function cleanArtifactPath(value: unknown): string {
  const clean = cleanLine(value, "A deliverable path", ARTIFACT_PATH_MAX, true);
  const segments = clean.split(/[\\/]+/).filter(Boolean);
  if (segments.includes("..")) {
    throw new WorklineError(400, "A deliverable path must not contain '..' segments.", "artifact-invalid");
  }
  return clean;
}

function spaceFile(dir: string): string {
  return path.join(dir, "space.json");
}

function contextFile(dir: string): string {
  return path.join(dir, "context.md");
}

function contextMetaFile(dir: string): string {
  return path.join(dir, "context.meta.json");
}

function artifactsFile(dir: string): string {
  return path.join(dir, "artifacts.json");
}

function cleanPathList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((row): row is string => typeof row === "string" && row.trim() !== "")
    .map((row) => row.trim())
    .slice(0, PROJECT_MAX_ITEMS);
}

function cleanSessionsList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(isSessionId))].slice(0, SESSION_MAX_ITEMS);
}

function parseSpace(raw: unknown, expectedId: string): WorklineSpace | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (row.id !== expectedId || !isSpaceId(row.id)) return null;
  const name = typeof row.name === "string" ? row.name.trim() : "";
  if (!name || name.length > NAME_MAX || hasControl(name)) return null;
  const objective = typeof row.objective === "string" && !hasControl(row.objective, true)
    ? row.objective
    : "";
  const created = typeof row.created_at === "number" && Number.isFinite(row.created_at)
    ? row.created_at : Date.now();
  const updated = typeof row.updated_at === "number" && Number.isFinite(row.updated_at)
    ? row.updated_at : created;
  return {
    version: SPACE_VERSION,
    id: row.id,
    name,
    objective,
    projects: cleanPathList(row.projects),
    sessions: cleanSessionsList(row.sessions),
    created_at: created,
    updated_at: updated,
  };
}

function readSpace(home: string, id: unknown): WorklineSpace {
  const dir = spaceDir(home, id);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(spaceFile(dir), "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new WorklineError(404, "No such space.", "space-not-found");
    }
    throw new WorklineError(500, "The space record is not readable.", "space-corrupt");
  }
  const space = parseSpace(raw, id as string);
  if (!space) throw new WorklineError(500, "The space record is not readable.", "space-corrupt");
  return space;
}

function writeSpace(dir: string, space: WorklineSpace): void {
  atomicWriteJson(spaceFile(dir), space);
}

function parseMeta(raw: unknown, fallback: number): { revision: number; updated_at: number } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { revision: 1, updated_at: fallback };
  }
  const row = raw as Record<string, unknown>;
  const revision = typeof row.revision === "number" && Number.isInteger(row.revision) && row.revision >= 0
    ? row.revision : 1;
  const updated = typeof row.updated_at === "number" && Number.isFinite(row.updated_at)
    ? row.updated_at : fallback;
  return { revision: Math.max(1, revision), updated_at: updated };
}

function readContext(dir: string, space: WorklineSpace): WorklineContext {
  let content = "";
  try {
    content = fs.readFileSync(contextFile(dir), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new WorklineError(500, "The space context is not readable.", "context-corrupt");
    }
  }
  let meta = { revision: 1, updated_at: space.updated_at };
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(contextMetaFile(dir), "utf8"));
    meta = parseMeta(parsed, space.updated_at);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      meta = parseMeta(null, space.updated_at);
    }
  }
  return { content, revision: meta.revision, updated_at: meta.updated_at };
}

function parseArtifacts(raw: unknown): WorklineArtifact[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const rows = (raw as { artifacts?: unknown }).artifacts;
  if (!Array.isArray(rows)) return [];
  const out: WorklineArtifact[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const item = row as Record<string, unknown>;
    if (typeof item.id !== "string" || !ARTIFACT_ID.test(item.id)) continue;
    if (typeof item.path !== "string" || !item.path.trim()) continue;
    const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : path.basename(item.path);
    out.push({
      id: item.id,
      title: title.slice(0, ARTIFACT_TITLE_MAX),
      path: item.path.slice(0, ARTIFACT_PATH_MAX),
      kind: typeof item.kind === "string" && item.kind.trim() ? item.kind.trim().slice(0, ARTIFACT_KIND_MAX) : "file",
      ...(isSessionId(item.session_id) ? { session_id: item.session_id } : {}),
      ...(typeof item.note === "string" && item.note.trim()
        ? { note: item.note.trim().slice(0, ARTIFACT_NOTE_MAX) } : {}),
      added_at: typeof item.added_at === "number" && Number.isFinite(item.added_at)
        ? item.added_at : 0,
    });
  }
  return out.slice(0, ARTIFACT_MAX_ITEMS);
}

function readArtifacts(dir: string): WorklineArtifact[] {
  try {
    return parseArtifacts(JSON.parse(fs.readFileSync(artifactsFile(dir), "utf8")));
  } catch {
    return [];
  }
}

function writeArtifacts(dir: string, artifacts: WorklineArtifact[]): void {
  atomicWriteJson(artifactsFile(dir), { version: 1, artifacts: artifacts.slice(0, ARTIFACT_MAX_ITEMS) });
}

/** All readable spaces, newest updated first. A corrupt folder is skipped rather than failing the list. */
export function listSpaces(home: string): WorklineSpace[] {
  const root = spacesRoot(home);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const spaces: WorklineSpace[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isSpaceId(entry.name)) continue;
    try {
      spaces.push(readSpace(home, entry.name));
    } catch {
      // A folder that is not a readable space is left out of the list.
    }
  }
  return spaces.sort((a, b) => b.updated_at - a.updated_at || a.id.localeCompare(b.id));
}

export function getSpace(home: string, id: unknown): WorklineSpace {
  return readSpace(home, id);
}

export interface CreateSpaceInput {
  id?: unknown;
  name?: unknown;
  objective?: unknown;
  projects?: unknown;
}

export function createSpace(home: string, input: CreateSpaceInput): WorklineSpace {
  const name = cleanLine(input.name, "A space name", NAME_MAX, true);
  const objective = cleanObjective(input.objective);
  const projects = cleanProjects(input.projects);
  const explicitId = input.id === undefined || input.id === null || input.id === ""
    ? null : assertSpaceId(input.id);
  const root = spacesRoot(home);
  return withFileLock(path.join(root, "spaces.json"), () => {
    const id = explicitId ?? newSpaceId();
    const dir = spaceDir(home, id);
    if (fs.existsSync(spaceFile(dir))) {
      throw new WorklineError(409, "A space with that id already exists.", "space-exists");
    }
    const now = Date.now();
    const space: WorklineSpace = {
      version: SPACE_VERSION,
      id,
      name,
      objective,
      projects,
      sessions: [],
      created_at: now,
      updated_at: now,
    };
    fs.mkdirSync(dir, { recursive: true });
    writeSpace(dir, space);
    atomicWriteText(contextFile(dir), "");
    atomicWriteJson(contextMetaFile(dir), { version: 1, revision: 1, updated_at: now });
    writeArtifacts(dir, []);
    return space;
  });
}

export interface UpdateSpaceInput {
  name?: unknown;
  objective?: unknown;
  projects?: unknown;
}

export function updateSpace(home: string, id: unknown, input: UpdateSpaceInput): WorklineSpace {
  const dir = spaceDir(home, id);
  return withFileLock(spaceFile(dir), () => {
    const current = readSpace(home, id);
    const changes: Partial<WorklineSpace> = {};
    if (input.name !== undefined) changes.name = cleanLine(input.name, "A space name", NAME_MAX, true);
    if (input.objective !== undefined) changes.objective = cleanObjective(input.objective);
    if (input.projects !== undefined) changes.projects = cleanProjects(input.projects);
    if (Object.keys(changes).length === 0) {
      throw new WorklineError(400, "At least one of name, objective or projects is required.", "space-invalid");
    }
    const next: WorklineSpace = { ...current, ...changes, updated_at: Date.now() };
    writeSpace(dir, next);
    return next;
  });
}

export function addSpaceSession(home: string, id: unknown, sessionId: unknown):
  { space: WorklineSpace; added: boolean } {
  const cleanSession = cleanSessionId(sessionId);
  const dir = spaceDir(home, id);
  return withFileLock(spaceFile(dir), () => {
    const current = readSpace(home, id);
    if (current.sessions.includes(cleanSession)) return { space: current, added: false };
    if (current.sessions.length >= SESSION_MAX_ITEMS) {
      throw new WorklineError(409, "This space already lists the maximum number of sessions.", "space-full");
    }
    const next: WorklineSpace = {
      ...current,
      sessions: [...current.sessions, cleanSession],
      updated_at: Date.now(),
    };
    writeSpace(dir, next);
    return { space: next, added: true };
  });
}

export function removeSpaceSession(home: string, id: unknown, sessionId: unknown):
  { space: WorklineSpace; removed: boolean } {
  const cleanSession = cleanSessionId(sessionId);
  const dir = spaceDir(home, id);
  return withFileLock(spaceFile(dir), () => {
    const current = readSpace(home, id);
    if (!current.sessions.includes(cleanSession)) return { space: current, removed: false };
    const next: WorklineSpace = {
      ...current,
      sessions: current.sessions.filter((row) => row !== cleanSession),
      updated_at: Date.now(),
    };
    writeSpace(dir, next);
    return { space: next, removed: true };
  });
}

export function getSpaceContext(home: string, id: unknown): WorklineContext {
  const space = readSpace(home, id);
  return readContext(spaceDir(home, id), space);
}

export interface WriteContextInput {
  content?: unknown;
  expected_revision?: unknown;
}

/**
 * Replace context.md and increment its revision. When `expected_revision` is supplied and does
 * not match the current revision, the write is refused with 409 and the current revision.
 */
export function writeSpaceContext(home: string, id: unknown, input: WriteContextInput): WorklineContext {
  if (typeof input.content !== "string") {
    throw new WorklineError(400, "Context content must be text.", "context-invalid");
  }
  if (input.content.length > CONTEXT_MAX) {
    throw new WorklineError(400, `Context content may be at most ${CONTEXT_MAX} characters.`, "context-invalid");
  }
  let expected: number | undefined;
  if (input.expected_revision !== undefined && input.expected_revision !== null) {
    if (typeof input.expected_revision !== "number" || !Number.isInteger(input.expected_revision)
      || input.expected_revision < 0) {
      throw new WorklineError(400, "expected_revision must be a non-negative integer.", "context-invalid");
    }
    expected = input.expected_revision;
  }
  const dir = spaceDir(home, id);
  return withFileLock(spaceFile(dir), () => {
    const space = readSpace(home, id);
    const current = readContext(dir, space);
    if (expected !== undefined && expected !== current.revision) {
      throw new WorklineError(
        409,
        `The context changed since revision ${expected}; it is now at revision ${current.revision}.`,
        "revision-conflict",
        { revision: current.revision },
      );
    }
    const now = Date.now();
    const next: WorklineContext = {
      content: input.content as string,
      revision: current.revision + 1,
      updated_at: now,
    };
    atomicWriteText(contextFile(dir), next.content);
    atomicWriteJson(contextMetaFile(dir), { version: 1, revision: next.revision, updated_at: now });
    writeSpace(dir, { ...space, updated_at: now });
    return next;
  });
}

export function listSpaceArtifacts(home: string, id: unknown): WorklineArtifact[] {
  readSpace(home, id);
  return readArtifacts(spaceDir(home, id)).sort((a, b) => b.added_at - a.added_at || a.id.localeCompare(b.id));
}

export interface AddArtifactInput {
  title?: unknown;
  path?: unknown;
  kind?: unknown;
  session_id?: unknown;
  note?: unknown;
}

export function addSpaceArtifact(home: string, id: unknown, input: AddArtifactInput):
  { artifact: WorklineArtifact; artifacts: WorklineArtifact[] } {
  const artifactPath = cleanArtifactPath(input.path);
  const fallbackTitle = path.basename(artifactPath.replace(/[\\/]+$/, "")) || artifactPath;
  const title = input.title === undefined || input.title === null || input.title === ""
    ? fallbackTitle
    : cleanLine(input.title, "A deliverable title", ARTIFACT_TITLE_MAX, true);
  const kind = input.kind === undefined || input.kind === null || input.kind === ""
    ? "file" : cleanLine(input.kind, "A deliverable kind", ARTIFACT_KIND_MAX, true);
  const sessionId = input.session_id === undefined || input.session_id === null || input.session_id === ""
    ? undefined : cleanSessionId(input.session_id);
  let note: string | undefined;
  if (input.note !== undefined && input.note !== null && input.note !== "") {
    if (typeof input.note !== "string") {
      throw new WorklineError(400, "A deliverable note must be text.", "artifact-invalid");
    }
    const clean = input.note.trim();
    if (hasControl(clean, true)) {
      throw new WorklineError(400, "A deliverable note must not contain control characters.", "artifact-invalid");
    }
    if (clean.length > ARTIFACT_NOTE_MAX) {
      throw new WorklineError(400, `A deliverable note may be at most ${ARTIFACT_NOTE_MAX} characters.`, "artifact-invalid");
    }
    note = clean;
  }
  const dir = spaceDir(home, id);
  return withFileLock(spaceFile(dir), () => {
    const current = readSpace(home, id);
    const artifacts = readArtifacts(dir);
    if (artifacts.length >= ARTIFACT_MAX_ITEMS) {
      throw new WorklineError(409, "This space's Library is full.", "space-full");
    }
    let artifactId = newArtifactId();
    while (artifacts.some((row) => row.id === artifactId)) artifactId = newArtifactId();
    const artifact: WorklineArtifact = {
      id: artifactId,
      title,
      path: artifactPath,
      kind,
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(note ? { note } : {}),
      added_at: Date.now(),
    };
    const next = [...artifacts, artifact];
    writeArtifacts(dir, next);
    writeSpace(dir, { ...current, updated_at: artifact.added_at });
    return { artifact, artifacts: next.slice().sort((a, b) => b.added_at - a.added_at || a.id.localeCompare(b.id)) };
  });
}

export function removeSpaceArtifact(home: string, id: unknown, artifactId: unknown):
  { removed: WorklineArtifact; artifacts: WorklineArtifact[] } {
  if (typeof artifactId !== "string" || !ARTIFACT_ID.test(artifactId)) {
    throw new WorklineError(400, "A deliverable id contains characters that are not allowed.", "artifact-invalid");
  }
  const dir = spaceDir(home, id);
  return withFileLock(spaceFile(dir), () => {
    const current = readSpace(home, id);
    const artifacts = readArtifacts(dir);
    const found = artifacts.find((row) => row.id === artifactId);
    if (!found) throw new WorklineError(404, "No such deliverable in this Library.", "artifact-not-found");
    const next = artifacts.filter((row) => row.id !== artifactId);
    writeArtifacts(dir, next);
    writeSpace(dir, { ...current, updated_at: Date.now() });
    return {
      removed: found,
      artifacts: next.slice().sort((a, b) => b.added_at - a.added_at || a.id.localeCompare(b.id)),
    };
  });
}

/** Everything the space detail view needs in one read. */
export function spaceBundle(home: string, id: unknown): WorklineBundle {
  const space = readSpace(home, id);
  const dir = spaceDir(home, id);
  return {
    space,
    context: readContext(dir, space),
    artifacts: readArtifacts(dir).sort((a, b) => b.added_at - a.added_at || a.id.localeCompare(b.id)),
  };
}
