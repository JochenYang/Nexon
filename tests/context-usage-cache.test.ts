import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  CONTEXT_COMPONENTS,
  estimateContextParts,
  estimateMessagesTokens,
  estimateTextTokens,
  estimateToolsTokens,
} from "../src/context-usage.js";
import { Transcript } from "../src/transcript.js";
import type { ChatMessage } from "../src/types.js";

/**
 * The pre-cache walk, kept here as the semantic reference: ASCII is one quarter, any other code
 * point four, arrays and nested objects are walked, and `image_url` / `image` values are skipped.
 */
function referenceQuarters(value: unknown): number {
  let quarters = 0;
  const walk = (input: unknown): void => {
    if (typeof input === "string") {
      for (const character of input) quarters += (character.codePointAt(0) ?? 0) < 0x80 ? 1 : 4;
    } else if (Array.isArray(input)) {
      for (const item of input) walk(item);
    } else if (input && typeof input === "object") {
      for (const [key, item] of Object.entries(input)) {
        if (key === "image_url" || key === "image") continue;
        walk(item);
      }
    }
  };
  walk(value);
  return quarters;
}

function referenceText(text: string): number {
  return Math.round(referenceQuarters(text) / 4);
}

function referenceMessages(messages: readonly ChatMessage[]): number {
  return Math.round(referenceQuarters(messages) / 4);
}

function referenceTools(tools: unknown): number {
  if (tools === undefined || tools === null) return 0;
  return Math.round(referenceQuarters(tools) / 4);
}

test("text estimates match the transcript rule for ASCII, non-ASCII and rounding", () => {
  const samples = ["", "a", "abcd", "abcde", "你好", "a你", "aa你", "mixed 中文 text", "😀"];
  for (const sample of samples) {
    assert.equal(estimateTextTokens(sample), referenceText(sample), `text ${JSON.stringify(sample)}`);
  }
  assert.equal(estimateTextTokens("abcd"), 1, "four ASCII characters are one token");
  assert.equal(estimateTextTokens("你好"), 2, "each non-ASCII code point is one token");
  assert.equal(estimateTextTokens("a你"), 1, "1 + 4 quarters rounds to 1 token");
  assert.equal(estimateTextTokens("aa你"), 2, "2 + 4 quarters rounds to 2 tokens");
});

test("message, tool and context-part estimates match the reference walk", () => {
  const messages: ChatMessage[] = [
    { role: "system", content: "You are Nexon." },
    { role: "user", content: "please 检查 the repo" },
    {
      role: "user",
      content: [
        { type: "text", text: "abcd" },
        { type: "image_url", image_url: { url: "data:image/png;base64," + "A".repeat(5000) } },
      ],
    },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", name: "bash", arguments: { command: "echo hi" } }] },
    { role: "tool", tool_call_id: "c1", content: "hi" },
  ];
  assert.equal(estimateMessagesTokens(messages), referenceMessages(messages));
  for (const message of messages) {
    assert.equal(estimateMessagesTokens([message]), referenceMessages([message]));
  }

  // One message's keys and values: "role" -> "user" (4 quarters) + "content" -> "abcd" (4 quarters).
  assert.equal(estimateMessagesTokens([{ role: "user", content: "abcd" }]), 2);

  const tools = [
    { type: "function", function: { name: "bash", description: "run a command", parameters: { type: "object" } } },
    { type: "function", function: { name: "read", description: "读取文件", parameters: { type: "object" } } },
  ];
  assert.equal(estimateToolsTokens(tools), referenceTools(tools));
  assert.equal(estimateToolsTokens(undefined), 0);
  assert.equal(estimateToolsTokens(null), 0);
  assert.equal(estimateToolsTokens("plain tool text"), referenceTools("plain tool text"));

  const parts = {
    systemPrompt: "system prompt 规则".repeat(10),
    memory: "memory entry".repeat(10),
    tools,
    skills: "skill catalog".repeat(10),
    messages,
    other: "trailing context 尾巴".repeat(5),
  };
  const estimated = estimateContextParts(parts);
  assert.deepEqual(Object.keys(estimated).sort(), [...CONTEXT_COMPONENTS].sort());
  assert.equal(estimated.SYSTEM_PROMPT, referenceText(parts.systemPrompt));
  assert.equal(estimated.MEMORY, referenceText(parts.memory));
  assert.equal(estimated.TOOLS, referenceTools(parts.tools));
  assert.equal(estimated.SKILLS, referenceText(parts.skills));
  assert.equal(estimated.MESSAGES, referenceMessages(parts.messages));
  assert.equal(estimated.OTHER, referenceText(parts.other));

  const otherMessages: ChatMessage[] = [{ role: "user", content: "tail message" }];
  const withOtherMessages = estimateContextParts({ ...parts, other: otherMessages });
  assert.equal(withOtherMessages.OTHER, referenceMessages(otherMessages));
});

test("image payloads are excluded and totals round after summing all messages", () => {
  const shortImage: ChatMessage = {
    role: "user",
    content: [
      { type: "text", text: "abcd" },
      { type: "image_url", image_url: { url: "x" } },
    ],
  };
  const longImage: ChatMessage = {
    role: "user",
    content: [
      { type: "text", text: "abcd" },
      { type: "image_url", image_url: { url: "x".repeat(50_000) } },
    ],
  };
  assert.equal(estimateMessagesTokens([shortImage]), estimateMessagesTokens([longImage]));
  assert.equal(estimateMessagesTokens([longImage]), referenceMessages([longImage]));

  const shortImageField = { role: "user", content: "hi", image: "x" } as unknown as ChatMessage;
  const longImageField = { role: "user", content: "hi", image: "x".repeat(50_000) } as unknown as ChatMessage;
  assert.equal(estimateMessagesTokens([longImageField]), estimateMessagesTokens([shortImageField]));

  // Each message has 4 ("user") + 1 ("a") = 5 quarters; two sum to 10 quarters and round once to 3.
  const pair: ChatMessage[] = [
    { role: "user", content: "a" },
    { role: "user", content: "a" },
  ];
  assert.equal(estimateMessagesTokens(pair), 3, "the sum is rounded once, not per message");
  assert.equal(estimateMessagesTokens(pair), referenceMessages(pair));
});

test("repeated calls on the same message object do not walk it again", () => {
  let reads = 0;
  const message = {
    role: "user",
    get content() {
      reads += 1;
      return "hello world";
    },
  } as unknown as ChatMessage;

  const first = estimateMessagesTokens([message]);
  assert.equal(reads, 1, "the first call walks the message once");
  assert.equal(estimateMessagesTokens([message]), first);
  assert.equal(reads, 1, "the cached count is reused for the same object");

  let changedReads = 0;
  const changed = {
    role: "user",
    get content() {
      changedReads += 1;
      return "hello world, changed";
    },
  } as unknown as ChatMessage;
  const changedEstimate = estimateMessagesTokens([changed]);
  assert.equal(changedReads, 1, "a new message object is walked");
  assert.notEqual(changedEstimate, first, "the changed content changes the estimate");
  estimateMessagesTokens([changed]);
  assert.equal(changedReads, 1, "and then cached by its own object identity");
});

test("tool definitions are cached per stable object and recomputed for new objects", () => {
  let reads = 0;
  const makeTools = (description: string): unknown => {
    const fn = {
      name: "bash",
      get description() {
        reads += 1;
        return description;
      },
    };
    return [{ type: "function", function: fn }];
  };

  const tools = makeTools("run a command");
  const first = estimateToolsTokens(tools);
  assert.equal(reads, 1);
  assert.equal(estimateToolsTokens(tools), first);
  assert.equal(reads, 1, "the same tool object is not walked again");

  const replacement = makeTools("run a command");
  assert.equal(estimateToolsTokens(replacement), first);
  assert.equal(reads, 2, "a new tool object is walked even when its contents match");
});

test("Transcript.estimateTokens shares the per-message cache with context usage", () => {
  const unused = path.join(os.tmpdir(), "nexon-context-usage-cache-unused.json");

  let reads = 0;
  const message = {
    role: "user",
    get content() {
      reads += 1;
      return "shared cache ".repeat(20);
    },
  } as unknown as ChatMessage;
  const transcript = new Transcript(unused, [message]);
  const fromTranscript = transcript.estimateTokens();
  assert.equal(reads, 1, "Transcript counts the message once");
  assert.equal(estimateMessagesTokens([message]), fromTranscript);
  assert.equal(reads, 1, "context usage reuses the transcript's cached count");
  assert.equal(new Transcript(unused, [message]).estimateTokens(), fromTranscript);
  assert.equal(reads, 1, "a fresh Transcript also reuses the shared cache");

  let reverseReads = 0;
  const reverseMessage = {
    role: "assistant",
    get content() {
      reverseReads += 1;
      return "context first ".repeat(20);
    },
  } as unknown as ChatMessage;
  const fromContext = estimateMessagesTokens([reverseMessage]);
  assert.equal(reverseReads, 1);
  assert.equal(new Transcript(unused, [reverseMessage]).estimateTokens(), fromContext);
  assert.equal(reverseReads, 1, "Transcript reuses a count first made by context usage");

  let changedReads = 0;
  const changed = {
    role: "user",
    get content() {
      changedReads += 1;
      return "changed";
    },
  } as unknown as ChatMessage;
  const expectedChanged = referenceMessages([{ role: "user", content: "changed" }]);
  assert.equal(new Transcript(unused, [changed]).estimateTokens(), expectedChanged);
  assert.equal(changedReads, 1);
});

test("text cache eviction keeps estimates correct across many distinct strings", () => {
  for (let index = 0; index < 300; index += 1) {
    const text = `entry ${index} ${"x".repeat(index % 17)}`;
    assert.equal(estimateTextTokens(text), referenceText(text));
  }
  // Re-counting the first strings after eviction must still match the rule.
  assert.equal(estimateTextTokens("entry 0 "), referenceText("entry 0 "));
});
