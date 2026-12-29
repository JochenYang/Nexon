/**
 * Where the bundled code-index engine lives and what it can do here.
 *
 * The engine is a plain-ESM JavaScript package under `resources/code-index/` (its indexer, query
 * layers, language packs and tree-sitter grammars). In a packaged app it is shipped as an
 * unpacked resource; in a source checkout it is read from the repository. Indexing and every
 * grammar parse need `node:sqlite` (Node >= 22.13, also inside Electron's bundled Node) and the
 * web-tree-sitter wasm runtime, so the capability check runs once per process before the tools
 * are offered: a runtime without them keeps Nexon working and simply has no code index.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Engine package root: the folder holding `src/`, `languages/`, `grammars/`. */
export function engineRoot(): string | null {
  const override = process.env.NEXON_CODE_INDEX_ENGINE;
  if (override !== undefined) {
    const value = override.trim();
    if (value === "") return null;
    return usableEngine(value) ? path.resolve(value) : null;
  }
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: unknown }).resourcesPath;
  const candidates: string[] = [];
  if (typeof resourcesPath === "string" && resourcesPath !== "") {
    candidates.push(path.join(resourcesPath, "code-index"), path.join(resourcesPath, "resources", "code-index"));
  }
  // dist/code-index/engine.js -> repository root
  candidates.push(path.resolve(HERE, "../../resources/code-index"));
  for (const candidate of candidates) {
    if (usableEngine(candidate)) return candidate;
  }
  return null;
}

function usableEngine(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory()
      && fs.existsSync(path.join(dir, "src", "index", "indexer.mjs"))
      && fs.existsSync(path.join(dir, "grammars", "runtime", "web-tree-sitter.mjs"))
      && fs.existsSync(path.join(dir, "grammars", "wasm", "tree-sitter-typescript.wasm"));
  } catch {
    return false;
  }
}

export interface EngineCapability {
  ok: boolean;
  /** Why the engine cannot run here; empty when it can. */
  reason: string;
}

let cached: Promise<EngineCapability> | null = null;
let syncCached: boolean | null = null;

/**
 * The synchronous half of the check: Node version, engine resources and an in-memory FTS5 probe.
 * Used where a decision must be made without awaiting (whether to offer the tools in a session);
 * the async check below also starts the wasm engine in a worker.
 */
export function codeIndexUsableSync(): boolean {
  if (syncCached !== null) return syncCached;
  syncCached = false;
  const parts = process.versions.node.split(".").map(Number);
  if (parts[0] < 22 || (parts[0] === 22 && parts[1] < 13)) return false;
  if (engineRoot() === null) return false;
  try {
    type Sqlite = { DatabaseSync?: new (file: string) => { exec(sql: string): void; prepare(sql: string): { get(): unknown }; close(): void } };
    const getBuiltin = (process as NodeJS.Process & { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    if (typeof getBuiltin !== "function") return false;
    const sqlite = getBuiltin("node:sqlite") as Sqlite | undefined;
    if (typeof sqlite?.DatabaseSync !== "function") return false;
    const db = new sqlite.DatabaseSync(":memory:");
    try {
      db.exec("CREATE VIRTUAL TABLE probe USING fts5(text)");
      db.exec("INSERT INTO probe VALUES ('code index')");
      const row = db.prepare("SELECT count(*) AS n FROM probe WHERE probe MATCH 'index'").get() as { n?: number } | undefined;
      if (Number(row?.n) !== 1) return false;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
  syncCached = true;
  return true;
}

/** Whether this runtime can run the bundled engine (sqlite + FTS5 + worker + wasm parse). */
export function codeIndexCapability(): Promise<EngineCapability> {
  cached ??= probeCapability().catch((err: unknown) => ({
    ok: false,
    reason: err instanceof Error ? err.message : String(err),
  }));
  return cached;
}

/** Test seam: forget the cached answer. */
export function resetCodeIndexCapability(): void {
  cached = null;
  syncCached = null;
}

interface SqliteModule {
  DatabaseSync?: new (file: string) => {
    exec(sql: string): void;
    prepare(sql: string): { get(): unknown };
    close(): void;
  };
}

async function probeCapability(): Promise<EngineCapability> {
  const parts = process.versions.node.split(".").map(Number);
  if (parts[0] < 22 || (parts[0] === 22 && parts[1] < 13)) {
    return { ok: false, reason: `Node >= 22.13 is required for its built-in SQLite (this is ${process.versions.node})` };
  }
  const root = engineRoot();
  if (root === null) return { ok: false, reason: "the code-index engine resources are missing from this installation" };
  let sqlite: SqliteModule;
  try {
    // Loaded by name so a runtime without the module fails here instead of at import time.
    sqlite = await import("node:sqlite" as string) as SqliteModule;
  } catch (err) {
    return { ok: false, reason: `node:sqlite is not available in this runtime (${err instanceof Error ? err.message : String(err)})` };
  }
  if (typeof sqlite.DatabaseSync !== "function") return { ok: false, reason: "node:sqlite has no DatabaseSync in this runtime" };
  try {
    const db = new sqlite.DatabaseSync(":memory:");
    try {
      db.exec("CREATE VIRTUAL TABLE probe USING fts5(text)");
      db.exec("INSERT INTO probe VALUES ('code index')");
      const row = db.prepare("SELECT count(*) AS n FROM probe WHERE probe MATCH 'index'").get() as { n?: number } | undefined;
      if (Number(row?.n) !== 1) return { ok: false, reason: "SQLite FTS5 did not answer in this runtime" };
    } finally {
      db.close();
    }
  } catch (err) {
    return { ok: false, reason: `SQLite FTS5 is not available in this runtime (${err instanceof Error ? err.message : String(err)})` };
  }
  // The real proof: a worker thread loads the wasm runtime and extracts a TypeScript symbol.
  return smokeExtract(root);
}

function smokeExtract(root: string): Promise<EngineCapability> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: EngineCapability): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker?.terminate().catch(() => undefined);
      resolve(result);
    };
    let worker: Worker | undefined;
    try {
      worker = new Worker(new URL("./engine-worker.js", import.meta.url), {
        workerData: { mode: "smoke", engineRoot: root },
        resourceLimits: { maxOldGenerationSizeMb: 512 },
      });
    } catch (err) {
      resolve({ ok: false, reason: `cannot start the code-index worker (${err instanceof Error ? err.message : String(err)})` });
      return;
    }
    worker.unref?.();
    const timer = setTimeout(() => {
      void worker.terminate().catch(() => undefined);
      finish({ ok: false, reason: "the code-index engine did not answer its startup check in time" });
    }, 30_000);
    timer.unref?.();
    worker.once("message", (message: unknown) => {
      const row = message as { type?: string; ok?: boolean; reason?: string } | null;
      if (row?.type === "smoke") finish({ ok: row.ok === true, reason: row.ok === true ? "" : (row.reason ?? "engine startup check failed") });
    });
    worker.once("error", (err: Error) => finish({ ok: false, reason: `the code-index engine failed to start (${err.message})` }));
    worker.once("exit", (code: number) => finish({ ok: false, reason: `the code-index engine stopped during its startup check (exit ${code})` }));
  });
}
