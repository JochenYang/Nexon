/**
 * Pure browser-core models shared by the built-in browser, the Chrome/Edge extension and future
 * headless backends. Nothing here talks to Electron, Chrome or the desktop bridge directly:
 * callers inject a transport or page probe, so the rules are testable without a window.
 */

/** One validated action sent to a browser backend. */
export interface BrowserTransportRequest {
  /** The wire payload: action plus the parameters already validated by the tool. */
  payload: Record<string, unknown>;
  /** Ends when the caller cancels or the tool's fixed bridge timeout fires. */
  signal: AbortSignal;
  /** Absolute epoch deadline shared with the bridge and extension, when one applies. */
  deadlineMs?: number;
}

/** A parsed answer from a browser backend. */
export interface BrowserTransportReply {
  /** HTTP-like status used only in error text; a backend without HTTP may use 200. */
  status: number;
  /** Parsed JSON answer, checked by the tool before use. */
  body: unknown;
}

/** The seam between the browser tool and a concrete browser backend. */
export interface BrowserTransport {
  send(request: BrowserTransportRequest): Promise<BrowserTransportReply>;
}

export type BrowserTransportFailure = "aborted" | "timeout" | "network" | "not-json";

/** A transport-layer failure the tool maps back to its stable error text. */
export class BrowserTransportError extends Error {
  readonly failure: BrowserTransportFailure;
  readonly status?: number;

  constructor(failure: BrowserTransportFailure, message: string, options: { cause?: unknown; status?: number } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "BrowserTransportError";
    this.failure = failure;
    if (options.status !== undefined) this.status = options.status;
  }
}

export type SnapshotRole = "input" | "clickable";

export interface SnapshotElement {
  /** Reference valid only inside the snapshot that issued it. */
  ref: string;
  role: SnapshotRole;
  /** Visible label the backend reported, normalised and bounded. */
  name: string;
}

export interface BrowserSnapshot {
  url: string;
  /** Backend page identity when supplied; the URL stands in when it is not. */
  documentId: string;
  /** Snapshots from one page get increasing revisions. */
  revision: number;
  elements: SnapshotElement[];
}

export const MAX_SNAPSHOT_INPUTS = 12;
export const MAX_SNAPSHOT_CLICKABLES = 24;
export const MAX_SNAPSHOT_NAME_CHARS = 80;
/** Revision given to a snapshot when the backend does not report one. */
export const DEFAULT_SNAPSHOT_REVISION = 1;

function snapshotNames(raw: unknown, limit: number): string[] {
  if (!Array.isArray(raw)) return [];
  const names: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const name = item.replace(/\s+/g, " ").trim().slice(0, MAX_SNAPSHOT_NAME_CHARS);
    if (name === "") continue;
    names.push(name);
    if (names.length >= limit) break;
  }
  return names;
}

/**
 * Build refs for the controls the backend reported; refs never leak across a new snapshot.
 * Snapshots are internal and reserved for a future ref-based action surface (no tool action takes
 * a ref yet). `documentId` and `revision` come from the backend when it reports them; otherwise
 * they take the documented defaults below. Duplicate control names stay as separate elements so a
 * later `index` can tell them apart.
 */
export function createBrowserSnapshot(input: {
  url?: string;
  documentId?: string;
  revision?: number;
  controls?: unknown;
} = {}): BrowserSnapshot {
  const row = input.controls && typeof input.controls === "object" && !Array.isArray(input.controls)
    ? input.controls as Record<string, unknown>
    : {};
  const elements: SnapshotElement[] = [];
  for (const name of snapshotNames(row.inputs, MAX_SNAPSHOT_INPUTS)) {
    elements.push({ ref: `e${elements.length + 1}`, role: "input", name });
  }
  for (const name of snapshotNames(row.clickables, MAX_SNAPSHOT_CLICKABLES)) {
    elements.push({ ref: `e${elements.length + 1}`, role: "clickable", name });
  }
  return {
    url: typeof input.url === "string" ? input.url : "",
    documentId: typeof input.documentId === "string" ? input.documentId : "",
    revision: typeof input.revision === "number" && Number.isFinite(input.revision)
      ? Math.max(0, Math.trunc(input.revision))
      : DEFAULT_SNAPSHOT_REVISION,
    elements,
  };
}

export interface ControlQuery {
  /** The field name asked for; an exact case-insensitive name disambiguates duplicates. */
  label?: string;
  /** 0-based position in the control list a `read` returned. */
  index?: number;
  /** Index of the currently focused writable field, when one is focused. */
  focusedIndex?: number | null;
}

export type ControlSelection =
  | { ok: true; index: number }
  | { ok: false; code: "not-found" | "ambiguous" | "no-focus" | "no-index"; reason: string };

/**
 * Pick one writable field by the same name/index rules the extension and built-in browser use.
 * A duplicate name is ambiguous unless an index is given or an exact name matches one field; with
 * neither a name nor an index the focused field is used, and no focus is an explicit refusal.
 */
export function selectControl(fields: readonly string[], query: ControlQuery = {}): ControlSelection {
  const norm = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  const names = fields.map(norm);
  const label = norm(query.label);
  if (query.index !== undefined) {
    if (!Number.isInteger(query.index) || query.index < 0 || query.index >= names.length) {
      return { ok: false, code: "no-index", reason: `there is no text field at index ${query.index}` };
    }
    if (label && !names[query.index].includes(label)) {
      return { ok: false, code: "not-found", reason: `the text field at index ${query.index} is not named "${query.label}"` };
    }
    return { ok: true, index: query.index };
  }
  if (label) {
    const exact = names.map((name, index) => (name === label ? index : -1)).filter((index) => index >= 0);
    if (exact.length === 1) return { ok: true, index: exact[0] };
    if (exact.length > 1) {
      return { ok: false, code: "ambiguous", reason: `more than one text field is named "${query.label}"; pass index to choose one` };
    }
    const partial = names.map((name, index) => (name.includes(label) ? index : -1)).filter((index) => index >= 0);
    if (partial.length === 1) return { ok: true, index: partial[0] };
    if (partial.length > 1) {
      return { ok: false, code: "ambiguous", reason: `more than one text field matches "${query.label}"; use an exact name or pass index` };
    }
    return { ok: false, code: "not-found", reason: "no text field is named that" };
  }
  if (Number.isInteger(query.focusedIndex) && (query.focusedIndex as number) >= 0 && (query.focusedIndex as number) < names.length) {
    return { ok: true, index: query.focusedIndex as number };
  }
  return { ok: false, code: "no-focus", reason: "no text field is focused; name the field or pass index" };
}

/** Find one element by ref in the snapshot that issued it. */
export function resolveRef(snapshot: BrowserSnapshot, ref: string): SnapshotElement | null {
  if (typeof ref !== "string") return null;
  const wanted = ref.trim();
  if (!wanted) return null;
  return snapshot.elements.find((element) => element.ref === wanted) ?? null;
}

function documentKey(snapshot: BrowserSnapshot): string {
  return snapshot.documentId.trim() || snapshot.url.trim();
}

/** Whether a new snapshot belongs to a different page, making every old ref stale. */
export function refsInvalidatedByNavigation(previous: BrowserSnapshot, next: BrowserSnapshot): boolean {
  const before = documentKey(previous);
  const after = documentKey(next);
  // Without an identity neither side can prove the page stayed the same, so refs do not carry.
  if (!before || !after) return true;
  return before !== after;
}

export type RefResolution =
  | { status: "valid"; element: SnapshotElement }
  | { status: "rebound"; element: SnapshotElement }
  | { status: "stale"; reason: string };

/**
 * Decide what an old ref means against a newer snapshot. Refs never cross a navigation. Inside
 * the same document they stay bound to the same role and label, or rebind to the single matching
 * element when the list was renumbered; an ambiguous match is stale rather than guessed.
 */
export function resolveRefAfterNavigation(
  previous: BrowserSnapshot,
  next: BrowserSnapshot,
  ref: string,
): RefResolution {
  const element = resolveRef(previous, ref);
  if (!element) return { status: "stale", reason: `ref "${ref}" is not in the previous snapshot` };
  if (next.revision < previous.revision) return { status: "stale", reason: "the newer snapshot is older than the previous one" };
  if (refsInvalidatedByNavigation(previous, next)) {
    return { status: "stale", reason: "the page navigated; refs from the previous page are stale" };
  }
  const matches = next.elements.filter((candidate) => candidate.role === element.role && candidate.name === element.name);
  if (matches.length > 1) return { status: "stale", reason: `ref "${ref}" matches more than one element in the new snapshot` };
  const sameSlot = resolveRef(next, ref);
  if (sameSlot && sameSlot.role === element.role && sameSlot.name === element.name) {
    return { status: "valid", element: sameSlot };
  }
  if (matches.length === 1) return { status: "rebound", element: matches[0] };
  return { status: "stale", reason: `ref "${ref}" no longer names an element on the page` };
}

export type BrowserDialogType = "alert" | "confirm" | "prompt" | "beforeunload" | "unknown";

export interface BrowserDialogState {
  type: BrowserDialogType;
  message: string;
  /** A prompt's initial value, when the backend reports one. */
  defaultValue?: string;
}

export type PageBlockReason = "dialog" | "loading" | "hidden" | "unknown-ref" | "not-interactive";

export interface BrowserPageState {
  /** Whether a document is still loading; input could race the new page. */
  loading?: boolean;
  /** Whether the page is hidden/backgrounded; a backend that knows can say so. */
  hidden?: boolean;
  /** An open JavaScript dialog blocks the page until it is answered. */
  dialog?: BrowserDialogState | null;
  /** Refs the backend reports as visible, enabled and able to receive input. */
  interactiveRefs?: readonly string[];
  /** Which backend actually answered the probe; the write is bound to it so a switch cannot redirect it. */
  backendIdentity?: string;
}

/**
 * Normalise a backend's raw dialog report. An unrecognised shape counts as a blocking dialog: a
 * malformed report must never let a write proceed as if the page were free.
 */
export function parseBrowserDialog(raw: unknown): BrowserDialogState | null {
  if (raw === undefined || raw === null || raw === false) return null;
  if (typeof raw === "string") {
    return { type: "unknown", message: raw.replace(/\s+/g, " ").trim().slice(0, 300) };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { type: "unknown", message: "" };
  }
  const row = raw as Record<string, unknown>;
  const rawType = typeof row.type === "string" ? row.type.toLowerCase() : "";
  const type: BrowserDialogType = rawType === "alert" || rawType === "confirm" || rawType === "prompt" || rawType === "beforeunload"
    ? rawType
    : "unknown";
  const message = typeof row.message === "string" ? row.message.replace(/\s+/g, " ").trim().slice(0, 300) : "";
  const defaultValue = type === "prompt" && typeof row.defaultValue === "string"
    ? row.defaultValue.slice(0, 300)
    : undefined;
  return defaultValue !== undefined ? { type, message, defaultValue } : { type, message };
}

/** Why a page cannot take input right now; empty when nothing known blocks it. */
export function pageBlockedReasons(state: BrowserPageState): PageBlockReason[] {
  const reasons: PageBlockReason[] = [];
  if (state.dialog) reasons.push("dialog");
  if (state.loading === true) reasons.push("loading");
  if (state.hidden === true) reasons.push("hidden");
  return reasons;
}

/** Whether a page can take input at all, before a specific element is considered. */
export function pageIsBlocked(state: BrowserPageState): boolean {
  return pageBlockedReasons(state).length > 0;
}

/** Whether one ref can be clicked or typed into now. */
export function interactivityFor(state: BrowserPageState, snapshot: BrowserSnapshot, ref: string): {
  interactive: boolean;
  reasons: PageBlockReason[];
} {
  const reasons = pageBlockedReasons(state);
  if (!resolveRef(snapshot, ref)) reasons.push("unknown-ref");
  if (Array.isArray(state.interactiveRefs) && !state.interactiveRefs.includes(ref)) reasons.push("not-interactive");
  return { interactive: reasons.length === 0, reasons };
}

/**
 * Injectable seam for a backend that can report dialog/blocking state without the tool knowing
 * CDP or Electron. A future headless backend implements this; tests pass a plain object.
 */
export interface BrowserPageProbe {
  readPageState(snapshot: BrowserSnapshot | null, signal?: AbortSignal): Promise<unknown>;
}

/** Read and normalise a probe's answer; a backend error is left for the caller to report. */
export async function readPageState(
  probe: BrowserPageProbe,
  snapshot: BrowserSnapshot | null = null,
  signal?: AbortSignal,
): Promise<BrowserPageState> {
  const raw = await probe.readPageState(snapshot, signal);
  const row = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const dialog = parseBrowserDialog(row.dialog ?? null);
  const interactiveRefs = Array.isArray(row.interactiveRefs)
    ? row.interactiveRefs.filter((item): item is string => typeof item === "string")
    : undefined;
  return {
    ...(row.loading === true ? { loading: true } : {}),
    ...(row.hidden === true ? { hidden: true } : {}),
    ...(dialog ? { dialog } : {}),
    ...(interactiveRefs ? { interactiveRefs } : {}),
    ...(typeof row.backendIdentity === "string" && row.backendIdentity ? { backendIdentity: row.backendIdentity.slice(0, 200) } : {}),
  };
}
