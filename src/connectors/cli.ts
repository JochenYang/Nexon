/**
 * Vendor CLI connectors.
 *
 * Some services are reached through a vendor-published CLI instead of an MCP endpoint. This module
 * owns the plumbing shared by every CLI carrier: probing the executable, extracting an
 * authorization URL from command output, reading the login state, and signing out.
 *
 * Every external command goes through an injectable `exec` so callers (and tests) never depend on
 * the real binary. Commands run without a shell, and any output echoed back to the caller in an
 * error message is redacted first.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  cliInstallCommand,
  ensureCliInstalled,
  isManagedCliPath,
  managedCliDir,
  resolveCliExecutable,
  type EnsureCliInstalledOptions,
  type EnsureCliInstalledResult,
  type ResolvedCliExecutable,
} from "./cli-install.js";
import { resolveNexonHome } from "../profile.js";

export {
  cliInstallCommand,
  ensureCliInstalled,
  managedCliDir,
  resolveCliExecutable,
  type EnsureCliInstalledOptions,
  type EnsureCliInstalledResult,
  type ResolvedCliExecutable,
};

export interface CliExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface CliExecOptions {
  timeoutMs?: number;
  cwd?: string;
}

export type CliExec = (
  program: string,
  args: string[],
  opts: CliExecOptions,
) => Promise<CliExecResult>;

export interface CliConnectorSpec {
  program: string;
  packageName: string;
  minVersion?: string;
  authArgs: string[];
  statusArgs: string[];
  logoutArgs?: string[];
  versionArgs?: string[];
}

export const LARK_CLI_SPEC: CliConnectorSpec = {
  program: "lark-cli",
  packageName: "@larksuite/cli",
  authArgs: ["auth", "login", "--recommend", "--json"],
  statusArgs: ["auth", "status", "--verify", "--json"],
  logoutArgs: ["auth", "logout", "--json"],
  versionArgs: ["--version"],
};

/** First-time setup: creates an app in the browser before `auth login` can run. */
export const LARK_CONFIG_INIT_ARGS: string[] = ["config", "init", "--new"];

/** Authorization pages are only opened on these hosts unless the caller supplies its own list. */
export const LARK_AUTH_HOSTS: string[] = [
  "open.feishu.cn",
  "open.larksuite.com",
  "accounts.feishu.cn",
  "login.feishu.cn",
];

export const WECOM_CLI_SPEC: CliConnectorSpec = {
  program: "wecom-cli",
  packageName: "@wecom/cli",
  authArgs: ["auth", "init", "--noninteractive", "--no-browser"],
  statusArgs: ["auth", "show", "--status"],
  versionArgs: ["--version"],
};

export const WECOM_AUTH_HOSTS: string[] = [
  "work.weixin.qq.com",
  "open.work.weixin.qq.com",
  "login.work.weixin.qq.com",
];

export const DINGTALK_CLI_SPEC: CliConnectorSpec = {
  program: "dws",
  packageName: "dingtalk-workspace-cli",
  authArgs: ["auth", "login", "-y", "--no-browser"],
  statusArgs: ["auth", "status"],
  logoutArgs: ["auth", "logout"],
  versionArgs: ["--version"],
};

export const DINGTALK_AUTH_HOSTS: string[] = [
  "login.dingtalk.com",
  "open.dingtalk.com",
  "m.dingtalk.com",
];

export const TMEET_CLI_SPEC: CliConnectorSpec = {
  program: "tmeet",
  packageName: "@tencentcloud/tmeet",
  authArgs: ["auth", "login", "--no-browser"],
  statusArgs: ["auth", "status"],
  logoutArgs: ["auth", "logout"],
  versionArgs: ["--version"],
};

export const TMEET_AUTH_HOSTS: string[] = [
  "meeting.tencent.com",
  "cloud.tencent.com",
];

const DEFAULT_CLI_TIMEOUT_MS = 30_000;
const SUMMARY_MAX_LENGTH = 200;

/** Long opaque strings are treated as credentials in redacted error summaries. */
const LONG_TOKEN_PATTERN = /\b[A-Za-z0-9_-]{32,}\b/g;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function redactSecrets(text: string): string {
  return text.replace(LONG_TOKEN_PATTERN, "[redacted]");
}

/** Single-line, redacted, length-capped snippet safe to return to the caller. */
function summarize(text: string, maxLength = SUMMARY_MAX_LENGTH): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  const redacted = redactSecrets(compact);
  return redacted.length > maxLength ? `${redacted.slice(0, maxLength)}…` : redacted;
}

async function safeExec(
  exec: CliExec,
  program: string,
  args: string[],
  opts: CliExecOptions,
): Promise<CliExecResult> {
  try {
    return await exec(program, args, opts);
  } catch (err) {
    return { code: null, stdout: "", stderr: errorMessage(err) };
  }
}

function quoteCmdArg(value: string): string {
  return /[\s"&|<>^()]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/**
 * Spawn a command directly (never through a shell). On Windows npm writes `.cmd` shims for managed
 * installs and Node cannot spawn those directly (EINVAL), so invoke cmd.exe explicitly with each
 * token quoted; the tokens come from the static connector spec, not from user input.
 */
function spawnProgram(
  program: string,
  args: string[],
  opts: { cwd?: string } = {},
): ReturnType<typeof spawn> {
  const base = {
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"] as Array<"ignore" | "pipe">,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
  };
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(program)) {
    const comspec = process.env.ComSpec ?? "cmd.exe";
    const command = [program, ...args].map(quoteCmdArg).join(" ");
    return spawn(comspec, ["/d", "/s", "/c", `"${command}"`], {
      ...base,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(program, args, base);
}

function parseVersion(text: string): string | undefined {
  const match = /\bv?(\d+\.\d+(?:\.\d+)?)\b/.exec(text);
  return match?.[1];
}

/** Simple numeric semver comparison; pre-release identifiers are ignored. */
function compareSemver(left: string, right: string): number {
  const parts = (value: string): number[] =>
    value
      .split("-")[0]!
      .split(".")
      .map((segment) => Number.parseInt(segment, 10));
  const a = parts(left);
  const b = parts(right);
  for (let index = 0; index < 3; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function trimUrlCandidate(raw: string): string {
  let value = raw;
  for (;;) {
    const last = value[value.length - 1];
    if (!last) break;
    if (!".,;:!?)]}>'\"".includes(last)) break;
    value = value.slice(0, -1);
  }
  return value;
}

/**
 * Finds the first http(s) URL in `text` whose hostname is whitelisted and rejects everything
 * else (non-http schemes, hostnames outside the whitelist, URLs carrying userinfo).
 */
export function extractAuthUrl(text: string, allowedHosts: string[]): string | undefined {
  if (!text) return undefined;
  const allowed = new Set(
    allowedHosts.map((host) => host.trim().toLowerCase()).filter((host) => host.length > 0),
  );
  if (allowed.size === 0) return undefined;
  const pattern = /\bhttps?:\/\/[^\s<>"'`]+/gi;
  // Some CLIs serialize JSON with escaped slashes (`https:\/\/...`); accept both forms.
  const sources = [text, text.replaceAll("\\/", "/")];
  for (const source of sources) {
    for (const match of source.matchAll(pattern)) {
      const candidate = trimUrlCandidate(match[0]);
      let parsed: URL;
      try {
        parsed = new URL(candidate);
      } catch {
        continue;
      }
      if (parsed.protocol !== "https:") continue;
      if (parsed.username || parsed.password) continue;
      if (!allowed.has(parsed.hostname.toLowerCase())) continue;
      return candidate;
    }
  }
  return undefined;
}

export interface ProbeCliResult {
  ok: boolean;
  installed: boolean;
  version?: string;
  meetsMin?: boolean;
  /** True when the executable came from Nexon's managed tools directory. */
  managed: boolean;
  executable?: string;
  error?: string;
}

export interface ProbeCliOptions {
  exec?: CliExec;
  home?: string;
  execPath?: string;
}

function tryResolveHome(): string | undefined {
  try {
    return resolveNexonHome();
  } catch {
    // An invalid NEXON_PROFILE must not break probing; fall back to the program on PATH.
    return undefined;
  }
}

/**
 * Pick the executable for a probe: an explicit `execPath` wins, otherwise the managed copy is
 * preferred whenever a home is known. An injected exec without an explicit home keeps the legacy
 * behaviour (probe `spec.program` on PATH) so existing tests and callers stay isolated.
 */
function resolveProbeProgram(
  spec: CliConnectorSpec,
  options: ProbeCliOptions,
  explicitExec: boolean,
): ResolvedCliExecutable {
  if (options.execPath) {
    return {
      executable: options.execPath,
      managed:
        options.home !== undefined && isManagedCliPath(spec, options.home, options.execPath),
    };
  }
  if (options.home !== undefined || !explicitExec) {
    const home = options.home ?? tryResolveHome();
    if (home) return resolveCliExecutable(spec, home);
  }
  return { executable: spec.program, managed: false };
}

export async function probeCli(
  spec: CliConnectorSpec,
  execOrOptions: CliExec | ProbeCliOptions = defaultCliExec,
): Promise<ProbeCliResult> {
  const options: ProbeCliOptions =
    typeof execOrOptions === "function" ? { exec: execOrOptions } : execOrOptions;
  const explicitExec = typeof execOrOptions === "function" || options.exec !== undefined;
  const exec = options.exec ?? defaultCliExec;
  const { executable, managed } = resolveProbeProgram(spec, options, explicitExec);
  const versionArgs = spec.versionArgs ?? ["--version"];
  const result = await safeExec(exec, executable, versionArgs, {});
  const version =
    result.code === 0 ? parseVersion(`${result.stdout}\n${result.stderr}`) : undefined;
  const installed = result.code === 0 || version !== undefined;
  if (!installed) {
    const summary = summarize(result.stderr || result.stdout);
    const home = options.home ?? (explicitExec ? undefined : tryResolveHome());
    const hint = cliInstallCommand(spec, home);
    return {
      ok: false,
      installed: false,
      managed,
      executable,
      error: `${spec.program} 未安装或无法执行，将按需安装到 Nexon 管理目录。也可手动运行：${hint}${summary ? `（${summary}）` : ""}`,
    };
  }
  if (!spec.minVersion) {
    const result: ProbeCliResult = { ok: true, installed: true, managed, executable };
    if (version) result.version = version;
    return result;
  }
  if (!version) {
    const home = options.home ?? (explicitExec ? undefined : tryResolveHome());
    return {
      ok: false,
      installed: true,
      meetsMin: false,
      managed,
      executable,
      error: `无法识别 ${spec.program} 的版本，要求 >= ${spec.minVersion}。请重新安装：${cliInstallCommand(spec, home)}`,
    };
  }
  const meetsMin = compareSemver(version, spec.minVersion) >= 0;
  if (!meetsMin) {
    const home = options.home ?? (explicitExec ? undefined : tryResolveHome());
    return {
      ok: false,
      installed: true,
      version,
      meetsMin: false,
      managed,
      executable,
      error: `${spec.program} 版本 ${version} 低于要求的 ${spec.minVersion}，请重新安装：${cliInstallCommand(spec, home)}`,
    };
  }
  return { ok: true, installed: true, version, meetsMin: true, managed, executable };
}

export interface CliCommandOptions {
  exec?: CliExec;
  home?: string;
  executable?: string;
}

/**
 * Resolve the program a status/logout/auth command should run. An explicit `executable` wins; a
 * known home prefers the managed copy; an injected exec without a home keeps the legacy PATH
 * behaviour so existing tests stay isolated from the machine's Nexon home.
 */
function resolveCommandProgram(
  spec: CliConnectorSpec,
  options: CliCommandOptions,
): ResolvedCliExecutable {
  if (options.executable) {
    return {
      executable: options.executable,
      managed:
        options.home !== undefined && isManagedCliPath(spec, options.home, options.executable),
    };
  }
  if (options.home !== undefined || options.exec === undefined) {
    const home = options.home ?? tryResolveHome();
    if (home) return resolveCliExecutable(spec, home);
  }
  return { executable: spec.program, managed: false };
}

export interface StartCliAuthOptions {
  exec?: CliExec;
  home?: string;
  executable?: string;
  allowedHosts?: string[];
  timeoutMs?: number;
  /** Overrides the spec's authArgs (used for lark's first-time `config init --new` step). */
  args?: string[];
  /** Lifetime of the kept-alive process after its URL was returned. */
  keepAliveMs?: number;
  cwd?: string;
}

export type StartCliAuthResult =
  | {
      ok: true;
      authorizationUrl: string;
      /** Resolves when the kept-alive process exits (code null when killed or unavailable). */
      done?: Promise<{ code: number | null }>;
    }
  | { ok: false; error: string };

function looksLikeTimeout(text: string): boolean {
  return /timed?\s*out|timeout|超时|ETIMEDOUT/i.test(text);
}

/** Run one vendor CLI command directly (no shell), capturing output with a timeout. */
export function runCliCommand(
  spec: CliConnectorSpec,
  executable: string,
  args: string[],
  opts: { timeoutMs?: number; cwd?: string } = {},
): Promise<CliExecResult> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  return new Promise<CliExecResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    try {
      child = spawnProgram(executable, args, opts.cwd ? { cwd: opts.cwd } : {});
    } catch (err) {
      resolve({ code: null, stdout: "", stderr: errorMessage(err) });
      return;
    }
    const running = child;
    running.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
    running.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
    running.on("error", (err: Error) => {
      stderr = stderr ? `${stderr}\n${errorMessage(err)}` : errorMessage(err);
      finish(null);
    });
    running.on("close", (code: number | null) => finish(code));
    timer = setTimeout(() => {
      try {
        running.kill();
      } catch {
        // already exited
      }
      stderr = stderr ? `${stderr}\n${spec.program} 执行超时（${timeoutMs}ms）` : `${spec.program} 执行超时（${timeoutMs}ms）`;
      finish(null);
    }, timeoutMs);
    timer.unref?.();
  });
}

export async function startCliAuth(
  spec: CliConnectorSpec,
  opts: StartCliAuthOptions = {},
): Promise<StartCliAuthResult> {
  const allowedHosts = opts.allowedHosts ?? LARK_AUTH_HOSTS;
  const commandOptions: CliCommandOptions = {
    ...(opts.exec !== undefined ? { exec: opts.exec } : {}),
    ...(opts.home !== undefined ? { home: opts.home } : {}),
    ...(opts.executable !== undefined ? { executable: opts.executable } : {}),
  };
  const { executable } = resolveCommandProgram(spec, commandOptions);
  // With a real CLI the login command usually keeps running while waiting for the browser: read
  // its output as it streams and resolve the moment a whitelisted authorization URL appears,
  // leaving the process running (a test-injected exec keeps the wait-for-exit path).
  if (opts.exec === undefined) {
    return await streamCliAuth(spec, executable, allowedHosts, opts);
  }
  const execOpts: CliExecOptions = {};
  if (opts.timeoutMs !== undefined) execOpts.timeoutMs = opts.timeoutMs;
  if (opts.cwd !== undefined) execOpts.cwd = opts.cwd;
  const result = await safeExec(opts.exec, executable, opts.args ?? spec.authArgs, execOpts);
  // Extract the URL from raw output before redaction: it is meant to be opened in a browser.
  const authorizationUrl = extractAuthUrl(
    `${result.stdout}\n${result.stderr}`,
    allowedHosts,
  );
  // A non-zero exit is an error even if old output happened to contain a whitelisted link.
  if (authorizationUrl && result.code === 0) return { ok: true, authorizationUrl };
  const rawSummary = result.stderr.trim() || result.stdout.trim();
  const summary = summarize(rawSummary);
  if (result.code === 0) {
    return {
      ok: false,
      error: `未从 ${spec.program} 的输出中找到授权链接${summary ? `：${summary}` : ""}`,
    };
  }
  if (result.code === null) {
    const reason = looksLikeTimeout(rawSummary) ? "授权超时" : "启动失败";
    return {
      ok: false,
      error: `${spec.program} ${reason}${summary ? `：${summary}` : ""}`,
    };
  }
  return {
    ok: false,
    error: `${spec.program} 授权失败（退出码 ${result.code}）${summary ? `：${summary}` : ""}`,
  };
}

/** How long a login process may keep waiting after its URL was handed to the browser. */
const STREAM_KEEPALIVE_MS = 5 * 60 * 1000;

/** Login processes still waiting for their browser callback, keyed by program name. */
const activeCliAuth = new Map<string, ReturnType<typeof spawn>>();

/** Pids of login processes kept alive after their authorization URL was returned. */
export function activeCliAuthPids(): number[] {
  return [...activeCliAuth.values()]
    .map((child) => child.pid)
    .filter((pid): pid is number => typeof pid === "number");
}

/** Kill the kept-alive login process (one program, or all when omitted); returns how many were killed. */
export function stopActiveCliAuth(program?: string): number {
  let killed = 0;
  for (const [key, child] of activeCliAuth) {
    if (program !== undefined && key !== program) continue;
    try {
      child.kill();
      killed += 1;
    } catch {
      // already exited
    }
    activeCliAuth.delete(key);
  }
  return killed;
}

/**
 * Spawn the login command and watch its output: the first whitelisted authorization URL resolves
 * the promise while the child keeps running for the browser callbacks; a child that exits before
 * printing a URL resolves with the exit-code error. The kept-alive child and its timer are
 * unref'd so they never hold the host process open, and each new login replaces the previous one
 * for the same program.
 */
function streamCliAuth(
  spec: CliConnectorSpec,
  executable: string,
  allowedHosts: string[],
  opts: StartCliAuthOptions,
): Promise<StartCliAuthResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
  const keepAliveMs = opts.keepAliveMs ?? STREAM_KEEPALIVE_MS;
  const args = opts.args ?? spec.authArgs;
  return new Promise<StartCliAuthResult>((resolve) => {
    // A second click starts a fresh login: the old waiting process is replaced.
    stopActiveCliAuth(spec.program);
    let stdout = "";
    let stderr = "";
    let settled = false;
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    let keepTimer: ReturnType<typeof setTimeout> | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    let resolveDone: ((value: { code: number | null }) => void) | undefined;
    const done = new Promise<{ code: number | null }>((res) => { resolveDone = res; });
    let doneSettled = false;
    const settleDone = (code: number | null): void => {
      if (doneSettled) return;
      doneSettled = true;
      resolveDone?.({ code });
    };
    const killChild = (): void => {
      if (!child) return;
      try {
        child.kill();
      } catch {
        // already exited
      }
    };
    const finish = (result: StartCliAuthResult): void => {
      if (settled) return;
      settled = true;
      // Only the wait-for-URL timer ends here; the keep-alive timer belongs to the still-running
      // login process and must stay armed until it fires or the child exits.
      if (waitTimer) clearTimeout(waitTimer);
      resolve(result);
    };
    try {
      child = spawnProgram(executable, args, opts.cwd ? { cwd: opts.cwd } : {});
    } catch (err) {
      finish({ ok: false, error: `${spec.program} 启动失败：${summarize(errorMessage(err))}` });
      return;
    }
    const running = child;
    const onChunk = (chunk: Buffer | string, stream: "stdout" | "stderr"): void => {
      if (settled) return;
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (stream === "stdout") stdout += text;
      else stderr += text;
      const url = extractAuthUrl(`${stdout}\n${stderr}`, allowedHosts);
      if (url) {
        // Keep the child alive for the browser callback, but detach it from this process's event
        // loop and bound its lifetime.
        activeCliAuth.set(spec.program, running);
        running.unref?.();
        (running.stdout as unknown as { unref?: () => void } | null)?.unref?.();
        (running.stderr as unknown as { unref?: () => void } | null)?.unref?.();
        keepTimer = setTimeout(() => {
          if (activeCliAuth.get(spec.program) === running) activeCliAuth.delete(spec.program);
          killChild();
        }, keepAliveMs);
        keepTimer.unref?.();
        // The URL arrived: the wait timer is no longer needed.
        if (waitTimer) clearTimeout(waitTimer);
        finish({ ok: true, authorizationUrl: url, done });
      }
    };
    running.stdout?.on("data", (chunk: Buffer | string) => onChunk(chunk, "stdout"));
    running.stderr?.on("data", (chunk: Buffer | string) => onChunk(chunk, "stderr"));
    running.on("error", (err: Error) => {
      killChild();
      settleDone(null);
      finish({ ok: false, error: `${spec.program} 启动失败：${summarize(errorMessage(err))}` });
    });
    running.on("close", (code: number | null) => {
      settleDone(code);
      if (activeCliAuth.get(spec.program) === running) activeCliAuth.delete(spec.program);
      if (settled) return;
      const rawSummary = stderr.trim() || stdout.trim();
      const summary = summarize(rawSummary);
      if (code === 0) {
        finish({
          ok: false,
          error: `未从 ${spec.program} 的输出中找到授权链接${summary ? `：${summary}` : ""}`,
        });
        return;
      }
      finish({
        ok: false,
        error:
          code === null
            ? `${spec.program} 启动失败${summary ? `：${summary}` : ""}`
            : `${spec.program} 授权失败（退出码 ${code}）${summary ? `：${summary}` : ""}`,
      });
    });
    waitTimer = setTimeout(() => {
      if (settled) return;
      killChild();
      finish({ ok: false, error: `${spec.program} 授权超时（${timeoutMs}ms 内未输出授权链接）` });
    }, timeoutMs);
    waitTimer.unref?.();
  });
}

/**
 * Whether lark-cli still needs its first-time `config init --new` app setup before `auth login`.
 * `config show` answers JSON with `ok: true` once an app is configured.
 */
export async function larkNeedsConfig(
  execOrOptions: CliExec | CliCommandOptions = defaultCliExec,
): Promise<boolean> {
  const options: CliCommandOptions =
    typeof execOrOptions === "function" ? { exec: execOrOptions } : execOrOptions;
  const exec = options.exec ?? defaultCliExec;
  const { executable } = resolveCommandProgram(LARK_CLI_SPEC, options);
  const result = await safeExec(exec, executable, ["config", "show"], {});
  const parsed = parseJsonLoose(`${result.stdout}\n${result.stderr}`);
  if (isRecord(parsed) && parsed.ok === true) return false;
  if (isRecord(parsed) && parsed.ok === false) return true;
  return result.code !== 0;
}

export type CliAuthState =
  | "connected"
  | "signed-out"
  | "unconfigured"
  | "unverified"
  | "error";

export interface CliStatusResult {
  ok: boolean;
  state: CliAuthState;
  detail?: string;
  error?: string;
}

function parseJsonLoose(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const tryParse = (candidate: string): { ok: true; value: unknown } | { ok: false } => {
    try {
      return { ok: true, value: JSON.parse(candidate) };
    } catch {
      return { ok: false };
    }
  };
  const whole = tryParse(trimmed);
  if (whole.ok) return whole.value;
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const parsed = tryParse(lines[index]!);
    if (parsed.ok) return parsed.value;
  }
  // Multi-line JSON preceded by log lines: fall back to the outermost braces.
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const parsed = tryParse(trimmed.slice(start, end + 1));
    if (parsed.ok) return parsed.value;
  }
  return undefined;
}

const AUTH_BOOLEAN_KEYS = ["authenticated", "loggedIn", "logged_in", "isAuthenticated", "isLoggedIn"];

function findAuthBoolean(value: unknown, depth: number): boolean | undefined {
  if (depth > 4 || value === null || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const nested = findAuthBoolean(item, depth + 1);
      if (nested !== undefined) return nested;
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  for (const key of AUTH_BOOLEAN_KEYS) {
    if (typeof record[key] === "boolean") return record[key];
  }
  for (const child of Object.values(record)) {
    if (child !== null && typeof child === "object") {
      const nested = findAuthBoolean(child, depth + 1);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

function isNonEmptyUser(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number") return true;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return false;
}

function hasNonEmptyUser(value: unknown, depth: number): boolean {
  if (depth > 4 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasNonEmptyUser(item, depth + 1));
  }
  const record = value as Record<string, unknown>;
  if ("user" in record && isNonEmptyUser(record.user)) return true;
  return Object.values(record).some(
    (child) => child !== null && typeof child === "object" && hasNonEmptyUser(child, depth + 1),
  );
}

/** A nested `verified: false` means the stored token did not pass the vendor's own check. */
function findVerifiedFalse(value: unknown, depth: number): boolean {
  if (depth > 4 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => findVerifiedFalse(item, depth + 1));
  const record = value as Record<string, unknown>;
  if (record.verified === false) return true;
  return Object.values(record).some(
    (child) => child !== null && typeof child === "object" && findVerifiedFalse(child, depth + 1),
  );
}

/**
 * Reads a vendor status shape like `{ identities: { user: { status: "ready", available: true,
 * userName: "..." } } }`. Returns whether any identity is ready, and the first usable label.
 */
function findReadyIdentity(value: unknown, depth: number): { ready: boolean; saw: boolean; label?: string } | undefined {
  if (depth > 4 || value === null || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findReadyIdentity(item, depth + 1);
      if (found?.saw) return found;
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const identities = record.identities;
  if (isRecord(identities)) {
    let saw = false;
    let ready = false;
    let label: string | undefined;
    for (const entry of Object.values(identities)) {
      if (!isRecord(entry)) continue;
      saw = true;
      const status = typeof entry.status === "string" ? entry.status.toLowerCase() : "";
      const entryReady = entry.available === true || status === "ready" || status === "authorized" || status === "valid";
      if (!entryReady) continue;
      ready = true;
      if (!label) {
        for (const key of ["userName", "displayName", "name", "email", "openId"]) {
          const candidate = entry[key];
          if (typeof candidate === "string" && candidate.trim()) {
            label = summarize(candidate.trim(), 80);
            break;
          }
        }
      }
    }
    if (saw) return { ready, saw: true, ...(label ? { label } : {}) };
  }
  for (const child of Object.values(record)) {
    if (child !== null && typeof child === "object") {
      const found = findReadyIdentity(child, depth + 1);
      if (found?.saw) return found;
    }
  }
  return undefined;
}

function findUserLabel(value: unknown, depth: number): string | undefined {
  if (depth > 4 || value === null || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const label = findUserLabel(item, depth + 1);
      if (label) return label;
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const user = record.user;
  if (typeof user === "string" && user.trim()) return summarize(user.trim(), 80);
  if (isRecord(user)) {
    for (const key of ["name", "displayName", "display_name", "email", "username"]) {
      const candidate = user[key];
      if (typeof candidate === "string" && candidate.trim()) return summarize(candidate.trim(), 80);
    }
  }
  for (const child of Object.values(record)) {
    if (child !== null && typeof child === "object") {
      const label = findUserLabel(child, depth + 1);
      if (label) return label;
    }
  }
  return undefined;
}

export async function checkCliStatus(
  spec: CliConnectorSpec,
  execOrOptions: CliExec | CliCommandOptions = defaultCliExec,
): Promise<CliStatusResult> {
  const options: CliCommandOptions =
    typeof execOrOptions === "function" ? { exec: execOrOptions } : execOrOptions;
  const exec = options.exec ?? defaultCliExec;
  const { executable } = resolveCommandProgram(spec, options);
  const result = await safeExec(exec, executable, spec.statusArgs, {});
  const stdoutText = result.stdout.trim();
  const stderrText = result.stderr.trim();
  let parsed = parseJsonLoose(stdoutText);
  if (parsed === undefined) parsed = parseJsonLoose(stderrText);
  if (parsed !== undefined) {
    if (findVerifiedFalse(parsed, 0)) return { ok: true, state: "unverified" };
    const signal = findAuthBoolean(parsed, 0);
    if (signal === false) return { ok: true, state: "signed-out" };
    const identity = findReadyIdentity(parsed, 0);
    if (identity?.saw && !identity.ready) return { ok: true, state: "signed-out" };
    const success = signal === true
      || identity?.ready === true
      || (signal === undefined && identity === undefined && hasNonEmptyUser(parsed, 0));
    if (success) {
      // A non-zero exit is a failed check even when the JSON carries a success-looking field.
      if (result.code !== 0) {
        const summary = summarize(stderrText || stdoutText);
        return {
          ok: false,
          state: "error",
          error:
            summary ||
            `${spec.program} 状态检查失败（退出码 ${result.code === null ? "无" : result.code}）`,
        };
      }
      const label = identity?.label ?? findUserLabel(parsed, 0);
      return label ? { ok: true, state: "connected", detail: label } : { ok: true, state: "connected" };
    }
    if (result.code !== 0) {
      const summary = summarize(stderrText || stdoutText);
      return {
        ok: false,
        state: "error",
        error:
          summary ||
          `${spec.program} 状态检查失败（退出码 ${result.code === null ? "无" : result.code}）`,
      };
    }
    return { ok: true, state: "unverified" };
  }
  const text = `${stdoutText}\n${stderrText}`.trim();
  if (
    /not\s+configured|no\s+config(?:uration)?\b|config(?:uration)?\s+(?:not\s+found|missing)|未配置|尚未配置/i.test(
      text,
    )
  ) {
    const detail = summarize(text);
    return detail
      ? { ok: true, state: "unconfigured", detail }
      : { ok: true, state: "unconfigured" };
  }
  if (
    /not\s+(?:logged\s+in|authenticated|authorized)|unauthori[sz]ed|unauthenticated|authenticated"?\s*[:=]\s*false|loggedIn"?\s*[:=]\s*false|signed\s+out|logged\s+out|token\s+(?:expired|invalid)|未登录|未授权|尚未登录|登录已过期|登录失效/i.test(
      text,
    )
  ) {
    return { ok: true, state: "signed-out" };
  }
  // A non-zero exit is a failed status check even when its output happens to contain a
  // success-looking word; only an explicit signed-out/unconfigured answer above wins over it.
  if (result.code !== 0) {
    const summary = summarize(stderrText || stdoutText);
    return {
      ok: false,
      state: "error",
      error:
        summary ||
        `${spec.program} 状态检查失败（退出码 ${result.code === null ? "无" : result.code}）`,
    };
  }
  if (/\bauthori[sz]ed\b|\bauthenticated\b|\blogged\s+in\b|已登录|登录成功|已授权/i.test(text)) {
    return { ok: true, state: "connected" };
  }
  if (/unverified|not\s+verified|未验证/i.test(text)) {
    return { ok: true, state: "unverified" };
  }
  const detail = summarize(text);
  return detail ? { ok: true, state: "unverified", detail } : { ok: true, state: "unverified" };
}

export interface CliLogoutResult {
  ok: boolean;
  error?: string;
  /** True when the CLI has no logout command and no known credential cleanup. */
  unsupported?: boolean;
}

/** Where wecom-cli keeps its encrypted account credentials on this machine. */
export function wecomCredentialDir(userHome: string = os.homedir()): string {
  return path.join(userHome, ".config", "wecom");
}

/**
 * wecom-cli has no logout subcommand: signing out means removing its stored credential and cache
 * files, so `auth show --status` no longer reports authorized. The folder is a fixed per-user path.
 */
export function clearWecomCredentials(userHome: string = os.homedir()): { ok: boolean; error?: string } {
  const dir = wecomCredentialDir(userHome);
  try {
    fs.rmSync(path.join(dir, "credentials.enc"), { force: true });
    fs.rmSync(path.join(dir, "cache"), { recursive: true, force: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: summarize(errorMessage(err)) };
  }
}

export async function logoutCli(
  spec: CliConnectorSpec,
  execOrOptions: CliExec | CliCommandOptions = defaultCliExec,
): Promise<CliLogoutResult> {
  if (!spec.logoutArgs || spec.logoutArgs.length === 0) {
    if (spec.program === "wecom-cli") {
      const cleared = clearWecomCredentials();
      return cleared.ok ? { ok: true } : { ok: false, error: `清除企业微信凭据失败：${cleared.error ?? "未知错误"}` };
    }
    return { ok: false, unsupported: true, error: `${spec.program} 不支持命令行退出登录。` };
  }
  const options: CliCommandOptions =
    typeof execOrOptions === "function" ? { exec: execOrOptions } : execOrOptions;
  const exec = options.exec ?? defaultCliExec;
  const { executable } = resolveCommandProgram(spec, options);
  const result = await safeExec(exec, executable, spec.logoutArgs, {});
  if (result.code === 0) return { ok: true };
  const rawSummary = result.stderr.trim() || result.stdout.trim();
  const summary = summarize(rawSummary);
  let reason: string;
  if (result.code === null) {
    reason = looksLikeTimeout(rawSummary) ? "超时" : "无法执行";
  } else {
    reason = `退出码 ${result.code}`;
  }
  return {
    ok: false,
    error: `${spec.program} 退出登录失败（${reason}）${summary ? `：${summary}` : ""}`,
  };
}

/**
 * Default exec: spawn the binary directly (never through a shell), capture stdout/stderr, enforce a
 * timeout and surface spawn failures (such as ENOENT) as a `code: null` result.
 */
export const defaultCliExec: CliExec = (program, args, opts = {}) => {
  const timeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_CLI_TIMEOUT_MS;
  return new Promise<CliExecResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (code: number | null, extraStderr?: string): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const stderrText = extraStderr
        ? stderr
          ? `${stderr}\n${extraStderr}`
          : extraStderr
        : stderr;
      resolve({ code, stdout, stderr: stderrText });
    };
    let child: ReturnType<typeof spawn> | undefined;
    try {
      child = spawnProgram(program, args, opts.cwd ? { cwd: opts.cwd } : {});
    } catch (err) {
      resolve({ code: null, stdout: "", stderr: errorMessage(err) });
      return;
    }
    const running = child;
    running.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
    running.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
    running.on("error", (err: Error) => {
      finish(null, errorMessage(err));
    });
    running.on("close", (code: number | null) => {
      finish(code);
    });
    timer = setTimeout(() => {
      try {
        running.kill();
      } catch {
        // 子进程可能已经退出，忽略重复终止
      }
      finish(null, `命令执行超时（${timeoutMs}ms）`);
    }, timeoutMs);
  });
};
