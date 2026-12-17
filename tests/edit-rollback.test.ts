import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { isMalformedConversation } from "../src/provider.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { isInjectedContext } from "./fixtures/messages.js";

/**
 * The model may edit its own context file. An edit the provider then refuses, because of the shape
 * it left the conversation in, is undone and the call is made again; a refusal that is not an
 * edit's doing is left to end the turn.
 */

const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };

function reply(toolCalls: ModelReply["toolCalls"] = [], content: string | null = null): ModelReply {
  return { content, toolCalls, usage };
}

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-edit-"));
}

/** The error a provider answers when the conversation's shape is wrong. */
function malformed(): Error & { body: string } {
  return Object.assign(new Error("Invalid parameter: messages[3] has a tool_call without a following tool result"), {
    body: JSON.stringify({ error: { message: "messages[3]: tool_call_id 'c1' has no tool output" } }),
    status: 400,
  });
}

/** The error a provider answers when the account or the network is at fault. */
function unreachable(): Error {
  return Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { status: 502 });
}

test("isMalformedConversation tells a refusal of the conversation's shape from other failures", () => {
  assert.equal(isMalformedConversation(malformed()), true);
  assert.equal(isMalformedConversation(new Error("Invalid request: 'messages.4.tool_calls[0].id' is required")), true);
  assert.equal(isMalformedConversation(new Error("tool output must be followed by a user message")), true);
  // The words each provider uses for a call with no result, or messages out of order.
  assert.equal(isMalformedConversation(new Error("messages.1.content.0.type: tool_use ids were found without tool_result blocks immediately after")), true, "tool_use without tool_result");
  assert.equal(isMalformedConversation(new Error("messages: roles must alternate between user and assistant, but multiple user roles in a row were found")), true, "roles must alternate");
  assert.equal(isMalformedConversation(new Error("Invalid parameter: messages with role 'tool' must be a response to a preceeding message with 'tool_calls'")), true, "a tool message with no call before it");
  assert.equal(isMalformedConversation(new Error("Please ensure that the number of function response parts is equal to the number of function call parts")), true, "function response without a call");
  // Other failures: the words are about the connection, the account or the context's size. One of
  // these names a message by position, and must still not be taken for a refusal of the shape.
  assert.equal(isMalformedConversation(unreachable()), false);
  assert.equal(isMalformedConversation(new Error("401 incorrect API key")), false);
  assert.equal(isMalformedConversation(new Error("This model's maximum context length is 128000 tokens")), false);
  assert.equal(isMalformedConversation(new Error("tool call to unknown function")), false);
  assert.equal(isMalformedConversation(new Error("Invalid 'messages[0].content': string too long. Expected a string with maximum length 1048576")), false, "a message that is too long is not a malformed conversation");
  assert.equal(isMalformedConversation(new Error("Invalid 'messages[2].content[1].text.url': string too long")), false);
});

test("a model edit the provider refuses is undone and the call is made again", async () => {
  const dir = tmp();
  const session = path.join(dir, "s");
  // The model's first command edits its own context: it removes the tool result of that very call's
  // predecessor would be too late, so the script removes the first tool result it finds once one is
  // there. The command is a script file, not an inline one: nested quotes do not survive a shell
  // on every platform. The harness takes the edit, as it is the model's to make; the provider then
  // refuses the conversation's shape, once.
  const transcriptPath = path.join(session, "transcript.json");
  const scriptPath = path.join(dir, "trim.mjs");
  fs.writeFileSync(scriptPath, [
    "import fs from 'node:fs';",
    `const file = ${JSON.stringify(transcriptPath)};`,
    "const items = JSON.parse(fs.readFileSync(file, 'utf8'));",
    "const first = items.findIndex((item) => item.role === 'tool');",
    "if (first < 0) process.exit(0);",
    "items.splice(first, 1);",
    "fs.writeFileSync(file, JSON.stringify(items));",
  ].join("\n"), "utf8");
  const editCommand = `node ${JSON.stringify(scriptPath)}`;
  let calls = 0;
  let refusals = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      calls += 1;
      const answered = new Set(messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id));
      const unanswered = messages.some((m) => m.role === "assistant" && (m.tool_calls ?? []).some((tc) => !answered.has(tc.id)));
      // The shape is refused whenever a call has no result, so the undo has to be what fixes it.
      if (unanswered) {
        refusals += 1;
        throw malformed();
      }
      if (calls === 1) {
        return reply([
          { id: "c1", name: "bash", arguments: { command: "echo hello", description: "a first command", timeout_s: 10 } },
        ], "Working.");
      }
      if (calls === 2) {
        // There is a tool result to remove now; the model trims its context with it.
        return reply([
          { id: "c2", name: "bash", arguments: { command: editCommand, description: "trim my context", timeout_s: 20 } },
        ], "Trimming my context.");
      }
      return reply([], "Done.");
    },
  };
  const events: string[] = [];
  const agent = new Agent({
    sessionDir: session, task: "edit the context", provider,
    configOverride: { workdir: dir, maxTurns: 6, stallThreshold: 0 },
    onEvent: (kind) => { events.push(kind); },
  });
  const result = await agent.run();
  assert.equal(result.status, "done", `the turn ended well: ${result.reply}`);
  assert.equal(refusals, 1, "the provider refused once, and the conversation it was given next was taken");
  assert.ok(events.includes("context_edit"), "the model's edit was taken in");
  assert.ok(events.includes("context_edit_undone"), "and reported as put back");
  // Every call in the saved conversation has a result of its own.
  const saved = JSON.parse(fs.readFileSync(transcriptPath, "utf8")) as ChatMessage[];
  const answered = new Set(saved.filter((m) => m.role === "tool").map((m) => m.tool_call_id));
  for (const m of saved) {
    for (const tc of m.tool_calls ?? []) assert.ok(answered.has(tc.id), `call ${tc.id} has a result`);
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test("a refusal before any call was accepted is not retried: there is nothing to go back to", async () => {
  const dir = tmp();
  let calls = 0;
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      calls += 1;
      throw malformed();
    },
  };
  const events: string[] = [];
  const agent = new Agent({
    sessionDir: path.join(dir, "s"), task: "nothing works", provider,
    configOverride: { workdir: dir, maxTurns: 4, stallThreshold: 0 },
    onEvent: (kind) => { events.push(kind); },
  });
  const result = await agent.run();
  assert.equal(result.status, "error");
  assert.equal(calls, 1, "the call was not repeated");
  assert.equal(events.includes("context_edit_undone"), false);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test("a refusal that is still there after the undo ends the turn, with the provider's reason", async () => {
  const dir = tmp();
  let calls = 0;
  // A provider that refuses every call: the undo cannot be what is wrong, so repeating it forever
  // would only spend money.
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      calls += 1;
      if (calls === 1) return reply([{ id: "c1", name: "bash", arguments: { command: "echo hello", description: "a first command", timeout_s: 10 } }], "Working.");
      throw malformed();
    },
  };
  const agent = new Agent({
    sessionDir: path.join(dir, "s"), task: "provider is broken", provider,
    configOverride: { workdir: dir, maxTurns: 4, stallThreshold: 0 },
  });
  const result = await agent.run();
  assert.equal(result.status, "error");
  assert.equal(calls, 3, "the call that was refused, one more after the undo, and no more");
  assert.match(result.reply, /tool_call|messages\[/i, "the turn's reply carries the provider's reason");
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test("a message the person queued during the turn survives the undo of a refused edit", async () => {
  const dir = tmp();
  const session = path.join(dir, "s");
  const transcriptPath = path.join(session, "transcript.json");
  const scriptPath = path.join(dir, "trim.mjs");
  fs.writeFileSync(scriptPath, [
    "import fs from 'node:fs';",
    `const file = ${JSON.stringify(transcriptPath)};`,
    "const items = JSON.parse(fs.readFileSync(file, 'utf8'));",
    "const first = items.findIndex((item) => item.role === 'tool');",
    "if (first < 0) process.exit(0);",
    "items.splice(first, 1);",
    "fs.writeFileSync(file, JSON.stringify(items));",
  ].join("\n"), "utf8");
  const seen: string[][] = [];
  let calls = 0;
  // Set once the model has answered for the second time: a message queued after that joins the
  // conversation after the snapshot the undo restores, which is where it used to be lost.
  let afterSecondReply: () => void = () => {};
  const secondReplied = new Promise<void>((resolve) => { afterSecondReply = resolve; });
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      calls += 1;
      seen.push(messages.filter((m) => m.role === "user" && !isInjectedContext(m)).map((m) => String(m.content)));
      const answered = new Set(messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id));
      const unanswered = messages.some((m) => m.role === "assistant" && (m.tool_calls ?? []).some((tc) => !answered.has(tc.id)));
      if (unanswered) throw malformed();
      if (calls === 1) return reply([{ id: "c1", name: "bash", arguments: { command: "echo hello", description: "a first command", timeout_s: 10 } }], "Working.");
      if (calls === 2) {
        const made = reply([{ id: "c2", name: "bash", arguments: { command: `node ${JSON.stringify(scriptPath)}`, description: "trim my context", timeout_s: 20 } }], "Trimming my context.");
        afterSecondReply();
        return made;
      }
      return reply([], "Done.");
    },
  };
  const agent = new Agent({
    sessionDir: session, task: "edit the context", provider,
    configOverride: { workdir: dir, maxTurns: 6, stallThreshold: 0 },
  });
  const run = agent.run();
  await secondReplied;
  agent.steer("and also check the tests");
  const result = await run;
  assert.equal(result.status, "done", `the turn ended well: ${result.reply}`);
  // The refused call had the message; so did the call made after the undo, and every later one.
  const withMessage = seen.map((users) => users.includes("and also check the tests"));
  assert.equal(withMessage[2], true, "the message was in the conversation for the call that was refused");
  assert.equal(withMessage[3], true, "and still there for the call made after the conversation was put back");
  const saved = JSON.parse(fs.readFileSync(transcriptPath, "utf8")) as ChatMessage[];
  assert.ok(saved.some((m) => m.role === "user" && m.content === "and also check the tests"),
    "the message is in the saved conversation");
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test("a refused edit is put back once for the whole turn, however many times the model makes it again", async () => {
  const dir = tmp();
  const session = path.join(dir, "s");
  const transcriptPath = path.join(session, "transcript.json");
  // A model that trims its context into a shape the provider refuses, and does it again as soon as
  // the conversation is put back. Being undone once is enough to show the model its edit does not
  // work; being undone on every turn would repeat the call and the command for the rest of the turn.
  const scriptPath = path.join(dir, "trim.mjs");
  fs.writeFileSync(scriptPath, [
    "import fs from 'node:fs';",
    `const file = ${JSON.stringify(transcriptPath)};`,
    "const items = JSON.parse(fs.readFileSync(file, 'utf8'));",
    "const first = items.findIndex((item) => item.role === 'tool');",
    "if (first < 0) process.exit(0);",
    "items.splice(first, 1);",
    "fs.writeFileSync(file, JSON.stringify(items));",
  ].join("\n"), "utf8");
  let calls = 0;
  let commands = 0;
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      calls += 1;
      const answered = new Set(messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id));
      const unanswered = messages.some((m) => m.role === "assistant" && (m.tool_calls ?? []).some((tc) => !answered.has(tc.id)));
      if (unanswered) throw malformed();
      // Every answer asks for the trimming command again, until the turn is stopped.
      commands += 1;
      return reply([{ id: `c${calls}`, name: "bash", arguments: { command: `node ${JSON.stringify(scriptPath)}`, description: "trim my context", timeout_s: 20 } }], "Trimming again.");
    },
  };
  const events: string[] = [];
  const agent = new Agent({
    sessionDir: session, task: "edit the context", provider,
    configOverride: { workdir: dir, maxTurns: 20, stallThreshold: 0 },
    onEvent: (kind) => { if (kind === "context_edit_undone") events.push(kind); },
  });
  const result = await agent.run();
  assert.equal(result.status, "error", "the turn ends with the provider's reason instead of looping");
  assert.equal(events.length, 1, "the conversation was put back exactly once");
  assert.ok(calls <= 6, `few calls were made: ${calls}`);
  assert.ok(commands <= 3, `few commands were run: ${commands}`);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
