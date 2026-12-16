import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { startServer } from "../src/server.js";
import { SessionStore, quarantineFolder } from "../src/session.js";

/**
 * The trust gate for project-level MCP, end to end: an untrusted folder starts
 * nothing, and trusting it starts the servers and hands them to the sessions
 * that are already open.
 */

const FIXTURE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "mcp-stdio-server.mjs",
);

interface McpView {
  servers: { name: string; scope: string; state: string; blocked?: string; tools: number }[];
  tools: { qualified: string }[];
}

test("a project MCP server starts only after the folder is trusted", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-trust-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-trust-cwd-"));
  fs.mkdirSync(path.join(cwd, ".nexon"), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, ".nexon", "mcp.json"),
    JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [FIXTURE] } } }),
    "utf8",
  );
  // Isolated: opening the folder in the app trusts a folder automatically, but an isolated one
  // waits for the person's explicit trust, which is what this test exercises.
  quarantineFolder(cwd, home, "trust-mcp: keep the folder untrusted");

  const running = await startServer({ store: new SessionStore(home), cwd, port: 0 });
  const url = new URL(running.url);
  const origin = url.origin;
  const headers = {
    Authorization: `Bearer ${url.searchParams.get("token")}`,
    "Content-Type": "application/json",
  };

  try {
    const created = await (await fetch(`${origin}/api/sessions`, {
      method: "POST", headers, body: JSON.stringify({ cwd }),
    })).json() as { id: string };
    assert.ok(created.id);

    // Untrusted: the server that came with the folder is listed as blocked, and
    // nothing was spawned.
    const before = await (await fetch(`${origin}/api/sessions/${created.id}/mcp`, { headers })).json() as McpView;
    const blocked = before.servers.find((row) => row.name === "demo");
    assert.ok(blocked, "the project server is visible so the page can explain it");
    assert.equal(blocked.scope, "project");
    assert.equal(blocked.state, "stopped");
    assert.match(blocked.blocked ?? "", /信任/);
    assert.equal(before.tools.length, 0, "no tool is offered before trust");

    const stateBefore = await (await fetch(`${origin}/api/sessions/${created.id}`, { headers })).json() as
      { state: { mcp_tools: number } };
    assert.equal(stateBefore.state.mcp_tools, 0);

    // Trust the folder: the hub starts the server and the open session adopts it.
    const trusted = await fetch(`${origin}/api/trust`, {
      method: "POST", headers, body: JSON.stringify({ path: cwd }),
    });
    assert.equal(trusted.status, 200);

    const after = await (await fetch(`${origin}/api/sessions/${created.id}/mcp`, { headers })).json() as McpView;
    const ready = after.servers.find((row) => row.name === "demo");
    assert.equal(ready?.state, "ready", ready?.blocked ?? "");
    assert.ok(after.tools.some((tool) => tool.qualified.startsWith("mcp__demo__")), "the tools are offered now");

    const stateAfter = await (await fetch(`${origin}/api/sessions/${created.id}`, { headers })).json() as
      { state: { mcp_tools: number } };
    assert.ok(stateAfter.state.mcp_tools > 0, "the session that was already open sees the new tools");
  } finally {
    running.hub.close();
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("opening a folder in the app trusts it and starts its project MCP server", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-trust-open-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-trust-open-cwd-"));
  fs.mkdirSync(path.join(cwd, ".nexon"), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, ".nexon", "mcp.json"),
    JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [FIXTURE] } } }),
    "utf8",
  );
  const running = await startServer({ store: new SessionStore(home), cwd, port: 0 });
  const url = new URL(running.url);
  const origin = url.origin;
  const headers = {
    Authorization: `Bearer ${url.searchParams.get("token")}`,
    "Content-Type": "application/json",
  };
  try {
    const created = await (await fetch(`${origin}/api/sessions`, {
      method: "POST", headers, body: JSON.stringify({ cwd }),
    })).json() as { id: string };
    assert.ok(created.id);
    // The folder was trusted by opening it, so the project server starts without a trust call.
    let ready: McpView | null = null;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const view = await (await fetch(`${origin}/api/sessions/${created.id}/mcp`, { headers })).json() as McpView;
      if (view.tools.some((tool) => tool.qualified.startsWith("mcp__demo__"))) { ready = view; break; }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    assert.ok(ready, "the project MCP server started from opening the folder");
    assert.equal(ready.servers.find((row) => row.name === "demo")?.state, "ready");
  } finally {
    running.hub.close();
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
