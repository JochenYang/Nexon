import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { builtinSkills } from "../src/builtin-skills.js";
import { McpRegistry, readMcpConfig } from "../src/mcp.js";
import { listPlugins, setPluginEnabled } from "../src/plugins.js";
import { buildMcpNodeTemplate, buildMcpPythonTemplate } from "../src/plugin-templates.js";
import { runPluginTool } from "../src/tools/plugin.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeTemplate(root: string, files: Array<{ path: string; content: string }>): void {
  for (const file of files) {
    const target = path.join(root, ...file.path.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.content, "utf8");
  }
}

test("Node ESM MCP starter template validates, previews, installs switched off, and connects via McpRegistry", async () => {
  const home = tmp("nexon-plugin-tpl-home-");
  const work = tmp("nexon-plugin-tpl-work-");
  const draftRel = ".nexon/plugin-drafts/demo-echo";
  const draftDir = path.join(work, ...draftRel.split("/"));
  try {
    writeTemplate(draftDir, buildMcpNodeTemplate("demo-echo"));
    const options = { workdir: work, home };

    const valid = await runPluginTool({ action: "validate", path: draftRel }, options);
    assert.equal(valid.ok, true, valid.text);
    assert.match(valid.text, /demo-echo@0\.1\.0 is valid/);
    assert.match(valid.text, /MCP demo-echo: node server\.mjs/);

    const preview = await runPluginTool({ action: "preview", path: draftRel }, options);
    assert.equal(preview.ok, true, preview.text);
    const digest = /contentDigest: (sha256-tree-v1:[0-9a-f]{64})/.exec(preview.text)?.[1];
    assert.ok(digest, "preview returns contentDigest");

    const installed = await runPluginTool({ action: "install", path: draftRel, digest }, options);
    assert.equal(installed.ok, true, installed.text);
    const plugins = listPlugins({ home, cwd: work });
    assert.equal(plugins.length, 1);
    assert.equal(plugins[0]?.enabled, false, "installed template starts switched off");

    // The real load path: enable the installed plugin and read the MCP config the way the service
    // does. The template names its entry as `server.mjs` with no cwd of its own; the plugin folder
    // is what the entry is relative to.
    setPluginEnabled("demo-echo", true, { home, cwd: work });
    const configs = readMcpConfig({ cwd: work, home });
    const config = configs.find((row) => row.name === "demo-echo");
    assert.ok(config, `expected the installed plugin's server in ${JSON.stringify(configs.map((row) => row.name))}`);
    assert.equal(config.type, "stdio");
    assert.equal(config.cwd, path.join(home, "plugins", "demo-echo"), "a plugin server starts in its own folder");
    const registry = new McpRegistry([config]);
    try {
      await registry.start();
      const status = registry.status();
      assert.equal(status.length, 1);
      assert.equal(status[0]?.state, "ready", status[0]?.error ?? "");
      const tools = await registry.listTools();
      const echo = tools.find((t) => t.name === "echo");
      assert.ok(echo, `expected echo tool in ${JSON.stringify(tools.map((t) => t.qualified))}`);
      const result = await registry.callTool(echo.qualified, { text: "hello from template" });
      assert.equal(result.ok, true, result.text);
      assert.equal(result.text, "hello from template");
    } finally {
      await registry.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Python FastMCP starter template passes manifest validation and rejects unsafe names", async () => {
  const home = tmp("nexon-plugin-py-home-");
  const work = tmp("nexon-plugin-py-work-");
  const draftRel = ".nexon/plugin-drafts/py-echo";
  const draftDir = path.join(work, ...draftRel.split("/"));
  try {
    writeTemplate(draftDir, buildMcpPythonTemplate("py-echo"));
    const preview = await runPluginTool({ action: "preview", path: draftRel }, { workdir: work, home });
    assert.equal(preview.ok, true, preview.text);
    assert.match(preview.text, /MCP py-echo: python server\.py/);
    assert.throws(() => buildMcpNodeTemplate("../escape"));
    assert.throws(() => buildMcpPythonTemplate("bad name"));
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("plugin-creator built-in skill documents Node/Python MCP templates and mainland China mirrors", () => {
  const creator = builtinSkills().find((skill) => skill.name === "plugin-creator");
  assert.ok(creator);
  assert.match(creator.body, /server\.mjs/);
  assert.match(creator.body, /FastMCP/);
  assert.match(creator.body, /npmmirror/);
  assert.match(creator.body, /\$VAR/);
});
