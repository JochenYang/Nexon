import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { settingsPath } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

/**
 * The switch in `settings.json` is hand-editable, so the tool gate must read only a real boolean.
 * A string `"false"` used to fail open (`!== false`), leaving the search offered on a machine whose
 * owner wrote it off.
 */

class CaptureProvider implements Provider {
  every: string[][] = [];
  private calls = 0;
  /** Tool names the first reply asks the loader for, one loader call per entry. */
  constructor(private readonly load: string[][] = []) {}
  async chat(_messages: ChatMessage[], offered: unknown[]): Promise<ModelReply> {
    this.every.push(toolNames(offered));
    this.calls += 1;
    if (this.calls === 1 && this.load.length > 0) {
      return {
        content: null,
        toolCalls: this.load.map((names, index) => ({
          id: `load-${index}`, name: "tool_search", arguments: { names },
        })),
        usage: { promptTokens: 1, completionTokens: 1 },
      };
    }
    return { content: "done", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } };
  }
}

function toolNames(offered: unknown[]): string[] {
  return offered
    .map((definition) => {
      const fn = definition && typeof definition === "object"
        ? (definition as { function?: { name?: unknown } }).function
        : undefined;
      return typeof fn?.name === "string" ? fn.name : "";
    })
    .filter((name) => name !== "");
}

function tmpHome(prefix = "nexon-websearch-gate-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

test("a hand-edited websearch_enabled string is read as off, not as missing", async () => {
  const home = tmpHome();
  try {
    // `saveSettings` only takes booleans, so this is the shape a person's editor produces.
    fs.writeFileSync(settingsPath(home), JSON.stringify({ websearch_enabled: "false" }), "utf8");
    const provider = new CaptureProvider([["websearch"], ["fetch"]]);
    const agent = new Agent({ sessionDir: path.join(home, "session"), task: "hi", home, provider });
    await agent.run();
    assert.equal(provider.every[0].includes("websearch"), false, "an unknown shape must fail closed");
    assert.ok(provider.every[0].includes("tool_search"));
    const results = agent.transcript.get()
      .filter((message) => message.role === "tool").map((message) => String(message.content));
    assert.match(results[0], /not available in this session: websearch/, "the loader refuses the switched-off tool");
    assert.match(results[1], /loaded: fetch/);
    assert.equal(provider.every[1].includes("websearch"), false, "still absent after the loader");
    assert.equal(provider.every[1].includes("fetch"), true, "the other built-ins stay, once loaded");
  } finally {
    cleanup(home);
  }
});

test("a real boolean true makes the search loadable", async () => {
  const home = tmpHome();
  try {
    fs.writeFileSync(settingsPath(home), JSON.stringify({ websearch_enabled: true }), "utf8");
    const provider = new CaptureProvider([["websearch"]]);
    const agent = new Agent({ sessionDir: path.join(home, "session"), task: "hi", home, provider });
    await agent.run();
    assert.equal(provider.every[0].includes("websearch"), false, "not in the first request");
    assert.ok(provider.every[0].includes("tool_search"));
    const results = agent.transcript.get()
      .filter((message) => message.role === "tool").map((message) => String(message.content));
    assert.match(results[0], /loaded: websearch/);
    assert.equal(provider.every[1].includes("websearch"), true, "a real boolean true keeps the search, once loaded");
  } finally {
    cleanup(home);
  }
});
