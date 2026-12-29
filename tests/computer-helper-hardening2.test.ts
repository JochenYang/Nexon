import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { expectedSnapshotForElement, MAX_UIA_LINE_BYTES } from "../src/computer-helper.mjs";
import { planTypeText, takeoverReason } from "../src/computer-helper-linux.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const read = (relative: string) => fs.readFileSync(path.join(ROOT, relative), "utf8");

function sliceBetween(text: string, start: string, end: string, from = 0): string {
  const at = text.indexOf(start, from);
  assert.ok(at >= 0, `missing start marker: ${start}`);
  const to = text.indexOf(end, at + start.length);
  assert.ok(to > at, `missing end marker: ${end}`);
  return text.slice(at, to);
}

test("W7: element actions verify against the snapshot the caller saw, not the helper's latest read", () => {
  assert.equal(expectedSnapshotForElement("#3", 7, 2), 7, "numbered table ids use the table snapshot");
  assert.equal(expectedSnapshotForElement("1/2", 7, 2), 2, "tree runtime ids use the tree snapshot");
  assert.equal(expectedSnapshotForElement("#3", 0, 2), 0, "a missing table snapshot cannot bind an id");
  assert.equal(expectedSnapshotForElement("1/2", 7, undefined), 0, "a missing tree snapshot cannot bind an id");
  assert.equal(expectedSnapshotForElement("1/2", 7, "not-a-number"), 0);

  const helper = read("src/computer-helper.mjs");
  assert.match(helper, /expectTableSnapshot/, "the request table snapshot is read");
  assert.match(helper, /expectTreeSnapshot/, "the request tree snapshot is read");
  assert.match(helper, /expectedSnapshotForElement\(elementId, expectTableSnapshot, expectTreeSnapshot\)/);
  assert.match(helper, /stale_target: read the screen again/, "a missing expected snapshot refuses element actions");
  assert.match(helper, /tableSnapshot/, "the table read reports its snapshot at the top level");
  assert.match(helper, /treeSnapshot/, "the tree read reports its snapshot at the top level");
  assert.match(helper, /treeFull/, "a diffed tree also returns the full tree text");
  const invokeGuard = sliceBetween(helper, '} else if (kind === "invoke")', '} else if (kind === "set_value")');
  const setValueGuard = sliceBetween(helper, '} else if (kind === "set_value")', "} else {", helper.indexOf('} else if (kind === "set_value")'));
  assert.match(invokeGuard, /snapshot: snapshotFor\(action\.element_id\)/);
  assert.match(setValueGuard, /snapshot: snapshotFor\(action\.element_id\)/);

  const cs = read("src/computer-uia.cs");
  assert.match(cs, /rec\.Snapshot != expectedSnapshot/, "the worker compares the record's read to the requested snapshot");
});

test("W8/W34: relocation rebinds identity unconditionally and explicit tree windows verify the foreground", () => {
  const helper = read("src/computer-helper.mjs");

  const launchBlock = sliceBetween(helper, '} else if (kind === "launch")', '} else if (kind === "activate")');
  assert.match(launchBlock, /const rebind = await waitLaunchedIdentity\(launchedPid\);/);
  assert.match(launchBlock, /if \(!rebind\.ok\)/);
  assert.match(launchBlock, /activeAppKey = rebind\.key;/);
  assert.doesNotMatch(launchBlock, /if \(expectedAppKey\)/, "launch rebinds even without an approved app key");

  const activateBlock = sliceBetween(helper, '} else if (kind === "activate")', '} else if (kind === "tree")');
  assert.match(activateBlock, /const activatedIdentity = windowIdentity\(targetWin\);/);
  assert.match(activateBlock, /if \(!activatedIdentity\)/);
  assert.match(activateBlock, /activeAppKey = activatedIdentity\.key;/);
  assert.doesNotMatch(activateBlock, /if \(expectedAppKey\)/, "activate rebinds even without an approved app key");

  const treeBlock = sliceBetween(helper, '} else if (kind === "tree")', '} else if (kind === "invoke")');
  const explicitAt = treeBlock.indexOf("if (explicitTreeWindow)");
  assert.ok(explicitAt >= 0, "explicit tree windows are handled as an approved retarget");
  const explicitBlock = treeBlock.slice(explicitAt, explicitAt + 1200);
  assert.match(explicitBlock, /const treeIdentity = windowIdentity\(targetWin\);/);
  assert.match(explicitBlock, /if \(!treeIdentity\)/);
  assert.match(explicitBlock, /activeAppKey = treeIdentity\.key;/);
  assert.match(explicitBlock, /focusWindow\(targetWin\.hwnd, targetWin\.hwnd\);/);
  assert.match(explicitBlock, /hwndAddress\(GetForegroundWindow\(\)\) !== hwndAddress\(targetWin\.hwnd\)/,
    "the explicit tree window must actually reach the foreground");
  assert.doesNotMatch(treeBlock, /if \(expectedAppKey && treeExplicitWindow\)/);
});

test("W9/W10: lock state is checked before UIA work and focus is re-checked before sending input", () => {
  const helper = read("src/computer-helper.mjs");
  const loopAt = helper.indexOf("for (let actionIndex = 0;");
  const lockAt = helper.indexOf("isDesktopUnlocked()", loopAt);
  const verifyAt = helper.indexOf('op: "verify"', loopAt);
  const focusAt = helper.indexOf('op: "focus"', loopAt);
  assert.ok(lockAt > loopAt, "the loop checks the lock state");
  assert.ok(lockAt < verifyAt, "the lock check runs before element verification");
  assert.ok(lockAt < focusAt, "the lock check runs before focusing an element");

  const sensitiveRefusal = sliceBetween(
    helper,
    "const liveFocusRefusal = async ({ kind, action, snapshot }) => {",
    "const MUTATING_KINDS",
  );
  assert.match(sensitiveRefusal, /if \(!focus\.ok\)/, "a failed focused_sensitive query refuses input");
  assert.match(sensitiveRefusal, /could not verify the focused control/, "the refusal names the failed query");
  assert.match(sensitiveRefusal, /if \(focus\.password === true\)/, "a password field is refused");
  assert.match(sensitiveRefusal, /return "refused: the focused control is a password field/, "the password refusal carries its reason");
  assert.match(sensitiveRefusal, /if \(focus\.focused !== true\)/, "a missing focused control is handled explicitly");
  assert.match(sensitiveRefusal, /no control has keyboard focus/, "plain typing without focus is refused");
  assert.match(sensitiveRefusal, /RISK_CONTROL_NAME\.test\(focus\.name\)/, "Enter/Space on a risky focused control is refused");
  assert.match(helper, /liveFocusRefusal\(\{ kind, action, snapshot \}\)/, "the live focus check runs right before input is sent");
  const inputBlock = sliceBetween(helper, "if (inputs.length > 0) {", "currentStarted = kind;");
  const quietAt = inputBlock.indexOf("const quiet = await waitInputQuiet();");
  assert.ok(quietAt >= 0, "input waits for a quiet user");
  const afterQuiet = inputBlock.slice(quietAt);
  assert.match(afterQuiet, /liveFocusRefusal\(/, "focus is queried again after the quiet wait, before sending");

  const cs = read("src/computer-uia.cs");
  assert.match(cs, /bool hasFocus = focused != null;/);
  assert.match(cs, /\{ "focused", hasFocus \}/, "the worker reports whether any control has focus");
});

test("W25: crash paths report ran and started so a partial batch is distinguishable", () => {
  const helper = read("src/computer-helper.mjs");
  assert.match(helper, /const started = runner\.currentStarted\(\);/);
  assert.match(helper, /const ran = runner\.currentRan\(\);/);
  const linux = read("src/computer-helper-linux.mjs");
  assert.match(linux, /currentRan/);
  const catchAt = linux.indexOf("} catch (error) {", linux.indexOf("busy = busy.then"));
  assert.ok(catchAt > 0, "the Linux helper has a batch error path");
  const catchBlock = linux.slice(catchAt, catchAt + 700);
  assert.match(catchBlock, /\bran\b/, "the Linux crash answer includes ran");
  assert.match(catchBlock, /\bstarted\b/, "the Linux crash answer includes started");
});

test("W29: UIA worker state is per child and cooperative stop interrupts waits and input loops", () => {
  const helper = read("src/computer-helper.mjs");
  assert.match(helper, /let uiaWorker = null;/);
  assert.match(helper, /const isCurrent = \(\) => uiaWorker === worker;/);
  assert.match(helper, /if \(!isCurrent\(\)\) return;/);
  assert.match(helper, /if \(uiaWorker === worker\)/);
  const waitQuiet = sliceBetween(helper, "const waitInputQuiet = async () => {", "const checkUserTakeover = () =>");
  assert.match(waitQuiet, /stopRequested/);
  const sleep = sliceBetween(helper, "const sleepInterruptible = async (totalMs) => {", "const cleanup = () =>");
  assert.match(sleep, /stopRequested/);
  const requestUia = sliceBetween(helper, "const requestUia = (payload) =>", "let agentWinStart");
  assert.match(requestUia, /stopRequested/);
  assert.match(helper, /const interrupted = \(reason\) =>/);
  assert.match(helper, /STOPPED_REASON/);
});

test("W30: UIA text and stdout frames have explicit size limits", () => {
  assert.equal(MAX_UIA_LINE_BYTES, 8 * 1024 * 1024);
  const helper = read("src/computer-helper.mjs");
  assert.match(helper, /Buffer\.byteLength\(worker\.buffer, "utf8"\) > MAX_UIA_LINE_BYTES/);
  assert.match(helper, /UI Automation helper output exceeded/);
  assert.match(helper, /failUia\(/);
  const cs = read("src/computer-uia.cs");
  assert.match(cs, /pat\.DocumentRange\.GetText\(MaxTextChars \+ 1\)/, "get_text reads at most one character past the cap");
});

test("W16/W28: Linux rechecks the lock per input action, treats keymap failure as takeover and declares its layout", () => {
  const helper = read("src/computer-helper-linux.mjs");
  assert.match(helper, /const lockRefusalNow = \(\) =>/);
  assert.match(helper, /if \(INPUT_KINDS\.has\(kind\)\) \{[\s\S]*?lockRefusalNow\(\)/,
    "every input action re-queries the lock/screen-saver state");
  assert.match(helper, /keymapOk: keys !== null/);
  assert.match(helper, /const takeoverResult = \(reason\) =>/);
  assert.match(helper, /US .*keyboard layout/i, "the US layout assumption is stated");
  assert.match(String(takeoverReason({ keymapOk: false })), /keyboard state|could not be queried/i,
    "a failed keymap query is not treated as no takeover");
  assert.match(String(planTypeText("😀", () => 0, 1).error), /US keyboard layout/i,
    "unsupported characters explain the layout assumption");
});

test("W32/W33: background-only batches emit no overlay events", () => {
  const helper = read("src/computer-helper.mjs");
  assert.match(helper, /const hasForegroundAction = actions\.some\(\(entry\) =>\s*entry && typeof entry === "object" && entry\.background !== true && entry\.kind !== "screenshot"\);/,
    "a batch with no foreground action (background or screenshot only) drives no overlay");
  assert.match(helper, /const overlayEnabled = foreground && hasForegroundAction;/, "overlay matches the agent's foreground rule");
  const closeOverlay = sliceBetween(helper, "const closeOverlay = (event) =>", "const MUTATING_KINDS");
  assert.match(closeOverlay, /if \(!overlayEnabled \|\| overlayClosed\) return;/);
  const startBlock = sliceBetween(helper, "if (overlayEnabled) {", "const pointWindow =");
  assert.ok(startBlock.includes("const startTarget = targetWindow();"));
  assert.ok(startBlock.includes("onOverlay?.({"));
  assert.match(helper, /if \(overlayEnabled && kind !== "screenshot"\)/);
});
