import type { FileOpenerId } from "./file-opener";

export interface FileApplication {
  id: string;
  name: string;
  iconDataUrl: string | null;
  isDefault: boolean;
}

export const FILE_APP_DIRECT_LIMIT = 3;

export interface GroupedFileApplications {
  direct: FileApplication[];
  overflow: FileApplication[];
  defaultApp: FileApplication | null;
}

/**
 * Order candidates by identity (never by display name, since two different installs can share a
 * name): the system default comes first, identities deduplicate, and at most three rows render on
 * the first level with the rest in the overflow submenu.
 */
export function groupFileApplications(apps: readonly FileApplication[]): GroupedFileApplications {
  const seen = new Set<string>();
  const unique: FileApplication[] = [];
  for (const app of apps) {
    if (!app.id || seen.has(app.id)) continue;
    seen.add(app.id);
    unique.push(app);
  }
  const defaultApp = unique.find((app) => app.isDefault) ?? null;
  const ordered = defaultApp ? [defaultApp, ...unique.filter((app) => app.id !== defaultApp.id)] : unique;
  return {
    direct: ordered.slice(0, FILE_APP_DIRECT_LIMIT),
    overflow: ordered.slice(FILE_APP_DIRECT_LIMIT),
    defaultApp,
  };
}

function normalizeDrive(pathValue: string): string {
  const m = /^([a-zA-Z]):/.exec(pathValue);
  return m ? m[1]!.toLowerCase() + ":" + pathValue.slice(2) : pathValue;
}

/**
 * Compute a POSIX-style relative path from `root` to `absolutePath` (`/` separators, no `./`).
 * Returns null when the file does not live under `root` or either path is not absolute.
 */
export function computeRelativeFilePath(root: string, absolutePath: string): string | null {
  if (!root || !absolutePath) return null;
  const clean = (p: string) => normalizeDrive(p.trim().replace(/\\/g, "/")).replace(/\/+$/, "");
  const rootNorm = clean(root);
  const targetNorm = clean(absolutePath);
  const rootIsAbs = /^[a-z]:\//i.test(rootNorm) || rootNorm.startsWith("/");
  const targetIsAbs = /^[a-z]:\//i.test(targetNorm) || targetNorm.startsWith("/");
  if (!rootIsAbs || !targetIsAbs) return null;
  if (rootNorm === targetNorm) return "";
  const prefix = rootNorm.endsWith("/") ? rootNorm : rootNorm + "/";
  if (!targetNorm.startsWith(prefix)) return null;
  return targetNorm.slice(prefix.length);
}

export type PrimaryOpenSpec =
  | { kind: "system"; appName: string | null; iconDataUrl: string | null }
  | { kind: "reveal" }
  | { kind: "editor"; editor: Exclude<FileOpenerId, "explorer" | "system">; appName: string | null; iconDataUrl: string | null };

/**
 * What the split button's primary half does, driven by the Settings "Default file opener"
 * preference (never mutated by one-off picks in the menu):
 * - `system`: the OS file association (preferring the queried default candidate).
 * - `explorer`: reveal in file manager.
 * - editor ids / `custom`: open with that editor or custom application.
 */
export function resolvePrimaryOpen(
  preference: FileOpenerId,
  apps: readonly FileApplication[],
  filePath: string,
  customAppPath: string | null,
): PrimaryOpenSpec {
  void filePath;
  void customAppPath;
  if (preference === "explorer") return { kind: "reveal" };
  if (preference === "system") {
    const sysDefault = apps.find((app) => app.isDefault) ?? null;
    return { kind: "system", appName: sysDefault?.name ?? null, iconDataUrl: sysDefault?.iconDataUrl ?? null };
  }
  // `code` / `cursor` / `windsurf` / `zed` / `custom` keep their own stored preference.
  return { kind: "editor", editor: preference, appName: null, iconDataUrl: null };
}
