import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { BUILTIN_TOOL_DEFINITIONS, builtinToolDefinitions, isBuiltinTool, isCodeIndexTool } from "../src/tools/index.js";
import { isReadOnlyToolCall } from "../src/policy.js";
import { toolPolicyApplicable } from "../src/tool-policies.js";
import { subagentToolCeiling } from "../src/subagents.js";
import { saveSettings, trustFolder } from "../src/session.js";
import { codeIndexAccess } from "../src/code-index/view.js";
import { closeCodeIndexManagers, CodeIndexManager, scopeRefusal } from "../src/code-index/manager.js";

function realTemp(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeProject(files: Record<string, string>): string {
  const root = realTemp("nexon-code-index-proj-");
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

test("code index is off by default and refused for folders outside scope", () => {
  const home = realTemp("nexon-code-index-home-");
  const project = makeProject({ "src/a.ts": "export const a = 1;\n" });
  // Off by default: no access even for a trusted project.
  assert.equal(codeIndexAccess(home, project).usable, false);
  saveSettings({ code_index_enabled: true }, home);
  // Enabled but untrusted: still no access.
  assert.equal(codeIndexAccess(home, project).usable, false);
  trustFolder(project, home);
  assert.equal(codeIndexAccess(home, project).usable, true);
  // An SSH workspace has no local index.
  assert.equal(codeIndexAccess(home, project, true).usable, false);
  // Never-indexed roots.
  assert.match(scopeRefusal(os.homedir(), home) ?? "", /home folder/i);
  assert.match(scopeRefusal(path.parse(project).root, home) ?? "", /drive root/i);
  assert.match(scopeRefusal(path.join(home, "code-index"), home) ?? "", /index store/i);
  assert.match(scopeRefusal(path.join(home, ".nexon", "workspaces", "draft-1"), home) ?? "", /temporary workspace/i);
  assert.match(scopeRefusal(path.join(project, "does-not-exist"), home) ?? "", /does not exist/i);
  assert.equal(scopeRefusal(project, home), null);
});

test("code index tools are built-ins, read-only, unpoliced, sub-agent visible and gated per session", () => {
  const names = (defs: unknown[]): string[] => defs.map((def) => {
    const fn = (def as { function?: { name?: unknown } }).function;
    return typeof fn?.name === "string" ? fn.name : "";
  });
  for (const name of ["code_index_lookup", "code_index_map", "code_index_status"]) {
    assert.equal(isCodeIndexTool(name), true);
    assert.equal(isBuiltinTool(name), true);
    assert.equal(isReadOnlyToolCall(name), true, `${name} is read-only`);
    assert.equal(toolPolicyApplicable(name), false, `${name} has no permission policy selector`);
    assert.ok(subagentToolCeiling("explore").includes(name), `${name} is in the read-only sub-agent ceiling`);
    assert.ok(names([...BUILTIN_TOOL_DEFINITIONS]).includes(name), `${name} is a built-in definition`);
  }
  const on = names(builtinToolDefinitions({ codeIndex: true }));
  const off = names(builtinToolDefinitions({}));
  for (const name of ["code_index_lookup", "code_index_map", "code_index_status"]) {
    assert.ok(on.includes(name), `${name} offered when the session has code index access`);
    assert.ok(!off.includes(name), `${name} hidden without code index access`);
  }
});

test("code index manager indexes one project, answers the tools, isolates projects and updates on edit", async () => {
  const home = realTemp("nexon-code-index-home-");
  const project = makeProject({
    "src/a.ts": "export function hello(name: string) { return name.length; }\nexport function ping() { return hello('x'); }\n",
    "src/b.ts": "import { hello } from './a.ts';\nexport const y = hello('y');\n",
    "src/c.ts": "import { hello } from './a.ts';\nexport function z() { return hello('z'); }\n",
    "tests/a.test.ts": "import { hello } from '../src/a.ts';\nhello('t');\n",
    ".env": "SECRET_TOKEN=should-never-enter-the-index\n",
  });
  const other = makeProject({ "src/only.ts": "export function onlyHere() { return 42; }\n" });
  trustFolder(project, home);
  trustFolder(other, home);
  const manager = new CodeIndexManager({ home, config: () => ({ autoIndex: true, minFilesToAutoIndex: 1, maxFiles: 30000, exclude: [], maxIdleDays: 90, maxTotalMB: 0 }) });
  try {
    const capability = await manager.capability();
    assert.equal(capability.ok, true, capability.reason);
    // Same project twice shares one worker; separate projects do not see each other's symbols.
    const first = await manager.ensureFresh(project, { maxWaitMs: 15000 });
    assert.equal(first.indexed, true);
    assert.equal(first.status?.state, "ready", JSON.stringify(first.status));
    assert.equal(first.status?.filesTotal, 4, "the credential file is not indexed");
    await manager.ensureFresh(other, { maxWaitMs: 15000 });

    const search = await manager.runTool("code_index_lookup", { operation: "search", query: "hello" }, project);
    assert.equal(search.ok, true);
    assert.match(search.text, /src\/a\.ts:1/);

    const symbol = await manager.runTool("code_index_lookup", { operation: "symbol", name: "hello", body: true }, project);
    assert.equal(symbol.ok, true);
    assert.match(symbol.text, /name\.length/);

    const callers = await manager.runTool("code_index_lookup", { operation: "callers", name: "hello" }, project);
    assert.equal(callers.ok, true);
    assert.match(callers.text, /src\/b\.ts|src\/c\.ts/);

    const callees = await manager.runTool("code_index_lookup", { operation: "callees", name: "ping" }, project);
    assert.equal(callees.ok, true);
    assert.match(callees.text, /hello/);

    const impact = await manager.runTool("code_index_lookup", { operation: "impact", name: "hello" }, project);
    assert.equal(impact.ok, true);
    assert.match(impact.text, /src\/b\.ts|src\/c\.ts/);

    const outline = await manager.runTool("code_index_lookup", { operation: "outline", file: "src/a.ts" }, project);
    assert.equal(outline.ok, true);
    assert.match(outline.text, /hello/);
    assert.match(outline.text, /ping/);

    const cycles = await manager.runTool("code_index_lookup", { operation: "cycles" }, project);
    assert.equal(cycles.ok, true);

    const affected = await manager.runTool("code_index_lookup", { operation: "affected", files: "src/a.ts" }, project);
    assert.equal(affected.ok, true);
    assert.match(affected.text, /tests\/a\.test\.ts/);

    const map = await manager.runTool("code_index_map", {}, project);
    assert.equal(map.ok, true);
    assert.match(map.text, /a\.ts\s+function hello/);

    const status = await manager.runTool("code_index_status", {}, project);
    assert.equal(status.ok, true);
    assert.match(status.text, /4 files/);

    // Cross-project isolation: `onlyHere` belongs to the other project only.
    const leak = await manager.runTool("code_index_lookup", { operation: "search", query: "onlyHere" }, project);
    assert.doesNotMatch(leak.text, /src\/only\.ts/);

    // Credential file never enters the index and never comes back as a body.
    const secret = await manager.runTool("code_index_lookup", { operation: "search", query: "SECRET_TOKEN" }, project);
    assert.doesNotMatch(secret.text, /should-never-enter/);
    assert.doesNotMatch(secret.text, /\.env/);

    // Edit + dirty mark: the next query sees the new symbol.
    fs.writeFileSync(path.join(project, "src/a.ts"), "export function hello(name: string) { return name.length; }\nexport function ping() { return hello('x'); }\nexport function freshSymbol() { return 7; }\n");
    manager.markDirty(project, [path.join(project, "src/a.ts")]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await manager.ensureFresh(project, { maxWaitMs: 5000 });
    const fresh = await manager.runTool("code_index_lookup", { operation: "search", query: "freshSymbol" }, project);
    assert.match(fresh.text, /src\/a\.ts:3/);

    // The store lists the project and removing it releases the worker and the directory.
    const store = manager.listStore();
    const norm = (p: string): string => p.split(path.sep).join("/");
    assert.ok(store.entries.some((entry) => entry.root === norm(project)), JSON.stringify(store.entries.map((e) => e.root)));
    const removed = await manager.remove(project);
    assert.equal(removed.ok, true, removed.error);
    assert.ok(!manager.listStore().entries.some((entry) => entry.root === norm(project)));
    // Re-indexing after removal works.
    const rebuilt = await manager.ensureFresh(project, { maxWaitMs: 15000 });
    assert.equal(rebuilt.status?.state, "ready");
  } finally {
    await manager.close();
    await closeCodeIndexManagers();
  }
});

test("untrusted and temporary folders stay unindexed while the tools refuse them", async () => {
  const home = realTemp("nexon-code-index-home-");
  saveSettings({ code_index_enabled: true }, home);
  const untrusted = makeProject({ "src/a.ts": "export const a = 1;\n" });
  assert.equal(codeIndexAccess(home, untrusted).usable, false);
  const manager = new CodeIndexManager({ home });
  try {
    const refusal = await manager.runTool("code_index_lookup", { operation: "search", query: "a" }, untrusted);
    assert.equal(refusal.ok, false);
    assert.match(refusal.text, /not available/i);
    assert.equal(fs.existsSync(path.join(home, "code-index", "indexes")), false, "no index directory was created");
  } finally {
    await manager.close();
    await closeCodeIndexManagers();
  }
});

test("the settings schema carries the code index keys, off by default and global only", () => {
  const root = realTemp("nexon-code-index-settings-");
  fs.writeFileSync(path.join(root, "settings.json"), "{}");
  saveSettings({ code_index_enabled: true }, root);
  const saved = JSON.parse(fs.readFileSync(path.join(root, "settings.json"), "utf8"));
  const values = (saved.settings ?? saved) as Record<string, unknown>;
  assert.equal(values.code_index_enabled, true);
  // Project settings cannot turn the capability on.
  const projectDir = makeProject({ ".nexon/settings.json": JSON.stringify({ code_index_enabled: true }) });
  assert.equal(codeIndexAccess(root, projectDir).usable, false);
});
