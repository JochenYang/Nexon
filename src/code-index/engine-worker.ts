/**
 * The per-project worker: one thread owns one `Indexer`, its SQLite handle and the query layers,
 * so indexing, FTS5 queries and every tree-sitter parse stay off the service's main thread.
 *
 * Messages are plain JSON. The host talks to it through `CodeIndexWorkerClient`; it never imports
 * the engine itself. The worker loads the engine modules by file URL from the workerData
 * `engineRoot`, after `setDataDir()` points the engine at the host's own index store.
 */
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";

interface SmokeData { mode: "smoke"; engineRoot: string }
interface ProjectData { mode: "project"; engineRoot: string; root: string; dataDir: string; config: Record<string, unknown> }
type WorkerData = SmokeData | ProjectData;

const port = parentPort;
/* c8 ignore next -- the worker is only started by the engine module */
if (!port) throw new Error("code-index worker started without a parent port");
const data = workerData as WorkerData;
const engine = (rel: string): string => pathToFileURL(path.join(data.engineRoot, "src", rel)).href;

const enginePaths = await import(engine("paths.mjs")) as {
  setDataDir(dir: string): void;
  projectKey(root: string): string;
};

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

if (data.mode === "smoke") {
  try {
    const extracted = await smokeParse(data.engineRoot);
    port.postMessage({ type: "smoke", ok: extracted.ok, ...(extracted.ok ? {} : { reason: extracted.reason }) });
  } catch (err) {
    port.postMessage({ type: "smoke", ok: false, reason: messageOf(err) });
  }
  port.close();
} else {
  enginePaths.setDataDir(data.dataDir);
  const { Indexer } = await import(engine("index/indexer.mjs")) as {
    Indexer: new (opts: { root: string; config: Record<string, unknown>; buildPermit?: () => Promise<() => void> }) => {
      status(): Record<string, unknown>;
      ensureFresh(opts?: { maxWaitMs?: number; force?: boolean }): Promise<Record<string, unknown>>;
      buildAll(opts?: { force?: boolean }): Promise<Record<string, unknown>>;
      onProgress(cb: (progress: Record<string, unknown>) => void): () => void;
      close(): Promise<void>;
      db: unknown;
    };
  };
  // Cross-project build gate: the host hands out one permit at a time; the worker asks for it
  // when a build starts and returns it when the build (its whole promise) has ended. The permit
  // replies are handled on their own channel, outside the request queue, so a worker waiting
  // for a permit never blocks the worker that holds it.
  interface PermitWaiter { resolve: (release: () => void) => void }
  const permitWaiters: PermitWaiter[] = [];
  let permitHeld = false;
  const releasePermit = (): void => {
    if (!permitHeld) return;
    permitHeld = false;
    port.postMessage({ type: "permit-release" });
  };
  const buildPermit = (): Promise<() => void> => new Promise((resolve) => {
    permitWaiters.push({ resolve });
    port.postMessage({ type: "permit-acquire" });
  });
  const grantPermit = (): void => {
    const next = permitWaiters.shift();
    if (!next) return;
    permitHeld = true;
    let released = false;
    next.resolve(() => { if (released) return; released = true; releasePermit(); });
  };
  const indexer = new Indexer({ root: data.root, config: data.config, buildPermit });
  const tools = await import(engine("tools.mjs")) as {
    runTool(name: string, args: unknown, context: unknown): Promise<{ ok: boolean; text: string }>;
  };
  const repo = await import(engine("store/repo.mjs")) as {
    markDirty(db: unknown, paths: string[]): void;
  };
  const context = { root: data.root, config: data.config, indexer, db: indexer.db };

  indexer.onProgress((progress) => {
    port.postMessage({ type: "progress", progress });
  });
  port.postMessage({ type: "ready" });

  let queue: Promise<void> = Promise.resolve();
  port.on("message", (message: unknown) => {
    const control = message as { type?: string } | null;
    if (control?.type === "permit-grant") {
      grantPermit();
      return;
    }
    if (control?.type === "permit-wake") {
      // A permit was freed by another worker (or the host): ask again for the next waiter.
      if (permitWaiters.length > 0) port.postMessage({ type: "permit-acquire" });
      return;
    }
    const request = message as { id?: number; op?: string; args?: unknown; paths?: unknown; maxWaitMs?: unknown; force?: unknown };
    // Requests are handled one at a time in arrival order: one SQLite handle, one writer.
    queue = queue.then(async () => {
      if (typeof request.id !== "number" || typeof request.op !== "string") return;
      const reply = (body: Record<string, unknown>): void => port.postMessage({ type: "reply", id: request.id, ...body });
      try {
        switch (request.op) {
          case "status":
            reply({ ok: true, value: indexer.status() });
            return;
          case "fresh":
            reply({ ok: true, value: await indexer.ensureFresh({
              maxWaitMs: typeof request.maxWaitMs === "number" ? request.maxWaitMs : 1,
              force: request.force === true,
            }) });
            return;
          case "build":
            await indexer.buildAll({ force: true });
            reply({ ok: true, value: indexer.status() });
            return;
          case "dirty": {
            const paths = Array.isArray(request.paths) ? request.paths.filter((p): p is string => typeof p === "string" && p.length > 0) : [];
            if (paths.length > 0) repo.markDirty(indexer.db, paths);
            reply({ ok: true });
            return;
          }
          case "tool": {
            const row = request.args as { name?: unknown; args?: unknown } | undefined;
            reply({ ok: true, value: await tools.runTool(String(row?.name ?? ""), row?.args, context) });
            return;
          }
          case "close":
            await indexer.close();
            reply({ ok: true });
            port.close();
            return;
          default:
            reply({ ok: false, error: `unknown code-index worker operation: ${request.op}` });
        }
      } catch (err) {
        reply({ ok: false, error: messageOf(err) });
      }
    });
  });
}

/** Startup proof: load a grammar wasm in this thread and extract one TypeScript symbol. */
async function smokeParse(root: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const loader = await import(pathToFileURL(path.join(root, "grammars", "loader.mjs")).href) as {
    initTreeSitter(): Promise<unknown>;
    parserFor(grammarId: string): Promise<{ parse(text: string): { rootNode: unknown } }>;
  };
  await loader.initTreeSitter();
  const parser = await loader.parserFor("typescript");
  const tree = parser.parse("export function probe(name: string) { return name.length; }\n");
  const rootNode = tree.rootNode as { type?: string; hasError?: boolean };
  if (rootNode.type !== "program" || rootNode.hasError === true) return { ok: false, reason: "the TypeScript grammar did not parse its probe source" };
  return { ok: true };
}
