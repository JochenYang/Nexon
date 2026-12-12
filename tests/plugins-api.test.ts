import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { startServer, type RunningServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import { readMcpConfig } from "../src/mcp.js";
import { listSkills } from "../src/skills.js";
import { listCommands } from "../src/commands.js";
import { listHooks } from "../src/hooks.js";
import { installPlugin, listPlugins, PluginError, previewPlugin, setPluginEnabled, type PluginOptions } from "../src/plugins.js";
import { agentFilesOf, takenSubagentNames } from "../src/subagents.js";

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

function sandbox(): { root: string; home: string; cwd: string } {
  const root = tmpDir("plugins-api");
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { root, home, cwd };
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeSkill(dir: string, name: string, description: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\nBody.\n`, "utf8");
}

function writeCommand(file: string, description: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---\ndescription: ${description}\n---\nDo it.\n`, "utf8");
}

interface Env {
  running: RunningServer;
  call: (method: string, route: string, body?: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
  close: () => void;
}

async function start(home: string, cwd: string): Promise<Env> {
  const running = await startServer({ store: new SessionStore(home), cwd });
  const url = new URL(running.url);
  const authorization = url.searchParams.get("token") ?? "";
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
    call,
    close: () => {
      running.hub.close();
      running.http.close();
    },
  };
}

function pluginSource(root: string, name: string): string {
  const dir = path.join(root, name);
  writeJson(path.join(dir, "plugin.json"), {
    name,
    version: "1.0.0",
    description: `${name} description`,
    mcpServers: { [name]: { command: "node", enabled: false } },
    skills: ["skills"],
    commands: ["commands"],
    hooks: ["hooks.json"],
  });
  writeSkill(path.join(dir, "skills", "hello"), "hello", "Hello skill.");
  writeCommand(path.join(dir, "commands", "run.md"), "Run command.");
  writeJson(path.join(dir, "hooks.json"), {
    hooks: [{ event: "PreToolUse", command: `${name}-hook` }],
  });
  return dir;
}

/** Reads an agent folder the way the sub-agent module would, for a source that is not installed yet. */
function agentsHook(home: string): NonNullable<PluginOptions["agents"]> {
  return (root, manifest) => {
    const slots = agentFilesOf(root, manifest, takenSubagentNames(home));
    return {
      names: slots.flatMap((slot) => (slot.profile !== null ? [slot.profile.name] : [])),
      problems: slots.flatMap((slot) => (slot.problem !== null ? [`${slot.file}: ${slot.problem}`] : [])),
    };
  };
}

test("plugins: preview writes nothing, install then list, disable stops the contributions, remove deletes", async () => {
  const { root, home, cwd } = sandbox();
  const source = pluginSource(path.join(root, "source"), "demo");
  const opts: PluginOptions = { home, cwd };
  const env = await start(home, cwd);
  try {
    const preview = await previewPlugin(source, opts);
    assert.equal(preview.manifest.name, "demo");
    assert.ok(preview.files.includes("plugin.json"));
    assert.match(preview.digest, /^[0-9a-f]{64}$/);
    assert.equal(fs.existsSync(path.join(home, "plugins", "demo")), false, "a preview writes nothing");

    // The source changes between the preview and the install: the install must refuse it.
    fs.writeFileSync(path.join(source, "skills", "hello", "SKILL.md"), "---\nname: hello\ndescription: Changed.\n---\nBody.\n", "utf8");
    await assert.rejects(
      installPlugin(source, { ...opts, expectDigest: preview.digest }),
      (error: unknown) => error instanceof PluginError && error.status === 409 && /changed since it was previewed/.test(error.message),
    );
    assert.equal(fs.existsSync(path.join(home, "plugins", "demo")), false);

    // Read again as it is now, and installed under the name its manifest gives.
    const read = await previewPlugin(source, opts);
    assert.deepEqual(await installPlugin(source, { ...opts, expectDigest: read.digest }), { name: "demo" });
    assert.ok(fs.existsSync(path.join(home, "plugins", "demo", "plugin.json")));

    let listed = await env.call("GET", "/api/plugins");
    assert.equal(listed.status, 200);
    let row = (listed.body.plugins as Array<Record<string, unknown>>).find((plugin) => plugin.name === "demo");
    assert.ok(row);
    // Installed and off: nothing it contributes runs until it is switched on.
    assert.equal(row.enabled, false);
    assert.equal(row.scope, "user");
    assert.equal(row.source, source);
    assert.deepEqual(row.contributes, { mcpServers: [], skills: [], commands: [], hooks: [], agents: [] });
    assert.equal(readMcpConfig({ home, cwd }).some((server) => server.name === "demo"), false);

    // A conversation that is already open gets what the plugin brings in, without being reopened.
    const created = await env.call("POST", "/api/sessions", { cwd });
    assert.equal(created.status, 200, String(created.body.error ?? ""));
    const controller = env.running.hub.controller(String(created.body.id ?? ""));
    assert.ok(controller, "the session has a controller");
    assert.equal(controller.skillList().some((skill) => skill.name === "hello"), false);

    const enabled = await env.call("POST", "/api/plugins/demo/enable", {});
    assert.equal(enabled.status, 200);
    assert.deepEqual(enabled.body, { ok: true });
    listed = await env.call("GET", "/api/plugins");
    row = (listed.body.plugins as Array<Record<string, unknown>>).find((plugin) => plugin.name === "demo");
    assert.equal(row?.enabled, true);
    assert.deepEqual(row?.contributes, {
      mcpServers: ["demo"],
      skills: ["hello"],
      commands: ["run"],
      hooks: ["hooks.json"],
      agents: [],
    });
    assert.equal(controller.skillList().some((skill) => skill.name === "hello"), true);
    assert.equal(controller.commandList().some((command) => command.name === "run"), true);

    const disabled = await env.call("POST", "/api/plugins/demo/disable", {});
    assert.equal(disabled.status, 200);
    assert.deepEqual(disabled.body, { ok: true });
    listed = await env.call("GET", "/api/plugins");
    row = (listed.body.plugins as Array<Record<string, unknown>>).find((plugin) => plugin.name === "demo");
    assert.equal(row?.enabled, false);
    assert.deepEqual(row?.contributes, { mcpServers: [], skills: [], commands: [], hooks: [], agents: [] });

    assert.equal(readMcpConfig({ home, cwd }).some((server) => server.name === "demo"), false);
    assert.equal(listSkills({ home, cwd, trusted: true }).some((skill) => skill.name === "hello"), false);
    assert.equal(listCommands({ home, cwd }).some((command) => command.name === "run"), false);
    assert.equal(
      listHooks({ home, cwd, trusted: true }).some((hook) => hook.command === "demo-hook"),
      false,
    );

    assert.equal((await env.call("POST", "/api/plugins/demo/enable", {})).status, 200);
    assert.equal(readMcpConfig({ home, cwd }).some((server) => server.name === "demo"), true);
    assert.equal(listSkills({ home, cwd, trusted: true }).some((skill) => skill.name === "hello"), true);
    assert.equal(listCommands({ home, cwd }).some((command) => command.name === "run"), true);
    assert.equal(
      listHooks({ home, cwd, trusted: true }).some((hook) => hook.command === "demo-hook"),
      true,
    );

    // Installed already: the same source is not installed a second time over it.
    await assert.rejects(installPlugin(source, opts), (error: unknown) => error instanceof PluginError && error.status === 409);

    const removed = await env.call("DELETE", "/api/plugins/demo", {});
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body, { ok: true });
    assert.equal(fs.existsSync(path.join(home, "plugins", "demo")), false);
    listed = await env.call("GET", "/api/plugins");
    assert.equal((listed.body.plugins as unknown[]).length, 0);
    assert.equal((await env.call("DELETE", "/api/plugins/demo", {})).status, 404);
  } finally {
    env.close();
  }
});

test("plugins: a preview and the installed row count the agent files a plugin really offers", async () => {
  const { root, home, cwd } = sandbox();
  const source = path.join(root, "source", "team");
  writeJson(path.join(source, "plugin.json"), { name: "team", version: "1.0.0", agents: ["agents"] });
  fs.mkdirSync(path.join(source, "agents"), { recursive: true });
  fs.writeFileSync(path.join(source, "agents", "scout.md"), "---\nname: scout\ndescription: Scout sub-agent.\n---\nLook around.\n", "utf8");
  // A name that is a built-in's is refused, and the row says so rather than counting nothing.
  fs.writeFileSync(path.join(source, "agents", "explore.md"), "---\nname: explore\ndescription: Not the built-in.\n---\nBody.\n", "utf8");

  const env = await start(home, cwd);
  try {
    const opts: PluginOptions = { home, cwd };
    const preview = await previewPlugin(source, { ...opts, agents: agentsHook(home) });
    assert.deepEqual(preview.contributes.agents, ["scout"]);
    assert.deepEqual(preview.agentProblems, ["agents/explore.md: \"explore\" is a built-in sub-agent name"]);

    await installPlugin(source, opts);
    const read = async () => {
      const listed = await env.call("GET", "/api/plugins");
      return (listed.body.plugins as Array<Record<string, unknown>>).find((plugin) => plugin.name === "team");
    };
    // Installed and off, nothing is offered; the reason a file is unusable does not depend on that.
    let row = await read();
    assert.equal(row?.enabled, false);
    assert.deepEqual(row?.contributes, { mcpServers: [], skills: [], commands: [], hooks: [], agents: [] });

    assert.equal((await env.call("POST", "/api/plugins/team/enable", {})).status, 200);
    row = await read();
    assert.equal(row?.enabled, true);
    assert.deepEqual(
      (row?.contributes as Record<string, unknown>).agents,
      ["scout"],
      "the row counts the agent files that would load, not the folder holding them",
    );
    assert.deepEqual(row?.problems, ["agents/explore.md: \"explore\" is a built-in sub-agent name"]);
  } finally {
    env.close();
  }
});

test("plugins: an untrusted project plugin is listed blocked and contributes nothing", async () => {
  const { root, home, cwd } = sandbox();
  const pluginDir = path.join(cwd, ".nexon", "plugins", "repo");
  writeJson(path.join(pluginDir, "plugin.json"), {
    name: "repo",
    version: "2.0.0",
    mcpServers: { repo: { command: "node", enabled: false } },
    skills: ["skills"],
    commands: ["commands"],
    hooks: ["hooks.json"],
  });
  writeSkill(path.join(pluginDir, "skills", "repo-skill"), "repo-skill", "Repo skill.");
  writeCommand(path.join(pluginDir, "commands", "repo-cmd.md"), "Repo command.");
  writeJson(path.join(pluginDir, "hooks.json"), { hooks: [{ event: "PreToolUse", command: "repo-hook" }] });

  const env = await start(home, cwd);
  try {
    const listed = await env.call("GET", "/api/plugins");
    assert.equal(listed.status, 200);
    const row = (listed.body.plugins as Array<Record<string, unknown>>).find((plugin) => plugin.name === "repo");
    assert.ok(row);
    assert.equal(row.scope, "project");
    assert.equal(row.enabled, false);
    assert.match(String(row.blocked ?? ""), /not trusted/i);
    assert.deepEqual(row.contributes, { mcpServers: [], skills: [], commands: [], hooks: [], agents: [] });
  } finally {
    env.close();
  }

  const untrusted = { home, cwd, trusted: false };
  assert.equal(readMcpConfig(untrusted).some((server) => server.name === "repo"), false);
  assert.equal(listSkills(untrusted).some((skill) => skill.name === "repo-skill"), false);
  assert.equal(listCommands(untrusted).some((command) => command.name === "repo-cmd"), false);
  assert.equal(listHooks(untrusted).some((hook) => hook.command === "repo-hook"), false);

  const trusted = { home, cwd, trusted: true };
  assert.equal(readMcpConfig(trusted).some((server) => server.name === "repo"), true);
  assert.equal(listSkills(trusted).some((skill) => skill.name === "repo-skill" && skill.source === "plugin"), true);
  assert.equal(listCommands(trusted).some((command) => command.name === "repo-cmd" && command.source === "plugin"), true);
  assert.equal(listHooks(trusted).some((hook) => hook.command === "repo-hook"), true);
  assert.equal(listPlugins({ home, cwd, trusted: true }).find((plugin) => plugin.name === "repo")?.blocked, undefined);
});

test("plugins loading: the four loaders keep the stated precedence and a disabled plugin drops out", () => {
  const { home, cwd } = sandbox();

  writeJson(path.join(home, "mcp.json"), {
    mcpServers: { shared: { command: "user-cmd", enabled: false } },
  });
  writeSkill(path.join(home, "skills", "dup"), "dup", "User skill.");
  writeCommand(path.join(home, "commands", "same.md"), "User command.");

  const a = path.join(home, "plugins", "a");
  writeJson(path.join(a, "plugin.json"), {
    name: "a",
    version: "1.0.0",
    mcpServers: {
      shared: { command: "plugin-a", enabled: false },
      only: { command: "plugin-a-only", enabled: false },
    },
    skills: ["skills"],
    commands: ["commands"],
    hooks: ["hooks.json"],
  });
  writeSkill(path.join(a, "skills", "dup"), "dup", "Plugin dup.");
  writeSkill(path.join(a, "skills", "only"), "only", "Plugin only.");
  writeCommand(path.join(a, "commands", "same.md"), "Plugin same.");
  writeCommand(path.join(a, "commands", "ponly.md"), "Plugin only command.");
  writeJson(path.join(a, "hooks.json"), { hooks: [{ event: "PreToolUse", command: "plugin-hook" }] });

  const b = path.join(home, "plugins", "b");
  writeJson(path.join(b, "plugin.json"), {
    name: "b",
    version: "1.0.0",
    mcpServers: {
      shared: { command: "plugin-b", enabled: false },
      only: { command: "plugin-b-only", enabled: false },
    },
  });

  writeJson(path.join(cwd, ".nexon", "mcp.json"), {
    mcpServers: { shared: { command: "project-cmd", enabled: false } },
  });
  writeSkill(path.join(cwd, ".nexon", "skills", "dup"), "dup", "Project dup.");
  writeSkill(path.join(cwd, ".nexon", "skills", "proj"), "proj", "Project skill.");
  writeCommand(path.join(cwd, ".nexon", "commands", "same.md"), "Project same.");
  writeJson(path.join(home, "hooks.json"), {
    hooks: [{ event: "PreToolUse", command: "user-hook" }],
  });
  writeJson(path.join(cwd, ".nexon", "hooks.json"), {
    hooks: { PreToolUse: [{ command: "project-hook" }] },
  });

  const opts = { home, cwd, trusted: true };
  const servers = readMcpConfig(opts);
  const byName = new Map(servers.map((server) => [server.name, server]));
  assert.equal(byName.get("shared")?.command, "project-cmd", "a project server overrides both");
  assert.equal(byName.get("only")?.command, "plugin-a-only", "the earlier plugin name wins between plugins");

  const skills = listSkills(opts);
  const skillByName = new Map(skills.map((skill) => [skill.name, skill]));
  assert.equal(skillByName.get("dup")?.source, "nexon", "the person's own skill wins");
  assert.equal(skillByName.get("only")?.source, "plugin", "a plugin root sits before the project's");
  assert.equal(skillByName.get("proj")?.source, "project");

  const commands = listCommands(opts);
  const commandByName = new Map(commands.map((command) => [command.name, command]));
  assert.equal(commandByName.get("same")?.source, "project", "a project command overrides a plugin one");
  assert.equal(commandByName.get("ponly")?.source, "plugin", "a plugin command beats the built-in only");

  const hooks = listHooks(opts).filter((hook) => hook.event === "PreToolUse");
  assert.deepEqual(hooks.map((hook) => hook.command), ["user-hook", "plugin-hook", "project-hook"]);

  setPluginEnabled("a", false, { home, cwd });
  const after = readMcpConfig(opts);
  assert.equal(after.find((server) => server.name === "only")?.command, "plugin-b-only", "a disabled plugin drops out");
  assert.equal(listSkills(opts).some((skill) => skill.name === "only"), false);
  assert.equal(listCommands(opts).some((command) => command.name === "ponly"), false);
  assert.equal(listHooks(opts).some((hook) => hook.command === "plugin-hook"), false);
});
