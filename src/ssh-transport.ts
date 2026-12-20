/**
 * Talking to one already-configured SSH host: a bounded probe and one remote command at a time.
 *
 * The alias is the word the person already uses with `ssh`; its host, user, port, jump host and
 * identity file all come from OpenSSH's own configuration. This layer adds what that configuration
 * cannot decide for an agent:
 *
 *  - no password prompt is ever expected (`BatchMode=yes`), so a host that needs one fails fast
 *    instead of leaving a turn waiting on input nobody can give;
 *  - an unknown host key is a failure, never something to accept on the person's behalf;
 *  - every connection attempt is short, single-shot and killable, and the output is bounded.
 *
 * A remote command runs in the folder it was asked for, under a login shell there, exactly as the
 * local bash tool runs one here. Nothing about the result is trusted beyond what it says: a
 * missing probe answer, an unknown exit and a connection failure are three different answers.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** What a remote command was ultimately able to say. */
export type SshOutcome = "completed" | "invalid" | "unavailable" | "timeout" | "aborted" | "connection-failed";

/** Why a connection itself did not happen, when that is what the answer says. */
export type SshFailureKind = "host-key" | "auth" | "dns" | "timeout" | "unreachable" | "connection-failed";

export interface SshRunResult {
  outcome: SshOutcome;
  /** The remote command's own exit code; null when no remote command ran to completion. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  /** A short, human-readable reason for every outcome except a plain completion. */
  detail?: string;
  /** The connection failure, when the outcome is one. */
  failure?: SshFailureKind;
}

/** What one invocation of the `ssh` program came back with, before any interpretation. */
export interface SshRawResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: string;
}

export type SshRunner = (
  args: string[],
  options: { timeoutMs: number; signal?: AbortSignal },
) => Promise<SshRawResult>;

/** A destination word: an alias, a host name, an address, or `user@host`. Never an option. */
const DESTINATION = /^[A-Za-z0-9._-]+(@[A-Za-z0-9._-]+)?$/;

export function isSshDestination(value: string): boolean {
  return DESTINATION.test(value) && !value.startsWith("-");
}

/** The shell a remote connection runs its commands in; absent on a connection means POSIX. */
export type SshShell = "posix" | "cmd" | "powershell";

export const SSH_SHELLS: readonly SshShell[] = ["posix", "cmd", "powershell"];

/** Whether a value names a remote shell this client knows how to drive. */
export function isSshShell(value: unknown): value is SshShell {
  return value === "posix" || value === "cmd" || value === "powershell";
}

/** One resolved remote host a session may run on, with the transport fields it needs. */
export interface SshTarget {
  /** Saved connection id, when the target came from the connection registry. */
  id?: string;
  /** Display name of the connection, for prompts and the `host` tool argument. */
  name?: string;
  alias: string;
  remoteCwd: string;
  port?: number;
  identityFile?: string;
  password?: string;
  shell?: SshShell;
  /** True for the session's default host: bash and the file tools use it. */
  isDefault?: boolean;
}

export interface SshTransportOptions {
  /** Program to run for `ssh`; by default the one on PATH. */
  sshPath?: string;
  /** Port for a literal destination; an alias takes its port from ssh's own configuration. */
  port?: number;
  /** Private key file to offer (`-i`); its passphrase stays with the agent, never typed here. */
  identityFile?: string;
  /**
   * Password authentication. Present means the ssh2 channel is used instead of the system
   * `ssh` program, because OpenSSH in batch mode cannot take a password. The host key is
   * checked against `~/.ssh/known_hosts` and an unknown one fails, never prompts.
   */
  password?: string;
  /** Passphrase for `identityFile` when the system-ssh path is not used. */
  passphrase?: string;
  /** An ssh config file to read instead of the default. */
  configPath?: string;
  /** How long one invocation may run, in milliseconds; clamped to the bounds below. */
  timeoutMs?: number;
  /** Stops the invocation: the local `ssh` process is ended, and the remote command with it if it is still starting. */
  signal?: AbortSignal;
  /** The shell the far side runs the command in; absent (or unsettled) means POSIX. */
  shell?: SshShell;
  /** Overrides how `ssh` is run; the seam tests use, and the one a future session transport shares. */
  runner?: SshRunner;
}

/** What a probe of one host concluded. `ok` means the host answered and ran the marker command. */
export type SshProbeStatus =
  | "ok"
  | "invalid"
  | "unavailable"
  | "timeout"
  | "aborted"
  | "host-key-unverified"
  | "auth-failed"
  | "dns-failed"
  | "unreachable"
  | "failed";

export interface SshProbeResult {
  alias: string;
  status: SshProbeStatus;
  durationMs: number;
  stdout: string;
  stderr: string;
  /** Why, when there is a short answer worth showing. */
  detail?: string;
}

/** Printed by the probe command, so a shell that answers something else is not mistaken for ours. */
export const SSH_PROBE_MARKER = "nexon-ssh-probe-ok-v1";

const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const MAX_COMMAND_TIMEOUT_MS = 600_000;
const MAX_PROBE_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_CHARS = 1024 * 1024;
const MAX_COMMAND_CHARS = 100_000;

function clampTimeout(value: number | undefined, fallback: number, ceiling: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(Math.floor(value), ceiling);
}

function withDetail(result: SshRunResult, detail: string): SshRunResult {
  return { ...result, detail };
}

/** A name a destination or a line of text may not carry into a call: control characters and NUL. */
function hasControls(value: string): boolean {
  // eslint-disable-next-line no-control-regex -- the class is the point: control characters by range.
  return /[\u0000-\u001f\u007f]/.test(value);
}

/** Whether a path can be a remote working directory here: absolute, and one line of text. */
export function isRemoteCwd(value: string): boolean {
  return typeof value === "string" && value.startsWith("/") && !hasControls(value);
}

/** Whether a path can be a remote working directory on a Windows shell (cmd / PowerShell). */
export function isWindowsRemoteCwd(value: string): boolean {
  return typeof value === "string" && /^[A-Za-z]:[\\/]/.test(value) && !hasControls(value);
}

/** Wraps a string as one POSIX shell word. */
export function posixQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Wraps a string as one cmd word: double quotes, embedded quotes doubled per cmd rules. */
export function cmdQuote(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

/** Wraps a string as one PowerShell single-quoted word. */
export function powershellQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * The one remote command line that runs `command` in `remoteCwd` under `shell`;
 * null when either cannot be placed. POSIX keeps its historical spelling byte for byte.
 */
export function buildRemoteCommand(remoteCwd: string, command: string, shell: SshShell = "posix"): string | null {
  if (typeof command !== "string" || !command.trim() || command.length > MAX_COMMAND_CHARS || command.includes("\0")) return null;
  if (shell === "cmd") {
    if (!isWindowsRemoteCwd(remoteCwd)) return null;
    return `cd /d ${cmdQuote(remoteCwd)} && ${command}`;
  }
  if (shell === "powershell") {
    if (!isWindowsRemoteCwd(remoteCwd)) return null;
    return `Set-Location -LiteralPath ${powershellQuote(remoteCwd)}; ${command}`;
  }
  if (!isRemoteCwd(remoteCwd)) return null;
  return `cd -- ${posixQuote(remoteCwd)} && exec bash -lc ${posixQuote(command)}`;
}

/**
 * The `ssh` words every call starts with. The connection is single-shot, never prompts, and never
 * trusts a host key on the person's behalf; the timeout OpenSSH itself applies is the call's own,
 * clamped to whole seconds.
 */
function sshBaseArgs(options: SshTransportOptions, timeoutMs: number): string[] {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  const port = options.port !== undefined && Number.isInteger(options.port) && options.port >= 1 && options.port <= 65535 ? options.port : null;
  const identity = options.identityFile && !/[\u0000-\u001f\u007f]/.test(options.identityFile) ? options.identityFile : null;
  return [
    ...(options.configPath ? ["-F", options.configPath] : []),
    ...(port ? ["-p", String(port)] : []),
    ...(identity ? ["-i", identity, "-o", "IdentitiesOnly=yes"] : []),
    "-o", "BatchMode=yes",
    "-o", `ConnectTimeout=${seconds}`,
    "-o", "ConnectionAttempts=1",
    "-o", "StrictHostKeyChecking=yes",
    "-o", "LogLevel=ERROR",
  ];
}

/** The full word list for one remote command, destination first. */
export function sshCommandArgs(
  alias: string,
  remoteCommand: string,
  options: SshTransportOptions = {},
  timeoutMs = clampTimeout(options.timeoutMs, DEFAULT_COMMAND_TIMEOUT_MS, MAX_COMMAND_TIMEOUT_MS),
): string[] {
  const bounded = clampTimeout(timeoutMs, DEFAULT_COMMAND_TIMEOUT_MS, MAX_COMMAND_TIMEOUT_MS);
  return [...sshBaseArgs(options, bounded), alias, remoteCommand];
}

/** What an `ssh` failure on stderr says went wrong, in the order that decides between them. */
export function classifySshFailure(stderr: string): SshFailureKind {
  const text = String(stderr ?? "");
  if (/host key verification failed|remote host identification has changed|no such host key|host key.*(?:mismatch|changed)/i.test(text)) return "host-key";
  if (/permission denied/i.test(text)) return "auth";
  if (/could not resolve hostname|name or service not known|temporary failure in name resolution|nodename nor servname|no such host/i.test(text)) return "dns";
  if (/connection timed out|operation timed out|timed out/i.test(text)) return "timeout";
  if (/connection refused|network is unreachable|no route to host/i.test(text)) return "unreachable";
  return "connection-failed";
}

/**
 * Whether a 255 answer is OpenSSH failing to connect, or the remote command itself exiting 255.
 * OpenSSH reports its own failures with these openings; a command's output is its own.
 */
function isSshTransportFailure(stderr: string): boolean {
  const text = String(stderr ?? "");
  return classifySshFailure(text) !== "connection-failed"
    || /^\s*(?:ssh:|kex_exchange_identification:|sign_and_send_pubkey:|connection (?:closed|reset)\b|.*connection closed by .*host)/i.test(text);
}

function failureDetail(kind: SshFailureKind): string {
  switch (kind) {
    case "host-key": return "the host's key is not trusted yet; connect once by hand (or from a terminal) to verify it, then try again";
    case "auth": return "the host refused the key or account offered; no password prompt is used here";
    case "dns": return "the host name could not be resolved";
    case "timeout": return "the host did not answer in time";
    case "unreachable": return "the host could not be reached";
    default: return "the connection failed before the command ran";
  }
}

/** Runs `ssh` once and reports what came back, bounded in time and in output. */
function defaultRunner(
  args: string[],
  options: { timeoutMs: number; signal?: AbortSignal; sshPath?: string },
): Promise<SshRawResult> {
  const timeoutMs = Math.max(1, options.timeoutMs);
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let stdout = "";
    let stderr = "";
    let child: ReturnType<typeof spawn>;
    const finish = (partial: Partial<SshRawResult>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        code: partial.code ?? null,
        stdout,
        stderr,
        timedOut,
        aborted,
        ...partial,
      });
    };
    const kill = (): void => {
      try { child?.kill(); } catch { /* already gone */ }
    };
    const onAbort = (): void => {
      aborted = true;
      kill();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      child = spawn(options.sshPath ?? "ssh", args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      finish({ code: null, spawnError: error instanceof Error ? error.message : String(error) });
      return;
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk.toString("utf8").slice(0, MAX_OUTPUT_CHARS - stdout.length);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += chunk.toString("utf8").slice(0, MAX_OUTPUT_CHARS - stderr.length);
    });
    child.on("error", (error) => finish({ code: null, spawnError: error.message }));
    child.on("close", (code) => finish({ code }));
  });
}

function invalidResult(detail: string): SshRunResult {
  return { outcome: "invalid", exitCode: null, stdout: "", stderr: "", timedOut: false, aborted: false, durationMs: 0, detail };
}

/**
 * Runs one command on the host named by `alias`, in `remoteCwd` there. The command is handed to a
 * login shell on the far side; the result keeps its own exit code and output. A connection failure
 * is reported as its own outcome, so a remote command that happened to exit 255 is not confused
 * with one that never ran.
 */
export async function runSshCommand(
  alias: string,
  remoteCwd: string,
  command: string,
  options: SshTransportOptions = {},
): Promise<SshRunResult> {
  if (!isSshDestination(alias)) return invalidResult(`"${alias}" is not a destination ssh would accept`);
  const shell = isSshShell(options.shell) ? options.shell : "posix";
  const remote = buildRemoteCommand(remoteCwd, command, shell);
  if (remote === null) {
    const placeable = shell === "posix" ? isRemoteCwd(remoteCwd) : isWindowsRemoteCwd(remoteCwd);
    return invalidResult(
      !placeable
        ? "the remote folder must be an absolute path on the host"
        : "the command is empty or too long to send",
    );
  }
  if (options.signal?.aborted) {
    return { outcome: "aborted", exitCode: null, stdout: "", stderr: "", timedOut: false, aborted: true, durationMs: 0, detail: "stopped before it started" };
  }
  const timeoutMs = clampTimeout(options.timeoutMs, DEFAULT_COMMAND_TIMEOUT_MS, MAX_COMMAND_TIMEOUT_MS);
  const started = Date.now();
  // Password authentication goes through ssh2: OpenSSH in batch mode cannot take a password,
  // and a prompt nobody can answer is worse than a channel with the same bounds.
  if (options.password) {
    return runSsh2Command(alias, remote, { ...options, password: options.password }, timeoutMs, started);
  }
  const args = sshCommandArgs(alias, remote, options, timeoutMs);
  let raw: SshRawResult;
  try {
    raw = await (options.runner ?? ((words, run) => defaultRunner(words, { ...run, sshPath: options.sshPath })))(args, { timeoutMs, signal: options.signal });
  } catch (error) {
    raw = {
      code: null, stdout: "", stderr: "", timedOut: false, aborted: false,
      spawnError: error instanceof Error ? error.message : String(error),
    };
  }
  const durationMs = Date.now() - started;
  const base: SshRunResult = {
    outcome: "completed",
    exitCode: raw.code,
    stdout: raw.stdout,
    stderr: raw.stderr,
    timedOut: raw.timedOut,
    aborted: raw.aborted,
    durationMs,
  };
  if (raw.spawnError) return withDetail({ ...base, outcome: "unavailable", exitCode: null }, `ssh could not be started: ${raw.spawnError}`);
  if (raw.aborted || options.signal?.aborted) return withDetail({ ...base, outcome: "aborted", exitCode: null }, "stopped");
  if (raw.timedOut) return withDetail({ ...base, outcome: "timeout", exitCode: null }, `no answer within ${Math.round(timeoutMs / 1000)}s`);
  if (raw.code === 255 && isSshTransportFailure(raw.stderr)) {
    const failure = classifySshFailure(raw.stderr);
    return withDetail({ ...base, outcome: "connection-failed", exitCode: null, failure }, failureDetail(failure));
  }
  return base;
}

/** Splits `user@host` (or a bare host) for the password channel; null when it cannot be placed. */
function splitDestination(alias: string): { username: string; host: string } | null {
  const at = alias.lastIndexOf("@");
  if (at < 0) return null;
  const username = alias.slice(0, at);
  const host = alias.slice(at + 1);
  return username && host ? { username, host } : null;
}

/**
 * Whether `key` (the wire-format public key) is already trusted for `host` in
 * `~/.ssh/known_hosts`. Plain entries only: a hashed entry cannot be matched without the salt
 * check OpenSSH does, and guessing wrong here would accept an untrusted key, so hashed entries
 * simply do not count.
 */
function hostKeyTrusted(host: string, port: number, key: Buffer): boolean {
  try {
    const file = path.join(os.homedir(), ".ssh", "known_hosts");
    const text = fs.readFileSync(file, "utf8");
    const encoded = key.toString("base64");
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("|")) continue;
      const parts = trimmed.split(/\s+/);
      const hosts = (parts[0] ?? "").split(",");
      const matches = hosts.some((entry) => entry === host || entry === `[${host}]:${port}`);
      if (matches && parts[2] === encoded) return true;
    }
  } catch { /* no file, no trust */ }
  return false;
}

/**
 * One remote command over ssh2 password authentication, with the same bounds as the system-ssh
 * path: ready timeout, output cap, abort. The host key must already be in `known_hosts`.
 */
async function runSsh2Command(
  alias: string,
  remote: string,
  options: Required<Pick<SshTransportOptions, "password">> & SshTransportOptions,
  timeoutMs: number,
  started: number,
): Promise<SshRunResult> {
  const base: SshRunResult = {
    outcome: "completed", exitCode: null, stdout: "", stderr: "",
    timedOut: false, aborted: false, durationMs: 0,
  };
  const destination = splitDestination(alias);
  if (!destination) {
    return withDetail({ ...base, outcome: "invalid" }, "password authentication needs a user@host destination");
  }
  const port = options.port !== undefined && Number.isInteger(options.port) && options.port >= 1 && options.port <= 65535
    ? options.port : 22;
  let Client: typeof import("ssh2").Client;
  try {
    ({ Client } = await import("ssh2"));
  } catch {
    return withDetail({ ...base, outcome: "unavailable" }, "the ssh2 library is not installed");
  }
  return new Promise((resolve) => {
    const client = new Client();
    let settled = false;
    let stdout = "";
    let stderr = "";
    const finish = (outcome: SshRunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      try { client.end(); } catch { /* already closed */ }
      resolve({ ...outcome, stdout, stderr, durationMs: Date.now() - started });
    };
    const onAbort = (): void => finish(withDetail({ ...base, outcome: "aborted", aborted: true }, "stopped"));
    const timer = setTimeout(() => {
      finish(withDetail({ ...base, outcome: "timeout", timedOut: true, exitCode: null }, `no answer within ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    client.on("error", (error: Error) => {
      const message = error.message ?? "";
      const kind: SshFailureKind = /host key|publickey|signature|unknown host/i.test(message) || /handshake/i.test(message)
        ? "host-key"
        : /authentication|permission denied|password/i.test(message) ? "auth"
          : /getaddrinfo|name or service not known|ENOTFOUND/i.test(message) ? "dns"
            : /timed out|timeout/i.test(message) ? "timeout"
              : /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH/i.test(message) ? "unreachable"
                : "connection-failed";
      finish(withDetail({ ...base, outcome: "connection-failed", exitCode: null, failure: kind }, failureDetail(kind)));
    });
    client.on("ready", () => {
      client.exec(remote, (error, stream) => {
        if (error) {
          finish(withDetail({ ...base, outcome: "connection-failed", failure: "connection-failed" }, failureDetail("connection-failed")));
          return;
        }
        stream.on("data", (chunk: Buffer) => {
          if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk.toString("utf8").slice(0, MAX_OUTPUT_CHARS - stdout.length);
        });
        stream.stderr.on("data", (chunk: Buffer) => {
          if (stderr.length < MAX_OUTPUT_CHARS) stderr += chunk.toString("utf8").slice(0, MAX_OUTPUT_CHARS - stderr.length);
        });
        stream.on("close", (code: number) => {
          finish({ ...base, outcome: "completed", exitCode: typeof code === "number" ? code : 1 });
        });
      });
    });
    client.connect({
      host: destination.host,
      port,
      username: destination.username,
      password: options.password,
      readyTimeout: Math.max(1_000, timeoutMs),
      hostVerifier: (key: Buffer) => hostKeyTrusted(destination.host, port, key),
    });
  });
}

/**
 * Whether one host can be reached and will run a command there, without changing anything on it.
 * The host key must already be trusted: an unknown one is reported, never accepted here.
 */
export async function probeSshHost(alias: string, options: SshTransportOptions = {}): Promise<SshProbeResult> {
  const started = Date.now();
  const done = (status: SshProbeStatus, stdout = "", stderr = "", detail?: string): SshProbeResult => ({
    alias, status, durationMs: Date.now() - started, stdout, stderr, ...(detail ? { detail } : {}),
  });
  if (!isSshDestination(alias)) return done("invalid", "", "", `"${alias}" is not a destination ssh would accept`);
  const timeoutMs = clampTimeout(options.timeoutMs, DEFAULT_PROBE_TIMEOUT_MS, MAX_PROBE_TIMEOUT_MS);
  const shell = isSshShell(options.shell) ? options.shell : "posix";
  // The marker must be printed by the shell itself: POSIX printf, cmd echo, PowerShell Write-Output.
  const probeCommand = shell === "cmd" ? `echo ${SSH_PROBE_MARKER}`
    : shell === "powershell" ? `Write-Output '${SSH_PROBE_MARKER}'`
    : `printf '%s\\n' '${SSH_PROBE_MARKER}'`;
  const probeCwd = shell === "posix" ? "/" : "C:\\";
  const result = await runSshCommand(alias, probeCwd, probeCommand, {
    ...options,
    timeoutMs,
  });
  if (result.outcome === "invalid") return done("invalid", result.stdout, result.stderr, result.detail);
  if (result.outcome === "unavailable") return done("unavailable", result.stdout, result.stderr, result.detail);
  if (result.outcome === "timeout") return done("timeout", result.stdout, result.stderr, result.detail);
  if (result.outcome === "aborted") return done("aborted", result.stdout, result.stderr, result.detail);
  if (result.outcome === "connection-failed") {
    const status: SshProbeStatus = result.failure === "host-key" ? "host-key-unverified"
      : result.failure === "auth" ? "auth-failed"
      : result.failure === "dns" ? "dns-failed"
      : result.failure === "timeout" ? "timeout"
      : result.failure === "unreachable" ? "unreachable"
      : "failed";
    return done(status, result.stdout, result.stderr, result.detail);
  }
  if (result.exitCode === 0 && result.stdout.split(/\r?\n/).includes(SSH_PROBE_MARKER)) return done("ok", result.stdout, result.stderr);
  return done("failed", result.stdout, result.stderr, `the host answered something else (exit ${result.exitCode ?? "none"})`);
}
