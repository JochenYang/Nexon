import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { collectStats, renderStats, type StatsSummary } from "../src/stats.js";
import { runDoctor, renderDoctor, type Check } from "../src/doctor.js";
import { planGc, runGc } from "../src/gc.js";
import { checkUpdate, renderUpdate } from "../src/update.js";

const DAY_MS = 86_400_000;

function tmpHome(prefix = "nexon-extras-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function checkNamed(checks: Check[], name: string): Check {
  const found = checks.find((check) => check.name === name);
  assert.ok(found, `expected a check named ${name}, got ${checks.map((c) => c.name).join(", ")}`);
  return found;
}

interface SessionExtras {
  journal?: unknown[];
  usage?: unknown;
}

/** A session folder with the real layout: info.json beside log/journal.jsonl. */
function writeSession(home: string, id: string, info: Record<string, unknown>, extras: SessionExtras = {}): string {
  const dir = path.join(home, "sessions", id);
  fs.mkdirSync(path.join(dir, "log", "outputs"), { recursive: true });
  fs.writeFileSync(path.join(dir, "info.json"), JSON.stringify(info, null, 1) + "\n", "utf8");
  if (extras.journal) {
    const lines = extras.journal.map((event) => JSON.stringify(event)).join("\n") + "\n";
    fs.writeFileSync(path.join(dir, "log", "journal.jsonl"), lines, "utf8");
  }
  if (extras.usage !== undefined) {
    fs.writeFileSync(path.join(dir, "usage.json"), JSON.stringify(extras.usage), "utf8");
  }
  return dir;
}

/** A session updated `days` ago, in the shape SessionStore writes. */
function oldSession(home: string, id: string, days: number, overrides: Record<string, unknown> = {}): string {
  const updated = Date.now() - days * DAY_MS;
  return writeSession(home, id, {
    id,
    title: "",
    cwd: `/p/${id}`,
    project: `/p/${id}`,
    created: updated - 1000,
    updated,
    asked: 1,
    turns: 1,
    pinned: false,
    archived: false,
    ...overrides,
  });
}

/** Backdate a path's mtime, the way an entry trashed `days` ago looks. */
function agePath(target: string, days: number): void {
  const when = new Date(Date.now() - days * DAY_MS);
  fs.utimesSync(target, when, when);
}

function zeroSummary(): StatsSummary {
  return {
    sessions: 0, turns: 0, modelCalls: 0, commands: 0,
    inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0,
    projects: [], firstAt: null, lastAt: null, errors: 0,
  };
}

// ---------------------------------------------------------------------------
// stats
// ---------------------------------------------------------------------------

test("stats: aggregates several sessions and counts a damaged info.json as an error", () => {
  const home = tmpHome();
  try {
    writeSession(home, "a", {
      id: "a", title: "", cwd: "/p/a", project: "/p/a",
      created: 1_000, updated: 2_000, asked: 2, turns: 3, pinned: false, archived: false,
    }, {
      journal: [
        { type: "user", text: "hi" },
        { type: "tool", name: "bash", args: { command: "ls" } },
        { type: "tool", name: "bash", args: { command: "cat x" } },
        { type: "tool", name: "other", args: {} },
        { type: "turn_end", status: "done", state: { commands: 2, model_calls: 3, cost: "$0.0123" } },
      ],
      usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 5, costUsd: 0.0123 },
    });
    writeSession(home, "b", {
      id: "b", title: "", cwd: "/p/b", project: "/p/b",
      created: 3_000, updated: 4_000, asked: 1, turns: 2, pinned: false, archived: false,
    }, {
      // No usage.json: the token fields stay 0 and the journal's cost is used.
      journal: [{ type: "turn_end", status: "done", state: { commands: 1, model_calls: 2, cost: "$0.5" } }],
    });
    // A broken folder must be skipped, not thrown over.
    fs.mkdirSync(path.join(home, "sessions", "broken"), { recursive: true });
    fs.writeFileSync(path.join(home, "sessions", "broken", "info.json"), "{ not json", "utf8");

    const summary = collectStats(home);
    assert.equal(summary.sessions, 2);
    assert.equal(summary.turns, 3);
    assert.equal(summary.modelCalls, 5);
    assert.equal(summary.commands, 3);
    assert.equal(summary.inputTokens, 100);
    assert.equal(summary.outputTokens, 20);
    assert.equal(summary.cachedTokens, 5);
    assert.equal(summary.costUsd, 0.5123);
    assert.equal(summary.errors, 1);
    assert.deepEqual(summary.projects.map((project) => project.path).sort(), ["/p/a", "/p/b"]);
    assert.equal(summary.firstAt, 1_000);
    assert.equal(summary.lastAt, 4_000);
  } finally {
    cleanup(home);
  }
});

test("stats: an empty home is all zeros", () => {
  const home = tmpHome();
  try {
    assert.deepEqual(collectStats(home), zeroSummary());
  } finally {
    cleanup(home);
  }
});

test("stats: renderStats contains the key numbers and the project rows", () => {
  const home = tmpHome();
  try {
    writeSession(home, "b", {
      id: "b", title: "", cwd: "/p/b", project: "/p/b",
      created: 1_000, updated: 2_000, asked: 1, turns: 2, pinned: false, archived: false,
    }, {
      journal: [
        { type: "tool", name: "bash", args: { command: "ls" } },
        { type: "turn_end", state: { commands: 1, model_calls: 2, cost: "$0" } },
      ],
      usage: { inputTokens: 1234, outputTokens: 56, cachedTokens: 7, costUsd: 0.5123 },
    });
    const text = renderStats(collectStats(home));
    assert.match(text, /Sessions\s+1/);
    assert.match(text, /Turns\s+1/);
    assert.match(text, /Model calls\s+2/);
    assert.match(text, /Commands\s+1/);
    assert.match(text, /\$0\.5123/);
    assert.match(text, /1,234 in \/ 56 out \(7 cached\)/);
    assert.match(text, /\/p\/b\s+1/);
    assert.ok(!text.includes("undefined"), "no undefined leaked into the report");
  } finally {
    cleanup(home);
  }
});

// ---------------------------------------------------------------------------
// doctor
// ---------------------------------------------------------------------------

test("doctor: a missing settings file fails the config check with a fix", async () => {
  const home = tmpHome();
  try {
    const checks = await runDoctor({ home });
    const config = checkNamed(checks, "config");
    assert.equal(config.ok, false);
    assert.ok(config.fix, "a failing check must say how to fix it");
    for (const name of ["node", "config", "api-key", "data-dir", "git", "sessions", "disk"]) {
      checkNamed(checks, name);
    }
  } finally {
    cleanup(home);
  }
});

test("doctor: a corrupt session record fails session-storage and names its backup", async () => {
  const home = tmpHome();
  try {
    const badDir = path.join(home, "sessions", "bad-one");
    fs.mkdirSync(path.join(badDir, "log", "outputs"), { recursive: true });
    fs.writeFileSync(path.join(badDir, "info.json"), "{ not json", "utf8");
    const checks = await runDoctor({ home });
    const storage = checkNamed(checks, "session-storage");
    assert.equal(storage.ok, false);
    assert.match(storage.detail, /bad-one/);
    assert.ok(storage.detail.includes(path.join(badDir, "info.json.corrupt.bak")));
    assert.ok(storage.fix && storage.fix.includes(".corrupt.bak"));
  } finally {
    cleanup(home);
  }
});

test("doctor: an unset key variable fails the api-key check with a fix naming the variable", async () => {
  const home = tmpHome();
  const envName = `NEXON_DOCTOR_ABSENT_${process.pid}`;
  delete process.env[envName];
  try {
    fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({
      model: "test-model",
    }), "utf8");
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
      apiBase: "http://127.0.0.1:1/v1",
      apiKeyEnv: envName,
    }), "utf8");

    const checks = await runDoctor({ home });
    assert.equal(checkNamed(checks, "config").ok, true);
    const key = checkNamed(checks, "api-key");
    assert.equal(key.ok, false);
    assert.ok(key.fix && key.fix.includes(envName), "the fix should name the variable, not a value");
  } finally {
    delete process.env[envName];
    cleanup(home);
  }
});

test("doctor: a configured key passes and its value never reaches the report", async () => {
  const home = tmpHome();
  const envName = `NEXON_DOCTOR_SET_${process.pid}`;
  const secret = "sk-test-fake-0123456789";
  process.env[envName] = secret;
  try {
    fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({
      model: "test-model",
    }), "utf8");
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
      apiBase: "http://127.0.0.1:1/v1",
      apiKeyEnv: envName,
    }), "utf8");

    const checks = await runDoctor({ home });
    assert.equal(checkNamed(checks, "config").ok, true);
    const key = checkNamed(checks, "api-key");
    assert.equal(key.ok, true);
    assert.ok(!key.detail.includes(secret), "the detail must not contain the key value");
    const text = renderDoctor(checks);
    assert.ok(!text.includes(secret), "rendered doctor output must not echo the key value");
    assert.ok(text.includes(envName), "the variable name itself is fine to report");
  } finally {
    delete process.env[envName];
    cleanup(home);
  }
});

test("doctor: the optional network check reports only the status code", async () => {
  const home = tmpHome();
  const envName = `NEXON_DOCTOR_NET_${process.pid}`;
  const secret = "sk-net-secret-value";
  process.env[envName] = secret;
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    // A body that would leak the credential if it were ever printed.
    res.end(JSON.stringify({ secret, data: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({
      model: "test-model",
    }), "utf8");
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
      apiBase: `http://127.0.0.1:${port}/v1`,
      apiKeyEnv: envName,
    }), "utf8");

    const checks = await runDoctor({ home, network: true, timeoutMs: 2000 });
    const network = checkNamed(checks, "network");
    assert.equal(network.ok, true);
    assert.match(network.detail, /HTTP 200/);
    assert.ok(!renderDoctor(checks).includes(secret), "the response body must not be shown");
  } finally {
    delete process.env[envName];
    await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanup(home);
  }
});

test("doctor: a URL with userinfo or a token never reaches the network detail", async () => {
  const home = tmpHome();
  const envName = `NEXON_DOCTOR_URL_${process.pid}`;
  process.env[envName] = "sk-net-secret-value";
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    // Credentials in the URL: fetch refuses the request, and its error message
    // echoes the raw URL, so both the URL and the message must be sanitized.
    fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({
      model: "test-model",
    }), "utf8");
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
      apiBase: `http://user:sup3rsecret@127.0.0.1:${port}/v1`,
      apiKeyEnv: envName,
    }), "utf8");

    const failed = checkNamed(await runDoctor({ home, network: true, timeoutMs: 2000 }), "network");
    assert.equal(failed.ok, false);
    for (const leak of ["sup3rsecret", "user:", "user@"]) {
      assert.ok(!failed.detail.includes(leak), `the detail must not contain ${leak}: ${failed.detail}`);
    }
    assert.ok(!renderDoctor([failed]).includes("sup3rsecret"), "the rendered report must not echo the password");
    assert.match(failed.detail, /127\.0\.0\.1/, "the host is still reported");

    // A token in the query string must not survive the HTTP-status detail either.
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
      apiBase: `http://127.0.0.1:${port}/v1?api_key=query-secret-token`,
      apiKeyEnv: envName,
    }), "utf8");

    const ok = checkNamed(await runDoctor({ home, network: true, timeoutMs: 2000 }), "network");
    assert.equal(ok.ok, true);
    assert.match(ok.detail, /HTTP 200/);
    assert.ok(!ok.detail.includes("query-secret-token"), `the detail must not contain the token: ${ok.detail}`);
  } finally {
    delete process.env[envName];
    await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanup(home);
  }
});

// ---------------------------------------------------------------------------
// gc
// ---------------------------------------------------------------------------

test("gc: plans old unpinned sessions and trash, keeps new, pinned, busy and unreadable folders", () => {
  const home = tmpHome();
  try {
    const old = oldSession(home, "old", 40);
    const fresh = oldSession(home, "fresh", 1);
    const pinned = oldSession(home, "pinned", 40, { pinned: true });
    const busy = oldSession(home, "busy", 40);
    fs.writeFileSync(path.join(busy, "busy.lock"), "1", "utf8");
    // An old folder whose metadata cannot be read is not provably safe to delete.
    const unreadable = path.join(home, "sessions", "unreadable");
    fs.mkdirSync(unreadable, { recursive: true });
    fs.writeFileSync(path.join(unreadable, "info.json"), "not json", "utf8");

    const trash = path.join(home, "trash", "old-abc");
    fs.mkdirSync(path.join(trash, "log"), { recursive: true });
    fs.writeFileSync(path.join(trash, "info.json"), "{}", "utf8");
    agePath(trash, 40);
    // Trash follows the same cutoff as sessions: a recent entry stays.
    const freshTrash = path.join(home, "trash", "fresh-abc");
    fs.mkdirSync(freshTrash, { recursive: true });
    fs.writeFileSync(path.join(freshTrash, "info.json"), "{}", "utf8");

    const plan = planGc({ home });
    const paths = plan.remove.map((item) => item.path);
    assert.ok(paths.includes(old));
    assert.ok(paths.includes(trash), "an old trash entry is planned");
    assert.ok(!paths.includes(freshTrash), "a recently trashed entry is kept");
    assert.ok(!paths.includes(fresh), "a recent session is kept");
    assert.ok(!paths.includes(pinned), "a pinned session is kept");
    assert.ok(!paths.includes(busy), "a session with a busy marker is kept");
    assert.ok(!paths.includes(unreadable), "unreadable metadata is kept");
    assert.equal(plan.keep, 4);
    assert.ok(plan.bytes > 0, "the plan reports how much would be freed");
    assert.equal(plan.dryRun, true);
  } finally {
    cleanup(home);
  }
});

test("gc: a dry run deletes nothing", () => {
  const home = tmpHome();
  try {
    const old = oldSession(home, "old", 40);
    const before = fs.readFileSync(path.join(old, "info.json"), "utf8");
    const plan = runGc({ home });
    assert.equal(plan.remove.length, 1);
    assert.ok(fs.existsSync(old));
    assert.equal(fs.readFileSync(path.join(old, "info.json"), "utf8"), before);
  } finally {
    cleanup(home);
  }
});

test("gc: a real run deletes only the planned folders", () => {
  const home = tmpHome();
  try {
    const old = oldSession(home, "old", 40);
    const fresh = oldSession(home, "fresh", 1);
    const pinned = oldSession(home, "pinned", 40, { pinned: true });
    const trash = path.join(home, "trash", "gone-xyz");
    fs.mkdirSync(trash, { recursive: true });
    fs.writeFileSync(path.join(trash, "info.json"), "{}", "utf8");
    agePath(trash, 40);
    const freshTrash = path.join(home, "trash", "recent-xyz");
    fs.mkdirSync(freshTrash, { recursive: true });
    fs.writeFileSync(path.join(freshTrash, "info.json"), "{}", "utf8");
    const outside = path.join(home, "keep.txt");
    fs.writeFileSync(outside, "keep", "utf8");

    const plan = runGc({ home, dryRun: false });
    assert.equal(plan.dryRun, false);
    assert.equal(plan.remove.length, 2);
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.existsSync(trash), false);
    assert.equal(fs.existsSync(freshTrash), true, "a recently trashed entry survives");
    assert.equal(fs.existsSync(fresh), true);
    assert.equal(fs.existsSync(pinned), true);
    assert.equal(fs.readFileSync(outside, "utf8"), "keep");
    assert.ok(plan.remove.every((item) => !fs.existsSync(item.path)));
    assert.ok(plan.bytes > 0);
  } finally {
    cleanup(home);
  }
});

test("gc: trash entries follow the same age cutoff as sessions", () => {
  const home = tmpHome();
  try {
    const stale = path.join(home, "trash", "stale");
    fs.mkdirSync(stale, { recursive: true });
    fs.writeFileSync(path.join(stale, "info.json"), "{}", "utf8");
    agePath(stale, 40);

    const recent = path.join(home, "trash", "recent");
    fs.mkdirSync(recent, { recursive: true });
    fs.writeFileSync(path.join(recent, "info.json"), "{}", "utf8");

    const plan = planGc({ home, olderThanDays: 30 });
    assert.deepEqual(plan.remove.map((item) => item.path), [stale]);
    assert.match(plan.remove[0].reason, /trash/i);
    assert.ok(plan.remove[0].reason.includes("30 days"), "the reason names the cutoff");

    // A wider window keeps the same entry, so the cutoff is what decides.
    assert.deepEqual(planGc({ home, olderThanDays: 365 }).remove, []);
    assert.deepEqual(planGc({ home, olderThanDays: 30, includeTrash: false }).remove, []);
    assert.equal(fs.existsSync(recent), true);
    assert.equal(fs.existsSync(stale), true, "planning never deletes");
  } finally {
    cleanup(home);
  }
});

test("gc: a link under sessions pointing outside home is never followed or removed", (t) => {
  const home = tmpHome();
  const outside = tmpHome("nexon-extras-outside-");
  const marker = path.join(outside, "keep.txt");
  fs.writeFileSync(marker, "safe", "utf8");
  try {
    const sessions = path.join(home, "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    const link = path.join(sessions, "escape");
    try {
      fs.symlinkSync(outside, link, "junction");
    } catch {
      t.skip("this environment cannot create directory links");
      return;
    }

    const plan = planGc({ home });
    assert.ok(!plan.remove.some((item) => item.path === link), "a link is not a session folder");
    runGc({ home, dryRun: false });
    assert.equal(fs.readFileSync(marker, "utf8"), "safe", "the link target was not deleted");
    assert.equal(fs.existsSync(outside), true);
  } finally {
    cleanup(home);
    cleanup(outside);
  }
});

// ---------------------------------------------------------------------------
// update
// ---------------------------------------------------------------------------

async function withRegistry(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("update: a newer registry version is reported", async () => {
  await withRegistry((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ name: "nexon", version: "0.2.0" }));
  }, async (registry) => {
    const info = await checkUpdate({ registry, pkg: { name: "nexon", version: "0.1.0" }, timeoutMs: 3000 });
    assert.equal(info.checked, true);
    assert.equal(info.latest, "0.2.0");
    assert.equal(info.newer, true);
    assert.match(renderUpdate(info), /0\.2\.0/);
  });
});

test("update: prerelease versions rank below the matching release", async () => {
  let version = "";
  await withRegistry((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ version }));
  }, async (registry) => {
    const cases: { current: string; latest: string; newer: boolean }[] = [
      { current: "0.1.0", latest: "0.1.0-beta.1", newer: false },
      { current: "0.1.0-beta.1", latest: "0.1.0", newer: true },
      { current: "0.1.0", latest: "0.2.0-beta.1", newer: true },
      { current: "0.2.0-beta.2", latest: "0.2.0-beta.10", newer: true },
      { current: "0.2.0", latest: "0.2.0", newer: false },
    ];
    for (const item of cases) {
      version = item.latest;
      const info = await checkUpdate({
        registry,
        pkg: { name: "nexon", version: item.current },
        timeoutMs: 3000,
      });
      assert.equal(info.checked, true, `${item.current} -> ${item.latest} was checked`);
      assert.equal(info.newer, item.newer, `${item.current} -> ${item.latest}`);
    }
  });
});

test("update: offline mode does not contact the registry", async () => {
  const info = await checkUpdate({ offline: true, pkg: { name: "nexon", version: "0.1.0" } });
  assert.equal(info.checked, false);
  assert.equal(info.newer, false);
  assert.equal(info.latest, null);
  assert.match(info.detail, /offline/);
});

test("update: an unreachable registry is reported, not thrown", async () => {
  const info = await checkUpdate({
    registry: "http://127.0.0.1:1",
    pkg: { name: "nexon", version: "0.1.0" },
    timeoutMs: 1500,
  });
  assert.equal(info.checked, false);
  assert.equal(info.newer, false);
  assert.equal(info.latest, null);
  assert.match(info.detail, /failed|HTTP/);
});

test("update: an HTTP error is reported as unchecked", async () => {
  await withRegistry((_req, res) => {
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
  }, async (registry) => {
    const info = await checkUpdate({ registry, pkg: { name: "nexon", version: "0.1.0" }, timeoutMs: 3000 });
    assert.equal(info.checked, false);
    assert.match(info.detail, /HTTP 404/);
  });
});
