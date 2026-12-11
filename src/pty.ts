import { fork, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { IPty } from "node-pty";
import { withPrompt } from "./shell-prompt.js";

export interface TerminalSnapshot {
  id: string;
  name: string;
  output: string;
  cursor: number;
  cwd: string;
  exit: number | null;
  reset: boolean;
  /** The id of the shell that runs, as `listShells()` names it; null when the pipe shell reports. */
  shell?: string | null;
}

type PtyModule = typeof import("node-pty");

const nodeRequire = createRequire(import.meta.url);

// node-pty is an optional native dependency: the page must still serve its own
// pipe-based terminal when the addon cannot be loaded (e.g. unsupported ABI), so
// probing never throws.
let loaded: PtyModule | null | undefined;

function loadPty(): PtyModule | null {
  if (loaded !== undefined) return loaded;
  try {
    loaded = nodeRequire("node-pty") as PtyModule;
  } catch {
    loaded = null;
  }
  return loaded;
}

/** Whether a real pty can be opened in this process; false when node-pty cannot load. */
export function ptyAvailable(): boolean {
  return loadPty() !== null;
}

const MAX_CHUNKS = 4000;
const TRIM_TO = 3000;
const MAX_NAME = 60;
const MAX_DIMENSION = 32000; // node-pty passes cols/rows through a SHORT.

// The terminal host: a separate process that owns every node-pty handle. ConPTY's spawn can block
// the event loop long enough to stall the whole service, so the shells live here instead. The page
// still talks to the same `PtyTerminal`; only the pty moved.
const HOST_FLAG = "--nexon-pty-host";
const HOST_PING_INTERVAL_MS = 5_000;
const HOST_PONG_TIMEOUT_MS = 15_000;
const HOST_START_TIMEOUT_MS = 20_000;
const HOST_COOLDOWN_BASE_MS = 1_000;
const HOST_COOLDOWN_MAX_MS = 30_000;
const HOST_HEALTHY_MS = 10_000;
const HOST_IDLE_SHUTDOWN_MS = 10_000;
const HOST_STOP_GRACE_MS = 2_000;
const MAX_PENDING_INPUT = 1_000;

/** What the host needs to spawn one shell. */
interface PtyStartSpec {
  file: string;
  args: string[];
  cwd: string;
  cols: number;
  rows: number;
  env: Record<string, string>;
}

/** Messages this process sends to the terminal host. */
type HostRequest =
  | ({ type: "start"; id: string } & PtyStartSpec)
  | { type: "write"; id: string; text: string }
  | { type: "resize"; id: string; cols: number; rows: number }
  | { type: "close"; id: string }
  | { type: "ping"; seq: number }
  | { type: "shutdown" };

/** Messages the terminal host sends back. */
type HostReply =
  | { type: "ready"; pid: number }
  | { type: "started"; id: string; pid: number }
  | { type: "start-error"; id: string; message: string }
  | { type: "data"; id: string; text: string }
  | { type: "exit"; id: string; code: number }
  | { type: "pong"; seq: number }
  | { type: "fatal"; message: string };

/** What a probe can read about the host without touching its internals. */
export interface PtyHostStatus {
  /** The host process id, or null while no host runs. */
  pid: number | null;
  /** Whether the host has loaded node-pty and accepts terminal starts. */
  ready: boolean;
  /** Host processes started by this process, including reforks. */
  starts: number;
  /** Consecutive unexpected host endings; it sets the cooldown length. */
  failures: number;
  /** Epoch milliseconds before which a new host is not started; 0 when not cooling. */
  cooldownUntil: number;
  /** Pings the host answered since this process started. */
  pongs: number;
  /** The last host exit, for a probe's report. */
  lastExit: { code: number | null; signal: NodeJS.Signals | null; at: number } | null;
}

interface HostRecord {
  child: ChildProcess;
  pid: number;
  ready: boolean;
  readyAt: number;
  spawnedAt: number;
  lastPongAt: number;
  pingSeq: number;
  pingTimer: NodeJS.Timeout | null;
  /** The host is being stopped on purpose (idle, shutdown): its exit is not a failure. */
  expectExit: boolean;
  /** Whether this host ever accepted a shell start. */
  used: boolean;
  /** Start requests this host has not answered yet. */
  starting: number;
  /** Epoch milliseconds until which a start in flight excuses a missing pong. */
  startDeadline: number;
  fatal: string;
  finished: boolean;
}

let host: HostRecord | null = null;
let hostTimer: NodeJS.Timeout | null = null;
let idleHostTimer: NodeJS.Timeout | null = null;
let hostStarts = 0;
let hostFailures = 0;
let hostCooldownUntil = 0;
let hostPongs = 0;
let lastHostExit: PtyHostStatus["lastExit"] = null;
let exitHookInstalled = false;
const attached = new Map<string, PtyTerminal>();
const waiting: PtyTerminal[] = [];

/** The host's pid and watchdog state. A probe reads this; the page never does. */
export function ptyHostStatus(): PtyHostStatus {
  return {
    pid: host && host.pid > 0 ? host.pid : null,
    ready: Boolean(host?.ready),
    starts: hostStarts,
    failures: hostFailures,
    cooldownUntil: hostCooldownUntil,
    pongs: hostPongs,
    lastExit: lastHostExit,
  };
}

function hostModulePath(): string {
  return fileURLToPath(import.meta.url);
}

/**
 * A source checkout runs this module through tsx, so the host needs the same loader. The entry is
 * resolved to an absolute file URL: the service may have been started in any folder, and a bare
 * `--import tsx` would be resolved from there.
 */
function hostExecArgv(): string[] {
  if (!hostModulePath().endsWith(".ts")) return [];
  try {
    return ["--import", pathToFileURL(nodeRequire.resolve("tsx")).href];
  } catch {
    return ["--import", "tsx"];
  }
}

function sendToHost(message: HostRequest): boolean {
  if (!host || !host.ready || host.expectExit || !host.child.connected) return false;
  try {
    host.child.send(message);
    return true;
  } catch {
    // The exit handler is about to run; the caller either waits for the next host or reports it.
    return false;
  }
}

function clearIdleHost(): void {
  if (!idleHostTimer) return;
  clearTimeout(idleHostTimer);
  idleHostTimer = null;
}

/**
 * A start has gone to the host and has not been answered yet. Spawning a shell can block the host
 * for a long time under load, and a host that is busy spawning cannot answer a ping: the watchdog
 * lets it be for as long as a start is allowed to take.
 */
function noteStartSent(): void {
  if (!host) return;
  host.starting += 1;
  host.startDeadline = Date.now() + HOST_START_TIMEOUT_MS;
}

/** The host answered a start (or refused it): it is demonstrably alive again. */
function noteStartAnswered(record: HostRecord): void {
  record.starting = Math.max(0, record.starting - 1);
  if (record.starting === 0) record.lastPongAt = Date.now();
}

/**
 * Stop a host that no terminal is using. Without this an automatically reforged host would sit
 * idle for as long as the service lives. The timer is unref'd: it only matters while the process
 * is alive for other reasons anyway, and a test process must be able to leave.
 */
function noteTerminalCount(): void {
  if (attached.size > 0 || waiting.length > 0) {
    clearIdleHost();
    return;
  }
  if (!host?.ready || host.expectExit || idleHostTimer) return;
  idleHostTimer = setTimeout(() => {
    idleHostTimer = null;
    if (!host || attached.size > 0 || waiting.length > 0) return;
    const record = host;
    record.expectExit = true;
    let sent = false;
    try {
      record.child.send({ type: "shutdown" });
      sent = true;
    } catch {
      // The channel already closed; the exit handler is about to run.
    }
    if (!sent) {
      try { record.child.kill("SIGKILL"); } catch { /* the exit handler still runs */ }
      return;
    }
    const grace = setTimeout(() => {
      if (host !== record) return;
      try { record.child.kill("SIGKILL"); } catch { /* the exit handler still runs */ }
    }, HOST_STOP_GRACE_MS);
    grace.unref();
  }, HOST_IDLE_SHUTDOWN_MS);
  idleHostTimer.unref();
}

function scheduleRefork(): void {
  if (host || hostTimer) return;
  const delay = Math.max(0, hostCooldownUntil - Date.now());
  hostTimer = setTimeout(() => {
    hostTimer = null;
    if (!host) spawnHost();
  }, delay);
  hostTimer.unref();
}

function ensureHost(): void {
  if (host) {
    if (host.ready) flushWaiting();
    return;
  }
  if (Date.now() < hostCooldownUntil) {
    scheduleRefork();
    return;
  }
  spawnHost();
}

function flushWaiting(): void {
  if (!host?.ready) return;
  const pending = waiting.splice(0, waiting.length);
  for (let index = 0; index < pending.length; index += 1) {
    const term = pending[index];
    if (!term.hostCanStart()) continue;
    attached.set(term.id, term);
    if (!sendToHost({ type: "start", id: term.id, ...term.hostStart })) {
      attached.delete(term.id);
      waiting.unshift(...pending.slice(index));
      return;
    }
    host.used = true;
    noteStartSent();
  }
  noteTerminalCount();
}

function failWaiting(message: string): void {
  const pending = waiting.splice(0, waiting.length);
  for (const term of pending) term.hostStartFailed(message);
  noteTerminalCount();
}

function spawnHost(): void {
  if (host) return;
  if (hostTimer) {
    clearTimeout(hostTimer);
    hostTimer = null;
  }
  hostStarts += 1;
  hostCooldownUntil = 0;
  let child: ChildProcess;
  try {
    child = fork(hostModulePath(), [HOST_FLAG], {
      execArgv: hostExecArgv(),
      // stderr is kept for the failure message; stdout is not used by the host.
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      windowsHide: true,
    });
  } catch (error) {
    const message = `The terminal host could not start: ${messageOf(error)}`;
    failWaiting(message);
    beginCooldown();
    // No retry here: a fork that throws this early will throw again. The next terminal request
    // waits out the cooldown and tries once, so a broken install does not spin a restart loop.
    return;
  }
  const record: HostRecord = {
    child,
    pid: child.pid ?? 0,
    ready: false,
    readyAt: 0,
    spawnedAt: Date.now(),
    lastPongAt: 0,
    pingSeq: 0,
    pingTimer: null,
    expectExit: false,
    used: false,
    starting: 0,
    startDeadline: 0,
    fatal: "",
    finished: false,
  };
  host = record;
  child.on("message", (raw: unknown) => onHostReply(record, raw));
  child.on("error", (error) => { record.fatal = `The terminal host failed: ${messageOf(error)}`; });
  child.once("exit", (code, signal) => onHostExit(record, code, signal));
  // A spawn that never reaches `exit` reports through `close`; the flag keeps one report.
  child.once("close", (code, signal) => onHostExit(record, code, signal));
  child.stderr?.on("data", (chunk: Buffer) => {
    record.fatal = (record.fatal + chunk.toString()).slice(-4_000);
  });
  // A piped stderr is a handle of its own: `child.unref()` does not release it, and a finished
  // test run would otherwise wait for the host's idle shutdown. The listener still works while
  // this process lives; the channel closing is what ends the host.
  (child.stderr as (NodeJS.ReadableStream & { unref?: () => void }) | null)?.unref?.();
  record.pingTimer = setInterval(() => {
    if (host !== record) return;
    if (!record.ready) {
      // A host that never finishes loading is as unusable as one that stopped answering; without
      // this a broken loader would leave every new terminal waiting forever.
      if (Date.now() - record.spawnedAt > HOST_START_TIMEOUT_MS) {
        record.fatal = "The terminal host did not become ready in time.";
        try { child.kill("SIGKILL"); } catch { /* the exit handler still runs */ }
      }
      return;
    }
    // A host busy spawning a shell cannot answer a ping: ConPTY's spawn can block for a long time
    // under load, and killing the host there would take every running terminal down with it. The
    // pause is bounded by the start timeout, so a start that never comes back is still ended.
    const startingNow = record.starting > 0 && Date.now() < record.startDeadline;
    if (!startingNow && Date.now() - record.lastPongAt > HOST_PONG_TIMEOUT_MS) {
      // A hung host cannot close its shells itself; killing it is the only way to get the next one.
      record.fatal = "The terminal host stopped answering pings.";
      try { child.kill("SIGKILL"); } catch { /* the exit handler still runs */ }
      return;
    }
    record.pingSeq += 1;
    sendToHost({ type: "ping", seq: record.pingSeq });
  }, HOST_PING_INTERVAL_MS);
  record.pingTimer.unref();
  // The host must never keep this process alive on its own: when the service ends, its exit path
  // sends `shutdown`, and a crash leaves the host to notice the closed channel and clean up.
  child.unref();
  installExitHook();
}

function onHostReply(record: HostRecord, raw: unknown): void {
  if (host !== record || !raw || typeof raw !== "object") return;
  const reply = raw as HostReply;
  switch (reply.type) {
    case "ready":
      if (record.ready) return;
      record.ready = true;
      record.readyAt = Date.now();
      record.lastPongAt = record.readyAt;
      flushWaiting();
      noteTerminalCount();
      return;
    case "pong":
      hostPongs += 1;
      record.lastPongAt = Date.now();
      return;
    case "fatal":
      record.fatal = String(reply.message ?? "The terminal host failed.");
      return;
    case "started": {
      noteStartAnswered(record);
      const term = attached.get(String(reply.id));
      term?.hostStarted(Number(reply.pid) || null);
      return;
    }
    case "start-error": {
      noteStartAnswered(record);
      const id = String(reply.id);
      const term = attached.get(id);
      attached.delete(id);
      term?.hostStartFailed(String(reply.message ?? "The shell could not be started."));
      noteTerminalCount();
      return;
    }
    case "data": {
      attached.get(String(reply.id))?.hostData(String(reply.text ?? ""));
      return;
    }
    case "exit": {
      const id = String(reply.id);
      const term = attached.get(id);
      attached.delete(id);
      term?.hostExited(Number(reply.code) || 0);
      noteTerminalCount();
      return;
    }
  }
}

function beginCooldown(): void {
  const delay = Math.min(HOST_COOLDOWN_MAX_MS, HOST_COOLDOWN_BASE_MS * 2 ** Math.min(hostFailures, 5));
  hostFailures = Math.min(hostFailures + 1, 10);
  hostCooldownUntil = Date.now() + delay;
}

function onHostExit(record: HostRecord, code: number | null, signal: NodeJS.Signals | null): void {
  if (record.finished) return;
  record.finished = true;
  if (record.pingTimer) clearInterval(record.pingTimer);
  if (host !== record) return;
  host = null;
  lastHostExit = { code, signal, at: Date.now() };
  clearIdleHost();
  const lost = [...attached.values()];
  attached.clear();
  for (const term of lost) term.hostLost();
  if (record.expectExit) {
    hostFailures = 0;
    hostCooldownUntil = 0;
    // A terminal asked for just as the idle host was stopping: start its host now rather than
    // leaving it queued behind an intentional exit.
    if (waiting.length > 0) scheduleRefork();
    noteTerminalCount();
    return;
  }
  const healthy = record.readyAt > 0 && Date.now() - record.readyAt >= HOST_HEALTHY_MS;
  if (healthy) hostFailures = 0;
  beginCooldown();
  if (!record.ready) {
    // No shell ever started on this host. A terminal waiting for it must not wait forever.
    failWaiting(record.fatal.trim() || `The terminal host exited before it was ready (code ${code ?? "unknown"}).`);
  }
  // Keep the terminal service warm after a crash, but only when a shell actually used it. A host
  // that keeps failing to boot is retried on the next terminal request, not in a tight loop.
  if (record.used || lost.length > 0 || waiting.length > 0) scheduleRefork();
  noteTerminalCount();
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // On a normal exit, ask the host to stop and let it close its shells. Killing it here would
  // orphan the shells it owns; if the message cannot be delivered, the host notices the closed
  // IPC channel on its own.
  process.once("exit", () => {
    if (!host) return;
    try { host.child.send({ type: "shutdown" }); } catch { /* the channel is already gone */ }
  });
}

function attachTerminal(term: PtyTerminal): void {
  clearIdleHost();
  if (host?.ready) {
    attached.set(term.id, term);
    if (sendToHost({ type: "start", id: term.id, ...term.hostStart })) {
      host.used = true;
      noteStartSent();
      return;
    }
    attached.delete(term.id);
  }
  waiting.push(term);
  ensureHost();
}

function detachTerminal(term: PtyTerminal): void {
  attached.delete(term.id);
  const at = waiting.indexOf(term);
  if (at >= 0) waiting.splice(at, 1);
  noteTerminalCount();
}

/**
 * The host process. It is started as a fork of this module, so a source checkout and a compiled
 * one use the same code and the compiled file already ships in `dist/`.
 */
function runPtyHost(): void {
  const send = (message: HostReply): void => {
    try { process.send?.(message); } catch { /* the parent is gone; the disconnect handler cleans up */ }
  };
  const pty = loadPty();
  if (!pty) {
    send({ type: "fatal", message: "node-pty is not available in the terminal host process." });
    process.exit(1);
    return;
  }
  const terminals = new Map<string, IPty>();
  let shuttingDown = false;
  const killAll = (): void => {
    for (const child of terminals.values()) {
      try { child.kill(); } catch { /* already gone */ }
    }
    terminals.clear();
  };
  const stop = (code: number): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    killAll();
    process.exit(code);
  };
  process.on("message", (raw: unknown) => {
    if (!raw || typeof raw !== "object") return;
    const message = raw as HostRequest;
    switch (message.type) {
      case "ping":
        send({ type: "pong", seq: message.seq });
        return;
      case "shutdown":
        stop(0);
        return;
      case "start": {
        if (typeof message.id !== "string" || !message.id || terminals.has(message.id)) {
          send({ type: "start-error", id: String(message.id ?? ""), message: "The terminal id is missing or already in use." });
          return;
        }
        try {
          const env: Record<string, string> = {};
          for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
          for (const [key, value] of Object.entries(message.env ?? {})) env[key] = String(value);
          const child = pty.spawn(message.file, message.args ?? [], {
            cwd: message.cwd,
            cols: dimension(message.cols, 80),
            rows: dimension(message.rows, 24),
            name: "xterm-256color",
            env,
          });
          terminals.set(message.id, child);
          child.onData((text) => send({ type: "data", id: message.id, text }));
          child.onExit(({ exitCode }) => {
            terminals.delete(message.id);
            send({ type: "exit", id: message.id, code: exitCode });
          });
          send({ type: "started", id: message.id, pid: child.pid });
        } catch (error) {
          send({
            type: "start-error",
            id: message.id,
            message: `Failed to start terminal shell "${String(message.file)}" in "${String(message.cwd)}": ${messageOf(error)}`,
          });
        }
        return;
      }
      case "write": {
        try { terminals.get(message.id)?.write(message.text); } catch { /* the shell exited between the check and the write */ }
        return;
      }
      case "resize": {
        try { terminals.get(message.id)?.resize(message.cols, message.rows); } catch { /* keeping the old size is the contract */ }
        return;
      }
      case "close": {
        const child = terminals.get(message.id);
        terminals.delete(message.id);
        try { child?.kill(); } catch { /* already gone */ }
        return;
      }
    }
  });
  // A closed channel means the service is gone (normal exit, crash or a forced stop). The shells
  // belong to this process, so they are closed here rather than left behind.
  process.on("disconnect", () => stop(0));
  process.on("SIGTERM", () => stop(0));
  process.on("SIGINT", () => stop(0));
  process.on("exit", killAll);
  send({ type: "ready", pid: process.pid });
}

/** What a subscriber hears: the block the shell just wrote and the cursor after it. */
export type TerminalListener = (chunk: string, cursor: number) => void;

function isFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/** How the shell list is discovered. The defaults read this process; tests inject their own. */
export interface ShellProbe {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Whether a path is an existing file. */
  isFile?: (candidate: string) => boolean;
}

interface Probe {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  isFile: (candidate: string) => boolean;
  /** The probed platform's path rules, so a test can probe the other one. */
  paths: path.PlatformPath;
}

function probeOf(probe: ShellProbe = {}): Probe {
  const platform = probe.platform ?? process.platform;
  return {
    platform,
    env: probe.env ?? process.env,
    isFile: probe.isFile ?? isFile,
    paths: platform === "win32" ? path.win32 : path.posix,
  };
}

/** Resolve a bare executable name against PATH; Git Bash PATH entries are Windows paths already. */
function findOnPath(name: string, { env, platform, isFile: exists, paths }: Probe): string | null {
  const rawPath = env.PATH ?? "";
  const separator = platform === "win32" ? ";" : ":";
  const extensions = platform === "win32"
    ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [""];
  const hasExtension = /\.[^\\/]+$/.test(name);
  for (const entry of rawPath.split(separator)) {
    const dir = entry.replace(/^"|"$/g, "").trim();
    if (!dir) continue;
    for (const extension of hasExtension ? [""] : extensions) {
      const candidate = paths.resolve(dir, name + extension);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

function firstFile(candidates: (string | null)[], exists: (candidate: string) => boolean): string | null {
  for (const candidate of candidates) {
    if (candidate && exists(candidate)) return candidate;
  }
  return null;
}

/** The shell family (powershell, bash, wsl, cmd, posix), exposed to clients as `kind`; nothing groups on it. */
export type ShellKind = "powershell" | "bash" | "wsl" | "cmd" | "posix";

/**
 * One shell this machine actually has. `file` is always absolute: node-pty
 * resolves relative executable names against a PATH it reads itself and fails
 * with an empty path on some builds.
 */
export interface ShellInfo {
  /** What the panel sends back as `shell` when it starts a terminal. */
  id: string;
  label: string;
  file: string;
  args: string[];
  kind: ShellKind;
}

function argsFor(file: string): string[] {
  const base = path.basename(file).toLowerCase();
  if (base === "sh" || base === "sh.exe" || base.endsWith("bash") || base.endsWith("bash.exe") ||
      base === "zsh" || base === "zsh.exe" || base === "fish" || base === "fish.exe") {
    // A login shell, so the user's own profile (and prompt) loads.
    return ["-l"];
  }
  if (base === "powershell" || base === "powershell.exe" || base === "pwsh" || base === "pwsh.exe") {
    // -NoLogo keeps the banner out; the profile still loads (never -NoProfile).
    return ["-NoLogo"];
  }
  return [];
}

function kindOf(file: string): ShellKind {
  const base = path.basename(file).toLowerCase();
  if (base === "pwsh" || base === "pwsh.exe" || base === "powershell" || base === "powershell.exe") return "powershell";
  if (base === "wsl" || base === "wsl.exe") return "wsl";
  if (base === "cmd" || base === "cmd.exe") return "cmd";
  if (base === "sh" || base === "sh.exe" || base.endsWith("bash") || base.endsWith("bash.exe") ||
      base === "zsh" || base === "zsh.exe" || base === "fish" || base === "fish.exe") {
    return "bash";
  }
  return "posix";
}

/** The id a POSIX shell gets: its own name, without an extension. */
function shellId(file: string, paths: path.PlatformPath = path): string {
  return paths.basename(file).replace(/\.exe$/i, "").toLowerCase();
}

/** PowerShell 7 first, then Windows PowerShell, Git Bash, WSL and cmd; only what is installed. */
function windowsShells(probe: Probe): ShellInfo[] {
  const shells: ShellInfo[] = [];
  const system32 = probe.paths.join(probe.env.SystemRoot ?? "C:\\Windows", "System32");
  const add = (id: string, label: string, file: string | null, kind: ShellKind) => {
    if (file) shells.push({ id, label, file, args: argsFor(file), kind });
  };
  add("pwsh", "PowerShell 7", findOnPath("pwsh", probe), "powershell");
  add("powershell", "Windows PowerShell", findOnPath("powershell.exe", probe)
    ?? firstFile([probe.paths.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe")], probe.isFile), "powershell");
  add("git-bash", "Git Bash", findOnPath("bash", probe) ?? firstFile([
    "C:\\Program Files\\Git\\bin\\bash.exe",
    probe.env["ProgramFiles(x86)"] ? probe.paths.join(probe.env["ProgramFiles(x86)"], "Git", "bin", "bash.exe") : null,
    probe.env.LOCALAPPDATA ? probe.paths.join(probe.env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe") : null,
  ], probe.isFile), "bash");
  add("wsl", "WSL", findOnPath("wsl.exe", probe) ?? firstFile([probe.paths.join(system32, "wsl.exe")], probe.isFile), "wsl");
  add("cmd", "Command Prompt", findOnPath("cmd.exe", probe) ?? firstFile([probe.paths.join(system32, "cmd.exe")], probe.isFile), "cmd");
  return shells;
}

/** The user's own `$SHELL` first, then zsh, bash and fish from PATH. */
function posixShells(probe: Probe): ShellInfo[] {
  const shells: ShellInfo[] = [];
  const seen = new Set<string>();
  const add = (file: string | null) => {
    if (!file) return;
    const id = shellId(file, probe.paths);
    if (seen.has(id)) return;
    seen.add(id);
    shells.push({ id, label: probe.paths.basename(file), file, args: argsFor(file), kind: "posix" });
  };
  const fromEnv = probe.env.SHELL;
  if (fromEnv && probe.isFile(fromEnv)) add(fromEnv);
  for (const name of ["zsh", "bash", "fish"]) add(findOnPath(name, probe));
  return shells;
}

/** Every shell this machine has, most preferred first; the first entry is the default. */
export function listShells(probe: ShellProbe = {}): ShellInfo[] {
  const resolved = probeOf(probe);
  return resolved.platform === "win32" ? windowsShells(resolved) : posixShells(resolved);
}

/**
 * Pick the shell a terminal starts: one of `listShells()`'s ids, an absolute
 * path, or nothing at all for the default (the first entry).
 */
export function resolveShell(requested?: string, probe: ShellProbe = {}): ShellInfo {
  const resolved = probeOf(probe);
  const shells = listShells(probe);
  const wanted = requested === undefined ? "" : String(requested).trim();
  if (requested !== undefined && !wanted) throw new Error("Terminal shell override was empty.");
  if (!wanted) {
    const first = shells[0];
    if (!first) throw new Error("No shell was found on this machine, so the terminal cannot start one.");
    return first;
  }
  const known = shells.find((shell) => shell.id === wanted);
  if (known) return known;
  if (wanted.includes("/") || wanted.includes("\\")) {
    const file = resolved.paths.resolve(wanted);
    if (resolved.isFile(file)) {
      return {
        id: shellId(file, resolved.paths),
        label: resolved.paths.basename(file),
        file,
        args: argsFor(file),
        kind: kindOf(file),
      };
    }
    throw new Error(`Terminal shell "${wanted}" was not found.`);
  }
  const ids = shells.map((shell) => shell.id).join(", ");
  throw new Error(`Terminal shell "${wanted}" is not one of the shells on this machine: ${ids || "none"}.`);
}

function dimension(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_DIMENSION) return fallback;
  return value;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A shell running in a real pty. Output keeps its ANSI escapes: the page renders
 * it with xterm, so cleaning them here would break colors and cursor moves.
 * The public shape mirrors the pipe-based `Terminal` so the server can swap it in.
 */
export interface PtyOptions {
  cols?: number;
  rows?: number;
  shell?: string;
  /** Whether the shell shows Nexon's own coloured prompt. Default: true */
  prompt?: boolean;
}

export class PtyTerminal {
  readonly id = crypto.randomBytes(6).toString("hex");
  name: string;
  readonly cwd: string;
  readonly owner: string;
  /** The shell's pid, once the host reports it; null while it is starting. */
  pid: number | null = null;
  onExit?: (code: number) => void;

  /** What the host spawns for this terminal (set once in the constructor). */
  readonly hostStart: PtyStartSpec;
  /** The shell this terminal runs, as its id in `listShells()`. */
  private readonly shellId: string;
  private chunks: string[] = [];
  private listeners = new Set<TerminalListener>();
  private exited: number | null = null;
  private exitReported = false;
  private closed = false;
  /** Set when the ring buffer drops old blocks: the caller's cursor no longer lines up. */
  private resetPending = false;
  /** Whether the host has spawned the pty and acknowledged it. */
  private started = false;
  /** Input and resizes that arrived before the host acknowledged the start, in order. */
  private pending: HostRequest[] = [];

  constructor(cwd: string, owner: string, name = "", opts: PtyOptions = {}) {
    if (!loadPty()) {
      throw new Error("node-pty is not available in this process; use the pipe-based Terminal instead.");
    }
    this.cwd = String(cwd);
    this.owner = String(owner);
    this.name = String(name).slice(0, MAX_NAME);

    // The prompt is Nexon's own unless the person turned it off in settings.
    const chosen = resolveShell(opts.shell);
    const shell = withPrompt(chosen, opts.prompt !== false);
    this.shellId = chosen.id;
    this.hostStart = {
      file: shell.file,
      args: shell.args,
      cwd: this.cwd,
      cols: dimension(opts.cols, 80),
      rows: dimension(opts.rows, 24),
      env: { TERM: "xterm-256color", NEXON_SESSION: this.owner },
    };
    // The host starts the shell and reports its pid; the terminal is usable as soon as output
    // arrives, exactly as it was when the pty lived in this process.
    attachTerminal(this);
  }

  /** @internal Whether the host may still start this terminal. */
  hostCanStart(): boolean {
    return !this.closed && this.exited === null;
  }

  /** @internal The host spawned the pty: flush the input that arrived while it started. */
  hostStarted(pid: number | null): void {
    this.pid = pid;
    this.started = true;
    const operations = this.pending.splice(0, this.pending.length);
    for (const operation of operations) sendToHost(operation);
  }

  /** @internal The host could not spawn the shell; show its reason and end the terminal. */
  hostStartFailed(message: string): void {
    this.pending = [];
    this.push(`${message}\r\n`);
    this.reportExit(1);
  }

  /** @internal Output the shell wrote, forwarded by the host unchanged. */
  hostData(text: string): void {
    this.push(text);
  }

  /** @internal The shell ended on its own. */
  hostExited(code: number): void {
    this.reportExit(code);
  }

  /** @internal The host process ended; every shell it owned ended with it. */
  hostLost(): void {
    this.pending = [];
    this.reportExit(1);
  }

  private dispatch(operation: HostRequest): void {
    if (this.exited !== null || this.closed) return;
    if (!this.started) {
      // A page may type as soon as the start response arrives, before the host has spawned the
      // shell. Keep the order; the oldest input is dropped only if that window floods.
      if (this.pending.length >= MAX_PENDING_INPUT) this.pending.shift();
      this.pending.push(operation);
      return;
    }
    sendToHost(operation);
  }

  private push(text: string): void {
    if (!text) return;
    this.chunks.push(text);
    if (this.chunks.length > MAX_CHUNKS) {
      this.chunks.splice(0, this.chunks.length - TRIM_TO);
      this.resetPending = true;
    }
    const cursor = this.chunks.length;
    for (const listener of this.listeners) {
      try {
        listener(text, cursor);
      } catch {
        // A subscriber's own failure must not stop the shell's output from being read.
      }
    }
  }

  /**
   * Hear every block the shell writes from now on; the returned function
   * unsubscribes. The stream route uses this instead of polling.
   */
  onData(listener: TerminalListener): () => void {
    if (typeof listener !== "function") throw new TypeError("A terminal data listener must be a function.");
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private reportExit(code: number): void {
    if (this.exitReported) return;
    this.exitReported = true;
    this.exited = code;
    this.onExit?.(code);
  }

  write(text: string): void {
    if (typeof text !== "string") throw new TypeError("Terminal input must be a string.");
    if (this.exited !== null) return;
    // Raw on purpose: the pty's line discipline does CR/LF handling for us.
    this.dispatch({ type: "write", id: this.id, text });
  }

  resize(cols: number, rows: number): void {
    if (dimension(cols, 0) === 0 || dimension(rows, 0) === 0) return;
    if (this.exited !== null) return;
    this.dispatch({ type: "resize", id: this.id, cols, rows });
  }

  read(after = 0): TerminalSnapshot {
    const numeric = Number(after);
    const start = this.resetPending
      ? 0
      : Number.isFinite(numeric)
        ? Math.max(0, Math.min(Math.trunc(numeric), this.chunks.length))
        : 0;
    const reset = this.resetPending;
    this.resetPending = false;
    return {
      id: this.id,
      name: this.name,
      output: this.chunks.slice(start).join(""),
      cursor: this.chunks.length,
      cwd: this.cwd,
      exit: this.exited,
      reset,
      shell: this.shellId,
    };
  }

  running(): boolean {
    return this.exited === null;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.pending = [];
    // Even before the start is acknowledged: the start message may already be queued in the
    // host, and it needs the matching close so a shell spawned that late is not left running.
    sendToHost({ type: "close", id: this.id });
    // A killed pty may report its exit asynchronously; the caller asked to stop it now.
    this.reportExit(0);
    this.listeners.clear();
    detachTerminal(this);
  }
}

// A forked host evaluates this module too; in that process it becomes the host side. Every other
// import (the server, a test, the pipe-based terminal) only gets the client side above.
if (process.argv.includes(HOST_FLAG) && typeof process.send === "function") {
  runPtyHost();
}
