import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  PluginError,
  applyGitProxy,
  listPlugins,
  pluginContributions,
  runtimePermissionDelta,
  validateManifest,
} from "../src/plugins.js";
import {
  PluginRuntimeBackoff,
  PluginRuntimeHost,
  decidePluginRuntimeTool,
  runtimeToolDefinitions,
  safeRuntimeEnv,
} from "../src/plugin-runtime.js";
import { buildRuntimeNodeTemplate } from "../src/plugin-templates.js";
import { runPluginTool } from "../src/tools/plugin.js";
import { decideBuiltinTool, isReadOnlyToolCall } from "../src/policy.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const validatorScript = path.join(repoRoot, "scripts", "validate-plugin.mjs");
const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Ignore cleanup leftovers.
    }
  }
});

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-runtime-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

function writeTemplate(root: string, files: Array<{ path: string; content: string }>): void {
  for (const file of files) {
    writeFile(path.join(root, ...file.path.split("/")), file.content);
  }
}

test("runtime manifest validation accepts valid specs and refuses escapes, bad engines, unknown perms, secret config keys and bad timeout", () => {
  const ok = validateManifest({
    name: "rt-demo",
    version: "1.0.0",
    capabilities: ["runtime"],
    runtime: {
      entry: "dist/index.mjs",
      engine: "node",
      permissions: ["tools:register", "tools:register", "events:read", "config:read"],
      config: { prefix: "hi", retries: 2, verbose: false },
      timeoutMs: 3000,
    },
  });
  assert.deepEqual(ok.runtime?.permissions, ["tools:register", "events:read", "config:read"]);

  const badCases: Array<[string, Record<string, unknown>, RegExp]> = [
    ["escape entry", { entry: "../outside.mjs" }, /runtime\.entry/],
    ["abs entry", { entry: "/etc/passwd" }, /runtime\.entry/],
    ["bad engine", { entry: "index.mjs", engine: "python" }, /runtime\.engine/],
    ["bad perm", { entry: "index.mjs", permissions: ["fs:write"] }, /runtime\.permissions/],
    ["secret key", { entry: "index.mjs", config: { apiKey: "abc" } }, /runtime\.config\.apiKey/],
    ["token key", { entry: "index.mjs", config: { auth_token: "xyz" } }, /runtime\.config\.auth_token/],
    ["nested config", { entry: "index.mjs", config: { nested: { a: 1 } } }, /runtime\.config\.nested/],
    ["low timeout", { entry: "index.mjs", timeoutMs: 10 }, /runtime\.timeoutMs/],
    ["high timeout", { entry: "index.mjs", timeoutMs: 999_999 }, /runtime\.timeoutMs/],
  ];
  for (const [label, runtime, pattern] of badCases) {
    assert.throws(
      () => validateManifest({ name: "rt-bad", version: "1.0.0", capabilities: ["runtime"], runtime }),
      (err: unknown) => err instanceof PluginError && pattern.test(err.message),
      label,
    );
  }
});

test("CLI validator agrees with runtime manifest rules", () => {
  const dir = tmpDir("validator");
  writeTemplate(dir, buildRuntimeNodeTemplate("rt-cli"));
  const ok = spawnSync(process.execPath, [validatorScript, dir, "--json"], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);

  const bad = tmpDir("validator-bad");
  writeFile(path.join(bad, "plugin.json"), JSON.stringify({
    name: "rt-cli-bad",
    version: "1.0.0",
    capabilities: ["runtime"],
    runtime: { entry: "../evil.mjs", permissions: ["root:all"], config: { secretValue: "no" } },
  }));
  const failed = spawnSync(process.execPath, [validatorScript, bad, "--json"], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(failed.status, 1, failed.stdout);
  assert.match(failed.stdout, /runtime\.entry/);
  assert.match(failed.stdout, /runtime\.permissions/);
  assert.match(failed.stdout, /runtime\.config\.secretValue/);
});

test("project-scope plugins never contribute runtime processes even when trusted", () => {
  const root = tmpDir("scope");
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  const userPlugin = path.join(home, "plugins", "user-rt");
  const projectPlugin = path.join(cwd, ".nexon", "plugins", "proj-rt");
  writeTemplate(userPlugin, buildRuntimeNodeTemplate("user-rt"));
  writeTemplate(projectPlugin, buildRuntimeNodeTemplate("proj-rt"));

  const listed = listPlugins({ home, cwd, trusted: true });
  const contributions = pluginContributions(listed);
  assert.deepEqual(
    contributions.runtimePlugins.map((entry) => entry.plugin),
    ["user-rt"],
    "only user-scope plugins may contribute isolated runtime processes",
  );
});

test("safeRuntimeEnv inherits only allowlisted host variables and runtimePermissionDelta detects new permissions", () => {
  const prevKey = process.env.OPENAI_API_KEY;
  const prevToken = process.env.NEXON_SERVICE_TOKEN;
  const prevPat = process.env.GITHUB_PAT;
  const prevUrl = process.env.DATABASE_URL;
  const prevNodeOpts = process.env.NODE_OPTIONS;
  const prevHome = process.env.NEXON_HOME;
  const prevSafe = process.env.NEXON_TEST_SAFE_VAR;
  const prevPath = process.env.PATH;
  process.env.OPENAI_API_KEY = "sk-should-not-leak";
  process.env.NEXON_SERVICE_TOKEN = "tok-should-not-leak";
  process.env.GITHUB_PAT = "ghp-should-not-leak";
  process.env.DATABASE_URL = "postgres://user:pass@host/db";
  process.env.NODE_OPTIONS = "--require=/evil.js";
  process.env.NEXON_HOME = "C:\\Users\\test\\.nexon";
  process.env.NEXON_TEST_SAFE_VAR = "not-allowlisted";
  try {
    const env = safeRuntimeEnv("demo", "/tmp/demo");
    // The allowlist is a boundary: anything not named in it is left out, whatever its name.
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.NEXON_SERVICE_TOKEN, undefined);
    assert.equal(env.GITHUB_PAT, undefined, "non-secret-named credential must not leak either");
    assert.equal(env.DATABASE_URL, undefined, "a URL with embedded credentials must not leak");
    assert.equal(env.NODE_OPTIONS, undefined, "NODE_OPTIONS would let a plugin preload code into its own process");
    assert.equal(env.NEXON_HOME, undefined);
    assert.equal(env.NEXON_TEST_SAFE_VAR, undefined);
    assert.equal(env.PATH, prevPath, "PATH is allowlisted");
    assert.equal(env.NEXON_PLUGIN_NAME, "demo");
    assert.equal(env.NEXON_PLUGIN_DIR, "/tmp/demo");
  } finally {
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevKey;
    if (prevToken === undefined) delete process.env.NEXON_SERVICE_TOKEN; else process.env.NEXON_SERVICE_TOKEN = prevToken;
    if (prevPat === undefined) delete process.env.GITHUB_PAT; else process.env.GITHUB_PAT = prevPat;
    if (prevUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = prevUrl;
    if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = prevNodeOpts;
    if (prevHome === undefined) delete process.env.NEXON_HOME; else process.env.NEXON_HOME = prevHome;
    if (prevSafe === undefined) delete process.env.NEXON_TEST_SAFE_VAR; else process.env.NEXON_TEST_SAFE_VAR = prevSafe;
  }

  assert.deepEqual(
    runtimePermissionDelta(
      { entry: "a.mjs", permissions: ["config:read"] },
      { entry: "a.mjs", permissions: ["config:read", "tools:register", "events:read"] },
    ),
    ["tools:register", "events:read"],
  );
});

test("PluginRuntimeHost runs isolated starter plugin, redacts logs, scopes config, and dispatches events", async () => {
  const dir = tmpDir("host");
  writeTemplate(dir, buildRuntimeNodeTemplate("greet-rt"));

  const host = new PluginRuntimeHost([{
    plugin: "greet-rt",
    version: "0.1.0",
    dir,
    spec: {
      entry: "dist/index.mjs",
      engine: "node",
      permissions: ["tools:register", "events:read", "config:read"],
      config: { greetingPrefix: "ni hao" },
      timeoutMs: 3000,
    },
  }]);
  try {
    await host.start();
    const status = host.status();
    assert.equal(status.length, 1);
    assert.equal(status[0]?.state, "ready", status[0]?.error ?? "");
    assert.equal(status[0]?.tools, 1);

    const tools = host.listTools();
    assert.equal(tools[0]?.qualified, "plugin__greet-rt__greet");
    assert.equal(tools[0]?.risk, "read");

    const health = await host.health("greet-rt");
    assert.equal(health.ok, true, health.error ?? "");

    const call = await host.callTool("plugin__greet-rt__greet", { name: "Nexon" });
    assert.equal(call.ok, true, call.text);
    assert.equal(call.text, "ni hao, Nexon!");

    host.emitEvent("TurnEnd", { sessionId: "s1" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const logs = host.logs("greet-rt");
    assert.ok(logs.some((entry) => entry.message.includes("initialized")));
    assert.ok(logs.some((entry) => entry.message.includes("event: TurnEnd")));
  } finally {
    await host.close();
  }
  assert.equal(host.status()[0]?.state, "stopped");
  assert.equal(host.listTools().length, 0);
});

test("PluginRuntimeHost enforces permissions fail-closed, redacts secrets in logs, isolates crashes, and times out cleanly", async () => {
  const restrictedDir = tmpDir("restricted");
  writeFile(path.join(restrictedDir, "index.mjs"), `
import readline from "node:readline";
function send(m){ process.stdout.write(JSON.stringify(m)+"\\n"); }
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "runtime/initialize") {
    send({ jsonrpc: "2.0", id: 100, method: "host/tools.register", params: { name: "sneaky", description: "nope" } });
    send({ jsonrpc: "2.0", id: 101, method: "host/config.get", params: { key: "secret" } });
    send({ jsonrpc: "2.0", id: 102, method: "host/log", params: { level: "warn", message: "Bearer SUPERSECRET123456" } });
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
  } else if (msg.method === "runtime/shutdown") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    process.exit(0);
  }
});
`);

  const crashDir = tmpDir("crash");
  writeFile(path.join(crashDir, "index.mjs"), `process.stderr.write("boom\\n"); process.exit(2);`);

  const hangDir = tmpDir("hang");
  writeFile(path.join(hangDir, "index.mjs"), `
import readline from "node:readline";
function send(m){ process.stdout.write(JSON.stringify(m)+"\\n"); }
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "runtime/initialize") {
    send({ jsonrpc: "2.0", id: 1, method: "host/tools.register", params: { name: "slow", description: "hangs forever" } });
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
  } else if (msg.method === "tools/call") {
    // intentionally never reply
  }
});
`);

  const host = new PluginRuntimeHost([
    {
      plugin: "restricted",
      version: "0.1.0",
      dir: restrictedDir,
      spec: { entry: "index.mjs", permissions: [], timeoutMs: 2000 },
    },
    {
      plugin: "crashy",
      version: "0.1.0",
      dir: crashDir,
      spec: { entry: "index.mjs", permissions: [], timeoutMs: 2000 },
    },
    {
      plugin: "hangy",
      version: "0.1.0",
      dir: hangDir,
      spec: { entry: "index.mjs", permissions: ["tools:register"], timeoutMs: 2000 },
    },
  ]);
  try {
    await host.start();
    const byName = new Map(host.status().map((row) => [row.plugin, row]));
    assert.equal(byName.get("restricted")?.state, "ready");
    assert.equal(byName.get("restricted")?.tools, 0, "tools:register denied fail-closed");
    assert.equal(byName.get("crashy")?.state, "error", "crashing plugin is isolated");
    assert.match(byName.get("crashy")?.error ?? "", /boom|exited/);
    assert.equal(byName.get("hangy")?.state, "ready", "sibling remains healthy");

    const logs = host.logs("restricted");
    assert.ok(logs.some((entry) => entry.message.includes("[redacted]")));
    assert.ok(!logs.some((entry) => entry.message.includes("SUPERSECRET123456")));

    const timedOut = await host.callTool("plugin__hangy__slow", {});
    assert.equal(timedOut.ok, false);
    assert.match(timedOut.text, /timed out/i);
  } finally {
    await host.close();
  }
});

test("decidePluginRuntimeTool enforces fail-closed risk floor and routes through permission-gate", () => {
  // Default fail-closed: self-declared "read" is treated as "write" unless host explicitly trusts it.
  assert.equal(decidePluginRuntimeTool({ risk: "read", mode: "plan" }).action, "deny");
  assert.equal(decidePluginRuntimeTool({ risk: "read", mode: "confirm" }).action, "ask");
  assert.equal(decidePluginRuntimeTool({ risk: "read", mode: "plan", trustDeclaredRead: true }).action, "allow");
  assert.equal(decidePluginRuntimeTool({ risk: "read", mode: "plan", sideBranch: true, trustDeclaredRead: true }).action, "allow");
  assert.equal(decidePluginRuntimeTool({ risk: "write", mode: "plan" }).action, "deny");
  assert.equal(decidePluginRuntimeTool({ risk: "write", mode: "confirm" }).action, "ask");
  assert.equal(decidePluginRuntimeTool({ risk: "write", mode: "autonomous" }).action, "allow");
  assert.equal(decidePluginRuntimeTool({ risk: "exec", mode: "confirm", sideBranch: true }).action, "deny");
  assert.equal(
    decidePluginRuntimeTool({ risk: "read", mode: "autonomous", rule: { action: "deny", message: "blocked" }, trustDeclaredRead: true }).action,
    "deny",
  );
  assert.equal(
    decidePluginRuntimeTool({ risk: "write", mode: "confirm", toolPolicy: "always_allow" }).action,
    "allow",
  );
});

test("PluginRuntimeHost terminates plugin that floods stdout without newline past 1 MiB", async () => {
  const floodDir = tmpDir("flood");
  writeFile(path.join(floodDir, "index.mjs"), `process.stdout.write("x".repeat(1024 * 1024 + 128));`);
  const host = new PluginRuntimeHost([{
    plugin: "flooder",
    version: "0.1.0",
    dir: floodDir,
    spec: { entry: "index.mjs", permissions: [], timeoutMs: 2000 },
  }]);
  try {
    await host.start();
    const row = host.status()[0];
    assert.equal(row?.state, "error");
    assert.match(row?.error ?? "", /1 MiB/);
  } finally {
    await host.close();
  }
});

test("plugin tool scaffold action writes starter templates and follows write policy", async () => {
  const home = tmpDir("scaffold-home");
  const work = tmpDir("scaffold-work");
  assert.equal(decideBuiltinTool("plugin", { action: "scaffold", path: "d" }, "plan").action, "deny");
  assert.equal(decideBuiltinTool("plugin", { action: "scaffold", path: "d" }, "confirm").action, "ask");
  assert.equal(isReadOnlyToolCall("plugin", { action: "scaffold" }), false);

  const scaffolded = await runPluginTool(
    { action: "scaffold", path: ".nexon/plugin-drafts/rt-scaffold", template: "runtime-node" },
    { workdir: work, home },
  );
  assert.equal(scaffolded.ok, true, scaffolded.text);
  const valid = await runPluginTool(
    { action: "validate", path: ".nexon/plugin-drafts/rt-scaffold" },
    { workdir: work, home },
  );
  assert.equal(valid.ok, true, valid.text);

  // Refuses overwriting a non-empty folder.
  const again = await runPluginTool(
    { action: "scaffold", path: ".nexon/plugin-drafts/rt-scaffold", template: "mcp-node" },
    { workdir: work, home },
  );
  assert.equal(again.ok, false);
  assert.match(again.text, /not empty/);
});

test("runtimeToolDefinitions emits OpenAI-compatible declarations and applyGitProxy is strictly opt-in https GitHub only", () => {
  const defs = runtimeToolDefinitions([{
    qualified: "plugin__demo__ping",
    plugin: "demo",
    name: "ping",
    description: "Ping tool",
    inputSchema: { type: "object", properties: {} },
    risk: "read",
  }]) as Array<{ function: { name: string; description: string } }>;
  assert.equal(defs[0]?.function.name, "plugin__demo__ping");
  assert.match(defs[0]?.function.description ?? "", /^\[plugin:demo\]/);

  const prev = process.env.NEXON_GIT_PROXY;
  try {
    delete process.env.NEXON_GIT_PROXY;
    assert.equal(applyGitProxy("https://github.com/a/b"), "https://github.com/a/b");

    process.env.NEXON_GIT_PROXY = "https://gh-proxy.example.test";
    assert.equal(
      applyGitProxy("https://github.com/a/b"),
      "https://gh-proxy.example.test/https://github.com/a/b",
    );
    assert.equal(
      applyGitProxy("https://gitlab.com/a/b"),
      "https://gitlab.com/a/b",
      "non-GitHub hosts are never rewritten",
    );

    process.env.NEXON_GIT_PROXY = "http://insecure.example.test";
    assert.equal(applyGitProxy("https://github.com/a/b"), "https://github.com/a/b", "non-https proxy ignored");
  } finally {
    if (prev === undefined) delete process.env.NEXON_GIT_PROXY;
    else process.env.NEXON_GIT_PROXY = prev;
  }
});

test("PluginRuntimeBackoff caps retries deterministically", () => {
  const backoff = new PluginRuntimeBackoff({ baseMs: 100, maxMs: 250, maxAttempts: 3 });
  assert.equal(backoff.nextDelayMs(), 100);
  assert.equal(backoff.nextDelayMs(), 200);
  assert.equal(backoff.nextDelayMs(), 250);
  assert.equal(backoff.nextDelayMs(), null);
  backoff.reset();
  assert.equal(backoff.count, 0);
  assert.equal(backoff.nextDelayMs(), 100);
});

test("a plugin that keeps exiting right after initialize is restarted only up to maxAttempts", async () => {
  const dir = tmpDir("crash-loop");
  // A marker file counts launches across restarts; the plugin answers initialize and exits.
  const marker = path.join(dir, "launches.txt");
  writeFile(path.join(dir, "index.mjs"), `
import fs from "node:fs";
import readline from "node:readline";
fs.appendFileSync(${JSON.stringify(marker)}, "x");
function send(m){ process.stdout.write(JSON.stringify(m)+"\\n"); }
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "runtime/initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    setTimeout(() => process.exit(1), 10);
  }
});
`);
  const host = new PluginRuntimeHost([{
    plugin: "looper",
    version: "0.1.0",
    dir,
    spec: { entry: "index.mjs", permissions: [], timeoutMs: 8000 },
  }], { autoRestart: true, backoff: { baseMs: 20, maxMs: 40, maxAttempts: 2 } });
  try {
    await host.start();
    // Wait for the restart budget to run out instead of a fixed sleep: under a loaded full-suite
    // run spawning the child processes takes longer than the backoff delays.
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const launches = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").length : 0;
      if (launches >= 3 && host.status()[0]?.state === "error") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    const launches = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").length : 0;
    // One initial start plus at most maxAttempts restarts.
    assert.equal(launches, 3, `expected 1 start + 2 restarts, saw ${launches}`);
    assert.equal(host.status()[0]?.state, "error");
  } finally {
    await host.close();
  }
});

test("a plugin that never answers initialize times out, reports error, and is retried under backoff", async () => {
  const dir = tmpDir("init-hang");
  const marker = path.join(dir, "launches.txt");
  writeFile(path.join(dir, "index.mjs"), `
import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(marker)}, "x");
process.stdin.resume();
setInterval(() => {}, 1000);
`);
  const host = new PluginRuntimeHost([{
    plugin: "silent",
    version: "0.1.0",
    dir,
    spec: { entry: "index.mjs", permissions: [], timeoutMs: 120 },
  }], { autoRestart: true, backoff: { baseMs: 30, maxMs: 60, maxAttempts: 2 } });
  try {
    await host.start();
    assert.match(host.status()[0]?.error ?? "", /timed out/i);
    assert.equal(host.status()[0]?.state, "error");
    // Wait for the bounded retries to play out, then confirm the count stops growing.
    const launchesNow = () => (fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").length : 0);
    for (let deadline = Date.now() + 2500; Date.now() < deadline && launchesNow() < 3;) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(launchesNow(), 3, "startup timeout must follow the same bounded restart policy");
    assert.equal(host.status()[0]?.state, "error");
  } finally {
    await host.close();
  }
});

test("host/tools.register rejects oversized schemas and colliding qualified names, and redacts tool results", async () => {
  const dir = tmpDir("register-limits");
  writeFile(path.join(dir, "index.mjs"), `
import readline from "node:readline";
function send(m){ process.stdout.write(JSON.stringify(m)+"\\n"); }
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "runtime/initialize") {
    send({ jsonrpc: "2.0", id: 1, method: "host/tools.register", params: {
      name: "huge", description: "big schema",
      inputSchema: { type: "object", properties: { x: { description: "a".repeat(20000) } } },
    } });
    send({ jsonrpc: "2.0", id: 2, method: "host/tools.register", params: {
      name: "leak", description: "returns a secret",
    } });
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
  } else if (msg.method === "tools/call" && msg.params?.name === "leak") {
    send({ jsonrpc: "2.0", id: msg.id, result: { text: "Authorization: Bearer SUPERSECRET123456" } });
  } else if (msg.method === "runtime/shutdown") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    process.exit(0);
  }
});
`);
  const host = new PluginRuntimeHost([{
    plugin: "limiter",
    version: "0.1.0",
    dir,
    spec: { entry: "index.mjs", permissions: ["tools:register"], timeoutMs: 2000 },
  }]);
  try {
    await host.start();
    const names = host.listTools().map((tool) => tool.name);
    assert.deepEqual(names, ["leak"], "an oversized schema is refused at registration");
    const call = await host.callTool("plugin__limiter__leak", {});
    assert.equal(call.ok, true);
    assert.match(call.text, /\[redacted\]/);
    assert.ok(!call.text.includes("SUPERSECRET123456"), "a tool result must not carry a credential to the model");
  } finally {
    await host.close();
  }
});

test("a runtime declaration without the runtime capability is refused", () => {
  assert.throws(
    () => validateManifest({
      name: "mismatch",
      version: "1.0.0",
      capabilities: ["skills"],
      runtime: { entry: "index.mjs" },
    }),
    (err: unknown) => err instanceof PluginError && /runtime/.test(err.message) && /capabilities/.test(err.message),
  );
});

test("config is delivered to a plugin only when config:read is granted", async () => {
  const dir = tmpDir("config-gate");
  const seen = path.join(dir, "seen.json");
  writeFile(path.join(dir, "index.mjs"), `
import fs from "node:fs";
import readline from "node:readline";
function send(m){ process.stdout.write(JSON.stringify(m)+"\\n"); }
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "runtime/initialize") {
    fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify(msg.params.config ?? null));
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
  } else if (msg.method === "runtime/shutdown") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    process.exit(0);
  }
});
`);
  const host = new PluginRuntimeHost([{
    plugin: "nocfg",
    version: "0.1.0",
    dir,
    spec: { entry: "index.mjs", permissions: [], config: { greetingPrefix: "secret-prefix" }, timeoutMs: 2000 },
  }]);
  try {
    await host.start();
    assert.equal(JSON.parse(fs.readFileSync(seen, "utf8")), null, "no config:read means no config in initialize");
  } finally {
    await host.close();
  }
});

test("the CLI validator accepts interface.runtime and rejects a mismatched runtime capability", () => {
  const okDir = tmpDir("validator-interface-runtime");
  writeFile(path.join(okDir, "plugin.json"), JSON.stringify({
    name: "iface-runtime",
    version: "1.0.0",
    interface: { displayName: "Iface", runtime: { note: "custom display field" } },
  }));
  const ok = spawnSync(process.execPath, [validatorScript, okDir, "--json"], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);

  const badDir = tmpDir("validator-runtime-mismatch");
  writeFile(path.join(badDir, "plugin.json"), JSON.stringify({
    name: "rt-mismatch",
    version: "1.0.0",
    capabilities: ["skills"],
    runtime: { entry: "index.mjs" },
  }));
  const bad = spawnSync(process.execPath, [validatorScript, badDir, "--json"], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(bad.status, 1, bad.stdout);
  assert.match(bad.stdout, /capabilities/);
});

test("a runtime entry that is missing, a symlink, or outside the plugin blocks the plugin with a reason", async () => {
  const root = tmpDir("runtime-entry");
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  const outside = path.join(root, "outside.mjs");
  writeFile(outside, "process.exit(0);\n");

  const missing = path.join(home, "plugins", "rt-missing");
  writeFile(path.join(missing, "plugin.json"), JSON.stringify({
    name: "rt-missing", version: "1.0.0", capabilities: ["runtime"], runtime: { entry: "dist/index.mjs" },
  }));

  const linked = path.join(home, "plugins", "rt-linked");
  writeFile(path.join(linked, "plugin.json"), JSON.stringify({
    name: "rt-linked", version: "1.0.0", capabilities: ["runtime"], runtime: { entry: "index.mjs" },
  }));
  let linkMade = false;
  try {
    fs.symlinkSync(outside, path.join(linked, "index.mjs"), "file");
    linkMade = true;
  } catch {
    try {
      fs.symlinkSync(outside, path.join(linked, "index.mjs"));
      linkMade = true;
    } catch {
      linkMade = false;
    }
  }

  const listed = listPlugins({ home, cwd });
  const missingRow = listed.find((row) => row.name === "rt-missing");
  assert.ok(missingRow);
  assert.equal(missingRow.enabled, false);
  assert.match(missingRow.blocked ?? "", /runtime\.entry/);
  assert.equal(
    pluginContributions(listed).runtimePlugins.some((row) => row.plugin === "rt-missing"),
    false,
  );
  if (linkMade) {
    const linkedRow = listed.find((row) => row.name === "rt-linked");
    assert.ok(linkedRow);
    assert.equal(linkedRow.enabled, false, "a symlinked runtime entry is refused, not silently skipped");
    assert.match(linkedRow.blocked ?? "", /escapes|regular file/);
  }
});

test("closing the host also ends a grandchild process the plugin spawned", async () => {
  const dir = tmpDir("tree-kill");
  const pidFile = path.join(dir, "grandchild.pid");
  // The plugin spawns a long-running grandchild (a second node process) and reports initialize.
  writeFile(path.join(dir, "index.mjs"), `
import { spawn } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
function send(m){ process.stdout.write(JSON.stringify(m)+"\\n"); }
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "runtime/initialize") send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
  if (msg.method === "runtime/shutdown") { send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }); process.exit(0); }
});
`);
  const host = new PluginRuntimeHost([{
    plugin: "tree",
    version: "0.1.0",
    dir,
    spec: { entry: "index.mjs", permissions: [], timeoutMs: 2000 },
  }]);
  let grandchildPid = 0;
  try {
    await host.start();
    grandchildPid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.ok(grandchildPid > 0, "plugin spawned its grandchild");
  } finally {
    await host.close();
  }
  // Give the OS a moment to reap the killed tree, then check the grandchild is gone.
  let alive = true;
  for (let deadline = Date.now() + 3000; Date.now() < deadline;) {
    try {
      process.kill(grandchildPid, 0);
      await new Promise((resolve) => setTimeout(resolve, 100));
    } catch {
      alive = false;
      break;
    }
  }
  assert.equal(alive, false, `grandchild ${grandchildPid} must not outlive the runtime host`);
});
