import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import {
  closeComputerHelper, MAX_COMPUTER_CALLS_PER_TURN, computerBatchForbidden, computerBatchRisk, computerRisk, describeComputerBatch,
  lastComputerElements, parseComputerBatch, runComputerBatch, type ComputerBatch,
} from "../src/computer.js";
after(() => closeComputerHelper());
import { decideBuiltinTool } from "../src/policy.js";
import { runBuiltinTool } from "../src/tools/index.js";
import { SessionController } from "../src/controller.js";
import { SessionStore, trustFolder } from "../src/session.js";
import { unattendedVerdict } from "../src/scheduler.js";

/**
 * The computer contract without a desktop: a batch is read strictly, the forbidden list holds,
 * the mode decides, and a fake helper stands in for the desktop.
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
  // Bare names (Windows appends .exe) and script/launcher files are terminals by another name.
  for (const path of ["C:\\Windows\\System32\\cmd", "powershell", "/bin/bash", "C:\\Tools\\pwsh", "C:\\Tools\\run.bat", "C:\\Tools\\go.cmd", "C:\\Tools\\x.ps1", "C:\\Tools\\link.lnk"]) {
    assert.match(
      String(computerBatchForbidden(batch([{ kind: "launch", path }]))),
      /bash tool/,
      path,
    );
  }
  assert.equal(computerBatchForbidden(batch([{ kind: "launch", path: "C:\\Apps\\notes.exe" }])), null);
  assert.equal(computerBatchForbidden(batch([{ kind: "launch", path: "C:\\Apps\\music.exe", args: ["--flag"] }])), null, "an ordinary app may launch on the desktop");
  assert.equal(parseComputerBatch({ actions: [{ kind: "launch" }] }).ok, false, "launch needs a path");
  assert.equal(computerBatchForbidden(batch([{ kind: "click", x: 1, y: 1 }], "open the settings page")), null);
});

test("the mode decides: plan refuses, confirm asks, the rest allow; the old foreground field is refused", () => {
  const args = { actions: [{ kind: "click", x: 1, y: 1 }] };
  assert.equal(decideBuiltinTool("computer", args, "plan").action, "deny");
  assert.equal(decideBuiltinTool("computer", args, "confirm").action, "ask");
  assert.equal(decideBuiltinTool("computer", args, "autonomous").action, "allow");
  assert.equal(decideBuiltinTool("computer", args, "full").action, "allow");

  // There is only the real desktop now: a batch naming the retired field is refused, not ignored.
  assert.equal(parseComputerBatch({ actions: [{ kind: "screenshot" }], foreground: "yes" }).ok, false);
  assert.match(String(parseComputerBatch({ actions: [{ kind: "screenshot" }], foreground: true }).reason), /always drives the visible desktop/);
  assert.equal(describeComputerBatch({ actions: [{ kind: "screenshot" }] }), "computer: 1 action(s), first screenshot");

  // A batch that cannot run or names something forbidden is refused before any approval card.
  assert.equal(decideBuiltinTool("computer", { actions: [] }, "confirm").action, "deny");
  assert.match(String(decideBuiltinTool("computer", { actions: [{ kind: "type", text: "the password" }] }, "confirm").message), /password/);
  // A risky batch asks in autonomous mode through the shared policy, so every gate (window, TUI,
  // scheduled run) sees it; full access still asks nothing.
  assert.deepEqual(decideBuiltinTool("computer", { actions: [{ kind: "key", keys: "alt+f4" }] }, "autonomous"), { action: "ask", reason: "risky" });
  assert.equal(decideBuiltinTool("computer", { actions: [{ kind: "key", keys: "alt+f4" }] }, "full").action, "allow");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-computer-unattended-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-computer-unattended-cwd-"));
  try {
    const unattended = unattendedVerdict("computer", "autonomous", cwd, { name: "computer", args: { actions: [{ kind: "key", keys: "alt+f4" }] } }, home);
    assert.notEqual(unattended, "allow", "an unattended run cannot ask, so a risky batch is refused");
    assert.equal(unattendedVerdict("computer", "autonomous", cwd, { name: "computer", args: { actions: [{ kind: "screenshot" }] } }, home), "allow");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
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
    assert.equal(viaTool.parts?.[0]?.type, "text", "the text part carries the result text the model must read");
    assert.match(String((viaTool.parts?.[0] as { text?: string } | undefined)?.text), /\[computer\] 1 action\(s\) ran/);
    assert.equal(viaTool.parts?.[1]?.type, "image_url");
    assert.equal(budget.used, 1);

    const refused = await runComputerBatch(
      { actions: [{ kind: "type", text: "the password is x" }] },
      { helperPath: helper },
    );
    assert.equal(refused.ok, false);
    assert.match(refused.text, /refused/);
  } finally {
    closeComputerHelper();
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
    closeComputerHelper();
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});

test("tree, invoke and set_value validate inputs, keep password checks, and forward UI trees", async () => {
  assert.match(String(parseComputerBatch({ actions: [{ kind: "invoke" }] }).reason), /element_id/);
  assert.match(String(parseComputerBatch({ actions: [{ kind: "invoke", element_id: "1/2", action: "explode" }] }).reason), /invoke action/);
  assert.match(String(parseComputerBatch({ actions: [{ kind: "set_value", element_id: "1/2" }] }).reason), /needs the text/);

  const parsed = parseComputerBatch({
    actions: [
      { kind: "tree", window: "Music", max_elements: 9999, max_depth: 99 },
      { kind: "set_value", element_id: "42/7", text: "hello" },
      { kind: "invoke", element_id: "42/8", action: "toggle" },
    ],
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.batch?.actions[0]?.max_elements, 500);
  assert.equal(parsed.batch?.actions[0]?.max_depth, 30);

  assert.match(
    String(computerBatchForbidden({ actions: [{ kind: "set_value", element_id: "42/7", text: "my password" }] })),
    /password/,
  );
  assert.equal(
    computerBatchForbidden({ actions: [{ kind: "launch", path: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", args: ["--user-data-dir=C:\\tmp\\prof"] }] }),
    null,
    "desktop browsers may be launched when requested",
  );

  const helper = fakeHelper(JSON.stringify({
    ok: true,
    desktop: "NexonShadow-1",
    width: 640,
    height: 360,
    windows: 1,
    tree: "[42/7] Edit \"Search\" @(100,40) [set_value]",
    treeTruncated: true,
  }));
  try {
    const outcome = await runComputerBatch({ actions: [{ kind: "tree" }] }, { helperPath: helper });
    assert.equal(outcome.ok, true);
    assert.match(outcome.text, /\[ui-tree\]/);
    assert.match(outcome.text, /\[42\/7\] Edit "Search"/);
    assert.match(outcome.text, /tree truncated/);
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});

test("until_stable wait flag parses cleanly and overlay stream events forward without breaking batch results", async () => {
  const parsed = parseComputerBatch({
    actions: [{ kind: "wait", ms: 2000, until_stable: true }, { kind: "screenshot" }],
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.batch?.actions[0]?.until_stable, true);
  assert.equal(parsed.batch?.actions[0]?.ms, 2000);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-computer-overlay-"));
  const helper = path.join(dir, "helper.mjs");
  fs.writeFileSync(helper, `
    process.stdout.write(JSON.stringify({ ok: true, ready: true, desktop: "FakeShadow" }) + "\\n");
    process.stdin.on("data", (chunk) => {
      for (const line of chunk.toString("utf8").split("\\n").filter(Boolean)) {
        process.stdout.write(JSON.stringify({ overlay: { kind: "start", screenW: 1920, screenH: 1080, outW: 1280, outH: 720, actionsCount: 1 } }) + "\\n");
        process.stdout.write(JSON.stringify({ overlay: { kind: "action", action: { kind: "click", x: 500, y: 300 }, screenW: 1920, screenH: 1080, outW: 1280, outH: 720 } }) + "\\n");
        process.stdout.write(JSON.stringify({ overlay: { kind: "end" } }) + "\\n");
        process.stdout.write(JSON.stringify({ ok: true, desktop: "the foreground desktop", width: 1280, height: 720, windows: 2 }) + "\\n");
      }
    });
    process.stdin.on("end", () => process.exit(0));
  `, "utf8");
  try {
    const events: string[] = [];
    const posted: unknown[] = [];
    const viaTool = await runBuiltinTool(
      "computer",
      { actions: [{ kind: "click", x: 500, y: 300 }, { kind: "wait", ms: 1500, until_stable: true }] },
      undefined,
      {
        browser: {
          bridge: { url: "http://127.0.0.1:19999", token: "tok" },
          fetch: (async (_url: unknown, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body ?? "{}"));
            posted.push(body);
            if (body?.event?.kind) events.push(String(body.event.kind));
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }) as typeof fetch,
        },
        computer: { helperPath: helper },
      },
    );
    assert.equal(viaTool.ok, true, viaTool.text);
    assert.deepEqual(events, ["start", "action", "end"]);
    assert.equal((posted[0] as { action?: string })?.action, "computer_overlay");
  } finally {
    closeComputerHelper();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("element ids: click, double_click and type accept an element_id instead of x/y", () => {
  const batch = parseComputerBatch({
    actions: [
      { kind: "click", element_id: "#3" },
      { kind: "double_click", element_id: " #4 " },
      { kind: "type", element_id: "#5", text: "hello" },
      { kind: "click", x: 10, y: 20 },
    ],
  });
  assert.equal(batch.ok, true, JSON.stringify(batch));
  assert.deepEqual(batch.batch?.actions.map((action) => [action.kind, action.element_id, action.x, action.y]), [
    ["click", "#3", undefined, undefined],
    ["double_click", "#4", undefined, undefined],
    ["type", "#5", undefined, undefined],
    ["click", undefined, 10, 20],
  ]);
  assert.match(String(parseComputerBatch({ actions: [{ kind: "click" }] }).reason), /element_id/);
  assert.equal(parseComputerBatch({ actions: [{ kind: "type", element_id: "  ", text: "x" }] }).ok, false);
  assert.match(describeComputerBatch(batch.batch!), /click #3/);
});

test("the element table comes back with the batch and drives the risk floor", async () => {
  const elements = {
    window: "Compose",
    truncated: false,
    items: [
      { id: "#1", role: "button", name: "Send", x: 100, y: 20, w: 60, h: 24, enabled: true, focused: false, actions: ["invoke"] },
      { id: "#2", role: "edit", name: "Subject", value: "hi", x: 10, y: 60, w: 200, h: 20, enabled: true, focused: true, actions: ["set_value"] },
      { id: "#3", role: "button", name: "Delete", x: 200, y: 20, w: 60, h: 24, enabled: true, focused: false, actions: ["invoke"] },
      { id: "#4", role: "button", name: "Attach", x: 300, y: 20, w: 60, h: 24, enabled: false, focused: false, actions: ["invoke"] },
    ],
  };
  const helper = fakeHelper(JSON.stringify({
    ok: true, desktop: "NexonShadow-1", width: 640, height: 360, windows: 1, elements, changed: true, settled: true,
  }));
  try {
    const outcome = await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: helper });
    assert.equal(outcome.ok, true, outcome.text);
    assert.match(outcome.text, /\[ui-elements\] Window "Compose" \(4 interactive elements/);
    assert.match(outcome.text, /#1 button "Send" @\(130,32\) \[invoke\]/);
    assert.match(outcome.text, /#2 edit "Subject" val="hi" @\(110,70\) \[set_value\] \[focused\]/);
    assert.match(outcome.text, /#4 button "Attach".*\[disabled\]/);
    assert.equal(lastComputerElements()?.items.length, 4);

    assert.match(String(computerRisk({ actions: [{ kind: "click", x: 130, y: 32 }] })), /Send/);
    assert.match(String(computerRisk({ actions: [{ kind: "click", element_id: "#3" }] })), /Delete/);
    assert.match(String(computerRisk({ actions: [{ kind: "click", element_id: "#1" }] })), /Send/);
    assert.match(String(computerRisk({ actions: [{ kind: "invoke", element_id: "#3" }] })), /Delete/);
    assert.match(String(computerRisk({ actions: [{ kind: "invoke", element_id: "#1" }] })), /Send/);
    assert.match(String(computerRisk({ actions: [{ kind: "set_value", element_id: "#1", text: "x" }] })), /Send/);
    assert.equal(computerRisk({ actions: [{ kind: "click", x: 110, y: 70 }] }), null, "an ordinary field is not risky");
    assert.equal(computerRisk({ actions: [{ kind: "click", x: 320, y: 32 }] }), null, "a disabled ordinary button is not risky");
    assert.equal(computerRisk({ actions: [{ kind: "click", x: 500, y: 300 }] }), null, "empty space is not risky");
    assert.match(String(computerRisk({ actions: [{ kind: "type", text: "line one\nline two" }] })), /line break/);
    assert.match(String(computerRisk({ actions: [{ kind: "key", keys: "alt+f4" }] })), /close, quit or delete/);
    assert.equal(computerRisk({ actions: [{ kind: "key", keys: "ctrl+s" }] }), null);

    // High-risk target names (permission, install, sign-in, upload and similar categories) ask for
    // approval too, while ordinary labels like Save/Close/Cancel/Attach stay ordinary.
    const labelTable = (name: string) => ({
      window: "Actions",
      truncated: false,
      items: [{ id: "#1", role: "button", name, x: 10, y: 10, w: 100, h: 30, enabled: true, focused: false, actions: ["invoke"] }],
    });
    for (const label of ["安装", "验证码", "Captcha", "reCAPTCHA", "hCaptcha", "登录", "登陆", "Sign in", "Log in", "Login", "Allow", "允许", "Upload", "上传", "同意", "Agree", "Change password", "修改密码", "保存密码"]) {
      assert.match(
        String(computerRisk({ actions: [{ kind: "click", element_id: "#1" }] }, labelTable(label))),
        new RegExp(label),
        label,
      );
    }
    for (const label of ["Save", "Close", "Cancel", "Attach"]) {
      assert.equal(
        computerRisk({ actions: [{ kind: "click", element_id: "#1" }] }, labelTable(label)),
        null,
        label,
      );
    }
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});

test("a batch says when the screen did not change, and not for a launch", async () => {
  const quiet = fakeHelper(JSON.stringify({
    ok: true, desktop: "NexonShadow-1", width: 640, height: 360, windows: 1, changed: false, settled: true,
  }));
  try {
    const clicked = await runComputerBatch({ actions: [{ kind: "click", x: 5, y: 5 }] }, { helperPath: quiet });
    assert.equal(clicked.ok, true, clicked.text);
    assert.match(clicked.text, /no visible change on screen after the last action/);
    const launched = await runComputerBatch({ actions: [{ kind: "launch", path: "C:\\Apps\\slow.exe" }] }, { helperPath: quiet });
    assert.equal(launched.ok, true, launched.text);
    assert.doesNotMatch(launched.text, /no visible change/, "a slow launch does not claim nothing happened");
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(quiet), { recursive: true, force: true });
  }
  const moving = fakeHelper(JSON.stringify({
    ok: true, desktop: "NexonShadow-1", width: 640, height: 360, windows: 1, changed: true, settled: false,
  }));
  try {
    const still = await runComputerBatch({ actions: [{ kind: "click", x: 5, y: 5 }] }, { helperPath: moving });
    assert.match(still.text, /still changing when the screenshot was taken/);
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(moving), { recursive: true, force: true });
  }
});

test("a batch stopped partway names what ran and what was skipped", async () => {
  const stopped = fakeHelper(JSON.stringify({ ok: false, error: "interrupted: user took over control (mouse)", ran: ["click", "wait"] }));
  try {
    const outcome = await runComputerBatch({
      actions: [
        { kind: "click", x: 5, y: 5 },
        { kind: "wait", ms: 100 },
        { kind: "type", text: "hello" },
        { kind: "screenshot" },
      ],
    }, { helperPath: stopped });
    assert.equal(outcome.ok, false);
    assert.match(outcome.text, /stopped partway: interrupted: user took over control \(mouse\)/);
    assert.match(outcome.text, /completed 2 of 4 action\(s\): click \(5,5\), wait 100ms\./);
    assert.match(outcome.text, /not started \(2 skipped\): type \(5 chars\), screenshot\./);
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(stopped), { recursive: true, force: true });
  }
  const refused = fakeHelper(JSON.stringify({ ok: false, error: "the desktop is locked", ran: [] }));
  try {
    const outcome = await runComputerBatch({ actions: [{ kind: "click", x: 5, y: 5 }, { kind: "screenshot" }] }, { helperPath: refused });
    assert.equal(outcome.ok, false);
    assert.match(outcome.text, /not run: the desktop is locked/);
    assert.match(outcome.text, /no action ran; all 2 were skipped/);
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(refused), { recursive: true, force: true });
  }
});

test("element tables and recent actions stay with the conversation that made them", async () => {
  const send = {
    window: "Compose", truncated: false,
    items: [{ id: "#1", role: "button", name: "Send", x: 100, y: 20, w: 60, h: 24, enabled: true, focused: false, actions: ["invoke"] }],
  };
  const other = {
    window: "Calculator", truncated: false,
    items: [{ id: "#1", role: "button", name: "Seven", x: 10, y: 10, w: 40, h: 24, enabled: true, focused: false, actions: ["invoke"] }],
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-computer-scope-"));
  const helper = path.join(dir, "helper.mjs");
  fs.writeFileSync(helper, `
    let count = 0;
    process.stdout.write(JSON.stringify({ ok: true, ready: true, desktop: "this desktop" }) + "\\n");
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
        const elements = count === 0 ? ${JSON.stringify(send)} : ${JSON.stringify(other)};
        count += 1;
        process.stdout.write(JSON.stringify({ ok: true, desktop: "this desktop", width: 640, height: 360, windows: 1, elements }) + "\\n");
      }
    });
    process.stdin.on("end", () => process.exit(0));
  `, "utf8");
  try {
    await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: helper, scope: "session-a" });
    await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: helper, scope: "session-b" });
    assert.match(String(computerBatchRisk({ actions: [{ kind: "click", element_id: "#1" }] }, "session-a")), /Send/, "session A keeps its own table");
    assert.equal(computerBatchRisk({ actions: [{ kind: "click", element_id: "#1" }] }, "session-b"), null, "session B sees its own control");
    assert.equal(lastComputerElements("session-a")?.window, "Compose");
    assert.equal(lastComputerElements("session-b")?.window, "Calculator");
  } finally {
    closeComputerHelper();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the result carries the front window, pointer and recent actions as a context header", async () => {
  const helper = fakeHelper(JSON.stringify({
    ok: true, desktop: "this desktop", width: 640, height: 360, windows: 1,
    context: { window: "Chrome", pointer: { x: 110, y: 120 } },
  }));
  try {
    const first = await runComputerBatch({ actions: [{ kind: "click", x: 110, y: 120 }] }, { helperPath: helper });
    assert.equal(first.ok, true, first.text);
    assert.match(first.text, /\[context\] front window "Chrome" \| pointer \(110,120\)/);
    assert.doesNotMatch(first.text, /recent:/);
    const second = await runComputerBatch({ actions: [{ kind: "type", text: "hello" }] }, { helperPath: helper });
    assert.equal(second.ok, true, second.text);
    assert.match(second.text, /\[context\] front window "Chrome" \| pointer \(110,120\) \| recent: click \(110,120\)/);
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});

test("the approval gate asks in autonomous mode for a risky target and does not ask in full access", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-computer-risk-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-computer-risk-cwd-"));
  const helper = fakeHelper(JSON.stringify({
    ok: true, desktop: "NexonShadow-1", width: 640, height: 360, windows: 1,
    elements: {
      window: "Compose", truncated: false,
      items: [{ id: "#1", role: "button", name: "Send", x: 100, y: 20, w: 60, h: 24, enabled: true, focused: false, actions: ["invoke"] }],
    },
  }));
  const provider = { async chat() { return { content: "", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } }; } };
  let controller: SessionController | null = null;
  try {
    const store = new SessionStore(home);
    trustFolder(cwd, home);
    const record = store.create(cwd);
    const outcome = await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: helper, scope: store.dir(record.id) });
    assert.equal(outcome.ok, true, outcome.text);
    controller = new SessionController({ id: record.id, cwd, store, provider });
    type Gate = (command: string, tool?: { name: string; args: unknown }) => Promise<string | { deny: string }>;
    const gate = (controller as unknown as { gate: Gate }).gate.bind(controller);

    controller.configure("mode", "autonomous");
    const asked: Array<Record<string, unknown>> = [];
    const off = controller.subscribe((event) => {
      if (event.type !== "approval_request") return;
      asked.push(event);
      controller!.approve(String(event.id), false);
    });
    const risky = await gate("computer", { name: "computer", args: { actions: [{ kind: "click", x: 130, y: 32 }] } });
    off();
    assert.equal(asked.length, 1, "the Send button under the click asks");
    assert.equal(asked[0]!.reason, "risky");
    assert.notEqual(risky, "allow");
    assert.equal(await gate("computer", { name: "computer", args: { actions: [{ kind: "click", x: 500, y: 300 }] } }), "allow");

    controller.configure("mode", "full");
    const fullAsked: Array<Record<string, unknown>> = [];
    const offFull = controller.subscribe((event) => { if (event.type === "approval_request") fullAsked.push(event); });
    const full = await gate("computer", { name: "computer", args: { actions: [{ kind: "click", x: 130, y: 32 }] } });
    offFull();
    assert.equal(full, "allow");
    assert.equal(fullAsked.length, 0, "full access asks nothing");
  } finally {
    controller?.close();
    closeComputerHelper();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});

test("UIA pattern actions and the background flag parse strictly", () => {
  const good = parseComputerBatch({
    actions: [
      { kind: "invoke", element_id: "#1", action: "scroll_into_view", background: true },
      { kind: "invoke", element_id: "#2", action: "set_range", value: 42.5, background: true },
      { kind: "invoke", element_id: "#3", action: "get_text" },
      { kind: "set_value", element_id: "#4", text: "75", background: true },
    ],
  });
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.equal(good.batch?.actions[0]?.background, true);
  assert.equal(good.batch?.actions[1]?.action, "set_range");
  assert.equal(good.batch?.actions[1]?.value, 42.5);
  assert.equal(good.batch?.actions[2]?.background, undefined);
  assert.equal(good.batch?.actions[3]?.background, true);

  assert.match(String(parseComputerBatch({ actions: [{ kind: "invoke", element_id: "#1", action: "set_range" }] }).reason), /needs a numeric value/);
  assert.match(String(parseComputerBatch({ actions: [{ kind: "invoke", element_id: "#1", action: "set_range", value: "5" }] }).reason), /finite number/);
  assert.match(String(parseComputerBatch({ actions: [{ kind: "invoke", element_id: "#1", action: "set_range", value: Number.NaN }] }).reason), /finite number/);
  assert.match(String(parseComputerBatch({ actions: [{ kind: "invoke", element_id: "#1", action: "set_range", value: Number.POSITIVE_INFINITY }] }).reason), /finite number/);
  assert.match(String(parseComputerBatch({ actions: [{ kind: "invoke", element_id: "#1", action: "bogus" }] }).reason), /invoke action must be/);
  assert.match(String(parseComputerBatch({ actions: [{ kind: "click", x: 1, y: 1, background: true }] }).reason), /background is only supported/);
  assert.match(String(parseComputerBatch({ actions: [{ kind: "invoke", element_id: "#1", action: "focus", background: true }] }).reason), /focus cannot run in the background/);
  assert.match(String(parseComputerBatch({ actions: [{ kind: "invoke", element_id: "#1", action: "toggle", background: "yes" }] }).reason), /background must be a boolean/);
});

test("get_text surfaces the control's text in the batch result", async () => {
  const helper = fakeHelper(JSON.stringify({
    ok: true, desktop: "this desktop", width: 640, height: 360, windows: 1, uiText: "#3: document body text",
  }));
  try {
    const outcome = await runComputerBatch({ actions: [{ kind: "invoke", element_id: "#3", action: "get_text" }] }, { helperPath: helper });
    assert.equal(outcome.ok, true, outcome.text);
    assert.match(outcome.text, /\[ui-text\]\n#3: document body text/);
    assert.deepEqual(outcome.structured?.uiText, "#3: document body text");
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }
});
