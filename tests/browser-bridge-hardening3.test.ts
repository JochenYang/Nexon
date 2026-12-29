import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

const DESKTOP = path.join(process.cwd(), "desktop");

/* ------------------------------------------------------------------ W33 overlay event confirmation */

test("W33: the browser bridge and extension never emit overlay events with a background flag", () => {
  const extensionBridge = fs.readFileSync(path.join(DESKTOP, "browser-extension.js"), "utf8");
  const background = fs.readFileSync(path.join(DESKTOP, "extension", "background.js"), "utf8");
  const main = fs.readFileSync(path.join(DESKTOP, "app-main.js"), "utf8");

  // A background-only computer batch does not produce overlay events in the helper; the browser
  // bridge and extension are not overlay producers either, so no background flag reaches the HUD.
  assert.doesNotMatch(extensionBridge, /overlay/i, "the extension bridge does not forward overlay events");
  assert.doesNotMatch(background, /background:\s*true/, "the extension never sets a background flag on an event");
  assert.doesNotMatch(main, /background:\s*true/, "the desktop bridge never emits a background-flagged event");
});
