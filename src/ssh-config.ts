/**
 * The SSH hosts a person already has: the aliases of `~/.ssh/config`.
 *
 * Only three kinds of line are read here — `Host` starts a block and names its aliases, `Match`
 * starts a conditional block that names none, and `Include` opens other files. Everything else in a
 * block (a hostname, a port, an identity file, a jump host) is left to OpenSSH: the real values are
 * asked from `ssh -G`, which prints what it would use for an alias without connecting anywhere.
 * That keeps this file from re-implementing a configuration format whose rules (first value wins,
 * `Match` conditions, quoting) belong to the program that applies them.
 *
 * Reading is bounded on purpose: a config that includes itself is followed eight files deep and no
 * further, and at most a couple of hundred aliases are returned.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface SshAlias {
  /** The word a person types after `ssh`. */
  alias: string;
  /** The file the alias was declared in, as a person would look for it. */
  source: string;
}

/** What OpenSSH would use for one alias: the resolved host, its port and the user. */
export interface SshTarget {
  alias: string;
  host: string;
  port: number;
  user: string | null;
}

/** How many files an `Include` may open in a row. */
const MAX_INCLUDE_DEPTH = 8;
/** How many files are read for one listing, whatever the includes say. */
const MAX_FILES = 64;
/** How many aliases one listing returns. */
const MAX_ALIASES = 200;
/** `ssh -G` only prints; anything longer than this is not a config answer. */
const QUERY_TIMEOUT_MS = 1_500;
const QUERY_MAX_BUFFER = 256 * 1024;
/** How many aliases are asked about at once when a whole list is resolved. */
const QUERY_CONCURRENCY = 3;

/** The name an alias may have: what `ssh` accepts as a destination and nothing that starts like an option. */
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isSshAliasName(value: string): boolean {
  return ALIAS.test(value);
}

/** The file OpenSSH reads by default. */
export function sshConfigPath(): string {
  return path.join(os.homedir(), ".ssh", "config");
}

/**
 * Splits a line into words. A quoted phrase stays one word and loses its quotes; a line whose first
 * character is `#` is a comment. A `#` in the middle of a line is left alone, as OpenSSH leaves it.
 */
function wordsOf(line: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: string | null = null;
  const flush = (): void => {
    if (current) out.push(current);
    current = "";
  };
  for (const char of line) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      flush();
      continue;
    }
    current += char;
  }
  flush();
  return out;
}

/**
 * Whether a `Host` pattern is a name a person can connect to. A wildcard, a negation and a pattern
 * with `?`, `[` or `\` describe hosts; they are not aliases anyone types.
 */
function isAliasPattern(pattern: string): boolean {
  return pattern !== "*" && !pattern.startsWith("!") && !/[?*[\\\]]/.test(pattern);
}

/** The files an `Include` argument names: `~` is the home folder, a relative path sits beside the file that includes it. */
function includedFiles(argument: string, includingFile: string): string[] {
  let value = argument;
  if (value === "~" || value.startsWith("~/")) value = path.join(os.homedir(), value.slice(2));
  const full = (path.isAbsolute(value) ? value : path.resolve(path.dirname(includingFile), value)).replace(/\\/g, "/");
  if (/[*?[\]]/.test(full)) {
    try {
      return fs.globSync(full).filter((file) => fs.statSync(file).isFile()).sort();
    } catch {
      return [];
    }
  }
  try {
    return fs.statSync(full).isFile() ? [full] : [];
  } catch {
    return [];
  }
}

/** Every alias in the file and the files it includes, in the order a person would read them. */
export function listSshAliases(options: { configPath?: string } = {}): SshAlias[] {
  const root = options.configPath ?? sshConfigPath();
  const aliases: SshAlias[] = [];
  const seen = new Set<string>();
  const opened = new Set<string>();
  const walk = (file: string, depth: number): void => {
    if (depth > MAX_INCLUDE_DEPTH || opened.size >= MAX_FILES || aliases.length >= MAX_ALIASES) return;
    const real = path.resolve(file);
    if (opened.has(real)) return;
    opened.add(real);
    let text: string;
    try {
      text = fs.readFileSync(real, "utf8");
    } catch {
      return;
    }
    let conditional = false;
    for (const raw of text.split(/\r?\n/)) {
      if (aliases.length >= MAX_ALIASES) return;
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const words = wordsOf(trimmed);
      const key = (words[0] ?? "").toLowerCase();
      if (key === "host") {
        conditional = false;
        for (const pattern of words.slice(1)) {
          // The first block that names an alias is the one whose options apply; a later one only
          // adds to it, so the alias is recorded once.
          if (isAliasPattern(pattern) && !seen.has(pattern.toLowerCase())) {
            seen.add(pattern.toLowerCase());
            aliases.push({ alias: pattern, source: real });
          }
        }
      } else if (key === "match") {
        conditional = true;
      } else if (key === "include" && !conditional) {
        for (const argument of words.slice(1)) {
          for (const included of includedFiles(argument, real)) walk(included, depth + 1);
        }
      }
    }
  };
  walk(root, 0);
  return aliases;
}

/**
 * What OpenSSH would use for one alias, read from its own configuration with `ssh -G`. Nothing is
 * contacted: `-G` prints the resolved settings and exits. Null when there is no `ssh` to ask, when
 * the name is not an alias, or when the answer does not come in time.
 */
export function describeSshAlias(
  alias: string,
  options: { configPath?: string; sshPath?: string; timeoutMs?: number } = {},
): Promise<SshTarget | null> {
  if (!isSshAliasName(alias)) return Promise.resolve(null);
  const args = [...(options.configPath ? ["-F", options.configPath] : []), "-G", alias];
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: SshTarget | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    let child;
    try {
      child = spawn(options.sshPath ?? "ssh", args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch {
      return finish(null);
    }
    const timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, options.timeoutMs ?? QUERY_TIMEOUT_MS);
    const out: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => {
      if (Buffer.concat(out).length + chunk.length <= QUERY_MAX_BUFFER) out.push(chunk);
    });
    child.stderr.resume();
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code !== 0) return finish(null);
      const settings = new Map<string, string>();
      for (const line of Buffer.concat(out).toString("utf8").split(/\r?\n/)) {
        const at = line.indexOf(" ");
        if (at > 0 && !settings.has(line.slice(0, at).toLowerCase())) settings.set(line.slice(0, at).toLowerCase(), line.slice(at + 1).trim());
      }
      const host = settings.get("hostname") ?? alias;
      const port = Number(settings.get("port") ?? "22");
      finish({
        alias,
        host,
        port: Number.isInteger(port) && port > 0 && port < 65_536 ? port : 22,
        user: settings.get("user") ?? null,
      });
    });
  });
}

/** A whole list, resolved a few at a time so a long config does not start a process per alias at once. */
export async function describeSshAliases(
  aliases: readonly SshAlias[],
  options: { configPath?: string; sshPath?: string; timeoutMs?: number } = {},
): Promise<Array<SshAlias & { target: SshTarget | null }>> {
  const results: Array<SshAlias & { target: SshTarget | null }> = new Array(aliases.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= aliases.length) return;
      const alias = aliases[index];
      if (alias) results[index] = { ...alias, target: await describeSshAlias(alias.alias, options) };
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(QUERY_CONCURRENCY, aliases.length)) }, worker));
  return results;
}
