import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  SSH_PROBE_MARKER,
  buildRemoteCommand,
  classifySshFailure,
  isRemoteCwd,
  posixQuote,
  probeSshHost,
  runSshCommand,
  sshCommandArgs,
  type SshRawResult,
  type SshRunner,
} from "../src/ssh-transport.js";

/**
 * One host, reached the way a person's own `ssh` reaches it: no password prompt, no host key
 * trusted on their behalf, and a command that lands in its folder on the far side. The runner is
 * the seam the tests drive, so every way a connection can fail is named without a network.
 */

function raw(over: Partial<SshRawResult>): SshRawResult {
  return { code: 0, stdout: "", stderr: "", timedOut: false, aborted: false, ...over };
}

function recorder(result: SshRawResult): { runner: SshRunner; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    runner: async (args) => {
      calls.push(args);
      return result;
    },
  };
}

test("a name that is an option, a folder that is not absolute and an empty command never reach ssh", async () => {
  const { runner, calls } = recorder(raw({ code: 0 }));
  for (const alias of ["-oProxyCommand=evil", "../x", "a b", "", "host;rm"]) {
    const result = await runSshCommand(alias, "/srv/app", "pwd", { runner });
    assert.equal(result.outcome, "invalid", alias);
    assert.match(String(result.detail), /not a destination ssh would accept/, alias);
  }
  for (const cwd of ["relative/path", "", "~/project", "/srv/app\nrm -rf /"]) {
    const result = await runSshCommand("laptop", cwd, "pwd", { runner });
    assert.equal(result.outcome, "invalid", cwd);
    assert.equal(result.exitCode, null);
  }
  for (const command of ["", "   ", "x".repeat(100_001)]) {
    const result = await runSshCommand("laptop", "/srv/app", command, { runner });
    assert.equal(result.outcome, "invalid", `command of ${command.length} chars`);
  }
  assert.equal(calls.length, 0, "nothing was started for any of them");
  assert.equal(isRemoteCwd("/"), true);
  assert.equal(isRemoteCwd("/srv/a b"), true);
  assert.equal(isRemoteCwd("srv/app"), false);
});

test("the words every call starts with: no prompt, one attempt, and no host key trusted for the person", () => {
  const args = sshCommandArgs("laptop", "echo hi", { configPath: "/tmp/sshconf" }, 4_500);
  assert.deepEqual(args.slice(0, 12), [
    "-F", "/tmp/sshconf",
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=5",
    "-o", "ConnectionAttempts=1",
    "-o", "StrictHostKeyChecking=yes",
    "-o", "LogLevel=ERROR",
  ]);
  assert.equal(args[args.length - 2], "laptop");
  assert.equal(args[args.length - 1], "echo hi");
  // A longer wait than the call allows is clamped, and a shorter one is rounded up to a second.
  assert.match(sshCommandArgs("laptop", "echo hi", {}, 999_999).join(" "), /ConnectTimeout=600/);
  assert.match(sshCommandArgs("laptop", "echo hi", {}, 1).join(" "), /ConnectTimeout=1/);
});

test("a remote command lands in its folder under a login shell, quoted as one word each", () => {
  assert.equal(posixQuote("plain"), "'plain'");
  assert.equal(posixQuote("it's"), "'it'\\''s'");
  assert.equal(
    buildRemoteCommand("/srv/a b", "echo 'hi there'"),
    "cd -- '/srv/a b' && exec bash -lc 'echo '\\''hi there'\\'''",
  );
  assert.equal(buildRemoteCommand("relative", "pwd"), null);
  assert.equal(buildRemoteCommand("/srv/app", "  "), null);
});

test("a command that ran keeps its own exit code and output, even when it failed there", async () => {
  const { runner, calls } = recorder(raw({ code: 7, stdout: "partial\n", stderr: "no such file\n" }));
  const result = await runSshCommand("laptop", "/srv/app", "make test", { runner });
  assert.equal(result.outcome, "completed");
  assert.equal(result.exitCode, 7);
  assert.equal(result.stdout, "partial\n");
  assert.equal(result.stderr, "no such file\n");
  assert.equal(calls[0]?.at(-1), "cd -- '/srv/app' && exec bash -lc 'make test'");
  assert.equal(result.failure, undefined);
});

test("a connection that never happened is its own outcome, and reads why", async () => {
  const cases: Array<[string, "dns" | "auth" | "host-key" | "timeout" | "unreachable" | "connection-failed", string]> = [
    ["ssh: Could not resolve hostname nowhere.internal: Name or service not known", "dns", "could not be resolved"],
    ["Permission denied (publickey,password).", "auth", "refused the key"],
    ["Host key verification failed.", "host-key", "not trusted yet"],
    ["ssh: connect to host 10.0.0.9 port 22: Connection timed out", "timeout", "did not answer"],
    ["ssh: connect to host 10.0.0.9 port 22: Connection refused", "unreachable", "could not be reached"],
    ["Connection closed by remote host", "connection-failed", "the connection failed"],
    ["kex_exchange_identification: read: Connection reset by peer", "connection-failed", "the connection failed"],
  ];
  for (const [stderr, kind, words] of cases) {
    assert.equal(classifySshFailure(stderr), kind, stderr);
    const { runner } = recorder(raw({ code: 255, stderr: `${stderr}\n` }));
    const result = await runSshCommand("laptop", "/srv/app", "pwd", { runner });
    assert.equal(result.outcome, "connection-failed", stderr);
    assert.equal(result.failure, kind, stderr);
    assert.equal(result.exitCode, null, stderr);
    assert.match(String(result.detail), new RegExp(words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), stderr);
  }
});

test("a remote command that exits 255 is its own answer, not a failed connection", async () => {
  const { runner } = recorder(raw({ code: 255, stdout: "", stderr: "value out of range\n" }));
  const result = await runSshCommand("laptop", "/srv/app", "exit 255", { runner });
  assert.equal(result.outcome, "completed");
  assert.equal(result.exitCode, 255);
});

test("a probe is ok only when the host ran the marker command", async () => {
  const ok = recorder(raw({ code: 0, stdout: `${SSH_PROBE_MARKER}\n` }));
  const good = await probeSshHost("laptop", { runner: ok.runner });
  assert.equal(good.status, "ok");
  assert.match(String(ok.calls[0]?.at(-1)), new RegExp(SSH_PROBE_MARKER));
  assert.match(String(ok.calls[0]?.join(" ")), /BatchMode=yes/);

  const other = recorder(raw({ code: 0, stdout: "someone else's banner\n" }));
  assert.equal((await probeSshHost("laptop", { runner: other.runner })).status, "failed");

  const refused = recorder(raw({ code: 255, stderr: "Permission denied (publickey).\n" }));
  assert.equal((await probeSshHost("laptop", { runner: refused.runner })).status, "auth-failed");

  const untrusted = recorder(raw({ code: 255, stderr: "Host key verification failed.\n" }));
  assert.equal((await probeSshHost("laptop", { runner: untrusted.runner })).status, "host-key-unverified");
});

test("a timeout and a stop are reported as themselves, and a missing ssh is unavailable", async () => {
  const slow = recorder(raw({ code: null, timedOut: true }));
  const timed = await runSshCommand("laptop", "/srv/app", "sleep 60", { runner: slow.runner, timeoutMs: 2_000 });
  assert.equal(timed.outcome, "timeout");
  assert.match(String(timed.detail), /no answer within 2s/);
  assert.equal((await probeSshHost("laptop", { runner: slow.runner })).status, "timeout");

  const stopped = recorder(raw({ code: null, aborted: true }));
  assert.equal((await runSshCommand("laptop", "/srv/app", "sleep 60", { runner: stopped.runner })).outcome, "aborted");

  const controller = new AbortController();
  controller.abort();
  const never = recorder(raw({ code: 0 }));
  const before = await runSshCommand("laptop", "/srv/app", "pwd", { runner: never.runner, signal: controller.signal });
  assert.equal(before.outcome, "aborted");
  assert.equal(never.calls.length, 0, "a call stopped before it started does not start");

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-ssh-transport-"));
  try {
    const missing = await runSshCommand("laptop", "/srv/app", "pwd", { sshPath: path.join(home, "no-such-ssh") });
    assert.equal(missing.outcome, "unavailable");
    assert.match(String(missing.detail), /could not be started/);
    assert.equal((await probeSshHost("laptop", { sshPath: path.join(home, "no-such-ssh") })).status, "unavailable");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a runner that throws is unavailable, not a thrown turn", async () => {
  const runner: SshRunner = async () => { throw new Error("spawn exploded"); };
  const result = await runSshCommand("laptop", "/srv/app", "pwd", { runner });
  assert.equal(result.outcome, "unavailable");
  assert.match(String(result.detail), /spawn exploded/);
});
