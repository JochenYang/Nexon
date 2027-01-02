import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Large tool results are kept outside the transcript as artifacts. The transcript carries only a
 * receipt: the artifact id, its original byte size, a digest and how to read it in bounded pieces.
 * The files live under `<sessionDir>/artifacts/`, so a session folder stays portable.
 */
export const ARTIFACT_ID = /^art_[a-f0-9]{16,64}$/;
/** A single stored result may not exceed this many bytes; anything larger keeps only a preview. */
export const MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;
const digests = new Map<string, { mtimeMs: number; size: number; digest: string }>();

export interface ArtifactReceipt {
  id: string;
  bytes: number;
  digest: string;
  path: string;
}

export interface ArtifactRead extends ArtifactReceipt {
  offset: number;
  limit: number;
  content: string;
  nextOffset: number;
  more: boolean;
}

export function artifactDir(sessionDir: string): string {
  return path.join(sessionDir, "artifacts");
}

export function artifactPath(sessionDir: string, id: string): string {
  if (!ARTIFACT_ID.test(id)) throw new Error("Invalid artifact id.");
  return path.join(artifactDir(sessionDir), `${id}.txt`);
}

function digestOf(content: string | Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

/**
 * Write one result as an artifact. The write is atomic: a reader never sees a half-written file.
 * Throws when the folder refuses the write, so the caller can fall back to a head/tail preview.
 */
export function writeArtifact(sessionDir: string, content: string): ArtifactReceipt {
  const buffer = Buffer.from(content, "utf8");
  if (buffer.length > MAX_ARTIFACT_BYTES) {
    throw new Error(`the result is larger than the ${MAX_ARTIFACT_BYTES} byte artifact limit`);
  }
  const digest = digestOf(buffer);
  const id = `art_${crypto.randomBytes(10).toString("hex")}`;
  const dir = artifactDir(sessionDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.txt`);
  const temp = path.join(dir, `.${id}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(temp, buffer);
    fs.renameSync(temp, file);
  } catch (err) {
    try { fs.unlinkSync(temp); } catch { /* the write never landed */ }
    throw err;
  }
  return { id, bytes: buffer.length, digest, path: file };
}

/**
 * Write one result as an artifact from an existing file, hashing and copying it in chunks so the
 * whole result is never held in memory. The write is atomic (temp file then rename). Throws when
 * the source exceeds the artifact limit or the copy fails, so the caller can fall back to a
 * bounded head/tail preview.
 */
export function writeArtifactFromFile(sessionDir: string, sourcePath: string): ArtifactReceipt {
  const stats = fs.statSync(sourcePath);
  if (!stats.isFile()) throw new Error("the result source is not a file");
  if (stats.size > MAX_ARTIFACT_BYTES) {
    throw new Error(`the result is larger than the ${MAX_ARTIFACT_BYTES} byte artifact limit`);
  }
  const id = `art_${crypto.randomBytes(10).toString("hex")}`;
  const dir = artifactDir(sessionDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.txt`);
  const temp = path.join(dir, `.${id}.${process.pid}.${Date.now()}.tmp`);
  const hash = crypto.createHash("sha256");
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  let source: number | undefined;
  let target: number | undefined;
  let total = 0;
  try {
    source = fs.openSync(sourcePath, "r");
    target = fs.openSync(temp, "w");
    for (;;) {
      const read = fs.readSync(source, chunk, 0, chunk.length, null);
      if (read <= 0) break;
      total += read;
      if (total > MAX_ARTIFACT_BYTES) {
        throw new Error(`the result is larger than the ${MAX_ARTIFACT_BYTES} byte artifact limit`);
      }
      const piece = chunk.subarray(0, read);
      hash.update(piece);
      let written = 0;
      while (written < read) written += fs.writeSync(target, piece, written, read - written);
    }
    fs.closeSync(source);
    source = undefined;
    fs.closeSync(target);
    target = undefined;
    fs.renameSync(temp, file);
  } catch (err) {
    if (source !== undefined) { try { fs.closeSync(source); } catch { /* already closed */ } }
    if (target !== undefined) { try { fs.closeSync(target); } catch { /* already closed */ } }
    try { fs.unlinkSync(temp); } catch { /* the write never landed */ }
    throw err;
  }
  return { id, bytes: total, digest: hash.digest("hex"), path: file };
}

/** Read one artifact by character offset and limit. Throws on an unknown id or unreadable file. */
export function readArtifact(sessionDir: string, id: string, offset = 0, limit = 4000): ArtifactRead {
  const file = artifactPath(sessionDir, id);
  const stats = fs.statSync(file);
  if (stats.size > MAX_ARTIFACT_BYTES) throw new Error("The artifact is larger than the supported limit.");
  let cached = digests.get(file);
  if (!cached || cached.mtimeMs !== stats.mtimeMs || cached.size !== stats.size) {
    cached = { mtimeMs: stats.mtimeMs, size: stats.size, digest: digestOf(fs.readFileSync(file)) };
    digests.set(file, cached);
  }
  const buffer = fs.readFileSync(file);
  const content = buffer.toString("utf8");
  const start = Math.max(0, Math.min(content.length, Math.floor(offset)));
  const size = Math.max(1, Math.min(200_000, Math.floor(limit)));
  const end = Math.min(content.length, start + size);
  const piece = content.slice(start, end);
  return {
    id,
    bytes: buffer.length,
    digest: cached.digest,
    path: file,
    offset: start,
    limit: size,
    content: piece,
    nextOffset: end,
    more: end < content.length,
  };
}

/**
 * The transcript receipt for an artifact. It names the fields and says how to continue reading
 * with the tools the model has: `read` and `grep` accept an absolute path inside this session's
 * artifacts folder, so the examples can be copied as they are. The path is written with `/`
 * separators on every platform, because the model pastes it into a JSON or JavaScript string,
 * where a `\` starts an escape.
 */
export function artifactReceiptText(receipt: ArtifactReceipt, legacyPath?: string): string {
  const file = receipt.path.split(path.sep).join("/");
  return [
    `[nexon] tool result too large; stored as artifact ${receipt.id}.`,
    `artifact: id=${receipt.id} bytes=${receipt.bytes} digest=sha256:${receipt.digest} path=${file}`,
    `continuation: first search the artifact, then read it in bounded pieces — 先有界检索、再有界读取，不要一次读完。 Do not read the whole artifact at once.`,
    `search: grep(pattern="<text to find>", path="${file}")`,
    `read: read(path="${file}", offset=1, limit=400) — offset is the first line (1-based); a cut read ends with next_offset, continue from it`,
    ...(legacyPath ? [`full output: ${legacyPath}`] : []),
  ].join("\n");
}

/** The bounded head/tail preview used when the artifact could not be written. */
export function artifactFailureText(preview: string, error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error ?? "unknown error");
  return `${preview}\n[nexon] artifact write failed: ${reason.slice(0, 200)}. Showing a bounded head/tail preview instead; the full result was not stored.`;
}
