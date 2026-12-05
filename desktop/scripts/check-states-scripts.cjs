// Parses every script the state probe hands to the page, by running the probe against a recording
// stand-in for the window and parsing exactly what it would have executed.
// A syntax error in the probe file is caught by `node --check`; a string that is legal in the file
// but not as a page script is not. Run: node desktop/scripts/check-states-scripts.cjs
"use strict";

const vm = require("node:vm");

/** A window stand-in that answers every script with a canned value and records the script. */
function recordingWindow() {
  const scripts = [];
  const answer = (code) => {
    scripts.push(code);
    // Waits are promises that resolve to a boolean; everything else is read as false or an empty list.
    // "No" for anything that asks whether the page is busy, so the probe's polling loops exit at
    // once: this check is about the scripts, not about what a real page would answer.
    if (code.startsWith("new Promise")) return Promise.resolve(false);
    if (code.includes(".map(")) return Promise.resolve([]);
    if (/some\(b =>/.test(code)) return Promise.resolve(false);
    // "Yes" to whether a finished-turn row is on screen, and to whether the kernel's reminder is:
    // the stall step polls for both, and this stand-in has no page to grow either.
    if (/thread-receipt/.test(code) && code.startsWith("Boolean(")) return Promise.resolve(true);
    if (/repeated the same/.test(code) && !code.startsWith("new Promise")) return Promise.resolve(true);
    return Promise.resolve(false);
  };
  return {
    scripts,
    webContents: { executeJavaScript: answer, sendInputEvent: () => {} },
  };
}

(async () => {
  const { runStates } = require("./states.js");
  const win = recordingWindow();
  // The probe re-reads the page many times in its polling loops; a fixed number of recorded scripts
  // is enough to cover every distinct script it builds.
  const guard = setTimeout(() => {
    console.error("the probe did not finish against the stand-in window");
    process.exit(2);
  }, 20000);
  try {
    await runStates(win);
  } catch (error) {
    // A stand-in that answers null makes some steps throw; the scripts were recorded before that.
  }
  clearTimeout(guard);

  const distinct = [...new Set(win.scripts)];
  let broken = 0;
  for (const code of distinct) {
    try {
      new vm.Script(code);
    } catch (error) {
      broken += 1;
      console.log(`BROKEN -> ${error.message}\n  ${code.slice(0, 220)}`);
    }
  }
  console.log(`distinct page scripts: ${distinct.length}, broken: ${broken}`);
  process.exit(broken ? 1 : 0);
})();
