import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { blockedNetworkHosts } from "./policy.js";
import { resolveTrustedBinary } from "./trusted-bin.js";
import { killTaskShell, spawnTaskShell } from "./win-job-runner.js";
import { MAX_ARTIFACT_BYTES } from "./artifacts.js";

export interface BashResult {
  output: string;
  exitCode: number;
  truncated: boolean;
  fullPath?: string;
  timedOut: boolean;
  /** The command was killed because its AbortSignal fired (the person stopped the turn). */
  aborted: boolean;
  durationMs: number;
  /** Output crossed the spill threshold; `output` is a bounded head/tail preview and the full text went to the file. */
  spilled?: boolean;
  /** Total stdout+stderr characters seen; present once spilling was engaged. */
  totalChars?: number;
  /** The spilled output exceeded MAX_ARTIFACT_BYTES; writing stopped and no artifact can be made from it. */
  exceededArtifactLimit?: boolean;
  /** Why the spill file could not be written; the result still carries a bounded preview. */
  spillError?: string;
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

/** Pick the most informative truncation marker that still leaves room for head+tail. */
function truncationMarker(totalChars: number, limit: number, fullPath?: string): string {
  const digits = String(totalChars).length;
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
  return marker;
}

/** Truncate the middle of long tool output; keep head and tail within `limit`. */
export function truncateMiddle(text: string, limit: number, fullPath?: string): { text: string; truncated: boolean } {
  if (limit <= 0 || text.length <= limit) return { text, truncated: false };
  const digits = String(text.length).length;
  const marker = truncationMarker(text.length, limit, fullPath);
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
 * Build a bounded head/tail preview from the pieces a spill kept in memory. The result never
 * exceeds `limit`; the middle is represented by the same marker `truncateMiddle` uses.
 */
function spillPreview(head: string, tail: string, totalChars: number, limit: number, fullPath?: string): string {
  const digits = String(totalChars).length;
  const marker = truncationMarker(totalChars, limit, fullPath);
  const budget = Math.max(0, limit - marker.length);
  let headLen = Math.min(head.length, Math.ceil(budget / 2), Math.floor(totalChars / 2));
  let tailLen = Math.min(tail.length, budget - headLen, totalChars - headLen);
  if (tailLen < budget - headLen) headLen = Math.min(head.length, budget - tailLen, totalChars - tailLen);
  tailLen = Math.min(tailLen, totalChars - headLen);
  const removed = Math.max(0, totalChars - headLen - tailLen);
  const realMarker = marker.includes("N".repeat(digits))
    ? marker.replace("N".repeat(digits), String(removed))
    : marker;
  return `${head.slice(0, headLen)}${realMarker}${tailLen > 0 ? tail.slice(tail.length - tailLen) : ""}`;
}

/**
 * Run one bash command detached in its own process group, with a hard timeout.
 * `onOutput` receives each stdout/stderr chunk as it arrives, for a page that shows a long command
 * while it runs; the returned `output` is the whole text either way, unless `spill` is set and the
 * output crosses its threshold: then the full text is streamed to `spill.file` and only a bounded
 * head/tail preview stays in memory.
 */
export interface BashSpillOptions {
  /** Total output characters after which the full output goes to `file`; the in-memory result stays bounded. */
  maxOutputChars: number;
  /**
   * Optional UTF-8 byte threshold; spill also starts when the output crosses it. Matches the
   * byte-based inline limits callers apply while keeping the in-memory preview bounded.
   */
  maxOutputBytes?: number;
  /** In-memory budget for the preview marker; Agent passes the published legacy path separately. */
  previewPath?: string;
  /** Destination for the full output while spilling. */
  file: string;
}

export interface RunBashOptions {
  /** Run without -l so bash skips /etc/profile and ~/.bash_profile (saves ~150ms per read on Windows). */
  nonLogin?: boolean;
  spill?: BashSpillOptions;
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
  const spillCfg = opts?.spill && opts.spill.maxOutputChars > 0 && opts.spill.file ? opts.spill : undefined;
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
    let totalChars = 0;
    let totalBytes = 0;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let spilled = false;
    let spillStream: fs.WriteStream | null = null;
    let spillClosed = false;
    let spillFailed = false;
    let spillBytes = 0;
    let exceededArtifactLimit = false;
    let spillError: string | undefined;
    let head = "";
    let tail = "";
    let headBudget = 0;
    let tailBudget = 0;
    let pausedForSpill = false;
    let spillNeedsUnlink = false;
    let spillCreatedHere = false;
    let spillFinalized: Promise<void> | null = null;
    let stdoutEnded = child.stdout === null;
    let stderrEnded = child.stderr === null;
    let finishWaiter: (() => void) | null = null;
    let pipeDrainTimedOut = false;

    const pauseOutput = () => {
      if (pausedForSpill) return;
      pausedForSpill = true;
      child.stdout?.pause();
      child.stderr?.pause();
    };
    const resumeOutput = () => {
      if (!pausedForSpill) return;
      pausedForSpill = false;
      child.stdout?.resume();
      child.stderr?.resume();
    };
    const failSpill = (err: unknown): void => {
      if (!spillFailed) {
        spillFailed = true;
        if (spillError === undefined) spillError = err instanceof Error ? err.message : String(err);
        spillNeedsUnlink = true;
      }
      // Never keep the pipe paused after the spill stream is gone: the child would block on a
      // full pipe until the timeout while its exit code and remaining output are lost.
      resumeOutput();
      try {
        if (spillStream && !spillStream.destroyed) spillStream.destroy();
      } catch {
        // A stream already destroyed by its own error needs no further handling.
      }
    };
    const writeToSpill = (text: string): void => {
      if (!spillStream || spillFailed || spillClosed || exceededArtifactLimit || spillError !== undefined) return;
      const bytes = Buffer.byteLength(text, "utf8");
      if (spillBytes + bytes > MAX_ARTIFACT_BYTES) {
        // The artifact cannot hold this much; stop writing, drop the partial file on finish, and
        // keep only the bounded preview + total length for the caller to degrade with.
        exceededArtifactLimit = true;
        spillNeedsUnlink = true;
        resumeOutput();
        try { spillStream.end(); } catch { /* already closed */ }
        return;
      }
      spillBytes += bytes;
      try {
        if (!spillStream.write(text)) pauseOutput();
      } catch (err) {
        failSpill(err);
      }
    };
    const startSpill = (initial: string): void => {
      spilled = true;
      // Tracks whether this process actually opened/truncated the target file.
      spillCreatedHere = false;
      headBudget = Math.ceil(spillCfg!.maxOutputChars / 2);
      tailBudget = Math.floor(spillCfg!.maxOutputChars / 2);
      head = initial.slice(0, headBudget);
      tail = tailBudget <= 0 ? "" : initial.length > tailBudget ? initial.slice(-tailBudget) : initial;
      try {
        fs.mkdirSync(path.dirname(spillCfg!.file), { recursive: true });
        const stream = fs.createWriteStream(spillCfg!.file, { flags: "w" });
        spillStream = stream;
        stream.on("open", () => { spillCreatedHere = true; });
        stream.on("error", failSpill);
        stream.on("drain", resumeOutput);
        stream.on("close", () => { spillClosed = true; });
        writeToSpill(initial);
      } catch (err) {
        spillFailed = true;
        spillError = err instanceof Error ? err.message : String(err);
      }
    };
    const acceptChunk = (text: string): void => {
      totalChars += text.length;
      totalBytes += Buffer.byteLength(text, "utf8");
      if (!spilled) {
        const withinChars = !spillCfg || out.length + text.length <= spillCfg.maxOutputChars;
        const withinBytes = !spillCfg || spillCfg.maxOutputBytes === undefined || totalBytes <= spillCfg.maxOutputBytes;
        if (withinChars && withinBytes) {
          out += text;
          return;
        }
        const combined = out + text;
        out = "";
        startSpill(combined);
        return;
      }
      if (head.length < headBudget) head += text.slice(0, headBudget - head.length);
      if (tailBudget <= 0) tail = "";
      else if (text.length >= tailBudget) tail = text.slice(-tailBudget);
      else tail = (tail + text).slice(-tailBudget);
      writeToSpill(text);
    };
    const onStdout = (d: Buffer | string) => {
      if (settled) return;
      const text = typeof d === "string" ? d : stdoutDecoder.write(d);
      if (text === "") return;
      acceptChunk(text);
      onOutput?.(text);
    };
    const onStderr = (d: Buffer | string) => {
      if (settled) return;
      const text = typeof d === "string" ? d : stderrDecoder.write(d);
      if (text === "") return;
      acceptChunk(text);
      onOutput?.(text);
    };
    const onStdoutEnd = () => {
      stdoutEnded = true;
      const rest = stdoutDecoder.end();
      if (rest !== "") acceptChunk(rest);
      if (stderrEnded) finishWaiter?.();
    };
    const onStderrEnd = () => {
      stderrEnded = true;
      const rest = stderrDecoder.end();
      if (rest !== "") acceptChunk(rest);
      if (stdoutEnded) finishWaiter?.();
    };
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.stdout?.on("end", onStdoutEnd);
    child.stderr?.on("end", onStderrEnd);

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

    /** Wait for the spill stream to flush and close, so a finished run never resolves mid-write. */
    const closeSpill = (): Promise<void> => {
      if (spillFinalized) return spillFinalized;
      spillFinalized = (async () => {
        const stream = spillStream;
        if (!stream || spillClosed || stream.closed) return;
        if (spillFailed && !stream.destroyed) stream.destroy();
        await new Promise<void>((done) => {
          let settledStream = false;
          const settle = () => {
            if (settledStream) return;
            settledStream = true;
            done();
          };
          stream.once("close", settle);
          stream.once("error", settle);
          try {
            if (!stream.writableEnded && !stream.destroyed) stream.end();
          } catch {
            settle();
          }
        });
      })();
      return spillFinalized;
    };
    const cleanupSpill = (): void => {
      // Never delete a pre-existing file when createWriteStream failed before opening it.
      if (spillNeedsUnlink && spillCreatedHere && spillCfg) {
        try { fs.unlinkSync(spillCfg.file); } catch { /* the write never landed */ }
      }
    };
    const buildResult = (code: number | null): BashResult => {
      const result: BashResult = {
        output: out,
        exitCode: code ?? -1,
        truncated: false,
        timedOut,
        aborted,
        durationMs: Date.now() - t0,
      };
      if (spilled && spillCfg) {
        const usable = !spillFailed && spillError === undefined && !exceededArtifactLimit && !pipeDrainTimedOut;
        result.spilled = true;
        result.totalChars = totalChars;
        result.truncated = true;
        if (exceededArtifactLimit) result.exceededArtifactLimit = true;
        if (spillError !== undefined) result.spillError = spillError;
        if (usable) result.fullPath = spillCfg.file;
        result.output = spillPreview(head, tail, totalChars, spillCfg.maxOutputChars, usable ? (spillCfg.previewPath ?? spillCfg.file) : undefined);
      }
      return result;
    };

    const finish = (code: number | null) => {
      if (settled) return;
      const complete = (): void => {
        if (settled) return;
        settled = true;
        finishWaiter = null;
        // Detach from local stdio pipes without killing surviving `nohup ... &` jobs: a background
        // child that keeps stdout open must not keep appending to `out` or firing `onOutput` here.
        child.stdout?.off("data", onStdout);
        child.stderr?.off("data", onStderr);
        child.stdout?.off("end", onStdoutEnd);
        child.stderr?.off("end", onStderrEnd);
        resumeOutput();
        child.stdout?.resume();
        child.stderr?.resume();
        // Do NOT kill the process group on a normal exit: a background job
        // started with `nohup CMD > LOG 2>&1 &` must survive (the tool's own
        // description advertises it). Only the timeout path kills the group.
        void closeSpill().then(() => {
          cleanupSpill();
          resolve(buildResult(code));
        });
      };
      // Only a pipe still paused at exit can hold unread bytes behind it. An earlier backpressure
      // pause that already drained resumed reading normally, so keep the short 150ms grace then
      // (background children inheriting stdout/stderr must not add a 1.5s delay).
      if (spilled && pausedForSpill && !spillFailed && !exceededArtifactLimit && (!stdoutEnded || !stderrEnded)) {
        // A spill paused by write backpressure can leave unread bytes in the pipes when the
        // command exits. Keep the data listeners attached and resume until both pipes end (or a
        // short grace for background children that inherited them), then close and resolve.
        resumeOutput();
        let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
          timer = undefined;
          // Unread bytes may still sit in a pipe held open by a background child: do not advertise
          // a partial spill file as a complete artifact.
          pipeDrainTimedOut = true;
          spillError = spillError ?? "管道在超时宽限内未排空，输出可能不完整";
          complete();
        }, 1_500);
        timer.unref?.();
        finishWaiter = () => {
          if (!stdoutEnded || !stderrEnded) return;
          if (timer) clearTimeout(timer);
          complete();
        };
        if (stdoutEnded && stderrEnded) {
          if (timer) clearTimeout(timer);
          complete();
        }
        return;
      }
      complete();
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
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.stdout?.off("end", onStdoutEnd);
      child.stderr?.off("end", onStderrEnd);
      if (spilled) spillNeedsUnlink = true;
      void closeSpill().then(() => {
        cleanupSpill();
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
  });
}
