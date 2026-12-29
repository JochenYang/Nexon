import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { decideBuiltinTool } from "../src/policy.js";
import { WebHub } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import {
  ensureSshConnection, getSshConnection, listSshConnections, noteSshCredentialChanged, recordSshTest, sshConnectionTargetKey, updateSshConnection,
} from "../src/ssh-connections.js";
import { resolveSshHost } from "../src/tools/ssh.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

const usage = { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 };

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("connection metadata persists and updates without marking a repoint", () => {
  const home = tmp("nexon-ssh-meta-");
  try {
    const created = ensureSshConnection(home, "ops@prod.example", "/srv/app", 2222, undefined, "key", undefined, "Prod");
    assert.ok(created);
    const updated = updateSshConnection(home, created.id, {
      group: "Production", tags: ["prod", "web", "prod"], note: "customer app",
    });
    assert.ok(updated);
    assert.equal(updated.group, "Production");
    assert.deepEqual(updated.tags, ["prod", "web"]);
    assert.equal(updated.note, "customer app");
    assert.equal(updated.verified, false);

    const again = updateSshConnection(home, created.id, { note: "" });
    assert.equal(again?.note, undefined, "an empty note is cleared");
    assert.equal(again?.group, "Production");
    assert.equal(listSshConnections(home)[0]?.group, "Production");

    const tested = recordSshTest(home, created.id, "ok");
    assert.equal(tested?.lastTest?.status, "ok");
    assert.equal(getSshConnection(home, created.id)?.lastTest?.status, "ok");
    const failed = recordSshTest(home, created.id, "connection-failed", "no route");
    assert.equal(failed?.lastTest?.status, "connection-failed");
    assert.equal(failed?.lastTest?.detail, "no route");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a connection's test result goes when it is repointed, and a late test never lands on the new host", () => {
  const home = tmp("nexon-ssh-stale-test-");
  try {
    const created = ensureSshConnection(home, "ops@prod.example", "/srv/app", 2222, undefined, "key", undefined, "Prod");
    assert.ok(created);
    const tested = recordSshTest(home, created.id, "ok");
    assert.equal(tested?.lastTest?.status, "ok");
    // A rename or note edit is not a repoint: the result still describes this host.
    const renamed = updateSshConnection(home, created.id, { note: "primary" });
    assert.equal(renamed?.lastTest?.status, "ok");
    // A probe started before the edit must not overwrite after the host changed.
    const staleTarget = sshConnectionTargetKey(getSshConnection(home, created.id)!);
    const repointed = updateSshConnection(home, created.id, { alias: "ops@prod2.example" });
    assert.ok(repointed);
    assert.equal(repointed?.lastTest, undefined, "a result for the old host is cleared on repoint");
    assert.equal(recordSshTest(home, created.id, "failed", "late", staleTarget), null, "a late result is refused");
    assert.equal(getSshConnection(home, created.id)?.lastTest, undefined);
    const fresh = recordSshTest(home, created.id, "ok", undefined, sshConnectionTargetKey(getSshConnection(home, created.id)!));
    assert.equal(fresh?.lastTest?.status, "ok", "a result for the current target is kept");
    // Replacing the stored password makes an earlier test result stale, even on the same host.
    const beforePassword = sshConnectionTargetKey(getSshConnection(home, created.id)!);
    const changed = noteSshCredentialChanged(home, created.id);
    assert.equal(changed?.lastTest, undefined, "a new password clears the old test result");
    assert.equal(recordSshTest(home, created.id, "ok", undefined, beforePassword), null, "a test from the old password is refused");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a session binds several hosts, switches its default, and unbinds one or all", () => {
  const home = tmp("nexon-ssh-bind-home-");
  const cwd = tmp("nexon-ssh-bind-cwd-");
  try {
    const a = ensureSshConnection(home, "a@host-a.example", "/srv/a", undefined, undefined, "key", undefined, "Alpha");
    const b = ensureSshConnection(home, "b@host-b.example", "/srv/b", undefined, undefined, "key", undefined, "Beta");
    const c = ensureSshConnection(home, "c@host-c.example", "/srv/c", undefined, undefined, "key", undefined, "Gamma");
    assert.ok(a && b && c);
    const hub = new WebHub({ store: new SessionStore(home) });
    try {
      const made = hub.create(cwd, { sshConnectionId: a.id, sshCwd: "/srv/a/override" });
      const controller = hub.controller(made.id);
      assert.ok(controller);
      let state = controller.state() as { ssh_bindings?: Array<{ id: string; remoteCwd: string; default: boolean }>; ssh_connection?: { id: string } | null };
      assert.deepEqual(state.ssh_bindings?.map((row) => [row.id, row.remoteCwd, row.default]), [[a.id, "/srv/a/override", true]]);

      assert.equal(controller.addSshBinding(b.id).ok, true);
      assert.equal(controller.addSshBinding(c.id, "/srv/c/other").ok, true);
      assert.equal(controller.addSshBinding("missing").ok, false);
      assert.equal(controller.addSshBinding(b.id, "relative").ok, false);
      state = controller.state() as typeof state;
      assert.deepEqual(state.ssh_bindings?.map((row) => [row.id, row.default]), [[a.id, true], [b.id, false], [c.id, false]]);

      assert.equal(controller.setSshDefault(b.id).ok, true);
      state = controller.state() as typeof state;
      assert.deepEqual(state.ssh_bindings?.map((row) => [row.id, row.default]), [[b.id, true], [c.id, false], [a.id, false]]);
      assert.equal(state.ssh_connection?.id, b.id);
      assert.equal(state.ssh_bindings?.[2]?.remoteCwd, "/srv/a/override", "the old default keeps its folder override");

      assert.equal(controller.removeSshBinding(b.id).ok, true);
      state = controller.state() as typeof state;
      assert.deepEqual(state.ssh_bindings?.map((row) => [row.id, row.default]), [[c.id, true], [a.id, false]]);
      assert.equal(state.ssh_bindings?.[0]?.remoteCwd, "/srv/c/other", "promotion keeps the promoted binding's folder");

      assert.equal(controller.removeSshBinding("not-bound").ok, false);
      assert.equal(controller.setSshCwd("/srv/c/new").ok, true);
      state = controller.state() as typeof state;
      assert.equal(state.ssh_bindings?.[0]?.remoteCwd, "/srv/c/new");
      assert.equal(controller.setSshCwd("relative").ok, false);

      assert.equal(controller.clearSshBindings().ok, true);
      state = controller.state() as typeof state;
      assert.equal(state.ssh_connection, null);
      assert.deepEqual(state.ssh_bindings, []);
    } finally {
      hub.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("the prompt and environment list every bound host and the remote tools resolve by name or fall back to default", async () => {
  const dir = tmp("nexon-ssh-agent-multi-");
  let system = "";
  let tools: string[] = [];
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      system = String(messages[0]?.content ?? "");
      return { content: "done", toolCalls: [], usage };
    },
  };
  const targets = [
    { id: "id-a", name: "Alpha", alias: "a@host-a.example", remoteCwd: "/srv/a", isDefault: true },
    { id: "id-b", name: "Beta", alias: "b@host-b.example", remoteCwd: "/srv/b" },
  ];
  const agent = new Agent({
    sessionDir: path.join(dir, "s"), task: "go", provider,
    configOverride: { workdir: path.join(dir, "work"), maxTurns: 3, stallThreshold: 0 },
    sshTargets: () => targets,
  });
  try {
    tools = (agent as unknown as { tools(): unknown[] }).tools().map((definition) => {
      const fn = (definition as { function?: { name?: string } }).function;
      return fn?.name ?? "";
    });
    await agent.run();
    assert.ok(system.includes("This conversation has 2 SSH hosts bound"));
    assert.ok(system.includes('- default: Alpha ("a@host-a.example"), starting in /srv/a'));
    assert.ok(system.includes('- Beta ("b@host-b.example"), starting in /srv/b'));
    assert.ok(system.includes("ssh_exec, ssh_read and ssh_write"));
    assert.ok(system.includes("Bash and the built-in file tools stay on this computer"));
    assert.ok(tools.includes("ssh_exec") && tools.includes("ssh_read") && tools.includes("ssh_write"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(resolveSshHost(targets, undefined).target?.name, "Alpha");
  assert.equal(resolveSshHost(targets, "beta").target?.id, "id-b");
  assert.equal(resolveSshHost(targets, "id-b").target?.name, "Beta");
  assert.equal(resolveSshHost(targets, "host-b.example").target?.id, "id-b");
  assert.match(resolveSshHost(targets, "missing").error ?? "", /Bound hosts: Alpha, Beta/);
});

test("a bound SSH host does not take over local bash or file tools", async () => {
  const dir = tmp("nexon-ssh-local-bash-");
  let call = 0;
  let toolText = "";
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      call += 1;
      if (call === 1) {
        return { content: null, toolCalls: [{ id: "b1", name: "bash", arguments: { command: "echo local-only-marker", description: "prove local execution" } }], usage };
      }
      const lastTool = [...messages].reverse().find((message) => message.role === "tool");
      toolText = String(lastTool?.content ?? "");
      return { content: "done", toolCalls: [], usage };
    },
  };
  const agent = new Agent({
    sessionDir: path.join(dir, "s"), task: "go", provider,
    configOverride: { workdir: dir, maxTurns: 4, stallThreshold: 0 },
    sshTargets: () => [{ id: "a", name: "Alpha", alias: "a@host-a.example", remoteCwd: "/srv/a", isDefault: true }],
  });
  try {
    await agent.run();
    assert.match(toolText, /local-only-marker/);
    assert.doesNotMatch(toolText, /ssh|connection/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("remote tool policy follows the same credential and mode rules", () => {
  const cwd = "C:/work";
  assert.deepEqual(decideBuiltinTool("ssh_read", { path: "src/app.ts" }, "plan", cwd), { action: "allow" });
  assert.deepEqual(decideBuiltinTool("ssh_read", { path: ".env" }, "full", cwd), { action: "deny", reason: "credential" });
  assert.deepEqual(decideBuiltinTool("ssh_write", { path: "apps/api/.env", content: "x" }, "full", cwd), { action: "deny", reason: "credential" });
  assert.deepEqual(decideBuiltinTool("ssh_exec", { command: "cat .env" }, "full", cwd), { action: "deny", reason: "credential" });
  assert.equal(decideBuiltinTool("ssh_exec", { command: "rm -rf /" }, "full", cwd).action, "deny");
  assert.equal(decideBuiltinTool("ssh_exec", { command: "git status" }, "plan", cwd).action, "deny");
  assert.deepEqual(decideBuiltinTool("ssh_exec", { command: "git status" }, "confirm", cwd), { action: "ask", reason: "confirm" });
  assert.deepEqual(decideBuiltinTool("ssh_exec", { command: "git status" }, "autonomous", cwd), { action: "allow" });
});
