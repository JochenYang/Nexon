import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";
import type { Entry, ZipFile } from "yauzl";

/** What an unpack may write: the same counts the source walk later applies to the plugin folder. */
export interface UnpackLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

/** A package refused whole, or one that could not be read; the message is shown to the person as it is. */
export class UnpackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnpackError";
  }
}

interface Member {
  /** `/`-separated, every segment a name a file system takes as written; no trailing separator. */
  name: string;
  folder: boolean;
}

type Judged = { ok: true; member: Member } | { ok: false; reason: string };

const MAX_NAME_BYTES = 1024;
/**
 * How deep a name may go. Every folder a file names is made, so the depth bounds the folders a
 * package can bring into being without listing one of them.
 */
const MAX_SEGMENTS = 32;
/**
 * What no file system in use takes in a name, plus the colon NTFS reads as the start of a stream,
 * plus the characters that hide or reorder what follows when a name is shown: one file must not be
 * able to look like another in the list a preview shows. The joiners real scripts use in words
 * are left alone.
 */
const NO_CHARACTER = /[<>:"|?*\u0000-\u001f\u007f-\u009f\u200b\u202a-\u202e\u2060\u2066-\u2069\ufeff]/;
/** Names Windows keeps for devices wherever they stand, with or without an extension. */
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$|clock\$)(?:\..*)?$/i;
/** The part of a Unix mode that says what kind of file an entry is. */
const FILE_TYPE = 0o170000;
const TYPE_FILE = 0o100000;
const TYPE_FOLDER = 0o040000;

const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * The name of one entry as it would be written, or why it cannot be. Every segment is judged on
 * its own, so a name built from these segments cannot land outside the package or change meaning
 * on the way: `/` is the only separator, no segment is `.` or `..`, and none ends in a dot or a
 * space or names a device, which Windows drops or redirects.
 */
function memberName(raw: Buffer): Judged {
  if (raw.length > MAX_NAME_BYTES) return { ok: false, reason: `has a name longer than ${MAX_NAME_BYTES} bytes` };
  let name: string;
  try {
    // Only UTF-8 is read. A name in another encoding is refused rather than guessed at.
    name = utf8.decode(raw);
  } catch {
    return { ok: false, reason: "has a name that is not UTF-8 text" };
  }
  // Some Windows tools write `\` as a separator. It is read as the separator it meant, and every
  // segment after it is judged like any other.
  name = name.replaceAll("\\", "/");
  if (NO_CHARACTER.test(name)) return { ok: false, reason: "has a name with a character no file system takes in a name" };
  const folder = name.endsWith("/");
  const body = folder ? name.slice(0, -1) : name;
  if (body === "") return { ok: false, reason: "has an empty name" };
  const segments = body.split("/");
  if (segments.length > MAX_SEGMENTS) return { ok: false, reason: `goes more than ${MAX_SEGMENTS} folders deep` };
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      return { ok: false, reason: "does not name a location inside the package" };
    }
    if (/[. ]$/.test(segment)) {
      return { ok: false, reason: "has a name that ends in a dot or a space, which Windows drops" };
    }
    if (DEVICE_NAME.test(segment)) {
      return { ok: false, reason: "names a device Windows keeps for itself" };
    }
  }
  return { ok: true, member: { name: body, folder } };
}

/** One entry: a plain file or a folder, readable, with a name this host writes as it stands. */
function judge(entry: Entry): Judged {
  // Read with the names left as bytes (`decodeStrings: false`), so the rule below sees exactly
  // what the package says and no library decoding decides a name first.
  const judged = memberName(entry.fileNameRaw);
  if (!judged.ok) return judged;
  // One question covers encryption and every compression method but stored and deflated.
  if (!entry.canDecodeFileData()) {
    return {
      ok: false,
      reason: entry.isEncrypted()
        ? "is encrypted"
        : `uses compression method ${entry.compressionMethod}, which is neither stored nor deflated`,
    };
  }
  const type = (entry.externalFileAttributes >>> 16) & FILE_TYPE;
  if (type !== 0 && type !== TYPE_FILE && type !== TYPE_FOLDER) {
    // A link, a device, a socket or a pipe. Its target is never read: the entry is refused.
    return { ok: false, reason: "is not a plain file or a folder" };
  }
  const folder = judged.member.folder || type === TYPE_FOLDER;
  if (folder && entry.uncompressedSize !== 0) return { ok: false, reason: "is a folder that carries data" };
  return { ok: true, member: { name: judged.member.name, folder } };
}

/**
 * Two names that a file system would treat as one. NTFS compares by upper-casing and the common
 * tools by lower-casing, so the name is folded both ways; a rare pair this merges and NTFS keeps
 * apart is refused, which costs nothing next to a pair written over each other.
 */
function fold(name: string): string {
  return name.normalize("NFC").toLowerCase().toUpperCase();
}

/** The name as an error message may show it: printable text only, and short. */
function shown(raw: Buffer): string {
  // Decoded without care: a name that is not text still shows which entry it is, as question marks.
  return ` ("${raw.toString("utf8").replace(/[^\x20-\x7e]/g, "?").slice(0, 80)}")`;
}

function refused(index: number, raw: Buffer, reason: string): UnpackError {
  return new UnpackError(`the package was not unpacked: entry ${index + 1}${shown(raw)} ${reason}`);
}

interface Planned {
  entry: Entry;
  raw: Buffer;
  index: number;
  /** The name folded the way a file system compares names. */
  key: string;
  target: string[];
  folder: boolean;
}

/**
 * Reads every entry of the package and keeps the ones that will be written. A package is refused
 * here as a whole, before the first byte is written, when one entry is not a plain file or folder
 * with a writable name, when two entries would become one path or one would sit below a file, or
 * when a file or the package is larger than the limits say.
 */
async function plan(zipfile: ZipFile, limits: UnpackLimits): Promise<Planned[]> {
  const planned: Planned[] = [];
  const taken = new Map<string, "file" | "folder">();
  let files = 0;
  let total = 0;
  // Folders take an entry as well; they count towards the entry bound but towards none of the files.
  const maxEntries = limits.maxFiles * 2;
  for await (const entry of zipfile.eachEntry()) {
    const index = planned.length;
    const judged = judge(entry);
    if (!judged.ok) throw refused(index, entry.fileNameRaw, judged.reason);
    const { name, folder } = judged.member;
    if (index >= maxEntries) throw new UnpackError(`the package was not unpacked: it holds more than ${maxEntries} entries`);
    if (!folder) {
      files += 1;
      if (files > limits.maxFiles) throw new UnpackError(`the package was not unpacked: it holds more than ${limits.maxFiles} files`);
      if (entry.uncompressedSize > limits.maxFileBytes) {
        throw refused(index, entry.fileNameRaw, `is larger than ${limits.maxFileBytes} bytes`);
      }
      total += entry.uncompressedSize;
      if (total > limits.maxTotalBytes) {
        throw new UnpackError(`the package was not unpacked: its files are larger than ${limits.maxTotalBytes} bytes in total`);
      }
    }
    // Two entries never become one path. A folder may be named as often as the package likes:
    // every naming of it agrees on what the path is. Two files, or a file and a folder, do not.
    const key = fold(name);
    const earlier = taken.get(key);
    if (earlier === "file" && !folder) {
      throw refused(index, entry.fileNameRaw, "repeats a name an earlier entry already has");
    }
    if (earlier !== undefined && earlier !== (folder ? "folder" : "file")) {
      throw refused(index, entry.fileNameRaw, "is a file where an earlier entry has a folder, or the other way round");
    }
    taken.set(key, folder ? "folder" : "file");
    planned.push({ entry, raw: entry.fileNameRaw, index, key, target: name.split("/"), folder });
  }

  // No entry sits below a file, whichever of the two the package lists first. The folders a file
  // names on its way are not kept: only the files are, and each entry asks whether one of them
  // is on its way.
  const fileKeys = new Set(planned.filter((item) => !item.folder).map((item) => item.key));
  if (fileKeys.size > 0) {
    for (const item of planned) {
      for (let cut = item.key.indexOf("/"); cut !== -1; cut = item.key.indexOf("/", cut + 1)) {
        if (fileKeys.has(item.key.slice(0, cut))) {
          throw refused(item.index, item.raw, "sits below a file, which holds no entries");
        }
      }
    }
  }
  return planned;
}

/** Closes the package and waits until its handle is gone, so the caller can remove the file. */
function release(zipfile: ZipFile): Promise<void> {
  if (!zipfile.isOpen) return Promise.resolve();
  return new Promise((resolve) => {
    zipfile.once("close", resolve);
    zipfile.once("error", resolve);
    zipfile.close();
  });
}

/**
 * Unpacks a zip package into a folder the caller has created empty.
 *
 * The whole package is read and judged before anything is written, so a package refused for what
 * an entry is, is named or declares leaves nothing behind. One thing is only known while an entry
 * streams: whether a deflated entry is as long as it says. That is found at the length it
 * declared and no further, after the entries before it were written, and the folder is then the
 * caller's to remove, which an install does. Files are only ever created new, and no link target
 * is ever followed.
 */
export async function unpackArchive(zipPath: string, dir: string, limits: UnpackLimits): Promise<void> {
  let zipfile: ZipFile;
  try {
    zipfile = await yauzl.openPromise(zipPath, {
      autoClose: false,
      lazyEntries: true,
      decodeStrings: false,
      validateEntrySizes: true,
    });
  } catch (err) {
    throw new UnpackError(`the package was not unpacked: it is not a readable zip file (${errText(err)})`);
  }
  try {
    const planned = await plan(zipfile, limits);
    for (const { entry, target, folder } of planned) {
      const destination = path.join(dir, ...target);
      await mkdir(folder ? destination : path.dirname(destination), { recursive: true });
      if (folder) continue;
      // Created new, never replaced. Should two names still meet on one path (a short alias
      // Windows gives a long name), the second fails here instead of taking the first's place.
      await pipeline(await zipfile.openReadStreamPromise(entry), createWriteStream(destination, { flags: "wx" }));
    }
  } catch (err) {
    if (err instanceof UnpackError) throw err;
    throw new UnpackError(`the package was not unpacked: ${errText(err)}`);
  } finally {
    await release(zipfile);
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
