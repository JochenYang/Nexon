/**
 * File association backend for the workbench "open with" menu.
 *
 * The candidate list comes from the Windows Shell helper or macOS NSWorkspace (localized names,
 * real icons, the effective default handler). Candidate ids are opaque digests produced by the
 * helper from the handler identity; the client can only pick one back by id, never send a
 * command or path.
 */

import path from "node:path";
import { PREVIEW_AUDIO, PREVIEW_VIDEO } from "./preview-types.js";
import {
  chooseFileWithAppNative,
  closeFileOpenHelper,
  openFileWithAppNative,
  queryFileAppsNative,
} from "./file-open-helper.mjs";
import { chooseMacFileApp, listMacFileApps, openMacFileWithApp } from "./file-open-darwin.mjs";

export interface FileAppCandidate {
  id: string;
  name: string;
  iconDataUrl: string | null;
  isDefault: boolean;
  /** Internal category from the Shell helper (`mediaPlayer`, `general`); stripped before returning to the page. */
  kind?: string;
}

export interface FileAppOpenResult {
  ok: boolean;
  error?: string;
  needsConfirmation?: boolean;
  cancelled?: boolean;
}

export interface FileAppBackend {
  list(filePath: string): Promise<FileAppCandidate[]>;
  open(filePath: string, appId: string, confirmed?: boolean): Promise<FileAppOpenResult>;
  choose(filePath: string): Promise<FileAppOpenResult>;
}

const EXECUTABLE_EXTENSIONS = new Set([
  ".exe", ".com", ".bat", ".cmd", ".ps1", ".psm1", ".vbs", ".vbe", ".js", ".jse",
  ".wsf", ".wsh", ".hta", ".lnk", ".url", ".scr", ".pif", ".msi", ".msp", ".reg",
  ".cpl", ".inf", ".appref-ms", ".settingcontent-ms", ".jar",
]);

const MAX_ICON_DATA_URL_LENGTH = 100_000;
const MAX_ICON_BYTES = 65_536;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// Extensions Nexon treats as code or readable text. Windows registers some of them (notably .ts,
// the MPEG-2 transport stream suffix) with media players too; a preview of source code must not
// list PotPlayer or media players because of that collision.
const TEXT_CODE_EXTENSIONS = new Set([
  ".txt", ".md", ".markdown", ".json", ".jsonl", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
  ".css", ".html", ".htm", ".yml", ".yaml", ".toml", ".ini", ".cfg", ".csv", ".tsv", ".log",
  ".sh", ".bash", ".py", ".rb", ".rs", ".go", ".java", ".c", ".h", ".cpp", ".hpp", ".cs", ".php",
  ".sql", ".xml", ".ps1", ".bat", ".cmd", ".vue", ".svelte", ".kt", ".swift", ".lua", ".r",
]);

const IMAGE_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico", ".avif", ".tif", ".tiff",
]);

export type FilePurpose = "text" | "image" | "media" | "other";

export function filePurposeOf(filePath: string): FilePurpose {
  const ext = path.extname(filePath.normalize("NFKC").toLowerCase());
  if (TEXT_CODE_EXTENSIONS.has(ext)) return "text";
  if (IMAGE_EXTENSIONS.has(ext)) return "image";
  if (PREVIEW_AUDIO[ext] || PREVIEW_VIDEO[ext]) return "media";
  return "other";
}

/** Filter candidates whose purpose does not match the file's own role; never hide the system default for text if it IS the default. */
export function filterCandidatesForPurpose<T extends { isDefault: boolean; kind?: string }>(
  filePath: string,
  candidates: readonly T[],
): T[] {
  const purpose = filePurposeOf(filePath);
  if (purpose !== "text" && purpose !== "image") return [...candidates];
  return candidates.filter((app) => {
    if (app.kind === "mediaPlayer") {
      // Pure audio/video players are excluded on text/code and image files (this branch never runs for media).
      return false;
    }
    if (app.kind === "mediaEditor") {
      // Media/image editing suites (such as a video editor that also imports .png) are fine for
      // pictures and videos, never for source code.
      return purpose !== "text";
    }
    return true;
  });
}

const windowsBackend: FileAppBackend = {
  async list(filePath) {
    const result = await queryFileAppsNative(filePath);
    return result.apps;
  },
  async open(filePath, appId) {
    try {
      await openFileWithAppNative(filePath, appId);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
  async choose(filePath) {
    try {
      const result = await chooseFileWithAppNative(filePath);
      return { ok: result.ok, cancelled: result.cancelled === true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
};

const macBackend: FileAppBackend = {
  async list(filePath) {
    const result = await listMacFileApps(filePath);
    return result.apps;
  },
  async open(filePath, appId) {
    try {
      await openMacFileWithApp(filePath, appId);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
  async choose(filePath) {
    try {
      const result = await chooseMacFileApp(filePath);
      return { ok: result.ok, cancelled: result.cancelled === true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
};

const emptyBackend: FileAppBackend = {
  async list() { return []; },
  async open() { return { ok: false, error: "Unsupported platform" }; },
  async choose() { return { ok: false, error: "Unsupported platform" }; },
};

const nativeBackend: FileAppBackend = process.platform === "win32"
  ? windowsBackend
  : process.platform === "darwin" ? macBackend : emptyBackend;

let testBackend: FileAppBackend | null = null;

/** Test seam: `null` restores the native Windows/macOS backend. */
export function setFileAppBackendForTests(backend: FileAppBackend | null): void {
  testBackend = backend;
}

function activeBackend(): FileAppBackend {
  return testBackend ?? nativeBackend;
}

/**
 * Whether launching this file through an application should ask for explicit confirmation first.
 * Executable/script/shortcut extensions can run code on open; the check covers Windows and macOS
 * (including `.app` bundles, which are directories on disk).
 */
const MAC_EXECUTABLE_EXTENSIONS = new Set([
  ".app", ".command", ".tool", ".terminal", ".scpt", ".scptd", ".applescript", ".workflow",
  ".action", ".pkg", ".mpkg", ".jar", ".osax", ".prefpane",
]);

export function isExecutableFilePath(filePath: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "win32" && platform !== "darwin") return false;
  if (typeof filePath !== "string" || filePath.trim() === "") return false;
  const normalized = filePath.normalize("NFKC").toLowerCase();
  const extension = path.win32.extname(normalized);
  return EXECUTABLE_EXTENSIONS.has(extension) || (platform === "darwin" && MAC_EXECUTABLE_EXTENSIONS.has(extension));
}

/**
 * Whether the path names a macOS application bundle. A `.app` bundle is a directory, so it must be
 * recognized separately from regular files before the OS open path can launch it.
 */
export function isMacAppBundlePath(filePath: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "darwin") return false;
  if (typeof filePath !== "string" || filePath.trim() === "") return false;
  const normalized = filePath.normalize("NFKC").toLowerCase();
  return path.win32.extname(normalized) === ".app";
}

/** Accepts only a bounded PNG data URL with a valid signature; anything else becomes `null`. */
export function filterIconDataUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ICON_DATA_URL_LENGTH) return null;
  const match = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/i.exec(trimmed);
  if (!match) return null;
  const payload = match[1]!;
  if (payload.length > MAX_ICON_DATA_URL_LENGTH) return null;
  let bytes: Buffer;
  try {
    bytes = Buffer.from(payload, "base64");
  } catch {
    return null;
  }
  if (bytes.length < PNG_SIGNATURE.length || bytes.length > MAX_ICON_BYTES) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return null;
  }
  return trimmed;
}

function sanitizeCandidates(raw: unknown): FileAppCandidate[] {
  if (!Array.isArray(raw)) return [];
  const candidates: FileAppCandidate[] = [];
  let defaultSeen = false;
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const id = typeof row.id === "string" ? row.id.trim() : "";
    const name = typeof row.name === "string" ? row.name.trim() : "";
    if (!id || !name) continue;
    const isDefault = row.isDefault === true && !defaultSeen;
    if (isDefault) defaultSeen = true;
    const item: FileAppCandidate = {
      id,
      name,
      iconDataUrl: filterIconDataUrl(row.iconDataUrl),
      isDefault,
    };
    if (typeof row.kind === "string") item.kind = row.kind;
    candidates.push(item);
  }
  return candidates;
}

export async function queryFileApps(filePath: string): Promise<FileAppCandidate[]> {
  const raw = await activeBackend().list(filePath);
  const kept = filterCandidatesForPurpose(filePath, sanitizeCandidates(raw));
  // The `kind` tag is only a server-side filter input, not part of the public API shape.
  return kept.map(({ kind: _kind, ...rest }) => rest);
}

export async function openFileWithApp(
  filePath: string,
  appId: string,
  confirmed?: boolean,
): Promise<FileAppOpenResult> {
  return activeBackend().open(filePath, appId, confirmed);
}

export async function chooseFileWithApp(filePath: string): Promise<FileAppOpenResult> {
  return activeBackend().choose(filePath);
}

/** Stop the long-lived native helper when the service shuts down. */
export function closeFileAppsHelper(): void {
  closeFileOpenHelper();
}

// Common extensions pre-queried in the background right after the service starts so the first
// click on "Open" finds cached icons and names in memory instead of a cold Shell enumeration.
const WARMUP_EXTENSIONS = [
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".json", ".md", ".txt", ".py", ".html", ".css",
  ".png", ".jpg", ".jpeg", ".svg", ".webp", ".gif",
  ".pdf", ".mp4", ".mp3", ".wav", ".zip", ".exe", ".cs", ".go", ".java", ".rs", ".yml", ".toml",
];

let warmupStarted = false;

/** Fire-and-forget background pre-warm of the helper binary and common file associations. */
export function warmupFileApps(): void {
  if ((process.platform !== "win32" && process.platform !== "darwin") || warmupStarted || testBackend) return;
  warmupStarted = true;
  if (process.platform === "darwin") {
    // Pre-fetch common macOS associations (no compilation involved; icons warm the cache).
    void (async () => {
      try {
        for (const ext of WARMUP_EXTENSIONS) {
          await queryFileApps(`/System/Library/CoreServices${ext}.nexon-warmup${ext}`);
        }
      } catch { /* best effort */ }
    })();
    return;
  }
  void (async () => {
    try {
      for (const ext of WARMUP_EXTENSIONS) {
        // One tiny virtual file name per extension is enough: association handlers and icons depend
        // only on the extension, never on file contents.
        await queryFileApps(`C:\\Windows\\${ext.slice(1)}.nexon-probe-file${ext}`);
      }
    } catch {
      // Warmup is best-effort; on-demand queries still work and return [] on failure.
    }
  })();
}
