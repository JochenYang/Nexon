import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import {
  CAPABILITY_SUPPRESSION_TABLE,
  capabilityFlagsFromModel,
  planCapabilitySurface,
  suppressedCapabilities,
} from "../src/capability.js";
import { resolveGateAction, type ResolveGateInput } from "../src/permission-gate.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("conformance permissions: gate decision-table golden", () => {
  const cases: Array<{ name: string; input: ResolveGateInput }> = [
    {
      name: "deny rule beats full access and always_allow",
      input: {
        verdict: { action: "allow" },
        rule: { action: "deny", message: "rule refuses" },
        toolPolicy: "always_allow",
        mode: "full",
      },
    },
    {
      name: "terminal refusal stays a refusal",
      input: {
        verdict: { action: "deny", terminal: true, reason: "terminal", message: "terminal refusal" },
        toolPolicy: "always_allow",
        mode: "full",
      },
    },
    {
      name: "always_ask asks in autonomous mode",
      input: { verdict: { action: "allow" }, toolPolicy: "always_ask", mode: "autonomous" },
    },
    {
      name: "always_allow answers confirm ask",
      input: { verdict: { action: "ask", reason: "confirm" }, toolPolicy: "always_allow", mode: "confirm" },
    },
    {
      name: "plan mode keeps its own ask",
      input: { verdict: { action: "ask", reason: "network" }, toolPolicy: "always_allow", mode: "plan" },
    },
    {
      name: "side branch refuses writes",
      input: { verdict: { action: "allow" }, toolPolicy: "auto", mode: "full", sideBranch: true, readOnlyTool: false },
    },
    {
      name: "side branch allows read-only allow",
      input: { verdict: { action: "allow" }, toolPolicy: "auto", mode: "full", sideBranch: true, readOnlyTool: true },
    },
    {
      name: "side branch refuses read-only ask",
      input: { verdict: { action: "ask", reason: "confirm" }, toolPolicy: "auto", mode: "confirm", sideBranch: true, readOnlyTool: true },
    },
    {
      name: "approved ask stands",
      input: { verdict: { action: "ask", reason: "confirm" }, toolPolicy: "auto", mode: "confirm", approved: true },
    },
  ];
  const golden = [
    { action: "deny", source: "rule", message: "rule refuses" },
    { action: "deny", source: "policy", reason: "terminal", message: "terminal refusal", terminal: true },
    { action: "ask", source: "tool_policy", reason: "confirm" },
    { action: "allow", source: "tool_policy" },
    { action: "ask", source: "policy", reason: "network" },
    {
      action: "deny",
      source: "side_branch",
      message: "the side branch only runs read-only tools; open the main conversation to approve this",
    },
    { action: "allow", source: "policy" },
    {
      action: "deny",
      source: "side_branch",
      message: "the side branch cannot ask for approval; only read-only tools run there",
    },
    { action: "allow", source: "policy", reason: "confirm" },
  ];
  const actual = cases.map((entry) => resolveGateAction(entry.input));
  assert.deepEqual(actual, golden);
  assert.equal(
    JSON.stringify(actual),
    JSON.stringify(golden),
    "the serialized decision table is stable",
  );
});

test("conformance permissions: capability suppression is a deterministic table and defaults to none", () => {
  assert.equal(CAPABILITY_SUPPRESSION_TABLE.length, 3);
  assert.deepEqual(suppressedCapabilities(undefined), []);
  assert.deepEqual(suppressedCapabilities({}), []);
  assert.deepEqual(planCapabilitySurface(["read", "edit", "write"], null), {
    tools: ["read", "edit", "write"],
    suppressed: [],
  });
  assert.deepEqual(suppressedCapabilities({ nativeEditing: true }), [
    { tool: "edit", capability: "nativeEditing", reason: "model edits files natively" },
  ]);
  assert.deepEqual(suppressedCapabilities({ nativeSearch: true, nativeCodeExecution: true }), [
    { tool: "websearch", capability: "nativeSearch", reason: "provider searches the web natively" },
    { tool: "code", capability: "nativeCodeExecution", reason: "model executes code natively" },
  ]);
  assert.deepEqual(planCapabilitySurface(["read", "edit", "websearch", "bash", "code"], {
    nativeEditing: true,
    nativeSearch: true,
    nativeCodeExecution: true,
  }), {
    tools: ["read", "bash"],
    suppressed: [
      { tool: "edit", capability: "nativeEditing", reason: "model edits files natively" },
      { tool: "websearch", capability: "nativeSearch", reason: "provider searches the web natively" },
      { tool: "code", capability: "nativeCodeExecution", reason: "model executes code natively" },
    ],
  });
  assert.deepEqual(capabilityFlagsFromModel({ nativeSearch: true }), { nativeSearch: true });
});

class ScriptProvider implements Provider {
  i = 0;
  constructor(private readonly scripts: ModelReply[]) {}
  async chat(): Promise<ModelReply> {
    return this.scripts[Math.min(this.i++, this.scripts.length - 1)];
  }
}

class CaptureProvider implements Provider {
  toolsSeen: Array<Array<{ function?: { name?: string } }>> = [];
  readonly searchesItself?: boolean;
  constructor(searchesItself?: boolean) {
    if (searchesItself !== undefined) this.searchesItself = searchesItself;
  }
  async chat(_messages: ChatMessage[], tools: unknown[]): Promise<ModelReply> {
    this.toolsSeen.push(tools as Array<{ function?: { name?: string } }>);
    return { content: "done", toolCalls: [], usage: { promptTokens: 5, completionTokens: 2, cachedPromptTokens: 0 } };
  }
}

async function offeredNames(provider: CaptureProvider, extra: Record<string, unknown> = {}): Promise<string[]> {
  const dir = tmp("nexon-capabilities-");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  try {
    const agent = new Agent({
      sessionDir: path.join(dir, "session"),
      task: "hello",
      provider,
      home: path.join(dir, "home"),
      lazyTools: false,
      configOverride: { workdir: work, stallThreshold: 0 },
      ...extra,
    });
    assert.equal((await agent.run()).status, "done");
    return (provider.toolsSeen[0] ?? [])
      .map((definition) => definition.function?.name)
      .filter((name): name is string => typeof name === "string");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test("conformance permissions: agent suppresses redundant tools by capability without changing defaults", async () => {
  const baseline = await offeredNames(new CaptureProvider());
  assert.ok(baseline.includes("edit"), "default surface keeps edit");
  assert.ok(baseline.includes("code"), "default surface keeps code");
  assert.ok(baseline.includes("write"));
  assert.ok(baseline.includes("websearch"), "default surface keeps websearch");

  const suppressed = await offeredNames(new CaptureProvider(), {
    capabilities: { nativeEditing: true, nativeCodeExecution: true },
  });
  assert.equal(suppressed.includes("edit"), false, "native editing suppresses edit");
  assert.equal(suppressed.includes("code"), false, "native code execution suppresses code");
  assert.ok(suppressed.includes("write"), "write stays: native editing does not create files");
  assert.ok(suppressed.includes("bash"));
  assert.ok(suppressed.includes("websearch"), "unrelated capability keeps websearch");

  const nativeSearch = await offeredNames(new CaptureProvider(true));
  assert.equal(nativeSearch.includes("websearch"), false, "provider-side search suppresses websearch");
  assert.ok(nativeSearch.includes("edit"), "search capability does not touch editing");
});

test("conformance permissions: side branch and rule order cannot bypass a refusal", () => {
  const sideBranchWrite = resolveGateAction({
    verdict: { action: "ask", reason: "confirm" },
    rule: { action: "allow" },
    toolPolicy: "always_allow",
    mode: "full",
    sideBranch: true,
    readOnlyTool: false,
  });
  assert.equal(sideBranchWrite.action, "deny");
  assert.equal(sideBranchWrite.source, "side_branch");

  const ruleAllowOnDeny = resolveGateAction({
    verdict: { action: "deny", reason: "credential", message: "credential files are not read" },
    rule: { action: "allow" },
    toolPolicy: "auto",
    mode: "full",
  });
  assert.equal(ruleAllowOnDeny.action, "deny");
  assert.equal(ruleAllowOnDeny.source, "policy");

  const ruleAllowOnAsk = resolveGateAction({
    verdict: { action: "ask", reason: "confirm" },
    rule: { action: "allow" },
    toolPolicy: "auto",
    mode: "confirm",
  });
  assert.equal(ruleAllowOnAsk.action, "allow");
  assert.equal(ruleAllowOnAsk.source, "rule");
});

test("conformance permissions: a suppressed code tool cannot run when the model names it directly", async () => {
  const dir = tmp("nexon-capability-call-");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  try {
    const provider = new ScriptProvider([
      {
        content: null,
        toolCalls: [{ id: "c1", name: "code", arguments: { code: "result = 1;", rationale: "try" } }],
        usage: { promptTokens: 10, completionTokens: 4, cachedPromptTokens: 0 },
      },
      { content: "done", toolCalls: [], usage: { promptTokens: 10, completionTokens: 4, cachedPromptTokens: 0 } },
    ]);
    const agent = new Agent({
      sessionDir: path.join(dir, "session"),
      task: "run code",
      provider,
      home: path.join(dir, "home"),
      lazyTools: false,
      configOverride: { workdir: work, stallThreshold: 0 },
      capabilities: { nativeCodeExecution: true },
    });
    const result = await agent.run();
    assert.equal(result.status, "done");
    const toolMessage = agent.transcript.get().find((message) => message.role === "tool");
    assert.match(String(toolMessage?.content ?? ""), /not offered/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
