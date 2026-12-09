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
  tools: unknown[] = [];
  async chat(_messages: ChatMessage[], offered: unknown[]): Promise<ModelReply> {
    this.tools = offered;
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
    const provider = new CaptureProvider();
    const agent = new Agent({ sessionDir: path.join(home, "session"), task: "hi", home, provider });
    await agent.run();
    assert.equal(toolNames(provider.tools).includes("websearch"), false, "an unknown shape must fail closed");
    assert.equal(toolNames(provider.tools).includes("fetch"), true, "the other built-ins stay");
  } finally {
    cleanup(home);
  }
});

test("a real boolean true keeps the search offered", async () => {
  const home = tmpHome();
  try {
    fs.writeFileSync(settingsPath(home), JSON.stringify({ websearch_enabled: true }), "utf8");
    const provider = new CaptureProvider();
    const agent = new Agent({ sessionDir: path.join(home, "session"), task: "hi", home, provider });
    await agent.run();
    assert.equal(toolNames(provider.tools).includes("websearch"), true);
  } finally {
    cleanup(home);
  }
});
