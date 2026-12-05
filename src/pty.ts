import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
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
  readonly pid: number | null;
  onExit?: (code: number) => void;

  private readonly pty: IPty;
  /** The shell this terminal runs, as its id in `listShells()`. */
  private readonly shellId: string;
  private chunks: string[] = [];
  private listeners = new Set<TerminalListener>();
  private exited: number | null = null;
  private exitReported = false;
  private closed = false;
  // Set when the ring buffer drops old blocks: the caller's cursor no longer lines up.
  private resetPending = false;

  constructor(cwd: string, owner: string, name = "", opts: PtyOptions = {}) {
    const pty = loadPty();
    if (!pty) {
      throw new Error("node-pty is not available in this process; use the pipe-based Terminal instead.");
    }
    this.cwd = String(cwd);
    this.owner = String(owner);
    this.name = String(name).slice(0, MAX_NAME);

    // The prompt is Nexon's own unless the person turned it off in settings.
    const chosen = resolveShell(opts.shell);
    const shell = withPrompt(chosen, opts.prompt !== false);
    this.shellId = chosen.id;
    const cols = dimension(opts.cols, 80);
    const rows = dimension(opts.rows, 24);

    let child: IPty;
    try {
      child = pty.spawn(shell.file, shell.args, {
        cwd,
        cols,
        rows,
        name: "xterm-256color",
        env: { ...process.env, TERM: "xterm-256color", NEXON_SESSION: this.owner },
      });
    } catch (error) {
      // Keep the reason actionable (which shell, which folder) without echoing the environment.
      throw new Error(`Failed to start terminal shell "${shell.file}" in "${this.cwd}": ${messageOf(error)}`);
    }
    this.pty = child;
    this.pid = child.pid;
    this.pty.onData((data) => this.push(data));
    this.pty.onExit(({ exitCode }) => this.reportExit(exitCode));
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
    this.pty.write(text);
  }

  resize(cols: number, rows: number): void {
    if (dimension(cols, 0) === 0 || dimension(rows, 0) === 0) return;
    if (this.exited !== null) return;
    try {
      this.pty.resize(cols, rows);
    } catch {
      // The child can exit between the check and the native call; keeping the old size is the contract.
    }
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
    try {
      // Also release node-pty's sockets when the shell already exited on its own.
      this.pty.kill();
    } catch {
      // Already gone; the snapshot below still needs a terminal exit state.
    }
    // A killed pty may report its exit asynchronously; the caller asked to stop it now.
    this.reportExit(0);
    this.listeners.clear();
  }
}
