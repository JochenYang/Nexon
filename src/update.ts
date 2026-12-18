import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Compare the installed version with the registry's latest. This only reports:
 * it never installs, downloads a package, or writes anything.
 *
 * Network failures and `offline: true` are normal outcomes (`checked: false`)
 * rather than errors, so a CLI can print the result on every start without a
 * connectivity requirement.
 */
export interface UpdateInfo {
  current: string;
  latest: string | null;
  newer: boolean;
  checked: boolean;
  detail: string;
}

interface UpdateOptions {
  timeoutMs?: number;
  offline?: boolean;
  registry?: string;
  pkg?: { name: string; version: string };
}

const DEFAULT_REGISTRY = "https://registry.npmjs.org";
const DEFAULT_TIMEOUT_MS = 5000;

interface ParsedVersion {
  parts: [number, number, number];
  pre: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** `package.json` sits one level above both `src/` (tsx) and `dist/` (build). */
function readOwnPackage(): { name: string; version: string } {
  try {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (isRecord(parsed) && typeof parsed.name === "string" && typeof parsed.version === "string") {
      return { name: parsed.name, version: parsed.version };
    }
  } catch {
    // A missing or malformed package.json must not make the update check throw.
  }
  return { name: "nexon", version: "0.0.0" };
}

/** Strict `major.minor.patch[-prerelease][+build]`, with a leading `v` allowed and no leading zeros. */
function parseVersion(input: string): ParsedVersion | null {
  const text = input.trim().replace(/^v/i, "").split("+")[0];
  const match =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/.exec(
      text,
    );
  if (!match) return null;
  return {
    parts: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split(".") : [],
  };
}

/** Semver ordering: a release outranks its prereleases, numeric ids rank lowest. */
function compareVersions(a: ParsedVersion, b: ParsedVersion): number {
  for (let i = 0; i < 3; i++) {
    if (a.parts[i] !== b.parts[i]) return a.parts[i] > b.parts[i] ? 1 : -1;
  }
  if (!a.pre.length && !b.pre.length) return 0;
  if (!a.pre.length) return 1;
  if (!b.pre.length) return -1;
  const length = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < length; i++) {
    const left = a.pre[i];
    const right = b.pre[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) {
      const difference = Number(left) - Number(right);
      if (difference !== 0) return difference > 0 ? 1 : -1;
    } else if (leftNumeric) {
      return -1;
    } else if (rightNumeric) {
      return 1;
    } else if (left !== right) {
      return left > right ? 1 : -1;
    }
  }
  return 0;
}

function normalizeTimeout(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS;
}

export async function checkUpdate(opts: UpdateOptions = {}): Promise<UpdateInfo> {
  const pkg = opts.pkg ?? readOwnPackage();
  const current = pkg.version;
  const base = (opts.registry ?? DEFAULT_REGISTRY).replace(/\/+$/, "");
  const offline = (detail: string): UpdateInfo => ({ current, latest: null, newer: false, checked: false, detail });

  if (opts.offline) return offline("offline mode: the registry was not contacted");
  if (!pkg.name) return offline("the package name is unknown");
  if (!parseVersion(current)) return offline(`the installed version ${current} is not valid semver`);

  // Scoped names keep their leading "@" and encode only the separator.
  const url = `${base}/${pkg.name.replace(/\//g, "%2F")}/latest`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(normalizeTimeout(opts.timeoutMs)),
    });
  } catch (err) {
    return offline(`registry request failed: ${messageOf(err)}`);
  }

  if (!response.ok) {
    void response.body?.cancel();
    return offline(`registry answered HTTP ${response.status}`);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return offline("registry returned a response that is not JSON");
  }
  const latest = isRecord(payload) && typeof payload.version === "string" ? payload.version : "";
  const parsedLatest = latest ? parseVersion(latest) : null;
  const parsedCurrent = parseVersion(current);
  if (!parsedLatest || !parsedCurrent) return offline("registry returned no usable version");

  const newer = compareVersions(parsedLatest, parsedCurrent) > 0;
  return {
    current,
    latest,
    newer,
    checked: true,
    detail: newer ? `a newer version is available: ${current} -> ${latest}` : `up to date (${current})`,
  };
}

export function renderUpdate(info: UpdateInfo): string {
  const lines = [
    `current: ${info.current}`,
    `latest:  ${info.latest ?? "-"}`,
    `newer:   ${info.newer ? "yes" : "no"}`,
    `checked: ${info.checked ? "yes" : "no"}`,
    `detail:  ${info.detail}`,
  ];
  if (info.newer) lines.push("", "Install it with: npm install -g nexon");
  return lines.join("\n");
}
