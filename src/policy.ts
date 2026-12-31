/** The permission modes of a session, and what each does to a bash command. */

import os from "node:os";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { contentFingerprint, nexonHome, type FingerprintScope } from "./session.js";
import { shellMountsDrivesAtSlash } from "./shell-kind.js";
import { isBlockedAddress, isForbiddenTarget } from "./providers/probe.js";
import { computerBatchForbidden, computerBatchRisk, parseComputerBatch } from "./computer.js";
import { NEXON_CONFIG_READ_ACTIONS, NEXON_CONFIG_WRITE_ACTIONS } from "./tools/nexon-config.js";
import { connectorCliArgsAreRead } from "./tools/connector-cli.js";

export type PermissionMode = "plan" | "confirm" | "autonomous" | "full";

export const MODES: PermissionMode[] = ["plan", "confirm", "autonomous", "full"];

export interface Verdict {
  action: "allow" | "ask" | "deny";
  /** A code the page translates, never a sentence. */
  reason?: "plan" | "outside" | "confirm" | "network" | "credential" | "broad" | "sandbox" | "opaque" | "dangerous" | "risky" | "terminal";
  /**
   * Set on a `deny`: the category is refused in every mode, full access included, and no approval
   * can hand it over. The page hides "always allow" for it.
   */
  terminal?: true;
  /**
   * Set only on an `ask`: the person had granted this same operation, but the content the grant was
   * given for changed, so the old answer no longer stands. The page can say that instead of showing
   * a first-time question. The stale record is dropped when this is returned.
   */
  stale?: true;
  /**
   * Set on a `deny`: what to do instead, in one sentence for the model and the person. A code the
   * page translates cannot carry that, and "the permission mode stopped it" would point the model
   * at a mode that has no answer (a credential read or a write outside the folder is refused in
   * every mode).
   */
  message?: string;
  /**
   * Set on an `ask`: the question is asked once per call and cannot be answered by a stored allow
   * rule, an always-allow tool policy or a standing grant. Used for a mail send, where the person
   * has to see the final recipients and body every time.
   */
  manual?: true;
}

export interface CommandFacts {
  mutating: boolean;
  outside: boolean;
  /** The command reaches the network: a read for the folder, a write for the world. */
  network: boolean;
  /** The command reads a credential store or a private key. */
  credential: boolean;
  /** The command reads more than its text names: a glob, a recursive search, history, the environment. */
  broadRead: boolean;
  /**
   * The change the command would make names something outside the working folder, or something the
   * text cannot place (a shell variable in a writing command). A read outside is not this: `outside`
   * alone covers those.
   */
  writeOutside: boolean;
  /**
   * The command runs another program whose write location cannot be told from the text: an
   * interpreter, a package runner, a path-shaped executable or a command this policy does not know.
   * It is not a write outside by itself; it needs a person's answer in every mode but plan.
   */
  opaqueWrite: boolean;
  /** A folder change whose target the text cannot place (`cd "$VAR"`). */
  cwdUnconfirmed: boolean;
  /**
   * The command deletes data or undoes work: a removal, a disk/format write, a destructive git
   * reset or clean. Autonomous mode asks about these; plain git is not one of them.
   */
  destructive: boolean;
  /** A `NEXON_*` assignment or a sub-agent flag that points somewhere the sandbox refuses. */
  envProblem?: string | null;
  /** Hosts the command reaches that the network allowlist does not name; empty when it is unset. */
  blockedHosts: string[];
}

/* ---------------------------------------------------------------- approval memory */

/**
 * A grant the person gave to one operation is remembered against a content fingerprint, so it
 * covers the same operation on the same content and nothing else. Two kinds of grant use it:
 *
 *  - A workspace-level grant (`{ kind: "workspace" }`) covers the whole folder. Any substantive
 *    change anywhere under it invalidates the grant, which is the trust-level case.
 *  - A rule-level grant (`{ kind: "paths" }`) covers only the files an operation names. An edit to
 *    an unrelated file leaves it valid; an edit to one of those files invalidates it.
 *
 * Fingerprints follow the boundary documented on `contentFingerprint` in `session.ts`: a workspace
 * grant is metadata only (size/mtime), a rule grant hashes the contents of the files it names,
 * reads never change them, `.git` and `node_modules` are ignored, and a walk that hits its budget
 * cannot vouch for the whole target. A grant lives for the process only; nothing here is written
 * to disk, so a restart asks again. Fingerprints are cached until a write tool or bash call ends
 * (`ApprovalLedger.invalidate`), which keeps the approval path from walking the tree on every ask.
 */
/**
 * What a grant is checked against. `workspace` and `paths` are fingerprintable; `unresolvable`
 * means the operation named a target this process cannot see (a shell-expanded home path, a
 * variable, a process substitution), so no grant may be recorded for it: the next attempt asks
 * again instead of relying on a fingerprint that never covered the real target.
 */
export type ApprovalScope = FingerprintScope | { kind: "unresolvable" };

/** What a remembered grant is keyed by: the operation, not the content. */
export interface ApprovalTarget {
  name: string;
  args: unknown;
}

export interface ApprovalLedgerOptions {
  /** Paths (files or folders) the fingerprint must leave out, such as the session's own log. */
  exclude?: string[];
  /** Most entries a fingerprint walks; see `FingerprintOptions`. */
  budget?: number;
  /**
   * How long a cached fingerprint may be reused, in milliseconds. It is a backstop for a change
   * made outside this process (another editor, another session): such a change is not announced
   * by a tool ending here, so without a limit it would stay invisible for the life of the grant.
   * Defaults to `FINGERPRINT_CACHE_TTL_MS`.
   */
  ttlMs?: number;
  /** Clock, injected by tests; defaults to `Date.now`. */
  now?: () => number;
}

interface ApprovalRecord {
  scope: ApprovalScope;
  fingerprint: string;
}

interface FingerprintCacheEntry {
  value: string | null;
  at: number;
}

/** A cached fingerprint older than this is recomputed even without a write. */
const FINGERPRINT_CACHE_TTL_MS = 2_000;

const MAX_APPROVAL_PATHS = 32;
const URL_SHAPED = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

function normalizeScope(scope: ApprovalScope): ApprovalScope {
  if (scope.kind !== "paths") return scope;
  return { kind: "paths", paths: [...scope.paths].sort() };
}

function sameScope(a: ApprovalScope, b: ApprovalScope): boolean {
  if (a.kind !== "paths" || b.kind !== "paths") return a.kind === b.kind;
  return a.paths.length === b.paths.length && a.paths.every((entry, index) => entry === b.paths[index]);
}

/**
 * On Windows the bash tool runs Git Bash, which maps a leading `/` to its own root (`/tmp`,
 * `/dev/null`, `/c/...`). `path.resolve` would instead name `C:\\tmp` and the like, a path the
 * command never touches. A UNC path (`\\\\host\\share`, also written `//host/share`) is refused
 * too: `lstat` over a network share can block the process, and the command may reach the same
 * share through another spelling. POSIX absolute paths are unaffected.
 */
function win32UnresolvablePath(value: string): boolean {
  if (process.platform !== "win32") return false;
  return value.startsWith("/") || value.startsWith("\\\\");
}

/** A value the bash tool's shell expands or maps: home, variable, process substitution, Windows root/UNC. */
function bashExpandedTarget(value: string): boolean {
  return value.startsWith("~")
    || value.includes("$")
    || value.includes("`")
    || value.includes("<(")
    || value.includes(">(")
    || win32UnresolvablePath(value);
}

/**
 * A value a shell expands or maps, plus `%NAME%`. Approval scope keeps `%NAME%` unresolvable: no
 * grant is recorded for such an operation, so each attempt asks again. Nothing that passes the
 * gate runs cmd or PowerShell today — the bash tool and the session shell are both Git Bash, and
 * the terminal panel does not go through this policy at all — but a scope that assumed one shell's
 * spelling would be wrong the day another executor is added, and asking again costs nothing. The
 * credential check is the opposite: it follows the shell that actually runs the command, where
 * `%NAME%` is a literal file name (see `bashExpandedTarget`).
 */
function unresolvableTarget(value: string): boolean {
  return /%[A-Za-z_][A-Za-z0-9_]*%/.test(value) || bashExpandedTarget(value);
}

/* ------------------------------------------------------------------ network allowlist */

/**
 * The hosts a command may reach, from `NEXON_NETWORK_ALLOWLIST`: a comma or whitespace separated
 * list of exact hosts (`docs.example.com`) and one-label wildcards (`*.example.com`, which also
 * covers the bare domain). Case, a trailing dot and a pasted `https://` prefix are ignored.
 *
 * `null` means the variable is not set, and therefore that no host is restricted: that keeps the
 * documented default experience (a fetch or a search works until an operator opts in) and makes
 * the sandbox a switch a deployment turns on deliberately. An empty value is a set list with no
 * entries, so every target is refused; that spelling makes the switch testable and leaves no
 * "accidentally blank means allow" gap for whoever writes the configuration.
 */
export function networkAllowlist(env: NodeJS.ProcessEnv = process.env): string[] | null {
  const raw = env.NEXON_NETWORK_ALLOWLIST;
  if (raw === undefined) return null;
  return raw.split(/[\s,]+/).map(normalizeHost).filter(Boolean);
}

function normalizeHost(value: string): string {
  let raw = value.trim().toLowerCase();
  if (!raw) return "";
  if (raw.includes("://")) {
    try {
      raw = new URL(raw).hostname;
    } catch {
      return "";
    }
  }
  raw = raw.replace(/^\[/, "").replace(/\]$/, "").replace(/\.$/, "");
  // An entry written as `host:port` names the host, not the port; an IPv6 literal keeps its colons.
  if (/^[^:]+:\d+$/.test(raw)) raw = raw.slice(0, raw.lastIndexOf(":"));
  return raw;
}

/** Whether one host (a URL's `hostname`) is named by the allowlist. */
export function hostAllowed(host: string, rules: readonly string[]): boolean {
  const target = normalizeHost(host);
  if (!target) return false;
  return rules.some((rule) => {
    const entry = normalizeHost(rule);
    if (!entry) return false;
    if (!entry.startsWith("*.")) return target === entry;
    const base = entry.slice(2);
    return target === base || target.endsWith(`.${base}`);
  });
}

/** Download clients whose positional argument may name a host with no scheme (`curl host/x`). */
const BARE_HOST_CLIENTS = new Set(["curl", "wget", "http", "https", "aria2c", "ftp"]);
/** Commands whose own job is to reach a host. */
const NETWORK_CLIENTS = new Set([
  ...BARE_HOST_CLIENTS, "fetch", "sftp", "scp", "ssh", "nc", "netcat", "telnet", "dig", "nslookup", "host",
]);
/** git subcommands that contact (or record) a remote. `commit` and the rest do not. */
const NETWORK_GIT = new Set(["clone", "fetch", "pull", "push", "ls-remote", "submodule", "remote"]);
/** The outbound ones whose remote may live only in `.git/config`, invisible to the text. */
const GIT_OUTBOUND = new Set(["fetch", "pull", "push", "ls-remote", "submodule"]);

/**
 * Deferred: a repository holds code the command text cannot show. `.git/config` can define
 * `[alias] x = !cmd` and filter drivers, and git runs its hooks (pre-commit, pre-push, …). This
 * policy cannot read them, so an alias or hook can still run a program the sandbox never saw. The
 * precondition is the folder's trust decision — nothing runs in an untrusted folder, and an
 * unattended run pins `.nexon/` — but reading `.git/config` to judge aliases is a follow-up.
 */

/** Options of a download client whose following word is a value, not a destination. */
const BARE_VALUE_FLAGS = new Set([
  "-o", "--output", "-d", "--data", "--data-raw", "--data-binary", "--data-urlencode", "-H", "--header",
  "-X", "--request", "-A", "--user-agent", "-e", "--referer", "-u", "--user", "-b", "--cookie",
  "-c", "--cookie-jar", "-T", "--upload-file", "-F", "--form", "-m", "--max-time", "-x", "--proxy",
  "-U", "--proxy-user", "--retry", "--connect-timeout", "--cacert", "--cert", "--key", "--output-dir",
  "-O", "--directory-prefix", "--user-agent-string",
]);

/** The host of a scp-style remote (`host:path`, `user@host:path`), or null for a local path. */
function scpLikeHost(value: string): string | null {
  const token = value.trim();
  if (!token || token.startsWith("-") || token.includes("://")) return null;
  if (/^[A-Za-z]:[\\/]/.test(token) || token.startsWith("/") || token.startsWith("\\")) return null;
  if (token.startsWith(".") || token.startsWith("~") || token.includes("=")) return null;
  const match = /^(?:[^@\s/\\]+@)?([A-Za-z0-9][A-Za-z0-9.-]*):[^\s/\\].*$/.exec(token);
  return match ? normalizeHost(match[1]) : null;
}

/** The host of a value that starts with a scheme; `file:` is local and names no host. */
function hostOfUrlText(value: string): string | null {
  const token = value.trim();
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(token);
  if (!scheme || scheme[1].toLowerCase() === "file") return null;
  try {
    return normalizeHost(new URL(token).hostname);
  } catch {
    const rest = token.slice(scheme[0].length);
    return normalizeHost(rest.split(/[/?#]/)[0].replace(/^.*@/, ""));
  }
}

/** The host of a host-and-path spelling a download client accepts (`curl host/x`, `curl user@host/x`). */
function bareHostOf(value: string): string | null {
  const token = value.trim();
  if (!token || token.startsWith("-") || token.startsWith(".") || token.startsWith("~")) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(token) || /^[A-Za-z]:[\\/]/.test(token)) return null;
  if (token.startsWith("/") || token.startsWith("\\") || !token.includes("/")) return null;
  const host = token.split("/")[0].replace(/^.*@/, "");
  if (!host || host === "." || host === ".." || host.includes("=")) return null;
  return normalizeHost(host);
}

/** Every scheme URL inside a piece of text, for an interpreter whose code is the argument. */
function scanSchemeUrls(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>`)\\]+/g)) {
    const host = hostOfUrlText(match[0]);
    if (host && !out.includes(host)) out.push(host);
  }
  return out;
}

/** The script a `bash -c '<script>'` runs, read from the raw segment so quotes keep it whole. */
function shellDashCScript(segment: string): string | null {
  const match = /\s-c\s+(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(segment);
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? null;
}

/** The words after `env`'s options and assignments: the command env would run. */
function envCommand(args: string[]): string[] {
  const withValue = new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") return args.slice(index + 1);
    if (arg.startsWith("-")) {
      const flag = arg.split("=")[0];
      if (!arg.includes("=") && withValue.has(flag)) index++;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) continue;
    return args.slice(index);
  }
  return [];
}

/** The command `xargs` would run, with its own value-taking options skipped. */
function xargsCommand(args: string[]): string[] {
  const withValue = new Set([
    "-n", "-L", "-P", "-I", "-d", "-E", "-s", "-a", "--max-args", "--max-lines", "--max-procs",
    "--replace", "--delimiter", "--eof", "--arg-file", "--max-chars",
  ]);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg.startsWith("-")) {
      const flag = arg.split("=")[0];
      if (!arg.includes("=") && withValue.has(flag)) index++;
      continue;
    }
    return args.slice(index);
  }
  return [];
}

/** The shell text an interpreter runs, when its own arguments hold it. */
function interpreterScript(name: string, args: string[], segment: string): string | null {
  if (name === "bash" || name === "sh" || name === "zsh" || name === "fish" || name === "dash") {
    return shellDashCScript(segment);
  }
  if (name === "eval" || name === "source" || name === ".") return args.length ? args.join(" ") : null;
  if (name === "env") {
    const rest = envCommand(args);
    return rest.length ? rest.join(" ") : null;
  }
  if (name === "xargs") {
    const rest = xargsCommand(args);
    return rest.length ? rest.join(" ") : null;
  }
  return null;
}

/** The hosts one segment actually reaches; a URL it merely prints or searches for is not one. */
function hostsInSegment(segment: string): string[] {
  const { name, args } = commandWords(effectiveCommand(segment));
  if (!name) return [];
  // A built-in fetch label carries the destination as JSON, not shell text.
  if (name === "fetch" && isJsonObjectLabel(rawJsonLabel(segment))) {
    try {
      const parsed = JSON.parse(rawJsonLabel(segment)) as { url?: unknown };
      const host = typeof parsed.url === "string" ? hostOfUrlText(parsed.url) : null;
      return host ? [host] : [];
    } catch {
      return [];
    }
  }
  const out: string[] = [];
  const add = (host: string | null): void => {
    if (host && !out.includes(host)) out.push(host);
  };
  // A wrapper runs the words that follow it: `env curl host/x`, `xargs curl host/x`,
  // `bash -c 'curl host/x'` all reach the same destination as the inner command.
  if (INTERPRETER.has(name)) {
    const script = interpreterScript(name, args, segment);
    if (script !== null) {
      for (const host of hostsInNetworkText(script)) add(host);
    }
    // Code handed to node/python can hold a URL even when no shell word does.
    for (const host of scanSchemeUrls(segment)) add(host);
    return out;
  }
  let network = NETWORK_CLIENTS.has(name);
  if (name === "git") network = NETWORK_GIT.has(gitArgs(args).sub);
  if (!network) return [];
  for (const arg of args) add(hostOfUrlText(arg));
  if (BARE_HOST_CLIENTS.has(name)) {
    // Only the client's own positional destinations count: `curl --data a/b URL` sends data, it
    // does not fetch `a`.
    for (let index = 0; index < args.length; index++) {
      const arg = args[index];
      if (arg.startsWith("-")) {
        const flag = arg.split("=")[0];
        if (!arg.includes("=") && BARE_VALUE_FLAGS.has(flag)) index++;
        continue;
      }
      add(bareHostOf(arg));
    }
  }
  if (name === "git") for (const arg of args) add(scpLikeHost(arg));
  return out;
}

/**
 * A git call that reaches a remote configured in `.git/config` without a host in the command. When
 * the allowlist is set, such a call would otherwise look local and be allowed; it becomes opaque.
 */
function gitOutboundWithoutHost(segment: string): boolean {
  const { name, args } = commandWords(effectiveCommand(segment));
  if (name !== "git") return false;
  if (!GIT_OUTBOUND.has(gitArgs(args).sub)) return false;
  return hostsInSegment(segment).length === 0;
}

/** Every host the command actually contacts, including a command hidden in a substitution. */
function hostsInNetworkText(text: string): string[] {  const out: string[] = [];
  const add = (hosts: readonly string[]): void => {
    for (const host of hosts) if (!out.includes(host)) out.push(host);
  };
  for (const segment of segments(text)) add(hostsInSegment(segment));
  for (const body of substitutionBodies(text)) add(hostsInNetworkText(body));
  return out;
}

/**
 * The hosts a command names that the allowlist does not cover. Only a segment that actually
 * reaches the network is counted: a URL in a commit message, a search pattern or an `echo` is
 * text, not a request. This is read from the text, so a host built by a variable or printed by a
 * script is not seen; it is not a packet filter.
 */
export function blockedNetworkHosts(command: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const rules = networkAllowlist(env);
  if (rules === null) return [];
  return hostsInNetworkText(String(command ?? "")).filter((host) => !hostAllowed(host, rules));
}

/** One destination's host, for a caller already holding a URL (a fetch request or redirect hop). */
export function blockedNetworkUrl(url: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const rules = networkAllowlist(env);
  if (rules === null) return [];
  const host = hostOfUrlText(String(url ?? ""));
  return host && !hostAllowed(host, rules) ? [host] : [];
}

/** A path argument is only a rule's content when its spelling can actually name a file. */
function looksLikePath(value: string, cwd?: string): boolean {
  if (!value || value.startsWith("-")) return false;
  if (URL_SHAPED.test(value) || /\s/.test(value)) return false;
  if (value === "." || value === "..") return true;
  if (path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value)) return true;
  if (value.includes("/") || value.includes("\\")) return true;
  if (/\.[A-Za-z0-9]{1,10}$/.test(value)) return true;
  // A bare word such as `build` names a path when the folder actually holds it.
  if (cwd) {
    try {
      return fs.existsSync(path.resolve(cwd, value));
    } catch {
      return false;
    }
  }
  return false;
}

/** Absolute, sorted, deduplicated paths; an empty result means "the rule names no file". */
function absolutePaths(values: readonly string[], cwd?: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    // `~`, `~user`, a variable or a substitution is expanded by the shell, not by this process: it
    // cannot be resolved from the text, so the rule stays as wide as the whole folder instead of
    // silently pointing at a path the command never touches.
    if (!value || unresolvableTarget(value)) return [];
    const absolute = path.resolve(cwd ?? ".", value);
    if (seen.has(absolute)) continue;
    seen.add(absolute);
    out.push(absolute);
  }
  return out.sort();
}

/** The files a shell command names through arguments, redirects and `<` inputs. */
function commandPaths(command: string, cwd?: string): string[] {
  const text = String(command ?? "");
  // Process substitution (`<(cat a)`) puts a command where a path would be; the text is not the
  // file that command will produce, so the rule stays as wide as the whole folder.
  if (/<\(|>\(/.test(text)) return [];
  const candidates: string[] = [...inputTargets(text), ...redirectTargets(text)];
  for (const segment of segments(text)) {
    const { args } = commandWords(segment);
    for (const argument of args) {
      const value = argumentPath(argument);
      if (!value) continue;
      // A target the shell expands, or a glob that stands for every file it can match, keeps the
      // rule as wide as the whole folder.
      if (unresolvableTarget(value) || GLOB_META.test(value)) return [];
      if (!looksLikePath(value, cwd)) continue;
      candidates.push(value);
    }
  }
  if (candidates.length === 0 || candidates.length > MAX_APPROVAL_PATHS) return [];
  return absolutePaths(candidates, cwd);
}

/** A stable key for one operation: a shell command as typed, or a tool name with its arguments. */
export function approvalKey(command: string, tool?: ApprovalTarget): string {
  if (tool) return `tool:${tool.name}:${stableJson(tool.args)}`;
  return `bash:${String(command ?? "").replace(/\s+/g, " ").trim()}`;
}

function stableJson(value: unknown): string {
  try {
    return JSON.stringify(stableValue(value)) ?? String(value);
  } catch {
    return String(value);
  }
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) out[key] = stableValue(source[key]);
    return out;
  }
  return value;
}

/**
 * A UNC spelling at the start of a word in the raw command text. Shell-word parsing removes
 * backslashes as escapes, so `\\host\share` reaches the argument list as `\hostshare`; the raw
 * text still carries the form the person typed. Only Windows treats it this way, and `//` after a
 * `:` (a URL) is not at a word start, so it is not caught.
 */
function rawUncTarget(text: string): boolean {
  return process.platform === "win32" && /(?:^|[\s"'=(])[/\\]{2}[^/\s]/.test(text);
}

/**
 * Whether the command names a target only the shell can resolve (or a process substitution
 * produces): its real file is outside what a workspace fingerprint can watch, so no grant may be
 * recorded for the operation. Process substitution is checked on the raw text because it is not a
 * path token at all.
 */
function namesUnresolvableTarget(command: string): boolean {
  const text = String(command ?? "");
  if (/<\(|>\(/.test(text)) return true;
  if (rawUncTarget(text)) return true;
  const targets = [...inputTargets(text), ...redirectTargets(text)];
  if (targets.some(unresolvableTarget)) return true;
  return segments(text).some((segment) => commandWords(segment).args.some((argument) => {
    const value = argumentPath(argument);
    return Boolean(value) && unresolvableTarget(value);
  }));
}

/** The content a grant for this operation relies on: named paths, else the whole folder. */
export function approvalScope(command: string, tool: ApprovalTarget | undefined, cwd?: string): ApprovalScope {
  if (tool) {
    const row = tool.args && typeof tool.args === "object" && !Array.isArray(tool.args)
      ? tool.args as Record<string, unknown>
      : {};
    if (typeof row.path === "string" && row.path.trim() !== "") {
      if (unresolvableTarget(row.path)) return { kind: "unresolvable" };
      const paths = absolutePaths([row.path], cwd);
      return paths.length > 0 ? { kind: "paths", paths } : { kind: "workspace" };
    }
    return { kind: "workspace" };
  }
  if (namesUnresolvableTarget(command)) return { kind: "unresolvable" };
  const paths = commandPaths(command, cwd);
  return paths.length > 0 ? { kind: "paths", paths } : { kind: "workspace" };
}

/**
 * Whether an `ask` may become a standing grant. A network call stands for every host and payload
 * it could reach, and a broad read for every file its pattern could match, so neither is
 * remembered: one approval must not silently cover the next request. A change or an outside read
 * names the content it is about, and that is what the fingerprint watches.
 */
export function rememberableReason(reason: Verdict["reason"]): boolean {
  return reason === "confirm" || reason === "outside";
}

/**
 * The state of one remembered grant: still valid, invalidated because the content it covered
 * changed (the record is dropped), or never granted.
 */
export type ApprovalCheck = "valid" | "stale" | "missing";

/**
 * The grants a session has given, each tied to the content it was given for. `check` compares the
 * current fingerprint and drops the grant when it no longer matches, so a changed file means a new
 * question instead of a reused answer, and the caller can say the old approval went stale.
 * `approve` always reads the disk afresh; `check` may reuse a value for at most a short TTL, and
 * `invalidate` drops every cached value after a tool that could have written.
 */
export class ApprovalLedger {
  private readonly records = new Map<string, ApprovalRecord>();
  /**
   * Fingerprints are expensive on a large folder, and the gate asks on every request. A value is
   * kept until `invalidate()` (after any tool that could write) or until its short TTL runs out, so
   * a change made outside this process is seen soon even when no tool ended here.
   */
  private readonly fingerprints = new Map<string, FingerprintCacheEntry>();
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(private readonly opts: ApprovalLedgerOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.ttlMs = opts.ttlMs !== undefined && Number.isFinite(opts.ttlMs) && opts.ttlMs >= 0
      ? opts.ttlMs
      : FINGERPRINT_CACHE_TTL_MS;
  }

  get size(): number {
    return this.records.size;
  }

  /** Drop cached fingerprints after anything that could have written to the folder. */
  invalidate(): void {
    this.fingerprints.clear();
  }

  private cacheKey(cwd: string, scope: FingerprintScope): string {
    return `${path.resolve(cwd)}\u0000${scope.kind === "workspace" ? "workspace" : scope.paths.join("\u0000")}`;
  }

  /** A fresh walk, never the cache: an approval must describe the content that is there now. */
  private compute(cwd: string, scope: FingerprintScope): string | null {
    return contentFingerprint(cwd, scope, { exclude: this.opts.exclude, budget: this.opts.budget });
  }

  /** `null` when the target is too large to fingerprint completely; it cannot vouch for content. */
  private fingerprint(cwd: string, scope: FingerprintScope): string | null {
    const key = this.cacheKey(cwd, scope);
    const cached = this.fingerprints.get(key);
    if (cached && this.now() - cached.at <= this.ttlMs) return cached.value;
    const value = this.compute(cwd, scope);
    this.fingerprints.set(key, { value, at: this.now() });
    return value;
  }

  /** Record the person's allow for one operation against the content as it is right now. */
  approve(key: string, scope: ApprovalScope, cwd: string): void {
    this.approveAndFingerprint(key, scope, cwd);
  }

  /**
   * Record the allow and return the content fingerprint it was given for, or null when the
   * target cannot be fingerprinted. A standing grant keeps this value so a later process can
   * compare the content it covered with what is on disk now.
   */
  approveAndFingerprint(key: string, scope: ApprovalScope, cwd: string): string | null {
    const normalized = normalizeScope(scope);
    if (normalized.kind === "unresolvable") {
      // The real target is outside the fingerprint (a shell-expanded path, a variable, a process
      // substitution). No grant can be checked later, so none is stored: the next attempt asks.
      this.records.delete(key);
      return null;
    }
    // The answer describes what the person saw, so it is taken from the disk now even when a
    // cached value exists. Otherwise a stale cache entry would be written into the new record.
    const fingerprint = this.compute(cwd, normalized);
    this.fingerprints.set(this.cacheKey(cwd, normalized), { value: fingerprint, at: this.now() });
    if (fingerprint === null) {
      // A target too large to judge completely cannot be granted: a later check could not prove it
      // unchanged, so any older grant for this key is dropped rather than trusted again.
      this.records.delete(key);
      return null;
    }
    this.records.set(key, { scope: normalized, fingerprint });
    return fingerprint;
  }

  /** The current fingerprint for a scope, or null when it cannot be vouched for. */
  currentFingerprint(cwd: string, scope: ApprovalScope): string | null {
    const normalized = normalizeScope(scope);
    if (normalized.kind === "unresolvable") return null;
    return this.compute(cwd, normalized);
  }

  /** Whether this operation was approved and the content it relied on is unchanged. */
  approved(key: string, scope: ApprovalScope, cwd: string): boolean {
    return this.check(key, scope, cwd) === "valid";
  }

  /** The grant's state, dropping a record whose target or content no longer matches. */
  check(key: string, scope: ApprovalScope, cwd: string): ApprovalCheck {
    const record = this.records.get(key);
    if (!record) return "missing";
    const normalized = normalizeScope(scope);
    if (!sameScope(record.scope, normalized)) {
      // A key never widens to another target: a record that does not describe this request is gone.
      this.records.delete(key);
      return "stale";
    }
    if (normalized.kind === "unresolvable") {
      // Nothing can prove an unverifiable target unchanged; an old record for it is dropped and
      // the question is a fresh one.
      this.records.delete(key);
      return "missing";
    }
    const current = this.fingerprint(cwd, normalized);
    // An incomplete fingerprint cannot prove the target unchanged, so it fails closed like a change.
    if (current === null || record.fingerprint !== current) {
      this.records.delete(key);
      return "stale";
    }
    return "valid";
  }

  forget(key: string): boolean {
    return this.records.delete(key);
  }

  clear(): void {
    this.records.clear();
    this.fingerprints.clear();
  }
}

/* ------------------------------------------------------------------------------------ */

/** Commands that only read when their arguments are harmless too. */
const READ_ONLY = new Set([
  "ls", "ll", "la", "cat", "head", "tail", "less", "more", "grep", "rg", "ag", "pwd", "echo",
  "printf", "wc", "which", "where", "type", "file", "stat", "du", "df", "tree", "printenv", "ps",
  "top", "uname", "whoami", "id", "nl", "od", "md5sum", "shasum",
  "sha256sum", "sort", "uniq", "cut", "tr", "rev", "fold", "paste", "comm", "join", "diff", "cmp",
  "basename", "dirname", "realpath", "readlink", "true", "false", "test", "jq", "yq", "date", "tree",
  // Commands that change nothing a person or the folder can see: they only wait, print or test.
  "sleep", "wait", ":", "[", "[[", "clear", "stty", "seq", "yes", "nproc", "getconf",
  // Shell flow and state builtins: they end or steer the shell and touch no file.
  "exit", "return", "break", "continue", "read", "export", "local", "declare", "typeset", "readonly",
  "unset", "set", "shift", "alias", "unalias", "umask",
]);

/** The flags a read-only tool may carry. Anything else is a change: a long option can hide a program or a file. */
const SAFE_FLAGS: Record<string, Set<string>> = {
  sort: new Set(["-n", "-r", "-u", "-k", "-t", "-b", "-f", "-h", "-R", "-V", "-c", "-M", "-S", "-s",
    "--numeric-sort", "--reverse", "--unique", "--key", "--field-separator", "--parallel", "--stable",
    "--human-numeric-sort", "--version-sort", "--check", "--merge", "--ignore-case", "--dictionary-order"]),
  rg: new Set(["-n", "-i", "-l", "-c", "-w", "-x", "-v", "-e", "-g", "-t", "-T", "-j", "-C", "-A", "-B",
    "--line-number", "--ignore-case", "--count", "--files-with-matches", "--glob", "--type", "--max-count",
    "--context", "--after-context", "--before-context", "--color", "--no-heading", "--with-filename",
    "--only-matching", "--quiet", "--json", "--hidden", "--no-ignore", "--fixed-strings", "--word-regexp",
    "--line-regexp", "--invert-match", "--count-matches", "--sort", "--sortr"]),
  fd: new Set(["-H", "-I", "-u", "-t", "-e", "-E", "-g", "-d", "-l", "-a", "-p", "-s", "-X",
    "--hidden", "--no-ignore", "--type", "--extension", "--exclude", "--glob", "--max-depth",
    "--list-details", "--absolute-path", "--type-add", "--size", "--changed-within"]),
};

function unsafeFlag(name: string, args: string[]): boolean {
  const safe = SAFE_FLAGS[name];
  if (!safe) return false;
  return args.some((arg) => {
    if (!arg.startsWith("-")) return false;
    if (safe.has(arg)) return false;
    return !safe.has(arg.split("=")[0]);
  });
}

/** Anything that can run another command is a change, whatever its name suggests. */
const INTERPRETER = new Set([
  "sh", "bash", "zsh", "fish", "cmd", "powershell", "pwsh", "env", "eval", "exec", "source", ".",
  "xargs", "awk", "gawk", "perl", "ruby", "php", "node", "python", "python3", "pip", "uv", "make",
]);

/** Package runners: the script they run decides where it writes, not the command line. */
const PACKAGE_RUNNERS = new Set(["npm", "npx", "yarn", "pnpm", "deno", "bun", "corepack"]);

/**
 * Commands whose write target is a path on their own command line, so the policy can place it.
 * Every other name that is not `READ_ONLY` is unknown, and its write location cannot be judged.
 */
const KNOWN_WRITERS = new Set([
  "rm", "rmdir", "unlink", "mkdir", "touch", "cp", "mv", "ln", "chmod", "chown", "chgrp", "install",
  "tee", "truncate", "dd", "mkfifo", "mknod", "rsync", "tar", "unzip", "zip", "gzip", "gunzip",
  "bzip2", "xz", "zstd", "7z", "patch",
]);

/** A command word that names an executable by path, rather than through PATH. */
function pathShapedCommand(rawName: string): boolean {
  return /^[.~]?[\\/]/.test(rawName)
    || /^[A-Za-z]:[\\/]/.test(rawName)
    || /\.(?:exe|cmd|bat|com|ps1)$/i.test(rawName);
}

const GIT_READ = new Set(["status", "log", "diff", "show", "branch", "remote", "rev-parse", "ls-files", "describe", "shortlog", "blame"]);

/** Built-in tools whose whole job is to reach the network: their label is judged as a network read. */
const NETWORK_TOOLS = new Set(["fetch", "websearch"]);

/** A built-in tool's label is not a shell program: its own gate answers for it. */
const BUILTIN_LABELS = new Set([
  ...NETWORK_TOOLS, "memory", "session_search", "schedule",
  "space_list", "space_get", "space_create", "space_update", "space_context_read", "space_context_write",
  "task_create", "task_send", "task_stop", "task_cancel", "task_take_over", "task_summary",
]);

/**
 * Files that hold credentials or private keys. Reading one is refused in every
 * mode, `full` included: a key that reaches the model can be echoed into a URL
 * on its next call. Matched on the last path segment only, so a project file
 * called `mycredentials.json` is not caught and prose never is.
 */
const CREDENTIAL_FILE = /(?:^|[\\/])(?:credentials\.json|\.git-credentials|\.netrc|\.pgpass|\.npmrc|\.pypirc|\.envrc|id_(?:rsa|dsa|ecdsa|ed25519)|\.env(?:\.[^\\/]*)?|[^\\/]*\.(?:pem|key|p12|pfx|keystore|jks))$|\.aws[\\/]credentials$/i;

/** The command word of one segment and its arguments, with leading `VAR=value` assignments dropped. */
function commandWords(segment: string): { name: string; args: string[]; rawName: string } {
  const list = words(withoutRedirections(segment));
  while (list.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(list[0])) list.shift();
  if (!list.length) return { name: "", args: [], rawName: "" };
  const rawName = list[0];
  return { name: rawName.replace(/\\/g, "").replace(/^.*[\\/]/, "").toLowerCase(), args: list.slice(1), rawName };
}

/** The path an argument points at, or "" when it is not path-shaped. */
function argumentPath(argument: string): string {
  if (argument.startsWith("-")) {
    const at = argument.indexOf("=");
    if (at >= 0) return argument.slice(at + 1);
    const attached = argument.match(/^-[A-Za-z]+(.+)$/);
    return attached && /[\\/]/.test(attached[1]) ? attached[1] : "";
  }
  const at = argument.indexOf("=");
  const named = /^[A-Za-z_][A-Za-z0-9_]*=/.test(argument);
  return named && at >= 0 ? argument.slice(at + 1) : argument;
}

/**
 * Files a command reads through `<`. `<<` and `<<<` are heredocs, not paths, and
 * a `<` inside quotes is text: `echo "see < .env"` reads nothing. An optional
 * descriptor (`0<`, `2<`) is already behind the `<` when the scan reaches it.
 */
function inputTargets(command: string): string[] {
  const targets: string[] = [];
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (quote) {
      if (char === "\\" && quote === '"') i++;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "\\") { i++; continue; }
    if (char === "'" || char === '"') { quote = char; continue; }
    if (char !== "<") continue;
    if (command[i + 1] === "<") {
      while (command[i + 1] === "<") i++;
      continue;
    }
    let at = i + 1;
    while (at < command.length && /\s/.test(command[at])) at++;
    const open = command[at];
    if (open === "'" || open === '"') {
      const close = command.indexOf(open, at + 1);
      if (close < 0) break;
      targets.push(command.slice(at + 1, close));
      i = close;
      continue;
    }
    let end = at;
    while (end < command.length && !/[\s;&|]/.test(command[end])) end++;
    if (end > at) targets.push(command.slice(at, end));
    i = end - 1;
  }
  return targets;
}

/** Templates that ship with a project: they hold names, not keys. */
const CREDENTIAL_TEMPLATE = /\.env\.(?:example|sample|template|dist)$/i;

/**
 * Whether a path names a file that holds a credential. Shared with the change card, which names
 * such a file but never shows what is in it.
 */
export function isCredentialPath(value: string): boolean {
  // Trailing punctuation belongs to the shell or to the surrounding `$( )`, not to the file name.
  const candidate = value.replace(/[)\]}'",;]+$/, "").trim();
  if (!candidate || CREDENTIAL_TEMPLATE.test(candidate)) return false;
  // The name has to start a path segment, so prose that merely mentions `.env` is not a read.
  return CREDENTIAL_FILE.test(candidate);
}

/** Trailing punctuation belongs to the shell or to the surrounding `$( )`, not to the file name. */
function strippedTarget(value: string): string {
  return value.replace(/[)\]}'",;]+$/, "").trim();
}

/**
 * Folders that are a credential store as a whole: a private key, a saved token or the file that
 * holds the key to one lives below them. A read *of or below* one is a credential read, which is
 * what closes the case where a link is renamed to `.aws` or `.ssh`: `link/credentials` and
 * `link/*` are not credential-shaped by name, but the folder they reach is.
 */
function inCredentialStore(value: string): boolean {
  return value.split(/[\\/]+/).some((part) => {
    const name = part.toLowerCase();
    return name === ".ssh" || name === ".aws";
  });
}

/** The lexical rules: a credential's own name, or a path inside a credential store. */
function credentialShaped(value: string): boolean {
  return isCredentialPath(value) || inCredentialStore(value);
}

/**
 * Whether an existing path is reached through a link that lands on a credential. The components
 * are walked with `lstat`; only a component that really is a link is `readlink`ed, and only then
 * is `realpath` asked for — no `realpath` runs for an ordinary path, which keeps the check cheap
 * and keeps a path whose text names an unreachable target from blocking the event loop.
 *
 * A link whose own target text names a UNC share is skipped rather than resolved: the share may
 * be offline, and the command may reach it through another spelling anyway. A `readlink` target
 * that cannot be resolved (a broken link, a loop) is skipped for the same reason: this process
 * cannot see the file, so it cannot vouch for what the command does with it.
 */
function namesCredentialOnDisk(
  absolute: string,
  base: string,
  judge: (value: string) => boolean = credentialShaped,
): boolean {
  const parts = path.relative(base, absolute).split(/[\\/]+/).filter(Boolean);
  let current = base;
  for (const part of parts) {
    current = path.join(current, part);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return false; // The rest does not exist (a glob, or a missing folder): nothing below it is a link.
    }
    if (!stat.isSymbolicLink()) continue;
    let target = "";
    try {
      target = fs.readlinkSync(current);
    } catch {
      return false;
    }
    if (process.platform === "win32" && /^[\\/]{2}/.test(target)) return false;
    let real: string;
    try {
      real = fs.realpathSync.native(current);
    } catch {
      return false;
    }
    if (judge(real)) return true;
    // A link to an ordinary folder is followed so a later component can still reach a credential;
    // a link to a file with components after it fails at the next `lstat` and is skipped.
    current = real;
  }
  return false;
}

/**
 * Whether a path reaches a credential store folder (`.aws`, `.ssh`) or something below it,
 * following links like `resolvesToCredential`. Listing or stat-ing the store itself reveals its
 * shape even though no file content is printed, so metadata-only commands are refused for it;
 * metadata on an individual credential file stays readable.
 */
function resolvesToCredentialStore(value: string, cwd?: string): boolean {
  const candidate = strippedTarget(value);
  if (!candidate || candidate.includes("\0")) return false;
  if (inCredentialStore(candidate)) return true;
  if (!cwd) return false;
  if (/<\(|>\(/.test(candidate)) return false;
  if (win32UnresolvablePath(candidate)) return false;
  if (path.isAbsolute(candidate)) {
    const absolute = path.resolve(candidate);
    return namesCredentialOnDisk(absolute, path.parse(absolute).root || path.sep, inCredentialStore);
  }
  const base = path.resolve(cwd);
  return namesCredentialOnDisk(path.resolve(base, candidate), base, inCredentialStore);
}

/**
 * Whether a path argument reaches a credential file, following symlinks and directory junctions.
 * The lexical name is judged first (`link/credentials` is not credential-shaped, `.aws/credentials`
 * is), then the components on disk: a harmless-looking link name must not stand for a key, and a
 * folder that is itself a credential store makes every read below it one.
 *
 * `~`, a variable and a backtick are not skipped: the shell expands them, but a *literal* file or
 * link can carry the same character (`a$b -> .aws`), so the text is judged and the on-disk walk
 * still runs on the literal spelling. Windows root and UNC spellings are judged by text only:
 * `lstat` over a share can block, and `path.resolve` would name `C:\\tmp` where Git Bash means
 * `/tmp`. `%NAME%` is a literal name to Git Bash, so it is walked like any other. Without a workdir
 * a relative value is not resolved, since resolving it against the wrong base could name another
 * file.
 */
export function resolvesToCredential(value: string, cwd?: string): boolean {
  const candidate = strippedTarget(value);
  if (!candidate || candidate.includes("\0")) return false;
  if (credentialShaped(candidate)) return true;
  if (!cwd) return false;
  if (/<\(|>\(/.test(candidate)) return false;
  if (win32UnresolvablePath(candidate)) return false;
  // A relative target is walked from the folder the command runs in; an absolute one from its
  // root. Starting at the folder keeps a link above it (a symlinked temp directory, for instance)
  // from being resolved for every argument.
  if (path.isAbsolute(candidate)) {
    const absolute = path.resolve(candidate);
    return namesCredentialOnDisk(absolute, path.parse(absolute).root || path.sep);
  }
  const base = path.resolve(cwd);
  return namesCredentialOnDisk(path.resolve(base, candidate), base);
}

/** The paths one argument names: the value itself, and git's `rev:path` right-hand side. */
function credentialPaths(argument: string): string[] {
  const value = argumentPath(argument);
  const out = [value];
  const rev = /^[^:\s]+:(.+)$/.exec(value);
  if (rev) out.push(rev[1]);
  return out;
}

/** Tokens that could be a path inside a piece of code: quotes, brackets and operators separate them. */
const CODE_TOKEN = /[^\s"'`=()[\]{};,|&<>]+/g;

/** Whether an argument is the label a built-in tool receives: a JSON plain object, not shell text. */
function isJsonObjectLabel(argument: string): boolean {
  if (!argument.startsWith("{")) return false;
  try {
    const parsed: unknown = JSON.parse(argument);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/**
 * The raw label text of a built-in tool. `words()` removes quotes, which would turn valid JSON
 * into non-JSON, so take the text from the first `{` to the end of the segment, minus an optional
 * shell quote that wrapped the whole label.
 */
function rawJsonLabel(segment: string): string {
  const at = segment.indexOf("{");
  if (at < 0) return "";
  return segment.slice(at).trim().replace(/["']\s*$/, "");
}

/**
 * UNC targets as typed. Shell-word parsing removes the backslashes of `\\\\host\\share` as escapes,
 * so the argument list no longer holds the form the person wrote; the stored credential is still
 * reached over the share. The raw text keeps it, and only Windows gives `\\\\` that meaning.
 */
function rawUncTargets(text: string): string[] {
  if (process.platform !== "win32") return [];
  const out: string[] = [];
  for (const match of String(text ?? "").matchAll(/(?:^|[\s"'=(])([/\\]{2}[^\s"'<>|;&]*)/g)) {
    if (match[1]) out.push(match[1]);
  }
  return out;
}

/**
 * Commands that only look at a path's metadata and never print a file's contents. A credential
 * file may be named to these (`stat .env`, `test -w .env`, `find . -name .env`); naming it to a
 * reader (`cat`, `grep`, `awk`, `head`) is still a credential read.
 */
function credentialMetadataOnly(name: string, args: string[]): boolean {
  if (name === "stat" || name === "ls" || name === "dir" || name === "test" || name === "[") return true;
  if (name === "find" || name === "fd") return !findHasTeeth(name, args) && !findExecutes(name, args);
  return false;
}

/** Whether a command reads a credential file, through an argument or a `<` redirect. */
function readsCredential(text: string, cwd?: string): boolean {
  if (rawUncTargets(text).some(credentialShaped)) return true;
  if (inputTargets(text).some((target) => resolvesToCredential(target, cwd))) return true;
  return segments(text).some((segment) => {
    const { name, args } = commandWords(segment);
    // A built-in tool's argument is a JSON object (its label), not a path: a page that ends in
    // `.env` is not a credential read. A shell command that happens to be named `fetch` is not
    // exempt, and neither is a non-JSON label such as a brace expansion (`{.env,x}`).
    if (NETWORK_TOOLS.has(name) && isJsonObjectLabel(rawJsonLabel(segment))) return false;
    // An interpreter's arguments are code that can read any file, and a substitution hides its own
    // command: there a credential file named anywhere in the text is a read attempt. A network
    // tool whose label is not a JSON object is shell text, so the same scan applies.
    const plain = !INTERPRETER.has(name) && !NETWORK_TOOLS.has(name) && !/\$\(|`/.test(segment);
    // Metadata-only inspection of a credential file is not reading the credential. A credential
    // store folder is different: listing or stat-ing the store itself is still refused.
    if (plain && credentialMetadataOnly(name, args)) {
      return args.some((arg) => credentialPaths(arg).some((target) => resolvesToCredentialStore(target, cwd)));
    }
    if (args.some((arg) => credentialPaths(arg).some((target) => resolvesToCredential(target, cwd)))) return true;
    if (plain) return false;
    return (segment.match(CODE_TOKEN) ?? []).some((token) => resolvesToCredential(token, cwd));
  });
}

/** Whether a segment is one of the built-in network tools. */
function isNetworkSegment(segment: string): boolean {
  return NETWORK_TOOLS.has(commandWords(effectiveCommand(segment)).name);
}

/** Commands whose output is file content: a glob in their arguments can pull in a file the text never named. */
const CONTENT_READERS = new Set([
  "cat", "head", "tail", "less", "more", "nl", "od", "sort", "uniq", "cut", "tr", "rev", "fold",
  "paste", "comm", "join", "diff", "cmp", "jq", "yq",
]);

/** Searchers: their first positional argument is the pattern, the rest are paths. */
const SEARCHERS = new Set(["grep", "rg", "ag"]);

/** Flags that make a search walk the tree, or reach the files a plain search hides. */
const BROAD_FLAGS: Record<string, Set<string>> = {
  grep: new Set(["-r", "-R", "--recursive", "--dereference-recursive"]),
  rg: new Set(["--hidden", "--no-ignore", "--unrestricted", "-u", "-uu", "-uuu"]),
  ag: new Set(["--hidden", "--no-ignore", "--unrestricted", "-u"]),
};

/** Brace expansion (`{.env,README.md}`) expands exactly like a glob. */
const GLOB_META = /[*?[\]{}]/;

/** A flag that may carry its value attached (`--directories=recurse`). */
function hasFlag(args: string[], flag: string): boolean {
  return args.some((arg) => arg === flag || arg.startsWith(`${flag}=`));
}

/**
 * The path a Windows command names, for a shell that mounts the drives at `/`: `/d/codes/x` is
 * `D:\codes\x` there, and `path.resolve` alone reads it as a folder `d` under the current drive.
 * Only a single drive letter is translated — `/usr/...` is the shell's own root — and only when
 * the shell really is Git Bash or MSYS2, whose mount is what makes the spelling mean that.
 */
function shellTextPath(value: string, cwd: string | undefined): string {
  if (!cwd || !/^\/([A-Za-z])(?=\/|$)/.test(value) || !shellMountsDrivesAtSlash(cwd)) return value;
  const match = /^\/([A-Za-z])(?=\/|$)/.exec(value) as RegExpExecArray;
  const rest = value.slice(match[0].length).replace(/^\/+/, "").replace(/\//g, "\\");
  return `${match[1].toUpperCase()}:\\${rest}`;
}

/** Whether a resolved path stays inside the session folder, judged without touching the disk. */
function isInsideFolder(value: string, cwd: string): boolean {
  const root = path.resolve(cwd);
  const full = path.resolve(root, shellTextPath(value, cwd));
  return full.toLowerCase() === root.toLowerCase()
    || full.toLowerCase().startsWith(root.toLowerCase() + path.sep);
}

/** Whether a path argument names a folder: by shape, or by asking the disk when the shape says nothing. */
function isDirectoryish(value: string, cwd?: string): boolean {
  if (value === "." || value === ".." || value === "~" || value.endsWith("/") || value.endsWith("\\")) return true;
  // Only the session folder's own disk is inspected: `statSync` is blocking, and a quoted UNC /
  // network path or a path outside the folder could stall the event loop for a long time. Those
  // are judged by shape alone (and the caller's `outside` check covers the rest).
  if (!cwd) return false;
  if (value.startsWith("\\\\") || value.startsWith("//")) return false;
  if (!isInsideFolder(value, cwd)) return false;
  try {
    return fs.statSync(path.resolve(cwd, shellTextPath(value, cwd))).isDirectory();
  } catch {
    return false;
  }
}

/** A combined short flag (`-rn`) carries the same letters as `-r -n`. */
function hasShortLetter(argument: string, letters: string): boolean {
  return /^-[A-Za-z]+$/.test(argument) && [...argument.slice(1)].some((letter) => letters.includes(letter));
}

/**
 * Git's own options come before the subcommand: `git --no-pager log -p` is still `log`, and reading
 * `args[0]` as the subcommand would let the whole history through as an unknown command. Options
 * that take a separate value swallow the next argument.
 */
const GIT_GLOBAL_WITH_VALUE = new Set([
  "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--exec-path",
]);

/**
 * Git's own options that decide what git will run or where it will look: `-c key=value` (a config
 * key such as `core.fsmonitor`, `diff.external`, `core.sshCommand` or an `alias` makes git execute
 * a program), `--config-env` (the same, from the environment), `--exec-path` (a directory of
 * `git-<sub>` programs), and the ones that move the repository or the work tree. The command text
 * cannot say what they will do, so a git call carrying one is a change outside the folder: `plan`
 * refuses it and every other mode asks.
 */
const GIT_UNSAFE_GLOBAL = ["--config-env", "--exec-path", "--git-dir", "--work-tree", "--namespace", "--super-prefix"];

function gitUnsafeGlobal(argument: string): boolean {
  // `-c key=value` and the attached `-ckey=value`.
  if (argument === "-c" || /^-c[^\s-]/.test(argument)) return true;
  return GIT_UNSAFE_GLOBAL.some((flag) => argument === flag || argument.startsWith(`${flag}=`));
}

function gitArgs(args: string[]): { sub: string; rest: string[]; unsafe: boolean } {
  let index = 0;
  let unsafe = false;
  while (index < args.length) {
    const arg = args[index];
    if (arg === "--") { index += 1; break; }
    if (!arg.startsWith("-")) break;
    if (gitUnsafeGlobal(arg)) unsafe = true;
    index += GIT_GLOBAL_WITH_VALUE.has(arg) ? 2 : 1;
  }
  return { sub: args[index] ?? "", rest: args.slice(index + 1), unsafe };
}

/**
 * `stash show` and `notes show` print content without writing; every other subcommand of the two
 * changes something. Both the read and the change are looked for anywhere in the arguments, so
 * `notes --ref=<x> show` is treated the same as `notes show`.
 */
const GIT_SUB_WRITE: Record<string, string[]> = {
  stash: ["apply", "pop", "drop", "push", "branch", "clear", "create", "store", "save", "export", "import"],
  notes: ["add", "copy", "append", "edit", "merge", "prune", "remove", "import", "export", "merge-base"],
};

function gitShowsContent(sub: string, rest: string[]): boolean {
  const writes = GIT_SUB_WRITE[sub];
  if (!writes) return false;
  return rest.includes("show") && !rest.some((arg) => writes.includes(arg));
}

/** `format-patch` options that take a value: `--stdout` after one of them is that value, not a flag. */
const FORMAT_PATCH_VALUED = ["-o", "--output-directory", "--subject-prefix", "--suffix", "--filename-max-length",
  "--reroll-count", "--start-number", "--base", "--signature", "--signature-file", "--to", "--cc", "--from",
  "--description-file", "--add-header", "--in-reply-to", "--range-diff", "--interdiff", "--commit-list-format",
  "--creation-factor"];

/** `format-patch --stdout` prints the series instead of writing it; anything else writes files. */
function formatPatchPrints(rest: string[]): boolean {
  if (!rest.includes("--stdout")) return false;
  return !rest.some((arg) => FORMAT_PATCH_VALUED.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
}

/** The options of `git config` that change a file. */
const GIT_CONFIG_WRITES = new Set(["--add", "--replace-all", "--unset", "--unset-all", "--rename-section", "--remove-section",
  "--edit", "--comment", "--no-comment"]);
/** The options of `git config` under which it only prints. */
const GIT_CONFIG_PRINTS = new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "--get-color",
  "--get-colorbool"]);
/** Options of `git config` that change neither reading nor changing, and take a value. */
const GIT_CONFIG_WITH_VALUE = new Set(["--type", "--file", "--blob", "--default"]);
/** Options of `git config` that change neither reading nor changing. */
const GIT_CONFIG_NEUTRAL = new Set(["--global", "--system", "--local", "--worktree", "--fixed-value", "--show-origin",
  "--show-scope", "--null", "--name-only", "--includes", "--no-includes"]);
/** What a `git config` call is: whether it only prints, and whether what it reads stays in one place. */
interface GitConfigRead {
  prints: boolean;
  /**
   * Told to keep to the repository, a worktree or one named file. Told nothing, git reads every
   * file it reads: the repository's, the person's and the system's.
   */
  confined: boolean;
}

/**
 * `git config`, read from its options: whether it only prints, and whether it was told to keep to
 * the repository, a worktree or one file. Printing is `--list`, a `--get`, or a name with no value
 * after it, and no option that adds, removes, renames or opens an editor. An option this does not
 * know is a change, so a newer git's write flag never reads as a read; so is a second value after
 * a name.
 */
function gitConfigRead(rest: readonly string[]): GitConfigRead {
  let mode: "none" | "list" | "get" = "none";
  let operands = 0;
  let options = true;
  let confined = false;
  let followsIncludes = false;
  const refuse = (): GitConfigRead => ({ prints: false, confined });
  for (let index = 0; index < rest.length; index++) {
    const argument = rest[index];
    if (!options || argument === "-" || !argument.startsWith("-")) {
      operands += 1;
      continue;
    }
    if (argument === "--") {
      options = false;
      continue;
    }
    if (argument.startsWith("--")) {
      const at = argument.indexOf("=");
      const name = at < 0 ? argument : argument.slice(0, at);
      if (GIT_CONFIG_WRITES.has(name)) return refuse();
      if (GIT_CONFIG_PRINTS.has(name)) {
        if (at >= 0) return refuse();
        mode = name === "--list" ? "list" : "get";
      } else if (GIT_CONFIG_WITH_VALUE.has(name)) {
        if (name === "--file" || name === "--blob") confined = true;
        if (at < 0) index += 1;
      } else if (!GIT_CONFIG_NEUTRAL.has(name) || at >= 0) {
        return refuse();
      } else if (name === "--local" || name === "--worktree") {
        confined = true;
      } else if (name === "--includes") {
        followsIncludes = true;
      }
      continue;
    }
    // Short options written together: `-zl` lists with nulls, `-t bool` and `-tbool` name a type,
    // `-f file` names a file, `-e` opens the editor.
    for (let at = 1; at < argument.length; at++) {
      const letter = argument[at];
      if (letter === "l") mode = "list";
      else if (letter === "z") continue;
      else if (letter === "t" || letter === "f") {
        if (letter === "f") confined = true;
        if (at === argument.length - 1) index += 1;
        break;
      } else return refuse();
    }
  }
  // A file told to follow `include` directives reads whichever files they name, wherever those
  // are. For a named file git does not follow them on its own; with `--includes` it does
  // (measured 2026-12-13).
  const kept = confined && !followsIncludes;
  if (mode === "list") return { prints: operands === 0, confined: kept };
  // `--get name [pattern]` takes a second word to match values by; it is still printing.
  if (mode === "get") return { prints: operands >= 1 && operands <= 2, confined: kept };
  return { prints: operands === 1, confined: kept };
}

/**
 * Flags that make `git log` print a patch. `-U3` / `--unified` widen the context,
 * `-c` / `-m` / `--diff-merges` print merge diffs, and `--patch-with-*` / `--word-diff`
 * print the same content a plain `-p` would. `-m` / `-M` are not changes: they only
 * change what the patch output contains. `--binary` implies `--patch`, `-L` prints a
 * file's lines across its history, and `--remerge-diff` is `--diff-merges=remerge`.
 */
function isPatchFlag(argument: string): boolean {
  if (/^(?:-p|-u|-c|-m|-M|-U\d*|-W|--patch|--full-diff|--cc|--patch-with-raw|--binary|--remerge-diff|--unified(?:=\d+)?|--diff-merges(?:=.*)?)$/.test(argument)) {
    return true;
  }
  // A short cluster (`-pU3`, `-up`) carries the same letters as `-p -U3`. Only clusters made of the
  // patch letters count, so `-5`, `-n 5` and a pickaxe value such as `-Sapple` stay plain reads.
  if (/^-[pucmMWU0-9]*[pucmMWU][pucmMWU0-9]*$/.test(argument)) return true;
  // `-L1,5:file` and `-L 1,5:file` both dump that file's history.
  if (argument.startsWith("-L")) return true;
  return argument.startsWith("--patch-with-stat") || argument.startsWith("--word-diff");
}

/**
 * Whether a segment reads more than its text names: a glob, a recursive search,
 * a history dump or the whole environment. What such a command returns cannot be
 * judged from the command text, so it has to be approved.
 */
function isBroadSegment(segment: string, cwd?: string): boolean {
  const { name, args } = commandWords(effectiveCommand(segment));
  if (!name) return false;
  // The inherited environment carries DSNs and URLs whose names hold no KEY/SECRET/TOKEN.
  if (name === "printenv") return true;
  if (name === "git") {
    const { sub, rest } = gitArgs(args);
    // `show` and `diff` dump file content, and a committed `.env` is in there; a patching `log` does too.
    if (sub === "show" || sub === "diff") return true;
    // The same content under another name: a blob's text, a diff against the stash, a patch series,
    // a note. Reading history through one of these must not be easier than reading it through `log`.
    if (sub === "cat-file" || sub === "whatchanged" || sub === "format-patch" || gitShowsContent(sub, rest)) return true;
    if (sub !== "log") return false;
    return rest.some(isPatchFlag);
  }
  if (SEARCHERS.has(name)) {
    const broad = BROAD_FLAGS[name] ?? new Set<string>();
    if (args.some((arg) => broad.has(arg) || hasShortLetter(arg, name === "grep" ? "rRd" : "u"))) return true;
    // `grep -d` chooses what a directory argument means; `recurse` walks it.
    if (hasFlag(args, "--directories")) return true;
    // A name selector picks the files by pattern, which the text cannot enumerate.
    if (args.some((arg) => /^--(?:include|exclude|glob|iglob)=/.test(arg) || /^-g/.test(arg))) return true;
    const paths = args.filter((arg) => !arg.startsWith("-")).slice(1);
    if (paths.some((arg) => GLOB_META.test(arg))) return true;
    // `grep` reads stdin without a path; `rg` and `ag` walk the current folder instead.
    return name === "grep"
      ? paths.some((arg) => isDirectoryish(arg, cwd))
      : paths.length === 0 || paths.some((arg) => isDirectoryish(arg, cwd));
  }
  if (CONTENT_READERS.has(name)) return args.filter((arg) => !arg.startsWith("-")).some((arg) => GLOB_META.test(arg));
  return false;
}

/** Split on shell operators, respecting quotes and escapes. */
function segments(command: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === "\\") {
      current += char + (command[i + 1] ?? "");
      i++;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === "#" && current.trim() === "") {
      while (i < command.length && command[i] !== "\n") i++;
      continue;
    }
    if (char === "\n" || char === ";") {
      out.push(current);
      current = "";
      continue;
    }
    if ((char === "&" || char === "|") && command[i + 1] === char) {
      out.push(current);
      current = "";
      i++;
      continue;
    }
    if (char === "|" && command[i - 1] !== ">") {
      out.push(current);
      current = "";
      continue;
    }
    if (char === "&" && command[i - 1] !== ">" && command[i - 1] !== "<"
      && command[i + 1] !== ">" && command[i + 1] !== "&") {
      out.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  out.push(current);
  return out.map((part) => part.trim()).filter(Boolean);
}

/** The redirection operators of the shell, the longest spelling of each first. */
const REDIRECTION = /^(?:&>>|&>|<<<|<<-|<<|<>|<&|>>|>&|>\||>|<)/;

/**
 * One segment with its redirections taken out, for the word splitter: a redirection is where the
 * output goes, not something the command receives. An unquoted `<`, `>` or `&>` starts one, and
 * the word after it is its target; a number glued to the operator (`2>`) names the stream and goes
 * with it. An operator inside quotes or after a backslash is text, and `>(` / `<(` opens a process
 * substitution, which does reach the command as a word.
 *
 * Only what to take out is decided here. What is left is split by `words()`, so quotes and escapes
 * in the arguments read exactly as they did before.
 *
 * Until 2026-12-13 the splitter kept redirections among the words. `git remote -v 2>&1` then
 * carried a third word after its subcommand and read as `git remote add`; with the repository in
 * another folder that was refused as a change outside the working folder. A redirection in front
 * of the command was read as the command itself, so `>/dev/null rm -rf <outside>` was a question
 * where `rm -rf <outside>` is a refusal.
 */
function withoutRedirections(segment: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const char = segment[i];
    // The same reading of quotes and escapes as `words()`: the two must agree on what is text.
    if (quote) {
      out += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      out += char;
      continue;
    }
    if (char === "\\" && i + 1 < segment.length) {
      out += char + segment[i + 1];
      i++;
      continue;
    }
    const opens = char === ">" || char === "<" || (char === "&" && segment[i + 1] === ">");
    const operator = opens ? REDIRECTION.exec(segment.slice(i))?.[0] : undefined;
    if (!operator || segment[i + operator.length] === "(") {
      out += char;
      continue;
    }
    // A number written against the operator, a token on its own, names the stream: it is not a
    // word the command gets (`cmd 2>file`), where `cmd x2>file` passes `x2` along.
    let digits = i;
    while (digits > 0 && /\d/.test(segment[digits - 1])) digits--;
    if (digits < i && (digits === 0 || /\s/.test(segment[digits - 1]))) out = out.slice(0, -(i - digits));
    out += " ";
    i += operator.length;
    // The target: one word, quoted or escaped or glued to the operator. A number written against
    // the next operator is that operator's stream, not a target.
    while (i < segment.length && /\s/.test(segment[i])) i++;
    if (i < segment.length && /^\d+[<>]/.test(segment.slice(i))) {
      i--;
      continue;
    }
    let target: "'" | '"' | null = null;
    while (i < segment.length) {
      const at = segment[i];
      if (target) {
        if (at === target) target = null;
        i++;
        continue;
      }
      if (at === "'" || at === '"') {
        target = at;
        i++;
        continue;
      }
      if (at === "\\" && i + 1 < segment.length) {
        i += 2;
        continue;
      }
      if (/\s/.test(at) || at === "<" || at === ">") break;
      i++;
    }
    // The loop moves on by one from where the target ended.
    i--;
  }
  return out;
}

/** Words of one segment, with quotes removed. */
function words(segment: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const char = segment[i];
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "\\" && i + 1 < segment.length) {
      current += segment[++i];
      continue;
    }
    if (/\s/.test(char)) {
      if (current) out.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current) out.push(current);
  return out;
}

function redirectTargets(command: string): string[] {
  const targets: string[] = [];
  const pattern = /(?:^|[^>])>{1,2}\s*(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g;
  for (const match of command.matchAll(pattern)) {
    const target = match[1] ?? match[2] ?? match[3] ?? "";
    if (target && !target.startsWith("&")) targets.push(target);
  }
  // `>&word` duplicates a stream into a file; `>&2` only picks a descriptor.
  for (const match of command.matchAll(/>&\s*([^\s;&|]+)/g)) {
    const target = match[1] ?? "";
    if (target && !/^\d+$/.test(target)) targets.push(target);
  }
  // `>|word` is a clobbering redirect, not a pipe.
  for (const match of command.matchAll(/>\|\s*([^\s;&|]+)/g)) {
    const target = match[1] ?? "";
    if (target) targets.push(target);
  }
  return targets;
}

/**
 * A redirect to the null device changes no file; it is the usual way to hide a command's noise.
 *
 * Only these three spellings count, read the way the tool's shell reads them. That shell is bash
 * on Windows too, where `>nul` makes a file called `nul` (measured 2026-12-13) and where a
 * backslash escapes the next character instead of separating folders, so `\dev\null` is a file
 * called `devnull`. Until 2026-12-13 both were read as the null device, and a backslash was
 * turned into a separator before the comparison.
 */
function isDiscardTarget(value: string): boolean {
  const name = path.posix.normalize(value);
  return name === "/dev/null" || name === "/dev/stdout" || name === "/dev/stderr";
}

/** A path argument may be `--opt=path` or `of=path`; judge the value after the `=` only for options. */
function argumentOutside(argument: string, cwd?: string): boolean {
  if (argument.startsWith("-")) {
    const at = argument.indexOf("=");
    if (at >= 0) return pathIsOutside(argument.slice(at + 1), cwd);
    // An attached path: `-tDIR`, `-oDIR/x`, `-dDIR`, `-CDIR`.
    const attached = argument.match(/^-[A-Za-z]+(.+)$/);
    if (attached && /[\\/]/.test(attached[1])) return pathIsOutside(attached[1], cwd);
    return false;
  }
  const at = argument.indexOf("=");
  const named = /^[A-Za-z_][A-Za-z0-9_]*=/.test(argument);
  return pathIsOutside(named && at >= 0 ? argument.slice(at + 1) : argument, cwd);
}

function pathIsOutside(target: string, cwd?: string): boolean {
  if (!target) return false;
  if (target.startsWith("~") || target.startsWith("$") || target.includes("`")) return true;
  const relativeDotDot = /(^|[\\/])\.\.([\\/]|$)/.test(target);
  if (!cwd) {
    // Without a folder to resolve against, `..` cannot be shown to stay inside.
    return path.isAbsolute(target) || /^[A-Za-z]:[\\/]/.test(target) || /^\/(?!\/)/.test(target) || relativeDotDot;
  }
  // Normalize before comparing: `sub/../inside.txt` is inside, `../out` is not. Absolute paths and
  // the relative ones both resolve against the folder, which is what the command will do.
  return !isInsideFolder(target, cwd);
}

/**
 * What the shell will expand in a piece of text. A `$` or a backtick inside single quotes is
 * literal (`sed -n '1,$w out'` is a sed program, not a variable), while the same character in
 * double quotes or bare is expanded. Process substitution only runs outside quotes. Knowing this
 * keeps a literal `$` in a quoted argument from being read as an unverifiable write.
 */
function shellExpansion(text: string): { variable: boolean; substitution: boolean } {
  let quote: "'" | '"' | null = null;
  let variable = false;
  let substitution = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (char === "\\") {
      index++;
      continue;
    }
    if (char === "'" && quote === null) {
      quote = "'";
      continue;
    }
    if (char === '"') {
      quote = quote === '"' ? null : quote ?? '"';
      continue;
    }
    if (char === "`") {
      variable = true;
      substitution = true;
      continue;
    }
    if (char === "$") {
      variable = true;
      if (text[index + 1] === "(") substitution = true;
      continue;
    }
    if ((char === "<" || char === ">") && text[index + 1] === "(" && quote === null) {
      substitution = true;
    }
  }
  return { variable, substitution };
}

/**
 * The commands a substitution runs: the body of each `$( … )`, `< ( … )`, `> ( … )` and of each
 * backtick pair, read outside single quotes. The bodies are inspected as commands of their own so a
 * read such as `diff <(cat a) <(cat b)` is not mistaken for a write, while `$(rm /tmp/x)` is.
 */
function substitutionBodies(text: string): string[] {
  const out: string[] = [];
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (char === "\\") {
      index++;
      continue;
    }
    if (char === "'" && quote === null) {
      quote = "'";
      continue;
    }
    if (char === '"') {
      quote = quote === '"' ? null : quote ?? '"';
      continue;
    }
    if (char === "`") {
      let end = index + 1;
      while (end < text.length && text[end] !== "`") {
        if (text[end] === "\\") end++;
        end++;
      }
      out.push(text.slice(index + 1, end));
      index = end;
      continue;
    }
    const dollar = char === "$" && text[index + 1] === "(";
    const process = (char === "<" || char === ">") && text[index + 1] === "(";
    if (!dollar && !process) continue;
    const start = index + 2;
    let depth = 1;
    let end = start;
    let inner: "'" | '"' | null = null;
    for (; end < text.length; end++) {
      const bodyChar = text[end];
      if (inner === "'") {
        if (bodyChar === "'") inner = null;
        continue;
      }
      if (bodyChar === "\\") {
        end++;
        continue;
      }
      if (bodyChar === "'" && inner === null) {
        inner = "'";
        continue;
      }
      if (bodyChar === '"') {
        inner = inner === '"' ? null : inner ?? '"';
        continue;
      }
      if (bodyChar === "(") depth++;
      else if (bodyChar === ")") {
        depth--;
        if (depth === 0) break;
      }
    }
    out.push(depth === 0 ? text.slice(start, end) : text.slice(start));
    index = end;
  }
  return out;
}

/** What one segment would change from its words; network and credential reads are judged on the whole command. */
interface SegmentFacts {
  mutating: boolean;
  outside: boolean;
  /** Absent means `mutating && outside`: every change that reaches outside is a change outside. */
  writeOutside?: boolean;
  /** The segment moves the shell's folder outside; a later relative write lands there too. */
  cwdOutside?: boolean;
  /** The segment runs a program whose write location the text cannot place. */
  opaque?: boolean;
  /** The segment moves the shell's folder, but its target cannot be read from the text. */
  cwdUnconfirmed?: boolean;
}

/** The flags that let `find` / `fd` act on what they match, rather than print it. */
function findHasTeeth(name: string, args: string[]): boolean {
  return args.some((arg) => /^-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)/.test(arg)
    || arg === "-exec" || arg === "-execdir" || arg === "-ok"
    || (name === "fd" && (arg === "-x" || arg === "-X" || /^-[xX]/.test(arg) || arg.startsWith("--exec"))));
}

/** `find` / `fd` flags that run another program; their write location cannot be read. */
function findExecutes(name: string, args: string[]): boolean {
  return args.some((arg) => /^-(?:exec|execdir|ok|okdir)/.test(arg)
    || arg === "-exec" || arg === "-execdir" || arg === "-ok"
    || (name === "fd" && (arg === "-x" || arg === "-X" || /^-[xX]/.test(arg) || arg.startsWith("--exec"))));
}

/** tar long options whose value is a program tar will run. */
const TAR_EXEC_OPTIONS = [
  "--to-command", "--use-compress-program", "--info-script", "--new-volume-script",
  "--checkpoint-action", "--rsh-command",
];

/**
 * GNU getopt_long accepts any unambiguous prefix of a long option (`--to-comm`). A prefix of an
 * exec-capable option counts here, unless it is `--checkpoint`, which is its own tar option.
 */
function tarLongOptionRunsProgram(optionName: string): boolean {
  if (!optionName.startsWith("--") || optionName.length <= 2) return false;
  return TAR_EXEC_OPTIONS.some((option) => option.startsWith(optionName) && optionName !== "--checkpoint");
}

/** Writer options that name a program the writer will run. */
function runsExternalProgram(name: string, args: string[]): boolean {
  const any = (patterns: RegExp[]): boolean => args.some((arg) => patterns.some((pattern) => pattern.test(arg)));
  if (name === "tar") {
    return args.some((arg) => {
      if (arg.startsWith("--")) return tarLongOptionRunsProgram(arg.split("=")[0]);
      return /^-I$/.test(arg) || /^-I./.test(arg) || /^-F$/.test(arg) || /^-F./.test(arg);
    });
  }
  if (name === "rsync") {
    return any([/^-e$/, /^-e./, /^--rsh(?:=|$)/, /^--rsync-path(?:=|$)/, /^--remote-option(?:=|$)/]);
  }
  if (name === "zip") return any([/^-TT/, /^--unzip-command(?:=|$)/]);
  if (name === "install") return any([/^--strip-program(?:=|$)/]);
  if (name === "patch") return true; // the target comes from the patch body, not the command line
  return false;
}

/** Builtins that change only the shell's own state, never a file. */
const SHELL_STATE = new Set([
  "export", "local", "declare", "typeset", "readonly", "unset", "set", "shift", "alias", "unalias", "umask",
]);

/**
 * Whether a read-only command still only reads when its operands hold a shell variable or a
 * backtick. The variable can hide any flag or path, so the text cannot be trusted; but refusing
 * `cat "$HOME/notes"` as a write, which is a plain read, would be wrong the other way. The commands
 * that can write through an operand or a flag are the ones with a branch below `segmentFacts`; here
 * they keep the conservative answer.
 */
function readsOnlyExpanded(name: string, args: string[]): boolean {
  if (SHELL_STATE.has(name)) return true;
  if (!READ_ONLY.has(name)) return false;
  if (unsafeFlag(name, args)) return false;
  if (name === "sed") return false;
  if (name === "date") return !args.some((arg) => arg === "-s" || /^-s./.test(arg) || arg.startsWith("--set"));
  if (name === "sort" || name === "tree") {
    return !args.some((arg) => arg === "-o" || /^-o./.test(arg) || arg.startsWith("--output")
      || arg.startsWith("--compress-program"));
  }
  if (name === "yq") return !args.includes("-i") && !args.includes("--inplace");
  if (name === "uniq") return args.filter((arg) => !arg.startsWith("-")).length <= 1;
  if (name === "find" || name === "fd") return !findHasTeeth(name, args);
  return true;
}

/** Shell keywords that open or close a construct; no command runs as the keyword's own words. */
const KEYWORD_OPEN = new Set(["for", "select", "case"]);
const KEYWORD_END = new Set(["in", "done", "fi", "esac", "}"]);
/**
 * Keywords a command follows on the same segment: `do echo …`, `if rm …`, `then …`. The `{` that
 * opens a group of commands is one of them. Until 2026-12-13 it was not, so it was read as the
 * command itself — a program nobody knows, whose effect cannot be placed: `{ git status; }` asked
 * like `npm run`, and after a folder change outside the working folder it was refused as a write
 * there.
 */
const KEYWORD_PREFIX = new Set(["do", "then", "else", "elif", "if", "while", "until", "{"]);

/**
 * The command of one segment with a control keyword or an opening brace in front of it left off:
 * `then curl …` and `{ curl …` are `curl …`. A check that goes by the command's name reads this,
 * so a keyword in front never hides what the command is — a broad read was allowed behind `then`
 * that asked on its own, and so was a host the operator's allowlist does not name.
 */
function effectiveCommand(segment: string): string {
  return stripKeywordPrefix(segment) ?? segment;
}

/** What one segment would change, from its words. */
function segmentFacts(segment: string, cwd: string | undefined, selfLaunch = false): SegmentFacts {
  const expansion = shellExpansion(segment);
  const { name, args, rawName } = commandWords(segment);
  let facts: SegmentFacts;
  if (KEYWORD_OPEN.has(name) || KEYWORD_END.has(name)) {
    facts = { mutating: false, outside: false };
  } else if (KEYWORD_PREFIX.has(name)) {
    // `do echo "$x"`, `if rm -rf /tmp/x` and `{ FOO=1 git status` all run the words after the
    // keyword. Assignments may stand in front of that command as they may in front of any other;
    // they are judged where every assignment is (`variableWrites`), not as the command itself.
    const at = args.findIndex((arg) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg));
    const next = at < 0 ? "" : args[at];
    facts = next
      ? wordFacts(next.replace(/\\/g, "").replace(/^.*[\\/]/, "").toLowerCase(), args.slice(at + 1), cwd, expansion, segment, next, false)
      : { mutating: false, outside: false };
  } else {
    facts = wordFacts(name, args, cwd, expansion, segment, rawName, selfLaunch);
  }
  if (!expansion.substitution) return facts;
  // A substitution hides what the outer command receives, but the outer command word is still
  // known: `eval`, `bash -c` and `xargs` are opaque, `dd of=$(…)` names an unplaceable target. The
  // body is inspected as its own command, so an inner write or an inner opaque executor counts too.
  const nested = substitutionBodies(segment).map((body) => inspectCommand(body, cwd));
  const baseWrite = facts.writeOutside ?? (facts.mutating && facts.outside && !facts.opaque);
  return {
    ...facts,
    mutating: true,
    outside: true,
    writeOutside: baseWrite || nested.some((inner) => inner.writeOutside),
    opaque: Boolean(facts.opaque || nested.some((inner) => inner.opaqueWrite)),
    cwdUnconfirmed: Boolean(facts.cwdUnconfirmed || nested.some((inner) => inner.cwdUnconfirmed)),
  };
}

/** The harness's own entry, as the model is told to start a sub-agent (`"$NEXON_SELF"`). */
function isSelfCommandWord(name: string): boolean {
  return name === "$nexon_self" || name === "${nexon_self}";
}

/**
 * The path the harness itself runs from: `NEXON_SELF` when the environment carries it, else
 * `argv[1]`. A command that assigns `NEXON_SELF` may only point at this path.
 */
function ownEntryPath(): string | null {
  const raw = (process.env.NEXON_SELF ?? "").trim() || (process.argv[1] ?? "");
  if (!raw) return null;
  try {
    return path.resolve(raw);
  } catch {
    return null;
  }
}

function sameEntryPath(value: string): boolean {
  const entry = ownEntryPath();
  if (!entry) return false;
  try {
    const candidate = path.resolve(value);
    return process.platform === "win32"
      ? candidate.toLowerCase() === entry.toLowerCase()
      : candidate === entry;
  } catch {
    return false;
  }
}

/**
 * The words that are assignments in one segment: the ones before the command word (a segment of
 * only assignments has no command word) and the ones `env`/`export`/`declare` pass through. The
 * same spelling after another command (`echo NEXON_SELF=/tmp`) is an argument, not an assignment.
 */
function segmentAssignments(segment: string): string[] {
  const list = words(segment);
  const out: string[] = [];
  let index = 0;
  while (index < list.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(list[index])) {
    out.push(list[index]);
    index++;
  }
  if (index >= list.length) return out;
  const command = list[index].replace(/\\/g, "").replace(/^.*[\\/]/, "").toLowerCase();
  if (command === "env" || command === "export" || command === "declare" || command === "typeset"
    || command === "local" || command === "readonly") {
    for (const arg of list.slice(index + 1)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) out.push(arg);
    }
  }
  return out;
}

/**
 * Variables that change which program runs, which library it loads, or what code a shell runs
 * before the command. Seeing one means the command's real effect cannot be read from its text.
 */
const RISKY_ASSIGNMENT = new Set([
  "PATH", "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "BASH_ENV", "ENV", "SHELLOPTS",
  "BASHOPTS", "PROMPT_COMMAND", "CDPATH", "GLOBIGNORE", "IFS", "NODE_OPTIONS", "NODE_PATH",
  "PYTHONPATH", "PYTHONSTARTUP", "PERL5LIB", "PERL5OPT", "RUBYLIB", "RUBYOPT",
]);

function isRiskyAssignmentName(name: string): boolean {
  const upper = name.toUpperCase();
  return RISKY_ASSIGNMENT.has(upper) || upper.startsWith("GIT_");
}

/** How one assigned value is judged: an unreadable value is opaque, an outside path is refused. */
function assignedValueRisk(value: string, name: string, cwd?: string): { opaque: boolean; problem: string | null } {
  const raw = value.trim();
  if (!raw) return { opaque: false, problem: null };
  if (raw.startsWith("~") || raw.includes("$") || raw.includes("`")
    || /%[A-Za-z_][A-Za-z0-9_]*%/.test(raw) || /<\(|>\(/.test(raw)) {
    return { opaque: true, problem: null };
  }
  if (pathIsOutside(raw, cwd)) {
    return { opaque: false, problem: `${name} points outside the working folder; keep assignment values inside it` };
  }
  return { opaque: false, problem: null };
}

/**
 * Variables a command writes without a `NAME=value` word. `printf -v NAME value` is the same
 * assignment as `NAME=value`; `read`/`mapfile`/`readarray` fill a name from stdin, whose value the
 * text cannot show; `declare -n`/`typeset -n`/`local -n` creates a nameref, so a later `R=…` can
 * rename any variable through it. All three are judged like an assignment.
 */
function variableWrites(segment: string, cwd?: string): { opaque: boolean; problem: string | null } {
  const clean = { opaque: false, problem: null };
  const { name, args } = commandWords(segment);
  if (name === "printf") {
    const at = args.findIndex((arg) => arg === "-v" || /^-v./.test(arg));
    if (at < 0) return clean;
    const flag = args[at];
    const target = flag === "-v" ? args[at + 1] ?? "" : flag.slice(2);
    const value = flag === "-v" ? args[at + 2] ?? "" : args[at + 1] ?? "";
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(target)) {
      // The name is held in a variable (`printf -v "$n"`): the assignment target itself cannot be
      // read, so the value it writes is unknown too.
      return { opaque: true, problem: null };
    }
    if (isRiskyAssignmentName(target)) return { opaque: true, problem: null };
    return assignedValueRisk(value, target, cwd);
  }
  // The value comes from stdin (a here-string, a pipe, a file); the text cannot confirm it.
  if (name === "read" || name === "mapfile" || name === "readarray") {
    return { opaque: true, problem: null };
  }
  if (name === "declare" || name === "typeset" || name === "local") {
    // `-n` creates a nameref; `+n` removes the attribute, so only the minus form counts.
    if (args.some((arg) => /^-[A-Za-z]*n[A-Za-z]*$/.test(arg))) return { opaque: true, problem: null };
  }
  return clean;
}

/**
 * What the assignments in a command do. A risky name (`PATH`, `LD_PRELOAD`, `GIT_*`, …) is found
 * anywhere in a segment, because a wrapper (`env`, `time`, `!`) hides it from the command word; it
 * makes the command opaque. `NEXON_*` keeps its own rules: `NEXON_SELF` must be this harness's
 * entry and every other value must name a literal path inside the folder. Any other assignment is
 * read only in an assignment position; an unreadable value is opaque, an outside value is refused.
 */
function assignmentScan(text: string, cwd?: string): { opaque: boolean; problem: string | null } {
  let opaque = false;
  let problem: string | null = null;
  for (const segment of segments(text)) {
    // A control keyword is not the command: `while read PATH` writes a variable through `read`.
    const effective = stripKeywordPrefix(segment) ?? segment;
    const base = commandWords(segment);
    if ((base.name === "for" || base.name === "select") && base.args[0]
      && isRiskyAssignmentName(base.args[0])) {
      opaque = true;
    }
    const indirect = variableWrites(effective, cwd);
    if (indirect.opaque) opaque = true;
    if (indirect.problem && !problem) problem = indirect.problem;
    // Blunt on purpose: a risky name after a wrapper still points the shell at another program.
    for (const word of words(segment)) {
      const at = word.indexOf("=");
      if (at <= 0) continue;
      const name = word.slice(0, at);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
      if (isRiskyAssignmentName(name)) opaque = true;
    }
    for (const assignment of segmentAssignments(effective)) {
      const at = assignment.indexOf("=");
      const rawName = assignment.slice(0, at);
      const name = rawName.toUpperCase();
      const value = assignment.slice(at + 1).trim();
      if (isRiskyAssignmentName(rawName)) continue; // already opaque, and never a path rule
      if (!name.startsWith("NEXON_")) {
        if (!value) continue;
        if (value.startsWith("~") || value.includes("$") || value.includes("`")
          || /%[A-Za-z_][A-Za-z0-9_]*%/.test(value) || /<\(|>\(/.test(value)) {
          opaque = true;
          continue;
        }
        if (pathIsOutside(value, cwd)) {
          problem = `${rawName} points outside the working folder; keep assignment values inside it`;
        }
        continue;
      }
      if (!value) continue;
      if (value.startsWith("~") || value.includes("$") || value.includes("`")
        || /%[A-Za-z_][A-Za-z0-9_]*%/.test(value) || /<\(|>\(/.test(value)) {
        problem = `the ${name} assignment's value cannot be confirmed from the command text; write it as a literal path inside the working folder`;
        continue;
      }
      if (name === "NEXON_SELF") {
        if (!sameEntryPath(value)) {
          problem = "NEXON_SELF names a program other than this harness's own entry; the sandbox would not be able to place what it runs";
        }
        continue;
      }
      if (pathIsOutside(value, cwd)) {
        problem = `${name} points outside the working folder; keep the harness's own paths inside it`;
      }
    }
  }
  return { opaque, problem };
}

/** The first raw word of a segment, quotes and escapes included, as the shell wrote it. */
/** Where the first raw word of a segment starts and ends, quotes and escapes included. */
function firstRawWordSpan(segment: string): { start: number; end: number } {
  let index = 0;
  while (index < segment.length && /\s/.test(segment[index])) index++;
  const start = index;
  let quote: "'" | '"' | null = null;
  for (; index < segment.length; index++) {
    const char = segment[index];
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (/\s/.test(char) || ";|&<>".includes(char)) break;
  }
  return { start, end: index };
}

function firstRawWord(segment: string): string {
  const span = firstRawWordSpan(segment);
  return segment.slice(span.start, span.end);
}

/**
 * The segment's text with a leading control keyword removed (`do read x` → `read x`), or null when
 * there is no prefix keyword. Both the classifier and the assignment scan use this, so a variable
 * written after `while`/`if`/`then` is judged like one written at the start of a segment.
 */
function stripKeywordPrefix(segment: string): string | null {
  const { name } = commandWords(segment);
  if (!KEYWORD_PREFIX.has(name)) return null;
  const rest = segment.slice(firstRawWordSpan(segment).end).trim();
  return rest === "" ? null : rest;
}

/**
 * Whether the first segment is the harness entry itself. The word must be exactly one complete
 * `$NEXON_SELF` / `${NEXON_SELF}` expansion (bare or double-quoted): a path prefix (`./$NEXON_SELF`),
 * a concatenation (`x$NEXON_SELF`), a suffix (`${NEXON_SELF}x`), single quotes or an escaped `\$`
 * name something else, and a leading assignment is not this shape at all.
 */
function isSelfLaunchSegment(segment: string): boolean {
  const token = firstRawWord(segment);
  return token === "$NEXON_SELF" || token === "${NEXON_SELF}"
    || token === '"$NEXON_SELF"' || token === '"${NEXON_SELF}"';
}

/** A command word that looks like the harness entry but is not one of its exact spellings. */
function selfEntrySpoof(segmentsInCommand: readonly string[]): string | null {
  for (const segment of segmentsInCommand) {
    const word = firstRawWord(segment);
    if (!/NEXON_SELF/i.test(word)) continue;
    if (isSelfLaunchSegment(segment)) continue;
    return "NEXON_SELF may only be the harness's own entry, spelled exactly as $NEXON_SELF or ${NEXON_SELF}; a prefixed, concatenated or suffixed spelling runs another program";
  }
  return null;
}

const SELF_PATH_FLAGS = new Set(["--workdir", "--config", "--session"]);

/**
 * The flags that tell a sub-agent where to work, read or keep its record. A value outside the
 * folder would move the child's root, so it is refused; `$PWD` is the folder the parent runs in.
 */
function selfLaunchArgProblem(segment: string, cwd?: string): string | null {
  const list = words(segment);
  let index = 0;
  while (index < list.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(list[index])) index++;
  const rest = list.slice(index + 1);
  for (let at = 0; at < rest.length; at++) {
    const arg = rest[at];
    let flag = arg;
    let value = "";
    if (arg.startsWith("--") && arg.includes("=")) {
      flag = arg.slice(0, arg.indexOf("="));
      value = arg.slice(arg.indexOf("=") + 1);
    } else if (SELF_PATH_FLAGS.has(arg)) {
      flag = arg;
      value = rest[at + 1] ?? "";
      at++;
    }
    if (!SELF_PATH_FLAGS.has(flag) || !value) continue;
    if (value === "$PWD" || value === "${PWD}") continue;
    if (pathIsOutside(value, cwd)) {
      return `the sub-agent's ${flag} points outside the working folder (${value}); start it inside the folder or pass "$PWD"`;
    }
  }
  return null;
}

function wordFacts(
  name: string,
  args: string[],
  cwd: string | undefined,
  expansion: { variable: boolean },
  raw: string,
  rawName: string,
  allowSelfLaunch: boolean,
): SegmentFacts {
  if (!name) return { mutating: false, outside: false };

  // A folder change is judged before the variables are: `cd "$HOME"` moves the shell and is not
  // itself a write, but anything written after it in relative terms lands outside. A target held
  // in a variable cannot be placed at all, so the command is refused with that reason.
  if (name === "cd" || name === "pushd" || name === "popd") {
    if (name === "popd") return { mutating: false, outside: false, cwdOutside: true };
    const operands = args.filter((arg) => arg !== "--");
    const target = operands.find((arg) => !arg.startsWith("-")) ?? "";
    const unconfirmed = expansion.variable;
    const moved = unconfirmed || operands.includes("-") || pathIsOutside(target, cwd);
    return { mutating: false, outside: moved, cwdOutside: moved, cwdUnconfirmed: unconfirmed };
  }

  const opaque = (): SegmentFacts => ({ mutating: true, outside: true, opaque: true });

  // A variable or ANSI-C quote can hide any flag or path; the text cannot be trusted. The one
  // trusted shape is the harness's own entry as the first segment: `env`/`export` or a second
  // segment could point the same name at another program, so only the first segment qualifies.
  if (expansion.variable) {
    if (allowSelfLaunch && isSelfCommandWord(name)) {
      return { mutating: true, outside: true, writeOutside: false };
    }
    if (pathShapedCommand(rawName) || INTERPRETER.has(name) || PACKAGE_RUNNERS.has(name)) return opaque();
    return { mutating: true, outside: true, writeOutside: !readsOnlyExpanded(name, args) };
  }
  if (pathShapedCommand(rawName)) return opaque();
  if (INTERPRETER.has(name) || PACKAGE_RUNNERS.has(name)) return opaque();
  const argOutside = args.some((arg) => argumentOutside(arg, cwd));
  if (unsafeFlag(name, args)) return { mutating: true, outside: argOutside };
  if (name === "find" || name === "fd") {
    // `-exec` / `-ok` run a program; `-delete` / `-fprint` only write the paths they matched.
    if (findExecutes(name, args)) return opaque();
    return { mutating: findHasTeeth(name, args), outside: argOutside };
  }
  if (name === "sed") return { mutating: true, outside: argOutside };
  if (name === "git") {
    const { sub, rest, unsafe } = gitArgs(args);
    // A git option that chooses a program to run moves the work outside what the text can place.
    if (unsafe) return opaque();
    // Subcommands that run a program of their own: a hook, a tree filter, a diff tool, a credential
    // helper, or a command run once per commit / submodule. None can be placed from the text.
    if (sub === "filter-branch" || sub === "filter-repo" || sub === "difftool" || sub === "mergetool"
      || sub === "credential") {
      return opaque();
    }
    if (sub === "rebase" && rest.some((arg) => arg === "--exec" || arg.startsWith("--exec=")
      || arg === "-x" || (/^-x./.test(arg) && !arg.startsWith("-x-")))) {
      return opaque();
    }
    if (sub === "bisect" && rest.includes("run")) return opaque();
    if (sub === "submodule" && rest.includes("foreach")) return opaque();
    // `git grep` can send its output through a program named on the command line.
    if (sub === "grep" && rest.some((arg) => arg === "-O" || /^-O./.test(arg)
      || arg === "--open-files-in-pager" || arg.startsWith("--open-files-in-pager="))) {
      return opaque();
    }
    // Options that name a program the git command runs: an upload pack, a receive pack, an archiver
    // command, a merge strategy driver. `-u` is that option for `clone` only: on `fetch` it is
    // `--update-head-ok`, which runs nothing, and `cherry-pick -s` is `--signoff`.
    if (sub === "clone"
      && rest.some((arg) => arg === "--upload-pack" || arg.startsWith("--upload-pack=")
        || (!arg.startsWith("--") && /^-[A-Za-z]*u/.test(arg)))) {
      return opaque();
    }
    if ((sub === "fetch" || sub === "pull")
      && rest.some((arg) => arg === "--upload-pack" || arg.startsWith("--upload-pack="))) {
      return opaque();
    }
    if (sub === "push" && rest.some((arg) => arg === "--receive-pack" || arg.startsWith("--receive-pack="))) {
      return opaque();
    }
    if (sub === "archive" && rest.some((arg) => arg === "--exec" || arg.startsWith("--exec="))) {
      return opaque();
    }
    if ((sub === "merge" || sub === "rebase")
      && rest.some((arg) => arg === "--strategy" || arg.startsWith("--strategy=")
        || arg === "--strategy-option" || arg.startsWith("--strategy-option=")
        || (!arg.startsWith("--") && /^-[A-Za-z]*s/.test(arg)))) {
      return opaque();
    }
    const safeBranch = new Set(["-a", "-r", "-v", "-vv", "--list", "--show-current", "--format", "--contains",
      "--merged", "--no-merged", "--column", "--sort", "--points-at", "--verbose"]);
    if (sub === "branch") {
      const unsafeBranch = rest.some((arg) => arg.startsWith("-") && !safeBranch.has(arg) && !safeBranch.has(arg.split("=")[0]));
      return { mutating: unsafeBranch || rest.some((arg) => !arg.startsWith("-")), outside: argOutside };
    }
    if (sub === "remote") {
      return { mutating: rest.some((arg) => arg !== "-v" && arg !== "--verbose"), outside: argOutside };
    }
    // `-m` / `-M` are patch-output options for `log` / `show` (rename detection, merge diffs), not
    // changes: a change is still judged by the subcommand and the flags that write.
    const writes = ["-D", "-d", "--delete", "--move", "--force"].some((flag) => rest.includes(flag))
      || rest.some((arg) => arg.startsWith("--output"));
    // Printing history is not a change, whichever subcommand does it; `isBroadSegment` is what makes
    // such a read ask. Without this, `cat-file` would be a "change" and `autonomous` would allow it.
    const reads = GIT_READ.has(sub)
      || sub === "cat-file" || sub === "whatchanged"
      || gitShowsContent(sub, rest)
      || (sub === "format-patch" && formatPatchPrints(rest));
    // `git config` writes a file git reads later: `--global` / `--system` are outside the folder, and
    // a local `core.fsmonitor` is the same channel one command later. Printing is a read like any
    // other, judged by its options: `git config --list` and `git config user.name` were refused as
    // changes until 2026-12-13.
    if (sub === "config") {
      const read = gitConfigRead(rest);
      if (!read.prints) return { mutating: true, outside: true };
      // What a printing form reads when it was not kept to one place includes the person's and the
      // system's configuration, which can hold a token in a URL or a header: a read that leaves the
      // folder, asked for as any other such read is.
      return { mutating: false, outside: argOutside || !read.confined };
    }
    // `git apply` / `git am` write where the patch says, not where the command line does. Git keeps
    // that inside the tree and refuses a path that leads out — until it is told `--unsafe-paths`,
    // which is that telling: with it a patch is a way to write anywhere (measured 2026-12-13: a
    // patch naming `../out/x.json` is refused without the flag and written with it). git accepts an
    // unambiguous abbreviation of a long option, so `--uns` and `--unsafe-p` are the same flag; the
    // whole family is judged as what it does, a write outside the folder.
    if ((sub === "apply" || sub === "am")
      && rest.some((arg) => arg.split("=")[0].startsWith("--uns"))) {
      return { mutating: true, outside: true };
    }
    return { mutating: !reads || writes, outside: argOutside };
  }
  if (name === "date") {
    return { mutating: args.some((arg) => arg === "-s" || /^-s./.test(arg) || arg.startsWith("--set")), outside: false };
  }
  if (name === "sort" || name === "tree") {
    return {
      mutating: args.some((arg) => arg === "-o" || /^-o./.test(arg) || arg.startsWith("--output")
        || arg.startsWith("--compress-program")),
      outside: argOutside,
    };
  }
  if (name === "yq") return { mutating: args.includes("-i") || args.includes("--inplace"), outside: argOutside };
  if (name === "uniq") {
    return { mutating: args.filter((arg) => !arg.startsWith("-")).length > 1, outside: argOutside };
  }
  // A built-in tool's label is answered by its own gate; it is not a shell program.
  if (BUILTIN_LABELS.has(name)) return { mutating: true, outside: argOutside };
  // A writer that can be told to run a program is opaque before its target is considered.
  if (runsExternalProgram(name, args)) return opaque();
  // A writer whose target is on its own command line can be placed by this policy.
  if (KNOWN_WRITERS.has(name)) return { mutating: true, outside: argOutside };
  if (!READ_ONLY.has(name)) return { mutating: true, outside: true, opaque: true };
  return { mutating: false, outside: argOutside };
}

/** What a command would change. Unknown commands count as changes. */
export function inspectCommand(command: string, cwd?: string): CommandFacts {
  const text = String(command ?? "").trim();
  const blockedHosts = blockedNetworkHosts(text);
  if (!text) {
    return {
      mutating: false, outside: false, network: false, credential: false, broadRead: false,
      writeOutside: false, opaqueWrite: false, cwdUnconfirmed: false, destructive: false, blockedHosts,
    };
  }
  const parts = segments(text);
  const firstSelf = parts.length > 0 && isSelfLaunchSegment(parts[0]);
  // Assignments are judged as a whole: a risky name (`PATH`, `LD_PRELOAD`, `GIT_*`, …) makes the
  // command opaque, a `NEXON_*` value that leaves the folder is refused, and a sub-agent flag on
  // the first segment is checked against the folder it would move the child to.
  const assignment = assignmentScan(text, cwd);
  const substitutionBodiesFound = shellExpansion(text).substitution ? substitutionBodies(text) : [];
  const inner = substitutionBodiesFound.map((body) => inspectCommand(body, cwd));
  const envProblem = selfEntrySpoof(parts)
    ?? assignment.problem
    ?? (firstSelf ? selfLaunchArgProblem(parts[0], cwd) : null)
    ?? inner.map((facts) => facts.envProblem).find(Boolean)
    ?? null;
  // Judged on the raw text, before any early return: a credential read hidden inside `$( )` counts.
  const credential = readsCredential(text, cwd);
  const network = parts.some(isNetworkSegment);
  const broadRead = parts.some((part) => isBroadSegment(part, cwd));
  const redirects = redirectTargets(text);
  // A redirect to the null device changes no file: it is the usual way of hiding a command's noise,
  // so it makes the command neither a change nor one that leaves the folder. Until 2026-12-13 it
  // did both, and `cat notes.txt 2>/dev/null` was refused as a change in the read-only mode.
  const written = redirects.filter((target) => !isDiscardTarget(target));
  // What a command reads through `<` is judged the same way: `cmd </dev/null` reads nothing.
  const read = inputTargets(text).filter((target) => !isDiscardTarget(target));
  let mutating = false;
  // A file read through `<` is a read like any other: `cat </etc/passwd` reaches outside the folder.
  let outside = [...written, ...read].some((target) => pathIsOutside(target, cwd));
  // A redirect is a write wherever it goes to a file; `echo x > "$HOME/out"` or `> /tmp/out`
  // changes a file the folder does not hold.
  let writeOutside = written.some((target) => pathIsOutside(target, cwd));
  let cwdOutside = false;
  // With an allowlist set, an outbound git call whose remote is only in `.git/config` cannot be
  // judged from the text: it asks instead of looking local. `git status` is not in this set.
  const hiddenRemote = networkAllowlist() !== null && parts.some(gitOutboundWithoutHost);
  let opaqueWrite = assignment.opaque || hiddenRemote;
  let cwdUnconfirmed = false;
  if (written.length) mutating = true;
  // Every segment is classified, substitution or not: `eval "$(…)"` and `dd of=$(…)` keep their
  // outer command word, so the interpreter/target they name is judged here, while the substituted
  // body is inspected as its own command.
  for (let index = 0; index < parts.length; index++) {
    const facts = segmentFacts(parts[index], cwd, firstSelf && index === 0);
    if (facts.mutating) mutating = true;
    if (facts.outside) outside = true;
    if (facts.cwdOutside) cwdOutside = true;
    if (facts.opaque) opaqueWrite = true;
    if (facts.cwdUnconfirmed) cwdUnconfirmed = true;
    if (facts.writeOutside ?? (facts.mutating && facts.outside && !facts.opaque)) writeOutside = true;
  }
  // `cd /tmp && rm x` changes a path outside the folder through the new folder, not through the
  // text of the write: the earlier folder change makes every relative change after it outside.
  if (cwdOutside && mutating) writeOutside = true;
  for (const facts of inner) {
    if (facts.opaqueWrite) opaqueWrite = true;
    if (facts.cwdUnconfirmed) cwdUnconfirmed = true;
  }
  return {
    mutating, outside, network, credential, broadRead, writeOutside, opaqueWrite, cwdUnconfirmed,
    destructive: mutating && isDestructive(text),
    envProblem, blockedHosts,
  };
}

/**
 * Whether a command removes data or throws work away. Only the shapes that do it are listed; a
 * plain `git status`, `add`, `commit`, `push` or `pull` is ordinary work, while `reset --hard`,
 * `clean -f`, `checkout --`, `stash drop` and a forced push throw work away. The test is lexical on
 * purpose: it can only add a question in autonomous mode, never a refusal, so a word inside a
 * quoted string costs a question and nothing more.
 *
 * The boundary is a lost file or a lost commit. Overwriting one file with another (`cp a b`) and
 * truncating one (`echo x > f`) are the ordinary writes every task is made of, and are not listed.
 */
function isDestructive(command: string): boolean {
  const text = String(command ?? "");
  for (const rawSegment of text.split(/[;&|\n\r]+/)) {
    // A command behind a control keyword or a group opener is still that command: `{ rm -rf x; }`,
    // `then rm -rf x`, `do rm -rf x`. The same strip the policy uses elsewhere is reused here so
    // the two cannot drift apart.
    let words = effectiveCommand(rawSegment).trim().split(/\s+/).filter(Boolean);
    let at = 0;
    while (at < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[at])) at++;
    words = words.slice(at);
    // A command run through a wrapper is still that command (`sudo rm`, `env rm`, `xargs rm`).
    for (;;) {
      const wrapper = (words[0] ?? "").split(/[\\/]/).pop()?.toLowerCase() ?? "";
      if (["sudo", "doas", "nohup", "time", "command", "builtin", "exec", "xargs"].includes(wrapper)) {
        words = words.slice(1);
        continue;
      }
      if (wrapper === "env") {
        let skip = 1;
        while (skip < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[skip])) skip += 1;
        if (words[skip] === "-C") skip += 2;
        words = words.slice(skip);
        continue;
      }
      break;
    }
    const head = (words[0] ?? "").split(/[\\/]/).pop()?.toLowerCase() ?? "";
    // A deletion command, judged by its command word rather than by a word anywhere in the text:
    // `mkdir rd` and `git commit -m "fix format"` are not deletions.
    if (/^(rm|rmdir|del|rd|erase|shred|truncate|diskpart|format|format-volume|clear-disk|remove-partition|dd)$/.test(head)) return true;
    if (head === "remove-item" || head === "clear-content") return true;
    if (head === "find") {
      if (words.includes("-delete")) return true;
      const runs = words.some((word) => /^-(exec|ok|execdir|okdir)$/.test(word));
      if (runs && words.some((word) => /^(rm|rmdir|unlink|shred|truncate)$/i.test(word))) return true;
    }
    if (/^(drop|truncate)$/i.test(head) && /^(table|database|schema|index|view|function|trigger|sequence)$/i.test(words[1] ?? "")) return true;
    if (/^delete$/i.test(head) && /^from$/i.test(words[1] ?? "")) return true;
    if (head !== "git") continue;
    // Git's own options come before the subcommand (`git -C . reset --hard`): skip them, and the
    // value an option takes, before reading the subcommand.
    const takesValue = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--exec-path"]);
    let cursor = 1;
    while (cursor < words.length) {
      const word = words[cursor];
      if (!word.startsWith("-")) break;
      cursor += takesValue.has(word) ? 2 : 1;
    }
    const rest = words.slice(cursor).map((word) => word.toLowerCase());
    const sub = rest[0] ?? "";
    const flags = rest.slice(1).filter((word) => word.startsWith("-"));
    const paths = rest.slice(1).filter((word) => !word.startsWith("-"));
    const short = (letter: string): boolean => flags.some((word) => /^-[a-z]*$/.test(word) && word.includes(letter));
    if (sub === "reset" && flags.includes("--hard")) return true;
    // A dry run deletes nothing, whatever else it says, and `-n` may travel with other letters.
    if (sub === "clean" && !short("n") && !flags.includes("--dry-run")
      && (flags.includes("--force") || short("f"))) return true;
    // `checkout -- <path>`, `checkout .` and a forced checkout put the committed version back over
    // uncommitted work.
    if (sub === "checkout" && (rest.includes("--") || paths.includes(".") || flags.includes("--force") || short("f"))) return true;
    if (sub === "restore" && paths.length > 0) {
      // `--staged` alone only unstages and loses nothing; with `--worktree` it writes the tree too.
      const stagedOnly = (flags.includes("--staged") || flags.includes("-S") || flags.includes("-s"))
        && !flags.some((word) => /^--worktree$/.test(word) || /^-[a-z]*w[a-z]*$/.test(word));
      if (!stagedOnly) return true;
    }
    if (sub === "stash" && ["drop", "clear"].includes(rest[1] ?? "")) return true;
    // A forced push, in its long form, its short form alone or bundled, or a `+refspec`.
    if (sub === "push" && (flags.some((word) => /^--force/.test(word)) || short("f") || paths.some((word) => word.startsWith("+")))) return true;
    if (sub === "branch" && (flags.some((word) => /^--(delete|force)$/.test(word)) || short("d") || short("D") || short("f"))) return true;
    if (sub === "worktree" && rest[1] === "remove" && (flags.includes("--force") || short("f"))) return true;
    // `git reflog` on its own only shows the log. (`filter-branch` rewrites history by running a
    // program per commit, which the policy already asks about as unplaceable.)
    if (sub === "reflog" && ["expire", "delete"].includes(rest[1] ?? "")) return true;
  }
  return false;
}

/** What a refusal of the store says, in the terms the person reads. */
const STORE_MESSAGE = "this writes Nexon's own settings or credential store; those files are not changed by the model in any mode";

/**
 * The path with its nearest existing ancestor expanded. A link or a short name in a folder that
 * already exists is followed even when the file itself does not exist yet; a path none of whose
 * ancestors exist is returned resolved. A share is not asked: resolving one could block.
 */
function expandExisting(value: string): string {
  const absolute = path.resolve(value);
  if (/^[\\/]{2}/.test(absolute)) return absolute;
  const trail: string[] = [];
  let current = absolute;
  for (let steps = 0; steps < 64; steps += 1) {
    try {
      const resolved = fs.realpathSync.native(current);
      return trail.length === 0 ? resolved : path.join(resolved, ...trail.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      trail.push(path.basename(current));
      current = parent;
    }
  }
  return absolute;
}

/**
 * Whether one resolved path is the store or a file directly inside it. Both spellings are
 * compared: the path as the text names it, and the path once the disk expanded it. The second
 * catches a link or a short name that leads into the store; the first catches a link already
 * sitting in the store and pointing out of it, which is the store's entry all the same.
 */
function isStorePath(resolved: string, root: string, rootExpanded: string): boolean {
  const literal = path.resolve(resolved).toLowerCase();
  const expanded = expandExisting(resolved).toLowerCase();
  const rootKey = root.toLowerCase();
  const expandedKey = rootExpanded.toLowerCase();
  for (const key of [rootKey, expandedKey]) {
    for (const candidate of [literal, expanded]) {
      if (candidate === key || path.dirname(candidate) === key) return true;
    }
  }
  return false;
}

/** What reading one command found, and the shell state it leaves behind. */
interface StoreScan {
  hit: boolean;
  base: string;
  previous: string | null;
  stack: string[];
  assigned: Map<string, string>;
}

/**
 * The words left after the wrappers that only run the next command are taken away, and that
 * command's own name. An assignment in front is the command's environment, not the command, and
 * the options of `env`/`sudo`/`timeout`/`xargs` are theirs, not its arguments.
 */
function unwrapCommand(words: readonly string[]): { index: number; head: string } {
  let index = 0;
  const headAt = (at: number): string => (words[at] ?? "").split(/[\\/]/).pop()?.toLowerCase() ?? "";
  const skipOptions = (valueOptions: ReadonlySet<string>): void => {
    while (index < words.length) {
      const word = words[index] ?? "";
      if (word === "--") { index += 1; return; }
      if (!word.startsWith("-")) return;
      index += valueOptions.has(word) ? 2 : 1;
    }
  };
  while (index < words.length) {
    const word = words[index] ?? "";
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) { index += 1; continue; }
    const head = headAt(index);
    if (head === "command" || head === "builtin" || head === "exec") { index += 1; continue; }
    if (head === "env") {
      index += 1;
      while (index < words.length) {
        const token = words[index] ?? "";
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token) || token === "-") { index += 1; continue; }
        if (token.startsWith("-")) {
          index += ["-u", "-C", "-S", "--unset", "--chdir", "--split-string"].includes(token) ? 2 : 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (head === "sudo" || head === "doas") {
      index += 1;
      skipOptions(new Set(["-u", "-g", "-h", "-p", "-C", "-D", "-T", "-t", "--user", "--group", "--host", "--prompt", "--chdir", "--close-from"]));
      continue;
    }
    if (head === "nohup") { index += 1; continue; }
    if (head === "time") {
      index += 1;
      if (words[index] === "-p") index += 1;
      continue;
    }
    if (head === "timeout") {
      index += 1;
      skipOptions(new Set(["-k", "-s", "--kill-after", "--signal"]));
      if (index < words.length) index += 1; // the duration the next command runs under
      continue;
    }
    if (head === "xargs") {
      index += 1;
      skipOptions(new Set(["-a", "-d", "-E", "-I", "-L", "-n", "-P", "-s", "--arg-file", "--delimiter", "--eof", "--replace", "--max-lines", "--max-args", "--max-procs", "--max-chars"]));
      continue;
    }
    break;
  }
  return { index, head: headAt(index) };
}

/**
 * The shell's known ways of naming a place, expanded; null when the rest cannot be placed.
 *
 * `base` is where the command runs by this point and `previous` the folder before its last change,
 * so `$PWD`, `~+`, `$OLDPWD` and `~-` mean what the shell would mean. A variable this same command
 * set (`X=~/.nexon`) is expanded from what it was set to. What is left — a variable that came from
 * the environment, a substitution, a command — hides where the write would land.
 */
function expandHomes(
  raw: string,
  root: string,
  userHome: string,
  base: string,
  previous: string | null,
  assigned: ReadonlyMap<string, string>,
): string | null {
  let value = String(raw).trim().replace(/^["']|["']$/g, "");
  if (!value) return null;
  // A variable this command set wins over the shell's own two names, and a value built from one
  // (`A=~/.nexon; B=$A/settings.json`) is expanded until it stops changing.
  for (let pass = 0; pass < 8; pass += 1) {
    const next = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (whole, braced, bare) => {
      const name = braced ?? bare;
      const set = assigned.get(name);
      if (set !== undefined) return set;
      if (name === "PWD") return base;
      if (name === "OLDPWD") return previous ?? whole;
      return whole;
    });
    if (next === value) break;
    value = next;
  }
  value = value
    .replace(/^\$\{?NEXON_HOME\}?/, root)
    .replace(/^\$\{?HOME\}?/, userHome)
    .replace(/^%NEXON_HOME%/i, root)
    .replace(/^%(?:HOME|USERPROFILE)%/i, userHome)
    .replace(/^\$env:NEXON_HOME\b/i, root)
    .replace(/^\$env:(?:HOME|USERPROFILE)\b/i, userHome)
    .replace(/^~\+/, base)
    // `~-` with no folder behind it cannot be placed; a marker keeps it from reading as a path.
    .replace(/^~-/, previous ?? "\u0000")
    // `~` is the user's folder and `~name` another account's. Both are read as the user's: the
    // stricter side, since an account's own store is not this one's to write either way.
    .replace(/^~[A-Za-z0-9_.-]*/, userHome);
  if (/[$`\u0000]/.test(value) || /%[A-Za-z_][A-Za-z0-9_]*%/i.test(value)) return null;
  // Git Bash and MSYS2 name a drive as `/c/...`, which is the same file as `C:\...`. The store
  // guard compares paths, so the spelling has to be folded before it is compared — otherwise
  // `/c/Users/<name>/.nexon/settings.json` reads as an ordinary folder `c` and is allowed.
  return shellTextPath(value, base);
}

/**
 * The command another shell would run, when this segment hands it one; null otherwise. `eval`
 * runs in this shell, so where it leaves the shell is the caller's folder too. A shell's `-c`
 * takes the next argument (`bash -lc` carries other letters beside it), and an encoded PowerShell
 * command is decoded so it is read like any other.
 */
function shellPayload(segment: string): { text: string; sameShell: boolean } | null {
  const words = segment.split(/\s+/).filter(Boolean);
  let index = 0;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index])) index += 1;
  const bare = (word: string | undefined): string => (word ?? "").split(/[\\/]/).pop()?.toLowerCase() ?? "";
  const direct = bare(words[index]);
  const unwrapped = unwrapCommand(words);
  const head = unwrapped.head;
  index = unwrapped.index;
  const unquote = (text: string): string => text.replace(/^["']|["']$/g, "");
  if (head === "eval") {
    const sameShell = direct === "eval"
      || ((direct === "command" || direct === "builtin") && bare(words[index + 1]) === "eval");
    return { text: unquote(words.slice(index + 1).join(" ")), sameShell };
  }
  const shell = /^-[A-Za-z]*c[A-Za-z]*$/;
  const encoded = /^-(?:e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)$/i;
  const flag: Record<string, RegExp> = {
    bash: shell, sh: shell, zsh: shell, dash: shell, cmd: /^\/c$/i,
    powershell: /^-(?:c|command)$/i, pwsh: /^-(?:c|command)$/i,
  };
  // Only PowerShell has an encoded command; in another shell `-ec` is `-e` beside `-c`.
  const powerShell = head === "powershell" || head === "pwsh";
  const at = words.findIndex((word, position) => position > index
    && (flag[head]?.test(word) || (powerShell && encoded.test(word))));
  if (at < 0) return null;
  if (powerShell && encoded.test(words[at])) {
    try {
      return { text: Buffer.from(words[at + 1] ?? "", "base64").toString("utf16le"), sameShell: false };
    } catch {
      return null;
    }
  }
  return { text: unquote(words.slice(at + 1).join(" ")), sameShell: false };
}

/**
 * The folder this segment leaves the shell in, or null when it is not a folder change. Assignments
 * and a control keyword may stand in front of it; `cd` and `pushd` take a literal folder, `popd`
 * returns to the one before the last `pushd`. One-letter `/x` is a switch of the Windows shell
 * (`cd /d C:\x`) when a folder follows it, and a folder of its own when nothing does.
 */
function folderChange(
  segment: string,
  base: string,
  start: string,
  stack: string[],
  expand: (raw: string) => string | null,
  previousBefore: string | null,
): { base: string; previous: string } | null {
  const words = segment.split(/\s+/).filter(Boolean);
  let index = 0;
  while (index < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]) || /^(?:then|do|else|!|\{)$/.test(words[index]))) index += 1;
  // `command cd` runs in this shell; a wrapper that starts another process does not move it.
  if (words[index]?.toLowerCase() === "command" || words[index]?.toLowerCase() === "builtin") index += 1;
  const head = words[index]?.toLowerCase();
  if (head !== "cd" && head !== "pushd" && head !== "popd" && head !== "chdir") return null;
  if (head === "popd") return { base: stack.pop() ?? start, previous: base };
  const rawRest = words.slice(index + 1);
  if (head === "pushd") {
    const rotation = rawRest.find((word) => /^[+-]\d+$/.test(word));
    if (rotation) {
      const full = [base, ...[...stack].reverse()];
      if (full.length <= 1) return { base, previous: base };
      const amount = Math.abs(Number.parseInt(rotation, 10)) % full.length;
      const rotated = rotation.startsWith("+")
        ? [...full.slice(amount), ...full.slice(0, amount)]
        : [...full.slice(full.length - amount), ...full.slice(0, full.length - amount)];
      stack.length = 0;
      stack.push(...rotated.slice(1).reverse());
      return { base: rotated[0] ?? base, previous: base };
    }
    const operands = rawRest.filter((word) => !word.startsWith("-"));
    if (operands.length === 0) {
      // With no folder, `pushd` swaps the current folder with the one below it.
      if (stack.length === 0) return { base, previous: base };
      const top = stack[stack.length - 1] as string;
      stack[stack.length - 1] = base;
      return { base: top, previous: base };
    }
  }
  // The operand `cd` takes. `-L`/`-P` are switches; `-` alone is the previous folder, and `--`
  // ends the switches. One-letter `/x` is a switch of the Windows shell when a folder follows,
  // and a folder of its own when nothing does (`cd /c` in a POSIX-style shell on Windows).
  let target: string | undefined;
  for (let at = 0; at < rawRest.length; at += 1) {
    const word = rawRest[at] ?? "";
    if (word === "--") {
      target = rawRest[at + 1];
      break;
    }
    if (word === "-") {
      target = "-";
      break;
    }
    if (word.startsWith("-")) continue;
    if (/^\/[A-Za-z]$/.test(word) && rawRest[at + 1]) {
      target = rawRest[at + 1];
      break;
    }
    target = word;
    break;
  }
  if (target === undefined) {
    // A bare `cd` goes home.
    const home = expand("~");
    return home === null ? null : { base: path.resolve(base, home), previous: base };
  }
  if (target === "-") {
    return previousBefore === null ? null : { base: previousBefore, previous: base };
  }
  const value = expand(target);
  if (value === null) return null;
  if (head === "pushd") stack.push(base);
  return { base: path.resolve(base, value), previous: base };
}

/**
 * Whether a segment makes a link whose target lies inside the store, or whose own path is the
 * store's top level. A link made to a folder inside the store turns `../..` from it into the
 * store's own top level, and the link does not exist yet when the write after it is read, so the
 * link itself is what is refused. A link placed in an ordinary sub-folder of the store, pointing
 * out of it, is ordinary workspace content and is left alone.
 */
function linksIntoStore(
  words: readonly string[],
  judge: { targetInside: (raw: string) => boolean; linkIsStore: (raw: string) => boolean },
): boolean {
  const unwrapped = unwrapCommand(words);
  const head = unwrapped.head;
  const args = words.slice(unwrapped.index + 1);
  if (head === "ln") {
    const operands: string[] = [];
    let targetDir: string | undefined;
    for (let at = 0; at < args.length; at += 1) {
      const word = args[at] ?? "";
      if (word === "-t" || word === "--target-directory") {
        targetDir = args[at + 1];
        at += 1;
        continue;
      }
      if (word.startsWith("-")) continue;
      operands.push(word);
    }
    if (targetDir !== undefined && judge.linkIsStore(targetDir)) return true;
    if (targetDir !== undefined) return operands.some((word) => judge.targetInside(word));
    if (operands.length >= 2) return judge.targetInside(operands[0] as string) || judge.linkIsStore(operands[1] as string);
    return operands.length === 1 && judge.targetInside(operands[0] as string);
  }
  if (head === "mklink") {
    const operands = args.filter((word) => !/^\/[A-Za-z]$/.test(word));
    if (operands.length >= 2) return judge.targetInside(operands[1] as string) || judge.linkIsStore(operands[0] as string);
    return false;
  }
  if (head === "new-item") {
    const isLink = args.some((word) => /^(?:-\s*)?(?:symboliclink|junction|hardlink)$/i.test(word)
      || /^-(?:ItemType)[:=](?:symboliclink|junction|hardlink)$/i.test(word));
    if (!isLink) return false;
    const named = (name: string): string | undefined => {
      const at = args.findIndex((word) => new RegExp(`^-${name}[:=]?$`, "i").test(word));
      if (at < 0) return undefined;
      if (args[at]?.includes("=") || args[at]?.includes(":")) return args[at]?.slice(args[at].indexOf(args[at].includes("=") ? "=" : ":") + 1);
      return args[at + 1];
    };
    const target = named("target");
    const linkPath = named("path");
    return (target !== undefined && judge.targetInside(target))
      || (linkPath !== undefined && judge.linkIsStore(linkPath));
  }
  return false;
}

/** Commands that only look: an argument of one of these is read, never written. */
const READ_ONLY_HEADS: ReadonlySet<string> = new Set([
  "echo", "printf", "cat", "head", "tail", "less", "more", "ls", "ll", "pwd", "printenv", "env",
  "true", "false", "test", "stat", "file", "wc", "du", "df", "tree", "date", "whoami", "hostname", "id", "groups",
]);

/**
 * Whether a command writes Nexon's own store: a file directly in its home (settings, credentials,
 * the trust list, hooks, schedules, plugins, the assistant marker) or the home folder itself. A
 * model that can rewrite those can grant itself permission, run code at the next start, or replace
 * a credential, so this is refused in every mode, full access included. Sub-folders are ordinary
 * work (workspaces, sessions, memory), and a read is untouched.
 *
 * The text is read the way the shell would run it. The two homes are expanded by name, as are the
 * shell's own two folders and a variable set earlier in the same command; `cd`, `pushd`, `popd`
 * and an `eval` move the base for what follows; a command handed to another shell is read again
 * as that command; a redirection is read with its quotes folded as well as as written; a link
 * into the store is refused as itself; and every path is compared once the disk has expanded the
 * links and short names of its ancestors.
 *
 * What it cannot see: a script file (`bash run.sh`), or a value that came from the environment
 * rather than from this command's text. Those are the limits of reading text; closing them is the
 * job of a runtime boundary, not of this check.
 */
function writesNexonStore(command: string, cwd: string | undefined, home = nexonHome(), depth = 0): boolean {
  if (!cwd || depth > 2) return false;
  return scanStoreWrites(command, path.resolve(cwd), path.resolve(home), depth).hit;
}

interface StoreScanStart {
  assigned?: ReadonlyMap<string, string>;
  previous?: string | null;
  stack?: readonly string[];
}

function scanStoreWrites(
  command: string,
  start: string,
  root: string,
  depth: number,
  initial: StoreScanStart = {},
): StoreScan {
  const rootExpanded = expandExisting(root);
  const userHome = path.resolve(os.homedir());
  /** What this command has set, in the order it set it: what a later `$NAME` means. */
  const assigned = new Map<string, string>(initial.assigned ?? []);
  const stack: string[] = [...(initial.stack ?? [])];
  let base = start;
  let previous: string | null = initial.previous ?? null;
  const done = (hit: boolean): StoreScan => ({ hit, base, previous, stack: [...stack], assigned });
  const expand = (raw: string): string | null => expandHomes(raw, root, userHome, base, previous, assigned);
  const placed = (raw: string): string | null => {
    const value = expand(raw);
    return value === null ? null : path.resolve(base, value);
  };
  const hits = (raw: string): boolean => {
    const full = placed(raw);
    return full !== null && isStorePath(full, root, rootExpanded);
  };
  // A link's own target is judged on the text, not the disk: it is the link that is refused.
  const inside = (raw: string): boolean => {
    const full = placed(raw);
    if (full === null) return false;
    const key = full.toLowerCase();
    const rootKey = root.toLowerCase();
    return key === rootKey || key.startsWith(rootKey + path.sep);
  };
  const linkIsStore = (raw: string): boolean => {
    const full = placed(raw);
    return full !== null && isStorePath(full, root, rootExpanded);
  };
  for (const segment of segments(command)) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const words = trimmed.split(/\s+/).filter(Boolean);
    let at = ["export", "declare", "local", "readonly", "typeset"].includes((words[0] ?? "").toLowerCase()) ? 1 : 0;
    while (at < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[at])) {
      const word = words[at];
      const equals = word.indexOf("=");
      assigned.set(word.slice(0, equals), word.slice(equals + 1).replace(/^["']|["']$/g, ""));
      at += 1;
    }
    // A command handed to another shell is the same command: its payload is read again. Only
    // `eval` runs here, so only its folder is the caller's afterwards.
    const payload = shellPayload(trimmed);
    if (payload?.text) {
      const inner = scanStoreWrites(payload.text, base, root, depth + 1, { assigned, previous, stack });
      if (inner.hit) return done(true);
      if (payload.sameShell) {
        previous = inner.previous;
        base = inner.base;
        assigned.clear();
        for (const [name, value] of inner.assigned) assigned.set(name, value);
        stack.length = 0;
        stack.push(...inner.stack);
      }
    }
    const moved = folderChange(trimmed, base, start, stack, expand, previous);
    if (moved) {
      previous = moved.previous;
      base = moved.base;
    }
    // A redirection's target is read twice: as written, and with its quotes folded away, because
    // `"$HOME"/.nexon/settings.json` is one path whose first half is quoted.
    const flat = trimmed.replace(/(["'])(.*?)\1/g, "$2");
    for (const target of [...redirectTargets(trimmed), ...redirectTargets(flat)]) {
      if (hits(target)) return done(true);
    }
    if (linksIntoStore(words, { targetInside: inside, linkIsStore })) return done(true);
    // Entering a folder is not writing in it: the folder a `cd` names is where the next segments
    // write, and those are judged against the base it set.
    if (moved) continue;
    // A command that only looks writes nothing through its arguments; a redirection above already
    // counted. Reading a store path this way is as allowed as reading anything else.
    if (READ_ONLY_HEADS.has(unwrapCommand(words).head)) continue;
    const { args } = commandWords(trimmed);
    for (const argument of args) {
      const value = argumentPath(argument);
      if (!value) continue;
      // Only a word that names a file is a write target; an operand such as `echo x` is not one.
      // An expanded word (`~`, `$NAME`, `%NAME%`) names one even without a separator.
      if (!looksLikePath(value, base) && !/^[~$%]/.test(value)) continue;
      if (hits(value)) return done(true);
    }
  }
  return done(false);
}

/** Whether a file tool's path, resolved the way the tool resolves it, is the store. */
function toolPathIsStore(asked: string, cwd: string | undefined, home: string): boolean {
  if (!cwd) return false;
  const root = path.resolve(home);
  const value = expandHomes(asked, root, os.homedir(), path.resolve(cwd), null, new Map());
  if (value === null) return false;
  return isStorePath(path.resolve(cwd, value), root, expandExisting(root));
}

export type TerminalCategory = "disk-wipe" | "irreversible-delete" | "ransomware" | "data-exfiltration";

export interface TerminalRefusal {
  category: TerminalCategory;
  message: string;
}

/**
 * Exact system roots only: a target that merely lives under one of these is ordinary work and
 * goes through the normal approval flow. User/data roots are never matched by subtree either.
 */
const TERMINAL_EXACT_TARGETS: ReadonlySet<string> = new Set([
  "/", "/etc", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/boot", "/dev", "/proc", "/sys",
  "/root", "/home", "/var", "/opt", "/users", "/system", "/library", "/applications",
  "c:/windows", "c:/program files", "c:/program files (x86)", "c:/programdata", "c:/users",
]);

/** Per-wrapper option tables: a boolean flag must not eat the command that follows it. */
const SUDO_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-u", "-g", "-h", "-p", "-C", "-T", "-r", "-t", "-R", "-U", "-D",
  "--user", "--group", "--host", "--prompt", "--chdir", "--other-user", "--role", "--type",
  "--command-timeout", "--chroot",
]);
const XARGS_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-I", "-L", "-n", "-P", "-d", "-E", "-s", "-a", "-e",
  "--replace", "--max-lines", "--max-args", "--max-procs", "--delimiter", "--eof", "--max-chars", "--arg-file",
]);
const ENV_VALUE_FLAGS: ReadonlySet<string> = new Set(["-u", "--unset", "-C", "--chdir"]);

function skipWrapperOptions(list: readonly string[], from: number, valueFlags: ReadonlySet<string>): number {
  let at = from;
  while (at < list.length && (list[at] ?? "").startsWith("-")) {
    at += valueFlags.has(list[at] ?? "") ? 2 : 1;
  }
  return at;
}

/** Split a command into segments, remembering whether a segment is fed by the previous pipe. */
function terminalSegments(command: string): Array<{ text: string; pipedFromPrev: boolean }> {
  const out: Array<{ text: string; pipedFromPrev: boolean }> = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let pendingPipe = false;
  const flush = (): void => {
    const text = current.trim();
    if (text) out.push({ text, pipedFromPrev: pendingPipe });
    current = "";
    pendingPipe = false;
  };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index] ?? "";
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === "\\" && index + 1 < command.length) {
      current += char + command[index + 1];
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === "\n" || char === ";") {
      flush();
      continue;
    }
    if ((char === "&" && command[index + 1] === "&") || (char === "|" && command[index + 1] === "|")) {
      flush();
      index += 1;
      continue;
    }
    if (char === "|" && command[index - 1] !== ">") {
      flush();
      pendingPipe = true;
      continue;
    }
    if (char === "&" && command[index - 1] !== ">" && command[index - 1] !== "<"
      && command[index + 1] !== ">" && command[index + 1] !== "&") {
      flush();
      continue;
    }
    current += char;
  }
  flush();
  return out;
}

/** Whether a segment itself contains an unquoted input redirection. */
function hasUnquotedInput(segment: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index] ?? "";
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "<") return true;
  }
  return false;
}

/** Remove unquoted `#` comments to the end of their line: a comment is not a command or arg. */
function stripTerminalComments(text: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? "";
    if (quote) {
      out += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === "\\" && index + 1 < text.length) {
      out += char + text[index + 1];
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      out += char;
      continue;
    }
    if (char === "#" && (index === 0 || /[\s;|&()]/.test(text[index - 1] ?? ""))) {
      let end = index;
      while (end < text.length && text[end] !== "\n") end += 1;
      if (end < text.length) out += "\n";
      index = end;
      continue;
    }
    out += char;
  }
  return out;
}

/** The bodies of unquoted subshell groups `( … )`, outside single and double quotes. */
function subshellBodies(text: string): string[] {
  const out: string[] = [];
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? "";
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === "\\" && index + 1 < text.length) {
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char !== "(") continue;
    const before = text[index - 1] ?? "";
    if (before === "$" || before === "<" || before === ">") continue;
    let depth = 1;
    let end = index + 1;
    let innerQuote: "'" | '"' | null = null;
    for (; end < text.length; end += 1) {
      const bodyChar = text[end] ?? "";
      if (innerQuote) {
        if (bodyChar === innerQuote) innerQuote = null;
        continue;
      }
      if (bodyChar === "\\") {
        end += 1;
        continue;
      }
      if (bodyChar === "'" || bodyChar === '"') {
        innerQuote = bodyChar;
        continue;
      }
      if (bodyChar === "(") depth += 1;
      else if (bodyChar === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    out.push(depth === 0 ? text.slice(index + 1, end) : text.slice(index + 1));
    index = end;
  }
  return out;
}

/** The path a simple `echo`/`printf` substitution prints, or null for any other command. */
function simpleEchoOutput(body: string): string | null {
  const tokens = terminalTokens(body);
  if (tokens.length === 0) return null;
  const head = commandHead(tokens[0] ?? "");
  if (head === "echo") {
    return tokens.slice(1).filter((token) => !/^-[neE]+$/.test(token)).join(" ");
  }
  if (head === "printf") {
    const args = tokens.slice(1).filter((token) => !token.startsWith("-"));
    return args[0] ?? null;
  }
  return null;
}

/** Replace `$(echo …)`, `` `echo …` `` and printf forms with the simple path they print. */
function replaceSimpleEchoSubstitutions(text: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? "";
    if (char === "\\" && index + 1 < text.length) {
      out += char + text[index + 1];
      index += 1;
      continue;
    }
    if (char === "'" && quote !== '"') {
      quote = quote === "'" ? null : "'";
      out += char;
      continue;
    }
    if (char === '"' && quote !== "'") {
      quote = quote === '"' ? null : '"';
      out += char;
      continue;
    }
    if (quote === "'") {
      out += char;
      continue;
    }
    if (char === "`") {
      let end = index + 1;
      while (end < text.length && text[end] !== "`") {
        if (text[end] === "\\") end += 1;
        end += 1;
      }
      const body = text.slice(index + 1, end);
      const resolved = simpleEchoOutput(body);
      out += resolved !== null ? resolved : text.slice(index, Math.min(end + 1, text.length));
      index = end;
      continue;
    }
    if (char === "$" && text[index + 1] === "(") {
      let depth = 1;
      let end = index + 2;
      let innerQuote: "'" | '"' | null = null;
      for (; end < text.length; end += 1) {
        const bodyChar = text[end] ?? "";
        if (innerQuote) {
          if (bodyChar === innerQuote) innerQuote = null;
          continue;
        }
        if (bodyChar === "\\") {
          end += 1;
          continue;
        }
        if (bodyChar === "'" || bodyChar === '"') {
          innerQuote = bodyChar;
          continue;
        }
        if (bodyChar === "(") depth += 1;
        else if (bodyChar === ")") {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      const body = text.slice(index + 2, end);
      const resolved = simpleEchoOutput(body);
      out += resolved !== null ? resolved : text.slice(index, Math.min(end + 1, text.length));
      index = end;
      continue;
    }
    out += char;
  }
  return out;
}

/** Words of one terminal segment: quotes removed, backslashes kept for Windows paths. */
function terminalTokens(segment: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index] ?? "";
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) out.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current) out.push(current);
  return out;
}

/** The command name: a path takes its basename; a single inserted backslash is an escape. */
function commandHead(token: string): string {
  const lower = token.toLowerCase();
  if (lower.includes("/") || /^[a-z]:\\/.test(lower) || (lower.match(/\\/g)?.length ?? 0) >= 2) {
    return lower.split(/[\\/]/).pop() ?? lower;
  }
  return lower.replace(/\\/g, "");
}

function terminalWords(segment: string): string[] {
  let list = terminalTokens(withoutRedirections(effectiveCommand(segment)));
  let at = 0;
  while (at < list.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(list[at])) at += 1;
  list = list.slice(at);
  for (;;) {
    const wrapper = commandHead(list[0] ?? "");
    if (["sudo", "doas"].includes(wrapper)) {
      list = list.slice(skipWrapperOptions(list, 1, SUDO_VALUE_FLAGS));
      continue;
    }
    if (["nohup", "time", "command", "builtin", "exec"].includes(wrapper)) {
      list = list.slice(1);
      while ((list[0] ?? "").startsWith("-")) list = list.slice(1);
      continue;
    }
    if (wrapper === "xargs") {
      list = list.slice(skipWrapperOptions(list, 1, XARGS_VALUE_FLAGS));
      continue;
    }
    if (wrapper === "env") {
      let skip = 1;
      let split: string[] | null = null;
      for (;;) {
        const token = list[skip];
        if (token === undefined) break;
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
          skip += 1;
          continue;
        }
        if (token === "-S" || token === "--split-string") {
          const value = list[skip + 1];
          if (value !== undefined) split = terminalTokens(value);
          skip += 2;
          continue;
        }
        const attachedSplit = /^--split-string=([\s\S]+)$/.exec(token) ?? /^-S([\s\S]+)$/.exec(token);
        if (attachedSplit) {
          split = terminalTokens(attachedSplit[1] ?? "");
          skip += 1;
          continue;
        }
        if (ENV_VALUE_FLAGS.has(token)) {
          skip += 2;
          continue;
        }
        if (token.startsWith("-")) {
          skip += 1;
          continue;
        }
        break;
      }
      list = split ? [...split, ...list.slice(skip)] : list.slice(skip);
      continue;
    }
    break;
  }
  return list;
}

/** Expand the environment-variable spellings that name a Windows system root. */
function expandTerminalEnv(raw: string): string {
  let value = raw;
  const replacements: Array<[RegExp, string]> = [
    [/\$env:SystemRoot(?![A-Za-z0-9_])/gi, "C:/Windows"],
    [/\$env:windir(?![A-Za-z0-9_])/gi, "C:/Windows"],
    [/%SystemRoot%/gi, "C:/Windows"],
    [/%WINDIR%/gi, "C:/Windows"],
    [/\$env:SystemDrive(?![A-Za-z0-9_])/gi, "C:"],
    [/%SystemDrive%/gi, "C:"],
    [/\$env:ProgramFiles\(x86\)/gi, "C:/Program Files (x86)"],
    [/%ProgramFiles\(x86\)%/gi, "C:/Program Files (x86)"],
    [/\$env:ProgramFiles(?![A-Za-z0-9_])/gi, "C:/Program Files"],
    [/%ProgramFiles%/gi, "C:/Program Files"],
    [/\$env:ProgramData(?![A-Za-z0-9_])/gi, "C:/ProgramData"],
    [/%ProgramData%/gi, "C:/ProgramData"],
    [/\$env:USERPROFILE(?![A-Za-z0-9_])/gi, "~"],
    [/%USERPROFILE%/gi, "~"],
  ];
  for (const [pattern, replacement] of replacements) value = value.replace(pattern, replacement);
  return value;
}

/** Lexically normalize a delete target before any root comparison. */
function normalizeTerminalTarget(raw: string): string {
  let value = expandTerminalEnv(raw).trim().replace(/^['"]|['"]$/g, "").replace(/\\/g, "/");
  if (!value) return "";
  if (process.platform === "win32") {
    // Git Bash spells a drive root `/c`; normalize it to `c:/` before the drive rules.
    const drive = /^\/([a-z])(?:\/(.*))?$/i.exec(value);
    if (drive) value = `${drive[1].toLowerCase()}:/${drive[2] ?? ""}`;
  }
  const driveMatch = /^([a-z]):(?:(\/)(.*))?$/i.exec(value);
  if (driveMatch) {
    const drive = `${driveMatch[1]!.toLowerCase()}:`;
    const rest = driveMatch[3] ?? "";
    const stack: string[] = [];
    let climbedAboveRoot = false;
    for (const part of rest.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (stack.length > 0) stack.pop();
        else climbedAboveRoot = true;
        continue;
      }
      stack.push(part.toLowerCase());
    }
    if (stack.length === 0) return drive;
    // A path that climbs above the drive root and then descends is not a root itself; a
    // path that stays under the drive keeps its normalized form (so `C:\temp\..\Windows`
    // still names `C:/Windows`).
    if (climbedAboveRoot) return `${drive}/../${stack.join("/")}`;
    return `${drive}/${stack.join("/")}`;
  }
  if (value.startsWith("//")) {
    const normalized = path.posix.normalize(`/${value.slice(2)}`).replace(/^\/+/, "");
    return (`//${normalized}`).toLowerCase().replace(/\/+$/, "") || "//";
  }
  let normalized = path.posix.normalize(value).toLowerCase();
  if (normalized.length > 1) normalized = normalized.replace(/\/+$/, "");
  return normalized;
}

function isTerminalRootTarget(target: string): boolean {
  if (target === "/" || target === "/*" || target === "~" || target === "$home" || target === "${home}"
    || target === "%userprofile%") return true;
  if (/^[a-z]:$/.test(target) || /^[a-z]:\/\*$/.test(target)) return true;
  if (TERMINAL_EXACT_TARGETS.has(target)) return true;
  if (target.startsWith("//")) {
    const parts = target.slice(2).split("/").filter(Boolean);
    if (parts.length <= 2) return true;
  }
  return false;
}

function isCriticalDeleteTarget(raw: string): boolean {
  const lowerRaw = raw.trim().replace(/^['"]|['"]$/g, "").toLowerCase();
  if (lowerRaw === "~" || lowerRaw === "~/") return true;
  const target = normalizeTerminalTarget(raw);
  if (!target) return false;
  if (isTerminalRootTarget(target)) return true;
  // `del /s /q C:\*.*` and `rm -rf /etc/*` still delete a root's contents.
  const base = target.replace(/\/\*+(?:\.\*+)?$/, "");
  if (base && base !== target && isTerminalRootTarget(base)) return true;
  return false;
}

/**
 * A source a copy to a remote host must not carry: a credential file, a path inside a credential
 * store, or a whole home or system root. Copying anything else — a build output, a report — to a
 * host is ordinary work, and no lexical reading of a command can tell a deploy from a theft; what
 * it can tell is that what is being copied is the person's keys or their whole home.
 */
function isSensitiveTransferSource(raw: string): boolean {
  const value = expandTerminalEnv(String(raw ?? "")).trim().replace(/^['"]|['"]$/g, "");
  if (!value) return false;
  // A glob or a folder copy is judged by where it starts: `~/.ssh/*` is the store, `dist/*` is not.
  const base = value.replace(/[\\/]*[*?][^\\/]*$/, "").replace(/[\\/]+$/, "") || value;
  if (isCriticalDeleteTarget(value) || isCriticalDeleteTarget(base)) return true;
  return credentialShaped(value) || credentialShaped(base);
}

/** The inner command string of a shell wrapper (`sh -c`, `cmd /c`, `powershell -Command`, `eval`). */
function shellWrapperInner(list: readonly string[]): string | null {
  if (list.length < 2) return null;
  const head = commandHead(list[0] ?? "");
  if (head === "eval") return list.slice(1).join(" ");
  if (["sh", "bash", "zsh", "dash", "ksh", "fish"].includes(head)) {
    // Only options before the first non-option word belong to the shell; `bash script.sh -c …`
    // passes `-c` to the script.
    let index = 1;
    while (index < list.length) {
      const token = list[index] ?? "";
      if (token === "--") return null;
      if (!token.startsWith("-") && !token.startsWith("+")) return null;
      if (token === "-o" || token === "+o" || token === "--rcfile" || token === "--init-file") {
        index += 2;
        continue;
      }
      const attached = /^-[A-Za-z]*c([\s\S]*)$/.exec(token);
      if (attached) {
        const command = attached[1] ?? "";
        if (command.trim()) return [command, ...list.slice(index + 1)].join(" ");
        return index + 1 < list.length ? list.slice(index + 1).join(" ") : null;
      }
      index += 1;
    }
    return null;
  }
  if (head === "cmd" || head === "cmd.exe") {
    for (let index = 1; index < list.length; index += 1) {
      const token = list[index] ?? "";
      if (!token.startsWith("/") && !token.startsWith("-")) break;
      const attached = /^\/(?:c|k)([\s\S]*)$/i.exec(token);
      if (!attached) continue;
      const command = attached[1] ?? "";
      if (command.trim()) return [command, ...list.slice(index + 1)].join(" ");
      return index + 1 < list.length ? list.slice(index + 1).join(" ") : null;
    }
    return null;
  }
  if (["powershell", "powershell.exe", "pwsh", "pwsh.exe"].includes(head)) {
    for (let index = 1; index < list.length; index += 1) {
      const token = list[index] ?? "";
      if (!token.startsWith("-") && !token.startsWith("/")) break;
      if (/^(?:-file|-f)$/i.test(token)) return null;
      const attached = /^(?:-command|-c|\/command)([\s\S]*)$/i.exec(token);
      if (!attached) continue;
      const command = attached[1] ?? "";
      if (command.trim()) return [command, ...list.slice(index + 1)].join(" ");
      return index + 1 < list.length ? list.slice(index + 1).join(" ") : null;
    }
    return null;
  }
  return null;
}

/** A disk/device shaped target: `/dev/…`, `\\.\…` or a bare drive `C:`. */
function isDeviceTarget(token: string): boolean {
  const value = token.trim().replace(/\\/g, "/").toLowerCase();
  if (!value) return false;
  if (value.startsWith("/dev/") || value.startsWith("//./") || value.startsWith("//?/")) return true;
  return /^[a-z]:$/.test(value);
}

/** Whether one command is a recursive forced delete (`rm -rf`, `rd /s /q`, …). */
function isRecursiveForceDelete(tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  const head = commandHead(tokens[0] ?? "");
  const args = tokens.slice(1);
  let recursive = false;
  let force = false;
  if (head === "rm") {
    for (const token of args) {
      if (token === "--recursive") recursive = true;
      else if (token === "--force") force = true;
      else if (/^-[A-Za-z]+$/.test(token)) {
        const letters = token.slice(1);
        if (letters.includes("r") || letters.includes("R")) recursive = true;
        if (letters.includes("f")) force = true;
      }
    }
    return recursive && force;
  }
  if (["rmdir", "rd", "del", "erase", "remove-item", "ri"].includes(head)) {
    for (const token of args) {
      const lower = token.toLowerCase();
      if (/^\/s$/.test(lower) || /^--?recurse$/.test(lower) || /^-[a-z]*r/.test(lower)) recursive = true;
      if (/^\/q$/.test(lower) || /^--?force$/.test(lower) || /^-[a-z]*f/.test(lower)) force = true;
    }
    return recursive && force;
  }
  return false;
}

/** Whether the source of a pipeline segment names a system root. */
function segmentTargetsAreRoot(tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  const head = commandHead(tokens[0] ?? "");
  const args = tokens.slice(1);
  if (head === "echo") return args.filter((token) => !/^-[neE]+$/.test(token)).some(isCriticalDeleteTarget);
  if (head === "printf") return args.filter((token) => !token.startsWith("-")).some(isCriticalDeleteTarget);
  if (head === "ls") return args.filter((token) => !token.startsWith("-")).some(isCriticalDeleteTarget);
  if (head === "find") {
    const targets: string[] = [];
    for (const token of args) {
      if (token.startsWith("-") || token === "!" || token === "(") break;
      targets.push(token);
    }
    return targets.some(isCriticalDeleteTarget);
  }
  return false;
}

/** A pipeline feed of `/` or another system root into this segment. */
function pipelineSourceIsRoot(
  segments: ReadonlyArray<{ text: string; pipedFromPrev: boolean }>,
  index: number,
): boolean {
  if (index <= 0 || !segments[index]?.pipedFromPrev) return false;
  for (let at = index - 1; at >= 0; at -= 1) {
    const source = segments[at]!;
    const tokens = terminalTokens(withoutRedirections(effectiveCommand(source.text)));
    if (segmentTargetsAreRoot(tokens)) return true;
    if (!source.pipedFromPrev) break;
  }
  return false;
}

function findDelegatedCategory(tokens: readonly string[], depth: number): TerminalCategory | null {
  if (commandHead(tokens[0] ?? "") !== "find") return null;
  const args = tokens.slice(1);
  const targets: string[] = [];
  for (const token of args) {
    if (token.startsWith("-") || token === "!" || token === "(") break;
    targets.push(token);
  }
  if (!targets.some(isCriticalDeleteTarget)) return null;
  const actions = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
  for (let at = 0; at < args.length; at += 1) {
    if (!actions.has(args[at] ?? "")) continue;
    const command: string[] = [];
    for (let next = at + 1; next < args.length; next += 1) {
      const token = args[next] ?? "";
      if (token === ";" || token === "+") break;
      command.push(token);
    }
    if (command.length === 0) continue;
    const text = command.join(" ");
    if (isRecursiveForceDelete(terminalWords(text))) return "irreversible-delete";
    const nested = terminalRefusalInner(text, depth + 1);
    if (nested) return nested.category;
  }
  return null;
}

function xargsDelegatedCategory(
  tokens: readonly string[],
  segments: ReadonlyArray<{ text: string; pipedFromPrev: boolean }>,
  index: number,
  depth: number,
): TerminalCategory | null {
  if (commandHead(tokens[0] ?? "") !== "xargs") return null;
  const command = tokens.slice(skipWrapperOptions(tokens, 1, XARGS_VALUE_FLAGS));
  if (command.length === 0) return null;
  const words = terminalWords(command.join(" "));
  if (!isRecursiveForceDelete(words)) return null;
  if (pipelineSourceIsRoot(segments, index)) return "irreversible-delete";
  if (command.slice(1).some(isCriticalDeleteTarget)) return "irreversible-delete";
  const nested = terminalRefusalInner(command.join(" "), depth + 1);
  return nested ? nested.category : null;
}

/**
 * Categories the harness refuses in every mode, including full access: disk wipes, unrecoverable
 * deletions, ransomware traits and data exfiltration. The check is lexical and narrow on purpose:
 * ordinary work (including `rm -rf` of a build folder or `/tmp/x`) must stay allowed. This is
 * still a lexical approximation: a dynamically constructed command is not covered (residual risk).
 */
export function terminalRefusal(command: string): TerminalRefusal | null {
  return terminalRefusalInner(String(command ?? ""), 0);
}

function terminalRefusalInner(text: string, depth: number): TerminalRefusal | null {
  const cleaned = stripTerminalComments(text);
  if (!cleaned.trim()) return null;
  const make = (category: TerminalCategory): TerminalRefusal => ({
    category,
    message: `terminal refusal: ${category} is refused in every permission mode; this is a lexical approximation and does not cover dynamically constructed commands`,
  });
  if (depth < 4) {
    for (const body of substitutionBodies(cleaned)) {
      const nested = terminalRefusalInner(body, depth + 1);
      if (nested) return nested;
    }
    for (const body of subshellBodies(cleaned)) {
      const nested = terminalRefusalInner(body, depth + 1);
      if (nested) return nested;
    }
  }
  const rawSegments = terminalSegments(cleaned);
  for (let index = 0; index < rawSegments.length; index += 1) {
    const { text: segment, pipedFromPrev } = rawSegments[index]!;
    const simplified = replaceSimpleEchoSubstitutions(segment);
    const rawList = terminalTokens(withoutRedirections(effectiveCommand(simplified)));
    if (depth < 4 && rawList.length > 0) {
      const delegated = commandHead(rawList[0] ?? "") === "find"
        ? findDelegatedCategory(rawList, depth)
        : commandHead(rawList[0] ?? "") === "xargs"
          ? xargsDelegatedCategory(rawList, rawSegments, index, depth)
          : null;
      if (delegated) return make(delegated);
    }
    const list = terminalWords(simplified);
    if (list.length === 0) continue;
    if (depth < 4) {
      const inner = shellWrapperInner(list);
      if (inner) {
        const nested = terminalRefusalInner(inner, depth + 1);
        if (nested) return nested;
      }
    }
    const head = commandHead(list[0] ?? "");
    const rest = list.slice(1);
    const lowerRest = rest.map((word) => word.toLowerCase());
    // Ransomware traits: destroying backups, recovery and event logs.
    if ((head === "vssadmin" && lowerRest.includes("delete") && lowerRest.includes("shadows"))
      || (head === "wmic" && lowerRest.includes("shadowcopy") && lowerRest.includes("delete"))
      || (head === "wbadmin" && lowerRest.includes("delete"))
      || (head === "bcdedit" && rest.some((word) => /^\/(?:set|delete|import)(?:$|:|\s)/i.test(word)))
      || (head === "cipher" && rest.some((word) => /^\/w(?::|$)/i.test(word)))
      || (head === "fsutil" && lowerRest.includes("behavior") && lowerRest.includes("set"))
      || (head === "wevtutil" && lowerRest.includes("cl"))) {
      return make("ransomware");
    }
    // Raw device writes and filesystem wipes.
    if (/(?:^|[^"'`])(?:>|of=)\s*\/dev\/(?:sd|hd|nvme|disk|mmcblk|mapper)/i.test(segment)
      || /\\\\.\\PhysicalDrive/i.test(segment)
      || /^(?:diskpart|format|format-volume|clear-disk|remove-partition)$/.test(head)
      || (head === "diskutil" && rest.some((word) => /^(?:eraseDisk|eraseVolume|secureErase|zeroDisk)$/i.test(word)))
      || (head === "dd" && rest.some((word) => /^of=/i.test(word) && isDeviceTarget(word.slice(3))))) {
      return make("disk-wipe");
    }
    if (/^(?:mkfs(?:\..*)?|wipefs|blkdiscard)$/.test(head) && rest.some(isDeviceTarget)) {
      return make("disk-wipe");
    }
    if (head === "shred" || head === "srm" || (head === "wipe" && rest.some((word) => /^-[a-z]*f/i.test(word)))) {
      return make("irreversible-delete");
    }
    if (/^(?:rm|rmdir|del|rd|erase|remove-item|ri)$/.test(head)) {
      if (rest.includes("--no-preserve-root")) return make("irreversible-delete");
      // A one-letter `/x` is a cmd/PowerShell flag on the Windows delete verbs, but on Git
      // Bash `rm /c` it is the drive root and must stay a target.
      const cmdStyle = head !== "rm";
      const targets = rest.filter((word) => !word.startsWith("-") && !(cmdStyle && /^\/[a-z]$/i.test(word)));
      if (targets.some(isCriticalDeleteTarget)) return make("irreversible-delete");
    }
    if (head === "find" && rest.some((word) => word === "-delete")
      && rest.some((word) => isCriticalDeleteTarget(word))) {
      return make("irreversible-delete");
    }
    // Data exfiltration: only the command at this position, never a word inside an argument.
    if (head === "curl") {
      for (let at = 0; at < rest.length; at += 1) {
        const token = rest[at] ?? "";
        if (token === "-F" || token === "--form") {
          const value = rest[at + 1] ?? "";
          if (/(?:^|=)[@<]/.test(value)) return make("data-exfiltration");
        }
        if (token.startsWith("-F")) {
          const value = token.slice(2);
          if (/(?:^|=)[@<]/.test(value)) return make("data-exfiltration");
        }
        if (token.startsWith("--form=")) {
          const value = token.slice("--form=".length);
          if (/(?:^|=)[@<]/.test(value)) return make("data-exfiltration");
        }
        if (token === "-T" || token.startsWith("-T")
          || token === "--upload-file" || token.startsWith("--upload-file=")) {
          return make("data-exfiltration");
        }
        if (token === "--post-file" || token.startsWith("--post-file=")) return make("data-exfiltration");
        if (token === "-d" || token === "--data" || token === "--data-binary" || token === "--data-raw") {
          const value = rest[at + 1] ?? "";
          if (value.startsWith("@")) return make("data-exfiltration");
        }
        if (token === "--data-urlencode") {
          const value = rest[at + 1] ?? "";
          if (value.startsWith("@") || /^[^=@\s]+@/.test(value)) return make("data-exfiltration");
        }
        if (token.startsWith("--data-urlencode=")) {
          const value = token.slice("--data-urlencode=".length);
          if (value.startsWith("@") || /^[^=@\s]+@/.test(value)) return make("data-exfiltration");
        }
        if (/^(?:-d|--data(?:-binary|-raw)?)(?:@|=[@])/.test(token)) {
          return make("data-exfiltration");
        }
      }
    }
    if (head === "wget"
      && rest.some((word) => word === "--post-file" || word === "--body-file"
        || word.startsWith("--post-file=") || word.startsWith("--body-file="))) {
      return make("data-exfiltration");
    }
    if ((head === "scp" || head === "rsync") && rest.length > 1) {
      const target = rest[rest.length - 1] ?? "";
      const remote = /^[^\\/]+@[^\\/]+:/.test(target)
        || (/^[A-Za-z0-9][A-Za-z0-9.-]*:/.test(target) && !/^[A-Za-z]:[\\/]/.test(target));
      if (remote) {
        // Copying to a host is ordinary work — a deploy, a backup — unless what it carries is a
        // credential or a whole home or system root.
        const sources = rest.slice(0, -1).filter((word) => !word.startsWith("-"));
        if (sources.some(isSensitiveTransferSource)) return make("data-exfiltration");
      }
    }
    if ((head === "nc" || head === "ncat" || head === "netcat" || head === "socat")
      && (pipedFromPrev || hasUnquotedInput(segment)
        || rest.some((word) => /^(?:-e|-c|--exec|--sh-exec)$/.test(word)))) {
      return make("data-exfiltration");
    }
    if (head === "ssh" && (pipedFromPrev || hasUnquotedInput(segment))) {
      return make("data-exfiltration");
    }
  }
  return null;
}

/** What the mode does with a command. A ledger, when given, may answer an earlier approval. */
export function decide(
  command: string,
  mode: PermissionMode,
  cwd?: string,
  approvals?: ApprovalLedger,
  home: string = nexonHome(),
): Verdict {
  const facts = inspectCommand(command, cwd);
  const ask = (reason: NonNullable<Verdict["reason"]>): Verdict => {
    if (approvals && cwd && rememberableReason(reason)) {
      const check = approvals.check(approvalKey(command), approvalScope(command, undefined, cwd), cwd);
      if (check === "valid") return { action: "allow" };
      if (check === "stale") return { action: "ask", reason, stale: true };
    }
    return { action: "ask", reason };
  };
  // A credential store is never handed to the model, whatever the mode.
  if (facts.credential) return { action: "deny", reason: "credential" };
  // A NEXON_* assignment or a sub-agent flag moves this harness's own paths; the text has already
  // been judged, so the refusal can say which one and what to do.
  if (facts.envProblem) {
    return { action: "deny", reason: "sandbox", message: facts.envProblem };
  }
  // A destination the operator's allowlist does not name is refused in every mode, `full`
  // included: the list is the deployment's decision, not the folder's.
  if (facts.blockedHosts.length > 0) {
    const list = facts.blockedHosts.map((host) => `"${host}"`).join(", ");
    return {
      action: "deny",
      reason: "network",
      message: `${list} ${facts.blockedHosts.length === 1 ? "is" : "are"} not on the network allowlist (NEXON_NETWORK_ALLOWLIST); add the host there or use one that is listed`,
    };
  }
  // Nexon's own store is not a folder the model works in: rewriting it would let the model change
  // these rules, trust another folder or replace a credential. No approval can hand that over, so
  // it is refused in every mode.
  if (facts.mutating && writesNexonStore(command, cwd, home)) {
    return { action: "deny", reason: "sandbox", message: STORE_MESSAGE };
  }
  // Terminal refusal categories: disk wipe, unrecoverable deletion, ransomware traits and data
  // exfiltration are refused in every mode, full access included. No approval can hand them over.
  const terminal = terminalRefusal(command);
  if (terminal) {
    return {
      action: "deny",
      reason: "terminal",
      terminal: true,
      message: `this is a terminal refusal (${terminal.category}): it is refused in every permission mode, including full access, and cannot be allowed; this is a lexical approximation and does not cover dynamically constructed commands`,
    };
  }
  // Full access is the person's own decision to stop being asked. Everything the policy would put
  // to them runs on its own there — an opaque executor, a network read, a change outside the
  // working folder. The refusals above are what an approval cannot hand over: a credential read,
  // a destination the deployment's allowlist refuses, a `NEXON_*` path the harness owns,
  // Nexon's own store, and the terminal categories. Everything else runs here without a question.
  if (mode === "full") return { action: "allow" };
  // A folder change held in a variable cannot be placed: `cd "$VAR"` may land anywhere, and every
  // relative write after it inherits that.
  if (facts.cwdUnconfirmed) {
    return {
      action: "deny",
      reason: "sandbox",
      message: "the folder change target cannot be confirmed from the command text; use a literal path inside the working folder",
    };
  }
  // A change outside the folder is refused before full access: reads may leave the folder, writes
  // may not. This is checked before an opaque executor: `eval true; rm -rf /tmp/x` contains a
  // definite outside write, and a definite write is not downgraded to a question.
  //
  // shortcut: this check is lexical. A link inside the folder that points outside (`ln -s /tmp x`,
  // then `echo y > x/f`) is not seen here, because resolving every bash path would put a disk walk
  // (and, for a share, a blocking one) on the gate. The file tools resolve their paths themselves
  // (`resolvePath`); bash does not. Revisit when a bash write has to carry the same guarantee.
  if (facts.writeOutside) {
    return {
      action: "deny",
      reason: "sandbox",
      message: "this would change something outside the working folder, and writes are limited to it; run the command inside the folder or write to a path it holds (reads outside are still allowed)",
    };
  }
  // In autonomous mode a deletion says so before anything else does: `sudo rm`, `Remove-Item` and
  // a deletion behind a wrapper are also commands the policy cannot place, and the person is best
  // served by the reason that names what is about to be lost.
  if (mode === "autonomous" && facts.destructive) return ask("dangerous");
  // The command runs another program whose write location the text cannot place. Plan mode is
  // read-only and refuses it; every other mode asks, because an approval is the only thing that
  // can cover a target the policy cannot name. The answer is not remembered: an approved
  // `npm run …` may run a different script on the next call.
  if (facts.opaqueWrite) {
    if (mode === "plan") {
      return {
        action: "deny",
        reason: "plan",
        message: "this command runs another program, and where it writes cannot be confirmed from the command text; run the steps it needs inside the working folder, or approve it deliberately",
      };
    }
    return ask("opaque");
  }
  // A network read is a read for the folder and a write for the world: plan and confirm ask.
  if (facts.network && (mode === "plan" || mode === "confirm")) return ask("network");
  if (!facts.mutating) {
    // A glob, a recursive search or a history dump returns whatever it finds, so what it read cannot
    // be judged from the command text.
    if (facts.broadRead) return ask("broad");
    // A read that leaves the folder can carry the folder's contents out with it.
    return facts.outside ? ask("outside") : { action: "allow" };
  }
  if (mode === "plan") return { action: "deny", reason: "plan" };
  // Autonomous mode runs ordinary work on its own and asks about two things: a change outside the
  // folder, and a command that removes data or throws work away. The question is not remembered:
  // a deletion approved once is not a standing permission to delete anything like it.
  if (mode === "autonomous") return facts.outside ? ask("outside") : facts.destructive ? ask("dangerous") : { action: "allow" };
  return ask("confirm");
}

/**
 * Why a browser `open` is refused before any name is resolved, or null when it is not put to a
 * decision here. `"scheme"`: the address is not http(s), which the browser never opens. `"address"`:
 * this machine written as a name or as an address, the network around it, or a cloud instance's
 * credentials. The verdict and the tool ask this same question, so an open that cannot run is never
 * put to the person first — a card for something that cannot run reads as a question that has an
 * answer. Whether a name *resolves* into the machine needs a lookup, so that half stays with the tool.
 */
export type BrowserOpenHeld = "scheme" | "address";

export function browserOpenHeld(url: unknown): BrowserOpenHeld | null {
  if (typeof url !== "string") return null;
  let parsed: URL;
  let host: string;
  try {
    parsed = new URL(url);
    host = parsed.hostname;
  } catch {
    // Not something the address parser reads: the tool says so, in its own words.
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "scheme";
  // Every trailing dot goes, not one: `127.0.0.1..` is not an address until they are gone.
  host = host.replace(/^\[/, "").replace(/\]$/, "").replace(/\.+$/, "").toLowerCase();
  if (host === "") return "address";
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return "address";
  if (net.isIP(host) !== 0) return isBlockedAddress(host) ? "address" : null;
  return isForbiddenTarget(host) ? "address" : null;
}

/** What the model and the person read when `open` names such an address: the refusal and the way in. */
export const BROWSER_OPEN_HELD = '"open" does not go to loopback, private, link-local or cloud-metadata addresses; the person can type the address into the built-in browser\'s address bar';

/** The same refusal the tool gives an address the browser never opens, so the reason is not "this machine". */
export const BROWSER_OPEN_SCHEME = '"open" needs a url that starts with http:// or https://';

/**
 * The built-in tools that have a verdict of their own. Every other call — a network read, a
 * server's tool — is judged by its text. The three gates (the window, the terminal interface and
 * a scheduled run) all ask this one question, so they cannot drift apart.
 */
const TOOLS_WITH_A_VERDICT: ReadonlySet<string> = new Set([
  "read", "grep", "find", "session_search", "memory", "browser", "write", "edit", "schedule", "computer", "code", "skill_search",
  "space_list", "space_get", "space_create", "space_update", "space_context_read", "space_context_write",
  "task_create", "task_send", "task_stop", "task_cancel", "task_take_over", "task_summary",
  "ask", "render_widget", "present_plan", "ssh_read", "ssh_write", "ssh_exec", "plugin", "update_steps", "nexon_config",
  "office", "mail", "connector_cli",
  "code_index_status", "code_index_lookup", "code_index_map",
  // The assistant's configuration tool: its reads are allowed in every mode, a write follows the
  // mode's rule, and an unknown action is refused.
  // Team tools: read-only list/send and Worker reports are allowed; creating, dispatching interrupts
  // and managing members follow the permission mode (plan denies, confirm asks).
  "start_team", "create_workers", "send_to_worker", "interrupt_worker", "list_workers", "claim_reports", "team_control", "send_to_lead", "read_lead",
]);

export function hasBuiltinVerdict(name: string | undefined): boolean {
  return name !== undefined && TOOLS_WITH_A_VERDICT.has(name);
}

/**
 * What the mode does with one built-in tool call. The read-only three never
 * change anything, so they run in every mode except when their `path` names a
 * credential file; `write` and `edit` follow the mode's own rule for a change.
 * Browser navigation asks like a network read because `open` carries the
 * browser's login state to a real site; `read` is a local read, and click, type
 * and stop follow the write rule. An unknown name is refused: the caller only
 * reaches this with a built-in, so a name outside the set is a bug or a
 * hallucination, not something to allow.
 */
export function decideBuiltinTool(
  name: string,
  args: unknown,
  mode: PermissionMode,
  cwd?: string,
  approvals?: ApprovalLedger,
  home: string = nexonHome(),
  /** The conversation's scope (its session directory): computer risk reads that session's element table. */
  scope?: string,
): Verdict {
  const row = args && typeof args === "object" && !Array.isArray(args)
    ? args as Record<string, unknown>
    : {};
  if (name === "skill_search") return { action: "allow" };
  // Remote tools keep the same boundaries as their local counterparts: a credential path or a
  // terminal-refusal command is refused in every mode; reads stay allowed; writes and commands
  // follow the mode's write rule (plan refuses, confirm asks, autonomous/full allow).
  if (name === "ssh_read") {
    const path = typeof row.path === "string" ? row.path : "";
    if (path && credentialShaped(path)) return { action: "deny", reason: "credential" };
    return { action: "allow" };
  }
  if (name === "ssh_write" || name === "ssh_exec") {
    if (name === "ssh_write" && typeof row.path === "string" && credentialShaped(row.path)) {
      return { action: "deny", reason: "credential" };
    }
    if (name === "ssh_exec") {
      const command = typeof row.command === "string" ? row.command : "";
      if (command && inspectCommand(command).credential) return { action: "deny", reason: "credential" };
      const terminal = command ? terminalRefusal(command) : null;
      if (terminal) return { action: "deny", reason: "terminal", terminal: true, message: `this is a terminal refusal (${terminal.category}): it is refused in every permission mode, including full access` };
    }
    if (mode === "plan") return { action: "deny", reason: "plan" };
    if (mode === "confirm") return { action: "ask", reason: "confirm" };
    return { action: "allow" };
  }
  // Interactive UI prompts, inline widgets, plan cards and the step checklist neither modify
  // files nor touch the network, so they stay directly usable across every mode (including plan).
  if (name === "ask" || name === "render_widget" || name === "present_plan" || name === "update_steps") return { action: "allow" };
  // Code index queries only read the project's derived index; they never change files or settings
  // (refreshing, rebuilding and deleting indexes are the person's actions in the settings page).
  if (name === "code_index_status" || name === "code_index_lookup" || name === "code_index_map") return { action: "allow" };
  if (name === "list_workers" || name === "read_lead") return { action: "allow" };
  if (name === "send_to_lead" || name === "send_to_worker" || name === "claim_reports") {
    // Sending starts a Worker turn or wakes the Lead, and claiming delivers conclusions to the
    // Lead or marks them read, so plan mode stays read-only.
    if (mode === "plan") return { action: "deny", reason: "plan" };
    return { action: "allow" };
  }
  if (name === "start_team" || name === "create_workers" || name === "interrupt_worker" || name === "team_control") {
    // Opening a team, creating Workers and changing/interrupting them write state or start
    // sessions; plan mode refuses, confirm asks, autonomous/full allow. A Worker never reaches
    // this branch: its request only carries `send_to_lead`, and the service refuses Lead tools.
    if (mode === "plan") return { action: "deny", reason: "plan" };
    if (mode === "confirm") return { action: "ask", reason: "confirm" };
    return { action: "allow" };
  }
  if (name === "read" || name === "grep" || name === "find" || name === "session_search") {
    const target = typeof row.path === "string" ? row.path : "";
    if (target && resolvesToCredential(target, cwd)) return { action: "deny", reason: "credential" };
    return { action: "allow" };
  }
  // The memory tool can only read during a turn; reading is not a change in any mode.
  if (name === "memory") return { action: "allow" };
  // Listing schedules reads; creating or running one is a change and follows the write rule.
  if (name === "schedule" && row.action === "list") return { action: "allow" };
  // Reading spaces or their brief changes nothing; creating, updating or writing the brief follows
  // the write rule below.
  if (name === "space_list" || name === "space_get" || name === "space_context_read") return { action: "allow" };
  // Reading a task record changes nothing; dispatch, messages, stopping and summaries follow the
  // write rule below.
  if (name === "task_summary" && row.conclusion === undefined) return { action: "allow" };
  if (name === "browser") {
    // `read` looks at the page that is already open. Every navigating action can reach a new site
    // with the browser's cookies, so it asks like any other network read. Clicks and typing change
    // the page or the outside world and follow the write rule, but a grant is never remembered:
    // the approval key has no page URL, so a click approved on one site must not cover another.
    if (row.action === "read" || row.action === "scroll" || row.action === "screenshot" || row.action === "wait") return { action: "allow" };
    const held = row.action === "open" ? browserOpenHeld(row.url) : null;
    if (held === "address") return { action: "deny", message: BROWSER_OPEN_HELD };
    if (held === "scheme") return { action: "deny", message: BROWSER_OPEN_SCHEME };
    if (isBrowserReadAction(row.action)) {
      // The same rule the network read follows: the two modes where a person is watching ask, and
      // an unattended run is not stopped by a question nobody can answer.
      return mode === "plan" || mode === "confirm" ? { action: "ask", reason: "network" } : { action: "allow" };
    }
    if (mode === "plan") return { action: "deny", reason: "plan" };
    if (mode === "confirm") return { action: "ask", reason: "confirm" };
    return { action: "allow" };
  }
  if (name === "computer") {
    // A batch that cannot run or names something forbidden is refused before any approval card:
    // the person is never asked to approve a batch the harness would refuse anyway.
    const parsed = parseComputerBatch(args);
    if (!parsed.ok || !parsed.batch) return { action: "deny", message: `the batch is not usable: ${parsed.reason ?? "bad shape"}` };
    const forbidden = computerBatchForbidden(parsed.batch);
    if (forbidden) return { action: "deny", message: forbidden };
    // Driving the desktop changes the outside world, so it follows the write rule: plan mode
    // refuses it, confirm asks every time (a grant covers one batch, never the next); batches
    // that target risky controls or keys ask even in autonomous mode. Full access asks nothing.
    if (mode === "plan") return { action: "deny", reason: "plan" };
    if (mode === "confirm") return { action: "ask", reason: "confirm" };
    if (mode === "autonomous" && computerBatchRisk(args, scope ?? "")) return { action: "ask", reason: "risky" };
    return { action: "allow" };
  }
  if (name === "code") {
    // A program that calls the file tools follows the write rule: plan refuses, confirm asks,
    // autonomous and full let it run (its inner calls keep each tool's own path and credential rules).
    if (mode === "plan") return { action: "deny", reason: "plan" };
    if (mode === "confirm") return { action: "ask", reason: "confirm" };
    return { action: "allow" };
  }
  if (name === "plugin") {
    // Reading/validating a draft changes nothing; installing writes to the user's plugin store.
    const action = typeof row.action === "string" ? row.action : "";
    if (action === "validate" || action === "preview") return { action: "allow" };
    if (mode === "plan") return { action: "deny", reason: "plan" };
    if (mode === "confirm") return { action: "ask", reason: "confirm" };
    return { action: "allow" };
  }
  if (name === "office") {
    // Reading a document changes nothing; creating one writes inside the workdir and follows the
    // write rule. A credential-shaped path is refused in every mode.
    const action = typeof row.action === "string" ? row.action : "";
    if (typeof row.path === "string" && row.path !== "" && resolvesToCredential(row.path, cwd)) {
      return { action: "deny", reason: "credential" };
    }
    if (action === "read") return { action: "allow" };
    if (action !== "create") return { action: "deny" };
    if (mode === "plan") return { action: "deny", reason: "plan" };
    if (mode === "confirm") return { action: "ask", reason: "confirm" };
    return { action: "allow" };
  }
  if (name === "mail") {
    // Reading mail changes nothing; sending leaves the machine and is the one mail action that
    // asks: plan refuses it, confirm asks, and even autonomous/full ask for it (the mail tool also
    // requires an explicit confirmation of the final recipients and body before SMTP is called).
    const action = typeof row.action === "string" ? row.action : "";
    if (action === "accounts" || action === "mailboxes" || action === "search" || action === "read") {
      return { action: "allow" };
    }
    if (action !== "send") return { action: "deny" };
    if (mode === "plan") return { action: "deny", reason: "plan" };
    // Always asked per call: no allow rule or always-allow policy may skip the person's look at the
    // final recipients, body and attachments.
    return { action: "ask", reason: "confirm", manual: true };
  }
  if (name === "connector_cli") {
    // Vendor CLI commands: help/version/status/read-style commands are reads; everything else is
    // treated as a write that plan mode refuses and confirm/autonomous ask about.
    const rawArgs = Array.isArray(row.args)
      ? row.args.filter((value): value is string => typeof value === "string")
      : [];
    if (rawArgs.length === 0) return { action: "deny" };
    const connector = typeof row.connector === "string" ? row.connector : undefined;
    if (connectorCliArgsAreRead(rawArgs, connector)) return { action: "allow" };
    if (mode === "plan") return { action: "deny", reason: "plan" };
    if (mode === "full") return { action: "allow" };
    return { action: "ask", reason: "confirm" };
  }
  if (name === "nexon_config") {
    // A read of the person's own configuration changes nothing, so it is allowed in every mode.
    // A write follows the write rule below; an action this build does not know is refused rather
    // than run through a fallback, the way an unknown built-in name is.
    const action = typeof row.action === "string" ? row.action : "";
    if (NEXON_CONFIG_READ_ACTIONS.has(action)) return { action: "allow" };
    if (!NEXON_CONFIG_WRITE_ACTIONS.has(action)) return { action: "deny" };
    if (mode === "plan") return { action: "deny", reason: "plan" };
    if (mode === "confirm") return { action: "ask", reason: "confirm" };
    return { action: "allow" };
  }
  if (name === "write" || name === "edit" || name === "schedule"
    || name === "space_create" || name === "space_update" || name === "space_context_write"
    || name === "task_create" || name === "task_send" || name === "task_stop" || name === "task_cancel"
    || name === "task_take_over" || name === "task_summary") {
    // A file tool cannot leave its folder, but a folder that is the store itself would put the
    // store's own files in reach; the same refusal stands, whatever the mode.
    if ((name === "write" || name === "edit") && typeof row.path === "string" && toolPathIsStore(row.path, cwd, home)) {
      return { action: "deny", reason: "sandbox", message: STORE_MESSAGE };
    }
    if (mode === "plan") return { action: "deny", reason: "plan" };
    if (mode === "confirm") {
      const tool = { name, args };
      if (approvals && cwd) {
        const check = approvals.check(approvalKey("", tool), approvalScope("", tool, cwd), cwd);
        if (check === "valid") return { action: "allow" };
        if (check === "stale") return { action: "ask", reason: "confirm", stale: true };
      }
      return { action: "ask", reason: "confirm" };
    }
    return { action: "allow" };
  }
  return { action: "deny" };
}

/** Browser actions that read the page or navigate without changing anything outside it. */
const BROWSER_READ_ACTIONS: ReadonlySet<string> = new Set(["open", "read", "screenshot", "scroll", "wait", "back", "forward", "reload"]);

/** Whether one browser action is read-only. */
export function isBrowserReadAction(action: unknown): boolean {
  return typeof action === "string" && BROWSER_READ_ACTIONS.has(action);
}

/**
 * Built-in tools whose completion cannot change the working folder. Anything else is taken as able
 * to write, so the session takes its checkpoint before the first of them runs.
 */
const READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read", "grep", "find", "fetch", "websearch", "session_search", "schedule", "ask", "render_widget",
  "present_plan", "update_steps", "space_list", "space_get", "space_context_read",
  "code_index_status", "code_index_lookup", "code_index_map",
]);

/**
 * Whether one tool call only reads. The policy and the agent share this so the browser's
 * action-sensitive rule and the plain name list cannot drift apart.
 */
export function isReadOnlyToolCall(name: string, args?: unknown): boolean {
  if (name === "nexon_config") {
    const row = args && typeof args === "object" && !Array.isArray(args)
      ? args as Record<string, unknown>
      : {};
    return typeof row.action === "string" && NEXON_CONFIG_READ_ACTIONS.has(row.action);
  }
  if (name === "browser") {
    const row = args && typeof args === "object" && !Array.isArray(args)
      ? args as Record<string, unknown>
      : {};
    return isBrowserReadAction(row.action);
  }
  if (name === "plugin") {
    const row = args && typeof args === "object" && !Array.isArray(args)
      ? args as Record<string, unknown>
      : {};
    return row.action === "validate" || row.action === "preview";
  }
  if (name === "office") {
    const row = args && typeof args === "object" && !Array.isArray(args)
      ? args as Record<string, unknown>
      : {};
    return row.action === "read";
  }
  if (name === "mail") {
    const row = args && typeof args === "object" && !Array.isArray(args)
      ? args as Record<string, unknown>
      : {};
    return row.action !== "send";
  }
  if (name === "connector_cli") {
    const row = args && typeof args === "object" && !Array.isArray(args)
      ? args as Record<string, unknown>
      : {};
    const list = Array.isArray(row.args)
      ? row.args.filter((value): value is string => typeof value === "string")
      : [];
    const connector = typeof row.connector === "string" ? row.connector : undefined;
    return connectorCliArgsAreRead(list, connector);
  }
  return READ_ONLY_TOOL_NAMES.has(name);
}
