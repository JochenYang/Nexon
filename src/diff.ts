/**
 * A bounded line diff for a file a tool just wrote or edited: what the conversation's step row
 * shows inside the expanded panel, while the full change stays in the review panel.
 *
 * The diff is display data only. The model's tool result is unchanged: it still gets the short
 * "[write]/[edit] path: ..." line, so this costs no prompt tokens. Everything here is pure and
 * bounded — at most MAX_HUNKS hunks and MAX_LINES lines travel, and the counts always describe
 * the whole change even when the lines shown are cut short.
 */

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Unified lines, each starting with " " (context), "+" (added) or "-" (removed). */
  lines: string[];
}

export interface ToolDiff {
  path: string;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  /** Set when hunks or lines were left out to stay within the display bounds. */
  truncated: boolean;
}

/** Bounds of one diff carried in an event or the journal. */
const MAX_HUNKS = 8;
const MAX_LINES = 160;
/** Lines of unchanged context kept on each side of a change. */
const CONTEXT = 3;
/** Files larger than this (in lines) are not run through the diff: a coarse replacement is shown. */
const MAX_FILE_LINES = 20_000;
/** Largest edit distance the Myers pass will look for before settling for a coarse replacement. */
const MAX_EDIT_DISTANCE = 1_500;

type Op =
  | { kind: "ctx"; line: string }
  | { kind: "add"; line: string }
  | { kind: "del"; line: string };

/** Split text into lines, treating CRLF and a trailing newline the way an editor does. */
function splitLines(text: string): string[] {
  if (text === "") return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Shortest edit script by Myers' O((N+M)D) algorithm, with common head and tail trimmed first.
 * Returns null when the edit is larger than MAX_EDIT_DISTANCE or either side is too long to diff;
 * the caller then shows a coarse replacement instead of spending unbounded time.
 */
function myersDiff(a: readonly string[], b: readonly string[]): Op[] | null {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (
    tail < a.length - head
    && tail < b.length - head
    && a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) tail += 1;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const n = midA.length;
  const m = midB.length;
  const ops: Op[] = [];
  for (let i = 0; i < head; i += 1) ops.push({ kind: "ctx", line: a[i]! });
  if (n === 0 && m === 0) {
    for (let i = a.length - tail; i < a.length; i += 1) ops.push({ kind: "ctx", line: a[i]! });
    return ops;
  }
  if (n === 0) {
    for (const line of midB) ops.push({ kind: "add", line });
    for (let i = a.length - tail; i < a.length; i += 1) ops.push({ kind: "ctx", line: a[i]! });
    return ops;
  }
  if (m === 0) {
    for (const line of midA) ops.push({ kind: "del", line });
    for (let i = a.length - tail; i < a.length; i += 1) ops.push({ kind: "ctx", line: a[i]! });
    return ops;
  }
  if (n + m > MAX_FILE_LINES) return null;

  const max = Math.min(MAX_EDIT_DISTANCE, n + m);
  const offset = max;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let reached = -1;
  for (let d = 0; d <= max && reached < 0; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[k - 1 + offset]! < v[k + 1 + offset]!)) x = v[k + 1 + offset]!;
      else x = v[k - 1 + offset]! + 1;
      let y = x - k;
      while (x < n && y < m && midA[x] === midB[y]) { x += 1; y += 1; }
      v[k + offset] = x;
      if (x >= n && y >= m) { reached = d; break; }
    }
  }
  if (reached < 0) return null;

  const mid: Op[] = [];
  let x = n;
  let y = m;
  for (let d = reached; d > 0; d -= 1) {
    const prev = trace[d]!;
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && prev[k - 1 + offset]! < prev[k + 1 + offset]!)) prevK = k + 1;
    else prevK = k - 1;
    const prevX = prev[prevK + offset]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      mid.push({ kind: "ctx", line: midA[x]! });
    }
    if (x === prevX) {
      y -= 1;
      mid.push({ kind: "add", line: midB[y]! });
    } else {
      x -= 1;
      mid.push({ kind: "del", line: midA[x]! });
    }
  }
  while (x > 0 && y > 0) { x -= 1; y -= 1; mid.push({ kind: "ctx", line: midA[x]! }); }
  while (x > 0) { x -= 1; mid.push({ kind: "del", line: midA[x]! }); }
  while (y > 0) { y -= 1; mid.push({ kind: "add", line: midB[y]! }); }
  ops.push(...mid.reverse());
  for (let i = a.length - tail; i < a.length; i += 1) ops.push({ kind: "ctx", line: a[i]! });
  return ops;
}

/** Group an op list into unified hunks with CONTEXT lines around every change. */
function toHunks(ops: readonly Op[], oldStartAt: number, newStartAt: number): DiffHunk[] {
  const changed: number[] = [];
  ops.forEach((op, index) => { if (op.kind !== "ctx") changed.push(index); });
  if (changed.length === 0) return [];
  // Old and new line number at each op index (0-based counts before that op).
  const oldAt: number[] = [];
  const newAt: number[] = [];
  let oldNo = oldStartAt;
  let newNo = newStartAt;
  for (const op of ops) {
    oldAt.push(oldNo);
    newAt.push(newNo);
    if (op.kind !== "add") oldNo += 1;
    if (op.kind !== "del") newNo += 1;
  }
  const hunks: DiffHunk[] = [];
  let i = 0;
  while (i < changed.length) {
    const first = changed[i]!;
    let last = first;
    while (i + 1 < changed.length && changed[i + 1]! - last <= 2 * CONTEXT) {
      i += 1;
      last = changed[i]!;
    }
    i += 1;
    const start = Math.max(0, first - CONTEXT);
    const end = Math.min(ops.length, last + CONTEXT + 1);
    const slice = ops.slice(start, end);
    const lines = slice.map((op) => (op.kind === "add" ? `+${op.line}` : op.kind === "del" ? `-${op.line}` : ` ${op.line}`));
    const oldLines = slice.filter((op) => op.kind !== "add").length;
    const newLines = slice.filter((op) => op.kind !== "del").length;
    hunks.push({
      oldStart: oldAt[start]!, newStart: newAt[start]!, oldLines, newLines, lines,
    });
  }
  return hunks;
}

/** A coarse "all old lines replaced by all new lines" op list, used when Myers gives up. */
function coarseOps(a: readonly string[], b: readonly string[]): Op[] {
  const ops: Op[] = [];
  for (const line of a) ops.push({ kind: "del", line });
  for (const line of b) ops.push({ kind: "add", line });
  return ops;
}

/**
 * A bounded diff between the file before and after one tool call. Returns null when the content is
 * unchanged or there is nothing to show.
 */
export function lineDiff(path: string, before: string, after: string): ToolDiff | null {
  if (before === after) return null;
  const a = splitLines(before);
  const b = splitLines(after);
  let ops = myersDiff(a, b);
  let truncated = false;
  if (ops === null) {
    ops = coarseOps(a, b);
    truncated = true;
  }
  let additions = 0;
  let deletions = 0;
  for (const op of ops) {
    if (op.kind === "add") additions += 1;
    else if (op.kind === "del") deletions += 1;
  }
  const hunks = toHunks(ops, 1, 1);
  if (hunks.length === 0) return null;

  const bounded: DiffHunk[] = [];
  let remaining = MAX_LINES;
  for (const hunk of hunks) {
    if (bounded.length >= MAX_HUNKS) { truncated = true; break; }
    let lines = hunk.lines;
    if (lines.length > remaining) {
      lines = lines.slice(0, remaining);
      truncated = true;
    }
    if (lines.length > 0) {
      bounded.push({
        ...hunk,
        lines,
        oldLines: lines.filter((line) => !line.startsWith("+")).length,
        newLines: lines.filter((line) => !line.startsWith("-")).length,
      });
    }
    remaining -= lines.length;
    if (remaining <= 0) {
      if (bounded.length < hunks.length || lines.length < hunk.lines.length) truncated = true;
      break;
    }
  }
  return { path, additions, deletions, hunks: bounded, truncated };
}
