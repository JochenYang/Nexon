import fs from "node:fs";
import path from "node:path";
import { isCredentialPath } from "./policy.js";
import { isUnresolvableWorkdirPath, unsafeWorkdirReason } from "./session.js";

const MAX_MENTIONED_PATHS = 20;
const GUARD_DIRS = new Set([".nexon", ".nexon-session"]);
const EXTRA_CREDENTIAL = /(?:^|[\\/])(?:secrets?\.(?:json|ya?ml|txt|env)|my\.cnf|kubeconfig|service-account\.json|application_default_credentials\.json|credentials\.tfrc\.json|credentials?\.xml|\.vault-token|\.htpasswd|\.yarnrc\.yml|cookies\.sqlite|logins\.json|key4\.db|id_[^\\/]*_sk|Login Data|Cookies|Local State|[^\\/]*\.tfstate\.backup|[^\\/]*\.(?:ovpn|ppk|tfvars|tfstate|kdbx|har|publishsettings))$|\.kube[\\/]config$|\.docker[\\/]config\.json$/i;
const TRAILING_PUNCT = /[,.;:!?)\]}>。，；：！？）】》'"]+$/;

/** Nexon's own folders are refused at any depth and however they are spelled: a folder's case is not a boundary. */
function guardsPath(relative: string): boolean {
  return relative.split("/").some((segment) => GUARD_DIRS.has(segment.toLowerCase()));
}

/**
 * The name the OS itself gives a path: it expands a short name, resolves a stream back to the file
 * it belongs to and reports the case as it is stored. The plain resolver keeps the spelling it was
 * handed, which is how a stream or a re-cased folder used to slip past the filters below.
 */
function realPath(target: string): string {
  return fs.realpathSync.native ? fs.realpathSync.native(target) : fs.realpathSync(target);
}

/**
 * Whether a link on the way to a candidate names a network, device or volume path. Resolving one
 * can block the process for minutes, so it is refused while it is still only a string — the same
 * rule the working-directory check applies before it touches the file system.
 */
function crossesNetworkLink(root: string, segments: string[]): boolean {
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return false;
    }
    if (!stat.isSymbolicLink()) continue;
    try {
      if (isUnresolvableWorkdirPath(path.resolve(path.dirname(current), fs.readlinkSync(current)))) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function sanitizeCandidate(raw: string): string | null {
  let value = raw.trim().replace(TRAILING_PUNCT, "");
  if (!value || value.includes("\0")) return null;
  if (value.startsWith("agent:")) return null;
  if (value.startsWith("~") || value.startsWith("/") || value.startsWith("\\")) return null;
  if (/^[A-Za-z]:/.test(value)) return null;
  const normalized = value.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized || normalized === ".") return null;
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "" || seg === ".." || seg === ".")) return null;
  // A colon names an alternate data stream (or a drive-relative path) on Windows. Neither is a file
  // this hint may offer, and the stream spelling hides the real name from the credential filters.
  if (process.platform === "win32" && normalized.includes(":")) return null;
  if (guardsPath(normalized)) return null;
  if (isCredentialPath(normalized) || EXTRA_CREDENTIAL.test(normalized)) return null;
  return normalized;
}

/**
 * Extract unique, safe relative workspace path candidates from `@path` tokens preceded by start-of-
 * text or whitespace (so email addresses like `user@example.com` and `@agent:name` are ignored).
 */
export function extractMentionedPaths(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const re = /(?:^|\s)@([^\s@]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const candidate = sanitizeCandidate(match[1] ?? "");
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    out.push(candidate);
    if (out.length >= MAX_MENTIONED_PATHS) break;
  }
  return out;
}

/**
 * Build a compact `<mentioned_files>` hint block listing only existing, non-credential files and
 * directories strictly inside `cwd`. Never reads file contents, preserving prompt cache and gates.
 */
export function formatMentionedFilesHint(text: string, cwd: string): string | null {
  const candidates = extractMentionedPaths(text);
  if (candidates.length === 0 || !cwd) return null;
  if (unsafeWorkdirReason(cwd) !== null) return null;
  let realRoot: string;
  try {
    realRoot = realPath(cwd);
    if (!fs.statSync(realRoot).isDirectory()) return null;
  } catch {
    return null;
  }
  if (unsafeWorkdirReason(realRoot) !== null || isUnresolvableWorkdirPath(realRoot)) return null;
  const lines: string[] = [];
  for (const rel of candidates) {
    const segments = rel.split("/");
    if (crossesNetworkLink(realRoot, segments)) continue;
    const joined = path.resolve(realRoot, ...segments);
    if (isUnresolvableWorkdirPath(joined)) continue;
    let realTarget: string;
    let stat: fs.Stats;
    try {
      realTarget = realPath(joined);
      stat = fs.statSync(realTarget);
    } catch {
      continue;
    }
    if (isUnresolvableWorkdirPath(realTarget)) continue;
    const relative = path.relative(realRoot, realTarget);
    if (!relative || path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) continue;
    // Re-check resolved relative path so symlinks cannot bypass guard or credential filters.
    const resolvedRel = relative.replace(/\\/g, "/");
    if (!resolvedRel || guardsPath(resolvedRel) || isCredentialPath(resolvedRel) || EXTRA_CREDENTIAL.test(resolvedRel)) {
      continue;
    }
    if (stat.isDirectory()) lines.push(`- ${rel}/ (directory)`);
    else if (stat.isFile()) lines.push(`- ${rel} (file)`);
  }
  if (lines.length === 0) return null;
  return [
    "<mentioned_files>",
    "The user explicitly referenced these workspace paths. Read them with your tools before answering or editing:",
    ...lines,
    "</mentioned_files>",
  ].join("\n");
}

/**
 * Remove the trailing `<mentioned_files>` hint a message may carry, leaving only the person's own
 * words. Retraction compares messages across time, when the current folder may no longer match
 * what it held when the message was sent.
 */
export function stripMentionedFilesHint(text: string): string {
  const closing = "</mentioned_files>";
  if (!text.endsWith(closing)) return text;
  const marker = "\n\n<mentioned_files>";
  const at = text.lastIndexOf(marker);
  return at >= 0 ? text.slice(0, at) : text;
}
