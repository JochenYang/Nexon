/**
 * Pure helpers for the code review view: parsing a pasted pull request link, filtering the loaded
 * list and grouping it into "mine / awaiting my review / others". Kept free of React so the kernel
 * test runner can import them directly.
 */

export type ReviewLinkPlatform = "github" | "gitee" | "cnb";

export interface ReviewLink {
  platform: ReviewLinkPlatform;
  /** `owner/repo` with exactly two segments, as the adapters' `parseRepo` requires. */
  repo: string;
  number: number;
}

const HOSTS: Readonly<Record<string, ReviewLinkPlatform>> = {
  "github.com": "github",
  "gitee.com": "gitee",
  "cnb.cool": "cnb",
};

const SEGMENT = /^[A-Za-z0-9_.-]{1,100}$/;
const NUMBER = /^[1-9][0-9]{0,8}$/;

function validOwner(segment: string | undefined): boolean {
  return typeof segment === "string" && SEGMENT.test(segment) && segment !== "." && segment !== "..";
}

/**
 * Parse a pull request link from one of the three official hosts. Only the canonical PR paths are
 * accepted; query strings and fragments are ignored, everything else (other hosts, credentials,
 * custom ports, dot segments, encoded slashes, non-numeric numbers) returns null. The caller only
 * ever uses the returned triple to call the internal API; the URL itself is never fetched.
 */
export function parseReviewLink(input: string): ReviewLink | null {
  const raw = input.trim();
  if (raw === "" || raw.length > 2048) return null;
  // Backslashes and encoded slashes can be normalised differently by URL parsers and servers.
  if (raw.includes("\\") || /%(?:2f|5c)/i.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") return null;
  const platform = HOSTS[url.hostname.toLowerCase()];
  if (platform === undefined) return null;
  const parts = url.pathname.split("/").filter((part) => part !== "");
  if (parts.some((part) => part === "." || part === "..")) return null;
  let repoOwner: string | undefined;
  let repoName: string | undefined;
  let numberText: string | undefined;
  if (platform === "github" && parts.length === 4 && parts[2] === "pull") {
    [repoOwner, repoName, , numberText] = parts;
  } else if (platform === "gitee" && parts.length === 4 && parts[2] === "pulls") {
    [repoOwner, repoName, , numberText] = parts;
  } else if (platform === "cnb" && parts.length === 5 && parts[2] === "-" && parts[3] === "pulls") {
    [repoOwner, repoName, , , numberText] = parts;
  } else {
    return null;
  }
  if (!validOwner(repoOwner) || !validOwner(repoName)) return null;
  if (numberText === undefined || !NUMBER.test(numberText)) return null;
  const number = Number(numberText);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  return { platform, repo: `${repoOwner}/${repoName}`, number };
}

export interface GroupablePull {
  platform: string;
  repo: string;
  number: number;
  title: string;
  author: string;
  isMine?: boolean;
  awaitingMyReview?: boolean;
}

export interface GroupedPulls<T extends GroupablePull> {
  mine: T[];
  awaiting: T[];
  others: T[];
}

/** Split the loaded list into own PRs, PRs requesting this user's review, and everything else. */
export function groupPullRequests<T extends GroupablePull>(rows: readonly T[]): GroupedPulls<T> {
  const mine: T[] = [];
  const awaiting: T[] = [];
  const others: T[] = [];
  for (const row of rows) {
    if (row.isMine === true) mine.push(row);
    else if (row.awaitingMyReview === true) awaiting.push(row);
    else others.push(row);
  }
  return { mine, awaiting, others };
}

/** Case-insensitive match over title, author, repository and number; an empty query keeps all. */
export function filterPullRequests<T extends GroupablePull>(rows: readonly T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [...rows];
  const plain = needle.replace(/^#/, "");
  return rows.filter((row) =>
    row.title.toLowerCase().includes(needle)
    || row.author.toLowerCase().includes(needle)
    || row.repo.toLowerCase().includes(needle)
    || `#${row.number}` === needle
    || String(row.number) === plain
    || pullKey(row).toLowerCase().includes(needle));
}

/** One PR's stable key inside the loaded list and as a React key. */
export function pullKey(row: { platform: string; repo: string; number: number }): string {
  return `${row.platform}:${row.repo}#${row.number}`;
}

/**
 * The text the person typed in a PR or issue conversation. The first message of a bound
 * conversation carries the service's fenced context before an explicit "User instruction:" line;
 * only what follows that line is shown back.
 */
export function visibleChatText(text: string): string {
  for (const marker of ["[/PR context]\n\nUser instruction:\n", "[/Issue context]\n\nUser instruction:\n"]) {
    const at = text.lastIndexOf(marker);
    if (at >= 0) return text.slice(at + marker.length).trim();
  }
  return text;
}

/** Which PR chat rows a transcript shows: the person's own words and the assistant's replies. */
export interface PrChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
}

export interface PrChatEvent {
  type: string;
  text?: unknown;
  delta?: unknown;
  [key: string]: unknown;
}

/**
 * Fold a session's event history into the few rows the PR page shows: user messages (without the
 * machine-written context prefix) and assistant replies, live text deltas included.
 */
export function foldPrChat(events: readonly PrChatEvent[]): PrChatMessage[] {
  const out: PrChatMessage[] = [];
  let liveIndex = -1;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!;
    if (event.type === "user") {
      const text = visibleChatText(String(event.text ?? ""));
      if (text !== "") out.push({ id: `u${index}`, role: "user", text });
      liveIndex = -1;
    } else if (event.type === "assistant") {
      const text = String(event.text ?? "");
      out.push({ id: `a${index}`, role: "assistant", text });
      liveIndex = out.length - 1;
    } else if (event.type === "text") {
      const delta = String(event.delta ?? "");
      if (liveIndex >= 0) out[liveIndex] = { ...out[liveIndex]!, text: out[liveIndex]!.text + delta };
      else {
        out.push({ id: `a${index}`, role: "assistant", text: delta });
        liveIndex = out.length - 1;
      }
    } else if (event.type === "model_call" || event.type === "tool" || event.type === "turn_end" || event.type === "reset") {
      // A model call (separated by tool work or a turn boundary) produces its own answer row:
      // the text of the next call must not be glued to the previous call's text.
      liveIndex = -1;
    }
  }
  return out;
}

/** Which kept-worktree reason key explains why a merged worktree stayed behind. */
export function keptWorktreeReasonKey(reason: string | undefined): string {
  switch ((reason ?? "").trim()) {
    case "a turn is still running in this worktree":
      return "fixKeptBusy";
    case "the worktree is shared with another session":
      return "fixKeptShared";
    case "uncommitted, untracked or ignored files are present in this worktree":
      return "fixKeptFiles";
    case "uncommitted changes, an unmerged branch or a lock kept the worktree":
      return "fixKeptLock";
    case "the folder is outside Nexon's managed worktree root":
      return "fixKeptOutside";
    case "git was not found, so the worktree was left in place":
      return "fixKeptNoGit";
    default:
      return "fixKeptUnknown";
  }
}

/**
 * Build the text that quotes one comment into the composer: every line is prefixed with `>` and
 * the attributed header names the author and where it was written. Long bodies are cut so a
 * pasted quote stays usable as a prompt.
 */
export function formatQuotedReply(author: string, body: string, where?: { path?: string; line?: number }): string {
  const flatten = (value: string): string => value.replace(/[\r\n\t\u0000-\u001f\u007f]+/g, " ").trim();
  const who = flatten(author) || "comment";
  const safePath = where?.path ? flatten(where.path) : "";
  const location = safePath ? ` (${safePath}${where?.line ? `:${where.line}` : ""})` : "";
  let lines = body.replace(/\r\n?/g, "\n").split("\n");
  let omitted = false;
  if (lines.length > 20) {
    lines = lines.slice(0, 20);
    omitted = true;
  }
  let quotedText = lines.join("\n");
  if (quotedText.length > 1500) {
    quotedText = quotedText.slice(0, 1500);
    omitted = true;
  }
  const quoted = quotedText.split("\n").map((line) => `> ${line}`);
  if (omitted) quoted.push("> …");
  return `> ${who}${location}:\n${quoted.join("\n")}\n\n`;
}

/** The comment fields thread ordering needs. */
export interface ThreadableComment {
  id: string;
  kind?: string;
  inReplyTo?: string;
}

/** A comment's stable identity: its kind keeps same-numbered comments from different lists apart. */
export function commentIdentity(comment: ThreadableComment): string {
  return comment.kind ? `${comment.kind}:${comment.id}` : comment.id;
}

/**
 * Comments in thread order: a reply is shown right after its parent (even when the platform
 * listed them apart), and orphan replies whose parent is not on this page stay flat at the end.
 */
export function orderCommentThreads<T extends ThreadableComment>(comments: readonly T[]): Array<{ comment: T; isChild: boolean }> {
  const byKey = new Map<string, T>();
  for (const comment of comments) {
    const key = commentIdentity(comment);
    if (key !== "" && key !== "comment:") byKey.set(key, comment);
  }
  const parentKey = (comment: T): string | null => {
    const raw = comment.inReplyTo ?? "";
    if (raw === "" || raw === commentIdentity(comment)) return null;
    if (raw.includes(":") && byKey.has(raw)) return raw;
    // Same-kind first, then a bare id for comments without a kind (older callers).
    const sameKind = comment.kind ? `${comment.kind}:${raw}` : "";
    if (sameKind !== "" && byKey.has(sameKind)) return sameKind;
    if (byKey.has(raw)) return raw;
    return null;
  };
  const children = new Map<string, T[]>();
  const roots: T[] = [];
  for (const comment of comments) {
    const parent = parentKey(comment);
    if (parent) {
      const list = children.get(parent) ?? [];
      list.push(comment);
      children.set(parent, list);
    } else {
      roots.push(comment);
    }
  }
  const out: Array<{ comment: T; isChild: boolean }> = [];
  const visited = new Set<string>();
  const visit = (comment: T, isChild: boolean): void => {
    const key = commentIdentity(comment);
    if (key !== "" && key !== "comment:" && visited.has(key)) return;
    if (key !== "" && key !== "comment:") visited.add(key);
    out.push({ comment, isChild });
    for (const child of children.get(key) ?? []) visit(child, true);
  };
  for (const root of roots) visit(root, false);
  for (const comment of comments) visit(comment, false);
  return out;
}

