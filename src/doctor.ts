import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { loadConfig, loadHomeConfig } from "./config.js";
import { sanitizeUrl } from "./trace.js";
import { resolveTrustedBinary } from "./trusted-bin.js";
import { resolveNexonHome } from "./profile.js";
import { SessionStore } from "./session.js";

/**
 * Diagnostics for the pieces Nexon needs before a session can run: Node, the
 * settings file, the key variable (presence only), the data folder, git, the
 * sessions folder, optionally the API endpoint, and disk space.
 *
 * Secret handling: this module never reads a key value into a report. The key
 * check only asks whether `process.env[<apiKeyEnv>]` is non-empty, the network
 * check never reads the response body, and the request URL is passed through
 * `sanitizeUrl`, so no credential can end up in `detail` or `renderDoctor`'s
 * text even when `apiBase` embeds userinfo or a token.
 */
export interface Check {
  name: string;
  ok: boolean;
  detail: string;
  fix?: string;
}

interface DoctorOptions {
  home?: string;
  cwd?: string;
  network?: boolean;
  timeoutMs?: number;
}

const MIN_NODE_MAJOR = 20;
const DEFAULT_TIMEOUT_MS = 5000;
const MIN_FREE_BYTES = 512 * 1024 * 1024;

function nexonHome(home?: string): string {
  return home ?? resolveNexonHome();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

type SettingsRead =
  | { state: "missing" }
  | { state: "invalid" }
  | { state: "valid"; value: Record<string, unknown> };

function readSettings(file: string): SettingsRead {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
    return { state: "invalid" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: "invalid" };
  }
  return isRecord(parsed) ? { state: "valid", value: parsed } : { state: "invalid" };
}

function checkNode(): Check {
  const version = process.versions.node;
  const major = Number(version.split(".")[0]);
  if (Number.isFinite(major) && major >= MIN_NODE_MAJOR) {
    return { name: "node", ok: true, detail: `Node ${version}` };
  }
  return {
    name: "node",
    ok: false,
    detail: `Node ${version} is older than the required ${MIN_NODE_MAJOR}`,
    fix: `Install Node.js ${MIN_NODE_MAJOR} or newer.`,
  };
}

function checkConfig(file: string, settings: SettingsRead): Check {
  if (settings.state === "missing") {
    return {
      name: "config",
      ok: false,
      detail: `no settings file at ${file}`,
      fix: `Create ${file} with at least {"model": "..."}.`,
    };
  }
  if (settings.state === "invalid") {
    return {
      name: "config",
      ok: false,
      detail: `${file} is not a valid JSON object`,
      fix: `Fix the JSON in ${file} (or delete it to fall back to the built-in defaults).`,
    };
  }
  return { name: "config", ok: true, detail: `${file} is valid` };
}

/** Presence only: the value itself is never copied into the report. */
function checkApiKey(envName: string): Check {
  if (!envName) {
    return {
      name: "api-key",
      ok: false,
      detail: "apiKeyEnv is not configured",
      fix: "Set apiKeyEnv in settings.json to the name of the environment variable that holds the key.",
    };
  }
  const value = process.env[envName];
  const set = typeof value === "string" && value.trim().length > 0;
  if (set) return { name: "api-key", ok: true, detail: `${envName} is set` };
  return {
    name: "api-key",
    ok: false,
    detail: `${envName} is not set`,
    fix: `Set ${envName} in the environment that starts Nexon.`,
  };
}

function checkDataDir(root: string): Check {
  const probe = path.join(root, `.doctor-${process.pid}-${Date.now().toString(36)}.tmp`);
  try {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(probe, "ok", "utf8");
    fs.unlinkSync(probe);
    return { name: "data-dir", ok: true, detail: `${root} is writable` };
  } catch (err) {
    return {
      name: "data-dir",
      ok: false,
      detail: `${root} is not writable: ${messageOf(err)}`,
      fix: `Check permissions on ${root}.`,
    };
  } finally {
    try {
      fs.unlinkSync(probe);
    } catch {
      // Already removed, or never written.
    }
  }
}

function checkGit(home: string): Check {
  // The check itself must not run a `git.exe` that happens to sit in the folder it is run from. A
  // folder that holds the only copy (the root of a drive, say) has no git the tools may use, and the
  // answer says which of the two it is instead of sending the person to install what they have.
  let binary: string;
  try {
    binary = resolveTrustedBinary("git", process.cwd());
  } catch (error) {
    let installed = false;
    try {
      resolveTrustedBinary("git", home);
      installed = true;
    } catch {
      // No copy outside this folder either.
    }
    return {
      name: "git",
      ok: false,
      detail: installed
        ? `git is installed, but every copy on PATH is inside this folder (${process.cwd()}), which the tools refuse to run`
        : `git cannot be run: ${messageOf(error)}`,
      fix: installed
        ? "Start Nexon from a folder outside the one that holds Git, or move Git out of it."
        : "Install Git and put it on PATH.",
    };
  }
  const result = spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 5000, windowsHide: true });
  const output = String(result.stdout ?? "").split("\n")[0]?.trim() ?? "";
  if (result.status === 0 && output) {
    return { name: "git", ok: true, detail: output };
  }
  return {
    name: "git",
    ok: false,
    detail: result.error ? `git cannot be run: ${messageOf(result.error)}` : "git --version failed",
    fix: "Install Git and put it on PATH.",
  };
}

function checkSessions(home: string): Check {
  const dir = path.join(home, "sessions");
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const count = entries.filter((entry) => entry.isDirectory()).length;
    return { name: "sessions", ok: true, detail: `${count} session folder${count === 1 ? "" : "s"}` };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { name: "sessions", ok: true, detail: "no sessions folder yet" };
    }
    return {
      name: "sessions",
      ok: false,
      detail: `cannot read ${dir}: ${messageOf(err)}`,
      fix: "Check permissions on the sessions folder.",
    };
  }
}

/** Corrupt or newer session records are read-only; report them with their backup paths. */
function checkSessionStorage(home: string): Check {
  try {
    const store = new SessionStore(home);
    store.list();
    const issues = store.storageDiagnostics();
    if (issues.length === 0) return { name: "session-storage", ok: true, detail: "session records readable" };
    const shown = issues.slice(0, 3).map((issue) =>
      `${issue.id}: ${issue.error}${issue.backupPath ? ` (backup: ${issue.backupPath})` : ""}`).join("; ");
    return {
      name: "session-storage",
      ok: false,
      detail: `${issues.length} session record${issues.length === 1 ? "" : "s"} in read-only recovery: ${shown}`,
      fix: "Repair the damaged info.json files or restore them from the .corrupt.bak copies; the originals were left untouched.",
    };
  } catch (err) {
    return { name: "session-storage", ok: true, detail: `session storage diagnostics unavailable: ${messageOf(err)}` };
  }
}

/** One request, status code only; the body is cancelled unread so nothing leaks. */
async function checkNetwork(apiBase: string, envName: string, timeoutMs: number): Promise<Check> {
  const name = "network";
  if (!apiBase) {
    return { name, ok: false, detail: "no apiBase configured", fix: "Set apiBase in settings.json." };
  }
  const url = `${apiBase.replace(/\/+$/, "")}/models`;
  // apiBase may embed userinfo or a token, so only its sanitized form is reported.
  const shown = sanitizeUrl(url);
  const headers: Record<string, string> = { accept: "application/json" };
  const key = envName ? process.env[envName] : undefined;
  if (typeof key === "string" && key.trim()) headers.authorization = `Bearer ${key}`;
  try {
    const response = await fetch(url, { method: "GET", headers, signal: AbortSignal.timeout(timeoutMs) });
    void response.body?.cancel();
    return {
      name,
      ok: response.ok,
      detail: `HTTP ${response.status} from ${shown}`,
      fix: response.ok ? undefined : "Check apiBase and the key variable; the response body is not shown.",
    };
  } catch (err) {
    // A rejected request echoes the raw URL in its message (a URL carrying
    // credentials is refused before any connection), so both raw forms are
    // swapped for their sanitized counterparts before anything is reported.
    const message = messageOf(err).split(url).join(shown).split(apiBase).join(sanitizeUrl(apiBase));
    return {
      name,
      ok: false,
      detail: `request to ${shown} failed: ${message}`,
      fix: "Check the network connection and apiBase.",
    };
  }
}

function checkDisk(root: string): Check {
  const name = "disk";
  if (typeof fs.statfsSync !== "function") {
    return { name, ok: true, detail: "free space unknown (statfs is not available)" };
  }
  try {
    const stats = fs.statfsSync(root);
    const free = Number(stats.bavail) * Number(stats.bsize);
    const total = Number(stats.blocks) * Number(stats.bsize);
    if (!Number.isFinite(free) || !Number.isFinite(total) || total <= 0) {
      return { name, ok: true, detail: "free space unknown (statfs returned no usable numbers)" };
    }
    const gb = (bytes: number): string => (bytes / 1024 / 1024 / 1024).toFixed(1);
    const ok = free >= MIN_FREE_BYTES;
    return {
      name,
      ok,
      detail: `${gb(free)} GB free of ${gb(total)} GB`,
      fix: ok ? undefined : "Free disk space before running sessions.",
    };
  } catch {
    return { name, ok: true, detail: "free space unknown (statfs failed)" };
  }
}

export async function runDoctor(opts: DoctorOptions = {}): Promise<Check[]> {
  const root = nexonHome(opts.home);
  const configFile = path.join(root, "settings.json");
  const settings = readSettings(configFile);
  const defaults = loadConfig();
  // The endpoint and key variable are the kernel configuration's, in `<home>/config.json`; the
  // page's `settings.json` never carried them.
  const homeConfig = loadHomeConfig(root);
  const envName = homeConfig.apiKeyEnv ?? defaults.apiKeyEnv;
  const apiBase = homeConfig.apiBase ?? defaults.apiBase;
  const timeoutMs = typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
    ? opts.timeoutMs
    : DEFAULT_TIMEOUT_MS;

  const checks: Check[] = [
    checkNode(),
    checkConfig(configFile, settings),
    checkApiKey(envName),
    checkDataDir(root),
    checkGit(root),
    checkSessions(root),
    checkSessionStorage(root),
  ];
  if (opts.network) checks.push(await checkNetwork(apiBase, envName, timeoutMs));
  checks.push(checkDisk(root));
  return checks;
}

export function renderDoctor(checks: Check[]): string {
  const problems = checks.filter((check) => !check.ok).length;
  const lines = [
    "Nexon doctor",
    `${checks.length} checks, ${problems} problem${problems === 1 ? "" : "s"}`,
  ];
  for (const check of checks) {
    lines.push(`${check.ok ? "[ok]" : "[!!]"} ${check.name}: ${check.detail}`);
    if (check.fix) lines.push(`     fix: ${check.fix}`);
  }
  return lines.join("\n");
}
