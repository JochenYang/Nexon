/**
 * The environment block attached to the end of each turn's requests: facts about the machine and
 * folder the model is working in, so it does not have to guess the platform, the date or the git
 * state. It is data, not instructions, and it travels beside the memory block in the trailing
 * context message so the system prompt and the history stay cache-stable.
 */

import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { oneLine, stripControls } from "./text.js";
import { gitEnvironment as trustedGitEnv, resolveTrustedBinary } from "./trusted-bin.js";

/** What the git commands answered: a repository, a folder inside none, or git unavailable. */
export type GitEnvironment =
  | { repo: false }
  | {
    repo: true;
    branch: string;
    status: string[];
    recent: string[];
    /** False when `git status` failed or was cut off, so an empty status is not read as clean. */
    statusKnown?: boolean;
  };

export interface EnvironmentContextOptions {
  workdir: string;
  now?: Date;
  /** A test seam: facts to use, or null when git could not be asked. */
  git?: GitEnvironment | null;
  /** SSH alias when the folder is on a remote host; local platform and git facts do not apply. */
  remote?: string;
  /** The remote shell commands run in; absent means POSIX. */
  remoteShell?: "posix" | "cmd" | "powershell";
  /** Every host bound to the session, default first; when present it replaces the single lines. */
  remotes?: Array<{ name?: string; alias: string; remoteCwd: string; shell?: "posix" | "cmd" | "powershell"; isDefault?: boolean }>;
}

const GIT_TIMEOUT_MS = 1_000;
const MAX_STATUS_LINES = 20;
const MAX_STATUS_CHARS = 1600;

function runGit(workdir: string, args: string[]): { ran: boolean; ok: boolean; stdout: string } {
  let binary: string;
  try {
    // Same rule as every other git call: never a `git` dropped inside the folder the model can
    // write, and no inherited GIT_* location/helper overrides.
    binary = resolveTrustedBinary("git", workdir);
  } catch {
    return { ran: false, ok: false, stdout: "" };
  }
  const result = spawnSync(binary, [
    "-C", path.resolve(workdir),
    "-c", "core.fsmonitor=false",
    "-c", "log.showSignature=false",
    "--no-optional-locks",
    ...args,
  ], {
    // The spawning process's own folder is trusted, not the workdir.
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 64 * 1024,
    env: trustedGitEnv({ GIT_TERMINAL_PROMPT: "0" }, workdir),
  });
  if (result.error) return { ran: false, ok: false, stdout: "" };
  return { ran: true, ok: result.status === 0 && !result.signal, stdout: String(result.stdout ?? "").trim() };
}

/** The branch name from `git status --short --branch`'s first line. */
function branchFromStatus(line: string): string {
  let rest = line.startsWith("## ") ? line.slice(3) : "";
  if (rest.startsWith("No commits yet on ")) rest = rest.slice("No commits yet on ".length);
  else if (rest.startsWith("HEAD (no branch)")) return "HEAD";
  return rest.split("...")[0]?.split(" [")[0]?.trim() || "unknown";
}

const GIT_ENV_CACHE_TTL_MS = 15_000;
const gitEnvCache = new Map<string, { at: number; value: GitEnvironment | null }>();

/**
 * Drop cached git environment facts. Without `workdir` clears every folder. Called after a bash
 * command that may move HEAD, change branches or stage files, and by callers that change refs.
 */
export function invalidateGitEnvironmentCache(workdir?: string): void {
  if (workdir === undefined) {
    gitEnvCache.clear();
    return;
  }
  const key = path.resolve(workdir);
  for (const existing of gitEnvCache.keys()) {
    if (existing === key) gitEnvCache.delete(existing);
  }
}

/** Uncached local git probe; reads three git invocations at most. */
function readGitEnvironment(workdir: string): GitEnvironment | null {
  const inside = runGit(workdir, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ran) return null;
  if (!inside.ok || inside.stdout !== "true") return { repo: false };
  // Branch and status travel in one command; log is the only other read.
  const status = runGit(workdir, ["status", "--short", "--branch", "--untracked-files=normal"]);
  const log = runGit(workdir, ["log", "-3", "--oneline"]);
  const rows = status.ok && status.stdout ? status.stdout.split(/\r?\n/) : [];
  const branchLine = rows[0]?.startsWith("## ") ? rows.shift() : undefined;
  return {
    repo: true,
    branch: branchLine ? branchFromStatus(branchLine) : "unknown",
    status: status.ok ? rows : [],
    recent: log.ok && log.stdout ? log.stdout.split(/\r?\n/).slice(0, 3) : [],
    statusKnown: status.ok,
  };
}

/**
 * Reads local git facts with a 15s TTL cache. Running 3 git processes on every model round
 * blocked the event loop for 50-70ms per round; branch and dirty files are refreshed on a TTL
 * and after git-mutating shell commands instead.
 */
export function gitEnvironment(workdir: string): GitEnvironment | null {
  const key = path.resolve(workdir);
  const now = Date.now();
  const hit = gitEnvCache.get(key);
  if (hit && now - hit.at < GIT_ENV_CACHE_TTL_MS) return hit.value;
  const value = readGitEnvironment(workdir);
  gitEnvCache.set(key, { at: now, value });
  if (gitEnvCache.size > 64) {
    for (const [k, entry] of gitEnvCache) {
      if (now - entry.at >= GIT_ENV_CACHE_TTL_MS) gitEnvCache.delete(k);
    }
  }
  return value;
}

/**
 * Removes any tag spelling from a data field: `<` and `>` are written as entities, so no input can
 * open or close the block, and there is no fixed number of cleaning passes a crafted spelling could
 * outlast. Controls are removed first and the input is bounded before it grows.
 */
function cleanText(value: string, maxChars: number): string {
  return stripControls(value).slice(0, maxChars).replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function cleanLine(value: string, maxChars = 200): string {
  return oneLine(cleanText(value, maxChars)).slice(0, maxChars);
}

/** A status row keeps its leading XY columns: ` M file` (unstaged) and `M  file` (staged) differ. */
function cleanStatusLine(value: string): string {
  return cleanText(value, 200).replace(/[ \t]+$/, "");
}

function localDate(now: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function gitLines(git: Extract<GitEnvironment, { repo: true }>): string[] {
  const lines = [`Git: branch ${cleanLine(git.branch, 120)}`];
  const status = git.status.map(cleanStatusLine).filter(Boolean);
  if (git.statusKnown === false) {
    lines.push("Working tree: unavailable");
  } else if (status.length === 0) {
    lines.push("Working tree: clean");
  } else {
    const kept: string[] = [];
    let used = 0;
    for (const line of status.slice(0, MAX_STATUS_LINES)) {
      if (used + line.length + 1 > MAX_STATUS_CHARS) break;
      kept.push(line);
      used += line.length + 1;
    }
    lines.push("Working tree changes (git status --short):", ...kept);
    if (status.length > kept.length) lines.push(`… (${status.length - kept.length} more changed entries)`);
  }
  const recent = git.recent.map((line) => cleanLine(line, 160)).filter(Boolean);
  if (recent.length > 0) lines.push("Recent commits:", ...recent);
  return lines;
}

/** The trailing context block for one request; it never throws when git is missing or slow. */
export function environmentContextText(options: EnvironmentContextOptions): string {
  const date = localDate(options.now ?? new Date());
  if (options.remotes && options.remotes.length > 0) {
    const shellName = (shell: string | undefined) => shell === "cmd" ? "cmd" : shell === "powershell" ? "PowerShell" : "bash -lc";
    const rows = options.remotes.map((remote) => {
      const label = remote.name ? `${remote.name} (${remote.alias})` : remote.alias;
      return `${remote.isDefault ? "default: " : ""}${label} — ${remote.remoteCwd} [${shellName(remote.shell)}]`;
    });
    const defaultOne = options.remotes[0]!;
    return [
      "<nexon:environment>",
      "Automatic context about this machine and folder, not part of the person's message.",
      `SSH hosts (${options.remotes.length}):`,
      ...rows,
      `Date: ${date} (local to this machine; the remote clock may differ)`,
      "Platform and git: not read locally; run git or uname through bash for the default remote host.",
      `Bash and the file tools use the default host ${cleanLine(defaultOne.alias, 120)} in ${cleanLine(defaultOne.remoteCwd, 400)}; ssh_exec, ssh_read and ssh_write accept host for another binding.`,
      "</nexon:environment>",
    ].join("\n");
  }
  if (options.remote) {
    const shellLine = options.remoteShell === "cmd"
      ? "Shell: cmd on the remote host"
      : options.remoteShell === "powershell"
        ? "Shell: PowerShell on the remote host"
        : "Shell: bash -lc on the remote host";
    return [
      "<nexon:environment>",
      "Automatic context about this machine and folder, not part of the person's message.",
      `Working folder (SSH host ${cleanLine(options.remote, 120)}): ${cleanLine(options.workdir, 400)}`,
      shellLine,
      `Date: ${date} (local to this machine; the remote clock may differ)`,
      "Platform and git: not read locally; run git or uname through bash for the remote host.",
      "</nexon:environment>",
    ].join("\n");
  }
  const git = options.git !== undefined ? options.git : gitEnvironment(options.workdir);
  return [
    "<nexon:environment>",
    "Automatic context about this machine and folder, not part of the person's message.",
    `Working folder: ${cleanLine(options.workdir, 400)}`,
    `Platform: ${process.platform} ${process.arch}`,
    `OS: ${cleanLine(os.release(), 80)}`,
    "Shell: bash -lc",
    `Date: ${date}`,
    ...(git ? (git.repo ? gitLines(git) : ["Git: not a repository"]) : ["Git: unavailable"]),
    "</nexon:environment>",
  ].join("\n");
}
