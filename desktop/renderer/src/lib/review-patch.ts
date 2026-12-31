/**
 * A patch into the files and hunks the review panel draws and acts on.
 *
 * `patchToLines` flattens a patch into the lines a diff view draws; this keeps
 * the structure instead: which file a section belongs to, what its header says,
 * and each hunk's own text. A hunk's text is what `git apply` needs to stage,
 * unstage or restore that hunk alone, so the panel can act on one block without
 * rebuilding a patch by hand.
 *
 * Pure data in, pure data out: a Node test reads this file directly.
 */

export interface PatchLine {
  type: "ctx" | "add" | "del";
  /** The line number in the old file; null on an added line. */
  oldNo: number | null;
  /** The line number in the new file; null on a removed line. */
  newNo: number | null;
  text: string;
}

export interface PatchHunk {
  /** The `@@ … @@` line, shown as the block's head. */
  head: string;
  /** The hunk as it came, head included: what `git apply` is given. */
  raw: string;
  /** Unchanged lines between the previous hunk and this one; 0 for the first. */
  gapBefore: number;
  lines: PatchLine[];
  added: number;
  removed: number;
}

export interface FilePatch {
  /** Repository-relative path, as git writes it. */
  path: string;
  /** The path a rename came from, "" when this is not a rename. */
  from: string;
  /** Everything before the first hunk: what tells `git apply` which file this is. */
  header: string;
  hunks: PatchHunk[];
  /** Git reported a binary change; there are no lines to draw. */
  binary: boolean;
}

const HUNK_HEAD = /@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** `b/src/a.ts\t2026-01-01…` → `src/a.ts`; a quoted path loses its quotes. */
function headerPath(value: string): string {
  let text = value.split("\t")[0].trim();
  if (text.startsWith('"') && text.endsWith('"') && text.length > 1) {
    text = text.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  if (text === "/dev/null") return "";
  return text.replace(/^[ab]\//, "");
}

function startsFile(line: string, open: boolean): boolean {
  if (line.startsWith("diff --git ")) return true;
  // `--- ` opens a file only before any section is open: after a `diff --git` line it is that
  // file's own header, and inside a hunk it is a removed line whose text starts with `-- `.
  return !open && line.startsWith("--- ");
}

/** The path pair of a `diff --git a/x b/y` line, which may be quoted. */
function gitPaths(line: string): [string, string] {
  const rest = line.slice("diff --git ".length).trim();
  const parts = rest.match(/"[^"]*"|\S+/g) ?? [];
  const cleaned = parts.map((part) => (part.startsWith('"') && part.endsWith('"') ? part.slice(1, -1) : part));
  if (cleaned.length < 2) return ["", ""];
  return [headerPath(cleaned[0]), headerPath(cleaned[1])];
}

function parseSection(lines: string[]): FilePatch {
  const headerLines: string[] = [];
  let at = 0;
  while (at < lines.length && !lines[at].startsWith("@@")) {
    headerLines.push(lines[at]);
    at += 1;
  }

  let minus = "";
  let plus = "";
  let from = "";
  let path = "";
  let binary = false;
  for (const line of headerLines) {
    if (line.startsWith("diff --git ")) {
      const [a, b] = gitPaths(line);
      minus = minus || a;
      plus = plus || b;
    } else if (line.startsWith("--- ")) {
      minus = headerPath(line.slice(4)) || minus;
    } else if (line.startsWith("+++ ")) {
      plus = headerPath(line.slice(4)) || plus;
    } else if (line.startsWith("rename from ")) {
      from = line.slice("rename from ".length).trim();
    } else if (line.startsWith("rename to ")) {
      path = line.slice("rename to ".length).trim();
    } else if (line.startsWith("GIT binary patch") || /^Binary files .* differ$/.test(line)) {
      binary = true;
    }
  }
  // A deletion has no `+++` path; an addition has no `---` path.
  path = path || plus || minus;

  const hunks: PatchHunk[] = [];
  let previousNewEnd = 0;
  while (at < lines.length) {
    const head = lines[at];
    if (!head.startsWith("@@")) {
      at += 1;
      continue;
    }
    const match = HUNK_HEAD.exec(head);
    let oldNo = match ? Number(match[1]) : 0;
    let newNo = match ? Number(match[3]) : 0;
    const newCount = match && match[4] !== undefined ? Number(match[4]) : 1;
    const rawLines = [head];
    const parsed: PatchLine[] = [];
    at += 1;
    while (at < lines.length) {
      const line = lines[at];
      if (line.startsWith("@@") || line.startsWith("diff --git ")) break;
      if (line.startsWith("+")) {
        parsed.push({ type: "add", oldNo: null, newNo, text: line.slice(1) });
        newNo += 1;
      } else if (line.startsWith("-")) {
        parsed.push({ type: "del", oldNo, newNo: null, text: line.slice(1) });
        oldNo += 1;
      } else if (line.startsWith(" ") || line === "") {
        parsed.push({ type: "ctx", oldNo, newNo, text: line.slice(1) });
        oldNo += 1;
        newNo += 1;
      } else if (line.startsWith("\\")) {
        // "\ No newline at end of file" belongs to the line before it.
      } else {
        break;
      }
      rawLines.push(line);
      at += 1;
    }
    const added = parsed.filter((line) => line.type === "add").length;
    const removed = parsed.filter((line) => line.type === "del").length;
    const gapBefore = hunks.length === 0 ? 0 : Math.max(0, (match ? Number(match[3]) : 0) - previousNewEnd);
    previousNewEnd = (match ? Number(match[3]) : 0) + newCount;
    hunks.push({ head, raw: rawLines.join("\n"), gapBefore, lines: parsed, added, removed });
  }

  return { path, from, header: headerLines.join("\n"), hunks, binary };
}

/** One file's patch into its header and hunks. An empty patch is a file with nothing to show. */
export function parseFilePatch(patch: string): FilePatch {
  if (patch.trim() === "") return { path: "", from: "", header: "", hunks: [], binary: false };
  const lines = patch.split("\n");
  // A patch that ends with a newline yields one empty piece that is not a line of the file; a
  // context line with no text is written as a single space by git, so nothing is lost here.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  // A hosted API's per-file patch often starts at the first `@@` with no `diff --git` or
  // `---`/`+++` header and no path; the caller already knows the path from the file entry.
  // Parse it directly, so a removed line whose text begins with `-- ` (written `--- ` in the
  // patch) is never mistaken for a new file header by the multi-file splitter.
  const first = lines.findIndex((line) => line !== "");
  if (first >= 0 && lines[first].startsWith("@@")) return parseSection(lines.slice(first));
  const sections = splitPatch(patch);
  if (sections.length > 0) return sections[0];
  const hunk = lines.findIndex((line) => line.startsWith("@@"));
  if (hunk >= 0) return parseSection(lines.slice(hunk));
  return { path: "", from: "", header: "", hunks: [], binary: false };
}

/** A patch that may hold many files into one entry per file, in the order git wrote them. */
export function splitPatch(patch: string): FilePatch[] {
  const lines = patch.split("\n");
  // A patch that ends with a newline yields one empty piece that is not a line of the file; a
  // context line with no text is written as a single space by git, so nothing is lost here.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const sections: string[][] = [];
  let current: string[] | null = null;
  for (const line of lines) {
    if (startsFile(line, current !== null)) {
      current = [line];
      sections.push(current);
      continue;
    }
    if (!current) continue;
    current.push(line);
  }
  return sections.map(parseSection).filter((file) => file.path !== "");
}

/** What `git apply` needs for one hunk alone: the file's header and that hunk's own text. */
export function hunkPatch(file: FilePatch, index: number): string {
  const hunk = file.hunks[index];
  if (!hunk || file.header === "") return "";
  return `${file.header}\n${hunk.raw}\n`;
}

export function patchCounts(file: FilePatch): { added: number; removed: number } {
  return file.hunks.reduce(
    (counts, hunk) => ({ added: counts.added + hunk.added, removed: counts.removed + hunk.removed }),
    { added: 0, removed: 0 },
  );
}
