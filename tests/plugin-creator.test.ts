import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { builtinSkills } from "../src/builtin-skills.js";
import { decideBuiltinTool, isReadOnlyToolCall } from "../src/policy.js";
import { listPlugins } from "../src/plugins.js";
import { runPluginTool } from "../src/tools/plugin.js";
import { skillPrompt } from "../src/skills.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

function draft(root: string, extra: Record<string, unknown> = {}): string {
  const dir = path.join(root, ".nexon", "plugin-drafts", "release-helper");
  fs.mkdirSync(dir, { recursive: true });
  writeFile(path.join(dir, "plugin.json"), JSON.stringify({
    name: "release-helper",
    version: "0.1.0",
    description: "Release notes helper.",
    capabilities: ["skills", "commands"],
    skills: ["skills"],
    commands: ["commands"],
    ...extra,
  }));
  writeFile(path.join(dir, "skills", "release-notes", "SKILL.md"), [
    "---",
    "name: release-notes",
    "description: 写发布说明时使用 (Use when writing release notes).",
    "when_to_use: 发布说明 release notes",
    "---",
    "Group commits by kind and write a Keep a Changelog entry.",
  ].join("\n"));
  writeFile(path.join(dir, "commands", "release-note.md"), "---\ndescription: Draft release notes\nargument-hint: <version>\n---\nDraft notes for $1.");
  return dir;
}

test("plugin tool validates, previews and installs a workspace draft switched off", async () => {
  const home = tmp("nexon-plugin-creator-home-");
  const work = tmp("nexon-plugin-creator-work-");
  try {
    draft(work);
    const options = { workdir: work, home };
    const valid = await runPluginTool({ action: "validate", path: ".nexon/plugin-drafts/release-helper" }, options);
    assert.equal(valid.ok, true, valid.text);
    assert.match(valid.text, /release-helper@0\.1\.0 is valid/);
    assert.match(valid.text, /1 skill folder\(s\).*1 command folder\(s\)/);

    const preview = await runPluginTool({ action: "preview", path: ".nexon/plugin-drafts/release-helper" }, options);
    assert.equal(preview.ok, true, preview.text);
    const digest = /contentDigest: (sha256-tree-v1:[0-9a-f]{64})/.exec(preview.text)?.[1];
    assert.ok(digest, "preview returns the contentDigest");

    // Installing without the preview digest is refused.
    const noDigest = await runPluginTool({ action: "install", path: ".nexon/plugin-drafts/release-helper" }, options);
    assert.equal(noDigest.ok, false);
    assert.match(noDigest.text, /needs the digest/);

    const installed = await runPluginTool({
      action: "install",
      path: ".nexon/plugin-drafts/release-helper",
      digest,
    }, options);
    assert.equal(installed.ok, true, installed.text);
    assert.match(installed.text, /installed release-helper \(switched off\)/);
    const plugins = listPlugins({ home, cwd: work });
    assert.equal(plugins.length, 1);
    assert.equal(plugins[0]?.name, "release-helper");
    assert.equal(plugins[0]?.enabled, false, "installed plugins start switched off");
    assert.ok(fs.existsSync(path.join(home, "plugins", "release-helper", "plugin.json")));

    // The same name is not overwritten silently.
    const again = await runPluginTool({
      action: "install",
      path: ".nexon/plugin-drafts/release-helper",
      digest,
    }, options);
    assert.equal(again.ok, false);
    assert.match(again.text, /already installed/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("plugin tool refuses drafts outside the working folder and invalid manifests", async (t) => {
  const home = tmp("nexon-plugin-guard-home-");
  const work = tmp("nexon-plugin-guard-work-");
  const outside = tmp("nexon-plugin-outside-");
  try {
    draft(outside);
    const options = { workdir: work, home };
    for (const bad of ["../outside", "C:/Windows/System32", ".nexon/plugin-drafts/../../outside"]) {
      const answer = await runPluginTool({ action: "validate", path: bad }, options);
      assert.equal(answer.ok, false, `${bad}: ${answer.text}`);
      assert.match(answer.text, /\[plugin\]/, `${bad} has a plugin error prefix`);
    }

    const invalidDir = path.join(work, ".nexon", "plugin-drafts", "broken");
    writeFile(path.join(invalidDir, "plugin.json"), JSON.stringify({ name: "broken" }));
    const invalid = await runPluginTool({ action: "validate", path: ".nexon/plugin-drafts/broken" }, options);
    assert.equal(invalid.ok, false);
    assert.match(invalid.text, /version/);

    const linkDir = path.join(work, ".nexon", "plugin-drafts", "linked");
    try {
      fs.symlinkSync(outside, linkDir, process.platform === "win32" ? "junction" : "dir");
      const linked = await runPluginTool({ action: "validate", path: ".nexon/plugin-drafts/linked" }, options);
      assert.equal(linked.ok, false, "a draft reached through a link outside the folder is refused");
    } catch (error) {
      t.skip(`link creation unavailable: ${String(error)}`);
    }
  } finally {
    fs.rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("plugin preview reports skipped agent files", async () => {
  const home = tmp("nexon-plugin-agent-home-");
  const work = tmp("nexon-plugin-agent-work-");
  try {
    const dir = path.join(work, ".nexon", "plugin-drafts", "agent-bad");
    writeFile(path.join(dir, "plugin.json"), JSON.stringify({
      name: "agent-bad",
      version: "0.1.0",
      capabilities: ["agents"],
      agents: ["agents"],
    }));
    writeFile(path.join(dir, "agents", "explore.md"), "---\nname: explore\ndescription: collides with the built-in\n---\nbody");
    const preview = await runPluginTool({ action: "preview", path: ".nexon/plugin-drafts/agent-bad" }, { workdir: work, home });
    assert.equal(preview.ok, true, preview.text);
    assert.match(preview.text, /\[plugin\] skipped agent: .*explore/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("plugin tool refuses a draft that changed between preview and install", async () => {
  const home = tmp("nexon-plugin-digest-home-");
  const work = tmp("nexon-plugin-digest-work-");
  try {
    const dir = draft(work);
    const options = { workdir: work, home };
    const preview = await runPluginTool({ action: "preview", path: ".nexon/plugin-drafts/release-helper" }, options);
    const digest = /contentDigest: (sha256-tree-v1:[0-9a-f]{64})/.exec(preview.text)?.[1];
    assert.ok(digest);
    writeFile(path.join(dir, "commands", "release-note.md"), "changed after preview");
    const installed = await runPluginTool({
      action: "install",
      path: ".nexon/plugin-drafts/release-helper",
      digest,
    }, options);
    assert.equal(installed.ok, false);
    assert.match(installed.text, /changed since it was previewed/);
    assert.equal(listPlugins({ home, cwd: work }).length, 0, "a refused install leaves no plugin behind");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("plugin tool policy: validate/preview read-only, install follows the write rule", () => {
  for (const action of ["validate", "preview"]) {
    assert.deepEqual(decideBuiltinTool("plugin", { action, path: "draft" }, "plan"), { action: "allow" });
    assert.equal(isReadOnlyToolCall("plugin", { action }), true);
  }
  assert.equal(decideBuiltinTool("plugin", { action: "install", path: "draft", digest: "x" }, "plan").action, "deny");
  assert.equal(decideBuiltinTool("plugin", { action: "install", path: "draft", digest: "x" }, "confirm").action, "ask");
  assert.equal(decideBuiltinTool("plugin", { action: "install", path: "draft", digest: "x" }, "autonomous").action, "allow");
  assert.equal(isReadOnlyToolCall("plugin", { action: "install" }), false);
});

test("built-in skills carry bilingual trigger wording and a fixed route line", () => {
  const builtins = builtinSkills();
  const creator = builtins.find((skill) => skill.name === "plugin-creator");
  assert.ok(creator);
  assert.match(creator.description, /创建、修改或打包 Nexon 插件/);
  assert.match(creator.description, /Use to create, edit or package a Nexon plugin/);
  assert.match(creator.whenToUse, /plugin/i);
  assert.match(creator.body, /action.*validate/);
  for (const skill of builtins) {
    assert.match(skill.description, /使用（Use /, `${skill.name} has both Chinese and English trigger wording`);
    assert.ok(skill.description.length <= 300, `${skill.name} description fits the prompt budget`);
  }
  const prompt = skillPrompt([...builtins]);
  assert.match(prompt, /Routes \(load with skill_search\(name\) first\)/);
  assert.match(prompt, /创建\/修改插件 plugin creation → plugin-creator/);
  assert.ok(!skillPrompt([]).includes("Routes"));
});