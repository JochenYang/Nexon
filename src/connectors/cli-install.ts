/**
 * On-demand installation of vendor CLIs into Nexon's managed tools directory.
 *
 * A CLI connector should work without asking the person to run `npm install -g`: the package is
 * installed under `<home>/tools/<program>/` and resolved from there first, with a fallback to the
 * program on PATH so an existing global install keeps working. Every external command goes through
 * an injectable exec so tests never touch the network or the real package manager, and any npm
 * output echoed back to the caller is redacted first.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { CliConnectorSpec, CliExec, CliExecResult } from "./cli.js";
import { resolveNexonHome } from "../profile.js";

/** Installing a CLI package can take minutes on a slow registry. */
export const CLI_INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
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
  opts: { timeoutMs?: number; cwd?: string },
): Promise<CliExecResult> {
  try {
    return await exec(program, args, opts);
  } catch (err) {
    return { code: null, stdout: "", stderr: errorMessage(err) };
  }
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

/** Managed directory for one CLI: `<home>/tools/<program>/`. */
export function managedCliDir(spec: CliConnectorSpec, home: string): string {
  return path.join(home, "tools", spec.program);
}

function managedPackageJson(spec: CliConnectorSpec, home: string): string {
  return path.join(
    managedCliDir(spec, home),
    "node_modules",
    ...spec.packageName.split("/"),
    "package.json",
  );
}

/**
 * Reads the package's `bin` entry when the npm shim is missing (for example an interrupted
 * install that still left the package). Returns the resolved script path when it exists.
 */
function binEntryFromPackageJson(spec: CliConnectorSpec, home: string): string | undefined {
  const pkgPath = managedPackageJson(spec, home);
  if (!existsSync(pkgPath)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (!isRecord(parsed)) return undefined;
    const bin = parsed.bin;
    let relative: unknown;
    if (typeof bin === "string") relative = bin;
    else if (isRecord(bin)) {
      relative = bin[spec.program] ?? Object.values(bin)[0];
    }
    if (typeof relative !== "string") return undefined;
    const target = path.resolve(path.dirname(pkgPath), relative);
    return existsSync(target) ? target : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Path of the executable installed in the managed directory, or undefined when nothing usable is
 * there. On Windows npm writes `.cmd` shims; prefer that over the extensionless POSIX shim.
 */
export function managedCliExecutable(spec: CliConnectorSpec, home: string): string | undefined {
  const binDir = path.join(managedCliDir(spec, home), "node_modules", ".bin");
  const names =
    process.platform === "win32" ? [`${spec.program}.cmd`, spec.program] : [spec.program];
  for (const name of names) {
    const candidate = path.join(binDir, name);
    if (existsSync(candidate)) return candidate;
  }
  return binEntryFromPackageJson(spec, home);
}

/** Whether `executable` points inside the managed directory for this spec. */
export function isManagedCliPath(
  spec: CliConnectorSpec,
  home: string,
  executable: string,
): boolean {
  const dir = path.resolve(managedCliDir(spec, home));
  const resolved = path.resolve(executable);
  return resolved === dir || resolved.startsWith(`${dir}${path.sep}`);
}

export interface ResolvedCliExecutable {
  executable: string;
  managed: boolean;
}

/**
 * Resolve which binary to run: the managed copy when installed, otherwise the program on PATH.
 * `exec` is reserved for a future lookup that needs to execute something; resolution today only
 * reads the filesystem.
 */
export function resolveCliExecutable(
  spec: CliConnectorSpec,
  home?: string,
  exec?: CliExec,
): ResolvedCliExecutable {
  void exec;
  if (home) {
    const managed = managedCliExecutable(spec, home);
    if (managed) return { executable: managed, managed: true };
  }
  return { executable: spec.program, managed: false };
}

/** Package specifier for npm: pin to the minimum range when the connector requires one. */
export function cliPackageSpecifier(spec: CliConnectorSpec): string {
  return spec.minVersion ? `${spec.packageName}@>=${spec.minVersion}` : `${spec.packageName}@latest`;
}

export function cliInstallArgs(spec: CliConnectorSpec, home: string): string[] {
  return [
    "install",
    "--prefix",
    managedCliDir(spec, home),
    cliPackageSpecifier(spec),
    "--no-save",
    "--no-audit",
    "--no-fund",
    "--ignore-scripts",
  ];
}

/** Human-readable install command used in error messages. */
export function cliInstallCommand(spec: CliConnectorSpec, home?: string): string {
  const prefix = home ? managedCliDir(spec, home) : `<nexon-home>/tools/${spec.program}`;
  return `npm install --prefix "${prefix}" ${cliPackageSpecifier(spec)} --no-save --no-audit --no-fund --ignore-scripts`;
}

/** First existing file named `name` on PATH, with surrounding quotes stripped from entries. */
function findOnPath(name: string): string | undefined {
  const pathEnv = process.env.PATH ?? process.env.Path ?? "";
  for (const raw of pathEnv.split(path.delimiter)) {
    const dir = raw.trim().replace(/^"|"$/g, "");
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export interface NpmInvocation {
  program: string;
  args: string[];
  env?: Record<string, string>;
}

/**
 * npm invocation without a shell. Node cannot spawn a `.cmd` shim directly on Windows (EINVAL),
 * and the kernel runs under Electron's node binary where no npm-cli.js sits next to execPath, so
 * look for npm's CLI script beside npm.cmd on PATH (or beside the running node) and run it with
 * node.exe. Only when neither exists does it go through cmd.exe, which can run the .cmd shim.
 */
export function resolveNpmInvocation(args: string[]): NpmInvocation {
  if (process.platform !== "win32") return { program: "npm", args };
  const candidates: string[] = [];
  const npmCmd = findOnPath("npm.cmd");
  if (npmCmd) {
    const dir = path.dirname(npmCmd);
    candidates.push(path.join(dir, "node_modules", "npm", "bin", "npm-cli.js"));
    const nodeExe = path.join(dir, "node.exe");
    for (const npmCli of candidates) {
      if (!existsSync(npmCli)) continue;
      if (existsSync(nodeExe)) return { program: nodeExe, args: [npmCli, ...args] };
      return {
        program: process.execPath,
        args: [npmCli, ...args],
        env: { ELECTRON_RUN_AS_NODE: "1" },
      };
    }
  }
  const besideExec = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (existsSync(besideExec)) return { program: process.execPath, args: [besideExec, ...args] };
  if (npmCmd) {
    const comspec = process.env.ComSpec ?? "cmd.exe";
    const quoted = args.map((arg) => (/[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg));
    return { program: comspec, args: ["/d", "/s", "/c", `"${npmCmd}" ${quoted.join(" ")}`] };
  }
  return { program: "npm.cmd", args };
}

/** Spawn a command directly, capturing output and enforcing a timeout. */
function spawnInstall(program: string, args: string[], opts: { timeoutMs?: number; cwd?: string; env?: Record<string, string> }): Promise<CliExecResult> {
  const timeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : CLI_INSTALL_TIMEOUT_MS;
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
      child = spawn(program, args, {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
      });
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
}

/** The default exec used when no test double is injected: resolves npm through node. */
const defaultInstallExec: CliExec = (program, args, opts = {}) => {
  if (program === "npm" || program === "npm.cmd") {
    const invocation = resolveNpmInvocation(args);
    return spawnInstall(invocation.program, invocation.args, {
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      ...(invocation.env ? { env: invocation.env } : {}),
    });
  }
  return spawnInstall(program, args, {
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
  });
};

async function probeManagedVersion(
  exec: CliExec,
  executable: string,
  versionArgs: string[],
): Promise<{ ok: boolean; version?: string }> {
  const result = await safeExec(exec, executable, versionArgs, {});
  if (result.code !== 0) return { ok: false };
  const version = parseVersion(`${result.stdout}\n${result.stderr}`);
  return version ? { ok: true, version } : { ok: true };
}

export interface EnsureCliInstalledOptions {
  home?: string;
  exec?: CliExec;
  timeoutMs?: number;
}

export interface EnsureCliInstalledResult {
  ok: boolean;
  installed: boolean;
  version?: string;
  executable?: string;
  error?: string;
}

/**
 * Make sure the CLI is available: reuse a managed install whose version satisfies the minimum,
 * otherwise install the package into the managed directory. Never installs globally. When the
 * injected exec is used in tests the fake is responsible for creating the shim files the same way
 * npm would.
 */
export async function ensureCliInstalled(
  spec: CliConnectorSpec,
  opts: EnsureCliInstalledOptions = {},
): Promise<EnsureCliInstalledResult> {
  const home = opts.home ?? resolveNexonHome();
  const exec = opts.exec ?? defaultInstallExec;
  const versionArgs = spec.versionArgs ?? ["--version"];

  const existing = resolveCliExecutable(spec, home);
  if (existing.managed) {
    const probed = await probeManagedVersion(exec, existing.executable, versionArgs);
    const meetsMin =
      spec.minVersion === undefined ||
      (probed.version !== undefined && compareSemver(probed.version, spec.minVersion) >= 0);
    if (probed.ok && meetsMin) {
      return {
        ok: true,
        installed: true,
        executable: existing.executable,
        ...(probed.version ? { version: probed.version } : {}),
      };
    }
  }

  const dir = managedCliDir(spec, home);
  try {
    mkdirSync(dir, { recursive: true });
  } catch (err) {
    return {
      ok: false,
      installed: false,
      error: `无法创建 CLI 管理目录 ${dir}：${summarize(errorMessage(err))}`,
    };
  }
  // Always ask for "npm": the default exec resolves it to npm's CLI script under node (the only
  // form Windows can spawn without a shell), and an injected exec sees the plain command.
  const installResult = await safeExec(exec, "npm", cliInstallArgs(spec, home), {
    timeoutMs: opts.timeoutMs ?? CLI_INSTALL_TIMEOUT_MS,
    cwd: dir,
  });
  if (installResult.code !== 0) {
    const summary = summarize(installResult.stderr.trim() || installResult.stdout.trim());
    const reason = installResult.code === null ? "超时或无法启动 npm" : `退出码 ${installResult.code}`;
    return {
      ok: false,
      installed: false,
      error: `安装 ${spec.packageName} 到 ${dir} 失败（${reason}）${summary ? `：${summary}` : ""}`,
    };
  }
  const installed = resolveCliExecutable(spec, home);
  if (!installed.managed) {
    return {
      ok: false,
      installed: false,
      error: `npm 安装 ${spec.packageName} 完成，但未在 ${dir} 找到可执行文件 ${spec.program}。`,
    };
  }
  const probed = await probeManagedVersion(exec, installed.executable, versionArgs);
  if (!probed.ok) {
    return {
      ok: false,
      installed: false,
      executable: installed.executable,
      error: `已安装 ${spec.packageName}，但 ${spec.program} 无法运行。`,
    };
  }
  return {
    ok: true,
    installed: true,
    executable: installed.executable,
    ...(probed.version ? { version: probed.version } : {}),
  };
}
