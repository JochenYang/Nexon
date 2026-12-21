/**
 * Provider profiles and their credentials.
 *
 * Profiles live in `<home>/providers.json` and never carry a key: they only hold
 * a reference (`store:<id>` meaning THIS provider's own credential entry, or
 * `env:NAME`). Secrets live in `<home>/credentials.json`, written atomically
 * with mode 0600 inside a 0700 directory on POSIX, and with an explicit DACL on
 * Windows (inheritance removed; only the current account, SYSTEM and
 * Administrators). An over-permissive credentials file is refused on read.
 *
 * The functions that return a secret are `readKey`, `readSearchKey`, and
 * `readSearchEngineKeys`. Every other surface (list/get/export/describe, and
 * what `addSearchEngineKey` returns) is key-free by construction, and no error
 * message ever echoes a key.
 */

import { execFile, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { withFileLock } from "../session.js";
import { REASONING_EFFORTS, type ReasoningEffort } from "../types.js";

export type ProviderProtocol = "openai-chat" | "anthropic" | "openai-responses";

/** What a model can be said to take as input. Only images reach the model today; the rest is said about a model and not yet used. */
export const MODEL_INPUTS = ["text", "image", "file", "audio", "video"] as const;
export type ModelInput = (typeof MODEL_INPUTS)[number];

/** One model entry of a profile. Only `id` is required. */
export interface ProviderModel {
  id: string;
  /** Context window in tokens; a finite non-negative integer. */
  contextWindow?: number;
  /** Said the model takes images, before `inputs` existed; `inputs` wins when both are present. */
  vision?: boolean;
  /** Absent means enabled; `false` keeps the model out of default selection. */
  enabled?: boolean;
  /**
   * The reasoning levels the model has. Absent means unknown (every level may be
   * offered). An empty array means the model has none: no level is ever sent.
   */
  efforts?: ReasoningEffort[];
  /**
   * Said the model refuses being told not to reason. Only an explicit `false` means no request ever
   * asks it to stop: choosing "off" for such a model sends no reasoning field at all. Absent means
   * it may be asked.
   */
  reasoningOff?: boolean;
  /** What the model takes as input. Absent means it was not said. */
  inputs?: ModelInput[];
  /**
   * Output limit in tokens for this model, as this endpoint's own figure: the provider listed it,
   * or the person typed it. Absent means the Chat and Responses requests are sent without one and
   * the endpoint decides; the Anthropic wire, which requires the field, then uses the catalog's.
   */
  maxOutput?: number;
  /**
   * Let the provider run web search on its own side for this model. Absent or false keeps the
   * request unchanged; true adds the provider's server-side search tool.
   */
  nativeSearch?: boolean;
}

/** One provider profile. No secrets: `keyRef` names where the key lives. */
export interface ProviderProfile {
  /** Slug of the name plus a short random suffix; stable once created. */
  id: string;
  name: string;
  protocol: ProviderProtocol;
  apiBase: string;
  /** `store:<own id>` (this credentials file) or `env:NAME`. Absent = not configured. */
  keyRef?: string;
  models?: ProviderModel[];
  defaultModel?: string;
  pinned?: boolean;
  /** Absent means enabled; `false` keeps the profile out of default selection. */
  enabled?: boolean;
  createdAt: number;
  updatedAt: number;
}

/** What a caller may pass to {@link saveProvider}. Timestamps are managed here. */
export interface ProviderDraft {
  /** Present to update; absent to create (an id is generated from the name). */
  id?: string;
  name: string;
  protocol: ProviderProtocol;
  apiBase: string;
  keyRef?: string | null;
  models?: (string | ProviderModel)[] | null;
  defaultModel?: string | null;
  pinned?: boolean | null;
  enabled?: boolean | null;
  /**
   * Set to true to allow moving a keyed profile to a different host. Without it the save is
   * refused, so a stored or env-provided key is never sent to a new host by a silent edit.
   */
  confirmKeyRedirect?: boolean;
}

/** Key status for the UI: never contains the key itself. */
export interface KeyDescription {
  configured: boolean;
  source: "store" | "env" | "none";
  writable: boolean;
  /** First 4 + ellipsis + last 4 for keys of 20+ chars; shorter keys are fully masked. */
  masked?: string;
}

export interface ProvidersExport {
  version: number;
  providers: ProviderProfile[];
}

export interface CredentialEntry {
  key: string;
  createdAt: number;
}

/** One parsed `keyRef`. An unrecognised reference yields `null`. */
export type ParsedKeyRef =
  | { kind: "store"; id: string }
  | { kind: "env"; name: string };

const PROVIDERS_VERSION = 1;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Mask reveal threshold: shorter keys disclose no characters. */
const MASK_REVEAL_MIN = 20;
/** Fields that would smuggle a secret into an import payload. */
const SECRET_FIELDS = ["key", "apiKey", "api_key", "secret"] as const;
/** C0 controls and DEL are never valid in a key. */
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
/** Field bounds: readable failures instead of unexpected files. */
const MAX_NAME_CHARS = 200;
const MAX_MODELS = 500;
const MAX_MODEL_ID_CHARS = 200;
/** Upper bound for a model's output limit; far above any model's real ceiling. */
export const MAX_OUTPUT_TOKENS = 2_000_000;
const MAX_KEY_BYTES = 8192;
const MAX_API_BASE_CHARS = 2048;
const MAX_ENV_NAME_CHARS = 128;

const SYSTEM_SID = "S-1-5-18";
const ADMINISTRATORS_SID = "S-1-5-32-544";
/**
 * Rights that grant reading: ReadData, ReadEA, ReadAttributes, ReadPermissions,
 * GenericAll, plus WRITE_DAC/WRITE_OWNER (either can re-grant read) and
 * GENERIC_READ. Unsigned, because the high bit must not be lost to int32.
 */
const READ_RIGHTS_MASK = (
  0x1 | 0x8 | 0x80 | 0x20000 | 0x40000 | 0x80000 | 0x10000000 | 0x80000000
) >>> 0;
const READ_RIGHTS_BIG = BigInt(READ_RIGHTS_MASK);

function grantsRead(rights: number): boolean {
  if (!Number.isFinite(rights)) return false;
  const normalized = rights < 0 ? rights >>> 0 : Math.trunc(rights);
  return (BigInt(normalized) & READ_RIGHTS_BIG) !== 0n;
}

export function providersPath(home: string): string {
  return path.join(home, "providers.json");
}

export function credentialsPath(home: string): string {
  return path.join(home, "credentials.json");
}

/* -------------------------------------------------------------------------- */
/* keyRef                                                                      */
/* -------------------------------------------------------------------------- */

/** Parse a `keyRef`. Returns null for absent/blank/unrecognised references. */
export function parseKeyRef(ref: string | undefined | null): ParsedKeyRef | null {
  if (typeof ref !== "string") return null;
  const trimmed = ref.trim();
  if (trimmed === "") return null;
  if (trimmed.startsWith("store:")) {
    const id = trimmed.slice("store:".length);
    return PROVIDER_ID.test(id) ? { kind: "store", id } : null;
  }
  if (trimmed.startsWith("env:")) {
    const name = trimmed.slice("env:".length);
    return ENV_NAME.test(name) && name.length <= MAX_ENV_NAME_CHARS
      ? { kind: "env", name }
      : null;
  }
  return null;
}

/** Validate a keyRef that a caller is about to persist; blank means absent. */
function normalizeKeyRef(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") throw new Error("keyRef must be a string.");
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (parseKeyRef(trimmed) === null) {
    // The reference itself is not a secret, but quote nothing arbitrary: report
    // the accepted forms only, so a typo cannot echo a pasted key.
    throw new Error('Invalid keyRef: use "store:<id>" or "env:NAME".');
  }
  return trimmed;
}

/* -------------------------------------------------------------------------- */
/* generic helpers                                                             */
/* -------------------------------------------------------------------------- */

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function emptyEntryMap(): Record<string, CredentialEntry> {
  // Null prototype: an entry named `__proto__` stays an ordinary own key.
  return Object.create(null) as Record<string, CredentialEntry>;
}

/* -------------------------------------------------------------------------- */
/* POSIX ownership / mode                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Refuse to read a credentials file that other users can read. Exported so the
 * refusal can be tested on any platform; the filesystem check only runs on
 * POSIX, where these mode bits are real. The message names the path and the
 * required mode — never a key.
 */
export function assertCredentialsMode(file: string, mode: number): void {
  const permission = mode & 0o777;
  if ((permission & 0o077) !== 0) {
    const found = permission.toString(8).padStart(3, "0");
    throw new Error(
      `Refusing to read ${file}: credentials must be mode 0600 (found ${found}). ` +
        `Run: chmod 600 ${file}`,
    );
  }
}

function assertDirectoryShape(dir: string, stat: fs.Stats): void {
  if (stat.isSymbolicLink()) {
    throw new Error(
      `Refusing to use ${dir}: it is a symbolic link; the credentials directory must be a real directory.`,
    );
  }
  if (!stat.isDirectory()) {
    throw new Error(`Refusing to use ${dir}: it is not a directory.`);
  }
}

function assertPosixPrivateDirectory(dir: string, stat: fs.Stats): void {
  const permission = stat.mode & 0o777;
  if ((permission & 0o077) !== 0) {
    const found = permission.toString(8).padStart(3, "0");
    throw new Error(
      `Refusing to use ${dir}: it must be a private directory (mode 0700, found ${found}). ` +
        `Run: chmod 700 "${dir}"`,
    );
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid !== undefined && stat.uid !== uid) {
    throw new Error(
      `Refusing to use ${dir}: it is owned by uid ${stat.uid}, not the current user (uid ${uid}). ` +
        `Run: chown ${uid} "${dir}"`,
    );
  }
}

/**
 * Refuse a directory other accounts can read or write. On Windows the existing DACL check is
 * reused; on POSIX the mode must be 0700 and the owner must be the current user. The message
 * names the path and the command that fixes it. Always inspects fresh, so a caller can prove a
 * directory after it was changed.
 */
export function assertPrivateDirectory(dir: string): void {
  const stat = fs.lstatSync(dir);
  assertDirectoryShape(dir, stat);
  if (process.platform === "win32") {
    assertWindowsCredentialsAcl(dir);
    return;
  }
  assertPosixPrivateDirectory(dir, stat);
}

/**
 * Windows directories verified or secured by this process. The DACL inspection starts PowerShell
 * (seconds on a busy machine) and directory mtimes change on every entry written beside the
 * credential, so the proof is remembered per path rather than per directory stat.
 */
const windowsPrivateDirectories = new Set<string>();

function secureWindowsDirectory(dir: string): void {
  try {
    secureWindowsAcl(dir, { reset: true });
  } catch (err) {
    // Another process may have been tightening the same directory at the same time. Accept only
    // when the DACL now proves private; otherwise the original failure is the actionable one.
    try {
      assertWindowsCredentialsAcl(dir);
    } catch {
      throw err;
    }
  }
  windowsPrivateDirectories.add(dir);
}

/** The read path: on Windows a directory already proven this run is not inspected again. */
function assertPrivateDirectoryForRead(dir: string): void {
  const stat = fs.lstatSync(dir);
  assertDirectoryShape(dir, stat);
  if (process.platform === "win32") {
    if (windowsPrivateDirectories.has(dir)) return;
    assertWindowsCredentialsAcl(dir);
    windowsPrivateDirectories.add(dir);
    return;
  }
  assertPosixPrivateDirectory(dir, stat);
}

/**
 * Make sure a directory exists and is private before a credential file is written. A missing
 * directory is created 0700 (and with the explicit Windows DACL). On POSIX an existing directory
 * with group/other bits is refused with an actionable message; on Windows the existing ACL is
 * tightened with `icacls` before anything is written, and a failure to restrict it is fatal.
 */
export function preparePrivateDirectory(dir: string): void {
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  if (!stat) {
    fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    if (process.platform === "win32") {
      secureWindowsDirectory(dir);
    } else {
      try {
        fs.chmodSync(dir, DIR_MODE);
      } catch (err) {
        throw new Error(
          `Could not restrict ${dir} to mode 0700: ${err instanceof Error ? err.message : String(err)}. ` +
            `Run: chmod 700 "${dir}"`,
        );
      }
      assertPrivateDirectory(dir);
    }
    return;
  }

  assertDirectoryShape(dir, stat);
  if (process.platform === "win32") {
    if (windowsPrivateDirectories.has(dir)) return;
    // Inherited permissions on a temp or home folder can otherwise let another account replace
    // the credential file between writes, so the directory is tightened before the first write.
    secureWindowsDirectory(dir);
    return;
  }
  assertPrivateDirectory(dir);
}

/** Run `fn` under the cross-process lock next to `file`, after making its directory private. */
export function withPrivateFileLock<T>(file: string, fn: () => T): T {
  preparePrivateDirectory(path.dirname(file));
  return withFileLock(file, fn);
}

/** The file-side half of the permission checks, shared by the credential reader. */
function assertCredentialsFile(file: string, stat: fs.Stats): void {
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to read ${file}: it is a symbolic link; credentials must be a regular file.`);
  }
  if (!stat.isFile()) throw new Error(`Refusing to read ${file}: it is not a regular file.`);

  if (process.platform === "win32") {
    const signature = statSignature(stat);
    if (aclVerified.get(file) !== signature) {
      const refusal = aclRefused.get(file);
      if (refusal?.signature === signature) throw refusal.error;
      assertWindowsCredentialsAcl(file);
      aclVerified.set(file, signature);
    }
    return;
  }

  assertCredentialsMode(file, stat.mode);
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid !== undefined && stat.uid !== uid) {
    throw new Error(
      `Refusing to read ${file}: it is owned by uid ${stat.uid}, not the current user (uid ${uid}). ` +
        `Run: chown ${uid} ${file}`,
    );
  }
}

/* -------------------------------------------------------------------------- */
/* Windows ACLs                                                                */
/* -------------------------------------------------------------------------- */

function systemPath(...parts: string[]): string {
  const root = process.env.SystemRoot ?? "C:\\Windows";
  const candidate = path.join(root, "System32", ...parts);
  return fs.existsSync(candidate) ? candidate : parts[parts.length - 1];
}

function psQuote(value: string): string {
  return "'" + value.replace(/'/g, "''") + "'";
}

let cachedUserSid: string | undefined;

/** Windows PowerShell, wherever it is on this machine. */
function windowsPowerShell(): string {
  return systemPath("WindowsPowerShell", "v1.0", "powershell.exe");
}

/**
 * Windows PowerShell started with the one module path that can be trusted: its own. Started with
 * the module path of PowerShell 7 in its environment, as it is when the app was launched from that
 * shell, it finds that shell's copy of a module first and cannot load it, so `Get-Acl` fails.
 * Started without the variable it would also look in the person's own documents folder, where
 * anything could stand in for a command the permission check relies on. Whatever spelling of the
 * variable the environment already holds is replaced.
 */
function windowsPowerShellOptions(timeout: number): { encoding: "utf8"; windowsHide: true; env: NodeJS.ProcessEnv; timeout: number } {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (name.toLowerCase() !== "psmodulepath") env[name] = value;
  }
  env.PSModulePath = systemPath("WindowsPowerShell", "v1.0", "Modules");
  return { encoding: "utf8", windowsHide: true, env, timeout };
}

/**
 * The arguments for one command. Its output is asked for in UTF-8 first, so that an error the shell
 * reports on the way is readable whatever encoding the console uses.
 */
function windowsPowerShellArgs(command: string): string[] {
  return [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}; ${command}`,
  ];
}

/** The current account's SID. Uses the SID, never a localized account name. */
function currentWindowsUserSid(): string {
  if (cachedUserSid !== undefined) return cachedUserSid;

  const whoami = spawnSync(systemPath("whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  });
  const fromWhoami =
    !whoami.error && whoami.status === 0 ? /S-1-\d+(?:-\d+)+/.exec(whoami.stdout ?? "") : null;
  if (fromWhoami) {
    cachedUserSid = fromWhoami[0];
    return cachedUserSid;
  }

  const powershell = spawnSync(windowsPowerShell(), windowsPowerShellArgs(
    "[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
  ), windowsPowerShellOptions(20_000));
  const fromPwsh =
    !powershell.error && powershell.status === 0
      ? /S-1-\d+(?:-\d+)+/.exec(powershell.stdout ?? "")
      : null;
  if (!fromPwsh) {
    throw new Error("Could not determine the current Windows user SID; refusing to touch credentials.");
  }
  cachedUserSid = fromPwsh[0];
  return cachedUserSid;
}

/** Restrict one file/directory to the current account, SYSTEM and Administrators. */
function secureWindowsAcl(target: string, opts: { reset?: boolean } = {}): void {
  const sid = currentWindowsUserSid();
  if (opts.reset === true) {
    // Drop any explicit ACEs first (e.g. a directory that was loosened by hand) so only the
    // three allowed principals remain after the grant below.
    const reset = spawnSync(systemPath("icacls.exe"), [target, "/reset"], {
      encoding: "utf8", windowsHide: true, timeout: 20_000,
    });
    if (reset.error || reset.status !== 0) {
      const detail = (reset.error?.message ?? reset.stderr ?? "").trim().slice(0, 200);
      throw new Error(
        `Could not restrict ${target} to the current user, SYSTEM and Administrators` +
          (detail === "" ? "." : `: ${detail}`),
      );
    }
  }
  let isDirectory = false;
  try { isDirectory = fs.statSync(target).isDirectory(); } catch { /* handled by icacls */ }
  // Directory ACEs need inheritance flags or files created inside would get no ACEs at all.
  const grant = isDirectory ? "(OI)(CI)(F)" : "(F)";
  const result = spawnSync(
    systemPath("icacls.exe"),
    [
      target,
      "/inheritance:r",
      "/grant:r",
      `*${sid}:${grant}`,
      `*${SYSTEM_SID}:${grant}`,
      `*${ADMINISTRATORS_SID}:${grant}`,
    ],
    { encoding: "utf8", windowsHide: true, timeout: 20_000 },
  );
  if (result.error || result.status !== 0) {
    const detail = (result.error?.message ?? result.stderr ?? "").trim().slice(0, 200);
    throw new Error(
      `Could not restrict ${target} to the current user, SYSTEM and Administrators` +
        (detail === "" ? "." : `: ${detail}`),
    );
  }
}

/**
 * Restrict a file to the current account. POSIX applies `mode`; Windows applies the same explicit
 * DACL the credentials store uses, because a POSIX mode is ignored on NTFS.
 */
export function restrictFileToCurrentUser(file: string, mode = FILE_MODE): void {
  if (process.platform === "win32") {
    secureWindowsAcl(file);
    return;
  }
  fs.chmodSync(file, mode);
}

const aclVerified = new Map<string, string>();
function statSignature(stat: fs.Stats): string {
  // Any DACL change on NTFS updates the change time, so this invalidates the
  // cached verification when an ACE is added or removed externally.
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

/** A file that was looked at and found open to another account. Marked so that it alone is remembered. */
function insecureAclError(file: string, userSid: string): Error {
  return Object.assign(
    new Error(
      `Refusing to read ${file}: it grants read access to principals other than this account, `
        + `SYSTEM or Administrators. Restrict it with: `
        + `icacls "${file}" /inheritance:r /grant:r "*${userSid}:(F)" `
        + `"*${SYSTEM_SID}:(F)" "*${ADMINISTRATORS_SID}:(F)"`,
    ),
    { kind: "insecure-acl" as const },
  );
}

function unverifiableAclError(file: string, detail: string): Error {
  return new Error(
    `Refusing to read ${file}: could not verify its Windows permissions` +
      (detail === "" ? "" : ` (${detail})`) +
      ". It must be readable only by this account, SYSTEM and Administrators.",
  );
}

/**
 * Why an inspection answered nothing usable: it was stopped for running out of time (reported by
 * its signal, not by a code), could not start, exited without an answer and said why, or printed
 * nothing. What the shell said is passed on in its first line, the one a person can read; the
 * lines after it only say where in the script it happened and how the shell classifies it. The
 * command it was asked to run is not passed on, since it is long and says nothing to act on. The
 * shell's output names the file at most, never what it holds.
 */
function inspectionFailure(
  error: { code?: unknown; message: string; killed?: boolean; signal?: string | null } | undefined,
  status: number | null,
  stderr: string,
): string {
  let said = "";
  for (const raw of stderr.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || /^[+|~]/.test(line) || /^(at |in |categoryinfo|fullyqualifiederrorid)/i.test(line)) continue;
    said = line.replace(/\s+/g, " ").slice(0, 200);
    break;
  }
  if (error) {
    if (error.killed || error.signal) return "it did not finish in time";
    if (said !== "") return `the inspection failed: ${said}`;
    if (typeof error.code === "string" && error.code !== "") return error.code;
    return "the inspection could not run";
  }
  if (status !== 0) {
    return said === "" ? `the inspection exited with status ${status}` : `the inspection exited with status ${status}: ${said}`;
  }
  return "the inspection printed nothing";
}

/** The PowerShell that lists a file's ACEs as `sid|type|rights`, one per line. */
function aclInspectionScript(file: string): string {
  return [
    "$ErrorActionPreference = 'Stop';",
    `$acl = Get-Acl -LiteralPath ${psQuote(file)};`,
    "$acl.Access | ForEach-Object {",
    "$sid = $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value;",
    "Write-Output ($sid + '|' + [int]$_.AccessControlType + '|' + [int]$_.FileSystemRights)",
    "}",
  ].join(" ");
}

/**
 * Refuse an inspection that shows a principal other than the current user, SYSTEM or Administrators
 * with read access. Deny ACEs do not grant anything. An inspection that listed nothing proves
 * nothing either, and says so with what it did print.
 */
function refuseInsecureAcl(file: string, userSid: string, stdout: string): void {
  let seen = 0;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") continue;
    const [sid, type, rightsText] = line.split("|");
    if (sid === undefined || type === undefined || rightsText === undefined) continue;
    seen++;
    if (type !== "0") continue; // 0 = Allow; a Deny ACE never grants.
    if (sid === userSid || sid === SYSTEM_SID || sid === ADMINISTRATORS_SID) continue;
    const rights = Number(rightsText);
    if (!Number.isFinite(rights)) continue;
    if (grantsRead(rights)) throw insecureAclError(file, userSid);
  }
  if (seen === 0) {
    const printed = stdout.replace(/\s+/g, " ").trim().slice(0, 200);
    throw unverifiableAclError(file, printed === "" ? "the inspection printed nothing" : `the inspection printed: ${printed}`);
  }
}

/**
 * Inspect the DACL and refuse the file when another account can read it. This holds the event loop
 * for as long as the inspection takes — about a second on an idle machine, far longer while the
 * desktop is starting — so a request that reads credentials waits for `ensureCredentialsReadable`
 * first, and finds the answer remembered here.
 */
function assertWindowsCredentialsAcl(file: string): void {
  const userSid = currentWindowsUserSid();
  const result = spawnSync(
    windowsPowerShell(),
    windowsPowerShellArgs(aclInspectionScript(file)),
    windowsPowerShellOptions(20_000),
  );
  if (result.error || result.status !== 0) {
    throw unverifiableAclError(file, inspectionFailure(result.error, result.status, result.stderr ?? ""));
  }
  refuseInsecureAcl(file, userSid, result.stdout ?? "");
}

const ensuring = new Map<string, Promise<void>>();
/**
 * The refusal a waiting check gave for one version of the file, by file. The read that follows
 * reports it at once, instead of starting an inspection of its own and waiting through its
 * timeout a second time.
 */
const aclRefused = new Map<string, { signature: string; error: Error }>();
/** How many times an inspection that ran out of time is tried again before its failure stands. */
const INSPECTION_ATTEMPTS = 3;

/**
 * One inspection. An answer that the file itself is open to another account is marked as such,
 * so that it is never tried again; anything else is the inspection failing, not a verdict.
 */
function inspectOnce(file: string, signature: string, budgetMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let userSid: string;
    try {
      userSid = currentWindowsUserSid();
    } catch (error) {
      reject(error);
      return;
    }
    execFile(
      windowsPowerShell(),
      windowsPowerShellArgs(aclInspectionScript(file)),
      windowsPowerShellOptions(budgetMs),
      (error, stdout, stderr) => {
        if (error) {
          // Not remembered as a refusal of the file: the inspection itself failed — most often by
          // running out of time on a busy machine — and the next read inspects the file again.
          reject(unverifiableAclError(file, inspectionFailure(error ?? undefined, null, stderr ?? "")));
          return;
        }
        try {
          refuseInsecureAcl(file, userSid, stdout ?? "");
        } catch (refused) {
          // Only a file that was looked at and found open to another account is refused from now
          // on, for as long as it stays as it is. An answer that could not be read is not that.
          if ((refused as { kind?: unknown } | null)?.kind === "insecure-acl") {
            aclRefused.set(file, { signature, error: refused as Error });
          }
          reject(refused);
          return;
        }
        // A file that changed while it was inspected was not proven for what it holds now; the
        // next read inspects that version instead.
        try {
          const after = statSignature(fs.lstatSync(file));
          if (after === signature) aclVerified.set(file, after);
        } catch {
          // It is gone; nothing to remember.
        }
        resolve();
      },
    );
  });
}

/**
 * An inspection that is tried again when it fails without reaching a verdict. Starting the app
 * loads the machine, and the shell that lists a file's permissions is slow to come up, or fails
 * to start, exactly then; the next attempt usually finds it free. A verdict about the file stands
 * at once.
 */
async function inspectWithPatience(file: string, signature: string, budgetMs: number): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await inspectOnce(file, signature, budgetMs);
    } catch (error) {
      const verdict = (error as { kind?: unknown } | null)?.kind === "insecure-acl";
      if (verdict || attempt >= INSPECTION_ATTEMPTS) throw error;
    }
  }
}

/**
 * Verify the credentials file's permissions without holding the event loop, so that the first read
 * after a start does not depend on how busy the machine is at that moment. Concurrent callers share
 * one inspection; the reads that follow find its answer remembered for that version of the file.
 * An inspection that fails, or does not finish within `budgetMs`, is refused with the reason.
 */
export function ensureCredentialsReadable(home: string, budgetMs = 30_000): Promise<void> {
  if (process.platform !== "win32") return Promise.resolve();
  const file = credentialsPath(home);
  let signature: string;
  try {
    const stat = fs.lstatSync(file);
    // Gone, or not a regular file: `readCredentials` reports that in its own words.
    if (!stat.isFile()) return Promise.resolve();
    signature = statSignature(stat);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return Promise.resolve();
    throw error;
  }
  if (aclVerified.get(file) === signature) return Promise.resolve();

  const running = ensuring.get(file);
  if (running) return running;
  const inspection = inspectWithPatience(file, signature, budgetMs).finally(() => {
    ensuring.delete(file);
  });
  ensuring.set(file, inspection);
  return inspection;
}

/**
 * Refuse a file that other accounts can read. Used before reusing a file that carries a secret
 * (the web service token): on Windows the DACL is inspected, on POSIX the mode bits.
 */
export function assertFileRestricted(file: string): void {
  if (process.platform === "win32") {
    assertWindowsCredentialsAcl(file);
    return;
  }
  const mode = fs.statSync(file).mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new Error(
      `Refusing to read ${file}: it is readable by other accounts. ` +
        `Restrict it with: chmod 600 "${file}"`,
    );
  }
}

/**
 * Whether `file` is restricted, answered within `budgetMs` — or `false` when the inspection did
 * not finish in time. The desktop's startup handshake asks this before reusing a record: the
 * inspection starts PowerShell (about a second on an idle machine, far longer on a loaded one), and
 * a caller with a deadline must never wait on it. An inspection that proves out is remembered for
 * that file version, so the handshake pays for it at most once.
 */
export function fileRestrictedWithin(file: string, budgetMs: number): Promise<boolean> {
  if (process.platform !== "win32") {
    try {
      assertFileRestricted(file);
    } catch {
      return Promise.resolve(false);
    }
    return Promise.resolve(true);
  }
  let before: string;
  try {
    before = statSignature(fs.statSync(file));
  } catch {
    return Promise.resolve(false);
  }
  if (aclVerified.get(file) === before) return Promise.resolve(true);
  // The account's SID is looked up first, outside the budget: it is a short native command, and a
  // synchronous call made after the timer was armed would hold its callback back.
  let userSid: string;
  try {
    userSid = currentWindowsUserSid();
  } catch {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let inspection: ReturnType<typeof execFile> | null = null;
    const answer = (proven: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(proven);
    };
    // The budget is a hard limit: when it runs out the inspection is stopped, so that it cannot
    // compete with the daemon being started for a loaded machine's CPU.
    const timer = setTimeout(() => {
      inspection?.kill();
      answer(false);
    }, budgetMs);
    const onInspected = (error: unknown, stdout: string) => {
      if (error) return answer(false);
      try {
        refuseInsecureAcl(file, userSid, stdout ?? "");
      } catch {
        return answer(false);
      }
      // A file that changed while it was inspected was not proven for what it holds now.
      let unchanged = false;
      try {
        const after = statSignature(fs.statSync(file));
        unchanged = after === before;
        if (unchanged) aclVerified.set(file, after);
      } catch {
        // It is gone; nothing to remember.
      }
      answer(unchanged);
    };
    try {
      inspection = execFile(
        windowsPowerShell(),
        windowsPowerShellArgs(aclInspectionScript(file)),
        windowsPowerShellOptions(20_000),
        onInspected,
      );
    } catch {
      // An inspection that cannot start leaves the file unproven; the caller's handshake goes on.
      answer(false);
    }
  });
}

/* -------------------------------------------------------------------------- */
/* atomic file writes                                                          */
/* -------------------------------------------------------------------------- */

const WINDOWS_RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100, 200] as const;
const lockSleepCell = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  if (ms > 0) Atomics.wait(lockSleepCell, 0, 0, ms);
}

function syncDirectory(dir: string): void {
  if (process.platform === "win32") return;
  let fd: number;
  try {
    fd = fs.openSync(dir, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export interface RenameRetryOptions {
  platform?: NodeJS.Platform;
  delaysMs?: readonly number[];
  sleep?: (ms: number) => void;
}

/**
 * Rename with bounded backoff on Windows, where antivirus and indexers briefly hold a freshly
 * written file and the rename fails with EPERM/EACCES/EBUSY. Exported so the retry policy can be
 * exercised on every platform by injecting `platform` and `sleep`.
 */
export function renameWithRetry(from: string, to: string, opts: RenameRetryOptions = {}): void {
  const platform = opts.platform ?? process.platform;
  const delays = opts.delaysMs ?? WINDOWS_RENAME_RETRY_DELAYS_MS;
  const sleep = opts.sleep ?? sleepSync;
  if (platform !== "win32") {
    fs.renameSync(from, to);
    return;
  }
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const retryable = code === "EPERM" || code === "EACCES" || code === "EBUSY";
      if (!retryable || attempt >= delays.length) throw err;
      sleep(delays[attempt]);
    }
  }
}

export interface AtomicWriteJsonOptions {
  secureWindows?: boolean;
  /** Require/repair a private (0700 / explicit ACL) directory before writing. */
  privateDirectory?: boolean;
}

/**
 * Write JSON atomically. On Windows a credentials temp file is created EMPTY,
 * restricted with its final DACL, and only then written, so plaintext never
 * exists under an inherited ACL; on POSIX the mode is applied by `open`.
 * Either way the temp file is fsynced and renamed over the target, so a reader
 * never observes a partial file and never a credentials file without its
 * final permissions. The target is never opened or truncated.
 */
export function atomicWriteJson(
  file: string,
  value: unknown,
  mode: number,
  opts: AtomicWriteJsonOptions = {},
): void {
  const dir = path.dirname(file);
  if (opts.privateDirectory === true) {
    preparePrivateDirectory(dir);
  } else if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    if (process.platform === "win32") {
      secureWindowsAcl(dir);
    } else {
      try {
        fs.chmodSync(dir, DIR_MODE);
      } catch {
        // Best effort for non-credential callers: the write itself must still succeed.
      }
    }
  }

  const text = JSON.stringify(value, null, 1) + "\n";
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    // "wx" (fail if it exists) keeps a stale/symlinked temp path from being reused.
    const fd = fs.openSync(tmp, "wx", mode);
    try {
      if (process.platform === "win32" && opts.secureWindows === true) {
        // Empty at this point: no secret has been written under the inherited ACL.
        secureWindowsAcl(tmp);
      }
      fs.writeFileSync(fd, text, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (process.platform !== "win32") fs.chmodSync(tmp, mode);
    renameWithRetry(tmp, file);
    syncDirectory(dir);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // The temp file was never created or already renamed.
    }
    throw err;
  }

  if (opts.secureWindows === true && process.platform === "win32") {
    try {
      aclVerified.set(file, statSignature(fs.statSync(file)));
    } catch {
      // If the stat fails, the next read re-verifies from scratch.
    }
  }
}

type JsonRead =
  | { ok: true; value: unknown }
  | { ok: false; missing: boolean };

function readJson(file: string): JsonRead {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: false, missing: true };
    throw err;
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, missing: false };
  }
}

/* -------------------------------------------------------------------------- */
/* profiles                                                                    */
/* -------------------------------------------------------------------------- */

function protocolOf(value: unknown): ProviderProtocol | undefined {
  return value === "openai-chat" || value === "anthropic" || value === "openai-responses"
    ? value
    : undefined;
}

/** Parse an absolute http(s) URL, whatever its userinfo. */
function parseHttpUrl(value: unknown): URL | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  try {
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A usable apiBase: absolute http(s) and WITHOUT userinfo. Embedded credentials
 * would be copied into providers.json and every export.
 */
function apiBaseOf(value: unknown): string | undefined {
  const url = parseHttpUrl(value);
  if (!url) return undefined;
  if (url.username !== "" || url.password !== "") return undefined;
  const trimmed = (value as string).trim();
  return trimmed.length <= MAX_API_BASE_CHARS ? trimmed : undefined;
}

/**
 * One model entry. A plain string is the legacy form and carries no attributes.
 * Unknown fields are dropped rather than persisted.
 */
function normalizeModel(raw: unknown): ProviderModel {
  if (typeof raw === "string") {
    const id = raw.trim();
    if (id === "") throw new Error("models must be an array of non-empty strings or model objects.");
    if (id.length > MAX_MODEL_ID_CHARS) {
      throw new Error(`Each model id must be at most ${MAX_MODEL_ID_CHARS} characters.`);
    }
    return { id };
  }
  const row = asRecord(raw);
  if (!row) throw new Error("Each model must be a string or an object with a non-empty id.");
  const id = typeof row.id === "string" ? row.id.trim() : "";
  if (id === "") throw new Error("Each model object needs a non-empty string id.");
  if (id.length > MAX_MODEL_ID_CHARS) {
    throw new Error(`Each model id must be at most ${MAX_MODEL_ID_CHARS} characters.`);
  }
  const model: ProviderModel = { id };
  if (row.contextWindow !== undefined && row.contextWindow !== null) {
    const window = row.contextWindow;
    if (typeof window !== "number" || !Number.isInteger(window) || window < 0) {
      throw new Error("contextWindow must be a finite non-negative integer.");
    }
    model.contextWindow = window;
  }
  if (row.vision !== undefined && row.vision !== null) {
    if (typeof row.vision !== "boolean") throw new Error("vision must be a boolean.");
    model.vision = row.vision;
  }
  if (row.efforts !== undefined && row.efforts !== null) {
    if (!Array.isArray(row.efforts) || row.efforts.some((level) => !(REASONING_EFFORTS as readonly unknown[]).includes(level))) {
      throw new Error(`efforts must be a list of reasoning levels: ${REASONING_EFFORTS.join(", ")}.`);
    }
    model.efforts = [...new Set(row.efforts as ReasoningEffort[])];
  }
  if (row.inputs !== undefined && row.inputs !== null) {
    if (!Array.isArray(row.inputs) || row.inputs.some((kind) => !(MODEL_INPUTS as readonly string[]).includes(kind))) {
      throw new Error(`inputs must be a list of input types: ${MODEL_INPUTS.join(", ")}.`);
    }
    model.inputs = [...new Set(row.inputs as ModelInput[])];
  }
  if (row.maxOutput !== undefined && row.maxOutput !== null) {
    const limit = row.maxOutput;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_OUTPUT_TOKENS) {
      throw new Error(`maxOutput must be an integer from 1 to ${MAX_OUTPUT_TOKENS}.`);
    }
    model.maxOutput = limit;
  }
  if (row.enabled !== undefined && row.enabled !== null) {
    if (typeof row.enabled !== "boolean") throw new Error("enabled must be a boolean.");
    model.enabled = row.enabled;
  }
  if (row.nativeSearch !== undefined && row.nativeSearch !== null) {
    if (typeof row.nativeSearch !== "boolean") throw new Error("nativeSearch must be a boolean.");
    model.nativeSearch = row.nativeSearch;
  }
  if (row.reasoningOff !== undefined && row.reasoningOff !== null) {
    if (typeof row.reasoningOff !== "boolean") throw new Error("reasoningOff must be a boolean.");
    if (row.reasoningOff === false) model.reasoningOff = false;
  }
  return model;
}

function modelsOf(value: unknown): ProviderModel[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error("models must be an array of model ids or objects.");
  if (value.length > MAX_MODELS) {
    throw new Error(`models must contain at most ${MAX_MODELS} entries.`);
  }
  const out: ProviderModel[] = [];
  const seen = new Set<string>();
  // Duplicate ids keep the FIRST entry: attributes are never merged across a
  // duplicate, so the stored list is deterministic.
  for (const item of value) {
    const model = normalizeModel(item);
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    out.push(model);
  }
  return out;
}

function defaultModelOf(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error("defaultModel must be a string.");
  const trimmed = value.trim();
  if (trimmed.length > MAX_MODEL_ID_CHARS) {
    throw new Error(`defaultModel must be at most ${MAX_MODEL_ID_CHARS} characters.`);
  }
  return trimmed === "" ? undefined : trimmed;
}

/** Strict-ish read of one stored row. One malformed row is skipped, not fatal. */
function parseStoredProvider(raw: unknown): ProviderProfile | undefined {
  const row = asRecord(raw);
  if (!row) return undefined;

  const id = typeof row.id === "string" ? row.id.trim() : "";
  if (!PROVIDER_ID.test(id)) return undefined;
  const name = typeof row.name === "string" ? row.name.trim() : "";
  if (name === "" || name.length > MAX_NAME_CHARS) return undefined;
  const protocol = protocolOf(row.protocol);
  if (!protocol) return undefined;
  const apiBase = apiBaseOf(row.apiBase);
  if (!apiBase) return undefined;

  let keyRef: string | undefined;
  if (row.keyRef !== undefined && row.keyRef !== null) {
    const parsed = parseKeyRef(typeof row.keyRef === "string" ? row.keyRef : undefined);
    if (!parsed) return undefined;
    // `store:<id>` is this provider's own entry; a foreign id is not a usable
    // reference and is dropped rather than carried forward.
    if (!(parsed.kind === "store" && parsed.id !== id)) keyRef = (row.keyRef as string).trim();
  }

  let models: ProviderModel[] | undefined;
  try {
    models = modelsOf(row.models);
  } catch {
    models = undefined; // A bad model list does not invalidate the whole row.
  }
  let defaultModel: string | undefined;
  try {
    defaultModel = defaultModelOf(row.defaultModel);
  } catch {
    defaultModel = undefined;
  }

  const createdAt = finite(row.createdAt) ?? 0;
  const updatedAt = finite(row.updatedAt) ?? createdAt;
  const profile: ProviderProfile = { id, name, protocol, apiBase, createdAt, updatedAt };
  if (keyRef !== undefined) profile.keyRef = keyRef;
  if (models !== undefined) profile.models = models;
  if (defaultModel !== undefined) profile.defaultModel = defaultModel;
  if (typeof row.pinned === "boolean") profile.pinned = row.pinned;
  if (typeof row.enabled === "boolean") profile.enabled = row.enabled;
  return profile;
}

/**
 * All readable profiles, in stored order. Malformed rows are skipped. A file
 * that exists but does not parse, or whose root is neither an array nor
 * `{ providers: [...] }`, is an error: silently treating it as empty would let
 * the next write erase every profile.
 */
function readProviders(home: string): { rows: ProviderProfile[]; unreadable: string[] } {
  const read = readJson(providersPath(home));
  if (!read.ok) {
    if (read.missing) return { rows: [], unreadable: [] };
    throw new Error(`Providers file is not valid JSON: ${providersPath(home)}`);
  }
  const record = asRecord(read.value);
  let rows: unknown[];
  if (Array.isArray(read.value)) {
    rows = read.value;
  } else if (record && Array.isArray(record.providers)) {
    rows = record.providers as unknown[];
  } else {
    throw new Error(`Providers file has an unexpected shape: ${providersPath(home)}`);
  }
  const out: ProviderProfile[] = [];
  const unreadable: string[] = [];
  for (const [index, row] of rows.entries()) {
    const profile = parseStoredProvider(row);
    if (profile) {
      out.push(profile);
      continue;
    }
    // Any row that does not parse is remembered, named or not: dropping it silently would leave
    // nothing to use, and the request path would then fall back to the default gateway with its
    // environment key. A row with no id gets a stable placeholder instead of disappearing.
    const named = asRecord(row);
    const id = named && typeof named.id === "string" ? named.id.trim() : "";
    unreadable.push(id || `row#${index}`);
  }
  return { rows: out, unreadable };
}

function loadProviders(home: string): ProviderProfile[] {
  return readProviders(home).rows;
}

/** Ids the file holds that could not be parsed. */
export function unreadableProviderIds(home: string): string[] {
  return readProviders(home).unreadable;
}

function writeProviders(home: string, rows: ProviderProfile[]): void {
  atomicWriteJson(providersPath(home), { version: PROVIDERS_VERSION, providers: rows }, FILE_MODE, {
    privateDirectory: true,
  });
}

/** Copy only the public fields, so an accidental extra property never escapes. */
function publicProfile(profile: ProviderProfile): ProviderProfile {
  const out: ProviderProfile = {
    id: profile.id,
    name: profile.name,
    protocol: profile.protocol,
    apiBase: profile.apiBase,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
  };
  if (profile.keyRef !== undefined) out.keyRef = profile.keyRef;
  if (profile.models !== undefined) out.models = profile.models.map((model) => ({ ...model }));
  if (profile.defaultModel !== undefined) out.defaultModel = profile.defaultModel;
  if (profile.pinned !== undefined) out.pinned = profile.pinned;
  if (profile.enabled !== undefined) out.enabled = profile.enabled;
  return out;
}

export function listProviders(home: string): ProviderProfile[] {
  return loadProviders(home);
}

export function getProvider(home: string, id: string): ProviderProfile | null {
  return loadProviders(home).find((row) => row.id === id) ?? null;
}

/** A profile's entry for one of its models; undefined for a model it does not list. */
export function modelEntry(home: string, providerId: string, model: string): ProviderModel | undefined {
  return getProvider(home, providerId)?.models?.find((row) => row.id === model);
}

/**
 * What a model takes as input, when that was said for it: `inputs` when it has one, else images
 * when it was marked as seeing them. A model that says nothing about it is not refused anything.
 */
export function modelInputs(entry: ProviderModel | undefined): ModelInput[] | undefined {
  if (entry?.inputs) return entry.inputs;
  return entry?.vision ? ["text", "image"] : undefined;
}

function slugOf(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "provider"
  );
}

function uniqueId(name: string, rows: ProviderProfile[]): string {
  const base = slugOf(name);
  const taken = new Set(rows.map((row) => row.id));
  for (let attempt = 0; attempt < 10; attempt++) {
    const id = `${base}-${crypto.randomBytes(3).toString("hex")}`;
    if (!taken.has(id)) return id;
  }
  return `${base}-${Date.now().toString(36)}`;
}

/**
 * Create or update a provider profile and bump `updatedAt`.
 *
 * An existing `id` updates in place (createdAt preserved). A missing id creates
 * one from the name plus a random suffix. Optional fields are replaced by the
 * draft's value: passing the object read from {@link listProviders} keeps them,
 * omitting one clears it — except `defaultModel`, where omitting the field keeps
 * the saved choice and `null` (or an empty string) clears it.
 */
export function saveProvider(home: string, draft: ProviderDraft): ProviderProfile {
  const input = asRecord(draft);
  if (!input) throw new Error("A provider profile is required.");

  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name === "") throw new Error("Provider name is required.");
  if (name.length > MAX_NAME_CHARS) {
    throw new Error(`Provider name must be at most ${MAX_NAME_CHARS} characters.`);
  }
  const protocol = protocolOf(input.protocol);
  if (!protocol) {
    throw new Error('protocol must be "openai-chat", "anthropic" or "openai-responses".');
  }

  const parsedBase = parseHttpUrl(input.apiBase);
  if (!parsedBase) throw new Error("apiBase must be an absolute http(s) URL.");
  if (parsedBase.username !== "" || parsedBase.password !== "") {
    throw new Error("apiBase must not contain a username or password.");
  }
  const apiBase = (input.apiBase as string).trim();
  if (apiBase.length > MAX_API_BASE_CHARS) {
    throw new Error(`apiBase must be at most ${MAX_API_BASE_CHARS} characters.`);
  }

  const keyRef = normalizeKeyRef(input.keyRef);
  let models: ProviderModel[] | undefined;
  try {
    models = modelsOf(input.models);
  } catch (err) {
    throw err instanceof Error ? err : new Error("models must be an array of model ids or objects.");
  }
  // Three states: a string sets the default, `null` clears it, and omitting the field keeps the
  // saved choice (an update that only renames a provider must not drop its default model).
  let defaultModel: string | undefined;
  let defaultModelSet = false;
  if (input.defaultModel === null) {
    defaultModelSet = true;
  } else if (input.defaultModel !== undefined) {
    defaultModel = defaultModelOf(input.defaultModel);
    defaultModelSet = true;
  }
  const pinned = typeof input.pinned === "boolean" ? input.pinned : undefined;
  if (input.enabled !== undefined && input.enabled !== null && typeof input.enabled !== "boolean") {
    throw new Error("enabled must be a boolean.");
  }
  const enabled = typeof input.enabled === "boolean" ? input.enabled : undefined;

  const requestedId =
    input.id === undefined || input.id === null ? undefined : String(input.id).trim();
  if (requestedId !== undefined && !PROVIDER_ID.test(requestedId)) {
    throw new Error("Invalid provider id.");
  }

  return withPrivateFileLock(providersPath(home), () => {
    const rows = loadProviders(home);
    const current = requestedId === undefined ? undefined : rows.find((row) => row.id === requestedId);
    const now = Date.now();
    const id = current ? current.id : requestedId ?? uniqueId(name, rows);

  const ref = keyRef === undefined ? null : parseKeyRef(keyRef);
  if (ref?.kind === "store" && ref.id !== id) {
    throw new Error(
      `keyRef "store:<id>" must name this provider (expected "store:${id}").`,
    );
  }

  // The confirmation covers every key the resulting profile could read, and an origin change
  // includes a scheme change: `URL.host` alone would let https become http without a word, and the
  // key would then travel in plain text.
  const currentRef = current?.keyRef === undefined ? null : parseKeyRef(current.keyRef);
  const draftReadsEnv = ref?.kind === "env";
  const currentReadsEnv = currentRef?.kind === "env";
  const hasKeySource = draftReadsEnv || currentReadsEnv || hasStoredCredential(home, id);
  const origin = parsedBase.origin.toLowerCase();
  const before = current === undefined ? null : new URL(current.apiBase).origin.toLowerCase();
  // A profile being created has no previous origin, so its endpoint always counts as changed.
  const originChanged = before === null || before !== origin;
  if (hasKeySource && originChanged && input.confirmKeyRedirect !== true) {
    const host = parsedBase.host;
    const plainText = parsedBase.protocol === "http:" ? " in plain text" : "";
    // The message names origins, never the stored addresses: an address may carry a query string.
    const change = before === null
      ? `its key is sent to ${origin}`
      : `changing the endpoint from ${before} to ${origin} sends that key there`;
    throw Object.assign(
      new Error(
        `Provider "${id}" has a key; ${change}${plainText}. Confirm the change to proceed.`,
      ),
      { code: "key-redirect" as const, host },
    );
  }

  if (!current && ref?.kind === "store" && hasStoredCredential(home, id)) {
    throw new Error(
      `A stored key already exists for "${id}" but no provider profile; ` +
        "remove the key and re-enter it after creating the profile.",
    );
  }

  const profile: ProviderProfile = {
    id,
    name,
    protocol,
    apiBase,
    createdAt: current && current.createdAt > 0 ? current.createdAt : now,
    updatedAt: now,
  };
  if (keyRef !== undefined) profile.keyRef = keyRef;
  if (models !== undefined) profile.models = models;
  if (defaultModelSet) {
    if (defaultModel !== undefined) profile.defaultModel = defaultModel;
  } else if (current?.defaultModel !== undefined) {
    profile.defaultModel = current.defaultModel;
  }
  if (pinned !== undefined) profile.pinned = pinned;
  if (enabled !== undefined) profile.enabled = enabled;

    const next = current ? rows.map((row) => (row.id === id ? profile : row)) : [...rows, profile];
    writeProviders(home, next);
    return profile;
  });
}

/**
 * Set or clear one profile's default model without the caller writing the rest of the profile.
 * The read and the write happen here, so an edit the settings page made in between the composer's
 * read and this call is never rolled back. `null` clears the choice.
 */
export function setDefaultModel(home: string, id: string, model: string | null): ProviderProfile {
  const current = getProvider(home, id);
  if (!current) throw new Error(`Unknown provider: ${id}`);
  if (model !== null && typeof model !== "string") {
    throw new Error("defaultModel must be a string or null.");
  }
  if (typeof model === "string" && model.trim() === "") {
    throw new Error("defaultModel must be a non-empty string, or null to clear it.");
  }
  return saveProvider(home, { ...current, defaultModel: model });
}

/**
 * Remove a provider. The credential is kept by default (a remove should not
 * destroy what the user pasted); pass `{ dropKey: true }` to delete it too.
 * The key is deleted BEFORE the profile, so a failure never leaves the profile
 * gone with the key still on disk.
 */
export function deleteProvider(
  home: string,
  id: string,
  opts: { dropKey?: boolean } = {},
): boolean {
  if (!loadProviders(home).some((row) => row.id === id)) return false;
  // The credential is removed before the profile, and outside the profile lock: setKey takes the
  // credential lock before the profile lock, so taking them in the opposite order here could deadlock.
  if (opts.dropKey === true) deleteKey(home, id);
  return withPrivateFileLock(providersPath(home), () => {
    const rows = loadProviders(home);
    const next = rows.filter((row) => row.id !== id);
    if (next.length === rows.length) return false;
    writeProviders(home, next);
    return true;
  });
}

/* -------------------------------------------------------------------------- */
/* credentials                                                                 */
/* -------------------------------------------------------------------------- */

interface CredentialRead {
  entries: Record<string, CredentialEntry>;
  /** Entries that exist but are not readable; writing would silently drop them. */
  skipped: number;
}

/**
 * Read the credential map. A missing file is empty; one malformed entry is
 * counted and skipped; an unreadable (over-permissive, foreign-owned or
 * symlinked) file is refused.
 */
function readCredentials(home: string): CredentialRead {
  const file = credentialsPath(home);
  let stat: fs.Stats;
  // lstat: a symlink must not be followed to a file we do not control.
  try {
    stat = fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { entries: emptyEntryMap(), skipped: 0 };
    }
    throw err;
  }
  // The directory holding the credentials must not let another account replace the file.
  assertPrivateDirectoryForRead(path.dirname(file));
  assertCredentialsFile(file, stat);

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Error(`Credentials file is not valid JSON: ${file}`);
  }
  const root = asRecord(parsed);
  if (!root) throw new Error(`Credentials file has an unexpected shape: ${file}`);

  const entries = emptyEntryMap();
  let skipped = 0;
  for (const [id, value] of Object.entries(root)) {
    const entry = asRecord(value);
    if (!entry || typeof entry.key !== "string" || entry.key === "") {
      skipped++;
      continue;
    }
    entries[id] = { key: entry.key, createdAt: finite(entry.createdAt) ?? 0 };
  }
  return { entries, skipped };
}

/**
 * Read for a mutation. Refuses when any entry could not be read: rewriting the
 * map would silently delete that key.
 */
function readCredentialsForWrite(home: string): Record<string, CredentialEntry> {
  const read = readCredentials(home);
  if (read.skipped > 0) {
    const noun = read.skipped === 1 ? "entry" : "entries";
    throw new Error(
      `Refusing to write ${credentialsPath(home)}: ${read.skipped} credential ${noun} ` +
        "could not be read. Fix or remove them first.",
    );
  }
  return read.entries;
}

function writeCredentials(home: string, entries: Record<string, CredentialEntry>): void {
  atomicWriteJson(credentialsPath(home), entries, FILE_MODE, {
    secureWindows: true,
    privateDirectory: true,
  });
}

/**
 * Stores one secret under an arbitrary entry id in the same credential file (used for SSH
 * connection passwords and key passphrases). The id shape is the caller's; the file's
 * permissions and write rules are the credential store's own.
 */
export function putStoredSecret(home: string, id: string, secret: string): void {
  assertStorableKey(secret);
  withPrivateFileLock(credentialsPath(home), () => {
    const entries = readCredentialsForWrite(home);
    entries[id] = { key: secret, createdAt: Date.now() };
    writeCredentials(home, entries);
  });
}

/** Reads one stored secret, or null when there is none. */
export function getStoredSecret(home: string, id: string): string | null {
  try {
    const { entries } = readCredentials(home);
    const entry = entries[id];
    return entry && entry.key !== "" ? entry.key : null;
  } catch {
    return null;
  }
}

/** Removes one stored secret. True when there was one. */
export function deleteStoredSecret(home: string, id: string): boolean {
  return withPrivateFileLock(credentialsPath(home), () => {
    const entries = readCredentialsForWrite(home);
    if (!Object.hasOwn(entries, id)) return false;
    delete entries[id];
    writeCredentials(home, entries);
    return true;
  });
}

function hasStoredCredential(home: string, id: string): boolean {
  const { entries } = readCredentials(home);
  return Object.hasOwn(entries, id) && entries[id].key !== "";
}

/** First 4 + ellipsis + last 4 for 20+ chars; shorter keys are fully masked. */
export function maskKey(key: string): string {
  if (key.length < MASK_REVEAL_MIN) return "*".repeat(12);
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

/**
 * Store a key for a provider in `<home>/credentials.json` and point the profile
 * at it (`store:<own id>`). Refuses env-backed providers, whose key is owned by
 * the environment. Any store reference is normalised to this provider's id.
 */
export function setKey(home: string, id: string, key: string): KeyDescription {
  const provider = getProvider(home, id);
  if (!provider) throw new Error(`Unknown provider: ${id}`);
  assertStorableKey(key);

  const ref = provider.keyRef === undefined ? null : parseKeyRef(provider.keyRef);
  if (ref?.kind === "env") {
    throw new Error(
      `Provider "${provider.name}" reads its key from env:${ref.name}; ` +
        `set keyRef to "store:${id}" before saving a key here.`,
    );
  }

  return withPrivateFileLock(credentialsPath(home), () => {
    const entries = readCredentialsForWrite(home);
    const previous = Object.hasOwn(entries, id) ? { ...entries[id] } : undefined;
    const createdAt = previous && previous.createdAt > 0 ? previous.createdAt : Date.now();
    entries[id] = { key, createdAt };
    writeCredentials(home, entries);

    if (provider.keyRef !== `store:${id}`) {
      try {
        // Spread keeps the other fields; saveProvider bumps updatedAt.
        saveProvider(home, { ...provider, keyRef: `store:${id}` });
      } catch (err) {
        // Roll back the credential: a failed profile write must not leave an
        // orphan key behind (or overwrite the key that was there before).
        try {
          const current = readCredentialsForWrite(home);
          if (previous) current[id] = previous;
          else delete current[id];
          writeCredentials(home, current);
        } catch {
          // Best effort; the profile-write error is the actionable one.
        }
        throw err;
      }
    }
    return describeKey(home, id);
  });
}

/** Remove the stored credential for a provider. Returns whether one existed. */
export function deleteKey(home: string, id: string): boolean {
  return withPrivateFileLock(credentialsPath(home), () => {
    const entries = readCredentialsForWrite(home);
    if (!Object.hasOwn(entries, id)) return false;
    delete entries[id];
    writeCredentials(home, entries);
    return true;
  });
}

/**
 * The credential entry the built-in web search key lives under. A provider id may not contain a
 * colon, so this entry can never be a provider's own key, whichever way the ids are spelled.
 */
const SEARCH_KEY_ID = ":search";

/** Refuse a key that could not be sent in a header, or that is absurdly long. */
function assertStorableKey(key: string): void {
  if (typeof key !== "string" || key.trim() === "") throw new Error("The API key is empty.");
  if (CONTROL_CHARS.test(key)) throw new Error("The API key contains control characters.");
  if (Buffer.byteLength(key, "utf8") > MAX_KEY_BYTES) {
    throw new Error(`The API key must be at most ${MAX_KEY_BYTES} bytes.`);
  }
}

/**
 * Store the key for the built-in web search endpoint in `<home>/credentials.json`, beside the
 * provider keys and under the same file permissions. It is never written to `settings.json` or to
 * a provider profile.
 */
export function setSearchKey(home: string, key: string): KeyDescription {
  assertStorableKey(key);
  return withPrivateFileLock(credentialsPath(home), () => {
    const entries = readCredentialsForWrite(home);
    const previous = Object.hasOwn(entries, SEARCH_KEY_ID) ? { ...entries[SEARCH_KEY_ID] } : undefined;
    entries[SEARCH_KEY_ID] = { key, createdAt: previous && previous.createdAt > 0 ? previous.createdAt : Date.now() };
    writeCredentials(home, entries);
    return describeSearchKey(home);
  });
}

/** Remove the stored search key. Returns whether one existed. */
export function deleteSearchKey(home: string): boolean {
  return withPrivateFileLock(credentialsPath(home), () => {
    const entries = readCredentialsForWrite(home);
    if (!Object.hasOwn(entries, SEARCH_KEY_ID)) return false;
    delete entries[SEARCH_KEY_ID];
    writeCredentials(home, entries);
    return true;
  });
}

/**
 * The stored search key, or null when none is stored. Throws when the credentials file exists but
 * cannot be read safely, exactly like a provider key: a caller that must not fail treats that as
 * "no key" rather than as a usable one.
 */
export function readSearchKey(home: string): string | null {
  const entry = readCredentials(home).entries[SEARCH_KEY_ID];
  return entry && entry.key !== "" ? entry.key : null;
}

/** Search key status without the key: whether one is stored, and a mask of it. */
export function describeSearchKey(home: string): KeyDescription {
  const key = readSearchKey(home);
  return key === null
    ? { configured: false, source: "none", writable: true }
    : { configured: true, source: "store", writable: true, masked: maskKey(key) };
}

/**
 * The built-in search engines, in the order the fallback chain tries them. The order is a
 * product decision (measured latency on 2026-12-09), not a capability of the engine.
 */
export const SEARCH_ENGINE_IDS = ["anysearch", "exa", "parallel"] as const;
export type SearchEngineId = (typeof SEARCH_ENGINE_IDS)[number];
/** How many keys one engine may hold. Beyond this the page would list more than it can manage. */
export const MAX_SEARCH_ENGINE_KEYS = 10;

/** Whether a string names one of the built-in engines. */
export function isSearchEngineId(value: unknown): value is SearchEngineId {
  return typeof value === "string" && (SEARCH_ENGINE_IDS as readonly string[]).includes(value);
}

/** One stored key of one engine. `id` is what the page sends to delete exactly this key. */
export interface SearchEngineKey {
  id: string;
  key: string;
  createdAt: number;
}

/**
 * The credential entries one engine's keys live under.
 *
 * A single entry `:search:<engine>` is the legacy shape (one key). New keys use
 * `:search:<engine>:<keyId>` so each can be removed on its own. Both keep the same
 * `{ key, createdAt }` value shape as every other credential, so the file's reader and its
 * permission checks need no special case. A provider id may not contain a colon, so these can
 * never be a provider's own key.
 */
function legacyEngineKeyEntry(engine: SearchEngineId): string {
  return `:search:${engine}`;
}

function engineKeyEntry(engine: SearchEngineId, keyId: string): string {
  return `:search:${engine}:${keyId}`;
}

const ENGINE_KEY_ID = /^[A-Za-z0-9_.-]{1,64}$/;

/** Every key stored for one engine, oldest first. The legacy single entry has id `default`. */
export function readSearchEngineKeys(home: string, engine: SearchEngineId): SearchEngineKey[] {
  if (!isSearchEngineId(engine)) throw new Error(`Unknown search engine: ${String(engine)}`);
  const { entries } = readCredentials(home);
  const keys: SearchEngineKey[] = [];
  const legacy = entries[legacyEngineKeyEntry(engine)];
  if (legacy && legacy.key !== "") {
    keys.push({ id: "default", key: legacy.key, createdAt: legacy.createdAt });
  }
  const prefix = `${legacyEngineKeyEntry(engine)}:`;
  for (const [entryId, entry] of Object.entries(entries)) {
    if (!entryId.startsWith(prefix) || entry.key === "") continue;
    const keyId = entryId.slice(prefix.length);
    if (!ENGINE_KEY_ID.test(keyId)) continue;
    keys.push({ id: keyId, key: entry.key, createdAt: entry.createdAt });
  }
  keys.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  return keys;
}

/** Key statuses without any key: the stable id and a mask, in the order the page lists them. */
export function describeSearchEngineKeys(
  home: string,
  engine: SearchEngineId,
): Array<{ id: string; masked: string }> {
  return readSearchEngineKeys(home, engine).map((entry) => ({ id: entry.id, masked: maskKey(entry.key) }));
}

/**
 * Append one key to an engine's list. A duplicate or an eleventh key is refused with a sentence
 * the page can show; a malformed key is refused by the same validation every other key gets. The
 * answer names the new entry and never carries the key back.
 */
export function addSearchEngineKey(home: string, engine: SearchEngineId, key: string): { id: string; createdAt: number } {
  if (!isSearchEngineId(engine)) throw new Error(`Unknown search engine: ${String(engine)}`);
  assertStorableKey(key);
  return withPrivateFileLock(credentialsPath(home), () => {
    const current = readSearchEngineKeys(home, engine);
    if (current.some((entry) => entry.key === key)) {
      throw new Error("That key is already stored for this search engine.");
    }
    if (current.length >= MAX_SEARCH_ENGINE_KEYS) {
      throw new Error(`This search engine already has ${MAX_SEARCH_ENGINE_KEYS} keys; remove one before adding another.`);
    }
    const keyId = crypto.randomBytes(8).toString("hex");
    const entries = readCredentialsForWrite(home);
    const createdAt = Date.now();
    entries[engineKeyEntry(engine, keyId)] = { key, createdAt };
    writeCredentials(home, entries);
    return { id: keyId, createdAt };
  });
}

/** Remove exactly one key from an engine. Returns whether it existed. */
export function deleteSearchEngineKey(home: string, engine: SearchEngineId, keyId: string): boolean {
  if (!isSearchEngineId(engine)) throw new Error(`Unknown search engine: ${String(engine)}`);
  if (!ENGINE_KEY_ID.test(keyId)) throw new Error("The key id is not valid.");
  const entryId = keyId === "default" ? legacyEngineKeyEntry(engine) : engineKeyEntry(engine, keyId);
  return withPrivateFileLock(credentialsPath(home), () => {
    const entries = readCredentialsForWrite(home);
    if (!Object.hasOwn(entries, entryId)) return false;
    delete entries[entryId];
    writeCredentials(home, entries);
    return true;
  });
}

/**
 * The only function that returns a secret. Returns null when the provider is
 * unknown, has no usable `keyRef`, or the referenced key is not configured.
 */
export function readKey(home: string, id: string): string | null {
  const provider = getProvider(home, id);
  if (!provider) return null;
  const ref = provider.keyRef === undefined ? null : parseKeyRef(provider.keyRef);
  if (!ref) return null;
  if (ref.kind === "env") {
    const value = process.env[ref.name];
    return typeof value === "string" && value !== "" ? value : null;
  }
  // `store:<id>` is THIS provider's entry and nothing else.
  if (ref.id !== provider.id) return null;
  const entry = readCredentials(home).entries[ref.id];
  return entry && entry.key !== "" ? entry.key : null;
}

/** Key status without the key: configured/source/writable and a mask. */
export function describeKey(home: string, id: string): KeyDescription {
  const provider = getProvider(home, id);
  if (!provider) return { configured: false, source: "none", writable: false };
  const ref = provider.keyRef === undefined ? null : parseKeyRef(provider.keyRef);
  if (!ref) return { configured: false, source: "none", writable: true };

  if (ref.kind === "env") {
    const value = process.env[ref.name];
    if (typeof value === "string" && value !== "") {
      return { configured: true, source: "env", writable: false, masked: maskKey(value) };
    }
    return { configured: false, source: "none", writable: false };
  }

  if (ref.id !== provider.id) return { configured: false, source: "none", writable: true };
  const entry = readCredentials(home).entries[ref.id];
  if (entry && entry.key !== "") {
    return { configured: true, source: "store", writable: true, masked: maskKey(entry.key) };
  }
  return { configured: false, source: "none", writable: true };
}

/* -------------------------------------------------------------------------- */
/* export / import                                                             */
/* -------------------------------------------------------------------------- */

/** Profiles only: a key can never appear here because profiles never hold one. */
export function exportProviders(home: string): ProvidersExport {
  return { version: PROVIDERS_VERSION, providers: loadProviders(home).map(publicProfile) };
}

function hasSecretField(row: Record<string, unknown>): boolean {
  return SECRET_FIELDS.some((field) => Object.hasOwn(row, field));
}

/**
 * Merge exported/imported profiles by id.
 *
 * Security rules, applied before anything is written:
 * - a key field anywhere in the payload rejects the whole import;
 * - `env:` references are never adopted from a payload;
 * - for a NEW id, a `store:` reference to another provider's id is dropped;
 * - for an EXISTING id, apiBase and protocol must match the local profile (a
 *   stored key or env value must not move to another host), the payload may
 *   not change keyRef, and an omitted keyRef keeps the local one;
 * - a new id may not attach an existing orphan credential.
 */
export function importProviders(home: string, data: unknown): ProviderProfile[] {
  const root = asRecord(data);
  const rows = Array.isArray(data)
    ? data
    : root && Array.isArray(root.providers)
      ? root.providers
      : undefined;
  if (!rows) throw new Error("Import rejected: expected { providers: [...] }.");

  if (root && hasSecretField(root)) {
    throw new Error("Import rejected: keys must never be part of a provider payload.");
  }
  for (const [index, row] of rows.entries()) {
    const record = asRecord(row);
    if (!record) throw new Error(`Import rejected: provider row ${index + 1} is not an object.`);
    if (hasSecretField(record)) {
      throw new Error(
        `Import rejected: provider row ${index + 1} carries a key field; ` +
          "keys belong in the credentials file.",
      );
    }
  }

  interface Incoming {
    profile: ProviderProfile;
    /** The raw keyRef as sent, before the lenient row parser drops foreign refs. */
    rawKeyRef: string | undefined;
  }

  const incoming: Incoming[] = [];
  for (const [index, row] of rows.entries()) {
    const record = asRecord(row);
    if (!record) throw new Error(`Import rejected: provider row ${index + 1} is malformed.`);
    // Ids are opaque and exact: surrounding whitespace (including NBSP/tab) is
    // rejected rather than silently normalized into another provider's id.
    const rawId = typeof record.id === "string" ? record.id : "";
    if (rawId === "" || rawId !== rawId.trim() || !PROVIDER_ID.test(rawId)) {
      throw new Error(`Import rejected: provider row ${index + 1}: invalid provider id.`);
    }
    // Check the bounded fields BEFORE the lenient row parser, so an over-limit
    // payload is reported by name rather than as a generic malformed row.
    const name = typeof record.name === "string" ? record.name.trim() : "";
    if (name.length > MAX_NAME_CHARS) {
      throw new Error(
        `Import rejected: provider row ${index + 1}: name must be at most ` +
          `${MAX_NAME_CHARS} characters.`,
      );
    }
    if (typeof record.apiBase === "string" && record.apiBase.trim().length > MAX_API_BASE_CHARS) {
      throw new Error(
        `Import rejected: provider row ${index + 1}: apiBase must be at most ` +
          `${MAX_API_BASE_CHARS} characters.`,
      );
    }
    if (
      typeof record.defaultModel === "string" &&
      record.defaultModel.trim().length > MAX_MODEL_ID_CHARS
    ) {
      throw new Error(
        `Import rejected: provider row ${index + 1}: defaultModel must be at most ` +
          `${MAX_MODEL_ID_CHARS} characters.`,
      );
    }
    if (
      record.enabled !== undefined &&
      record.enabled !== null &&
      typeof record.enabled !== "boolean"
    ) {
      throw new Error(`Import rejected: provider row ${index + 1}: enabled must be a boolean.`);
    }
    if (
      typeof record.keyRef === "string" &&
      record.keyRef.trim() !== "" &&
      parseKeyRef(record.keyRef.trim()) === null
    ) {
      throw new Error(`Import rejected: provider row ${index + 1}: invalid keyRef.`);
    }
    try {
      modelsOf(record.models);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Import rejected: provider row ${index + 1}: ${message}`);
    }
    const profile = parseStoredProvider(row);
    if (!profile) throw new Error(`Import rejected: provider row ${index + 1} is malformed.`);
    const rawKeyRef =
      typeof record.keyRef === "string" && record.keyRef.trim() !== ""
        ? record.keyRef.trim()
        : undefined;
    incoming.push({ profile, rawKeyRef });
  }

  return withPrivateFileLock(providersPath(home), () => {
    const local = loadProviders(home);
    const localById = new Map(local.map((row) => [row.id, row]));
    const localIdsByLower = new Map(local.map((row) => [row.id.toLowerCase(), row.id]));
    const storedIds = new Set(Object.keys(readCredentials(home).entries));
    const incomingIdsByLower = new Map<string, string>();

  for (const [index, { profile, rawKeyRef }] of incoming.entries()) {
    // Two ids that differ only by case are easy to confuse and can collide on
    // case-insensitive transports; refuse the variant instead of adding it.
    const lower = profile.id.toLowerCase();
    const sibling = incomingIdsByLower.get(lower);
    if (sibling !== undefined && sibling !== profile.id) {
      throw new Error(
        `Import rejected: provider row ${index + 1} ("${profile.id}") differs only by case ` +
          `from another imported id "${sibling}".`,
      );
    }
    incomingIdsByLower.set(lower, profile.id);
    const caseCollision = localIdsByLower.get(lower);
    if (caseCollision !== undefined && caseCollision !== profile.id) {
      throw new Error(
        `Import rejected: provider row ${index + 1} ("${profile.id}") differs only by case ` +
          `from the existing id "${caseCollision}".`,
      );
    }
    const current = localById.get(profile.id);

    if (!current) {
      // New profile: never adopt an env ref or another provider's store ref.
      if (profile.keyRef !== undefined) {
        const ref = parseKeyRef(profile.keyRef);
        if (ref?.kind === "env" || (ref?.kind === "store" && ref.id !== profile.id)) {
          delete profile.keyRef;
        }
      }
      if (
        storedIds.has(profile.id) &&
        profile.keyRef !== undefined &&
        parseKeyRef(profile.keyRef)?.kind === "store"
      ) {
        throw new Error(
          `Import rejected: provider row ${index + 1} ("${profile.id}") would attach an existing ` +
            "stored key without a matching profile. Re-enter the key after importing.",
        );
      }
      continue;
    }

    // An existing id may not move its endpoint or protocol, regardless of
    // whether a key is configured: an env-backed profile carries the same risk.
    if (current.apiBase !== profile.apiBase || current.protocol !== profile.protocol) {
      throw new Error(
        `Import rejected: provider row ${index + 1} ("${profile.id}") changes its endpoint or ` +
          "protocol. Remove the local provider (or its key) and re-enter it after the change.",
      );
    }

    const incomingRef = rawKeyRef === undefined ? null : parseKeyRef(rawKeyRef);
    if (incomingRef?.kind === "store") {
      // Compare the raw form so a foreign store ref is a visible change, not a drop.
      if (rawKeyRef !== (current.keyRef ?? "")) {
        throw new Error(
          `Import rejected: provider row ${index + 1} ("${profile.id}") changes keyRef; ` +
            "remove the local key first if you intend to replace it.",
        );
      }
      profile.keyRef = rawKeyRef;
    } else {
      // No keyRef, or an env ref (never imported): keep the local reference.
      profile.keyRef = current.keyRef;
    }
  }

    const now = Date.now();
    const merged = local;
    for (const { profile } of incoming) {
      const next: ProviderProfile = {
        ...profile,
        createdAt: profile.createdAt > 0 ? profile.createdAt : now,
        updatedAt: now,
      };
      const index = merged.findIndex((row) => row.id === next.id);
      if (index >= 0) merged[index] = next;
      else merged.push(next);
    }
    writeProviders(home, merged);
    return merged;
  });
}
