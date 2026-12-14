import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { SessionStore } from "../src/session.js";
import { startServer } from "../src/server.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

const usage = { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 };

test("a session assigned to an SSH host is saved, shown in its state, and can be taken back", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-ssh-api-"));
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  const post = async (suffix: string, body: unknown = {}) => {
    const res = await fetch(`${url.origin}/api/sessions/${suffix}`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  try {
    const created = await post("", { no_project: true });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const id = String(created.body.id);

    const bad = await post(`${id}/ssh/set`, { alias: "laptop", remote_cwd: "relative/path" });
    assert.equal(bad.status, 400, "a relative folder on the host is refused");

    const set = await post(`${id}/ssh/set`, { alias: "laptop", remote_cwd: "/srv/app" });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    const state = set.body.state as { ssh_connection?: { alias?: unknown; remoteCwd?: unknown; verified?: unknown } | null };
    assert.equal(state.ssh_connection?.alias, "laptop");
    assert.equal(state.ssh_connection?.remoteCwd, "/srv/app");
    assert.equal(state.ssh_connection?.verified, false, "a new connection starts unverified");

    // The connection is global: the registry now holds it for every session.
    const listed = await (await fetch(`${url.origin}/api/ssh-connections`, { headers })).json() as { connections: Array<{ alias: string }> };
    assert.deepEqual(listed.connections.map((row) => row.alias), ["laptop"]);

    const cleared = await post(`${id}/ssh/set`, { alias: "", remote_cwd: "" });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal((cleared.body.state as { ssh_connection?: unknown }).ssh_connection, null, "an empty alias takes the session back to this computer");
    assert.equal(listed.connections.length, 1, "clearing a session does not drop the global connection");

    // A literal destination with a port, as the settings form writes it.
    const literalRes = await fetch(`${url.origin}/api/ssh-connections`, {
      method: "POST", headers, body: JSON.stringify({ alias: "root@192.168.1.100", remote_cwd: "/srv/app", port: 2222 }),
    });
    assert.equal(literalRes.status, 200);
    const literal = await literalRes.json() as { connection: { alias: string; port?: number } };
    assert.equal(literal.connection.alias, "root@192.168.1.100");
    assert.equal(literal.connection.port, 2222);

    const probe = await post(`${id}/ssh/probe`, { alias: "not a host!" });
    assert.equal(probe.status, 200);
    assert.equal(probe.body.status, "invalid", "a name ssh would not accept never reaches ssh");
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a session assigned to an SSH host tells the model where its bash runs", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-ssh-agent-"));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  let system = "";
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      system = String(messages[0]?.content ?? "");
      return { content: "done", toolCalls: [], usage };
    },
  };
  const agent = new Agent({
    sessionDir: path.join(dir, "s"), task: "go", provider,
    configOverride: { workdir: work, maxTurns: 3, stallThreshold: 0 },
    ssh: { alias: "laptop", remoteCwd: "/srv/app" },
  });
  try {
    await agent.run();
    assert.match(system, /runs on the host "laptop" over SSH, starting in \/srv\/app/);
    assert.match(system, /Relative paths are on that host/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
