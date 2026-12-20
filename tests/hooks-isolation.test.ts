import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import {
  HookRegistry,
  listHooks,
  runHooks,
  type HookLogEvent,
  type HookSpec,
} from "../src/hooks.js";
import { removePlugin } from "../src/plugins.js";

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sandbox(): { home: string; cwd: string } {
  const root = tmpDir("nexon-hooks-isolation-");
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

function spec(command: string, event: HookSpec["event"] = "PreToolUse"): HookSpec {
  return { event, command, source: "test", scope: "user" };
}

test("runHooks isolates a hook that throws: later hooks still run and the failure is logged as a pair", async () => {
  const { cwd } = sandbox();
  const exploding = {
    event: "PreToolUse",
    source: "test",
    scope: "user",
  } as HookSpec;
  Object.defineProperty(exploding, "command", {
    enumerable: true,
    get() {
      throw new Error("command getter exploded");
    },
  });

  const log: HookLogEvent[] = [];
  const results = await runHooks(
    "PreToolUse",
    { tool: "bash", input: { command: "echo hi" } },
    {
      cwd,
      trusted: true,
      specs: [exploding, spec("echo survived")],
      onLog: (record) => log.push(record),
    },
  );

  assert.equal(results.length, 2, "both hooks produced a result");
  assert.equal(results[0]?.ok, false);
  assert.equal(results[0]?.blocked, true, "a failed PreToolUse hook still fails closed");
  assert.match(results[0]?.reason ?? "", /command getter exploded/);
  assert.equal(results[1]?.ok, true, "the hook after the throwing one ran");
  assert.match(results[1]?.stdout ?? "", /survived/);

  assert.deepEqual(
    log.map((record) => record.type),
    ["hook_start", "hook_end", "hook_start", "hook_end"],
    "each attempt records one start/end pair",
  );
  const failedEnd = log[1];
  assert.equal(failedEnd?.ok, false);
  assert.equal(failedEnd?.blocked, true);
  assert.match(failedEnd?.reason ?? "", /command getter exploded/);
  const okEnd = log[3];
  assert.equal(okEnd?.ok, true);
  assert.equal(okEnd?.reason, undefined);
});

test("a broken hook config fails closed with its own log pair", async () => {
  const { home, cwd } = sandbox();
  fs.writeFileSync(path.join(home, "hooks.json"), "{ broken", "utf8");
  const log: HookLogEvent[] = [];
  const results = await runHooks("PreToolUse", {}, {
    home,
    cwd,
    onLog: (record) => log.push(record),
  });
  assert.equal(results.length, 1);
  assert.equal(results[0]?.ok, false);
  assert.equal(results[0]?.blocked, true);
  assert.match(results[0]?.reason ?? "", /invalid JSON/i);
  assert.deepEqual(log.map((record) => record.type), ["hook_start", "hook_end"]);
  assert.equal(log[1]?.ok, false);
  assert.match(log[1]?.reason ?? "", /invalid JSON/i);
});

test("a failing shell hook is isolated from the next hook and both results stay out of any log-only event", async () => {
  const { cwd } = sandbox();
  const log: HookLogEvent[] = [];
  const results = await runHooks(
    "PreToolUse",
    { tool: "bash" },
    {
      cwd,
      trusted: true,
      specs: [spec("exit 3"), spec("echo second")],
      onLog: (record) => log.push(record),
    },
  );

  assert.equal(results.length, 2);
  assert.equal(results[0]?.ok, false);
  assert.equal(results[0]?.blocked, true);
  assert.equal(results[1]?.ok, true);
  assert.match(results[1]?.stdout ?? "", /second/);
  assert.equal(log.length, 4);
  assert.equal(log.every((record) => record.type === "hook_start" || record.type === "hook_end"), true);
});

test("a broken log sink does not stop the hooks or the caller's loop", async () => {
  const { cwd } = sandbox();
  const results = await runHooks(
    "PreToolUse",
    { tool: "bash" },
    {
      cwd,
      trusted: true,
      specs: [spec("echo first"), spec("echo second")],
      onLog: () => {
        throw new Error("sink failed");
      },
    },
  );
  assert.deepEqual(results.map((result) => result.ok), [true, true]);
  assert.match(results[1]?.stdout ?? "", /second/);
});

test("hook registrations are reversible: one disposer removes its batch and unload revokes all", async () => {
  const registry = new HookRegistry();
  const offFirst = registry.register([spec("echo first")]);
  const offSecond = registry.register(spec("echo second"));
  assert.deepEqual(registry.list().map((entry) => entry.command), ["echo first", "echo second"]);

  const both = await registry.run("PreToolUse", { tool: "bash" }, { trusted: true });
  assert.deepEqual(both.map((result) => result.ok), [true, true]);

  offFirst();
  offFirst();
  assert.deepEqual(registry.list().map((entry) => entry.command), ["echo second"]);
  const remaining = await registry.run("PreToolUse", { tool: "bash" }, { trusted: true });
  assert.equal(remaining.length, 1);
  assert.match(remaining[0]?.stdout ?? "", /second/);

  registry.dispose();
  assert.deepEqual(registry.list(), []);
  assert.deepEqual(await registry.run("PreToolUse", { tool: "bash" }, { trusted: true }), []);
  offSecond();
  assert.deepEqual(registry.list(), []);
});

test("uninstalling a plugin removes its hook from the list and no longer runs it", async () => {
  const { home, cwd } = sandbox();
  const pluginDir = path.join(home, "plugins", "demo");
  writeJson(path.join(pluginDir, "plugin.json"), {
    name: "demo",
    version: "1.0.0",
    hooks: ["hooks.json"],
  });
  writeJson(path.join(pluginDir, "hooks.json"), {
    hooks: [{ event: "PreToolUse", command: "echo plugin-hook" }],
  });

  const before = listHooks({ home, cwd, trusted: true });
  assert.deepEqual(before.map((entry) => entry.command), ["echo plugin-hook"]);
  const ran = await runHooks("PreToolUse", { tool: "bash" }, { home, cwd, trusted: true });
  assert.equal(ran.length, 1);
  assert.equal(ran[0]?.ok, true);
  assert.match(ran[0]?.stdout ?? "", /plugin-hook/);

  removePlugin("demo", { home, cwd });
  assert.deepEqual(listHooks({ home, cwd, trusted: true }), []);
  assert.deepEqual(await runHooks("PreToolUse", { tool: "bash" }, { home, cwd, trusted: true }), []);
});
