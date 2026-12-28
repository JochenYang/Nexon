import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { blockedNetworkHosts } from "./policy.js";
import { resolveTrustedBinary } from "./trusted-bin.js";
import { killTaskShell, spawnTaskShell } from "./win-job-runner.js";

export interface BashResult {
  output: string;
  exitCode: number;
  truncated: boolean;
  fullPath?: string;
  timedOut: boolean;
  /** The command was killed because its AbortSignal fired (the person stopped the turn). */
  aborted: boolean;
  durationMs: number;
}

const CORE_ENV = new Set([
  "HOME", "LANG", "LC_ALL", "LC_CTYPE", "LOGNAME", "PATH", "SHELL", "TERM",
  "TMPDIR", "USER", "TZ", "NEXON_HOME", "NEXON_SESSION",
]);
const DEFAULT_EXCLUDES = ["*KEY*", "*SECRET*", "*TOKEN*", "*PASS*", "*CRED*", "*AUTH*", "*COOKIE*", "*PRIVATE*", "*PEM*"];

function globMatch(name: string, pattern: string): boolean {
  const re = new RegExp("^" + pattern.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$", "i");
  return re.test(name);
}

/** Keep secrets out of command output by default: the shell a command runs in is given a filtered environment. */
export function filterEnv(base: NodeJS.ProcessEnv = process.env, policy?: {
  inherit?: string; ignoreDefaultExcludes?: boolean; exclude?: string[]; includeOnly?: string[];
  /** Exact variable names to put back after the exclusions; a value only travels when `base` has it. */
  keep?: string[];
  set?: Record<string, string>;
}): Record<string, string> {
  let out: Record<string, string> = {};
  const inherit = policy?.inherit ?? "all";
  if (inherit === "none") out = {};
  else if (inherit === "core") {
    for (const k of CORE_ENV) if (base[k] !== undefined) out[k] = base[k] as string;
  } else {
    for (const [k, v] of Object.entries(base)) if (v !== undefined) out[k] = v;
  }
  if (policy?.ignoreDefaultExcludes === false) {
    const pats = DEFAULT_EXCLUDES.concat(policy.exclude ?? []);
    out = Object.fromEntries(Object.entries(out).filter(([k]) => !pats.some((p) => globMatch(k, p))));
  } else if (policy?.exclude?.length) {
    out = Object.fromEntries(Object.entries(out).filter(([k]) => !policy.exclude!.some((p) => globMatch(k, p))));
  }
  // A delegated run may need its own provider's `env:` key: those names are let through by exact
  // name only (never as a glob). A keep entry is put back after the caller's own `exclude`, so it
  // overrides that list; everything else the exclusions dropped stays dropped, and a name with no
  // value in `base` is not invented. `includeOnly` still has the last word.
  for (const name of policy?.keep ?? []) {
    const value = base[name];
    if (value !== undefined) out[name] = value;
  }
  if (policy?.includeOnly?.length) {
    out = Object.fromEntries(Object.entries(out).filter(([k]) => policy.includeOnly!.some((p) => globMatch(k, p))));
  }
  for (const [k, v] of Object.entries(policy?.set ?? {})) out[k] = v;
  return out;
}

/** Truncate the middle of long tool output; keep head and tail within `limit`. */
export function truncateMiddle(text: string, limit: number, fullPath?: string): { text: string; truncated: boolean } {
  if (limit <= 0 || text.length <= limit) return { text, truncated: false };
  const digits = String(text.length).length;
  // Choose the most informative marker that still leaves room for head+tail.
  // Candidates from most to least verbose; pick the first that fits. The path alone is worth
  // keeping even when the advice that comes with it does not fit: the whole output is there.
  const candidates = [
    fullPath
      ? `\n…[${"N".repeat(digits)} chars truncated; full output: ${fullPath}; grep that file first, then read the range you need — do not print the whole file]…\n`
      : "",
    fullPath ? `\n…[${"N".repeat(digits)} chars truncated; full output: ${fullPath}]…\n` : "",
    `\n…[${"N".repeat(digits)} chars truncated]…\n`,
    `…[${"N".repeat(digits)}]…`,
    "…",
  ].filter(Boolean);
  let marker = candidates[candidates.length - 1];
  for (const c of candidates) {
    if (c.length + 2 <= limit) { marker = c; break; }
  }
  const budget = Math.max(0, limit - marker.length);
  const head = Math.floor(budget / 2);
  const tail = budget - head;
  const removed = text.length - head - tail;
  const realMarker = marker.includes("N".repeat(digits))
    ? marker.replace("N".repeat(digits), String(removed))
    : marker;
  return { text: `${text.slice(0, head)}${realMarker}${text.slice(-tail)}`, truncated: true };
}

/**
 * Run one bash command detached in its own process group, with a hard timeout.
 * `onOutput` receives each stdout/stderr chunk as it arrives, for a page that shows a long command
 * while it runs; the returned `output` is the whole text either way.
 */
export interface RunBashOptions {
  /** Run without -l so bash skips /etc/profile and ~/.bash_profile (saves ~150ms per read on Windows). */
  nonLogin?: boolean;
}

export function runBash(
  command: string,
  workdir: string,
  timeoutS: number,
  env: Record<string, string>,
  signal?: AbortSignal,
  onOutput?: (delta: string) => void,
  opts?: RunBashOptions,
): Promise<BashResult> {
  // The permission gate refuses a blocked destination before it gets here, but this runner is also
  // the public entry point and the terminal's shell call: a host the operator's allowlist does not
  // name is refused here too, so no caller can reach it by skipping the gate. The command text is
  // what can be read; a host a script computes is a limit noted with the allowlist itself.
  const blocked = blockedNetworkHosts(command);
  if (blocked.length > 0) {
    const list = blocked.map((host) => `"${host}"`).join(", ");
    return Promise.resolve({
      output: `[nexon] network access blocked: ${list} is not on the network allowlist (NEXON_NETWORK_ALLOWLIST); nothing was run. Add the host there to allow it.`,
      exitCode: 126,
      truncated: false,
      timedOut: false,
      aborted: false,
      durationMs: 0,
    });
  }
  // A turn stopped before the shell starts must not run the command: a spawn a few milliseconds
  // later would still write files for a request the person already stopped.
  if (signal?.aborted) {
    return Promise.resolve({
      output: "[nexon] the turn was interrupted; nothing was run.",
      exitCode: 130,
      truncated: false,
      timedOut: false,
      aborted: true,
      durationMs: 0,
    });
  }
  // A `bash.exe` dropped in the workdir must never be the one that runs. The
  // absolute path is resolved from the process PATH, not from the model's cwd.
  let shell: string;
  try {
    shell = resolveTrustedBinary("bash", workdir);
  } catch (err) {
    return Promise.resolve({
      output: err instanceof Error ? err.message : String(err),
      exitCode: 127,
      truncated: false,
      timedOut: false,
      aborted: false,
      durationMs: 0,
    });
  }
  const t0 = Date.now();
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnTaskShell(shell, command, workdir, env, undefined, opts?.nonLogin !== true);
    } catch (err) {
      resolve({
        output: err instanceof Error ? err.message : String(err),
        exitCode: 126,
        truncated: false,
        timedOut: false,
        aborted: false,
        durationMs: Date.now() - t0,
      });
      return;
    }
    let out = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const onStdout = (d: Buffer | string) => {
      if (settled) return;
      const text = d.toString();
      out += text;
      onOutput?.(text);
    };
    const onStderr = (d: Buffer | string) => {
      if (settled) return;
      const text = d.toString();
      out += text;
      onOutput?.(text);
    };
    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);

    /**
     * End what this command started, not just its shell. On Windows, spawnTaskShell places the
     * shell in a Job Object while it is still suspended; killing the host closes the Job handle
     * and the kernel ends every descendant, including detached grandchildren. The plain-bash
     * fallback when the host is unavailable still uses taskkill /T.
     *
     * Nothing is signalled once the shell has ended: the fallback `taskkill` takes a pid as text
     * and cannot tell an ended process from a live one, so a stop that lands in the 150 ms
     * between the shell ending and this command finishing could otherwise end a tree that
     * inherited the number.
     */
    let killing = false;
    const killGroup = () => {
      if (killing) return;
      if (child.exitCode !== null || child.signalCode !== null) return;
      const pid = child.pid;
      if (pid === undefined) return;
      killing = true;
      if (process.platform === "win32") {
        killTaskShell(child);
        return;
      }
      try { process.kill(-pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, Math.max(1, timeoutS) * 1000);
    // The person stopped the turn: only this command's process group dies.
    const onAbort = () => { aborted = true; killGroup(); };
    signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      // Detach from local stdio pipes without killing surviving `nohup ... &` jobs: a background
      // child that keeps stdout open must not keep appending to `out` or firing `onOutput` here.
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.stdout?.resume();
      child.stderr?.resume();
      // Do NOT kill the process group on a normal exit: a background job
      // started with `nohup CMD > LOG 2>&1 &` must survive (the tool's own
      // description advertises it). Only the timeout path kills the group.
      resolve({
        output: out,
        exitCode: code ?? -1,
        truncated: false,
        timedOut,
        aborted,
        durationMs: Date.now() - t0,
      });
    };

    // `exit` fires when the main bash process ends; `close` waits for all piped
    // stdio to close, which a surviving background child would keep open.
    child.on("exit", (code) => {
      // The command is over the moment its shell ends: the drain below belongs to a finished run,
      // so a deadline or a stop that lands during it must not relabel or kill anything.
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      setTimeout(() => finish(code), 150); // brief drain for late stdout/stderr
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({
        output: `bash spawn error: ${err.message}`,
        exitCode: -1,
        truncated: false,
        timedOut: false,
        aborted,
        durationMs: Date.now() - t0,
      });
    });
  });
}
