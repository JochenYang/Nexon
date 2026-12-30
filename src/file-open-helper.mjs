/**
 * Windows Shell file-association runner.
 *
 * Compiles `file-open-helper.cs` on demand with the system .NET Framework C# compiler into a
 * content-addressed executable under the temp directory, then talks to a long-lived worker over
 * line-delimited JSON on stdin/stdout. The `choose` dialog is modal and is hosted by its own
 * one-shot process so it can never block the query queue.
 *
 * Non-Windows platforms return an empty application list instead of attempting to compile.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

const REQUEST_TIMEOUT_MS = 15_000;
const CHOOSE_TIMEOUT_MS = 5 * 60 * 1000;
// Association lists and icons per extension stay stable for a session; opening a specific app
// always re-enumerates in `openFileWithAppNative`, and explicit menu refresh bypasses this cache.
const CACHE_TTL_MS = 10 * 60_000;
const EMPTY_CACHE_TTL_MS = 10_000;
const MAX_CACHE_EXTENSIONS = 100;
const MAX_LINE_BYTES = 16 * 1024 * 1024;

let worker = null;
let privateBuildDir = null;
let buildFailedUntil = 0;
let buildError = "";
const activeChoose = new Set();
let requestSeq = 0;
const listCache = new Map();
const inFlight = new Map();

function findCompiler() {
  const winDir = process.env.WINDIR || "C:\\Windows";
  for (const fw of ["Framework64", "Framework"]) {
    const candidate = path.join(winDir, "Microsoft.NET", fw, "v4.0.30319", "csc.exe");
    if (fs.existsSync(candidate)) return { csc: candidate };
  }
  return null;
}

function packagedExePath() {
  const resourcesPath = process.resourcesPath || process.env.NEXON_RESOURCES_PATH || "";
  if (!resourcesPath) return null;
  const candidate = path.join(resourcesPath, "file-open-helper", "file-open-helper.exe");
  return fs.existsSync(candidate) ? candidate : null;
}

function ensureExe() {
  if (process.platform !== "win32") return { ok: false, error: "unsupported" };
  // Packaged Windows builds use the precompiled binary shipped in extraResources: no csc run,
  // no compiling in %TEMP%, and nothing delayed on the first click.
  const prebuilt = packagedExePath();
  if (prebuilt) return { ok: true, exePath: prebuilt };
  if (Date.now() < buildFailedUntil) return { ok: false, error: buildError || "file-open helper unavailable" };
  const sourcePath = path.join(path.dirname(fileURLToPath(import.meta.url)), "file-open-helper.cs");
  if (!fs.existsSync(sourcePath)) return { ok: false, error: "file-open-helper.cs is missing" };
  let source;
  try {
    source = fs.readFileSync(sourcePath, "utf8");
  } catch (err) {
    return { ok: false, error: `could not read file-open-helper.cs: ${err instanceof Error ? err.message : String(err)}` };
  }
  const compiler = findCompiler();
  if (!compiler) return { ok: false, error: "Windows .NET Framework csc.exe was not found" };
  // Compile into a private per-process directory: concurrent instances never race on one exe,
  // and a stale or tampered binary from another run is never reused.
  let cacheDir = privateBuildDir;
  if (!cacheDir || !fs.existsSync(cacheDir)) {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-file-open-"));
    privateBuildDir = cacheDir;
    process.once("exit", () => {
      try { fs.rmSync(cacheDir, { recursive: true, force: true }); } catch { /* best effort */ }
    });
  }
  const exePath = path.join(cacheDir, "nexon-file-open.exe");
  if (!fs.existsSync(exePath)) {
    try {
      const diskCsPath = path.join(cacheDir, "file-open-helper.cs");
      fs.writeFileSync(diskCsPath, source, { encoding: "utf8", mode: 0o600 });
      execFileSync(
        compiler.csc,
        [
          "/nologo",
          "/optimize",
          "/target:exe",
          `/out:${exePath}`,
          "/r:System.Web.Extensions.dll",
          "/r:System.Drawing.dll",
          "/r:System.Windows.Forms.dll",
          diskCsPath,
        ],
        { windowsHide: true, timeout: 30_000, stdio: "pipe" },
      );
    } catch (err) {
      const detail = err && err.stderr ? String(err.stderr).trim() : err instanceof Error ? err.message : String(err);
      buildError = `could not compile file-open helper: ${detail}`;
      // Negative cache for 30s so a blocked compiler never freezes the local service on every hover.
      buildFailedUntil = Date.now() + 30_000;
      return { ok: false, error: buildError };
    }
  }
  if (!fs.existsSync(exePath)) return { ok: false, error: "file-open helper compile produced no executable" };
  return { ok: true, exePath };
}

function setWorkerRef(w, active) {
  const method = active ? "ref" : "unref";
  for (const handle of [w.proc, w.proc?.stdin, w.proc?.stdout, w.proc?.stderr]) {
    try { handle?.[method]?.(); } catch { /* stream already gone */ }
  }
}

function killWorker(w) {
  if (!w) return;
  if (worker === w) worker = null;
  w.dead = true;
  try { if (w.proc && w.proc.exitCode === null) w.proc.kill(); } catch { /* gone */ }
  for (const [key, entry] of w.pending) {
    w.pending.delete(key);
    if (entry.timer) clearTimeout(entry.timer);
    entry.reject(new Error(w.deadReason || "File open helper stopped"));
  }
}

function ensureWorker() {
  if (worker && !worker.dead && worker.proc && worker.proc.exitCode === null) return { ok: true, worker };
  const built = ensureExe();
  if (!built.ok) return built;
  let child;
  try {
    child = spawn(built.exePath, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  } catch (err) {
    return { ok: false, error: `could not start file open helper: ${err instanceof Error ? err.message : String(err)}` };
  }
  const w = {
    proc: child,
    buffer: "",
    decoder: new StringDecoder("utf8"),
    pending: new Map(),
    dead: false,
    deadReason: "",
  };
  worker = w;
  // A dying worker closes stdin asynchronously: without an 'error' listener the EPIPE event would
  // become an uncaughtException and take down the whole local service.
  child.stdin?.on("error", () => {
    if (worker === w && !w.dead) failWorker("File open helper stdin closed");
  });
  w.proc.unref?.();
  setWorkerRef(w, false);

  const isCurrent = () => worker === w;
  const failWorker = (reason) => {
    w.dead = true;
    w.deadReason = reason;
    if (isCurrent()) worker = null;
    try { if (child.exitCode === null) child.kill(); } catch { /* gone */ }
    for (const [key, entry] of w.pending) {
      w.pending.delete(key);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
  };

  child.stdout?.on("data", (chunk) => {
    if (!isCurrent()) return;
    w.buffer += w.decoder.write(chunk);
    if (Buffer.byteLength(w.buffer, "utf8") > MAX_LINE_BYTES) {
      failWorker("File open helper output exceeded the size limit");
      return;
    }
    for (;;) {
      const at = w.buffer.indexOf("\n");
      if (at < 0) return;
      const line = w.buffer.slice(0, at).trim();
      w.buffer = w.buffer.slice(at + 1);
      if (!line || !line.startsWith("{")) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (!message || typeof message !== "object") continue;
      const key = message.id === undefined || message.id === null ? "" : String(message.id);
      const entry = key ? w.pending.get(key) : null;
      if (!entry) continue;
      w.pending.delete(key);
      if (entry.timer) clearTimeout(entry.timer);
      if (w.pending.size === 0) setWorkerRef(w, false);
      entry.resolve(message);
    }
  });
  child.on("error", (err) => {
    if (isCurrent()) failWorker(`File open helper failed: ${err.message}`);
  });
  child.on("close", (code) => {
    if (isCurrent()) failWorker(`File open helper exited (code ${code ?? "none"})`);
  });
  return { ok: true, worker: w };
}

function requestNative(payload) {
  const started = ensureWorker();
  if (!started.ok) return Promise.reject(new Error(started.error || "File open helper unavailable"));
  const w = started.worker;
  const id = ++requestSeq;
  return new Promise((resolve, reject) => {
    const entry = {
      resolve,
      reject,
      timer: null,
    };
    entry.timer = setTimeout(() => {
      if (!w.pending.has(String(id))) return;
      w.pending.delete(String(id));
      const why = "File open helper timed out";
      w.dead = true;
      w.deadReason = why;
      if (worker === w) worker = null;
      try { w.proc.kill(); } catch { /* gone */ }
      for (const [key, other] of w.pending) {
        w.pending.delete(key);
        if (other.timer) clearTimeout(other.timer);
        other.reject(new Error(why));
      }
      reject(new Error(why));
    }, REQUEST_TIMEOUT_MS);
    entry.timer.unref?.();
    w.pending.set(String(id), entry);
    setWorkerRef(w, true);
    try {
      w.proc.stdin.write(JSON.stringify({ id, ...payload }) + "\n");
    } catch (err) {
      w.pending.delete(String(id));
      if (entry.timer) clearTimeout(entry.timer);
      if (w.pending.size === 0) setWorkerRef(w, false);
      reject(new Error(`could not write to file open helper: ${err instanceof Error ? err.message : String(err)}`));
    }
  });
}

function sanitizeApps(value) {
  if (!Array.isArray(value)) return [];
  const apps = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!id || !name) continue;
    const iconDataUrl = typeof raw.iconDataUrl === "string" && raw.iconDataUrl.startsWith("data:image/png;base64,")
      ? raw.iconDataUrl
      : null;
    apps.push({
      id,
      name,
      iconDataUrl,
      isDefault: raw.isDefault === true,
      ...(typeof raw.kind === "string" ? { kind: raw.kind } : {}),
    });
  }
  return apps;
}

function cloneApps(apps) {
  return apps.map((app) => ({ ...app }));
}

function cacheKeyFor(filePath) {
  try {
    return path.extname(String(filePath ?? "")).toLowerCase();
  } catch {
    return "";
  }
}

function rememberList(key, apps) {
  listCache.delete(key);
  listCache.set(key, { at: Date.now(), apps });
  while (listCache.size > MAX_CACHE_EXTENSIONS) {
    const oldest = listCache.keys().next().value;
    if (oldest === undefined) break;
    listCache.delete(oldest);
  }
}

export async function queryFileAppsNative(filePath) {
  if (process.platform !== "win32") return { apps: [] };
  const input = typeof filePath === "string" ? filePath : "";
  if (!input) return { apps: [] };
  const key = cacheKeyFor(input);
  if (key) {
    const cached = listCache.get(key);
    if (cached) {
      const ttl = cached.apps.length > 0 ? CACHE_TTL_MS : EMPTY_CACHE_TTL_MS;
      if (Date.now() - cached.at < ttl) return { apps: cloneApps(cached.apps) };
      listCache.delete(key);
    }
    const pending = inFlight.get(key);
    if (pending) {
      const result = await pending;
      return { apps: cloneApps(result.apps) };
    }
  }
  const request = requestNative({ cmd: "list", path: input }).then((message) => {
    if (!message || message.ok !== true) {
      throw new Error(typeof message?.error === "string" ? message.error : "File open helper failed");
    }
    const apps = sanitizeApps(message.apps);
    if (key) rememberList(key, apps);
    return { apps };
  });
  if (key) inFlight.set(key, request);
  try {
    const result = await request;
    return { apps: cloneApps(result.apps) };
  } finally {
    if (key && inFlight.get(key) === request) inFlight.delete(key);
  }
}

export async function openFileWithAppNative(filePath, appId) {
  if (process.platform !== "win32") throw new Error("unsupported");
  const input = typeof filePath === "string" ? filePath : "";
  const id = typeof appId === "string" ? appId.trim() : "";
  if (!input) throw new Error("invalid_path");
  if (!id) throw new Error("application_not_available");
  const message = await requestNative({ cmd: "open", path: input, appId: id });
  if (!message || message.ok !== true) {
    throw new Error(typeof message?.error === "string" ? message.error : "application_not_available");
  }
  return { ok: true };
}

function parseLastJsonLine(output) {
  const lines = output.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith("{")) continue;
    try {
      return JSON.parse(line);
    } catch {
      // ignore non-JSON noise
    }
  }
  return null;
}

export function chooseFileWithAppNative(filePath) {
  if (process.platform !== "win32") return Promise.reject(new Error("unsupported"));
  const build = ensureExe();
  if (!build.ok) return Promise.reject(new Error(build.error));
  const input = typeof filePath === "string" ? filePath : "";
  if (!input) return Promise.reject(new Error("invalid_path"));
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let child;
    const record = { child: null, timer: null, finish: null };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      activeChoose.delete(record);
      fn(value);
    };
    record.finish = () => {
      try { if (child && child.exitCode === null) child.kill(); } catch { /* gone */ }
      finish(reject, new Error("Open With dialog cancelled"));
    };
    try {
      child = spawn(build.exePath, ["--choose", input], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      record.child = child;
      activeChoose.add(record);
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    let output = "";
    child.stdout?.on("data", (chunk) => {
      if (output.length < 65536) output += chunk.toString("utf8");
    });
    timer = setTimeout(() => {
      try { child.kill(); } catch { /* gone */ }
      finish(reject, new Error("Open With dialog timed out"));
    }, CHOOSE_TIMEOUT_MS);
    timer.unref?.();
    record.timer = timer;
    child.on("error", (err) => finish(reject, err));
    child.on("close", (code) => {
      const parsed = parseLastJsonLine(output);
      if (parsed && parsed.ok === true) {
        finish(resolve, { ok: true, cancelled: parsed.cancelled === true });
        return;
      }
      if (parsed && typeof parsed.error === "string") {
        finish(reject, new Error(parsed.error));
        return;
      }
      finish(reject, new Error(`Open With dialog helper exited (code ${code ?? "none"})`));
    });
  });
}

export function closeFileOpenHelper() {
  for (const item of [...activeChoose]) item.finish?.();
  activeChoose.clear();
  if (worker) killWorker(worker);
  worker = null;
  inFlight.clear();
  listCache.clear();
}

process.on("exit", () => {
  if (!worker) return;
  try { worker.proc?.kill(); } catch { /* gone */ }
  worker = null;
});
