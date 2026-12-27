import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Windows has no POSIX process groups: Git Bash's `-l` shell forks and re-parents grandchildren,
 * so `taskkill /T` and ParentProcessId walks miss them once intermediate shells exit and leave
 * background commands running after stop or holding their working directory.
 *
 * A tiny native host creates a Windows Job Object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, starts
 * the selected bash through CreateProcessW with the command as a direct quoted argument and
 * inherited stdio, then assigns the suspended process to the Job before resuming it. No child can
 * escape between creation and assignment, stdin is a NUL handle (EOF), and the host never pumps
 * output or waits for background children that inherited a pipe. On normal exit it clears
 * kill-on-close so `nohup ... &` background jobs survive; when a stop kills the host, the kernel
 * closes the Job handle and terminates every process still attached to the Job. The host is
 * compiled once from embedded source into the user's cache directory; a plain bash spawn is used
 * if compilation is unavailable, with a warning so the fallback is not silent.
 */
const CSHARP_SOURCE = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class JobHost {
  const int MAX_COMMAND_LINE = 8000;
  const uint KILL_ON_JOB_CLOSE = 0x2000;
  const uint HANDLE_FLAG_INHERIT = 0x1;
  const uint GENERIC_READ = 0x80000000;
  const uint FILE_SHARE_READ_WRITE = 0x3;
  const uint OPEN_EXISTING = 3;
  const uint FILE_ATTRIBUTE_NORMAL = 0x80;
  const uint CREATE_SUSPENDED = 0x4;
  const uint CREATE_NO_WINDOW = 0x08000000;
  const uint STARTF_USESHOWWINDOW = 0x1;
  const uint STARTF_USESTDHANDLES = 0x100;
  const int STD_OUTPUT_HANDLE = -11;
  const int STD_ERROR_HANDLE = -12;
  const uint WAIT_INFINITE = 0xFFFFFFFF;
  static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct STARTUPINFO {
    public int cb;
    public IntPtr lpReserved;
    public IntPtr lpDesktop;
    public IntPtr lpTitle;
    public int dwX;
    public int dwY;
    public int dwXSize;
    public int dwYSize;
    public int dwXCountChars;
    public int dwYCountChars;
    public int dwFillAttribute;
    public int dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public int dwProcessId;
    public int dwThreadId;
  }

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, EntryPoint = "CreateJobObjectW")]
  static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr handle);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, EntryPoint = "CreateFileW")]
  static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr GetStdHandle(int which);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, EntryPoint = "CreateProcessW")]
  static extern bool CreateProcessW(
    string applicationName,
    StringBuilder commandLine,
    IntPtr processAttributes,
    IntPtr threadAttributes,
    bool inheritHandles,
    uint creationFlags,
    IntPtr environment,
    string currentDirectory,
    ref STARTUPINFO startupInfo,
    out PROCESS_INFORMATION processInformation);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint ResumeThread(IntPtr thread);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateProcess(IntPtr process, uint exitCode);

  static int Fail(string what, int code) {
    Console.Error.WriteLine("JobHost: " + what + " failed (Win32 error " + code + ")");
    return 125;
  }

  static void AppendQuoted(StringBuilder output, string value) {
    output.Append('"');
    int backslashes = 0;
    for (int i = 0; i < value.Length; i++) {
      char ch = value[i];
      if (ch == '\\') {
        backslashes++;
      } else if (ch == '"') {
        output.Append('\\', backslashes * 2 + 1);
        output.Append('"');
        backslashes = 0;
      } else {
        if (backslashes > 0) {
          output.Append('\\', backslashes);
          backslashes = 0;
        }
        output.Append(ch);
      }
    }
    if (backslashes > 0) output.Append('\\', backslashes * 2);
    output.Append('"');
  }

  static string BuildCommandLine(string bash, string flags, string command) {
    StringBuilder line = new StringBuilder();
    AppendQuoted(line, bash);
    line.Append(' ').Append(flags).Append(' ');
    AppendQuoted(line, command);
    return line.ToString();
  }

  static bool SetKillOnClose(IntPtr job, bool enabled) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    if (enabled) info.BasicLimitInformation.LimitFlags = KILL_ON_JOB_CLOSE;
    int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
    IntPtr pointer = Marshal.AllocHGlobal(size);
    try {
      Marshal.StructureToPtr(info, pointer, false);
      return SetInformationJobObject(job, 9, pointer, (uint)size);
    } finally {
      Marshal.FreeHGlobal(pointer);
    }
  }

  static bool MakeInheritable(IntPtr handle) {
    return SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
  }

  public static int Main(string[] args) {
    if (args.Length != 3) {
      Console.Error.WriteLine("JobHost: expected <bash> <flag> <command>");
      return 125;
    }
    string bash = args[0];
    string flags = args[1];
    string command = args[2];
    if (flags != "-lc" && flags != "-c") {
      Console.Error.WriteLine("JobHost: unsupported bash flag " + flags);
      return 125;
    }
    if (command.IndexOf('\0') >= 0) {
      Console.Error.WriteLine("JobHost: command contains a NUL character; not started");
      return 126;
    }
    string commandLine = BuildCommandLine(bash, flags, command);
    if (commandLine.Length > MAX_COMMAND_LINE) {
      Console.Error.WriteLine("JobHost: command line is too long (" + commandLine.Length + " > " + MAX_COMMAND_LINE + "); not started");
      return 126;
    }

    IntPtr job = IntPtr.Zero;
    IntPtr nul = IntPtr.Zero;
    IntPtr process = IntPtr.Zero;
    IntPtr thread = IntPtr.Zero;
    try {
      job = CreateJobObjectW(IntPtr.Zero, null);
      if (job == IntPtr.Zero) return Fail("CreateJobObject", Marshal.GetLastWin32Error());
      if (!SetKillOnClose(job, true)) return Fail("SetInformationJobObject(kill-on-close)", Marshal.GetLastWin32Error());

      nul = CreateFileW("NUL", GENERIC_READ, FILE_SHARE_READ_WRITE, IntPtr.Zero, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
      if (nul == IntPtr.Zero || nul == INVALID_HANDLE_VALUE) return Fail("open NUL for stdin", Marshal.GetLastWin32Error());
      if (!MakeInheritable(nul)) return Fail("SetHandleInformation(stdin)", Marshal.GetLastWin32Error());

      IntPtr stdout = GetStdHandle(STD_OUTPUT_HANDLE);
      IntPtr stderr = GetStdHandle(STD_ERROR_HANDLE);
      if (stdout == IntPtr.Zero || stdout == INVALID_HANDLE_VALUE) return Fail("GetStdHandle(stdout)", Marshal.GetLastWin32Error());
      if (stderr == IntPtr.Zero || stderr == INVALID_HANDLE_VALUE) return Fail("GetStdHandle(stderr)", Marshal.GetLastWin32Error());
      if (!MakeInheritable(stdout)) return Fail("SetHandleInformation(stdout)", Marshal.GetLastWin32Error());
      if (!MakeInheritable(stderr)) return Fail("SetHandleInformation(stderr)", Marshal.GetLastWin32Error());

      STARTUPINFO startup = new STARTUPINFO();
      startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
      startup.dwFlags = (int)(STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW);
      startup.wShowWindow = 0;
      startup.hStdInput = nul;
      startup.hStdOutput = stdout;
      startup.hStdError = stderr;

      PROCESS_INFORMATION info;
      StringBuilder mutableCommandLine = new StringBuilder(commandLine, commandLine.Length + 1);
      if (!CreateProcessW(
          bash, mutableCommandLine, IntPtr.Zero, IntPtr.Zero, true,
          CREATE_SUSPENDED | CREATE_NO_WINDOW, IntPtr.Zero, Environment.CurrentDirectory,
          ref startup, out info)) {
        return Fail("CreateProcess", Marshal.GetLastWin32Error());
      }
      process = info.hProcess;
      thread = info.hThread;

      // The process is still suspended, so no grandchild can be created before it joins the Job.
      if (!AssignProcessToJobObject(job, process)) {
        int code = Marshal.GetLastWin32Error();
        TerminateProcess(process, 1);
        return Fail("AssignProcessToJobObject", code);
      }
      uint previousSuspendCount = ResumeThread(thread);
      if (previousSuspendCount == 0xFFFFFFFF) {
        int code = Marshal.GetLastWin32Error();
        TerminateProcess(process, 1);
        return Fail("ResumeThread", code);
      }

      uint waited = WaitForSingleObject(process, WAIT_INFINITE);
      if (waited != 0) {
        int code = Marshal.GetLastWin32Error();
        TerminateProcess(process, 1);
        return Fail("WaitForSingleObject", code);
      }
      uint exitCode;
      if (!GetExitCodeProcess(process, out exitCode)) return Fail("GetExitCodeProcess", Marshal.GetLastWin32Error());

      // Natural exit: background jobs that inherited stdout/stderr must survive. A forced stop kills
      // this host process, closing the Job handle while kill-on-close is still set.
      if (!SetKillOnClose(job, false)) {
        return Fail("SetInformationJobObject(clear kill-on-close)", Marshal.GetLastWin32Error());
      }
      return unchecked((int)exitCode);
    } finally {
      if (thread != IntPtr.Zero) CloseHandle(thread);
      if (process != IntPtr.Zero) CloseHandle(process);
      if (nul != IntPtr.Zero && nul != INVALID_HANDLE_VALUE) CloseHandle(nul);
      if (job != IntPtr.Zero) CloseHandle(job);
    }
  }
}
`.trim();

let cachedExePath: string | null | undefined;
let warnedFallback = false;

/**
 * Git Bash/MSYS2 truncates its Windows command line at about 8192 UTF-16 code units (with the
 * terminating NUL). Leave headroom for the shell path, flags and quote escaping so an oversized
 * command is rejected explicitly instead of being cut off mid-script.
 */
const MAX_BASH_COMMAND_LINE = 8000;

/** Quote one argument for the MSVC/CommandLineToArgvW rules used by Node and the Job host. */
function quoteWindowsArg(value: string): string {
  let out = '"';
  let backslashes = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "\\") {
      backslashes++;
    } else if (ch === '"') {
      out += "\\".repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      if (backslashes > 0) {
        out += "\\".repeat(backslashes);
        backslashes = 0;
      }
      out += ch;
    }
  }
  if (backslashes > 0) out += "\\".repeat(backslashes * 2);
  return `${out}"`;
}

function bashCommandLine(shell: string, login: boolean, command: string): string {
  return `${quoteWindowsArg(shell)} ${login ? "-lc" : "-c"} ${quoteWindowsArg(command)}`;
}

function validateWindowsCommand(shell: string, login: boolean, command: string): void {
  if (shell.includes("\0") || command.includes("\0")) {
    throw new Error("[nexon] the command contains a NUL character and cannot be passed to bash on Windows; nothing was run.");
  }
  const lineLength = bashCommandLine(shell, login, command).length;
  if (lineLength > MAX_BASH_COMMAND_LINE) {
    throw new Error(`[nexon] command is too long for bash on Windows (${lineLength} UTF-16 code units with quoting; safe limit ${MAX_BASH_COMMAND_LINE}); nothing was run. Write the script to a file with the write tool and run bash <file> instead.`);
  }
}

/**
 * Validate a cached host binary against its SHA-256 manifest (written next to it at compile time)
 * and check PE headers, so a stray MZ stub or a corrupted/tampered cache file is never executed.
 */
function hostExecutableLooksValid(file: string, expectedHash?: string): string | null {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size < 4096) return null;
    const bytes = fs.readFileSync(file);
    if (bytes[0] !== 0x4d || bytes[1] !== 0x5a) return null;
    const peOffset = bytes.readUInt32LE(0x3c);
    if (peOffset <= 0 || peOffset + 6 > bytes.length) return null;
    if (bytes.readUInt32LE(peOffset) !== 0x00004550) return null; // "PE\0\0"
    const hash = crypto.createHash("sha256").update(bytes).digest("hex");
    if (expectedHash !== undefined && hash !== expectedHash) return null;
    return hash;
  } catch {
    return null;
  }
}

function powershellPath(): string {
  const root = process.env.SystemRoot || "C:\\Windows";
  const candidate = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return fs.existsSync(candidate) ? candidate : "powershell.exe";
}

function secureCacheDirectory(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform !== "win32") {
    try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
    return;
  }
  // Restrict the cache folder to the current user so another principal cannot plant a binary.
  try {
    const icacls = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe");
    spawnSync(fs.existsSync(icacls) ? icacls : "icacls.exe", [dir, "/inheritance:r", "/grant:r", `${process.env.USERNAME ?? "*"}:(OI)(CI)F`], {
      stdio: "ignore", timeout: 10_000, windowsHide: true,
    });
  } catch { /* ACL hardening is best effort */ }
}

/** Locate or compile the Job host executable once per machine/version. Returns null if unavailable. */
export function ensureWindowsJobHost(home?: string): string | null {
  if (process.platform !== "win32") return null;
  if (cachedExePath !== undefined) {
    if (!cachedExePath) return null;
    // Re-verify the cached file on every use so replacement after first lookup is caught.
    if (hostExecutableLooksValid(cachedExePath) !== null) return cachedExePath;
    cachedExePath = undefined;
  }
  const base = home ?? process.env.NEXON_HOME ?? path.join(process.env.USERPROFILE || osHome(), ".nexon");
  const cacheDir = path.join(base, "cache", "bin");
  const digest = crypto.createHash("sha256").update(CSHARP_SOURCE).digest("hex").slice(0, 12);
  const exePath = path.join(cacheDir, `nexon-job-host-${digest}.exe`);
  const hashFile = `${exePath}.sha256`;

  try {
    secureCacheDirectory(cacheDir);
    try {
      const recorded = fs.readFileSync(hashFile, "utf8").trim();
      if (hostExecutableLooksValid(exePath, recorded)) { cachedExePath = exePath; return exePath; }
    } catch { /* missing or stale manifest: rebuild */ }
    if (fs.existsSync(exePath)) {
      try { fs.rmSync(exePath, { force: true }); } catch { /* locked */ }
    }
    const randomSuffix = crypto.randomBytes(8).toString("hex");
    const tempExe = path.join(cacheDir, `nexon-job-host-${digest}-${randomSuffix}.tmp.exe`);
    const csFile = tempExe + ".cs";
    fs.writeFileSync(csFile, CSHARP_SOURCE, { encoding: "utf8", mode: 0o600 });
    const ps = `$ErrorActionPreference='Stop'; Add-Type -OutputType ConsoleApplication -OutputAssembly ${psQuote(tempExe)} -Path ${psQuote(csFile)} -ReferencedAssemblies System.dll,System.Core.dll`;
    const r = spawnSync(powershellPath(), ["-NoProfile", "-NonInteractive", "-Command", ps], {
      stdio: "ignore", timeout: 20000, windowsHide: true,
    });
    try { fs.rmSync(csFile, { force: true }); } catch { /* cleanup */ }
    const tempHash = hostExecutableLooksValid(tempExe);
    if (r.status !== 0 || !tempHash) {
      try { fs.rmSync(tempExe, { force: true }); } catch { /* ignore */ }
      cachedExePath = null;
      return null;
    }
    fs.writeFileSync(`${tempExe}.sha256`, tempHash, { encoding: "utf8", mode: 0o600 });
    try {
      fs.renameSync(tempExe, exePath);
      fs.renameSync(`${tempExe}.sha256`, hashFile);
    } catch {
      // Another process won the race; use its verified file.
      try { fs.rmSync(tempExe, { force: true }); } catch { /* ignore */ }
      try { fs.rmSync(`${tempExe}.sha256`, { force: true }); } catch { /* ignore */ }
    }
    let recorded = "";
    try { recorded = fs.readFileSync(hashFile, "utf8").trim(); } catch { /* handled below */ }
    cachedExePath = hostExecutableLooksValid(exePath, recorded) ? exePath : null;
  } catch {
    cachedExePath = null;
  }
  return cachedExePath;
}

function psQuote(text: string): string { return `'${text.replace(/'/g, "''")}'`; }
function osHome(): string { return process.env.HOMEDRIVE ? `${process.env.HOMEDRIVE}${process.env.HOMEPATH ?? ""}` : "."; }

/** Spawn a command either in a Windows Job Object host (with a fallback to plain bash) or normal bash. */
export function spawnTaskShell(shell: string, command: string, cwd: string, env: NodeJS.ProcessEnv, home?: string, login = true): ChildProcess {
  if (process.platform === "win32") validateWindowsCommand(shell, login, command);
  const host = ensureWindowsJobHost(home);
  if (!host) {
    if (process.platform === "win32" && !warnedFallback) {
      warnedFallback = true;
      process.emitWarning(
        "Windows Job Object host is unavailable; commands fall back to taskkill /T and cannot guarantee descendant cleanup",
        { code: "NEXON_JOB_HOST_FALLBACK" },
      );
    }
    return spawn(shell, [login ? "-lc" : "-c", command], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  }
  const child = spawn(host, [shell, login ? "-lc" : "-c", command], {
    cwd,
    env,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  (child as ChildProcess & { jobHost?: boolean }).jobHost = true;
  return child;
}

/**
 * Kill a command started through `spawnTaskShell`. Killing the host closes its Job handle, which
 * makes the Windows kernel end every process inside it — including orphaned grandchildren. The host
 * is terminated through its process handle, not a PID lookup, so a reused PID is never killed.
 */
export function killTaskShell(child: ChildProcess, timeoutMs = 5000): boolean {
  if (child.exitCode !== null || child.signalCode !== null) return false;
  const isJobHost = (child as ChildProcess & { jobHost?: boolean }).jobHost === true;
  if (process.platform === "win32") {
    if (isJobHost) {
      try { return child.kill("SIGKILL"); } catch { return false; }
    }
    const pid = child.pid;
    if (pid === undefined) {
      try { return child.kill("SIGKILL"); } catch { return false; }
    }
    let ok = false;
    try {
      const r = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", timeout: timeoutMs, windowsHide: true });
      ok = r.status === 0;
    } catch { /* fall back to direct kill */ }
    try { ok = child.kill("SIGKILL") || ok; } catch { /* gone */ }
    return ok;
  }
  const pid = child.pid;
  if (pid === undefined) {
    try { return child.kill("SIGKILL"); } catch { return false; }
  }
  try { process.kill(-pid, "SIGKILL"); return true; } catch {
    try { return child.kill("SIGKILL"); } catch { return false; }
  }
}
