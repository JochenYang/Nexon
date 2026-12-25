import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { decideBuiltinTool, isReadOnlyToolCall } from "../src/policy.js";
import { parseToolPolicies, toolPolicyApplicable, toolPolicyFor } from "../src/tool-policies.js";
import { startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ModelReply } from "../src/types.js";

const quiet: Provider = {
  async chat(): Promise<ModelReply> {
    return { content: "", toolCalls: [], usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 } };
  },
};

test("tools that never ask have no per-tool policy and stay allowed in every mode", () => {
  for (const name of ["read", "grep", "find", "memory", "session_search", "skill_search", "ask", "render_widget", "present_plan", "update_steps"]) {
    assert.equal(toolPolicyApplicable(name), false, `${name} has no permission policy`);
    for (const mode of ["plan", "confirm", "autonomous", "full"] as const) {
      const verdict = decideBuiltinTool(name, name === "present_plan" ? { title: "Plan", body: "Steps" } : {}, mode);
      assert.equal(verdict.action, "allow", `${name} runs in ${mode}`);
    }
  }
  assert.equal(isReadOnlyToolCall("present_plan", { title: "Plan", body: "Steps" }), true,
    "a plan card does not request a checkpoint");
  assert.equal(toolPolicyApplicable("write"), true);
  assert.equal(toolPolicyApplicable("bash"), true);
  assert.equal(toolPolicyApplicable("computer"), true);
  assert.equal(toolPolicyApplicable("mcp__demo__tool"), true);
});

test("saved entries for no-policy tools are dropped, while applicable policies still apply", () => {
  assert.deepEqual(
    parseToolPolicies({ read: "always_ask", update_steps: "always_allow", present_plan: "always_ask", bash: "always_allow" }),
    { bash: "always_allow" },
  );
  assert.equal(toolPolicyFor({ read: "always_ask" }, "read"), "auto");
  assert.equal(toolPolicyFor({ "mcp__demo__tool": "always_ask" }, "mcp__demo__tool"), "always_ask");
});

test("the service marks which built-in tools offer a permission policy", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-policy-scope-"));
  const running = await startServer({ store: new SessionStore(home), provider: quiet, mcp: false });
  const url = new URL(running.url);
  try {
    const payload = await (await fetch(`${url.origin}/api/mcp`, {
      headers: { Authorization: `Bearer ${url.searchParams.get("token")}` },
    })).json() as { builtin?: Array<{ name: string; policy?: boolean }> };
    const byName = new Map((payload.builtin ?? []).map((row) => [row.name, row]));
    assert.equal(byName.get("update_steps")?.policy, false);
    assert.equal(byName.get("read")?.policy, false);
    assert.equal(byName.get("ask")?.policy, false);
    assert.equal(byName.get("present_plan")?.policy, false);
    assert.equal(byName.get("render_widget")?.policy, false);
    assert.equal(byName.get("bash")?.policy, true);
    assert.equal(byName.get("write")?.policy, true);
    assert.equal(byName.get("computer")?.policy, true);
    assert.equal(byName.get("agent")?.policy, false);
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the Tools page follows the service's policy flag instead of a local list", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "desktop", "renderer", "src");
  const tools = fs.readFileSync(path.join(root, "settings", "pages", "tools.tsx"), "utf8");
  assert.doesNotMatch(tools, /NON_GATED_TOOLS/, "no second list that can drift from the service");
  assert.match(tools, /policy: tool\.policy !== false/);
  assert.match(tools, /\{row\.policy \? \(/, "the selector is offered only when a policy applies");
  const api = fs.readFileSync(path.join(root, "api.ts"), "utf8");
  assert.ok((api.match(/policy\?: boolean/g) ?? []).length >= 2, "both MCP payload types carry the flag");
});
