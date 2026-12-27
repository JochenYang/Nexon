import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Windows has no POSIX process groups: Git Bash's `-l` shell forks and re-parents grandchildren,
 * so `taskkill /T` and ParentProcessId walks miss them once intermediate shells exit and leave
 * background commands running after stop or holding their working directory.
 *
 * A tiny native host creates a Windows Job Object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, spawns
 * the shell inside it and streams stdout/stderr back. When the host is killed, closing its Job
 * handle makes the Windows kernel terminate every process still attached to the Job. The host is
 * compiled once from embedded source into the user's cache directory; a plain bash spawn is used
 * if compilation is unavailable.
 */
const CSHARP_SOURCE = [
  "using System;",
  "using System.Diagnostics;",
  "using System.IO;",
  "using System.Runtime.InteropServices;",
  "using System.Text;",
  "using System.Threading;",
  "public static class JobHost {",
  "  [StructLayout(LayoutKind.Sequential)] struct JOBOBJECT_BASIC_LIMIT_INFORMATION {",
  "    public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags;",
  "    public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit;",
  "    public IntPtr Affinity; public uint PriorityClass, SchedulingClass;",
  "  }",
  "  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong A,B,C,D,E,F; }",
  "  [StructLayout(LayoutKind.Sequential)] struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {",
  "    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation; public IO_COUNTERS IoInfo;",
  "    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;",
  "  }",
  "  [DllImport(\"kernel32.dll\", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attrs, string name);",
  "  [DllImport(\"kernel32.dll\", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int cls, IntPtr info, uint size);",
  "  [DllImport(\"kernel32.dll\", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);",
  "  [DllImport(\"kernel32.dll\")] static extern bool TerminateJobObject(IntPtr job, uint code);",
  "  [DllImport(\"kernel32.dll\")] static extern bool CloseHandle(IntPtr h);",
  "  static void Pump(Stream src, Stream dst) {",
  "    byte[] buf = new byte[16384];",
  "    try { int n; while ((n = src.Read(buf, 0, buf.Length)) > 0) { dst.Write(buf, 0, n); dst.Flush(); } } catch { }",
  "  }",
  "  public static int Main(string[] args) {",
  "    string workdir = Environment.GetEnvironmentVariable(\"NEXON_WRAPPER_CWD\") ?? Environment.CurrentDirectory;",
  "    string command = Environment.GetEnvironmentVariable(\"NEXON_WRAPPER_CMD\") ?? \"\";",
  "    string bash = Environment.GetEnvironmentVariable(\"NEXON_WRAPPER_BASH\") ?? \"bash\";",
  "    bool login = Environment.GetEnvironmentVariable(\"NEXON_WRAPPER_LOGIN\") == \"1\";",
  "    IntPtr job = CreateJobObject(IntPtr.Zero, null);",
  "    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();",
  "    info.BasicLimitInformation.LimitFlags = 0x2000;",
  "    int size = Marshal.SizeOf(info);",
  "    IntPtr ptr = Marshal.AllocHGlobal(size);",
  "    Marshal.StructureToPtr(info, ptr, false);",
  "    SetInformationJobObject(job, 9, ptr, (uint)size);",
  "    Marshal.FreeHGlobal(ptr);",
  "    string b64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(command));",
  "    string flags = login ? \"-lc\" : \"-c\";",
  "    var psi = new ProcessStartInfo(bash, flags + \" \\\"echo \" + b64 + \" | base64 -d | bash\\\"\") {",
  "      UseShellExecute = false, WorkingDirectory = workdir, RedirectStandardOutput = true, RedirectStandardError = true,",
  "      CreateNoWindow = true, StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8,",
  "    };",
  "    var proc = Process.Start(psi);",
  "    AssignProcessToJobObject(job, proc.Handle);",
  "    var stdout = Console.OpenStandardOutput();",
  "    var tOut = new Thread(() => Pump(proc.StandardOutput.BaseStream, stdout)) { IsBackground = true };",
  "    var tErr = new Thread(() => Pump(proc.StandardError.BaseStream, stdout)) { IsBackground = true };",
  "    tOut.Start(); tErr.Start();",
  "    proc.WaitForExit();",
  "    int code = proc.ExitCode;",
  "    tOut.Join(1500); tErr.Join(1500);",
  "    // Natural exit keeps intentional `nohup ... &` background jobs alive by clearing kill-on-close;",
  "    // a forced stop kills the host itself, closing the handle while KILL_ON_JOB_CLOSE is still set.",
  "    info.BasicLimitInformation.LimitFlags = 0;",
  "    IntPtr clearPtr = Marshal.AllocHGlobal(size);",
  "    Marshal.StructureToPtr(info, clearPtr, false);",
  "    SetInformationJobObject(job, 9, clearPtr, (uint)size);",
  "    Marshal.FreeHGlobal(clearPtr);",
  "    CloseHandle(job);",
  "    return code;",
  "  }",
  "}",
].join("\n");

let cachedExePath: string | null | undefined;

/** Locate or compile the Job host executable once per machine/version. Returns null if unavailable. */
export function ensureWindowsJobHost(home?: string): string | null {
  if (process.platform !== "win32") return null;
  if (cachedExePath !== undefined) return cachedExePath;
  const base = home ?? process.env.NEXON_HOME ?? path.join(process.env.USERPROFILE || osHome(), ".nexon");
  const cacheDir = path.join(base, "cache", "bin");
  const digest = crypto.createHash("sha256").update(CSHARP_SOURCE).digest("hex").slice(0, 12);
  const exePath = path.join(cacheDir, `nexon-job-host-${digest}.exe`);
  if (fs.existsSync(exePath)) { cachedExePath = exePath; return exePath; }

  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const tempExe = path.join(cacheDir, `nexon-job-host-${digest}-${process.pid}.tmp.exe`);
    const csFile = tempExe + ".cs";
    fs.writeFileSync(csFile, CSHARP_SOURCE, "utf8");
    const ps = `$ErrorActionPreference='Stop'; Add-Type -OutputType ConsoleApplication -OutputAssembly ${psQuote(tempExe)} -Path ${psQuote(csFile)} -ReferencedAssemblies System.dll,System.Core.dll`;
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
      stdio: "ignore", timeout: 20000, windowsHide: true,
    });
    try { fs.rmSync(csFile, { force: true }); } catch { /* cleanup */ }
    if (r.status !== 0 || !fs.existsSync(tempExe)) {
      try { fs.rmSync(tempExe, { force: true }); } catch { /* ignore */ }
      return null;
    }
    try {
      fs.renameSync(tempExe, exePath);
    } catch {
      // Another process compiled it first; use the winner.
      try { fs.rmSync(tempExe, { force: true }); } catch { /* ignore */ }
    }
    cachedExePath = fs.existsSync(exePath) ? exePath : null;
  } catch {
    cachedExePath = null;
  }
  return cachedExePath;
}

function psQuote(text: string): string { return `'${text.replace(/'/g, "''")}'`; }
function osHome(): string { return process.env.HOMEDRIVE ? `${process.env.HOMEDRIVE}${process.env.HOMEPATH ?? ""}` : "."; }

/** Spawn a command either in a Windows Job Object host (with a fallback to plain bash) or normal bash. */
export function spawnTaskShell(shell: string, command: string, cwd: string, env: NodeJS.ProcessEnv, home?: string, login = true): ChildProcess {
  const host = ensureWindowsJobHost(home);
  if (!host) {
    return spawn(shell, [login ? "-lc" : "-c", command], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  }
  const child = spawn(host, [], {
    cwd,
    env: { ...env, NEXON_WRAPPER_BASH: shell, NEXON_WRAPPER_CMD: command, NEXON_WRAPPER_CWD: cwd, NEXON_WRAPPER_LOGIN: login ? "1" : "0" },
    detached: true,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  (child as ChildProcess & { jobHost?: boolean }).jobHost = true;
  return child;
}

/**
 * Kill a command started through `spawnTaskShell`. Killing the host closes its Job handle, which
 * makes the Windows kernel end every process inside it — including orphaned grandchildren.
 */
export function killTaskShell(child: ChildProcess, timeoutMs = 5000): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (pid === undefined) return;
  const isJobHost = (child as ChildProcess & { jobHost?: boolean }).jobHost === true;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", timeout: timeoutMs, windowsHide: true });
    } catch { /* fall back to direct kill */ }
    try { child.kill("SIGKILL"); } catch { /* gone */ }
    if (!isJobHost) {
      // Non-job fallback still tries a descendant snapshot for ordinary unwrapped children.
      try { spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 3000, windowsHide: true }); } catch { /* gone */ }
    }
    return;
  }
  try { process.kill(-pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } }
}
