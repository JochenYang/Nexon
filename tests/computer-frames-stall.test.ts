import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { clearComputerConversation, closeComputerHelper, COMPUTER_TOOL, runComputerBatch } from "../src/computer.js";
import { replaceOldestImages } from "../src/media.js";
import { runBuiltinTool } from "../src/tools/index.js";
import type { ChatMessage, ContentPart } from "../src/types.js";

after(() => closeComputerHelper());

/** A helper that answers each request line with the next scripted answer. */
function sequenceHelper(answers: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-computer-frames-"));
  const file = path.join(dir, "helper.mjs");
  const answersFile = path.join(dir, "answers.json");
  fs.writeFileSync(answersFile, JSON.stringify(answers), "utf8");
  fs.writeFileSync(file, `
    import fs from "node:fs";
    const answers = JSON.parse(fs.readFileSync(${JSON.stringify(answersFile)}, "utf8"));
    let index = 0;
    process.stdout.write(JSON.stringify({ ok: true, ready: true, desktop: "FakeShadow" }) + "\\n");
    let buffer = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buffer += chunk;
      for (;;) {
        const at = buffer.indexOf("\\n");
        if (at < 0) return;
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (!line) continue;
        const answer = answers[Math.min(index, answers.length - 1)];
        index += 1;
        process.stdout.write(JSON.stringify(answer) + "\\n");
      }
    });
    process.stdin.on("end", () => process.exit(0));
  `, "utf8");
  return file;
}

const PNG_A = Buffer.from([137, 80, 78, 71, 1]).toString("base64");
const PNG_B = Buffer.from([137, 80, 78, 71, 2]).toString("base64");
const PNG_C = Buffer.from([137, 80, 78, 71, 3]).toString("base64");
const PNG_D = Buffer.from([137, 80, 78, 71, 4]).toString("base64");

function answer(png: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ok: true, desktop: "FakeShadow", width: 640, height: 360, png, windows: 1, ...extra };
}

test("history frames: the second batch carries the previous frame and the first batch carries none", async () => {
  const helper = sequenceHelper([answer(PNG_A, { changed: true, settled: true }), answer(PNG_B, { changed: true, settled: true })]);
  const dirs = [path.dirname(helper)];
  try {
    const scope = "frames-basic";
    const first = await runComputerBatch({ actions: [{ kind: "click", x: 10, y: 20 }] }, { helperPath: helper, scope });
    assert.equal(first.ok, true, first.text);
    assert.equal(first.history, undefined, "the first batch has no earlier frame");
    assert.doesNotMatch(first.text, /earlier screenshot/i);

    const second = await runComputerBatch({ actions: [{ kind: "click", x: 10, y: 20 }] }, { helperPath: helper, scope });
    assert.equal(second.ok, true, second.text);
    assert.equal(second.history?.length, 1);
    assert.equal(second.history?.[0]?.base64, PNG_A);
    assert.match(second.text, /earlier screenshot/i);
    assert.match(second.text, /1 batch ago/i);
    assert.deepEqual((second.structured as Record<string, unknown>).history, ["click (10,20)"]);

    // The same picture as the current frame is not attached a second time.
    const sameHelper = sequenceHelper([answer(PNG_A), answer(PNG_A), answer(PNG_A)]);
    dirs.push(path.dirname(sameHelper));
    const dedupe = "frames-dedupe";
    await runComputerBatch({ actions: [{ kind: "click", x: 10, y: 20 }] }, { helperPath: sameHelper, scope: dedupe });
    const third = await runComputerBatch({ actions: [{ kind: "click", x: 10, y: 20 }] }, { helperPath: sameHelper, scope: dedupe });
    assert.equal(third.ok, true, third.text);
    assert.equal(third.history, undefined, "an identical earlier frame is skipped");
    const fourth = await runComputerBatch({ actions: [{ kind: "click", x: 10, y: 20 }] }, { helperPath: sameHelper, scope: dedupe });
    assert.equal(fourth.ok, true, fourth.text);
    assert.equal(fourth.history, undefined, "an identical earlier frame is skipped");
  } finally {
    closeComputerHelper();
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("history frames: age labels stay true after a duplicate is skipped, and two equal older frames appear once", async () => {
  const helper = sequenceHelper([answer(PNG_A), answer(PNG_B), answer(PNG_B), answer(PNG_C)]);
  try {
    const scope = "frames-ages";
    await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: helper, scope });
    await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: helper, scope });
    // Png B again: B is skipped as identical to the current frame, so A is two batches back.
    const third = await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: helper, scope });
    assert.equal(third.ok, true, third.text);
    assert.deepEqual(third.history?.map((frame) => frame.base64), [PNG_A]);
    assert.match(third.text, /2 batches ago/i);

    // Png C: the two stored B frames collapse to one, one batch back.
    const fourth = await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: helper, scope });
    assert.equal(fourth.ok, true, fourth.text);
    assert.deepEqual(fourth.history?.map((frame) => frame.base64), [PNG_B]);
    assert.match(fourth.text, /1 batch ago/i);
    assert.doesNotMatch(fourth.text, /2 batches ago/i);
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});

test("history frames: clearing a conversation drops kept frames", async () => {
  const helper = sequenceHelper([answer(PNG_A), answer(PNG_B)]);
  try {
    const scope = "frames-clear";
    const first = await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: helper, scope });
    assert.equal(first.ok, true, first.text);
    clearComputerConversation(scope);
    const second = await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: helper, scope });
    assert.equal(second.ok, true, second.text);
    assert.equal(second.history, undefined, "a cleared conversation does not see earlier frames");
    assert.doesNotMatch(second.text, /earlier screenshot/i);
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});

test("history frames: at most two are kept, newest first, and scopes stay apart", async () => {
  const helper = sequenceHelper([answer(PNG_A), answer(PNG_B), answer(PNG_C), answer(PNG_D), answer(PNG_D)]);
  try {
    const scope = "frames-limit";
    await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: helper, scope });
    await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: helper, scope });
    const third = await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: helper, scope });
    assert.deepEqual(third.history?.map((frame) => frame.base64), [PNG_B, PNG_A]);
    const fourth = await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: helper, scope });
    assert.deepEqual(fourth.history?.map((frame) => frame.base64), [PNG_C, PNG_B]);

    const other = await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: helper, scope: "frames-other" });
    assert.equal(other.ok, true, other.text);
    assert.equal(other.history, undefined, "another conversation does not see this scope's frames");
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});

test("history frames: the tool result parts are text, earlier frames, then the current image", async () => {
  const helper = sequenceHelper([answer(PNG_A), answer(PNG_B)]);
  try {
    const options = { computer: { helperPath: helper, scope: "frames-parts" } };
    const first = await runBuiltinTool("computer", { actions: [{ kind: "click", x: 5, y: 5 }] }, undefined, options);
    assert.equal(first.ok, true, first.text);
    assert.equal(first.parts?.length, 2);
    const second = await runBuiltinTool("computer", { actions: [{ kind: "screenshot" }] }, undefined, options);
    assert.equal(second.ok, true, second.text);
    assert.equal(second.parts?.length, 3);
    assert.equal(second.parts?.[0]?.type, "text");
    assert.match(String((second.parts?.[0] as { text?: string } | undefined)?.text), /earlier screenshot/i);
    assert.equal(second.parts?.[1]?.type, "image_url");
    assert.match(String((second.parts?.[1] as { image_url?: { url?: string } }).image_url?.url), new RegExp(PNG_A.replace(/[+/=]/g, "\\$&")));
    assert.equal(second.parts?.[2]?.type, "image_url");
    assert.match(String((second.parts?.[2] as { image_url?: { url?: string } }).image_url?.url), new RegExp(PNG_B.replace(/[+/=]/g, "\\$&")));
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});

test("history frames: image pruning drops older history frames before the current screenshot", async () => {
  const helper = sequenceHelper([answer(PNG_A), answer(PNG_B), answer(PNG_C)]);
  try {
    const options = { computer: { helperPath: helper, scope: "frames-prune" } };
    await runBuiltinTool("computer", { actions: [{ kind: "screenshot" }] }, undefined, options);
    await runBuiltinTool("computer", { actions: [{ kind: "screenshot" }] }, undefined, options);
    const third = await runBuiltinTool("computer", { actions: [{ kind: "screenshot" }] }, undefined, options);
    assert.equal(third.ok, true, third.text);
    assert.equal(third.parts?.length, 4, "text, two history frames and the current screenshot");
    const message = { role: "tool", content: third.parts } as unknown as ChatMessage;
    const pruned = replaceOldestImages([message], 1, "history_image_dropped");
    assert.equal(pruned.omitted, 1);
    const content = pruned.messages[0]?.content;
    assert.ok(Array.isArray(content));
    const images = content.filter((entry) => entry.type === "image_url") as Array<{ image_url: { url: string } }>;
    assert.equal(images.length, 2, "the oldest frame was replaced");
    assert.match(images[0]?.image_url.url ?? "", new RegExp(PNG_B.replace(/[+/=]/g, "\\$&")));
    assert.match(images[1]?.image_url.url ?? "", new RegExp(PNG_C.replace(/[+/=]/g, "\\$&")), "the current screenshot is last and survives");
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});

test("history frames: a tight image byte budget drops history frames before the current screenshot", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-frames-budget-"));
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-frames-budget-session-"));
  try {
    const { Agent } = await import("../src/agent.js");
    const oldPng = Buffer.from([137, 80, 78, 71, ...Array(60).fill(7)]).toString("base64");
    const currentPng = Buffer.from([137, 80, 78, 71, 2]).toString("base64");
    const oldUrl = `data:image/png;base64,${oldPng}`;
    const currentUrl = `data:image/png;base64,${currentPng}`;
    const agent = new Agent({
      sessionDir,
      task: "image budget",
      provider: {
        async chat() { return { content: "done", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } }; },
      },
      home,
      configOverride: { workdir: os.tmpdir(), stallThreshold: 0 },
      imageBudgetBytes: Buffer.byteLength(currentUrl, "utf8") + 10,
    });
    const attach = (agent as unknown as {
      attachToolImages: (text: string, parts: ContentPart[], meta: { name: string; tool?: string }, announce: (reason: string) => void) => ChatMessage["content"];
    }).attachToolImages.bind(agent);
    const parts: ContentPart[] = [
      { type: "text", text: "computer result" },
      { type: "image_url", image_url: { url: oldUrl, detail: "auto" } },
      { type: "image_url", image_url: { url: currentUrl, detail: "auto" } },
    ];
    const degraded: Array<{ reason: string; omitted?: number }> = [];
    const content = attach("computer result", parts, { name: "image", tool: "computer" }, (reason, omitted) => degraded.push({ reason, omitted }));
    assert.ok(Array.isArray(content), "the current screenshot is still attached");
    const images = content.filter((part) => part.type === "image_url") as Array<{ image_url: { url: string } }>;
    assert.equal(images.length, 1);
    assert.equal(images[0]?.image_url.url, currentUrl, "the history frame was dropped, not the current screenshot");
    assert.equal(degraded[0]?.reason, "transcript_image_budget_exceeded");
    assert.equal(degraded[0]?.omitted, 1, "the degraded event counts the dropped picture");
    assert.match(JSON.stringify(content), /earlier picture was left out/i);

    // Existing transcript pictures are pruned after the history frame is gone, so the current
    // screenshot still fits even though the first prune bailed out on the larger addition.
    const pruneSessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-frames-prune-session-"));
    const pruneAgent = new Agent({
      sessionDir: pruneSessionDir,
      task: "image budget prune",
      provider: {
        async chat() { return { content: "done", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } }; },
      },
      home,
      configOverride: { workdir: os.tmpdir(), stallThreshold: 0 },
      imageBudgetBytes: 10_000,
    });
    const existingUrl = `data:image/png;base64,${"A".repeat(8000)}`;
    const historyUrl = `data:image/png;base64,${"B".repeat(8000)}`;
    const bigCurrentUrl = `data:image/png;base64,${"C".repeat(5000)}`;
    pruneAgent.transcript.replaceAll([
      ...pruneAgent.transcript.get(),
      { role: "user", content: "earlier turn" },
      {
        role: "tool",
        tool_call_id: "old-call",
        content: [{ type: "text", text: "old result" }, { type: "image_url", image_url: { url: existingUrl, detail: "auto" } }],
      },
    ] as ChatMessage[]);
    const attachPrune = (pruneAgent as unknown as {
      attachToolImages: (text: string, parts: ContentPart[], meta: { name: string; tool?: string }, announce: (reason: string, omitted?: number) => void) => ChatMessage["content"];
    }).attachToolImages.bind(pruneAgent);
    const pruneContent = attachPrune(
      "computer result",
      [
        { type: "text", text: "computer result" },
        { type: "image_url", image_url: { url: historyUrl, detail: "auto" } },
        { type: "image_url", image_url: { url: bigCurrentUrl, detail: "auto" } },
      ],
      { name: "image", tool: "computer" },
      () => {},
    );
    assert.ok(Array.isArray(pruneContent), "the current screenshot survives after pruning older transcript pictures");
    const pruneImages = pruneContent.filter((part) => part.type === "image_url") as Array<{ image_url: { url: string } }>;
    assert.equal(pruneImages.length, 1);
    assert.equal(pruneImages[0]?.image_url.url, bigCurrentUrl);
    const transcriptStillHasImage = pruneAgent.transcript.get().some((message) =>
      Array.isArray(message.content) && message.content.some((part) => part.type === "image_url"));
    assert.equal(transcriptStillHasImage, false, "the older transcript picture was pruned to make room");
    fs.rmSync(pruneSessionDir, { recursive: true, force: true });

    // When even the current screenshot cannot fit, the result degrades to text as before.
    const tightSessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-frames-tight-session-"));
    const tight = new Agent({
      sessionDir: tightSessionDir,
      task: "image budget tight",
      provider: {
        async chat() { return { content: "done", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } }; },
      },
      home,
      configOverride: { workdir: os.tmpdir(), stallThreshold: 0 },
      imageBudgetBytes: 5,
    });
    const attachTight = (tight as unknown as {
      attachToolImages: (text: string, parts: ContentPart[], meta: { name: string; tool?: string }, announce: (reason: string) => void) => ChatMessage["content"];
    }).attachToolImages.bind(tight);
    const textOnly = attachTight("computer result", parts.slice(2), { name: "image", tool: "computer" }, () => {});
    assert.equal(typeof textOnly, "string");
    assert.match(String(textOnly), /image was not attached/i);
    fs.rmSync(tightSessionDir, { recursive: true, force: true });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }
});

test("stall: the same action twice with no visible change is reported, and a visible change clears it", async () => {
  const unchanged = (): Record<string, unknown> => ({ ok: true, desktop: "FakeShadow", width: 640, height: 360, changed: false, settled: true });
  const changed = (): Record<string, unknown> => ({ ok: true, desktop: "FakeShadow", width: 640, height: 360, changed: true, settled: true });
  const helper = sequenceHelper([unchanged(), unchanged(), unchanged(), changed(), unchanged(), unchanged()]);
  try {
    const scope = "stall-unchanged";
    const click = { actions: [{ kind: "click" as const, x: 10, y: 20 }] };
    const first = await runComputerBatch(click, { helperPath: helper, scope });
    assert.equal(first.ok, true, first.text);
    assert.equal((first.structured as Record<string, unknown>).stalled, undefined);
    assert.doesNotMatch(first.text, /stalled:/i);
    assert.match(first.text, /no visible change/i);

    const second = await runComputerBatch(click, { helperPath: helper, scope });
    assert.match(second.text, /stalled:/i);
    assert.match(second.text, /re-read|another target|different/i);
    assert.equal((second.structured as Record<string, unknown>).stalled, true);
    assert.equal((second.structured as Record<string, unknown>).stallCount, 2);

    const third = await runComputerBatch(click, { helperPath: helper, scope });
    assert.equal((third.structured as Record<string, unknown>).stallCount, 3);

    const recovered = await runComputerBatch(click, { helperPath: helper, scope });
    assert.equal((recovered.structured as Record<string, unknown>).stalled, undefined, "a visible change clears the stall");
    assert.doesNotMatch(recovered.text, /stalled:/i);

    const fresh = await runComputerBatch(click, { helperPath: helper, scope });
    assert.equal((fresh.structured as Record<string, unknown>).stalled, undefined, "after clearing, one unchanged attempt is not a stall yet");

    const other = await runComputerBatch({ actions: [{ kind: "click", x: 99, y: 99 }] }, { helperPath: helper, scope });
    assert.equal((other.structured as Record<string, unknown>).stalled, undefined, "a different target starts its own count");
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});

test("stall: the same element failing with stale_target twice is reported and a new target resets it", async () => {
  const stale = { ok: false, error: "stale_target: element expired", ran: [] };
  const helper = sequenceHelper([stale, stale, stale]);
  try {
    const scope = "stall-stale";
    const first = await runComputerBatch({ actions: [{ kind: "click", element_id: "#3" }] }, { helperPath: helper, scope });
    assert.equal(first.ok, false);
    assert.doesNotMatch(first.text, /stalled:/i);

    const second = await runComputerBatch({ actions: [{ kind: "click", element_id: "#3" }] }, { helperPath: helper, scope });
    assert.equal(second.ok, false);
    assert.match(second.text, /stalled:/i);
    assert.match(second.text, /element #3/i);
    assert.match(second.text, /read the screen again/i);
    assert.equal(second.structured?.stalled, true);
    assert.equal(second.structured?.stallCount, 2);

    const other = await runComputerBatch({ actions: [{ kind: "click", element_id: "#4" }] }, { helperPath: helper, scope });
    assert.equal(other.ok, false);
    assert.equal(other.structured?.stalled, undefined, "a different element starts its own count");
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});

test("stall: unchanged and stale signals do not add up, and an intervening batch resets the run", async () => {
  const unchanged = { ok: true, desktop: "FakeShadow", width: 640, height: 360, changed: false, settled: true };
  const stale = { ok: false, error: "stale_target: element expired", ran: [] };
  const helper = sequenceHelper([
    unchanged, // 1: click #3 no change
    stale, // 2: click #3 stale — a different signal, must not be "stale twice"
    unchanged, // 3: click #3 no change — a different signal again
    stale, // 4: click #3 stale (counter starts at 1 because the success cleared it)
    stale, // 5: click #3 stale twice in a row -> stalled
    unchanged, // 6: click #3 no change (different kind starts over)
    { ok: true, desktop: "FakeShadow", width: 640, height: 360, changed: false, settled: true }, // 7: launch ends the run
    unchanged, // 8: click #3 no change after launch -> not a stall
  ]);
  try {
    const scope = "stall-mixed";
    const click = { actions: [{ kind: "click" as const, element_id: "#3" }] };
    const one = await runComputerBatch(click, { helperPath: helper, scope });
    assert.equal(one.structured?.stalled, undefined);
    const two = await runComputerBatch(click, { helperPath: helper, scope });
    assert.equal(two.structured?.stalled, undefined, "a stale failure is not an unchanged attempt");
    const three = await runComputerBatch(click, { helperPath: helper, scope });
    assert.equal(three.structured?.stalled, undefined, "a success clears the stale run");
    const four = await runComputerBatch(click, { helperPath: helper, scope });
    assert.equal(four.structured?.stalled, undefined, "the preceding success broke the stale sequence");
    const five = await runComputerBatch(click, { helperPath: helper, scope });
    assert.equal(five.structured?.stalled, true);
    assert.equal(five.structured?.stallCount, 2);
    const six = await runComputerBatch(click, { helperPath: helper, scope });
    assert.equal(six.structured?.stalled, undefined, "a different signal starts its own count");
    const seven = await runComputerBatch({ actions: [{ kind: "launch", path: "C:\\Apps\\notes.exe" }] }, { helperPath: helper, scope });
    assert.equal(seven.structured?.stalled, undefined);
    const eight = await runComputerBatch(click, { helperPath: helper, scope });
    assert.equal(eight.structured?.stalled, undefined, "a launch batch ends the run");
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});

test("stall: stale identity is the failed element, not the whole batch, and an unknown failed index never stalls", async () => {
  const stale = { ok: false, error: "stale_target: element expired", ran: ["click"] };
  const staleFirst = { ok: false, error: "stale_target: element expired", ran: [] };
  const helper = sequenceHelper([
    { ...stale, ran: ["click", "click"] }, // batch [click #1, click #2] failed at index 1 (if ran=2 invalid -> ran null path)
    staleFirst, // batch [click #1] failed at index 0
    staleFirst, // batch [click #1, key ctrl+s] failed at index 0 -> same element #1
  ]);
  try {
    const scope = "stall-identity";
    // ran has two completed clicks but the batch has only two actions: index 2 is out of range, so
    // the failure cannot name an element and must not count.
    const invalid = await runComputerBatch(
      { actions: [{ kind: "click", element_id: "#1" }, { kind: "click", element_id: "#2" }] },
      { helperPath: helper, scope },
    );
    assert.equal(invalid.ok, false);
    const first = await runComputerBatch(
      { actions: [{ kind: "click", element_id: "#1" }] },
      { helperPath: helper, scope },
    );
    assert.equal(first.structured?.stalled, undefined);
    const second = await runComputerBatch(
      { actions: [{ kind: "click", element_id: "#1" }, { kind: "key", keys: "ctrl+s" }] },
      { helperPath: helper, scope },
    );
    assert.equal(second.structured?.stalled, true, "the same element #1 failed twice although the rest of the batch differed");
    assert.match(second.text, /element #1/i);
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});

test("stall: a two-action batch failing on different elements is not a repeated stale element", async () => {
  const helper = sequenceHelper([
    { ok: false, error: "stale_target: element expired", ran: ["click"] },
    { ok: false, error: "stale_target: element expired", ran: [] },
  ]);
  try {
    const scope = "stall-partway";
    const first = await runComputerBatch(
      { actions: [{ kind: "click", element_id: "#1" }, { kind: "click", element_id: "#2" }] },
      { helperPath: helper, scope },
    );
    assert.equal(first.ok, false);
    // The first batch failed on #2 (index 1); the second fails on #1 (index 0): different elements.
    const second = await runComputerBatch(
      { actions: [{ kind: "click", element_id: "#1" }] },
      { helperPath: helper, scope },
    );
    assert.equal(second.ok, false);
    assert.equal(second.structured?.stalled, undefined);
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});

test("stall: a helper that omits ran never claims a repeated stale element", async () => {
  const helper = sequenceHelper([
    { ok: false, error: "stale_target: element expired" },
    { ok: false, error: "stale_target: element expired" },
  ]);
  try {
    const scope = "stall-no-ran";
    const click = { actions: [{ kind: "click" as const, element_id: "#3" }] };
    const first = await runComputerBatch(click, { helperPath: helper, scope });
    const second = await runComputerBatch(click, { helperPath: helper, scope });
    assert.equal(first.ok, false);
    assert.equal(second.ok, false);
    assert.equal(first.structured, undefined);
    assert.equal(second.structured, undefined);
    assert.doesNotMatch(second.text, /stalled:/i);
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});

test("stall: action identity includes button and typed text, and get_text never counts", async () => {
  const unchanged = { ok: true, desktop: "FakeShadow", width: 640, height: 360, changed: false, settled: true };
  const helper = sequenceHelper([
    unchanged, unchanged, unchanged, // left click, right click, right click again
    unchanged, unchanged, // type "abc", type "xyz"
    unchanged, unchanged, unchanged, // click, get_text, click
    unchanged, unchanged, // [click, get_text] twice
  ]);
  try {
    const overrides = { helperPath: helper };
    const scope = "stall-identity-actions";
    const left = await runComputerBatch({ actions: [{ kind: "click", x: 10, y: 20 }] }, { ...overrides, scope });
    assert.equal(left.structured?.stalled, undefined);
    const right = await runComputerBatch({ actions: [{ kind: "click", x: 10, y: 20, button: "right" }] }, { ...overrides, scope });
    assert.equal(right.structured?.stalled, undefined, "a different mouse button is a different action");
    const rightAgain = await runComputerBatch({ actions: [{ kind: "click", x: 10, y: 20, button: "right" }] }, { ...overrides, scope });
    assert.equal(rightAgain.structured?.stalled, true);

    const textScope = "stall-identity-text";
    const firstText = await runComputerBatch({ actions: [{ kind: "type", text: "abc" }] }, { ...overrides, scope: textScope });
    assert.equal(firstText.structured?.stalled, undefined);
    const secondText = await runComputerBatch({ actions: [{ kind: "type", text: "xyz" }] }, { ...overrides, scope: textScope });
    assert.equal(secondText.structured?.stalled, undefined, "different typed text is a different action");

    const readScope = "stall-identity-read";
    const clickOne = await runComputerBatch({ actions: [{ kind: "click", x: 10, y: 20 }] }, { ...overrides, scope: readScope });
    assert.equal(clickOne.structured?.stalled, undefined);
    const getText = await runComputerBatch({ actions: [{ kind: "invoke", action: "get_text", element_id: "#1" }] }, { ...overrides, scope: readScope });
    assert.equal(getText.structured?.stalled, undefined);
    const clickTwo = await runComputerBatch({ actions: [{ kind: "click", x: 10, y: 20 }] }, { ...overrides, scope: readScope });
    assert.equal(clickTwo.structured?.stalled, undefined, "a read-only get_text batch ends the unchanged run");
    const mixed = {
      actions: [
        { kind: "click" as const, x: 10, y: 20 },
        { kind: "invoke" as const, action: "get_text" as const, element_id: "#1" },
      ],
    };
    const mixedOne = await runComputerBatch(mixed, { ...overrides, scope: readScope });
    const mixedTwo = await runComputerBatch(mixed, { ...overrides, scope: readScope });
    assert.equal(mixedOne.structured?.stalled, undefined);
    assert.equal(mixedTwo.structured?.stalled, undefined, "a batch ending with get_text never counts as an unchanged action");
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});

test("history frames: dispose and retract clear the conversation's kept frames", async () => {
  const helper = sequenceHelper([answer(PNG_A), answer(PNG_B), answer(PNG_A)]);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-frames-home-"));
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-frames-session-"));
  try {
    const { Agent } = await import("../src/agent.js");
    const agent = new Agent({
      sessionDir,
      task: "frames lifecycle",
      provider: {
        async chat() { return { content: "done", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } }; },
      },
      home,
      configOverride: { workdir: os.tmpdir(), stallThreshold: 0 },
    });
    const first = await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: helper, scope: agent.sessionDir });
    assert.equal(first.ok, true, first.text);
    agent.dispose();
    const second = await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: helper, scope: agent.sessionDir });
    assert.equal(second.ok, true, second.text);
    assert.equal(second.history, undefined, "closing a conversation drops kept frames");

    // A taken-back message calls the same clear through Agent.clearComputerHistory().
    agent.clearComputerHistory();
    const third = await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: helper, scope: agent.sessionDir });
    assert.equal(third.ok, true, third.text);
    assert.equal(third.history, undefined, "clearing computer history drops kept frames");

    const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
    assert.match(fs.readFileSync(path.join(root, "src/controller.ts"), "utf8"), /clearComputerHistory\(\)/, "retract clears kept frames too");
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }
});

test("the computer tool description names earlier screenshots and the stalled signal", () => {
  const description = COMPUTER_TOOL.function.description;
  assert.match(description, /earlier screenshot/i);
  assert.match(description, /stalled/i);
});
