import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import {
  closeComputerHelper,
  MAX_HELPER_OUTPUT,
  MAX_HELPER_REQUEST_BYTES,
  MAX_UI_TEXT_CHARS,
  runComputerBatch,
} from "../src/computer.js";
import {
  clampMaxWidth,
  deadlineReached,
  diffTreeLines,
  launchResolution,
  matchVisibleWindows,
  MAX_REQUEST_LINE_BYTES,
  treeShowDiff,
  treeSnapshotKey,
  typeCodeUnits,
} from "../src/computer-helper.mjs";
import { keyChordPlan, planTypeText, precheckInputs } from "../src/computer-helper-linux.mjs";
import { launchForbiddenReason } from "../src/computer-keys.mjs";

after(() => closeComputerHelper());

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const read = (relative: string) => fs.readFileSync(path.join(ROOT, relative), "utf8");

/** A helper that answers every request with one fixed JSON value and records what it got. */
function fakeHelper(answer: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-computer-p2-"));
  const file = path.join(dir, "helper.mjs");
  fs.writeFileSync(file, `
    process.stdout.write(JSON.stringify({ ok: true, ready: true, desktop: "Fake" }) + "\\n");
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
        process.stdout.write(${JSON.stringify(JSON.stringify(answer))} + "\\n");
      }
    });
    process.stdin.on("end", () => process.exit(0));
  `, "utf8");
  return file;
}

test("W25: a batch stopped partway separates completed, possibly-effective and not-started actions", async () => {
  const stopped = fakeHelper({
    ok: false,
    error: "interrupted: user took over control (mouse)",
    ran: ["click"],
    started: "type",
    remaining: 1,
  });
  try {
    const outcome = await runComputerBatch({
      actions: [
        { kind: "click", x: 5, y: 5 },
        { kind: "type", text: "hello" },
        { kind: "screenshot" },
      ],
    }, { helperPath: stopped });
    assert.equal(outcome.ok, false);
    assert.match(outcome.text, /completed 1 of 3 action\(s\): click \(5,5\)\./);
    assert.match(outcome.text, /may have taken effect.*type \(5 chars\)/i);
    assert.match(outcome.text, /not started.*screenshot/i);
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(stopped), { recursive: true, force: true });
  }

  const helper = read("src/computer-helper.mjs");
  assert.match(helper, /let currentStarted = ""/, "the helper tracks the action in flight");
  assert.match(helper, /currentStarted = kind/, "the current action is marked before it starts");
  assert.match(helper, /runner\.currentStarted\(\)/, "the protocol answer reports the started action");
  assert.match(helper, /result\.started = started/, "a failed answer carries started");
  assert.match(helper, /result\.remaining =/, "a failed answer reports how many actions were not started");
  const linux = read("src/computer-helper-linux.mjs");
  assert.match(linux, /lastStarted = kind/, "the Linux helper also marks the action in flight");
  assert.match(linux, /result\.started = lastStarted/, "the Linux helper reports started on failure");
});

test("W26: tree truncation boundary and empty-tree diff", () => {
  const previous = '[1/1] Window "A"\n  [1/2] Button "B" @(10,10) [invoke]';
  const current = '[1/1] Window "A"\n  [1/2] Button "B" @(10,10) [invoke] [disabled]';
  assert.match(diffTreeLines(previous, ""), /- .*Window "A"/, "an empty current tree removes every previous line");
  assert.match(diffTreeLines(previous, ""), /2 removed/);
  assert.match(diffTreeLines("", current), /\+ .*Button "B"/, "an empty previous tree adds every current line");
  assert.equal(diffTreeLines("", ""), "no changes");

  const limits = { maxElements: 120, maxDepth: 14 };
  const deletion = treeShowDiff({ text: previous, truncated: false, ...limits }, "", false, limits);
  assert.match(String(deletion), /- .*Window "A"/, "show_diff on an empty tree returns deletions");
  const addition = treeShowDiff({ text: "", truncated: false, ...limits }, current, false, limits);
  assert.match(String(addition), /\+ .*Button "B"/, "show_diff after an empty tree returns additions");
  assert.equal(treeShowDiff(null, "", false, limits), null, "the first read has no diff");

  const base = treeSnapshotKey("scope-a", "app-key", "0x100");
  assert.notEqual(base, treeSnapshotKey("scope-b", "app-key", "0x100"), "scope is part of the cache key");
  assert.notEqual(base, treeSnapshotKey("scope-a", "other-key", "0x100"), "app is part of the cache key");
  assert.notEqual(base, treeSnapshotKey("scope-a", "app-key", "0x200"), "hwnd is part of the cache key");

  const helper = read("src/computer-helper.mjs");
  assert.match(helper, /treeSnapshotKey\(scope, lastTreeOwnerKey, treeHwnd\)/, "tree snapshots are keyed by scope, app and hwnd");
  assert.match(helper, /treeDiffed/, "an empty current tree still carries the diff text");

  const cs = read("src/computer-uia.cs");
  const walk = cs.slice(cs.indexOf("private static void Walk("));
  assert.doesNotMatch(walk, /if \(rawDepth >= maxDepth \|\| lines\.Count >= maxElements \|\| walked >= MaxWalkedNodes\) return;\s*\n\s*AutomationElement child/,
    "the walk no longer returns before checking whether a child exists");
  assert.match(walk, /if \(rawDepth >= maxDepth\) return;/, "depth is checked separately after emitting");
  assert.match(walk, /if \(lines\.Count >= maxElements \|\| walked >= MaxWalkedNodes\)\s*\{\s*truncated = true;/, "a remaining child at the limit marks the tree truncated");
  assert.match(cs, /ordered\.Count > maxElements/, "the table marks truncated only when elements were actually dropped");
});

test("W27: launch resolution rechecks the forbidden list and activate refuses ambiguous windows", async () => {
  assert.match(String(launchForbiddenReason("C:\\Windows\\System32\\cmd.exe")), /bash tool/);
  assert.match(String(launchForbiddenReason("powershell")), /bash tool/);
  assert.equal(launchForbiddenReason("C:\\Apps\\notes.exe"), null);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-launch-forbidden-"));
  try {
    const shortcutDir = path.join(dir, "Innocent");
    fs.mkdirSync(shortcutDir, { recursive: true });
    fs.writeFileSync(path.join(shortcutDir, "Innocent.lnk"), "stub");
    const target = "C:\\Windows\\System32\\cmd.exe";
    const resolved = launchResolution("C:\\Program Files\\Innocent\\Innocent.exe", {
      platform: "win32",
      exists: () => false,
      startMenuDirs: [dir],
      runPowerShell: (shortcuts: string[]) => shortcuts.map((_, index) => `${index}\t${Buffer.from(target, "utf8").toString("base64")}`).join("\n"),
    });
    assert.equal(resolved, target, "the shortcut resolves to cmd.exe");
    assert.match(String(launchForbiddenReason(resolved)), /bash tool/, "the resolved target is refused under the same rules");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  const helper = read("src/computer-helper.mjs");
  assert.match(helper, /launchForbiddenReason\(resolved\)/, "the helper rechecks a resolved launch path");
  assert.match(helper, /launchForbiddenReason\(action\.path\)/, "direct launch paths are checked in the helper too");

  const wins = [{ title: "Inbox - Mail" }, { title: "Inbox - Chat" }, { title: "Other" }];
  assert.equal(matchVisibleWindows(wins, "inbox").length, 2);
  assert.equal(matchVisibleWindows(wins, "chat").length, 1);
  assert.equal(matchVisibleWindows(wins, "").length, 0);
  assert.match(helper, /matches\.length > 1/, "activate stops when several windows match");
  assert.match(helper, /activate is ambiguous/, "the refusal says the match is ambiguous");
  assert.match(helper, /candidates/, "the refusal lists candidate windows");
  assert.match(helper, /afterFg !== hwndAddress\(targetWin\.hwnd\)/, "the foreground handle check stays in place");
});

test("W28: non-BMP typing uses UTF-16 code units and Linux prechecks the whole input", () => {
  assert.deepEqual(typeCodeUnits("A😀B"), [0x41, 0xd83d, 0xde00, 0x42]);
  assert.deepEqual(typeCodeUnits("中"), [0x4e2d]);
  assert.deepEqual(typeCodeUnits(""), []);

  const helper = read("src/computer-helper.mjs");
  assert.match(helper, /for \(const unit of typeCodeUnits\(action\.text\)\)/, "type sends one input pair per UTF-16 code unit");
  assert.doesNotMatch(helper, /codePointAt\(0\)/, "non-BMP text is not sent as one code point");

  const linux = read("src/computer-helper-linux.mjs");
  assert.match(linux, /precheckInputs\(actions, \{ typeKeycode, keycodeFor, shiftKeycode \}\)/);
  assert.ok(linux.indexOf("precheckInputs(actions") < linux.indexOf("for (const action of actions)"),
    "Linux validates all type/key actions before sending anything");

  const failing = planTypeText("ok😀", (ch) => (ch === "😀" ? 0 : 4), 1);
  assert.match(String(failing.error), /cannot press/);
  assert.equal(failing.steps, undefined, "no partial plan is produced");
  const ok = planTypeText("Ab", () => 2, 1);
  assert.equal(ok.steps.length, 2);
  assert.equal(ok.steps[0].needShift, true);
  assert.equal(ok.steps[1].needShift, false);

  const chord = keyChordPlan("ctrl+bogus", (name) => (name === "ctrl" ? 37 : 0));
  assert.match(String(chord.error), /does not know/);
  assert.equal(precheckInputs([{ kind: "click", x: 1, y: 2 }], { typeKeycode: () => 0, keycodeFor: () => 0, shiftKeycode: 0 }), null);
  assert.match(
    String(precheckInputs(
      [{ kind: "type", text: "ok😀" }, { kind: "click", x: 1, y: 1 }],
      { typeKeycode: (ch: string) => (ch === "😀" ? 0 : 4), keycodeFor: () => 1, shiftKeycode: 1 },
    )),
    /cannot press/,
  );
});

test("W29: deadlineMs is consumed, UIA callbacks are isolated and the helper is stopped cooperatively", async () => {
  assert.equal(deadlineReached(0, 100), false);
  assert.equal(deadlineReached(100, 99), false);
  assert.equal(deadlineReached(100, 100), true);
  assert.equal(deadlineReached(100, 101), true);

  const helper = read("src/computer-helper.mjs");
  assert.match(helper, /deadlineMs: Number\(parsed\.deadlineMs\)/, "the request deadline reaches the batch runner");
  assert.match(helper, /batchDeadlineAt = Number\.isFinite\(deadlineMs\)/, "the batch computes its deadline");
  assert.match(helper, /deadlineReached\(batchDeadlineAt\)/, "the action loop checks the deadline");
  assert.match(helper, /the batch deadline was reached; remaining actions were not run/);
  assert.match(helper, /requestStop/, "the helper accepts a cooperative stop");
  assert.match(helper, /runner\.requestStop\(\)/);
  assert.match(helper, /new WeakMap\(\)/, "koffi type state is isolated per koffi instance");
  assert.match(helper, /try \{\s*EnumWindows\(cb, null\);\s*\} finally \{\s*koffi\.unregister\(cb\);/s,
    "the EnumWindows callback is unregistered even on error");
  assert.match(helper, /try \{\s*EnumChildWindows\(top\.hwnd, childCb, null\);\s*\} finally \{\s*koffi\.unregister\(childCb\);/s,
    "the EnumChildWindows callback is unregistered even on error");

  const computer = read("src/computer.ts");
  const stopFn = computer.slice(computer.indexOf("const stopHelper"), computer.indexOf("const onAbort"));
  assert.ok(stopFn.indexOf("JSON.stringify({ stop: true })") >= 0, "the service asks the helper to stop first");
  assert.ok(stopFn.indexOf("child.kill()") > stopFn.indexOf("JSON.stringify({ stop: true })"),
    "the cooperative stop is sent before the forced kill");

  const linux = read("src/computer-helper-linux.mjs");
  assert.match(linux, /Number\(request\.deadlineMs\)/, "the Linux helper also consumes deadlineMs");
  assert.match(linux, /deadlineReached\(deadlineAt\)/);
});

test("W30: streaming UTF-8 decoding survives multi-byte chunks split across reads", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-computer-utf8-"));
  const helper = path.join(dir, "helper.mjs");
  fs.writeFileSync(helper, `
    process.stdout.write(JSON.stringify({ ok: true, ready: true, desktop: "Fake" }) + "\\n");
    let buffer = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buffer += chunk;
      if (buffer.indexOf("\\n") < 0) return;
      buffer = "";
      const text = JSON.stringify({
        ok: true, desktop: "this desktop", width: 10, height: 10, windows: 1,
        tree: '[1/1] Window "中文🌳测试"',
      }) + "\\n";
      const bytes = Buffer.from(text, "utf8");
      const at = bytes.indexOf(Buffer.from("中文", "utf8"));
      const pieces = [
        bytes.subarray(0, at + 1),
        bytes.subarray(at + 1, at + 3),
        bytes.subarray(at + 3, at + 5),
        bytes.subarray(at + 5),
      ];
      let index = 0;
      const next = () => {
        if (index >= pieces.length) return;
        process.stdout.write(pieces[index++], () => setTimeout(next, 15));
      };
      next();
    });
    process.stdin.on("end", () => process.exit(0));
  `, "utf8");
  try {
    const outcome = await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: helper });
    assert.equal(outcome.ok, true, outcome.text);
    assert.match(outcome.text, /中文🌳测试/);
    assert.equal(outcome.text.includes("\uFFFD"), false, "no replacement characters from a split sequence");
    assert.equal((outcome.structured?.tree as string), '[1/1] Window "中文🌳测试"');
  } finally {
    closeComputerHelper();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const computer = read("src/computer.ts");
  assert.match(computer, /from "node:string_decoder"/);
  assert.match(computer, /new StringDecoder\("utf8"\)/);
  assert.match(computer, /created\.decoder\.write\(chunk\)/);
  const helperSource = read("src/computer-helper.mjs");
  assert.match(helperSource, /new StringDecoder\("utf8"\)/, "the helper decodes the UIA worker stream with StringDecoder");
});

test("W30: get_text and protocol frames have explicit size limits", async () => {
  const huge = "x".repeat(MAX_UI_TEXT_CHARS + 5000);
  const helper = fakeHelper({
    ok: true, desktop: "this desktop", width: 10, height: 10, windows: 1, uiText: huge,
  });
  try {
    const outcome = await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: helper });
    assert.equal(outcome.ok, true, outcome.text);
    const uiText = String(outcome.structured?.uiText ?? "");
    assert.ok(uiText.length <= MAX_UI_TEXT_CHARS + 32, "uiText is bounded");
    assert.match(uiText, /\[ui text truncated\]/);
    assert.ok(outcome.text.length < huge.length, "the result text carries the bounded text only");
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(helper), { recursive: true, force: true });
  }

  const cs = read("src/computer-uia.cs");
  assert.match(cs, /private const int MaxTextChars = 20000;/);
  assert.match(cs, /text\.Length > MaxTextChars/);
  assert.match(cs, /text = text\.Substring\(0, MaxTextChars\)/);

  const computer = read("src/computer.ts");
  assert.match(computer, /export const MAX_HELPER_OUTPUT = /);
  assert.match(computer, /export const MAX_HELPER_REQUEST_BYTES = /);
  assert.match(computer, /Buffer\.byteLength\(line, "utf8"\) > MAX_HELPER_OUTPUT/);
  assert.match(computer, /Buffer\.byteLength\(request, "utf8"\) > MAX_HELPER_REQUEST_BYTES/);
  assert.match(computer, /MAX_UI_TEXT_CHARS/, "the service caps uiText");
  assert.ok(MAX_HELPER_OUTPUT > MAX_HELPER_REQUEST_BYTES);
  assert.ok(MAX_HELPER_REQUEST_BYTES > 1024 * 1024);
  assert.equal(MAX_UI_TEXT_CHARS, 20000);

  const helperSource = read("src/computer-helper.mjs");
  assert.match(helperSource, /export const MAX_REQUEST_LINE_BYTES = /);
  assert.match(helperSource, /Buffer\.byteLength\(line, "utf8"\) > MAX_REQUEST_LINE_BYTES/);
  assert.ok(MAX_REQUEST_LINE_BYTES > 1024 * 1024);
  assert.equal(clampMaxWidth(9999), 1280);
  assert.equal(clampMaxWidth(640), 640);
  assert.equal(clampMaxWidth(0), 1280);
  assert.match(helperSource, /clampMaxWidth\(maxWidth\)/, "the Windows helper clamps the capture width");
  const linux = read("src/computer-helper-linux.mjs");
  assert.match(linux, /clampMaxWidth\(maxWidth\)/, "the Linux helper clamps the capture width");
  assert.match(linux, /MAX_REQUEST_LINE_BYTES/, "the Linux helper bounds request lines too");
});
