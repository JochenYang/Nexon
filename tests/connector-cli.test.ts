// CLI connector helpers: probe, auth URL extraction, status parsing and logout are exercised with
// an injected exec; one case runs the default exec against the current Node binary.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  LARK_CLI_SPEC,
  defaultCliExec,
  probeCli,
  ensureCliInstalled,
  resolveCliExecutable,
  managedCliDir,
  extractAuthUrl,
  startCliAuth,
  larkNeedsConfig,
  clearWecomCredentials,
  checkCliStatus,
  logoutCli,
  activeCliAuthPids,
  stopActiveCliAuth,
  type CliConnectorSpec,
  type CliExec,
  type CliExecResult,
} from "../src/connectors/cli.js";
import { resolveNpmInvocation, uninstallManagedCli } from "../src/connectors/cli-install.js";

interface Call {
  program: string;
  args: string[];
}

function recordingExec(result: CliExecResult, calls?: Call[]): CliExec {
  return async (program, args) => {
    calls?.push({ program, args });
    return result;
  };
}

const TOKEN = `tok_${"a".repeat(40)}`;

async function withTempHome(fn: (home: string) => Promise<void> | void): Promise<void> {
  const home = mkdtempSync(path.join(tmpdir(), "nexon-cli-home-"));
  try {
    await fn(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function managedShimPath(spec: CliConnectorSpec, home: string): string {
  const binDir = path.join(managedCliDir(spec, home), "node_modules", ".bin");
  const name = process.platform === "win32" ? `${spec.program}.cmd` : spec.program;
  return path.join(binDir, name);
}

/** Create the npm shim a real install would leave behind; returns its path. */
function writeManagedShim(spec: CliConnectorSpec, home: string): string {
  const shim = managedShimPath(spec, home);
  mkdirSync(path.dirname(shim), { recursive: true });
  writeFileSync(shim, "");
  return shim;
}

test("LARK_CLI_SPEC describes the lark-cli commands", () => {
  assert.equal(LARK_CLI_SPEC.program, "lark-cli");
  assert.equal(LARK_CLI_SPEC.packageName, "@larksuite/cli");
  assert.deepEqual(LARK_CLI_SPEC.authArgs, ["auth", "login", "--recommend", "--json"]);
  assert.deepEqual(LARK_CLI_SPEC.statusArgs, ["auth", "status", "--verify", "--json"]);
  assert.deepEqual(LARK_CLI_SPEC.logoutArgs, ["auth", "logout", "--json"]);
  assert.deepEqual(LARK_CLI_SPEC.versionArgs, ["--version"]);
});

test("probeCli reports an installed CLI that meets minVersion", async () => {
  const spec: CliConnectorSpec = { ...LARK_CLI_SPEC, minVersion: "1.0.0" };
  const calls: Call[] = [];
  const exec = recordingExec({ code: 0, stdout: "lark-cli 1.4.2\n", stderr: "" }, calls);
  const result = await probeCli(spec, exec);
  assert.equal(result.ok, true);
  assert.equal(result.installed, true);
  assert.equal(result.version, "1.4.2");
  assert.equal(result.meetsMin, true);
  assert.deepEqual(calls, [{ program: "lark-cli", args: ["--version"] }]);
});

test("probeCli treats a spawn failure as not installed and suggests the managed install command", async () => {
  const exec = recordingExec({
    code: null,
    stdout: "",
    stderr: "spawn lark-cli ENOENT",
  });
  const result = await probeCli(LARK_CLI_SPEC, exec);
  assert.equal(result.ok, false);
  assert.equal(result.installed, false);
  assert.equal(result.managed, false);
  assert.match(result.error ?? "", /管理目录/);
  assert.match(result.error ?? "", /@larksuite\/cli/);
  assert.equal(result.error?.includes("npm install -g"), false);
});

test("probeCli rejects a version below minVersion", async () => {
  const spec: CliConnectorSpec = { ...LARK_CLI_SPEC, minVersion: "1.0.0" };
  const exec = recordingExec({ code: 0, stdout: "v0.9.3\n", stderr: "" });
  const result = await probeCli(spec, exec);
  assert.equal(result.ok, false);
  assert.equal(result.installed, true);
  assert.equal(result.version, "0.9.3");
  assert.equal(result.meetsMin, false);
  assert.match(result.error ?? "", /0\.9\.3/);
  assert.match(result.error ?? "", /@larksuite\/cli/);
  assert.equal(result.error?.includes("npm install -g"), false);
});

test("probeCli accepts an installed CLI without minVersion and does not throw on exec rejection", async () => {
  const spec: CliConnectorSpec = { ...LARK_CLI_SPEC };
  const ok = await probeCli(spec, recordingExec({ code: 0, stdout: "1.0.0", stderr: "" }));
  assert.equal(ok.ok, true);
  assert.equal(ok.installed, true);
  assert.equal(ok.version, "1.0.0");
  const failing: CliExec = async () => {
    throw new Error("spawn exploded");
  };
  const failed = await probeCli(spec, failing);
  assert.equal(failed.ok, false);
  assert.equal(failed.installed, false);
  assert.match(failed.error ?? "", /@larksuite\/cli/);
});

test("probeCli prefers the managed executable when the managed directory is installed", async () => {
  await withTempHome(async (home) => {
    const shim = writeManagedShim(LARK_CLI_SPEC, home);
    const calls: Call[] = [];
    const spec: CliConnectorSpec = { ...LARK_CLI_SPEC, minVersion: "1.0.0" };
    const exec = recordingExec({ code: 0, stdout: "lark-cli 1.4.2\n", stderr: "" }, calls);
    const result = await probeCli(spec, { home, exec });
    assert.equal(result.ok, true);
    assert.equal(result.installed, true);
    assert.equal(result.managed, true);
    assert.equal(result.executable, shim);
    assert.equal(result.version, "1.4.2");
    assert.deepEqual(calls, [{ program: shim, args: ["--version"] }]);
    assert.equal(calls.some((call) => call.program === "lark-cli"), false);
  });
});

test("resolveCliExecutable falls back to PATH when nothing is installed in the managed directory", async () => {
  await withTempHome(async (home) => {
    assert.deepEqual(resolveCliExecutable(LARK_CLI_SPEC, home), {
      executable: "lark-cli",
      managed: false,
    });
    const calls: Call[] = [];
    const exec = recordingExec({ code: 0, stdout: "lark-cli 1.4.2\n", stderr: "" }, calls);
    const result = await probeCli(LARK_CLI_SPEC, { home, exec });
    assert.equal(result.ok, true);
    assert.equal(result.installed, true);
    assert.equal(result.managed, false);
    assert.equal(result.executable, "lark-cli");
    assert.deepEqual(calls, [{ program: "lark-cli", args: ["--version"] }]);
  });
});

test("probeCli reports meetsMin:false for a managed install below the minimum version", async () => {
  await withTempHome(async (home) => {
    writeManagedShim(LARK_CLI_SPEC, home);
    const spec: CliConnectorSpec = { ...LARK_CLI_SPEC, minVersion: "1.0.0" };
    const result = await probeCli(spec, {
      home,
      exec: recordingExec({ code: 0, stdout: "v0.9.3\n", stderr: "" }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.installed, true);
    assert.equal(result.managed, true);
    assert.equal(result.version, "0.9.3");
    assert.equal(result.meetsMin, false);
  });
});

test("ensureCliInstalled installs into the managed directory with --prefix when missing", async () => {
  await withTempHome(async (home) => {
    const calls: Call[] = [];
    const installExec: CliExec = async (program, args) => {
      calls.push({ program, args });
      if (args.includes("install")) {
        assert.ok(args.includes("--prefix"));
        assert.equal(args[args.indexOf("--prefix") + 1], managedCliDir(LARK_CLI_SPEC, home));
        assert.ok(args.some((arg) => arg.startsWith("@larksuite/cli@")));
        assert.ok(args.includes("--no-save"));
        assert.ok(args.includes("--ignore-scripts"));
        writeManagedShim(LARK_CLI_SPEC, home);
        return { code: 0, stdout: "added 1 package", stderr: "" };
      }
      return { code: 0, stdout: "lark-cli 1.5.0\n", stderr: "" };
    };
    const spec: CliConnectorSpec = { ...LARK_CLI_SPEC, minVersion: "1.0.0" };
    const result = await ensureCliInstalled(spec, { home, exec: installExec });
    assert.equal(result.ok, true);
    assert.equal(result.installed, true);
    assert.equal(result.version, "1.5.0");
    assert.equal(result.executable, managedShimPath(spec, home));
    assert.ok(calls.some((call) => call.args.includes("install")));
    assert.equal(calls.some((call) => call.args.includes("-g")), false);
  });
});

test("ensureCliInstalled returns a readable redacted error when npm fails", async () => {
  await withTempHome(async (home) => {
    const calls: Call[] = [];
    const installExec: CliExec = async (program, args) => {
      calls.push({ program, args });
      return { code: 1, stdout: "", stderr: `npm ERR! 401 Unauthorized for token ${TOKEN}` };
    };
    const result = await ensureCliInstalled(LARK_CLI_SPEC, { home, exec: installExec });
    assert.equal(result.ok, false);
    assert.equal(result.installed, false);
    assert.match(result.error ?? "", /安装 @larksuite\/cli 到/);
    assert.match(result.error ?? "", /退出码 1/);
    assert.match(result.error ?? "", /\[redacted\]/);
    assert.equal((result.error ?? "").includes(TOKEN), false);
    assert.ok(calls.some((call) => call.args.includes("install")));
  });
});

test("ensureCliInstalled reuses a managed install that already meets the minimum", async () => {
  await withTempHome(async (home) => {
    const shim = writeManagedShim(LARK_CLI_SPEC, home);
    const calls: Call[] = [];
    const exec: CliExec = async (program, args) => {
      calls.push({ program, args });
      return { code: 0, stdout: "lark-cli 1.5.0\n", stderr: "" };
    };
    const spec: CliConnectorSpec = { ...LARK_CLI_SPEC, minVersion: "1.0.0" };
    const result = await ensureCliInstalled(spec, { home, exec });
    assert.equal(result.ok, true);
    assert.equal(result.version, "1.5.0");
    assert.equal(result.executable, shim);
    assert.deepEqual(calls, [{ program: shim, args: ["--version"] }]);
  });
});

test("extractAuthUrl accepts whitelisted hosts and rejects everything else", () => {
  const hosts = ["open.feishu.cn", "accounts.feishu.cn"];
  assert.equal(
    extractAuthUrl("Open this URL: https://open.feishu.cn/authorize?code=abc&state=1", hosts),
    "https://open.feishu.cn/authorize?code=abc&state=1",
  );
  assert.equal(extractAuthUrl("https://evil.example/authorize?code=abc", hosts), undefined);
  assert.equal(extractAuthUrl("javascript:alert(1) file:///etc/passwd", hosts), undefined);
  assert.equal(extractAuthUrl("https://user@open.feishu.cn/authorize", hosts), undefined);
  assert.equal(extractAuthUrl("https://open.feishu.cn.evil.example/authorize", hosts), undefined);
});

test("extractAuthUrl returns the first whitelisted URL when the text has several", () => {
  const hosts = ["open.feishu.cn", "accounts.feishu.cn"];
  const text = [
    "callback https://evil.example/first is not allowed",
    "open https://accounts.feishu.cn/login?state=1",
    "later https://open.feishu.cn/second",
  ].join("\n");
  assert.equal(
    extractAuthUrl(text, hosts),
    "https://accounts.feishu.cn/login?state=1",
  );
  assert.equal(
    extractAuthUrl("visit (https://open.feishu.cn/auth?t=1).", hosts),
    "https://open.feishu.cn/auth?t=1",
  );
});

test("startCliAuth extracts the authorization URL from stdout", async () => {
  const calls: Call[] = [];
  const exec = recordingExec(
    {
      code: 0,
      stdout: `Login URL: https://open.feishu.cn/auth?state=xyz&code=1\n`,
      stderr: "",
    },
    calls,
  );
  const result = await startCliAuth(LARK_CLI_SPEC, { exec });
  assert.deepEqual(result, {
    ok: true,
    authorizationUrl: "https://open.feishu.cn/auth?state=xyz&code=1",
  });
  assert.deepEqual(calls, [{ program: "lark-cli", args: ["auth", "login", "--recommend", "--json"] }]);
});

test("startCliAuth ignores URLs outside the allowed hosts", async () => {
  const exec = recordingExec({
    code: 0,
    stdout: "Open https://evil.example/auth?state=xyz\n",
    stderr: "",
  });
  const result = await startCliAuth(LARK_CLI_SPEC, { exec });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.error, /未从 lark-cli 的输出中找到授权链接/);
  }
});

test("startCliAuth reports an error and redacts tokens when no URL is printed", async () => {
  const exec = recordingExec({
    code: 1,
    stdout: "",
    stderr: `auth failed for token ${TOKEN}`,
  });
  const result = await startCliAuth(LARK_CLI_SPEC, { exec });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.error, /授权失败/);
    assert.match(result.error, /\[redacted\]/);
    assert.equal(result.error.includes(TOKEN), false);
  }
});

test("startCliAuth redacts a timeout error and mentions the timeout", async () => {
  const exec = recordingExec({
    code: null,
    stdout: "partial output",
    stderr: `command timed out while waiting for ${TOKEN}`,
  });
  const result = await startCliAuth(LARK_CLI_SPEC, { exec, timeoutMs: 50 });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.error, /超时/);
    assert.match(result.error, /\[redacted\]/);
    assert.equal(result.error.includes(TOKEN), false);
  }
});

test("checkCliStatus parses connected JSON, including log lines before the JSON", async () => {
  const calls: Call[] = [];
  const direct = await checkCliStatus(
    LARK_CLI_SPEC,
    recordingExec(
      { code: 0, stdout: JSON.stringify({ authenticated: true, user: { name: "Alice" } }), stderr: "" },
      calls,
    ),
  );
  assert.equal(direct.ok, true);
  assert.equal(direct.state, "connected");
  assert.equal(direct.detail, "Alice");
  assert.deepEqual(calls, [
    { program: "lark-cli", args: ["auth", "status", "--verify", "--json"] },
  ]);

  const withLogs = await checkCliStatus(
    LARK_CLI_SPEC,
    recordingExec({
      code: 0,
      stdout: 'warning: config loaded from ~/.lark\n{"authenticated": true}\n',
      stderr: "",
    }),
  );
  assert.equal(withLogs.ok, true);
  assert.equal(withLogs.state, "connected");
});

test("checkCliStatus reports signed-out for false flags or text output", async () => {
  const fromJson = await checkCliStatus(
    LARK_CLI_SPEC,
    recordingExec({ code: 0, stdout: '{"authenticated": false}', stderr: "" }),
  );
  assert.equal(fromJson.ok, true);
  assert.equal(fromJson.state, "signed-out");

  const fromText = await checkCliStatus(
    LARK_CLI_SPEC,
    recordingExec({ code: 1, stdout: "Not logged in", stderr: "" }),
  );
  assert.equal(fromText.ok, true);
  assert.equal(fromText.state, "signed-out");
});

test("checkCliStatus reports error with redacted stderr when output cannot be parsed", async () => {
  const result = await checkCliStatus(
    LARK_CLI_SPEC,
    recordingExec({
      code: 1,
      stdout: "",
      stderr: `fatal: unexpected response with token ${TOKEN}`,
    }),
  );
  assert.equal(result.ok, false);
  assert.equal(result.state, "error");
  assert.match(result.error ?? "", /\[redacted\]/);
  assert.equal((result.error ?? "").includes(TOKEN), false);
});

test("checkCliStatus reports unverified when the CLI answered without an auth signal", async () => {
  const result = await checkCliStatus(
    LARK_CLI_SPEC,
    recordingExec({ code: 0, stdout: "{}", stderr: "" }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.state, "unverified");
});

test("checkCliStatus reports unconfigured for an explicit not-configured message", async () => {
  const result = await checkCliStatus(
    LARK_CLI_SPEC,
    recordingExec({ code: 0, stdout: "lark-cli is not configured yet", stderr: "" }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.state, "unconfigured");
});

test("logoutCli reports success and failure with redacted output", async () => {
  const calls: Call[] = [];
  const ok = await logoutCli(
    LARK_CLI_SPEC,
    recordingExec({ code: 0, stdout: "logged out", stderr: "" }, calls),
  );
  assert.deepEqual(ok, { ok: true });
  assert.deepEqual(calls, [{ program: "lark-cli", args: ["auth", "logout", "--json"] }]);

  const failed = await logoutCli(
    LARK_CLI_SPEC,
    recordingExec({ code: 1, stdout: "", stderr: `logout failed with ${TOKEN}` }),
  );
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? "", /退出登录失败/);
  assert.match(failed.error ?? "", /\[redacted\]/);
  assert.equal((failed.error ?? "").includes(TOKEN), false);
});

test("logoutCli reports when the spec has no logout command instead of claiming success", async () => {
  const spec: CliConnectorSpec = { ...LARK_CLI_SPEC, logoutArgs: undefined };
  const calls: Call[] = [];
  const result = await logoutCli(
    spec,
    recordingExec({ code: 1, stdout: "", stderr: "should not run" }, calls),
  );
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /不支持命令行退出登录/);
  assert.equal(calls.length, 0);
});

test("defaultCliExec spawns a real process without a shell", async () => {
  const spec: CliConnectorSpec = {
    program: process.execPath,
    packageName: "test-package",
    authArgs: [],
    statusArgs: [],
    versionArgs: ["-e", "console.log('v1.2.3')"],
  };
  const result = await probeCli(spec);
  assert.equal(result.ok, true);
  assert.equal(result.installed, true);
  assert.equal(result.version, "1.2.3");
});

test("defaultCliExec turns a missing executable into a code-null result", async () => {
  const result = await defaultCliExec("nexon-missing-cli-binary", ["--version"], {
    timeoutMs: 2000,
  });
  assert.equal(result.code, null);
  assert.equal(result.stdout, "");
  assert.ok(result.stderr.length > 0);
});

test("defaultCliExec kills a process that exceeds timeoutMs", async () => {
  const startedAt = Date.now();
  const result = await defaultCliExec(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    { timeoutMs: 200 },
  );
  assert.equal(result.code, null);
  assert.match(result.stderr, /超时|timed out/i);
  assert.ok(Date.now() - startedAt < 5000);
});

test("streamCliAuth returns the URL while the login process keeps running and tracks it for cleanup", async () => {
  const script = [
    "process.stdout.write('Login: https://open.feishu.cn/auth?state=abc\\n');",
    "setInterval(() => {}, 1000);",
  ].join(" ");
  const spec: CliConnectorSpec = {
    program: process.execPath,
    packageName: "fake-cli",
    authArgs: ["-e", script],
  };
  const startedAt = Date.now();
  const result = await startCliAuth(spec);
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.authorizationUrl, "https://open.feishu.cn/auth?state=abc");
  assert.ok(Date.now() - startedAt < 5000, "流式命中授权链接后应立即返回，不等子进程退出");
  const pids = activeCliAuthPids();
  assert.ok(pids.length >= 1, "等待浏览器回调的登录进程应被登记");
  assert.ok(stopActiveCliAuth() >= 1, "应能主动回收登录进程");
  assert.deepEqual(activeCliAuthPids(), []);
});

test("wecom, dingtalk and tencent-meeting CLI status parsers recognize their login shapes", async () => {
  const { WECOM_CLI_SPEC, DINGTALK_CLI_SPEC, TMEET_CLI_SPEC } = await import("../src/connectors/cli.js");
  const wecom = await checkCliStatus(WECOM_CLI_SPEC, recordingExec({ code: 0, stdout: "authorized\n", stderr: "" }));
  assert.equal(wecom.state, "connected");
  const dingtalk = await checkCliStatus(DINGTALK_CLI_SPEC, recordingExec({ code: 0, stdout: '{"authenticated":true}\n', stderr: "" }));
  assert.equal(dingtalk.state, "connected");
  const tmeet = await checkCliStatus(TMEET_CLI_SPEC, recordingExec({ code: 0, stdout: "Logged in as user@example.com\n", stderr: "" }));
  assert.equal(tmeet.state, "connected");
  const out = await checkCliStatus(WECOM_CLI_SPEC, recordingExec({ code: 0, stdout: "not authorized\n", stderr: "" }));
  assert.equal(out.state, "signed-out");
});

test("npm installs run through npm's CLI script under node on Windows instead of a .cmd shim", () => {
  const args = ["install", "--prefix", "/tmp/x", "@larksuite/cli@latest"];
  const invocation = resolveNpmInvocation(args);
  if (process.platform === "win32") {
    assert.equal(/\.cmd$/i.test(invocation.program), false, "不能直接用 spawn 启动 .cmd（Windows 会 EINVAL）");
    assert.ok(invocation.args.some((arg) => arg.endsWith("npm-cli.js")), "通过 npm-cli.js 运行 npm");
    assert.deepEqual(invocation.args.slice(-args.length), args);
  } else {
    assert.equal(invocation.program, "npm");
    assert.deepEqual(invocation.args, args);
  }
});

test("larkNeedsConfig reads config show ok and falls back to exit code", async () => {
  const calls: Call[] = [];
  assert.equal(
    await larkNeedsConfig(recordingExec({ code: 0, stdout: JSON.stringify({ ok: false, error: { type: "config" } }), stderr: "" }, calls)),
    true,
  );
  assert.deepEqual(calls, [{ program: "lark-cli", args: ["config", "show"] }]);
  assert.equal(
    await larkNeedsConfig(recordingExec({ code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" })),
    false,
  );
  assert.equal(
    await larkNeedsConfig(recordingExec({ code: 1, stdout: "", stderr: "boom" })),
    true,
  );
});

test("clearWecomCredentials removes the stored account credentials and cache", () => {
  const home = mkdtempSync(path.join(tmpdir(), "nexon-wecom-home-"));
  try {
    const dir = path.join(home, ".config", "wecom");
    mkdirSync(path.join(dir, "cache"), { recursive: true });
    writeFileSync(path.join(dir, "credentials.enc"), "encrypted");
    writeFileSync(path.join(dir, "cache", "catalog.json"), "{}");
    assert.deepEqual(clearWecomCredentials(home), { ok: true });
    assert.equal(existsSync(path.join(dir, "credentials.enc")), false);
    assert.equal(existsSync(path.join(dir, "cache")), false);
    // Nothing stored is still a successful sign-out.
    assert.deepEqual(clearWecomCredentials(home), { ok: true });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("uninstallManagedCli removes only the managed tools directory", () => {
  const home = mkdtempSync(path.join(tmpdir(), "nexon-cli-uninstall-"));
  try {
    const dir = managedCliDir(LARK_CLI_SPEC, home);
    mkdirSync(path.join(dir, "node_modules", ".bin"), { recursive: true });
    writeFileSync(path.join(dir, "node_modules", ".bin", "lark-cli.cmd"), "@echo off\r\n");
    assert.equal(uninstallManagedCli(LARK_CLI_SPEC, home).removed, true);
    assert.equal(existsSync(dir), false);
    // Nothing installed: reported as not removed instead of an error.
    assert.deepEqual(uninstallManagedCli(LARK_CLI_SPEC, home), { removed: false });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("checkCliStatus reads lark identities.status ready as connected and missing ready as signed out", async () => {
  const connected = await checkCliStatus(
    LARK_CLI_SPEC,
    recordingExec({
      code: 0,
      stdout: JSON.stringify({
        identities: { bot: { status: "ready", available: true }, user: { status: "ready", available: true, userName: "Alice" } },
        verified: true,
      }),
      stderr: "",
    }),
  );
  assert.equal(connected.ok, true);
  assert.equal(connected.state, "connected");
  assert.equal(connected.detail, "Alice");
  const signedOut = await checkCliStatus(
    LARK_CLI_SPEC,
    recordingExec({
      code: 0,
      stdout: JSON.stringify({ identities: { user: { status: "expired", available: false } } }),
      stderr: "",
    }),
  );
  assert.equal(signedOut.ok, true);
  assert.equal(signedOut.state, "signed-out");
});

test("checkCliStatus treats a non-zero exit with JSON success fields as an error", async () => {
  const result = await checkCliStatus(
    LARK_CLI_SPEC,
    recordingExec({
      code: 1,
      stdout: JSON.stringify({ authenticated: true, user: { name: "Alice" } }),
      stderr: "token expired",
    }),
  );
  assert.equal(result.ok, false);
  assert.equal(result.state, "error");
  // An explicit signed-out JSON answer still reads as signed out on a non-zero exit.
  const signedOut = await checkCliStatus(
    LARK_CLI_SPEC,
    recordingExec({ code: 1, stdout: JSON.stringify({ authenticated: false }), stderr: "" }),
  );
  assert.equal(signedOut.ok, true);
  assert.equal(signedOut.state, "signed-out");
});
