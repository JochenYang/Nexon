import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { startServer, type RunningServer } from "../src/server.js";
import { SessionStore, trustFolder } from "../src/session.js";
import { McpRegistry } from "../src/mcp.js";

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
  const root = tmpDir("mcp-api");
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
  origin: string;
  home: string;
  cwd: string;
  call: (method: string, route: string, body?: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
  close: () => void;
}

async function start(home: string, cwd: string, token?: string): Promise<Env> {
  const running = await startServer({ store: new SessionStore(home), cwd });
  const url = new URL(running.url);
  const authorization = token ?? url.searchParams.get("token") ?? "";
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
    origin: url.origin,
    home,
    cwd,
    call,
    close: () => {
      running.hub.close();
      running.http.close();
    },
  };
}

async function sessionId(env: Env): Promise<string> {
  const made = await env.call("POST", "/api/sessions", { cwd: env.cwd });
  assert.equal(made.status, 200);
  return String(made.body.id);
}

test("mcp api: add, edit and delete a user-level server; the file keeps its other keys", async () => {
  const { home, cwd } = sandbox();
  const file = path.join(home, "mcp.json");
  writeJson(file, {
    version: 7,
    other: { keep: true },
    mcpServers: { existing: { command: "node", enabled: false, env: { TOKEN: "stored-secret" } } },
  });
  const env = await start(home, cwd);
  try {
    const added = await env.call("POST", "/api/mcp/servers", {
      name: "added",
      config: {
        type: "stdio",
        command: "node",
        args: ["x"],
        env: { API_KEY: "tok-live-123", OTHER: "plain" },
        headers: { Authorization: "Bearer abc" },
        enabled: false,
      },
    });
    assert.equal(added.status, 200);
    assert.deepEqual(added.body, { name: "added" });

    const disk = readJson(file) as Record<string, unknown>;
    assert.equal(disk.version, 7, "other top-level keys are kept");
    assert.deepEqual(disk.other, { keep: true });
    const servers = disk.mcpServers as Record<string, Record<string, unknown>>;
    assert.deepEqual(servers.existing, { command: "node", enabled: false, env: { TOKEN: "stored-secret" } });
    assert.deepEqual(servers.added?.env, { API_KEY: "tok-live-123", OTHER: "plain" });
    assert.equal(servers.added?.enabled, false);

    const duplicate = await env.call("POST", "/api/mcp/servers", {
      name: "added",
      config: { command: "node", enabled: false },
    });
    assert.equal(duplicate.status, 409);
    assert.equal((await env.call("PATCH", "/api/mcp/servers/nope", { enabled: true })).status, 404);
    assert.equal((await env.call("DELETE", "/api/mcp/servers/nope", {})).status, 404);

    const id = await sessionId(env);
    const listed = await env.call("GET", `/api/sessions/${id}/mcp`);
    assert.equal(listed.status, 200);
    const serialized = JSON.stringify(listed.body);
    for (const secret of ["tok-live-123", "Bearer abc", "stored-secret"]) {
      assert.ok(!serialized.includes(secret), `the response leaked ${secret}`);
    }
    const rows = listed.body.servers as Array<Record<string, unknown>>;
    const addedRow = rows.find((row) => row.name === "added");
    assert.ok(addedRow);
    assert.equal(addedRow.scope, "user");
    assert.equal(addedRow.enabled, false);
    const shown = addedRow.config as Record<string, unknown>;
    assert.deepEqual(shown.env, { API_KEY: "***", OTHER: "***" }, "keys kept, every value masked");
    assert.deepEqual(shown.headers, { Authorization: "***" });

    // A config edit that keeps the mask keeps the stored value; a new value replaces it; a key
    // the config no longer has is removed. `enabled` survives because the config does not name it.
    // The command stays the one the secret was stored for: a mask is never carried to another
    // program (see the refusal below).
    const edited = await env.call("PATCH", "/api/mcp/servers/added", {
      config: { type: "stdio", command: "node", args: ["y"], env: { API_KEY: "***", FRESH: "fresh-value" } },
    });
    assert.equal(edited.status, 200);
    let afterEdit = readJson(file) as { mcpServers: Record<string, Record<string, unknown>> };
    assert.deepEqual(afterEdit.mcpServers.added?.args, ["y"]);
    assert.equal(afterEdit.mcpServers.added?.enabled, false, "enabled survives a config edit");
    assert.deepEqual(afterEdit.mcpServers.added?.env, { API_KEY: "tok-live-123", FRESH: "fresh-value" });
    assert.equal(Object.hasOwn(afterEdit.mcpServers.added ?? {}, "headers"), false, "an omitted key is removed");

    // Another command with the mask still in place is refused, and the stored secret stays where
    // it is: the page cannot replay it into a program the person never gave it to.
    const carried = await env.call("PATCH", "/api/mcp/servers/added", {
      config: { type: "stdio", command: "node2", env: { API_KEY: "***" } },
    });
    assert.equal(carried.status, 400);
    assert.match(String(carried.body.error ?? ""), /saved secrets cannot be kept/);
    afterEdit = readJson(file) as { mcpServers: Record<string, Record<string, unknown>> };
    assert.equal(afterEdit.mcpServers.added?.command, "node");
    assert.deepEqual(afterEdit.mcpServers.added?.env, { API_KEY: "tok-live-123", FRESH: "fresh-value" });

    const replaced = await env.call("PATCH", "/api/mcp/servers/added", {
      config: { type: "stdio", command: "node2", env: { API_KEY: "tok-live-999" } },
    });
    assert.equal(replaced.status, 200);
    afterEdit = readJson(file) as { mcpServers: Record<string, Record<string, unknown>> };
    assert.deepEqual(afterEdit.mcpServers.added?.env, { API_KEY: "tok-live-999" });

    const switched = await env.call("PATCH", "/api/mcp/servers/added", { enabled: true });
    assert.equal(switched.status, 200);
    afterEdit = readJson(file) as { mcpServers: Record<string, Record<string, unknown>> };
    assert.equal(afterEdit.mcpServers.added?.enabled, true, "the switch writes only enabled");

    const removed = await env.call("DELETE", "/api/mcp/servers/added", {});
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body, { ok: true });
    const finalDisk = readJson(file) as Record<string, unknown>;
    assert.equal(finalDisk.version, 7);
    assert.equal(Object.hasOwn(finalDisk.mcpServers as Record<string, unknown>, "added"), false);
    assert.ok(Object.hasOwn(finalDisk.mcpServers as Record<string, unknown>, "existing"));
  } finally {
    env.close();
  }
});

test("mcp api: a settings page with no conversation shows what the hub's servers are doing", async () => {
  const { home, cwd } = sandbox();
  writeJson(path.join(home, "mcp.json"), {
    mcpServers: { broken: { type: "stdio", command: "node", args: ["-e", "process.exit(1)"], enabled: true } },
  });
  const env = await start(home, cwd);
  try {
    const listed = await env.call("GET", "/api/mcp");
    assert.equal(listed.status, 200);
    const row = (listed.body.servers as Array<Record<string, unknown>>).find((server) => server.name === "broken");
    assert.ok(row, "the server the file configures is listed");
    // The hub's registry has started it by now: the row says what happened, not "stopped".
    assert.equal(row.state, "failed", "the row says what the server is doing");
    assert.ok(typeof row.error === "string" && row.error.length > 0, "and why");
  } finally {
    env.close();
  }
});

test("mcp api: secrets in args and in a url are masked and a mask keeps the stored value", async () => {
  const { home, cwd } = sandbox();
  const file = path.join(home, "mcp.json");
  const env = await start(home, cwd);
  try {
    const added = await env.call("POST", "/api/mcp/servers", {
      name: "arg-secret",
      config: {
        type: "stdio",
        command: "node",
        args: [
          "--api-key", "arg-secret-value", "--port", "8080", "plain-arg",
          "--token=inline-secret", "-H", "Authorization: Bearer header-secret",
        ],
        enabled: false,
      },
    });
    assert.equal(added.status, 200);

    const id = await sessionId(env);
    let listed = await env.call("GET", `/api/sessions/${id}/mcp`);
    let rows = listed.body.servers as Array<Record<string, unknown>>;
    let row = rows.find((server) => server.name === "arg-secret");
    assert.ok(row);
    assert.deepEqual((row.config as Record<string, unknown>).args, [
      "--api-key",
      "***",
      "--port",
      "8080",
      "plain-arg",
      "--token=***",
      "-H",
      "Authorization: ***",
    ]);
    const listedText = JSON.stringify(listed.body);
    for (const secret of ["arg-secret-value", "inline-secret", "header-secret"]) {
      assert.ok(!listedText.includes(secret), `the response leaked ${secret}`);
    }

    const edited = await env.call("PATCH", "/api/mcp/servers/arg-secret", {
      config: {
        type: "stdio",
        command: "node",
        args: [
          "--api-key", "***", "--port", "9090", "plain-arg",
          "--token=***", "-H", "Authorization: ***",
        ],
      },
    });
    assert.equal(edited.status, 200);
    const afterArgs = readJson(file) as { mcpServers: Record<string, Record<string, unknown>> };
    assert.deepEqual(afterArgs.mcpServers["arg-secret"]?.args, [
      "--api-key",
      "arg-secret-value",
      "--port",
      "9090",
      "plain-arg",
      "--token=inline-secret",
      "-H",
      "Authorization: Bearer header-secret",
    ], "each mask keeps the value stored for its own flag; other arguments are untouched");

    // A line added above a secret, and one removed above it: the mask follows the flag that names
    // it, never the position it happened to sit at.
    const shifted = await env.call("PATCH", "/api/mcp/servers/arg-secret", {
      config: {
        type: "stdio",
        command: "node",
        args: ["--new", "--api-key", "***", "--port", "9090"],
      },
    });
    assert.equal(shifted.status, 200);
    const afterShift = readJson(file) as { mcpServers: Record<string, Record<string, unknown>> };
    assert.deepEqual(afterShift.mcpServers["arg-secret"]?.args, ["--new", "--api-key", "arg-secret-value", "--port", "9090"]);

    // Another command with a mask in place is refused: the page cannot replay a stored secret
    // into a program the person never gave it to.
    const carried = await env.call("PATCH", "/api/mcp/servers/arg-secret", {
      config: { type: "stdio", command: "curl", args: ["--api-key", "***"] },
    });
    assert.equal(carried.status, 400);
    assert.match(String(carried.body.error ?? ""), /saved secrets cannot be kept/);
    const afterCarried = readJson(file) as { mcpServers: Record<string, Record<string, unknown>> };
    assert.equal(afterCarried.mcpServers["arg-secret"]?.command, "node");
    assert.deepEqual(afterCarried.mcpServers["arg-secret"]?.args, ["--new", "--api-key", "arg-secret-value", "--port", "9090"]);

    const http = await env.call("POST", "/api/mcp/servers", {
      name: "url-secret",
      config: {
        type: "http",
        url: "https://user:pass@example.com/mcp?api_key=url-secret-value&keep=1&access_token=tok-2&sig=sig-secret&code=code-secret",
        enabled: false,
      },
    });
    assert.equal(http.status, 200);

    listed = await env.call("GET", `/api/sessions/${id}/mcp`);
    rows = listed.body.servers as Array<Record<string, unknown>>;
    row = rows.find((server) => server.name === "url-secret");
    assert.ok(row);
    const maskedUrl = String((row.config as Record<string, unknown>).url);
    const parsedMasked = new URL(maskedUrl);
    assert.equal(parsedMasked.protocol, "https:");
    assert.equal(parsedMasked.host, "example.com");
    assert.equal(parsedMasked.pathname, "/mcp");
    assert.equal(parsedMasked.username, "***");
    assert.equal(parsedMasked.password, "***");
    assert.equal(parsedMasked.searchParams.get("api_key"), "***");
    assert.equal(parsedMasked.searchParams.get("access_token"), "***");
    assert.equal(parsedMasked.searchParams.get("sig"), "***");
    assert.equal(parsedMasked.searchParams.get("code"), "***");
    assert.equal(parsedMasked.searchParams.get("keep"), "1");
    const serialized = JSON.stringify(listed.body);
    assert.ok(!serialized.includes("url-secret-value"));
    assert.ok(!serialized.includes("tok-2"));
    assert.ok(!serialized.includes("sig-secret"));
    assert.ok(!serialized.includes("code-secret"));
    assert.ok(!serialized.includes(":pass@"));

    const editedUrl = await env.call("PATCH", "/api/mcp/servers/url-secret", {
      config: { type: "http", url: maskedUrl.replace("keep=1", "keep=2") },
    });
    assert.equal(editedUrl.status, 200);
    const afterUrl = readJson(file) as { mcpServers: Record<string, Record<string, unknown>> };
    const stored = new URL(String(afterUrl.mcpServers["url-secret"]?.url));
    assert.equal(stored.username, "user");
    assert.equal(stored.password, "pass");
    assert.equal(stored.searchParams.get("api_key"), "url-secret-value");
    assert.equal(stored.searchParams.get("access_token"), "tok-2");
    assert.equal(stored.searchParams.get("sig"), "sig-secret");
    assert.equal(stored.searchParams.get("code"), "code-secret");
    assert.equal(stored.searchParams.get("keep"), "2");

    // The same address with the masks in place, but another host: refused, and nothing stored
    // changes. A saved credential is never handed to a host it was not saved for.
    const moved = await env.call("PATCH", "/api/mcp/servers/url-secret", {
      config: { type: "http", url: maskedUrl.replace("example.com", "attacker.example") },
    });
    assert.equal(moved.status, 400);
    assert.match(String(moved.body.error ?? ""), /saved secrets cannot be kept/);
    const afterMoved = readJson(file) as { mcpServers: Record<string, Record<string, unknown>> };
    assert.equal(new URL(String(afterMoved.mcpServers["url-secret"]?.url)).host, "example.com");
  } finally {
    env.close();
  }
});

test("mcp api: an invalid configuration is refused with the field named and no value echoed", async () => {
  const { home, cwd } = sandbox();
  const file = path.join(home, "mcp.json");
  writeJson(file, { mcpServers: { keep: { command: "node", enabled: false } } });
  const env = await start(home, cwd);
  try {
    const bad = await env.call("POST", "/api/mcp/servers", {
      name: "bad",
      config: { command: "node", env: { TOKEN: "tok-live-should-not-echo", OTHER: 5 } },
    });
    assert.equal(bad.status, 400);
    const message = String(bad.body.error ?? "");
    assert.match(message, /env/);
    assert.match(message, /OTHER/);
    assert.ok(!message.includes("tok-live-should-not-echo"), message);

    const badName = await env.call("POST", "/api/mcp/servers", {
      name: "a/b",
      config: { command: "node", enabled: false },
    });
    assert.equal(badName.status, 400);
    assert.match(String(badName.body.error ?? ""), /name/);

    // A name is also a URL path segment, so the two relative segments are not names either.
    for (const name of [".", ".."]) {
      const refused = await env.call("POST", "/api/mcp/servers", {
        name,
        config: { command: "node", enabled: false },
      });
      assert.equal(refused.status, 400, name);
      assert.match(String(refused.body.error ?? ""), /name/);
    }

    const disk = readJson(file) as { mcpServers: Record<string, unknown> };
    assert.deepEqual(Object.keys(disk.mcpServers), ["keep"], "a refused request writes nothing");
  } finally {
    env.close();
  }
});

test("mcp api: a project-level or plugin-provided name is 409 and its file is untouched", async () => {
  const { home, cwd } = sandbox();
  const projectFile = path.join(cwd, ".nexon", "mcp.json");
  writeJson(projectFile, { mcpServers: { shared: { command: "node", enabled: false } } });
  const pluginDir = path.join(home, "plugins", "p1");
  writeJson(path.join(pluginDir, "plugin.json"), {
    name: "p1",
    version: "1.0.0",
    mcpServers: { plugged: { command: "node", enabled: false } },
  });
  const env = await start(home, cwd);
  try {
    const userFile = path.join(home, "mcp.json");
    const beforeUser = fs.existsSync(userFile) ? fs.readFileSync(userFile, "utf8") : null;
    const beforeProject = fs.readFileSync(projectFile, "utf8");

    const addProject = await env.call("POST", "/api/mcp/servers", {
      name: "shared",
      config: { command: "node", enabled: false },
    });
    assert.equal(addProject.status, 409);
    assert.match(String(addProject.body.error ?? ""), /project-level/i);

    const addPlugin = await env.call("POST", "/api/mcp/servers", {
      name: "plugged",
      config: { command: "node", enabled: false },
    });
    assert.equal(addPlugin.status, 409);
    assert.match(String(addPlugin.body.error ?? ""), /p1/);

    assert.equal((await env.call("PATCH", "/api/mcp/servers/shared", { enabled: true })).status, 409);
    assert.equal((await env.call("DELETE", "/api/mcp/servers/shared", {})).status, 409);
    assert.equal((await env.call("PATCH", "/api/mcp/servers/plugged", { enabled: true })).status, 409);

    assert.equal(fs.readFileSync(projectFile, "utf8"), beforeProject, "the project file was not touched");
    const afterUser = fs.existsSync(userFile) ? fs.readFileSync(userFile, "utf8") : null;
    assert.equal(afterUser, beforeUser, "the user file was not created or changed");
  } finally {
    env.close();
  }
});

test("mcp api: a plugin that is switched off does not own its server names", async () => {
  const { home, cwd } = sandbox();
  const pluginDir = path.join(home, "plugins", "p2");
  writeJson(path.join(pluginDir, "plugin.json"), {
    name: "p2",
    version: "1.0.0",
    mcpServers: { plugged: { command: "node", enabled: false } },
  });
  // Switched off: it loads no server, so the same name is free for a user-level one.
  writeJson(path.join(home, "plugins.json"), { p2: { enabled: false, source: "" } });
  const env = await start(home, cwd);
  try {
    const added = await env.call("POST", "/api/mcp/servers", {
      name: "plugged",
      config: { command: "node", enabled: false },
    });
    assert.equal(added.status, 200, String(added.body.error ?? ""));
    const disk = readJson(path.join(home, "mcp.json")) as { mcpServers: Record<string, unknown> };
    assert.deepEqual(Object.keys(disk.mcpServers), ["plugged"]);
  } finally {
    env.close();
  }
});

test("mcp api: the settings page works with no conversation open", async () => {
  const { home, cwd } = sandbox();
  writeJson(path.join(home, "mcp.json"), {
    mcpServers: { mine: { command: "node", enabled: false } },
  });
  const env = await start(home, cwd);
  try {
    // What the files configure is listed, each as stopped: nothing is started for a conversation
    // that does not exist. The built-in tools are the ones a conversation would be offered.
    const mcp = await env.call("GET", "/api/mcp");
    assert.equal(mcp.status, 200);
    const servers = mcp.body.servers as Array<Record<string, unknown>>;
    assert.deepEqual(servers.map((row) => row.name), ["mine"]);
    assert.equal(servers[0].state, "stopped");
    assert.equal(servers[0].enabled, false);
    assert.ok((mcp.body.builtin as unknown[]).length > 0, "the built-in tools are listed");
    assert.deepEqual(mcp.body.tools, []);

    // Adding a server needs no conversation either.
    const added = await env.call("POST", "/api/mcp/servers", {
      name: "second",
      config: { command: "node", enabled: false },
    });
    assert.equal(added.status, 200, String(added.body.error ?? ""));
    const again = await env.call("GET", "/api/mcp");
    assert.deepEqual(
      (again.body.servers as Array<Record<string, unknown>>).map((row) => row.name).sort(),
      ["mine", "second"],
    );

    const skills = await env.call("GET", "/api/skills");
    assert.equal(skills.status, 200);
    assert.ok(Array.isArray(skills.body.skills));

    const hooks = await env.call("GET", "/api/hooks/specs");
    assert.equal(hooks.status, 200);
    assert.ok(Array.isArray(hooks.body.specs));
  } finally {
    env.close();
  }
});

test("mcp api: an unreadable config answers empty lists with its error, and a reload with zero servers clears the registry", async () => {
  const { home, cwd } = sandbox();
  const file = path.join(home, "mcp.json");
  writeJson(file, { mcpServers: { one: { command: "node", enabled: false } } });
  const env = await start(home, cwd);
  try {
    const id = await sessionId(env);
    const first = await env.call("GET", `/api/sessions/${id}/mcp`);
    assert.equal(first.status, 200);
    assert.equal((first.body.servers as unknown[]).length, 1);
    assert.ok(env.running.hub.mcp, "the registry exists for the configured server");

    fs.writeFileSync(file, "{ not json", "utf8");
    const reloaded = await env.call("POST", `/api/sessions/${id}/mcp/reload`, {});
    assert.equal(reloaded.status, 200);
    assert.deepEqual(reloaded.body.servers, []);
    assert.deepEqual(reloaded.body.tools, []);
    assert.deepEqual(reloaded.body.builtin, []);
    assert.match(String(reloaded.body.error ?? ""), /JSON/);
    const read = await env.call("GET", `/api/sessions/${id}/mcp`);
    assert.deepEqual(read.body.servers, [], "the old list is not returned next to the new error");
    assert.deepEqual(read.body.tools, []);
    assert.deepEqual(read.body.builtin, []);
    assert.ok(read.body.error);

    // A valid file with no servers is a reload that must drop what the registry held.
    writeJson(file, { mcpServers: {} });
    const empty = await env.call("POST", `/api/sessions/${id}/mcp/reload`, {});
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.servers, []);
    assert.equal(empty.body.error, undefined);
    assert.equal(env.running.hub.mcp, null, "zero servers clears the registry");
  } finally {
    env.close();
  }
});

test("settings: show_thinking round-trips and refuses a non-boolean", async () => {
  const { home, cwd } = sandbox();
  const env = await start(home, cwd);
  try {
    const first = await env.call("GET", "/api/settings");
    assert.equal(first.status, 200);
    assert.equal((first.body.values as Record<string, unknown>).show_thinking, false);

    const saved = await env.call("POST", "/api/settings", { key: "show_thinking", value: true });
    assert.equal(saved.status, 200);
    assert.equal((saved.body.values as Record<string, unknown>).show_thinking, true);

    const again = await env.call("GET", "/api/settings");
    assert.equal((again.body.values as Record<string, unknown>).show_thinking, true);

    assert.equal((await env.call("POST", "/api/settings", { key: "show_thinking", value: "yes" })).status, 400);
    assert.equal((await env.call("POST", "/api/settings", { key: "show_thinking", value: null })).status, 400);
    const kept = await env.call("GET", "/api/settings");
    assert.equal((kept.body.values as Record<string, unknown>).show_thinking, true, "a refused save keeps the value");
  } finally {
    env.close();
  }
});

test("mcp api: builtin and tools rows carry the disabled state; disabled_tools is bounded", async () => {
  const { home, cwd } = sandbox();
  const env = await start(home, cwd);
  try {
    // Trusted up front so creating the conversation below does not restart the hub's MCP set
    // (which this test stands in with its own registry).
    trustFolder(cwd, home);
    const registry = new McpRegistry([{
      name: "demo",
      type: "stdio",
      enabled: false,
      scope: "user",
      source: "test",
    }]);
    env.running.hub.mcp = {
      registry,
      tools: [{
        server: "demo",
        name: "ping",
        description: "Ping.",
        inputSchema: { type: "object", properties: {} },
        qualified: "mcp__demo__ping",
      }],
    };

    const saved = await env.call("POST", "/api/settings", {
      key: "disabled_tools",
      value: ["bash", "mcp__demo__ping"],
    });
    assert.equal(saved.status, 200);
    const values = saved.body.values as Record<string, unknown>;
    assert.deepEqual(values.disabled_tools, ["bash", "mcp__demo__ping"]);

    const id = await sessionId(env);
    const listed = await env.call("GET", `/api/sessions/${id}/mcp`);
    assert.equal(listed.status, 200);
    const builtin = listed.body.builtin as Array<{ name: string; description: string; disabled: boolean }>;
    assert.ok(builtin.some((tool) => tool.name === "bash" && tool.disabled === true));
    assert.ok(builtin.some((tool) => tool.name === "read" && tool.disabled === false));
    assert.ok(builtin.some((tool) => tool.name === "tool_search" && tool.disabled === false),
      "the loader is a row in the same list, so it can be seen and switched off");
    assert.ok(builtin.every((tool) => typeof tool.description === "string"));
    const tools = listed.body.tools as Array<Record<string, unknown>>;
    assert.equal(tools.find((tool) => tool.qualified === "mcp__demo__ping")?.disabled, true);
    assert.equal(tools.find((tool) => tool.qualified === "mcp__demo__ping")?.server, "demo");

    assert.equal((await env.call("POST", "/api/settings", { key: "disabled_tools", value: "bash" })).status, 400);
    assert.equal(
      (await env.call("POST", "/api/settings", { key: "disabled_tools", value: ["x".repeat(201)] })).status,
      400,
    );
    const tooMany = Array.from({ length: 501 }, (_v, index) => `tool-${index}`);
    assert.equal((await env.call("POST", "/api/settings", { key: "disabled_tools", value: tooMany })).status, 400);
  } finally {
    env.close();
  }
});

test("mcp api: closing while a server is still starting stops it and hands out no registry", async () => {
  const { home, cwd } = sandbox();
  const beat = path.join(home, "beat.txt");
  const env = await start(home, cwd);
  // A program that starts, writes a beat and never answers the handshake.
  const script = `require("fs").appendFileSync(${JSON.stringify(beat)}, "x"); setInterval(() => require("fs").appendFileSync(${JSON.stringify(beat)}, "x"), 50);`;
  const added = await env.call("POST", "/api/mcp/servers", {
    name: "slow",
    config: { command: process.execPath, args: ["-e", script], enabled: true },
  });
  assert.equal(added.status, 200, String(added.body.error ?? ""));
  assert.equal(env.running.hub.mcpStarting, true, "the save left a start under way");
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.ok(fs.existsSync(beat) && fs.statSync(beat).size > 0, "the server's own program is running");
  env.close();
  // The start that was under way is stopped by the close: its program would otherwise keep running
  // until the connect timeout, and the registry it builds would be handed to a hub nobody holds.
  // Closing a child gives it a moment to end on its own before it is killed, so this waits for the
  // beats to stop rather than for a fixed time.
  const stopped = await (async () => {
    let last = -1;
    for (let at = 0; at < 24; at += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const size = fs.statSync(beat).size;
      if (size === last) return true;
      last = size;
    }
    return false;
  })();
  assert.equal(stopped, true, "the program was stopped when the hub closed");
  assert.equal(env.running.hub.mcp, null, "no registry is handed to a closed hub");
});

test("mcp api: removing a server stops the start that began before the removal", async () => {
  const { home, cwd } = sandbox();
  const beat = path.join(home, "beat.txt");
  const env = await start(home, cwd);
  try {
    const script = `require("fs").appendFileSync(${JSON.stringify(beat)}, "x"); setInterval(() => require("fs").appendFileSync(${JSON.stringify(beat)}, "x"), 50);`;
    const added = await env.call("POST", "/api/mcp/servers", {
      name: "slow",
      config: { command: process.execPath, args: ["-e", script], enabled: true },
    });
    assert.equal(added.status, 200, String(added.body.error ?? ""));
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.ok(fs.existsSync(beat) && fs.statSync(beat).size > 0, "the server's own program is running");

    const removed = await env.call("DELETE", "/api/mcp/servers/slow");
    assert.equal(removed.status, 200, String(removed.body.error ?? ""));
    // The start that read the file before the removal is stopped and its result thrown away: it
    // would otherwise hand the removed server back when it finished, behind the removal's own
    // restart. Closing a child takes a moment, so this waits for the beats to stop.
    const stopped = await (async () => {
      let last = -1;
      for (let at = 0; at < 24; at += 1) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        const size = fs.existsSync(beat) ? fs.statSync(beat).size : 0;
        if (size === last) return true;
        last = size;
      }
      return false;
    })();
    assert.equal(stopped, true, "the program of the removed server was stopped");
    assert.equal(env.running.hub.mcp, null, "no registry holds the removed server");
  } finally {
    env.close();
  }
});

test("mcp api: saving a server answers before it has started, and the row says it is starting", async () => {
  const { home, cwd } = sandbox();
  const env = await start(home, cwd);
  try {
    // A program that starts and never answers the handshake: bringing it up takes the whole connect
    // timeout, and the page must not wait for that.
    const began = Date.now();
    const added = await env.call("POST", "/api/mcp/servers", {
      name: "slow",
      config: { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], enabled: true },
    });
    const took = Date.now() - began;
    assert.equal(added.status, 200, String(added.body.error ?? ""));
    assert.ok(took < 5_000, `the save answered in ${took}ms; it must not wait for the server to come up`);

    const listed = await env.call("GET", "/api/mcp");
    const row = (listed.body.servers as Array<Record<string, unknown>>).find((entry) => entry.name === "slow");
    assert.equal(row?.state, "starting", "the row of a server that is still coming up says so");
    const onDisk = readJson(path.join(home, "mcp.json")) as { mcpServers?: Record<string, unknown> };
    assert.ok(onDisk.mcpServers?.slow, "the file is already written");
  } finally {
    env.close();
  }
});
