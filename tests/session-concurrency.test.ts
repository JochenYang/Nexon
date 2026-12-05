import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

import { canonicalPath, isQuarantined, isTrusted, trustedFolders, trustFolder, SessionStore } from "../src/session.js";

/**
 * The trust, quarantine and session files are read-modify-write. Two processes doing that at once
 * used to lose one side's record (a fixed `.tmp` name and a read outside the lock). These tests
 * drive real child processes, all released at the same instant, so the race is between processes.
 */

const repoRoot = path.resolve(import.meta.dirname, "..");
const sessionUrl = pathToFileURL(path.join(repoRoot, "src", "session.ts")).href;

function tempDir(prefix = "nexon-race-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const workerSource = `
import fs from "node:fs";
import path from "node:path";
import { SessionStore, trustFolder, untrustFolder, quarantineFolder } from ${JSON.stringify(sessionUrl)};

const home = process.env.NEXON_RACE_HOME;
const base = process.env.NEXON_RACE_BASE;
const count = Number(process.env.NEXON_RACE_COUNT);
const mode = process.env.NEXON_RACE_MODE;
const worker = process.env.NEXON_RACE_WORKER;
// The parent lets every worker go at once, once all of them are loaded: a worker that starts late on
// a loaded machine must not be released into a race that is already over.
process.stdout.write("ready\\n");
await new Promise((resolve) => { process.stdin.once("data", resolve); process.stdin.resume(); });
const started = Date.now();
if (mode === "patch") {
  const store = new SessionStore(home);
  const id = process.env.NEXON_RACE_SESSION;
  for (let index = 0; index < count; index++) {
    store.patch(id, { ["patch_" + worker + "_" + index]: index });
  }
} else {
  for (let index = 0; index < count; index++) {
    const dir = path.join(base, worker + "-" + index);
    fs.mkdirSync(dir, { recursive: true });
    if (mode === "trust") {
      trustFolder(dir, home);
    } else {
      untrustFolder(dir, home);
      quarantineFolder(dir, home, "concurrent revocation");
    }
  }
}
console.log(JSON.stringify({ started, ended: Date.now() }));
`;

interface WorkerResult {
  status: number | null;
  stdout: string;
  stderr: string;
  started: number;
  ended: number;
}

/**
 * Releases the workers only once every one of them has loaded and is waiting. A wall-clock delay
 * would let a worker that starts late on a loaded machine run after the others have finished.
 */
interface Barrier {
  /** Called once per worker, whether it is waiting or has already failed. */
  arrived: () => void;
  /** Resolves when the expected number of workers has arrived. */
  released: Promise<void>;
}

function makeBarrier(expected: number): Barrier {
  let count = 0;
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  return {
    arrived: () => {
      count += 1;
      if (count === expected) release();
    },
    released,
  };
}

function runWorker(script: string, env: Record<string, string>, barrier: Barrier): Promise<WorkerResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let waiting = false;
    // Each worker counts once, however it ends: reporting ready, failing to spawn or closing early.
    let counted = false;
    const arrive = () => {
      if (counted) return;
      counted = true;
      barrier.arrived();
    };
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: repoRoot,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.on("error", () => {
      // The worker is gone; its result already reports why.
    });
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (counted || !stdout.split(/\r?\n/).includes("ready")) return;
      waiting = true;
      arrive();
      void barrier.released.then(() => child.stdin.end("go\n"));
    });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", (err) => {
      arrive();
      resolve({ status: null, stdout, stderr: stderr + String(err), started: 0, ended: 0 });
    });
    child.on("close", (status) => {
      // A worker that failed before it was waiting still counts, so the others are not held forever.
      arrive();
      let started = 0;
      let ended = 0;
      try {
        const line = stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? "";
        const parsed = JSON.parse(line) as { started?: number; ended?: number };
        started = Number(parsed.started) || 0;
        ended = Number(parsed.ended) || 0;
      } catch {
        // A worker that failed before printing its timing marker has status != 0, asserted below.
      }
      resolve({ status, stdout, stderr, started, ended });
    });
  });
}

function assertOverlap(results: WorkerResult[]): void {
  const starts = results.map((row) => row.started);
  const ends = results.map((row) => row.ended);
  assert.ok(
    Math.max(...starts) < Math.min(...ends),
    `worker runs did not overlap: starts=${JSON.stringify(starts)} ends=${JSON.stringify(ends)}`,
  );
}

function assertWorkersOk(results: WorkerResult[]): void {
  for (const [index, result] of results.entries()) {
    assert.equal(result.status, 0, `worker ${index} failed: ${result.stderr}`);
    assert.doesNotMatch(result.stderr, /ENOENT|EEXIST|timed out waiting for the lock/);
  }
  assertOverlap(results);
}

test("concurrent trustFolder: no entry is lost and no temp collision is reported", { timeout: 120_000 }, async () => {
  const home = tempDir("nexon-race-home-");
  const base = tempDir("nexon-race-base-");
  const workers = 4;
  const count = 12;
  try {
    const barrier = makeBarrier(workers);
    const results = await Promise.all(Array.from({ length: workers }, (_, worker) => runWorker(workerSource, {
      NEXON_RACE_HOME: home,
      NEXON_RACE_BASE: base,
      NEXON_RACE_COUNT: String(count),
      NEXON_RACE_MODE: "trust",
      NEXON_RACE_WORKER: `w${worker}`,
    }, barrier)));
    assertWorkersOk(results);

    const stored = new Set(trustedFolders(home));
    const missing: string[] = [];
    for (let worker = 0; worker < workers; worker++) {
      for (let index = 0; index < count; index++) {
        const dir = path.join(base, `w${worker}-${index}`);
        if (!stored.has(canonicalPath(dir))) missing.push(dir);
      }
    }
    assert.deepEqual(missing, [], `lost ${missing.length} of ${workers * count} trust entries`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("concurrent untrust + quarantine: every folder ends untrusted and quarantined", { timeout: 120_000 }, async () => {
  const home = tempDir("nexon-race-home-");
  const base = tempDir("nexon-race-base-");
  const workers = 4;
  const count = 8;
  try {
    // Every folder starts trusted, so a lost record would leave it trusted and unquarantined.
    const dirs: string[] = [];
    for (let worker = 0; worker < workers; worker++) {
      for (let index = 0; index < count; index++) {
        const dir = path.join(base, `w${worker}-${index}`);
        fs.mkdirSync(dir, { recursive: true });
        trustFolder(dir, home);
        dirs.push(dir);
      }
    }

    const barrier = makeBarrier(workers);
    const results = await Promise.all(Array.from({ length: workers }, (_, worker) => runWorker(workerSource, {
      NEXON_RACE_HOME: home,
      NEXON_RACE_BASE: base,
      NEXON_RACE_COUNT: String(count),
      NEXON_RACE_MODE: "revoke",
      NEXON_RACE_WORKER: `w${worker}`,
    }, barrier)));
    assertWorkersOk(results);

    const stillTrusted = dirs.filter((dir) => isTrusted(dir, home));
    const notQuarantined = dirs.filter((dir) => !isQuarantined(dir, home));
    assert.deepEqual(stillTrusted, [], "a revocation was lost and the folder stayed trusted");
    assert.deepEqual(notQuarantined, [], "a quarantine record was lost");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("concurrent SessionStore.patch: every field survives", { timeout: 120_000 }, async () => {
  const home = tempDir("nexon-race-home-");
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-race-cwd-"));
  const workers = 4;
  const count = 15;
  try {
    const store = new SessionStore(home);
    const record = store.create(cwd);
    const barrier = makeBarrier(workers);
    const results = await Promise.all(Array.from({ length: workers }, (_, worker) => runWorker(workerSource, {
      NEXON_RACE_HOME: home,
      NEXON_RACE_BASE: home,
      NEXON_RACE_COUNT: String(count),
      NEXON_RACE_MODE: "patch",
      NEXON_RACE_WORKER: `w${worker}`,
      NEXON_RACE_SESSION: record.id,
    }, barrier)));
    assertWorkersOk(results);

    const final = store.get(record.id) as Record<string, unknown> | null;
    assert.ok(final, "the session record is still readable");
    const lost: string[] = [];
    for (let worker = 0; worker < workers; worker++) {
      for (let index = 0; index < count; index++) {
        const key = `patch_w${worker}_${index}`;
        if (final[key] !== index) lost.push(key);
      }
    }
    assert.deepEqual(lost, [], `lost ${lost.length} of ${workers * count} patch fields`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
