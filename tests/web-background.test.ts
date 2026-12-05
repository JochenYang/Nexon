import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpHome = (prefix = "nexon-background-") => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

interface Background {
  url: string;
  stale: boolean;
  started: boolean;
  pid: number;
}

/** `nexon web --background` prints one JSON line and exits; the daemon it reused or started keeps running. */
function runBackground(home: string): Background {
  const run = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "web", "--background"], {
    cwd: repoRoot, encoding: "utf8", timeout: 120_000, env: { ...process.env, NEXON_HOME: home },
  });
  assert.equal(run.status, 0, run.stderr);
  const line = run.stdout.split("\n").map((row) => row.trim()).find((row) => row.startsWith("{"));
  assert.ok(line, `nexon web --background printed no address: ${run.stdout}`);
  return JSON.parse(line) as Background;
}

async function waitGone(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { process.kill(pid, 0); } catch { return; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test("web --background reports whether it started the daemon and the recorded pid", { timeout: 180_000 }, async () => {
  const home = tmpHome();
  let pid = 0;
  try {
    const first = runBackground(home);
    pid = first.pid;
    assert.equal(first.stale, false);
    assert.equal(first.started, true, "the first call started the daemon");
    assert.ok(Number.isInteger(first.pid) && first.pid > 0, `no daemon pid: ${JSON.stringify(first)}`);
    const record = JSON.parse(fs.readFileSync(path.join(home, "web.json"), "utf8")) as { pid: number; url: string };
    assert.equal(first.pid, record.pid, "the reported pid is the one in web.json");
    assert.equal(first.url, record.url);

    const second = runBackground(home);
    assert.equal(second.started, false, "a healthy daemon is reused, not started again");
    assert.equal(second.pid, first.pid);
    assert.equal(second.url, first.url);
    assert.equal(second.stale, false);
  } finally {
    if (pid > 0) {
      try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
      await waitGone(pid);
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("web --background takes the address from the daemon it started, not from a record planted in the home", { timeout: 120_000 }, async () => {
  const home = tmpHome();
  // Stands in for whoever else can write the home folder: drops a record that points elsewhere and
  // exits without ever announcing an address. A handshake that trusts `web.json` would adopt it.
  let hits = 0;
  const elsewhere = http.createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{\"busy\":false}");
  });
  try {
    await new Promise<void>((resolve) => elsewhere.listen(0, "127.0.0.1", resolve));
    const { port } = elsewhere.address() as AddressInfo;
    const planted = `http://127.0.0.1:${port}/?token=planted-token`;
    const fake = path.join(home, "not-the-daemon.mjs");
    fs.writeFileSync(fake, [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'fs.writeFileSync(path.join(process.env.NEXON_HOME, "web.json"),',
      '  JSON.stringify({ url: process.env.PLANTED_URL, pid: process.pid, started: Date.now()}));',
      "",
    ].join("\n"), "utf8");
    const run = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "web", "--background"], {
      cwd: repoRoot, encoding: "utf8", timeout: 100_000,
      env: { ...process.env, NEXON_HOME: home, NEXON_CLI: fake, PLANTED_URL: planted },
    });
    assert.notEqual(run.status, 0, "a daemon that never announced an address must not look started");
    assert.ok(!run.stdout.includes("planted-token"), `the planted record was adopted: ${run.stdout}`);
    assert.equal(hits, 0, "the handshake talked to the address the planted record named");
  } finally {
    await new Promise<void>((resolve) => elsewhere.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
