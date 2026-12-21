import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { recheckAfterApproval, resolveGateAction } from "../src/permission-gate.js";
import { SessionController, type UiEvent } from "../src/controller.js";
import { SessionStore, saveSettings, trustFolder } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

test("permission gate: deny rules and terminal refusals beat every mode and tool policy", () => {
  const denied = resolveGateAction({
    verdict: { action: "allow" },
    rule: { action: "deny", message: "a permission rule refuses this call" },
    toolPolicy: "always_allow",
    mode: "full",
  });
  assert.equal(denied.action, "deny");
  assert.equal(denied.source, "rule");

  const terminal = resolveGateAction({
    verdict: { action: "deny", terminal: true, reason: "terminal", message: "terminal refusal" },
    toolPolicy: "always_allow",
    mode: "full",
  });
  assert.equal(terminal.action, "deny");
  assert.equal(terminal.terminal, true);

  const alwaysAsk = resolveGateAction({
    verdict: { action: "allow" },
    toolPolicy: "always_ask",
    mode: "autonomous",
  });
  assert.deepEqual([alwaysAsk.action, alwaysAsk.source], ["ask", "tool_policy"]);

  const alwaysAllow = resolveGateAction({
    verdict: { action: "ask", reason: "confirm" },
    toolPolicy: "always_allow",
    mode: "confirm",
  });
  assert.deepEqual([alwaysAllow.action, alwaysAllow.source], ["allow", "tool_policy"]);

  // Plan mode keeps its own question even with always_allow.
  const planAsk = resolveGateAction({
    verdict: { action: "ask", reason: "network" },
    toolPolicy: "always_allow",
    mode: "plan",
  });
  assert.equal(planAsk.action, "ask");
});

test("permission gate: a side branch fails closed instead of asking or writing", () => {
  const write = resolveGateAction({
    verdict: { action: "allow" },
    toolPolicy: "auto",
    mode: "full",
    sideBranch: true,
    readOnlyTool: false,
  });
  assert.equal(write.action, "deny");
  assert.equal(write.source, "side_branch");
  assert.match(write.message ?? "", /read-only/);

  const read = resolveGateAction({
    verdict: { action: "allow" },
    toolPolicy: "auto",
    mode: "full",
    sideBranch: true,
    readOnlyTool: true,
  });
  assert.equal(read.action, "allow");

  const question = resolveGateAction({
    verdict: { action: "ask", reason: "confirm" },
    toolPolicy: "auto",
    mode: "confirm",
    sideBranch: true,
    readOnlyTool: true,
  });
  assert.equal(question.action, "deny");
  assert.equal(question.source, "side_branch");
});

test("permission gate: the approval recheck refuses a call whose policy changed while the card was open", () => {
  const allowed = recheckAfterApproval({
    verdict: { action: "ask", reason: "confirm" },
    toolPolicy: "auto",
    mode: "confirm",
  });
  assert.equal(allowed.action, "allow");
  assert.equal(allowed.source, "approval_recheck");

  const refused = recheckAfterApproval({
    verdict: { action: "allow" },
    rule: { action: "deny", message: "a permission rule refuses this call" },
    toolPolicy: "auto",
    mode: "confirm",
  });
  assert.equal(refused.action, "deny");
  assert.equal(refused.source, "approval_recheck");
  assert.match(refused.message ?? "", /policy recheck/);
});

const usage = { promptTokens: 8, completionTokens: 4, cachedPromptTokens: 0 };

function providerFor(command: string): Provider {
  return {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
      const answered = lastAssistant
        ? messages.slice(messages.indexOf(lastAssistant) + 1).some((m) => m.role === "tool")
        : false;
      if (answered) return { content: "done", toolCalls: [], usage };
      return {
        content: "running",
        toolCalls: [{ id: "call_1", name: "bash", arguments: { command, description: "the command under test" } }],
        usage,
      };
    },
  };
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("controller: a deny rule added while the approval card is open stops the command after approval", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-gate-recheck-"));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const store = new SessionStore(home);
  const record = store.create(work);
  trustFolder(work, home);
  store.patch(record.id, { mode: "confirm" });
  const controller = new SessionController({
    id: record.id,
    cwd: record.cwd,
    store,
    provider: providerFor("mkdir -p should-not-exist"),
  });
  const events: UiEvent[] = [];
  const unsubscribe = controller.subscribe((event) => events.push(event));
  try {
    controller.send("go");
    await waitFor(() => events.some((event) => event.type === "approval_request"), "the approval card");
    const card = events.find((event) => event.type === "approval_request") as UiEvent;
    // While the person is deciding, a deny rule lands for this command.
    saveSettings({ permission_rules: [{ tool: "bash", pattern: "mkdir -p should-not-exist", decision: "deny" }] }, home);
    controller.approve(String(card.id), true);
    await waitFor(() => events.some((event) => event.type === "idle"), "the turn to end");
    assert.equal(fs.existsSync(path.join(work, "should-not-exist")), false, "the command never ran");
    const toolMessages = controller.agent.transcript.get().filter((message) => message.role === "tool");
    assert.match(toolMessages.map((message) => String(message.content ?? "")).join("\n"), /policy recheck/);
  } finally {
    unsubscribe();
    controller.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
