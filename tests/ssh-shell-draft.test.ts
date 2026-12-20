import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  ensureSshConnection,
  getSshConnection,
  listSshConnections,
  updateSshConnection,
  verifySshConnection,
} from "../src/ssh-connections.js";
import {
  SSH_PROBE_MARKER,
  buildRemoteCommand,
  probeSshHost,
  runSshCommand,
  type SshRawResult,
  type SshRunner,
} from "../src/ssh-transport.js";
import { WebHub } from "../src/server.js";
import { SessionStore } from "../src/session.js";

/**
 * The remote shell is a property of the saved connection: absent means POSIX, and the
 * command line is built for the shell the connection names. New sessions may draft a
 * connection before they exist; the draft becomes the session's binding at creation.
 */

function tmpHome(prefix = "nexon-ssh-shell-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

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

test("a connection without a shell field is POSIX, byte for byte as before", () => {
  assert.equal(
    buildRemoteCommand("/srv/app", "pwd"),
    "cd -- '/srv/app' && exec bash -lc 'pwd'",
  );
  assert.equal(
    buildRemoteCommand("/srv/app", "pwd", "posix"),
    "cd -- '/srv/app' && exec bash -lc 'pwd'",
  );
  const home = tmpHome();
  try {
    const created = ensureSshConnection(home, "laptop", "/srv/app");
    assert.ok(created);
    assert.equal(created.shell, undefined, "an unsaid shell stays unsaid on disk");
    verifySshConnection(home, created.id);
    const listed = listSshConnections(home);
    assert.equal(listed[0]?.verified, true);
    assert.equal(listed[0]?.shell, undefined);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("cmd and powershell connections build their own directory prefix and never reference bash", () => {
  const cmd = buildRemoteCommand("C:\\srv\\app", "dir", "cmd");
  assert.ok(cmd, "a Windows folder is placeable for cmd");
  assert.match(cmd, /^cd \/d /);
  assert.doesNotMatch(cmd, /bash/);
  assert.match(cmd, /dir/);

  const ps = buildRemoteCommand("C:\\srv\\app", "Get-ChildItem", "powershell");
  assert.ok(ps, "a Windows folder is placeable for powershell");
  assert.match(ps, /Set-Location/);
  assert.doesNotMatch(ps, /bash/);
  assert.match(ps, /Get-ChildItem/);

  // A POSIX folder on a Windows shell, and a relative folder anywhere, still cannot be placed.
  assert.equal(buildRemoteCommand("/srv/app", "dir", "cmd"), null);
  assert.equal(buildRemoteCommand("srv\\app", "dir", "cmd"), null);
  assert.equal(buildRemoteCommand("relative", "pwd", "powershell"), null);
});

test("runSshCommand and the probe carry the connection's shell through", async () => {
  const cmdRun = recorder(raw({}));
  const cmdResult = await runSshCommand("laptop", "C:\\srv\\app", "dir", { runner: cmdRun.runner, shell: "cmd" });
  assert.equal(cmdResult.outcome, "completed");
  assert.match(String(cmdRun.calls[0]?.at(-1)), /cd \/d/);
  assert.doesNotMatch(String(cmdRun.calls[0]?.at(-1)), /bash/);

  const psRun = recorder(raw({ stdout: `${SSH_PROBE_MARKER}\n` }));
  const psProbe = await probeSshHost("laptop", { runner: psRun.runner, shell: "powershell" });
  assert.equal(psProbe.status, "ok");
  assert.match(String(psRun.calls[0]?.at(-1)), /Set-Location/);
  assert.doesNotMatch(String(psRun.calls[0]?.at(-1)), /bash/);
});

test("saving a shell keeps it, changing it repoints the connection, and bogus values are refused", () => {
  const home = tmpHome();
  try {
    const created = ensureSshConnection(home, "laptop", "C:\\srv\\app", undefined, undefined, undefined, undefined, undefined, "powershell");
    assert.ok(created);
    assert.equal(created.shell, "powershell");

    verifySshConnection(home, created.id);
    const kept = updateSshConnection(home, created.id, { name: "Renamed" });
    assert.equal(kept?.shell, "powershell");
    assert.equal(kept?.verified, true, "an unrelated edit keeps the confirmation");

    const repointed = updateSshConnection(home, created.id, { shell: "cmd" });
    assert.equal(repointed?.shell, "cmd");
    assert.equal(repointed?.verified, false, "a shell change is a new destination for confirmation");

    const cleared = updateSshConnection(home, created.id, { shell: "posix", remoteCwd: "/srv/app" });
    assert.equal(cleared?.shell, undefined, "posix is the default and is stored as absent");

    assert.equal(updateSshConnection(home, created.id, { shell: "fish" as never }), null);
    assert.equal(ensureSshConnection(home, "laptop", "/other", undefined, undefined, undefined, undefined, undefined, "tcsh" as never), null);
    assert.equal(getSshConnection(home, created.id)?.shell, undefined);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a session created with a drafted connection is bound to it from the first read", () => {
  const home = tmpHome();
  const cwd = tmpHome("nexon-ssh-draft-cwd-");
  try {
    const connection = ensureSshConnection(home, "laptop", "/srv/app");
    assert.ok(connection);
    const hub = new WebHub({ store: new SessionStore(home) });
    try {
      const created = hub.create(cwd, { sshConnectionId: connection.id });
      const record = hub.store.get(created.id);
      assert.equal(record?.ssh_connection_id, connection.id);
      const state = hub.controller(created.id)?.state();
      assert.equal(state?.ssh_connection?.id, connection.id);

      const local = hub.create(cwd);
      assert.equal(hub.store.get(local.id)?.ssh_connection_id, undefined);

      assert.throws(() => hub.create(cwd, { sshConnectionId: "no-such-connection" }), /not found/i);
    } finally {
      hub.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
