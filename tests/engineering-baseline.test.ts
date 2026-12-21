import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  checkDependencyDeclarations,
  checkDependencyPins,
  isPinnedSpecifier,
} from "../scripts/check-deps.mjs";
import {
  isAllowedTarget,
  isHostAllowed,
  isLoopbackHost,
  NETWORK_BLOCKED_CODE,
  parseAllowlist,
} from "./fixtures/network-guard.js";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const runGatesPath = path.join(repoRoot, "scripts", "run-gates.mjs");
const tsxLoader = pathToFileURL(path.join(repoRoot, "node_modules", "tsx", "dist", "loader.mjs")).href;
const isolationUrl = pathToFileURL(path.join(repoRoot, "tests", "fixtures", "test-isolation.ts")).href;
const guardUrl = pathToFileURL(path.join(repoRoot, "tests", "fixtures", "network-guard.ts")).href;

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

interface NodeResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runNode(args: string[], options: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): NodeResult {
  const result = spawnSync(process.execPath, args, {
    cwd: options.cwd ?? repoRoot,
    env: options.env ?? process.env,
    encoding: "utf8",
    timeout: 120000,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
}

function runWithIsolation(script: string, env: NodeJS.ProcessEnv = {}): NodeResult {
  return runNode(
    ["--import", tsxLoader, "--import", isolationUrl, "--input-type=module", "-e", script],
    { env: { ...process.env, ...env } },
  );
}

test("dependency declaration gate detects undeclared imports and accepts declared ones", () => {
  const root = tempDir("nexon-deps-");
  try {
    fs.mkdirSync(path.join(root, "src", "nested"), { recursive: true });
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({
      dependencies: { yaml: "^2.9.1", "@scope/pkg": "~1.2.3" },
      devDependencies: { typescript: "^5.7.0" },
    }, null, 2));
    fs.writeFileSync(path.join(root, "src", "ok.ts"), [
      'import fs from "node:fs";',
      'import path from "path";',
      'import yaml from "yaml";',
      'import { thing } from "@scope/pkg/subpath";',
      'import type { TypeOnly } from "typescript";',
      'import local from "./local.js";',
      'export { thing, fs, path, yaml, local };',
      "",
    ].join("\n"));
    fs.writeFileSync(path.join(root, "src", "nested", "bad.ts"), [
      'import missing from "not-declared-pkg/subpath";',
      'import type { T } from "also-missing";',
      'export async function load() { return import("dynamic-missing"); }',
      'export { missing };',
      "",
    ].join("\n"));
    fs.writeFileSync(path.join(root, "src", "nested", "runtime-dev.ts"), [
      'import ts from "typescript";',
      "export default ts;",
      "",
    ].join("\n"));

    const issues = checkDependencyDeclarations(root);
    assert.ok(issues.some((issue) => issue.includes("not-declared-pkg") && issue.includes("src/nested/bad.ts")), issues.join("\n"));
    assert.ok(issues.some((issue) => issue.includes("also-missing")), issues.join("\n"));
    assert.ok(issues.some((issue) => issue.includes("dynamic-missing")), issues.join("\n"));
    assert.ok(issues.some((issue) => issue.includes("typescript") && issue.includes("runtime")), issues.join("\n"));
    assert.equal(issues.some((issue) => issue.includes('"yaml"') || issue.includes('"@scope/pkg/subpath"')), false);
    assert.equal(issues.some((issue) => issue.includes('"node:fs"') || issue.includes('"path"') || issue.includes('"./local.js"')), false);
  } finally {
    cleanup(root);
  }

  assert.deepEqual(checkDependencyDeclarations(repoRoot), [], "the repository's own src imports are declared");
});

test("dependency version gate accepts explicit versions and rejects floating or URL specs", () => {
  for (const value of ["1.2.3", "^1.2.3", "~1.2.3", "1.2.3-beta.1", "^1.2.3+build.5"]) {
    assert.equal(isPinnedSpecifier(value), true, value);
  }
  for (const value of ["*", "latest", "1.x", "^1.2", ">=1.2.3", "1.2.3 || 1.2.4", "file:../pkg", "git+https://x.test/r.git", "workspace:*", "npm:other@^1.0.0"]) {
    assert.equal(isPinnedSpecifier(value), false, value);
  }

  const root = tempDir("nexon-pins-");
  try {
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({
      dependencies: {
        good: "^1.2.3",
        exact: "2.0.0",
        floating: "*",
        alias: "npm:other@^1.0.0",
      },
      devDependencies: { tool: ">=3.0.0" },
    }, null, 2));
    const issues = checkDependencyPins(root);
    assert.ok(issues.some((issue) => issue.includes("dependencies.floating")), issues.join("\n"));
    assert.ok(issues.some((issue) => issue.includes("dependencies.alias")), issues.join("\n"));
    assert.ok(issues.some((issue) => issue.includes("devDependencies.tool")), issues.join("\n"));
    assert.equal(issues.some((issue) => issue.includes("dependencies.good") || issue.includes("dependencies.exact")), false);
  } finally {
    cleanup(root);
  }

  assert.deepEqual(checkDependencyPins(repoRoot), [], "the repository's own dependency specs follow the policy");
  const gates = runNode([runGatesPath, "--only", "deps,deps-pinned"]);
  assert.equal(gates.status, 0, gates.stderr);
  assert.match(gates.stdout, /PASS deps/);
  assert.match(gates.stdout, /PASS deps-pinned/);
});

test("test isolation gives each test process a temporary NEXON_HOME and cleans it up", () => {
  const script = `
    import fs from "node:fs";
    const guard = await import(${JSON.stringify(guardUrl)});
    const home = process.env.NEXON_HOME;
    const gitConfig = process.env.GIT_CONFIG_GLOBAL;
    console.log(JSON.stringify({
      home,
      homeExists: Boolean(home) && fs.existsSync(home),
      proxies: ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "NODE_USE_ENV_PROXY"]
        .filter((key) => process.env[key] !== undefined),
      gitConfigGlobal: gitConfig,
      gitConfigExists: Boolean(gitConfig) && fs.existsSync(gitConfig),
      gitConfigSize: Boolean(gitConfig) && fs.existsSync(gitConfig) ? fs.statSync(gitConfig).size : -1,
      gitConfigNoSystem: process.env.GIT_CONFIG_NOSYSTEM,
      gitConfigSystem: process.env.GIT_CONFIG_SYSTEM,
      gitConfigCount: process.env.GIT_CONFIG_COUNT,
      gitConfigParameters: process.env.GIT_CONFIG_PARAMETERS,
      guardInstalled: guard.isNetworkGuardInstalled(),
    }));
  `;
  const polluted = {
    HTTP_PROXY: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9",
    ALL_PROXY: "socks5://127.0.0.1:9",
    NO_PROXY: "example.com",
    http_proxy: "http://127.0.0.1:9",
    https_proxy: "http://127.0.0.1:9",
    all_proxy: "socks5://127.0.0.1:9",
    no_proxy: "example.com",
    NODE_USE_ENV_PROXY: "1",
    GIT_CONFIG_SYSTEM: "C:/caller/gitconfig",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_PARAMETERS: "'core.hooksPath=/tmp/hooks'",
  };

  const result = runWithIsolation(script, polluted);
  assert.equal(result.status, 0, result.stderr);
  const info = JSON.parse(result.stdout.trim().split(/\r?\n/).pop() ?? "{}") as {
    home?: string;
    homeExists: boolean;
    proxies: string[];
    gitConfigGlobal?: string;
    gitConfigExists: boolean;
    gitConfigSize: number;
    gitConfigNoSystem?: string;
    gitConfigSystem?: string;
    gitConfigCount?: string;
    gitConfigParameters?: string;
    guardInstalled: boolean;
  };
  assert.ok(info.home, "NEXON_HOME was set");
  assert.equal(path.basename(info.home!).startsWith("nexon-test-home-"), true, info.home);
  assert.notEqual(path.resolve(info.home!), path.resolve(os.homedir(), ".nexon"));
  assert.equal(info.homeExists, true);
  assert.deepEqual(info.proxies, []);
  assert.ok(info.gitConfigGlobal && path.resolve(info.gitConfigGlobal).startsWith(path.resolve(info.home!)), String(info.gitConfigGlobal));
  assert.equal(info.gitConfigExists, true);
  assert.equal(info.gitConfigSize, 0);
  assert.equal(info.gitConfigNoSystem, "1");
  assert.equal(info.gitConfigSystem, undefined);
  assert.equal(info.gitConfigCount, undefined);
  assert.equal(info.gitConfigParameters, undefined);
  assert.equal(info.guardInstalled, true);
  assert.equal(fs.existsSync(info.home!), false, "the temporary NEXON_HOME is removed when the process exits");

  const released = runWithIsolation(script, { NEXON_TEST_ALLOW_NETWORK: "1" });
  assert.equal(released.status, 0, released.stderr);
  const releasedInfo = JSON.parse(released.stdout.trim().split(/\r?\n/).pop() ?? "{}") as { guardInstalled: boolean; home?: string };
  assert.equal(releasedInfo.guardInstalled, false, "NEXON_TEST_ALLOW_NETWORK=1 disables the guard");
  if (releasedInfo.home) assert.equal(fs.existsSync(releasedInfo.home), false, "the temporary home is still cleaned up");
});

test("offline guard blocks non-loopback fetch/net and allows loopback plus explicit allowlist entries", () => {
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("127.8.9.10"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("[::1]"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("api.localhost"), true);
  assert.equal(isLoopbackHost("example.com"), false);
  assert.equal(isLoopbackHost("10.0.0.1"), false);

  const allowlist = parseAllowlist("api.example.test, blocked.example.test:8443, [2001:db8::1]:9443");
  assert.equal(isHostAllowed("api.example.test", "443", allowlist), true);
  assert.equal(isHostAllowed("blocked.example.test", "8443", allowlist), true);
  assert.equal(isHostAllowed("blocked.example.test", "443", allowlist), false);
  assert.equal(isHostAllowed("2001:db8::1", "9443", allowlist), true);
  assert.equal(isHostAllowed("other.example.test", "443", allowlist), false);
  assert.equal(isHostAllowed("127.0.0.1", "9", []), true);
  assert.equal(isAllowedTarget("api.example.test", "443", { NEXON_TEST_NETWORK_ALLOWLIST: "api.example.test" }), true);
  assert.equal(isAllowedTarget("api.example.test", "443", { NEXON_TEST_NETWORK_ALLOWLIST: "other.example.test" }), false);
  assert.equal(isAllowedTarget("api.example.test", "443", { NEXON_TEST_ALLOW_NETWORK: "1" }), true);

  const script = `
    import http from "node:http";
    import net from "node:net";
    const guard = await import(${JSON.stringify(guardUrl)});
    const results = {};
    const server = http.createServer((req, res) => res.end("ok"));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    try {
      const response = await fetch("http://127.0.0.1:" + port + "/");
      results.loopbackFetch = { status: response.status, body: await response.text() };
    } catch (error) {
      results.loopbackFetch = { error: String(error) };
    }
    try {
      await new Promise((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1", () => { socket.end(); resolve(); });
        socket.on("error", reject);
      });
      results.loopbackNet = "ok";
    } catch (error) {
      results.loopbackNet = { error: String(error) };
    }
    try {
      await fetch("https://blocked.invalid/");
      results.externalFetch = "unexpected-success";
    } catch (error) {
      results.externalFetch = { code: error && error.code, message: String(error && error.message || error) };
    }
    try {
      const socket = net.connect(443, "blocked.invalid");
      socket.on("error", () => {});
      socket.destroy();
      results.externalNet = "unexpected-success";
    } catch (error) {
      results.externalNet = { code: error && error.code, message: String(error && error.message || error) };
    }
    server.close();
    results.blocked = guard.getBlockedRequests().map((entry) => ({ kind: entry.kind, host: entry.host }));
    console.log(JSON.stringify(results));
  `;
  const result = runWithIsolation(script);
  assert.equal(result.status, 0, result.stderr);
  const results = JSON.parse(result.stdout.trim().split(/\r?\n/).pop() ?? "{}") as {
    loopbackFetch: { status?: number; body?: string; error?: string };
    loopbackNet: string | { error: string };
    externalFetch: string | { code?: string; message: string };
    externalNet: string | { code?: string; message: string };
    blocked: Array<{ kind: string; host: string }>;
  };
  assert.deepEqual(results.loopbackFetch, { status: 200, body: "ok" });
  assert.equal(results.loopbackNet, "ok");
  assert.equal(typeof results.externalFetch, "object");
  assert.equal(results.externalFetch.code, NETWORK_BLOCKED_CODE);
  assert.match(results.externalFetch.message, /blocked\.invalid/);
  assert.equal(typeof results.externalNet, "object");
  assert.equal(results.externalNet.code, NETWORK_BLOCKED_CODE);
  assert.match(results.externalNet.message, /blocked\.invalid/);
  assert.deepEqual(results.blocked, [
    { kind: "fetch", host: "blocked.invalid" },
    { kind: "net", host: "blocked.invalid" },
  ]);
});

test("SECURITY.md states the trust boundaries and out-of-scope surface", () => {
  const text = fs.readFileSync(path.join(repoRoot, "SECURITY.md"), "utf8");
  assert.match(text, /no sandbox/i);
  assert.match(text, /trust boundar/i);
  assert.match(text, /out of scope/i);
  assert.match(text, /NEXON_HOME/);
  assert.match(text, /credentials/i);
});
