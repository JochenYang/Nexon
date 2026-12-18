import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Agent } from "../src/agent.js";
import { SessionController } from "../src/controller.js";
import { decideBuiltinTool, hasBuiltinVerdict, isReadOnlyToolCall, MODES } from "../src/policy.js";
import type { Provider } from "../src/provider.js";
import { startServer } from "../src/server.js";
import { SessionStore, trustFolder } from "../src/session.js";
import {
  BUILTIN_TOOL_DEFINITIONS,
  builtinToolDefinitions,
  describeToolCall,
  isBuiltinTool,
  MAX_WIDGET_HTML_BYTES,
  parseAskArgs,
  runAsk,
  runBuiltinTool,
  runRenderWidget,
} from "../src/tools/index.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { compactDurationText } from "../desktop/renderer/src/lib/duration.js";
import { buildWidgetSrcDoc } from "../desktop/renderer/src/lib/widget-doc.js";

const usage = { promptTokens: 12, completionTokens: 6, cachedPromptTokens: 0 };

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitForEvent(
  origin: string,
  token: string,
  id: string,
  predicate: (ev: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>[]> {
  const response = await fetch(`${origin}/api/sessions/${id}/events`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const events: Record<string, unknown>[] = [];
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const dataLine = block.split("\n").find((line) => line.startsWith("data: "));
      if (!dataLine) continue;
      const ev = JSON.parse(dataLine.slice(6)) as Record<string, unknown>;
      events.push(ev);
      if (predicate(ev)) {
        await reader.cancel().catch(() => {});
        return events;
      }
    }
  }
  return events;
}

test("ask and render_widget are registered built-in tools gated off outside interactive UI", () => {
  assert.equal(isBuiltinTool("ask"), true);
  assert.equal(isBuiltinTool("render_widget"), true);
  assert.equal(hasBuiltinVerdict("ask"), true);
  assert.equal(hasBuiltinVerdict("render_widget"), true);
  assert.equal(isReadOnlyToolCall("ask"), true);
  assert.equal(isReadOnlyToolCall("render_widget"), true);

  const defNames = (list: unknown[]) =>
    list
      .map((item) => (item as { function?: { name?: string } }).function?.name)
      .filter((name): name is string => Boolean(name));

  assert.ok(defNames([...BUILTIN_TOOL_DEFINITIONS]).includes("ask"));
  assert.ok(defNames([...BUILTIN_TOOL_DEFINITIONS]).includes("render_widget"));

  const headless = defNames(builtinToolDefinitions());
  assert.equal(headless.includes("ask"), false);
  assert.equal(headless.includes("render_widget"), false);

  const interactive = defNames(builtinToolDefinitions({ ask: true, renderWidget: true }));
  assert.equal(interactive.includes("ask"), true);
  assert.equal(interactive.includes("render_widget"), true);

  for (const mode of MODES) {
    assert.deepEqual(decideBuiltinTool("ask", {}, mode), { action: "allow" }, `ask allowed in ${mode}`);
    assert.deepEqual(decideBuiltinTool("render_widget", {}, mode), { action: "allow" }, `render_widget allowed in ${mode}`);
  }
});

test("parseAskArgs and runAsk validate options, custom inputs, cancellation, and missing handler", async () => {
  assert.equal(parseAskArgs({}).ok, false);
  assert.equal(parseAskArgs({ questions: [{ question: "Pick", options: [{ label: "Only one" }] }] }).ok, false);

  const valid = parseAskArgs({
    questions: [
      {
        id: "db",
        question: "Which database?",
        options: [{ label: "PostgreSQL", description: "Relational" }, { label: "SQLite" }],
        multiSelect: true,
        allowOther: true,
      },
    ],
  });
  assert.equal(valid.ok, true);

  const unavailable = await runAsk(
    { questions: [{ question: "Mode?", options: [{ label: "Fast" }, { label: "Safe" }] }] },
    {},
  );
  assert.equal(unavailable.ok, false);
  assert.match(unavailable.text, /unavailable/i);

  const answered = await runBuiltinTool(
    "ask",
    {
      questions: [
        { question: "Database?", options: [{ label: "Postgres" }, { label: "SQLite" }], multiSelect: true },
      ],
    },
    undefined,
    {
      ask: async () => ({
        answers: [{ question: "Database?", selected: ["Postgres"], other: "DuckDB" }],
      }),
    },
  );
  assert.equal(answered.ok, true);
  assert.match(answered.text, /Postgres/);
  assert.match(answered.text, /other: DuckDB/);

  const dismissed = await runAsk(
    { questions: [{ question: "Database?", options: [{ label: "Postgres" }, { label: "SQLite" }] }] },
    { ask: async () => ({ answers: [], cancelled: true }) },
  );
  assert.equal(dismissed.ok, true);
  assert.match(dismissed.text, /dismissed/i);
});

test("runRenderWidget validates HTML size, clamps height, and redacts HTML in tool labels", async () => {
  const disabled = runRenderWidget({ title: "Chart", html: "<div>hi</div>" }, { enabled: false });
  assert.equal(disabled.ok, false);

  const oversized = runRenderWidget({
    title: "Big",
    html: "a".repeat(MAX_WIDGET_HTML_BYTES + 100),
  });
  assert.equal(oversized.ok, false);

  const ok = await runBuiltinTool(
    "render_widget",
    { title: "Latency Curve", html: "<div>ok</div>", height: 999 },
    undefined,
    { renderWidget: true },
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.widget?.title, "Latency Curve");
  assert.equal(ok.widget?.height, 560);

  const label = describeToolCall("render_widget", { title: "Latency Curve", html: "<script>SECRET_HTML</script>", height: 300 });
  assert.ok(!label.includes("SECRET_HTML"), "HTML payload must not enter command summary");
  assert.match(label, /"bytes":/);
});

test("Agent hides ask/render_widget when constructed headless and in subagents", () => {
  const root = makeTempDir("nexon-ask-agent-");
  try {
    const provider: Provider = {
      async chat(): Promise<ModelReply> {
        return { content: "ok", toolCalls: [], usage };
      },
    };
    const headlessAgent = new Agent({ sessionDir: path.join(root, "headless"), home: root, provider });
    const headlessNames = (headlessAgent as unknown as { tools: () => unknown[] })
      .tools()
      .map((d) => (d as { function?: { name?: string } }).function?.name);
    assert.equal(headlessNames.includes("ask"), false);
    assert.equal(headlessNames.includes("render_widget"), false);

    const interactiveAgent = new Agent({
      sessionDir: path.join(root, "interactive"),
      home: root,
      provider,
      ask: async () => ({ answers: [], cancelled: true }),
      renderWidget: true,
    });
    const interactiveNames = (interactiveAgent as unknown as { tools: () => unknown[] })
      .tools()
      .map((d) => (d as { function?: { name?: string } }).function?.name);
    assert.equal(interactiveNames.includes("ask"), true);
    assert.equal(interactiveNames.includes("render_widget"), true);
    const sys = String(interactiveAgent.transcript.get()[0]?.content ?? "");
    assert.match(sys, /\bask\b/);
    assert.match(sys, /\brender_widget\b/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("HTTP server + SessionController support ask across plan mode and render_widget replay", async (t) => {
  const home = makeTempDir("nexon-ask-home-");
  const project = makeTempDir("nexon-ask-proj-");
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
  });

  let sawToolReply = "";
  const provider: Provider = {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      const toolResults = messages.filter((m) => m.role === "tool");
      if (toolResults.length === 0) {
        return {
          content: "",
          toolCalls: [{
            id: "call_ask_1",
            name: "ask",
            arguments: {
              questions: [
                {
                  id: "style",
                  question: "Pick a color palette",
                  options: [{ label: "Warm Paper" }, { label: "Cool Slate" }],
                },
              ],
            },
          }],
          usage,
        };
      }
      if (toolResults.length === 1) {
        sawToolReply = String(toolResults[0]?.content ?? "");
        return {
          content: "",
          toolCalls: [{
            id: "call_widget_1",
            name: "render_widget",
            arguments: {
              title: "Preview Card",
              html: "<div id='preview'>Warm Paper</div>",
              height: 220,
            },
          }],
          usage,
        };
      }
      return { content: "All set with Warm Paper!", toolCalls: [], usage };
    },
  };

  const store = new SessionStore(home);
  const running = await startServer({ store, provider });
  t.after(() => {
    running.hub.close();
    running.http.close();
  });

  const url = new URL(running.url);
  const origin = url.origin;
  const token = url.searchParams.get("token")!;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  const made = await (await fetch(`${origin}/api/sessions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ cwd: project }),
  })).json() as { id: string };
  await fetch(`${origin}/api/sessions/${made.id}/trust`, { method: "POST", headers, body: "{}" });
  // Ensure `ask` & `render_widget` work even under strict read-only `plan` mode.
  await fetch(`${origin}/api/sessions/${made.id}/config`, {
    method: "POST",
    headers,
    body: JSON.stringify({ key: "mode", value: "plan" }),
  });

  const ssePromise = waitForEvent(origin, token, made.id, (ev) => ev.type === "ask_request");
  await fetch(`${origin}/api/sessions/${made.id}/message`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "Help me pick a palette and show a preview" }),
  });
  const firstEvents = await ssePromise;
  const askReq = firstEvents.find((ev) => ev.type === "ask_request") as { id: string; questions: unknown[] };
  assert.ok(askReq?.id, "ask_request must include request id");
  assert.equal(Array.isArray(askReq.questions), true);

  const donePromise = waitForEvent(origin, token, made.id, (ev) => ev.type === "idle");
  await new Promise((resolve) => setTimeout(resolve, 150));
  const ansRes = await fetch(`${origin}/api/sessions/${made.id}/ask`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      id: askReq.id,
      answers: [{ id: "style", question: "Pick a color palette", selected: ["Warm Paper"] }],
    }),
  });
  const ansJson = await ansRes.json() as { ok: boolean };
  assert.equal(ansJson.ok, true);

  const remaining = await donePromise;
  assert.match(sawToolReply, /Warm Paper/);
  assert.ok(remaining.some((ev) => ev.type === "ask_result"), "ask_result emitted");
  const widgetToolEnd = remaining.find((ev) => ev.type === "tool_end" && ev.name === "render_widget") as
    | { widget?: { title?: string; html?: string; height?: number } }
    | undefined;
  assert.equal(widgetToolEnd?.widget?.title, "Preview Card");
  assert.equal(widgetToolEnd?.widget?.height, 220);

  // Reopening a fresh controller restores both ask_result and render_widget from journal.jsonl.
  const reopened = new SessionController({ id: made.id, cwd: project, store, provider });
  t.after(() => reopened.close());
  const history = reopened.history();
  assert.ok(history.some((ev) => ev.type === "ask_request"));
  assert.ok(history.some((ev) => ev.type === "ask_result"));
  const savedWidget = history.find((ev) => ev.type === "tool" && ev.name === "render_widget") as
    | { widget?: { title?: string } }
    | undefined;
  assert.equal(savedWidget?.widget?.title, "Preview Card");
});

test("interrupt cancels pending ask card and reopening settles unanswered ask_request", async () => {
  const home = makeTempDir("nexon-ask-int-home-");
  const project = makeTempDir("nexon-ask-int-proj-");
  try {
    const store = new SessionStore(home);
    trustFolder(project, home);
    const created = store.create(project);
    fs.mkdirSync(path.join(store.dir(created.id), "log"), { recursive: true });
    // Simulate a crash leaving an unanswered ask_request in journal.jsonl.
    const journalPath = path.join(store.dir(created.id), "log", "journal.jsonl");
    fs.writeFileSync(
      journalPath,
      JSON.stringify({ type: "ask_request", id: "stale_ask_1", questions: [], seq: 1, at: 10 }) + "\n",
      "utf8",
    );
    const provider: Provider = {
      async chat(messages: ChatMessage[]): Promise<ModelReply> {
        if (messages.some((m) => m.role === "tool")) return { content: "stopped cleanly", toolCalls: [], usage };
        return {
          content: "",
          toolCalls: [{
            id: "call_ask_int",
            name: "ask",
            arguments: { questions: [{ question: "Continue?", options: [{ label: "Yes" }, { label: "No" }] }] },
          }],
          usage,
        };
      },
    };
    const c = new SessionController({ id: created.id, cwd: project, store, provider });
    const historyBefore = c.history();
    assert.ok(
      historyBefore.some((ev) => ev.type === "ask_result" && ev.id === "stale_ask_1" && ev.cancelled === true),
      "reopening settles unanswered ask_request cleanly",
    );

    const events: Record<string, unknown>[] = [];
    const askedPromise = new Promise<void>((resolve) => {
      c.subscribe((ev) => {
        events.push(ev as Record<string, unknown>);
        if (ev.type === "ask_request") resolve();
      });
    });
    const turnDone = new Promise<void>((resolve) => {
      c.subscribe((ev) => {
        if (ev.type === "turn_end") resolve();
      });
    });

    const withTimeout = <T,>(p: Promise<T>, label: string): Promise<T> =>
      Promise.race([
        p,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Timeout waiting for ${label}; events=${JSON.stringify(events.map((e) => e.type))}`)), 2500),
        ),
      ]);

    c.send("Ask me something");
    await withTimeout(askedPromise, "ask_request");
    assert.equal(c.approvalPending, 1);
    c.interrupt();
    await withTimeout(turnDone, "turn_end");
    assert.equal(c.approvalPending, 0);
    assert.ok(events.some((ev) => ev.type === "ask_result" && ev.cancelled === true));
    c.close();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test("compactDurationText and buildWidgetSrcDoc pure helpers format cleanly and isolate CSP", () => {
  assert.equal(compactDurationText(0), "0s");
  assert.equal(compactDurationText(42), "42s");
  assert.equal(compactDurationText(60), "1m");
  assert.equal(compactDurationText(191), "3m 11s");
  assert.equal(compactDurationText(3660), "1h 1m");

  const frag = buildWidgetSrcDoc("<div>Hello</div>", "ch-1", { "--foreground": "#23262d" }, false);
  assert.match(frag, /default-src 'none'/);
  assert.match(frag, /nexonWidget=\{send:/);
  assert.match(frag, /<div>Hello<\/div>/);

  const fullDoc = buildWidgetSrcDoc("<!doctype html><html><head><title>X</title></head><body>Hi</body></html>", "ch-2", {}, true);
  assert.match(fullDoc, /color-scheme:dark/);
  assert.match(fullDoc, /<title>X<\/title>/);
});
