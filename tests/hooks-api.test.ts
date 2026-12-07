import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { startServer, type RunningServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import { listHooks, runHooks } from "../src/hooks.js";

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // A leftover temp folder must not fail the run.
    }
  }
});

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function sandbox(): { home: string; cwd: string } {
  const root = tmpDir("hooks-api");
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { home, cwd };
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

interface Env {
  running: RunningServer;
  call: (method: string, route: string, body?: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
  close: () => void;
}

async function start(home: string, cwd: string): Promise<Env> {
  const running = await startServer({ store: new SessionStore(home), cwd });
  const url = new URL(running.url);
  const authorization = url.searchParams.get("token") ?? "";
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${url.origin}${route}`, {
      method,
      headers: { Authorization: `Bearer ${authorization}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text === "" ? {} : JSON.parse(text) as Record<string, unknown>,
    };
  };
  return {
    running,
    call,
    close: () => {
      running.hub.close();
      running.http.close();
    },
  };
}

test("hooks api: a missing file answers an empty list, and a broken one answers its reason", async () => {
  const { home, cwd } = sandbox();
  const env = await start(home, cwd);
  try {
    const missing = await env.call("GET", "/api/hooks");
    assert.equal(missing.status, 200);
    assert.deepEqual(missing.body, { hooks: [] });

    fs.writeFileSync(path.join(home, "hooks.json"), "{ broken", "utf8");
    const broken = await env.call("GET", "/api/hooks");
    assert.equal(broken.status, 200);
    assert.deepEqual(broken.body.hooks, []);
    assert.match(String(broken.body.error ?? ""), /JSON/);
  } finally {
    env.close();
  }
});

test("hooks api: PUT validates every bound and writes nothing on a refusal", async () => {
  const { home, cwd } = sandbox();
  const file = path.join(home, "hooks.json");
  writeJson(file, { version: 4, hooks: [] });
  const env = await start(home, cwd);
  try {
    const before = fs.readFileSync(file, "utf8");
    const cases: Array<[string, unknown]> = [
      ["not an array", { hooks: {} }],
      ["unknown event", { hooks: [{ event: "AfterTurn", command: "echo x" }] }],
      ["empty command", { hooks: [{ event: "PreToolUse", command: "   " }] }],
      ["long command", { hooks: [{ event: "PreToolUse", command: "x".repeat(2001) }] }],
      ["matcher type", { hooks: [{ event: "PreToolUse", command: "echo x", matcher: 5 }] }],
      ["timeout", { hooks: [{ event: "PreToolUse", command: "echo x", timeoutMs: 0 }] }],
      ["timeout too long", { hooks: [{ event: "PreToolUse", command: "echo x", timeoutMs: 10 * 60_000 + 1 }] }],
      ["too many", { hooks: Array.from({ length: 201 }, () => ({ event: "PreToolUse", command: "echo x" })) }],
    ];
    for (const [label, body] of cases) {
      const refused = await env.call("PUT", "/api/hooks", body);
      assert.equal(refused.status, 400, label);
      assert.ok(String(refused.body.error ?? "").length > 0, label);
    }
    assert.equal(fs.readFileSync(file, "utf8"), before, "a refused PUT writes nothing");
  } finally {
    env.close();
  }
});

test("hooks api: a round trip keeps the file's other keys and leaves the project's hooks alone", async () => {
  const { home, cwd } = sandbox();
  const file = path.join(home, "hooks.json");
  const projectFile = path.join(cwd, ".nexon", "hooks.json");
  writeJson(file, { version: 4, other: { keep: true } });
  writeJson(projectFile, { hooks: { PreToolUse: [{ command: "echo project-only" }] } });
  const projectBefore = fs.readFileSync(projectFile, "utf8");
  const env = await start(home, cwd);
  try {
    const rows = [
      { event: "PreToolUse", matcher: "bash", command: "echo one", timeoutMs: 2_000 },
      { event: "TurnEnd", command: "echo two" },
    ];
    const saved = await env.call("PUT", "/api/hooks", { hooks: rows });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.hooks, rows);

    const disk = readJson(file) as Record<string, unknown>;
    assert.equal(disk.version, 4, "other top-level keys are kept");
    assert.deepEqual(disk.other, { keep: true });
    assert.deepEqual(disk.hooks, rows, "the file stores the rows in the new array form");

    const read = await env.call("GET", "/api/hooks");
    assert.equal(read.status, 200);
    assert.deepEqual(read.body, { hooks: rows });
    assert.equal(read.body.error, undefined);

    assert.equal(fs.readFileSync(projectFile, "utf8"), projectBefore, "the project's hooks were not written");

    const loaded = listHooks({ home, cwd });
    assert.deepEqual(
      loaded.filter((hook) => hook.source === file).map((hook) => hook.command),
      ["echo one", "echo two"],
      "the runtime loader reads the array form",
    );
  } finally {
    env.close();
  }
});

test("hooks loading: user, then plugins by name, then project; a broken plugin file is skipped visibly", async () => {
  const root = tmpDir("hooks-order");
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });

  writeJson(path.join(home, "hooks.json"), {
    hooks: [{ event: "PreToolUse", command: "user-hook" }],
  });
  const pluginDir = path.join(home, "plugins", "a");
  writeJson(path.join(pluginDir, "plugin.json"), {
    name: "a",
    version: "1.0.0",
    hooks: ["hooks.json"],
  });
  writeJson(path.join(pluginDir, "hooks.json"), {
    hooks: [{ event: "PreToolUse", command: "plugin-hook" }],
  });
  writeJson(path.join(cwd, ".nexon", "hooks.json"), {
    hooks: { PreToolUse: [{ command: "project-hook" }] },
  });

  const ordered = listHooks({ home, cwd, trusted: true }).filter((hook) => hook.event === "PreToolUse");
  assert.deepEqual(ordered.map((hook) => hook.command), ["user-hook", "plugin-hook", "project-hook"]);

  // A plugin file that does not parse is listed with its reason, and the user's own hook stays.
  fs.writeFileSync(path.join(pluginDir, "hooks.json"), "{ broken", "utf8");
  const specs = listHooks({ home, cwd, trusted: true });
  assert.ok(specs.some((hook) => hook.command === "user-hook"), "the user's hook is still listed");
  const skipped = specs.find((hook) => hook.error !== undefined);
  assert.ok(skipped, "the broken plugin file is listed");
  assert.match(skipped?.command ?? "", /not loaded/);
  assert.match(skipped?.command ?? "", /JSON/);
  assert.match(skipped?.source ?? "", /hooks\.json$/);

  // It is never run, even for the event its synthetic row names.
  assert.deepEqual(await runHooks("SessionStart", {}, { home, cwd, trusted: true }), []);
});
