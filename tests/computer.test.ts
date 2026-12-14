import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  MAX_COMPUTER_CALLS_PER_TURN, computerBatchForbidden, describeComputerBatch,
  parseComputerBatch, runComputerBatch, type ComputerBatch,
} from "../src/computer.js";
import { decideBuiltinTool } from "../src/policy.js";
import { runBuiltinTool } from "../src/tools/index.js";

/**
 * The computer contract without a desktop: a batch is read strictly, the forbidden list holds,
 * the mode decides, and a fake helper stands in for the shadow desktop.
 */

/**
 * A helper that speaks the real protocol: one readiness line, then one answer per request line.
 * It records what it was sent, so a test can assert the batch arrived as written.
 */
function fakeHelper(answer: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-computer-"));
  const file = path.join(dir, "helper.mjs");
  const seen = JSON.stringify(path.join(dir, "seen.json"));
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
        fs.writeFileSync(${seen}, line);
        process.stdout.write(${JSON.stringify(answer)} + "\\n");
      }
    });
    process.stdin.on("end", () => process.exit(0));
  `, "utf8");
  return file;
}

test("a batch is read strictly: shape, kinds, points and bounds", () => {
  assert.equal(parseComputerBatch({}).ok, false);
  assert.equal(parseComputerBatch({ actions: [] }).ok, false);
  const many = { actions: Array.from({ length: 101 }, () => ({ kind: "wait" })) };
  assert.match(String(parseComputerBatch(many).reason), /at most 100/);
  assert.match(String(parseComputerBatch({ actions: [{ kind: "explode" }] }).reason), /unknown action/);
  assert.match(String(parseComputerBatch({ actions: [{ kind: "click" }] }).reason), /needs x and y/);
  assert.match(String(parseComputerBatch({ actions: [{ kind: "click", x: -1, y: 5 }] }).reason), /needs x and y/);
  assert.match(String(parseComputerBatch({ actions: [{ kind: "drag", x: 1, y: 2 }] }).reason), /x2 and y2/);
  assert.match(String(parseComputerBatch({ actions: [{ kind: "type" }] }).reason), /needs the text/);
  assert.match(String(parseComputerBatch({ actions: [{ kind: "key" }] }).reason), /chord/);
  const good = parseComputerBatch({
    actions: [
      { kind: "click", x: 10, y: 20 },
      { kind: "type", text: "hello" },
      { kind: "key", keys: "Ctrl+S" },
      { kind: "scroll", x: 1, y: 1, delta: 9999 },
      { kind: "wait", ms: 99_999 },
    ],
    rationale: "save the file",
  });
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.equal(good.batch?.actions[2]?.keys, "ctrl+s");
  assert.equal(good.batch?.actions[3]?.delta, 500, "scroll is clamped");
  assert.equal(good.batch?.actions[4]?.ms, 10_000, "wait is clamped");
  assert.match(describeComputerBatch(good.batch!), /5 action\(s\)/);
});

test("credential prompts, terminals by sight and the system key are refused", () => {
  const batch = (actions: ComputerBatch["actions"], rationale?: string): ComputerBatch => ({ actions, ...(rationale ? { rationale } : {}) });
  assert.match(String(computerBatchForbidden(batch([{ kind: "type", text: "hunter2" }], "enter the password"))), /password/);
  assert.match(String(computerBatchForbidden(batch([{ kind: "type", text: "输入密码" }]))), /密码/);
  assert.match(String(computerBatchForbidden(batch([{ kind: "key", keys: "ctrl+alt+t" }], "open a terminal"))), /terminal/);
  assert.match(String(computerBatchForbidden(batch([{ kind: "key", keys: "win+r" }]))), /system key/);
  assert.match(String(computerBatchForbidden(batch([{ kind: "launch", path: "C:\\Windows\\System32\\cmd.exe" }]))), /bash tool/);
  for (const exe of ["wsl.exe", "python.exe", "node.exe", "mshta.exe", "rundll32.exe", "curl.exe"]) {
    assert.match(
      String(computerBatchForbidden(batch([{ kind: "launch", path: `C:\\Tools\\${exe}`, args: ["-c", "x"] }]))),
      /bash tool/, exe,
    );
  }
  assert.equal(computerBatchForbidden(batch([{ kind: "launch", path: "C:\\Apps\\music.exe", args: ["--flag"] }])), null, "an ordinary app may launch on the shadow desktop");
  assert.equal(parseComputerBatch({ actions: [{ kind: "launch" }] }).ok, false, "launch needs a path");
  assert.equal(computerBatchForbidden(batch([{ kind: "click", x: 1, y: 1 }], "open the settings page")), null);
});

test("the mode decides: plan refuses, confirm asks, the rest allow", () => {
  const args = { actions: [{ kind: "click", x: 1, y: 1 }] };
  assert.equal(decideBuiltinTool("computer", args, "plan").action, "deny");
  assert.equal(decideBuiltinTool("computer", args, "confirm").action, "ask");
  assert.equal(decideBuiltinTool("computer", args, "autonomous").action, "allow");
  assert.equal(decideBuiltinTool("computer", args, "full").action, "allow");
});

test("a batch runs through the helper and its screenshot comes back as an image part", async () => {
  const png = Buffer.from([137, 80, 78, 71]).toString("base64");
  const helper = fakeHelper(JSON.stringify({ ok: true, desktop: "NexonShadow-1", width: 640, height: 360, png }));
  try {
    const outcome = await runComputerBatch(
      { actions: [{ kind: "click", x: 5, y: 5 }, { kind: "screenshot" }] },
      { helperPath: helper },
    );
    assert.equal(outcome.ok, true, outcome.text);
    assert.equal(outcome.image?.base64, png);
    const seen = JSON.parse(fs.readFileSync(path.join(path.dirname(helper), "seen.json"), "utf8")) as { actions?: unknown[] };
    assert.equal(seen.actions?.length, 2, "the helper got the batch as written");

    // The tool seam: same batch through runBuiltinTool, with the turn budget box.
    const budget = { used: 0 };
    const viaTool = await runBuiltinTool(
      "computer",
      { actions: [{ kind: "screenshot" }] },
      undefined,
      { computer: { helperPath: helper, budget } },
    );
    assert.equal(viaTool.ok, true, viaTool.text);
    assert.equal(viaTool.parts?.[0]?.type, "image_url");
    assert.equal(budget.used, 1);

    const refused = await runComputerBatch(
      { actions: [{ kind: "type", text: "the password is x" }] },
      { helperPath: helper },
    );
    assert.equal(refused.ok, false);
    assert.match(refused.text, /refused/);
  } finally {
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});

test("a missing helper and an unreadable answer are their own answers", async () => {
  const missing = await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: path.join(os.tmpdir(), "nexon-no-such-helper.mjs") });
  assert.equal(missing.ok, false);
  assert.match(missing.text, /not installed/);
  // A helper that answers readiness and then dies with a garbled line: the answer is unreadable,
  // and the exit lets the client say so instead of waiting for a request timeout.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-computer-"));
  const helper = path.join(dir, "helper.mjs");
  fs.writeFileSync(helper, `
    import fs from "node:fs";
    process.stdout.write(JSON.stringify({ ok: true, ready: true, desktop: "FakeShadow" }) + "\\n");
    process.stdin.once("data", () => { process.stdout.write("not json at all\\n"); setTimeout(() => process.exit(3), 50); });
  `, "utf8");
  try {
    const garbled = await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: helper, timeoutMs: 5_000 });
    assert.equal(garbled.ok, false);
    assert.match(garbled.text, /nothing readable|exited/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the turn budget refuses the call after the limit, before any helper runs", async () => {
  const helper = fakeHelper(JSON.stringify({ ok: true, width: 10, height: 10 }));
  try {
    const budget = { used: MAX_COMPUTER_CALLS_PER_TURN };
    const outcome = await runBuiltinTool(
      "computer",
      { actions: [{ kind: "screenshot" }] },
      undefined,
      { computer: { helperPath: helper, budget } },
    );
    assert.equal(outcome.ok, false);
    assert.match(outcome.text, /budget for one turn is spent/);
    assert.equal(fs.existsSync(path.join(path.dirname(helper), "seen.json")), false, "the helper never ran");
  } finally {
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});
