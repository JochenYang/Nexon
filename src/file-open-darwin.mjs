/**
 * macOS file-association backend using system tools only (osascript + NSWorkspace, sips, open).
 * No third-party packages and no shell interpolation: every external call passes an argv array.
 *
 * Candidate id is SHA-256(app bundle path) so open() re-resolves against NSWorkspace's current
 * URLsForApplications list before launching via `open -a <bundle> <file>` and never trusts a path
 * sent by the client.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const OSASCRIPT_TIMEOUT_MS = 10_000;
const SIPS_TIMEOUT_MS = 10_000;

export function macCandidateId(appBundlePath) {
  return crypto.createHash("sha256").update(String(appBundlePath)).digest("hex").slice(0, 32);
}

// JXA asks NSWorkspace for every app that can open `path` and for the default app.
const LIST_SCRIPT = `
ObjC.import('AppKit');
ObjC.import('Foundation');
function run(argv) {
  const filePath = String(argv[0]);
  const url = $.NSURL.fileURLWithPath(filePath);
  const ws = $.NSWorkspace.sharedWorkspace;
  const urls = ws.URLsForApplicationsToOpenURL(url);
  const defUrl = ws.URLForApplicationToOpenURL(url);
  const apps = [];
  if (urls) {
    for (let i = 0; i < urls.count; i++) {
      const appUrl = urls.objectAtIndex(i);
      const p = ObjC.unwrap(appUrl.path);
      if (p) apps.push(p);
    }
  }
  const defPath = defUrl ? ObjC.unwrap(defUrl.path) : "";
  return JSON.stringify({ apps, defaultPath: defPath || "" });
}
`;

function runOsaScript(source, arg) {
  return execFileAsync("osascript", ["-l", "JavaScript", "-e", source, arg], {
    timeout: OSASCRIPT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  });
}

export async function listMacFileApps(filePath) {
  if (process.platform !== "darwin") return { apps: [] };
  const { stdout } = await runOsaScript(LIST_SCRIPT, filePath);
  // An empty or malformed reply means the JXA query did not run or produced nothing: report it as
  // a failure rather than presenting "no applications" as a real answer.
  const raw = String(stdout || "").trim();
  if (raw === "") throw new Error("macOS application enumeration returned no output");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("macOS application enumeration returned invalid output");
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.apps)) {
    throw new Error("macOS application enumeration returned an unexpected result");
  }
  const defaultPath = typeof parsed.defaultPath === "string" ? parsed.defaultPath : "";
  const seen = new Set();
  const apps = [];
  for (const raw of Array.isArray(parsed.apps) ? parsed.apps : []) {
    if (typeof raw !== "string" || !raw) continue;
    if (seen.has(raw)) continue;
    seen.add(raw);
    const name = raw.split("/").pop().replace(/\.app$/i, "");
    const iconDataUrl = await extractMacBundleIcon(raw);
    apps.push({
      id: macCandidateId(raw),
      name,
      iconDataUrl,
      isDefault: Boolean(defaultPath) && raw === defaultPath,
      kind: "general",
      // Internal bundle path kept only in process memory mapping, stripped by file-apps.ts.
      appPath: raw,
    });
  }
  return { apps };
}

const iconCache = new Map();

async function extractMacBundleIcon(bundlePath) {
  if (iconCache.has(bundlePath)) return iconCache.get(bundlePath);
  let dataUrl = null;
  try {
    // Find CFBundleIconFile from Info.plist via PlistBuddy, then convert icns -> 64px PNG in memory via sips stdout.
    const plistPath = `${bundlePath}/Contents/Info.plist`;
    const iconNames = ["AppIcon.icns", "appicon.icns"];
    try {
      const { stdout } = await execFileAsync(
        "/usr/libexec/PlistBuddy",
        ["-c", "Print :CFBundleIconFile", plistPath],
        { timeout: 4000, maxBuffer: 8192 },
      );
      const value = String(stdout).trim();
      if (value) iconNames.unshift(value.endsWith(".icns") ? value : `${value}.icns`);
    } catch { /* fall back to common icon file names */ }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-mac-icon-"));
    try {
      const tmpPng = path.join(tmpDir, "icon.png");
      for (const iconName of iconNames) {
        const icnsPath = path.join(bundlePath, "Contents", "Resources", iconName);
        try {
          await execFileAsync(
            "sips",
            ["-s", "format", "png", "-z", "64", "64", icnsPath, "--out", tmpPng],
            { timeout: SIPS_TIMEOUT_MS, maxBuffer: 64 * 1024 },
          );
          const buf = fs.readFileSync(tmpPng);
          if (buf.length > 45 && buf.length <= 65536 && buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
            dataUrl = `data:image/png;base64,${buf.toString("base64")}`;
            break;
          }
        } catch { /* try next icon name */ }
      }
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  } catch {
    dataUrl = null;
  }
  iconCache.set(bundlePath, dataUrl);
  return dataUrl;
}

export async function openMacFileWithApp(filePath, appId) {
  if (process.platform !== "darwin") throw new Error("unsupported");
  // Re-query NSWorkspace to resolve the opaque id to a current registered app bundle.
  const listed = await listMacFileApps(filePath);
  const found = listed.apps.find((a) => a.id === appId);
  if (!found || !found.appPath) {
    throw new Error("application_not_available");
  }
  // Argument array; `open -a <bundle> <file>` invokes LaunchServices without any shell parsing.
  await execFileAsync("open", ["-a", found.appPath, filePath], {
    timeout: 15_000,
    maxBuffer: 64 * 1024,
  });
  return { ok: true };
}

export async function chooseMacFileApp(filePath) {
  if (process.platform !== "darwin") return { ok: false, cancelled: true };
  // Present a native macOS file-picker filtered to .app bundles in /Applications & Spotlight defaults,
  // then open the chosen app via `open -a` (cancel silently closes the dialog).
  const CHOOSE_SCRIPT = `
ObjC.import('AppKit');
function run(argv) {
  const panel = $.NSOpenPanel.openPanel;
  panel.title = 'Choose Application';
  panel.canChooseFiles = true;
  panel.canChooseDirectories = false;
  panel.allowsMultipleSelection = false;
  panel.allowedFileTypes = ['app'];
  panel.directoryURL = $.NSURL.fileURLWithPath('/Applications');
  const response = panel.runModal;
  if (response === $.NSModalResponseOK) {
    const url = panel.URLs.objectAtIndex(0);
    return JSON.stringify({ ok: true, appPath: ObjC.unwrap(url.path) });
  } else {
    return JSON.stringify({ ok: false, cancelled: true });
  }
}
`;
  const { stdout } = await runOsaScript(CHOOSE_SCRIPT, filePath);
  const raw = String(stdout || "").trim();
  // Empty output is a failed picker run, not a person cancelling the dialog.
  if (raw === "") throw new Error("macOS application chooser returned no output");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("macOS application chooser returned invalid output");
  }
  if (parsed && parsed.ok && typeof parsed.appPath === "string" && parsed.appPath !== "") {
    await execFileAsync("open", ["-a", parsed.appPath, filePath], { timeout: 15_000 });
    return { ok: true, cancelled: false };
  }
  if (parsed && parsed.ok === false && parsed.cancelled === true) {
    return { ok: true, cancelled: true };
  }
  throw new Error("macOS application chooser returned an unexpected result");
}
