/**
 * Deterministic content digest for a plugin folder or an explicit file set.
 *
 * The algorithm is versioned in the digest string (`sha256-tree-v1:<hex>`) so a future change can
 * be told apart from this one. It hashes only regular files: directory entries are structural and
 * empty folders carry no plugin content (installs copy files, not empty folders). Paths are
 * normalized to `/` separators and NFC, then sorted by their UTF-8 bytes, never by locale; each
 * path and each file's bytes are length-prefixed so no two layouts can concatenate to the same
 * stream. Symlinks, junctions, other non-regular entries, absolute or escaping paths, and paths
 * that collide after case/Unicode folding are refused rather than given an ambiguous digest.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const TREE_DIGEST_PREFIX = "sha256-tree-v1:";
const TREE_DIGEST_DOMAIN = "sha256-tree-v1\n";
const TREE_DIGEST_RE = /^sha256-tree-v1:[0-9a-f]{64}$/;

export class TreeDigestError extends Error {
  readonly entryPath?: string;

  constructor(message: string, entryPath?: string) {
    super(message);
    this.name = "TreeDigestError";
    if (entryPath !== undefined) this.entryPath = entryPath;
  }
}

export interface TreeDigestEntry {
  /** Path relative to the tree root; `/` or `\` separators are both accepted and normalized. */
  path: string;
  /** File contents as UTF-8 text or raw bytes. */
  content: string | Uint8Array;
}

/** True for a digest string produced by this module (exact lowercase hex, one version prefix). */
export function isTreeDigest(value: unknown): value is string {
  return typeof value === "string" && TREE_DIGEST_RE.test(value);
}

/**
 * Normalizes one relative path to the canonical form used in the hash: `/` separators, NFC text,
 * no empty, `.` or `..` segments, and never absolute or drive-qualified.
 */
export function normalizeTreePath(raw: string): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new TreeDigestError("tree entry path must be a non-empty relative path");
  }
  if (raw.includes("\0")) {
    throw new TreeDigestError(`tree entry path must not contain a NUL character: ${JSON.stringify(raw)}`, raw);
  }
  const slashed = raw.replace(/\\/g, "/");
  if (slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) {
    throw new TreeDigestError(
      `tree entry path must be relative inside the tree: ${JSON.stringify(raw)}`,
      raw,
    );
  }
  const segments = slashed.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new TreeDigestError(
        `tree entry path must not contain empty, "." or ".." segments: ${JSON.stringify(raw)}`,
        raw,
      );
    }
  }
  return segments.join("/").normalize("NFC");
}

/** The key a file system compares names by: NFC, then folded both ways as unpack.ts does. */
function foldPath(rel: string): string {
  return rel.normalize("NFC").toLowerCase().toUpperCase();
}

/**
 * Digests an explicit set of files. Duplicate paths — including names a case-insensitive file
 * system would treat as one — are refused, and the order of input does not affect the result.
 */
export function digestEntries(entries: Iterable<TreeDigestEntry>): string {
  const seen = new Map<string, string>();
  const normalized: { path: string; content: Buffer }[] = [];
  for (const entry of entries) {
    const rel = normalizeTreePath(entry.path);
    const key = foldPath(rel);
    const existing = seen.get(key);
    if (existing !== undefined) {
      throw new TreeDigestError(
        `tree contains two paths that collide after case/Unicode folding: ${JSON.stringify(existing)} and ${JSON.stringify(rel)}`,
        rel,
      );
    }
    seen.set(key, rel);
    const content = typeof entry.content === "string"
      ? Buffer.from(entry.content, "utf8")
      : Buffer.from(entry.content);
    normalized.push({ path: rel, content });
  }
  normalized.sort((a, b) => Buffer.compare(Buffer.from(a.path, "utf8"), Buffer.from(b.path, "utf8")));

  const hash = createHash("sha256");
  hash.update(TREE_DIGEST_DOMAIN, "utf8");
  for (const item of normalized) {
    const pathBytes = Buffer.from(item.path, "utf8");
    // Byte lengths rather than string lengths keep the framing identical on every platform.
    hash.update(`${pathBytes.length}:`, "utf8");
    hash.update(pathBytes);
    hash.update(`\0${item.content.length}:`, "utf8");
    hash.update(item.content);
  }
  return `${TREE_DIGEST_PREFIX}${hash.digest("hex")}`;
}

/**
 * Digests every regular file under a directory. Entries are read with lstat and links are never
 * followed, so a link cannot pull content from outside the tree into the digest.
 */
export function digestTree(root: string): string {
  const resolved = path.resolve(root);
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(resolved);
  } catch (err) {
    throw new TreeDigestError(`cannot read tree root ${resolved}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (rootStat.isSymbolicLink()) {
    throw new TreeDigestError(`tree root must not be a symbolic link or junction: ${resolved}`);
  }
  if (!rootStat.isDirectory()) {
    throw new TreeDigestError(`tree root must be a directory: ${resolved}`);
  }

  const entries: TreeDigestEntry[] = [];
  const walk = (dir: string, rel: string): void => {
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      throw new TreeDigestError(
        `cannot read tree folder ${rel === "" ? "." : rel}: ${err instanceof Error ? err.message : String(err)}`,
        rel === "" ? undefined : rel,
      );
    }
    dirents.sort((a, b) => Buffer.compare(Buffer.from(a.name, "utf8"), Buffer.from(b.name, "utf8")));
    for (const dirent of dirents) {
      const absolute = path.join(dir, dirent.name);
      const childRel = rel === "" ? dirent.name : `${rel}/${dirent.name}`;
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(absolute);
      } catch (err) {
        throw new TreeDigestError(
          `cannot read tree entry ${childRel}: ${err instanceof Error ? err.message : String(err)}`,
          childRel,
        );
      }
      if (stat.isSymbolicLink()) {
        throw new TreeDigestError(`tree contains a symbolic link or junction: ${childRel}`, childRel);
      }
      if (stat.isDirectory()) {
        walk(absolute, childRel);
        continue;
      }
      if (!stat.isFile()) {
        throw new TreeDigestError(
          `tree contains an entry that is not a regular file or directory: ${childRel}`,
          childRel,
        );
      }
      let content: Buffer;
      try {
        content = fs.readFileSync(absolute);
      } catch (err) {
        throw new TreeDigestError(
          `cannot read tree file ${childRel}: ${err instanceof Error ? err.message : String(err)}`,
          childRel,
        );
      }
      entries.push({ path: childRel, content });
    }
  };
  walk(resolved, "");
  return digestEntries(entries);
}
