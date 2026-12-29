import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { launchForbiddenReason } from "../src/computer-keys.mjs";
import { computerRisk } from "../src/computer.js";
import { desktopNameUnlocked } from "../src/computer-helper.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const read = (relative: string) => fs.readFileSync(path.join(ROOT, relative), "utf8");

test("W27 launch forbidden list survives Windows trailing dots and names more interpreters", () => {
  for (const path of [
    "C:\\Windows\\System32\\cmd.exe.",
    "C:\\Windows\\System32\\cmd.exe",
    "powershell.exe.",
    "powershell_ise.exe",
    "pythonw.exe",
    "/usr/bin/env",
    "/usr/bin/awk",
    "certutil.exe",
    "C:\\Windows\\System32\\cmd.exe ",
    "...",
  ]) {
    assert.notEqual(launchForbiddenReason(path), null, `${path} must be refused`);
  }
  assert.equal(launchForbiddenReason("C:\\Apps\\notes.exe"), null);
  assert.equal(launchForbiddenReason("C:\\Apps\\notes.exe."), null, "an ordinary app with a trailing dot is still the same app");
  assert.equal(launchForbiddenReason("C:\\Apps\\Music"), null);
});

test("W9/W10: Enter/Space with modifiers is judged against the focused control like plain Enter", () => {
  const table = {
    window: "Compose",
    truncated: false,
    items: [{ id: "#1", role: "button", name: "Send", enabled: true, focused: true }],
  };
  for (const keys of ["enter", "ctrl+enter", "shift+enter", "alt+enter", "space", "ctrl+space"]) {
    assert.match(String(computerRisk({ actions: [{ kind: "key", keys }] }, table, "")), /may send, delete, pay or submit/i, keys);
  }
  const safeTable = { window: "Editor", truncated: false, items: [{ id: "#1", role: "edit", name: "Draft", enabled: true, focused: true }] };
  assert.equal(computerRisk({ actions: [{ kind: "key", keys: "ctrl+enter" }] }, safeTable, ""), null);
});

test("W10: only the interactive Default input desktop counts as unlocked", () => {
  assert.equal(typeof desktopNameUnlocked, "function");
  assert.equal(desktopNameUnlocked("Default"), true);
  assert.equal(desktopNameUnlocked("Default\0\0"), true);
  assert.equal(desktopNameUnlocked("Winlogon"), false);
  assert.equal(desktopNameUnlocked(""), false);
  assert.equal(desktopNameUnlocked(null), false);
});

test("W7/W10: the UIA worker compares the live focus with the target element by runtime id", () => {
  const cs = read("src/computer-uia.cs");
  assert.match(cs, /private static bool SameRuntimeId\(AutomationElement a, AutomationElement b\)/, "the worker compares runtime ids");
  assert.match(cs, /int\[\] ra = a\.GetRuntimeId\(\);/, "both sides come from GetRuntimeId");
  assert.match(cs, /result\["matches"\] = hasFocus && rec != null && SameRuntimeId\(focused, rec\.Element\);/, "focused_sensitive reports whether the live focus is the listed element");
  const helper = read("src/computer-helper.mjs");
  assert.match(helper, /if \(elementId && focus\.matches !== true\)/, "a type with an element refuses unless the focus matches that element");
  assert.match(helper, /op: "focused_sensitive",\s*\.\.\.\(elementId \? \{ elementId, snapshot \} : \{\}\),/, "the element id and its snapshot are sent for the runtime-id comparison");
  assert.doesNotMatch(helper, /focus\.name !== expected\.name/, "focus identity is no longer decided by display names");
});

test("W14/W20: the extension rechecks stop/cancel before falling back to a new window", () => {
  const background = read("desktop/extension/background.js");
  const open = background.slice(background.indexOf("async function executeOpen"), background.indexOf("async function executeRead"));
  const fallbackAt = open.indexOf("chrome.windows.create");
  assert.ok(fallbackAt > 0, "the fallback exists");
  const before = open.slice(Math.max(0, fallbackAt - 400), fallbackAt);
  assert.match(before, /stopBeforeSend\(\)/, "a stop or deadline check runs right before windows.create");
  assert.ok(before.lastIndexOf("stopBeforeSend()") > before.indexOf("chrome.tabs.create"), "the check is after the failed tabs.create");
});
