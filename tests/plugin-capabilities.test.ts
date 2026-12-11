import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  PluginError,
  installPlugin,
  listPlugins,
  pluginContributions,
  previewPlugin,
  readPluginManifest,
  unsupportedCapabilities,
} from "../src/plugins.js";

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

function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-plugin-caps-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function sandbox(): { home: string; cwd: string; plugin: string } {
  const root = tmp("sandbox");
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { home, cwd, plugin: path.join(home, "plugins", "demo") };
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

/** A plugin that carries every extension point, so its declared list is the only thing that differs. */
function writeFullPlugin(dir: string, capabilities?: string[]): void {
  write(path.join(dir, "plugin.json"), `${JSON.stringify({
    name: "demo",
    version: "1.2.3",
    ...(capabilities !== undefined ? { capabilities } : {}),
    mcpServers: { demo: { command: "demo" } },
    skills: ["skills"],
    commands: ["commands"],
    hooks: ["hooks/hooks.json"],
  }, null, 2)}\n`);
  write(path.join(dir, "skills", "SKILL.md"), "---\nname: s\ndescription: d\n---\nBody.\n");
  write(path.join(dir, "commands", "cmd.md"), "---\ndescription: d\n---\nDo it.\n");
  write(path.join(dir, "hooks", "hooks.json"), "{}\n");
}

test("a plugin's declared capabilities decide what the host actually loads", () => {
  const { home, cwd, plugin } = sandbox();
  writeFullPlugin(plugin, ["skills"]);

  const rows = listPlugins({ home, cwd, trusted: true });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].enabled, true, "a provided surface list does not block the plugin");
  assert.equal(rows[0].blocked, undefined);

  const contributes = pluginContributions(rows);
  assert.equal(contributes.skillRoots.length, 1, "the declared skill folder is loaded");
  assert.equal(contributes.commandRoots.length, 0, "an undeclared command folder is not offered");
  assert.equal(contributes.hookFiles.length, 0, "an undeclared hook file is not offered");
  assert.equal(contributes.mcpServers.length, 0, "an undeclared server is not offered");
});

test("a manifest without a capability list is offered every surface this host has", () => {
  const { home, cwd, plugin } = sandbox();
  writeFullPlugin(plugin);

  const rows = listPlugins({ home, cwd, trusted: true });
  const contributes = pluginContributions(rows);
  assert.equal(contributes.skillRoots.length, 1);
  assert.equal(contributes.commandRoots.length, 1);
  assert.equal(contributes.hookFiles.length, 1);
  assert.equal(contributes.mcpServers.length, 1);
});

test("a capability the host does not provide blocks the plugin and is named", async () => {
  const { home, cwd, plugin } = sandbox();
  writeFullPlugin(plugin, ["skills", "network"]);

  const manifest = readPluginManifest(plugin);
  assert.deepEqual(unsupportedCapabilities(manifest), ["network"]);

  const rows = listPlugins({ home, cwd, trusted: true });
  assert.equal(rows[0].enabled, false, "a contract the host cannot meet is not half-loaded");
  assert.match(String(rows[0].blocked), /network/, "the reason names the surface this host lacks");
  assert.equal(pluginContributions(rows).skillRoots.length, 0, "nothing of it is loaded");

  const previewed = previewPlugin(plugin, { home, cwd });
  await assert.rejects(previewed, (err: unknown) => {
    assert.ok(err instanceof PluginError);
    assert.equal(err.status, 400);
    assert.match(err.message, /network/, "a preview refuses by the same name");
    return true;
  });
  await assert.rejects(installPlugin(plugin, { home, cwd }), (err: unknown) => {
    assert.ok(err instanceof PluginError);
    assert.equal(err.status, 400);
    assert.match(err.message, /network/, "an install refuses by the same name");
    return true;
  });
});

test("a capability list of the wrong shape is a manifest error", () => {
  const { plugin } = sandbox();
  write(path.join(plugin, "plugin.json"), JSON.stringify({ name: "demo", version: "1.0.0", capabilities: "skills" }));
  assert.throws(
    () => readPluginManifest(plugin),
    (err: unknown) => err instanceof PluginError && err.message.includes("capabilities"),
  );
});
