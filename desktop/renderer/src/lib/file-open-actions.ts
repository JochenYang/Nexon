import { api } from "../api";
import { computeRelativeFilePath } from "./open-file-menu-model";

interface DesktopSaveBridge {
  platform?: string;
  saveFileAs?: (cwd: string, path: string) => Promise<{ ok: boolean; cancelled?: boolean; path?: string }>;
  clipboardWriteText?: (text: string) => Promise<unknown>;
}

function desktopBridge(): DesktopSaveBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { nexonDesktop?: DesktopSaveBridge }).nexonDesktop;
}

export function currentPlatformId(): string {
  const fromShell = desktopBridge()?.platform;
  if (fromShell) return fromShell;
  if (typeof navigator === "undefined") return "";
  const ua = navigator.userAgent;
  if (/Windows/i.test(ua)) return "win32";
  if (/Mac OS X|Macintosh/i.test(ua)) return "darwin";
  return "linux";
}

export function revealMenuLabelKey(): string {
  const platform = currentPlatformId();
  if (platform === "darwin") return "fileMenuRevealMac";
  if (platform === "linux") return "fileMenuRevealLinux";
  return "fileMenuRevealWin";
}

export async function writeClipboardText(text: string): Promise<void> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch {
    // Fall through to the desktop bridge clipboard when the browser clipboard denies access.
  }
  const bridge = desktopBridge();
  if (bridge?.clipboardWriteText) {
    await bridge.clipboardWriteText(text);
    return;
  }
  throw new Error("Clipboard is not available.");
}

export function resolveAbsolutePath(cwd: string, filePath: string): string {
  // Git status paths are relative to cwd; the workbench file/list APIs also return relative paths.
  // Normalizing here guarantees api.fileApps / openFileApp / reveal / save-as all receive one path
  // anchored to the session's folder.
  if (/^([a-zA-Z]:[\\/]|[\\/])/.test(filePath)) return filePath;
  const cleanRel = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!cwd) return cleanRel;
  const sep = cwd.includes("\\") ? "\\" : "/";
  return cwd.replace(/[\\/]+$/, "") + sep + cleanRel.split("/").join(sep);
}

export function resolveMenuTargetPath(cwd: string, filePath: string): string {
  return resolveAbsolutePath(cwd, filePath);
}

export function resolveRelativePathLabel(cwd: string, absoluteOrRelativePath: string): string | null {
  const abs = resolveAbsolutePath(cwd, absoluteOrRelativePath);
  return computeRelativeFilePath(cwd, abs);
}

export type SaveAsOutcome = "saved" | "cancelled" | "downloaded";

/**
 * Save the original file bytes somewhere the person chooses. In Electron this opens the native
 * Save dialog and streams the source file from the local service to that path. In plain Web it
 * triggers a browser download (the browser chooses the folder).
 */
export async function saveFileWithDialog(cwd: string, filePath: string, fallbackName: string): Promise<SaveAsOutcome> {
  const bridge = desktopBridge();
  if (bridge?.saveFileAs) {
    const result = await bridge.saveFileAs(cwd, filePath);
    if (result.cancelled) return "cancelled";
    if (!result.ok) throw new Error("Save did not complete.");
    return "saved";
  }
  const href = api.downloadUrl(cwd, filePath);
  const link = document.createElement("a");
  link.href = href;
  link.download = fallbackName;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  return "downloaded";
}
