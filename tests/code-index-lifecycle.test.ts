import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { codeIndexManager, closeCodeIndexManagers, CodeIndexManager, projectKeyFor } from "../src/code-index/manager.js";
import type { Provider } from "../src/provider.js";
import { RUNTIME_PROMPT } from "../src/prompt.js";
import { saveSettings, trustFolder } from "../src/session.js";
import type { ChatMessage } from "../src/types.js";

function realTemp(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeProject(): { home: string; root: string; config: () => { autoIndex: boolean; minFilesToAutoIndex: number; maxFiles: number; exclude: string[]; maxIdleDays: number; maxTotalMB: number } } {
  const home = realTemp("nexon-ci-life-home-");
  const root = realTemp("nexon-ci-life-proj-");
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "a.ts"), "export function lifecycle() { return 1; }\n");
  trustFolder(root, home);
  return {
    home,
    root,
    config: () => ({ autoIndex: true, minFilesToAutoIndex: 1, maxFiles: 30000, exclude: [], maxIdleDays: 90, maxTotalMB: 0 }),
  };
}

test("closing the manager while a worker is still starting leaves no worker behind", async () => {
  const { home, root, config } = makeProject();
  const manager = new CodeIndexManager({ home, config });
  const pending = manager.ensureFresh(root, { maxWaitMs: 20000 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await manager.close();
  await pending.catch(() => undefined);
  assert.equal(manager.isActive(root), false);
  // A later view reads the disk state only and starts nothing.
  const view = await manager.projectView(root);
  assert.equal(view.active, false);
  await closeCodeIndexManagers();
});

test("removing an index while a refresh is in flight does not recreate it", async () => {
  const { home, root, config } = makeProject();
  const manager = new CodeIndexManager({ home, config });
  try {
    await manager.ensureFresh(root, { maxWaitMs: 15000 });
    const dir = path.join(home, "code-index", "indexes", projectKeyFor(root));
    assert.equal(fs.existsSync(dir), true);
    const inflight = manager.ensureFresh(root, { maxWaitMs: 20000 });
    const removed = await manager.remove(root);
    assert.equal(removed.ok, true, removed.error);
    await inflight.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(fs.existsSync(dir), false, "the removed index directory stays removed");
    const view = await manager.projectView(root);
    assert.equal(view.status, null);
  } finally {
    await manager.close();
    await closeCodeIndexManagers();
  }
});

test("a stale write lock left by a crashed worker of this process is reclaimed", async () => {
  const { home, root, config } = makeProject();
  const dir = path.join(home, "code-index", "indexes", projectKeyFor(root));
  fs.mkdirSync(dir, { recursive: true });
  // A lock left behind by a worker of this same process (its pid equals ours) blocks a new worker
  // unless it is reclaimed: the index would stay read-only forever.
  fs.writeFileSync(path.join(dir, "lock"), `${process.pid}\n`);
  const manager = new CodeIndexManager({ home, config });
  try {
    const view = await manager.ensureFresh(root, { maxWaitMs: 15000 });
    assert.equal(view.status?.state, "ready", JSON.stringify(view.status));
    const result = await manager.runTool("code_index_lookup", { operation: "search", query: "lifecycle" }, root);
    assert.equal(result.ok, true);
    assert.match(result.text, /src\/a\.ts/);
  } finally {
    await manager.close();
    await closeCodeIndexManagers();
  }
});

test("refresh on a small project builds it once instead of stopping at the auto-index threshold", async () => {
  const { home, root } = makeProject();
  const manager = new CodeIndexManager({
    home,
    config: () => ({ autoIndex: true, minFilesToAutoIndex: 30, maxFiles: 30000, exclude: [], maxIdleDays: 90, maxTotalMB: 0 }),
  });
  try {
    await manager.ensureFresh(root, { maxWaitMs: 15000 });
    const refreshed = await manager.refresh(root);
    assert.equal(refreshed.status?.state, "ready", JSON.stringify(refreshed.status));
  } finally {
    await manager.close();
    await closeCodeIndexManagers();
  }
});

test("removing one index refuses while another live process holds its write lock", async () => {
  const { home, root, config } = makeProject();
  const manager = new CodeIndexManager({ home, config });
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  try {
    await manager.ensureFresh(root, { maxWaitMs: 15000 });
    const key = projectKeyFor(root);
    const dir = path.join(home, "code-index", "indexes", key);
    assert.equal(fs.existsSync(dir), true);
    // A lock owned by another live process means that process may be writing the database.
    fs.writeFileSync(path.join(dir, "lock"), `${holder.pid}\n`);
    const byRoot = await manager.remove(root);
    assert.equal(byRoot.ok, false);
    assert.match(byRoot.error ?? "", /another Nexon process/i);
    assert.equal(fs.existsSync(dir), true, "the locked directory stays");
    const byKey = await manager.removeByKey(key);
    assert.equal(byKey.ok, false);
    assert.match(byKey.error ?? "", /another Nexon process/i);
    assert.equal(fs.existsSync(dir), true, "removeByKey keeps it too");
    assert.equal(manager.isActive(root), true, "the local worker was not closed under the check");

    await killChild(holder);
    const removed = await manager.remove(root);
    assert.equal(removed.ok, true, removed.error);
    const dirAfter = fs.existsSync(dir);
    assert.equal(dirAfter, false);
  } finally {
    await killChild(holder);
    await manager.close();
    await closeCodeIndexManagers();
  }
});

function killChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once("exit", () => resolve());
    child.kill();
    setTimeout(resolve, 2000).unref?.();
  });
}

test("the static code index line names only the query tools the request offers", () => {
  const prompt = (tools?: string[]): string => RUNTIME_PROMPT(
    "/x/transcript.json",
    { home: "/nonexistent", cwd: "/nonexistent" },
    undefined,
    {},
    false,
    false,
    tools,
  );
  const both = prompt(["bash", "code_index_lookup", "code_index_map", "code_index_status"]);
  assert.match(both, /Code index: .*code_index_lookup \/ code_index_map \(or code_index_status for its state\)/);
  const lookupOnly = prompt(["bash", "code_index_lookup"]);
  assert.match(lookupOnly, /Code index: .*use code_index_lookup BEFORE/);
  assert.equal(lookupOnly.includes("code_index_map"), false);
  assert.equal(lookupOnly.includes("code_index_status"), false);
  const mapOnly = prompt(["bash", "code_index_map"]);
  assert.match(mapOnly, /Code index: .*use code_index_map BEFORE/);
  assert.equal(mapOnly.includes("code_index_lookup"), false);
  // Neither query tool offered, or no tool list given: no code index guidance at all.
  assert.equal(prompt(["bash", "read"]).includes("Code index:"), false);
  assert.equal(prompt(["bash", "code_index_status"]).includes("Code index:"), false);
  assert.equal(prompt().includes("Code index:"), false);
});

test("dynamic code index notes do not name tools this call does not offer", async () => {
  const { home, root } = makeProject();
  saveSettings({ code_index_enabled: true, code_index_min_files: 0 }, home);
  const manager = codeIndexManager(home);
  await manager.ensureFresh(root, { maxWaitMs: 15000 });
  let seq = 0;
  const run = async (extra: { allowedTools?: string[] } = {}): Promise<{ system: string; request: string }> => {
    const requests: ChatMessage[][] = [];
    const provider: Provider = {
      async chat(messages) {
        requests.push(structuredClone(messages));
        return { content: "done", toolCalls: [], usage: { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 } };
      },
    };
    seq += 1;
    const agent = new Agent({
      home,
      sessionDir: path.join(home, `session-${seq}`),
      task: "check",
      provider,
      configOverride: { workdir: root, stallThreshold: 0, maxTurns: 3 },
      ...extra,
    });
    try {
      assert.equal((await agent.run()).status, "done");
      const system = String(agent.transcript.get()[0]?.content ?? "");
      const request = requests.flat().map((message) => typeof message.content === "string" ? message.content : "").join("\n");
      return { system, request };
    } finally {
      agent.dispose();
    }
  };
  try {
    const offered = await run();
    assert.match(offered.system, /Code index: .*code_index_lookup \/ code_index_map/);
    assert.match(offered.request, /code index ready for this project/);
    assert.match(offered.request, /use code_index_lookup \/ code_index_map/);

    // One query tool switched off: the prompt and the note name only the remaining one.
    saveSettings({ disabled_tools: ["code_index_map"] }, home);
    const partial = await run();
    assert.match(partial.system, /use code_index_lookup(?: \(or code_index_status for its state\))? BEFORE/);
    assert.equal(partial.system.includes("code_index_map"), false);
    assert.match(partial.request, /use code_index_lookup/);
    assert.equal(partial.request.includes("code_index_map"), false);

    // All code index tools disabled: the note still reports the index state but recommends nothing.
    saveSettings({ disabled_tools: ["code_index_lookup", "code_index_map", "code_index_status"] }, home);
    const disabled = await run();
    assert.equal(disabled.system.includes("Code index:"), false);
    assert.equal(disabled.system.includes("code_index_lookup"), false);
    assert.match(disabled.request, /code index ready for this project/);
    assert.equal(disabled.request.includes("code_index_lookup"), false);
    assert.equal(disabled.request.includes("code_index_map"), false);
    assert.equal(disabled.request.includes("code_index_status"), false);
    assert.doesNotMatch(disabled.request, /For definitions|repository map/);

    // Whole-tool deny rules behave the same way.
    saveSettings({
      disabled_tools: [],
      permission_rules: [
        { tool: "code_index_lookup", decision: "deny" },
        { tool: "code_index_map", decision: "deny" },
      ],
    }, home);
    const denied = await run();
    assert.equal(denied.system.includes("code_index_lookup"), false);
    assert.equal(denied.system.includes("Code index:"), false);
    assert.equal(denied.request.includes("code_index_lookup"), false);
    assert.equal(denied.request.includes("code_index_map"), false);
    assert.doesNotMatch(denied.request, /For definitions|repository map/);

    // A sub-agent's tool list is also the offer: a list without the code index tools gets no advice.
    saveSettings({ disabled_tools: [], permission_rules: [] }, home);
    const subagent = await run({ allowedTools: ["read", "bash"] });
    assert.equal(subagent.system.includes("code_index_lookup"), false);
    assert.equal(subagent.system.includes("Code index:"), false);
    assert.match(subagent.request, /code index ready for this project/);
    assert.equal(subagent.request.includes("code_index_lookup"), false);
    assert.equal(subagent.request.includes("code_index_map"), false);
    assert.doesNotMatch(subagent.request, /For definitions|repository map/);
  } finally {
    await closeCodeIndexManagers();
  }
});
