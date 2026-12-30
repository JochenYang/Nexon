/**
 * Precompiles the Windows Shell association helper with the built-in .NET Framework compiler so
 * packaged Windows builds ship a signed-by-build binary under extraResources and never compile an
 * unsigned exe into the user's %TEMP% at runtime (no antivirus/AppLocker friction on first click).
 *
 * Output (`resources/file-open-helper/file-open-helper.exe`) is gitignored and only produced on
 * Windows hosts; non-Windows builds skip it cleanly.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const outDir = path.join(root, "resources", "file-open-helper");
// Keep the directory present on every host so `win.extraResources` never references a missing folder
// when cross-packaging Windows targets from a non-Windows CI runner.
fs.mkdirSync(outDir, { recursive: true });

if (process.platform !== "win32") {
  process.exit(0);
}

const winDir = process.env.WINDIR || "C:\\Windows";
const cscCandidates = [
  path.join(winDir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
  path.join(winDir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
];
const csc = cscCandidates.find((candidate) => fs.existsSync(candidate));
if (!csc) {
  // No system C# compiler: dev machines still compile on demand; CI Windows runners have it.
  console.warn("[precompile-file-open-helper] csc.exe not found; packaged builds will fall back to on-demand compile");
  process.exit(0);
}

const outExe = path.join(outDir, "file-open-helper.exe");
const csFile = path.join(root, "src", "file-open-helper.cs");
execFileSync(
  csc,
  [
    "/nologo",
    "/optimize",
    "/target:exe",
    `/out:${outExe}`,
    "/r:System.Web.Extensions.dll",
    "/r:System.Drawing.dll",
    "/r:System.Windows.Forms.dll",
    csFile,
  ],
  { windowsHide: true, timeout: 60_000, stdio: "inherit" },
);
if (!fs.existsSync(outExe)) {
  throw new Error("precompile-file-open-helper: compiler produced no executable");
}
