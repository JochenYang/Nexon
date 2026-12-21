/**
 * Native search engines for the `grep` and `find` tools.
 *
 * The tools keep their own argument parsing, security checks and output format; a native engine
 * only answers the file-matching work faster. When no engine is found, or a call cannot be
 * expressed for it, the caller runs its built-in implementation instead.
 *
 * Resolution order: an explicit environment override (an empty value disables the engine), the
 * packaged resource, the repository's own resource folder, then a trusted binary on PATH.
 */

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { isCredentialPath } from "../policy.js";
import { resolveTrustedBinary } from "../trusted-bin.js";
import type { FileListing } from "./paths.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_DIR = path.resolve(HERE, "../../resources/native-search");

function executableName(base: string): string {
  return process.platform === "win32" ? `${base}.exe` : base;
}

function usableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveBinary(
  base: "rg" | "bfs",
  envVar: string,
  workdir: string,
  bundled: boolean,
): string | null {
  const override = process.env[envVar];
  if (override !== undefined) {
    const value = override.trim();
    // An explicit override that names no usable program turns the engine off; it does not quietly
    // fall through to a different copy the person did not choose.
    return value !== "" && usableFile(value) ? path.resolve(value) : null;
  }
  if (bundled) {
    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: unknown }).resourcesPath;
    const packaged = typeof resourcesPath === "string" && resourcesPath !== ""
      ? path.join(resourcesPath, "native-search", executableName(base))
      : "";
    const dev = path.join(BUNDLED_DIR, `${process.platform}-${process.arch}`, executableName(base));
    for (const candidate of [packaged, dev]) {
      if (candidate && usableFile(candidate)) return candidate;
    }
  }
  try {
    return resolveTrustedBinary(base, workdir);
  } catch {
    return null;
  }
}

/** The bundled ripgrep used for content search, or null when none is usable. */
export function resolveRipgrep(workdir: string): string | null {
  return resolveBinary("rg", "NEXON_RG_PATH", workdir, true);
}

/**
 * The bfs binary used to list files outside a git work tree on platforms other than Windows.
 * Windows keeps the built-in walk for `find`.
 */
export function resolveBfs(workdir: string): string | null {
  if (process.platform === "win32") return null;
  return resolveBinary("bfs", "NEXON_BFS_PATH", workdir, false);
}

export interface BfsWalkOptions {
  signal?: AbortSignal;
  deadline: number;
  maxFiles: number;
}

function isCredentialRelative(relative: string, realRoot: string): boolean {
  return isCredentialPath(relative) || isCredentialPath(path.join(realRoot, relative));
}

/**
 * List the regular files under `root` with bfs. This stands in for the built-in directory walk
 * when git is unavailable or the root is not a work tree; `.git`, `node_modules` and this app's
 * own folders are pruned, symlinks are not followed or listed, and credential files are removed
 * and counted the way the built-in walk does it.
 */
export function bfsFiles(root: string, workdir: string, binary: string, options: BfsWalkOptions): Promise<FileListing | null> {
  return new Promise((resolve) => {
    if (options.signal?.aborted || Date.now() > options.deadline) {
      resolve({
        files: [],
        gitignore: false,
        truncated: false,
        deadlineHit: Date.now() > options.deadline,
        skippedCredentials: 0,
        skippedOutside: 0,
      });
      return;
    }
    const args = [
      "-mindepth", "1", "(",
      "-name", ".git", "-o",
      "-name", "node_modules", "-o",
      "-iname", ".nexon", "-o",
      "-iname", ".nexon-session",
      ")", "-prune", "-o", "-type", "f", "-print0",
      root,
    ];
    let child;
    try {
      child = spawn(binary, args, {
        cwd: process.cwd(),
        env: { ...process.env },
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      resolve(null);
      return;
    }
    let settled = false;
    let spawnFailed = false;
    let aborted = false;
    let deadlineHit = false;
    let truncated = false;
    const files: string[] = [];
    let pending: Buffer = Buffer.alloc(0);
    let realRoot = root;
    try {
      realRoot = fs.realpathSync.native(root);
    } catch {
      realRoot = root;
    }
    let skippedCredentials = 0;

    const stop = (kind: "abort" | "deadline" | "limit"): void => {
      if (kind === "abort") aborted = true;
      else if (kind === "deadline") deadlineHit = true;
      else truncated = true;
      try {
        child.kill();
      } catch {
        // Already gone.
      }
      const force = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      }, 500);
      force.unref?.();
    };
    const onAbort = (): void => stop("abort");
    const timer = options.deadline > Date.now()
      ? setTimeout(() => stop("deadline"), Math.max(1, Math.min(options.deadline - Date.now(), 2_000_000_000)))
      : null;
    if (options.signal) {
      if (options.signal.aborted) stop("abort");
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }

    const finish = (result: FileListing | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      child.stdout?.removeListener("data", onData);
      resolve(result);
    };

    const consume = (entry: string): void => {
      if (!entry) return;
      const relative = path.relative(root, entry).split(path.sep).join("/");
      if (!relative || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) return;
      if (files.length >= options.maxFiles) {
        truncated = true;
        stop("limit");
        return;
      }
      if (isCredentialRelative(relative, realRoot)) {
        skippedCredentials += 1;
        return;
      }
      files.push(relative);
    };

    const onData = (chunk: Buffer): void => {
      if (settled) return;
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      let at: number;
      while ((at = pending.indexOf(0)) >= 0) {
        consume(pending.subarray(0, at).toString("utf8"));
        pending = pending.subarray(at + 1);
        if (truncated) break;
      }
    };

    child.stdout?.on("data", onData);
    child.once("error", () => {
      spawnFailed = true;
      finish(null);
    });
    child.once("close", () => {
      if (settled) return;
      if (spawnFailed) {
        finish(null);
        return;
      }
      if (pending.length > 0) consume(pending.toString("utf8"));
      files.sort();
      finish({
        files,
        gitignore: false,
        truncated,
        deadlineHit: aborted ? false : deadlineHit,
        skippedCredentials,
        // bfs does not list symlinks, so none are counted as links pointing outside.
        skippedOutside: 0,
      });
    });
  });
}
