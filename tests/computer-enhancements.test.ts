import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { closeComputerHelper, describeComputerBatch, parseComputerBatch, runComputerBatch } from "../src/computer.js";
import { diffTreeLines } from "../src/computer-helper.mjs";
import { normalizeKeyChord, normalizeKeyName, unknownKeyError } from "../src/computer-keys.mjs";
import { Agent } from "../src/agent.js";

after(() => closeComputerHelper());

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const read = (relative: string) => fs.readFileSync(path.join(ROOT, relative), "utf8");

function fakeHelper(answer: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-computer-enh-"));
  const file = path.join(dir, "helper.mjs");
  const seen = path.join(dir, "seen.json");
  fs.writeFileSync(file, `
    import fs from "node:fs";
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
        fs.writeFileSync(${JSON.stringify(seen)}, line);
        process.stdout.write(${JSON.stringify(answer)} + "\\n");
      }
    });
    process.stdin.on("end", () => process.exit(0));
  `, "utf8");
  return file;
}

test("relative move: dx/dy are parsed alone, mixed absolute/relative and out-of-range values are refused", () => {
  const parsed = parseComputerBatch({
    actions: [
      { kind: "move", dx: -120, dy: 40 },
      { kind: "move", x: 10, y: 20 },
    ],
  });
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  assert.equal(parsed.batch?.actions[0]?.kind, "move");
  assert.equal(parsed.batch?.actions[0]?.dx, -120);
  assert.equal(parsed.batch?.actions[0]?.dy, 40);
  assert.equal(parsed.batch?.actions[0]?.x, undefined);
  assert.equal(parsed.batch?.actions[1]?.x, 10);
  assert.equal(parsed.batch?.actions[1]?.dx, undefined);

  assert.match(String(parseComputerBatch({ actions: [{ kind: "move", dx: 10 }] }).reason), /dx and dy/i);
  assert.match(String(parseComputerBatch({ actions: [{ kind: "move", dx: 1.5, dy: 2 }] }).reason), /dx and dy/i);
  assert.match(String(parseComputerBatch({ actions: [{ kind: "move", dx: 99999, dy: 0 }] }).reason), /dx and dy|range/i);
  assert.match(
    String(parseComputerBatch({ actions: [{ kind: "move", x: 1, y: 2, dx: 3, dy: 4 }] }).reason),
    /either x\/y or dx\/dy/i,
  );
  assert.match(describeComputerBatch({ actions: [{ kind: "move", dx: -12, dy: 34 }] }), /move/);
});

test("relative move: the action reaches the helper as dx/dy without absolute coordinates", async () => {
  const helper = fakeHelper(JSON.stringify({ ok: true, desktop: "FakeShadow", width: 100, height: 80 }));
  try {
    const outcome = await runComputerBatch({ actions: [{ kind: "move", dx: -120, dy: 40 }] }, { helperPath: helper });
    assert.equal(outcome.ok, true, outcome.text);
    const seen = JSON.parse(fs.readFileSync(path.join(path.dirname(helper), "seen.json"), "utf8")) as {
      actions?: Array<Record<string, unknown>>;
    };
    assert.equal(seen.actions?.[0]?.kind, "move");
    assert.equal(seen.actions?.[0]?.dx, -120);
    assert.equal(seen.actions?.[0]?.dy, 40);
    assert.equal("x" in (seen.actions?.[0] ?? {}), false);
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});

test("key aliases normalize common spellings into one chord and unknown keys name the available forms", () => {
  assert.equal(normalizeKeyName("Numpad1"), "num1");
  assert.equal(normalizeKeyName("Keypad0"), "num0");
  assert.equal(normalizeKeyName("KP1"), "num1");
  assert.equal(normalizeKeyName("KP_Add"), "numadd");
  assert.equal(normalizeKeyName("ArrowDown"), "down");
  assert.equal(normalizeKeyName("ArrowLeft"), "left");
  assert.equal(normalizeKeyName("Page_Down"), "pagedown");
  assert.equal(normalizeKeyName("Page_Up"), "pageup");
  assert.equal(normalizeKeyName("minus"), "-");
  assert.equal(normalizeKeyName("Return"), "enter");
  assert.equal(normalizeKeyName("Control"), "ctrl");
  assert.equal(normalizeKeyName("Escape"), "esc");
  assert.deepEqual(normalizeKeyChord("ctrl+plus"), ["ctrl", "shift", "="]);
  assert.deepEqual(normalizeKeyChord("ctrl+shift+="), ["ctrl", "shift", "="]);
  assert.deepEqual(normalizeKeyChord("alt+arrowleft"), ["alt", "left"]);
  assert.deepEqual(normalizeKeyChord("ctrl+page_down"), ["ctrl", "pagedown"]);
  const hint = unknownKeyError("frobnicate");
  assert.match(hint, /frobnicate/);
  assert.match(hint, /num0|numpad/i);
  const helper = read("src/computer-helper.mjs");
  const linux = read("src/computer-helper-linux.mjs");
  assert.match(helper, /unknownKeyError/, "the Windows helper uses the shared error text");
  assert.match(linux, /unknownKeyError/, "the Linux helper uses the shared error text");
});

test("pause HUD: overlay handles paused/resumed and agent emits them only after foreground control was used", async () => {
  const html = read("desktop/overlay.html");
  const js = read("desktop/overlay.js");
  assert.match(html, /paused/i, "the HUD has a paused state");
  assert.match(html, /等待你的确认|已暂停/, "the paused copy names the wait");
  assert.match(html, /\.paused\b/, "the HUD styles the paused state");
  assert.match(js, /kind === "paused"/, "the overlay handles paused events");
  assert.match(js, /kind === "resumed"/, "the overlay handles resumed events");

  const controller = read("src/controller.ts");
  const agentSource = read("src/agent.ts");
  assert.match(controller, /setComputerPaused\(true, "approval"\)/, "approval waits pause the overlay");
  assert.match(controller, /setComputerPaused\(true, "question"\)/, "question waits pause the overlay");
  assert.match(agentSource, /setComputerPaused\(true, "plan"\)/, "plan review waits pause the overlay");

  const posted: Array<{ action?: string; event?: { kind?: string; reason?: string } }> = [];
  const agent = new Agent({
    sessionDir: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexon-pause-")), "s"),
    task: "pause overlay",
    provider: {
      async chat() { return { content: "done", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } }; },
    },
    home: fs.mkdtempSync(path.join(os.tmpdir(), "nexon-pause-home-")),
    configOverride: { workdir: os.tmpdir(), stallThreshold: 0 },
    browser: {
      bridge: { url: "http://127.0.0.1:19999", token: "tok" },
      fetch: (async (_url: unknown, init?: RequestInit) => {
        posted.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    },
  });
  agent.setComputerPaused(true, "approval");
  assert.equal(posted.length, 0, "no overlay event before any foreground control");
  (agent as unknown as { foregroundOverlayUsed: boolean }).foregroundOverlayUsed = true;
  agent.setComputerPaused(true, "approval");
  agent.setComputerPaused(false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(posted.length, 2);
  assert.equal(posted[0]?.action, "computer_overlay");
  assert.equal(posted[0]?.event?.kind, "paused");
  assert.equal(posted[0]?.event?.reason, "approval");
  assert.equal(posted[1]?.event?.kind, "resumed");
});

test("activate: parsed with an optional window, reported as activated with foregroundChanged", async () => {
  const parsed = parseComputerBatch({ actions: [{ kind: "activate", window: "Music" }, { kind: "activate" }] });
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  assert.equal(parsed.batch?.actions[0]?.kind, "activate");
  assert.equal(parsed.batch?.actions[0]?.window, "Music");
  assert.equal(parsed.batch?.actions[1]?.window, undefined);

  const helper = fakeHelper(JSON.stringify({
    ok: true, desktop: "FakeShadow", width: 100, height: 80,
    activated: { window: "Music", foregroundChanged: true },
  }));
  try {
    const outcome = await runComputerBatch({ actions: [{ kind: "activate", window: "Music" }] }, { helperPath: helper });
    assert.equal(outcome.ok, true, outcome.text);
    assert.match(outcome.text, /activated/i);
    assert.match(outcome.text, /Music/);
    assert.match(outcome.text, /foreground changed/i);
    const seen = JSON.parse(fs.readFileSync(path.join(path.dirname(helper), "seen.json"), "utf8")) as {
      actions?: Array<Record<string, unknown>>;
    };
    assert.equal(seen.actions?.[0]?.kind, "activate");
    assert.equal(seen.actions?.[0]?.window, "Music");
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});

test("tree diff: added, changed and removed lines are reported; identical trees say no changes", () => {
  const previous = [
    "[1/1] Window \"Compose\"",
    "  [1/2] Button \"Send\" @(100,20) [invoke]",
    "  [1/3] Edit \"Subject\" val=\"hi\" [set_value]",
    "  [1/4] Button \"Delete\" @(200,20) [invoke]",
  ].join("\n");
  const current = [
    "[1/1] Window \"Compose\"",
    "  [1/2] Button \"Send\" @(100,20) [invoke] [disabled]",
    "  [1/3] Edit \"Subject\" val=\"hello\" [set_value]",
    "  [1/5] Button \"Attach\" @(300,20) [invoke]",
  ].join("\n");
  const diff = diffTreeLines(previous, current);
  assert.match(diff, /~ .*Button "Send".*\[disabled\]/);
  assert.match(diff, /~ .*Edit "Subject" val="hello"/);
  assert.match(diff, /- .*Button "Delete"/);
  assert.match(diff, /\+ .*Button "Attach"/);
  assert.equal(diff.includes('Button "Send" @(100,20) [invoke]\n'), false, "unchanged lines are not repeated");
  assert.match(diff, /1 added|changed|removed/i);
  assert.match(diffTreeLines(current, current), /no changes/i);
  const parsed = parseComputerBatch({ actions: [{ kind: "tree", show_diff: true }] });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.batch?.actions[0]?.show_diff, true);
  assert.equal(parseComputerBatch({ actions: [{ kind: "tree" }] }).batch?.actions[0]?.show_diff, undefined);
});

test("computer outcome carries a structured object for code programs", async () => {
  const helper = fakeHelper(JSON.stringify({
    ok: true, desktop: "FakeShadow", width: 640, height: 360, windows: 1, changed: true, settled: true,
    context: { window: "Compose", pointer: { x: 10, y: 20 } },
    elements: { window: "Compose", truncated: false, items: [{ id: "#1", role: "button", name: "Send", enabled: true, focused: false }] },
  }));
  try {
    const outcome = await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: helper });
    assert.equal(outcome.ok, true, outcome.text);
    const structured = outcome.structured as Record<string, unknown> | undefined;
    assert.ok(structured, "the outcome has a structured payload");
    assert.equal(structured?.width, 640);
    assert.equal(structured?.changed, true);
    assert.equal((structured?.elements as { items?: unknown[] } | undefined)?.items?.length, 1);
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});
