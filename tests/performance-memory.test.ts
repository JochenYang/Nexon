import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SessionController } from "../src/controller.js";
import { startServer } from "../src/server.js";
import { SessionStore, trustFolder } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const PNG_DATA_URL = `data:image/png;base64,${PNG_1X1_BASE64}`;

class ImageToolProvider implements Provider {
  private turn = 0;
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    if (isControllerCall(messages)) {
      return { content: "", toolCalls: [], usage: { promptTokens: 5, completionTokens: 2, cachedPromptTokens: 0 } };
    }
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "",
        toolCalls: [{ id: "tc-img-1", name: "read", args: { path: "note.txt" } }],
        usage: { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 },
      };
    }
    return {
      content: "done",
      toolCalls: [],
      usage: { promptTokens: 10, completionTokens: 4, cachedPromptTokens: 0 },
    };
  }
}

test("controller: multi-chunk (>64KB) journal scans approvals, usage, and history without truncation", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-journal-stream-"));
  const home = path.join(dir, "home");
  const cwd = path.join(dir, "work");
  fs.mkdirSync(cwd, { recursive: true });
  trustFolder(cwd, home);
  try {
    const store = new SessionStore(home);
    const rec = store.create(cwd);
    const journalPath = path.join(store.dir(rec.id), "log", "journal.jsonl");
    fs.mkdirSync(path.dirname(journalPath), { recursive: true });

    // Write >140KB with multi-byte UTF-8 CJK characters so 64KB chunks split across characters and lines.
    const lines: string[] = [];
    const padding = "中文长日志内容验证分块UTF8边界-".repeat(80);
    for (let i = 1; i <= 70; i += 1) {
      lines.push(JSON.stringify({ type: "user", text: `${i}:${padding}`, n: i, seq: i * 2 - 1, at: i }));
      lines.push(JSON.stringify({
        type: "model_call",
        usage: { promptTokens: 100, completionTokens: 20, cachedPromptTokens: 40 },
        estimateTokens: 100,
        seq: i * 2,
        at: i + 0.5,
      }));
    }
    lines.push(JSON.stringify({ type: "approval_request", id: "pending-ap-1", command: "ls", seq: 141, at: 71 }));
    fs.writeFileSync(journalPath, `${lines.join("\n")}\n`, "utf8");
    assert.ok(fs.statSync(journalPath).size > 128 * 1024, "journal exceeds 2x 64KB chunks");

    const controller = new SessionController({
      id: rec.id,
      cwd: rec.cwd,
      store,
      provider: new ImageToolProvider(),
    });
    try {
      const history = controller.history();
      assert.equal(history.filter((ev) => ev.type === "user").length, 70);
      assert.ok(history.some((ev) => ev.type === "approval_result" && ev.id === "pending-ap-1" && ev.allow === false));
      assert.equal(controller.agent.meta.inputTokens, 70 * 100);
      assert.equal(controller.agent.meta.cachedTokens, 70 * 40);
      assert.equal(controller.agent.meta.outputTokens, 70 * 20);
    } finally {
      controller.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("media: tool screenshots persist under log/media and serve as lightweight URLs", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-media-url-"));
  const home = path.join(dir, "home");
  const cwd = path.join(dir, "work");
  fs.mkdirSync(cwd, { recursive: true });
  trustFolder(cwd, home);
  const store = new SessionStore(home);
  const running = await startServer({ store, provider: new ImageToolProvider(), mcp: false });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}` };
  try {
    const rec = store.create(cwd);
    const controller = running.hub.controller(rec.id)!;
    const emitted: Array<Record<string, unknown>> = [];
    const off = controller.subscribe((ev) => emitted.push(ev));

    // Simulate the controller receiving a `tool_end` agent event carrying a base64 screenshot.
    (controller as unknown as { onAgentEvent: (kind: string, data: unknown) => void }).onAgentEvent("tool_end", {
      name: "computer",
      args: { action: "screenshot" },
      output: "ok",
      ok: true,
      image: PNG_DATA_URL,
      callId: "call-shot-1",
    });
    off();

    const endEvent = emitted.find((ev) => ev.type === "tool_end");
    assert.ok(endEvent, "tool_end was emitted");
    assert.equal(typeof endEvent.image, "string");
    assert.ok(
      String(endEvent.image).startsWith(`/api/sessions/${encodeURIComponent(rec.id)}/media/`),
      `expected lightweight media URL, got ${endEvent.image}`,
    );
    assert.ok(!String(endEvent.image).startsWith("data:"), "base64 data URL was not retained in SSE event");

    const historyRow = controller.history().find((ev) => ev.type === "tool");
    assert.equal(historyRow?.image, endEvent.image, "reloaded history retains lightweight media URL");

    const mediaResp = await fetch(`${url.origin}${endEvent.image}`, { headers });
    assert.equal(mediaResp.status, 200);
    assert.equal(mediaResp.headers.get("content-type"), "image/png");
    const bytes = Buffer.from(await mediaResp.arrayBuffer());
    assert.deepEqual(bytes, Buffer.from(PNG_1X1_BASE64, "base64"));

    const traversal = await fetch(`${url.origin}/api/sessions/${rec.id}/media/..%2Fjournal.jsonl`, { headers });
    assert.equal(traversal.status, 404);

    assert.ok(controller.resetConversation());
    const afterReset = await fetch(`${url.origin}${endEvent.image}`, { headers });
    assert.equal(afterReset.status, 404, "reset clears stored tool media files");
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
