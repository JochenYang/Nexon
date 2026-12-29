import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { closeComputerHelper, computerBatchRisk, computerRisk, runComputerBatch } from "../src/computer.js";

after(() => closeComputerHelper());

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const read = (relative: string) => fs.readFileSync(path.join(ROOT, relative), "utf8");

/** A helper that records every request line and answers with the given JSON. */
function fakeHelper(answer: Record<string, unknown>): { helper: string; seen: () => Array<Record<string, unknown>> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-computer-hardening-"));
  const file = path.join(dir, "helper.mjs");
  const seenFile = path.join(dir, "seen.jsonl");
  fs.writeFileSync(file, `
    import fs from "node:fs";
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
        fs.appendFileSync(${JSON.stringify(seenFile)}, line + "\\n");
        process.stdout.write(${JSON.stringify(JSON.stringify(answer))} + "\\n");
      }
    });
    process.stdin.on("end", () => process.exit(0));
  `, "utf8");
  return {
    helper: file,
    seen: () => {
      try {
        return fs.readFileSync(seenFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
      } catch {
        return [];
      }
    },
  };
}

test("W7: batches carry their scope and a scope switch drops the previous conversation's ids", async () => {
  const fake = fakeHelper({ ok: true, desktop: "Fake", width: 100, height: 80 });
  try {
    await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: fake.helper, scope: "session-a" });
    await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: fake.helper, scope: "session-b" });
    const requests = fake.seen();
    assert.equal(requests[0]?.scope, "session-a");
    assert.equal(requests[1]?.scope, "session-b");

    const helper = read("src/computer-helper.mjs");
    assert.match(helper, /lastScope !== scope/, "a scope change is detected");
    assert.match(helper, /requestUia\(\{ op: "reset" \}\)/, "a scope change resets the UIA worker's table and tree");
    assert.match(helper, /lastTable = null/, "a scope change drops the retained element table");
    assert.match(helper, /treeSnapshots\.clear\(\)/, "a scope change drops cached trees");
    assert.match(helper, /parsed\.scope/, "the helper reads the scope from the request");
  } finally {
    closeComputerHelper();
    fs.rmSync(path.dirname(fake.helper), { recursive: true, force: true });
  }
});

test("W7: element actions name the snapshot of the read that listed their id, and the worker rejects a mismatch", () => {
  const helper = read("src/computer-helper.mjs");
  assert.match(helper, /let lastTableSnapshot = 0/, "the helper remembers the table snapshot number");
  assert.match(helper, /let lastTreeSnapshot = 0/, "the helper remembers the tree snapshot number");
  assert.match(helper, /snapshot: snapshotFor\(action\.element_id\)/, "verify/focus carry the snapshot of the listing read");
  assert.match(helper, /lastTableSnapshot = tableRes\.snapshot/, "a table read records its snapshot");
  assert.match(helper, /lastTreeSnapshot = res\.snapshot/, "a tree read records its snapshot");
  const invokeBody = helper.slice(helper.indexOf('} else if (kind === "invoke")'), helper.indexOf('} else if (kind === "set_value")'));
  const setValueBody = helper.slice(helper.indexOf('} else if (kind === "set_value")'), helper.indexOf("} else {", helper.indexOf('} else if (kind === "set_value")')));
  assert.match(invokeBody, /snapshot: snapshotFor\(action\.element_id\)/, "invoke carries the snapshot the caller was shown");
  assert.match(setValueBody, /snapshot: snapshotFor\(action\.element_id\)/, "set_value carries the snapshot the caller was shown");
  assert.match(helper, /expectTableSnapshot/, "element actions bind to the snapshot the model was shown, not the latest read");
  assert.match(helper, /expectTreeSnapshot/, "tree ids bind to the tree snapshot the model was shown");

  const cs = read("src/computer-uia.cs");
  assert.match(cs, /public long Snapshot;/, "element records keep the read they came from");
  assert.match(cs, /static long SnapshotSeq/, "snapshot numbers are monotonic");
  assert.match(cs, /long snapshot = \+\+SnapshotSeq;/, "every table/tree read takes a new snapshot number");
  assert.match(cs, /rec\.Snapshot != expectedSnapshot/, "a record from another read is refused");
  assert.match(cs, /stale_target: the screen was read again after this element_id was listed/, "the refusal says the screen was re-read");
  assert.match(cs, /if \(expectedSnapshot <= 0\)/, "an action without a snapshot is refused");
  assert.match(cs, /if \(op == "reset"\)/, "the worker supports a scope reset");
  assert.match(cs, /\{ "snapshot", snapshot \}/, "table and tree answers return their snapshot number");
});

test("W7: the model-visible snapshot round-trips: a batch answer stores its snapshot and the next batch sends it back", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-snapshot-rt-"));
  const file = path.join(dir, "helper.mjs");
  const seenFile = path.join(dir, "seen.jsonl");
  fs.writeFileSync(file, `
    import fs from "node:fs";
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
        fs.appendFileSync(${JSON.stringify(seenFile)}, line + "\\n");
        process.stdout.write(JSON.stringify({
          ok: true, desktop: "Fake", width: 100, height: 80,
          tableSnapshot: 7, treeSnapshot: 9,
          tree: "[1/1] Window \\"Inbox\\"",
          elements: { window: "Inbox", truncated: false, items: [{ id: "#1", role: "button", name: "Next", enabled: true, focused: false }] },
        }) + "\\n");
      }
    });
    process.stdin.on("end", () => process.exit(0));
  `, "utf8");
  try {
    await runComputerBatch({ actions: [{ kind: "screenshot" }] }, { helperPath: file, scope: "session-snap" });
    await runComputerBatch({ actions: [{ kind: "click", element_id: "#1" }] }, { helperPath: file, scope: "session-snap" });
    const requests = fs.readFileSync(seenFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(requests[0]?.expectTableSnapshot, undefined, "no snapshot before the model has seen one");
    assert.equal(requests[1]?.expectTableSnapshot, 7, "the next batch names the table snapshot the model was shown");
    assert.equal(requests[1]?.expectTreeSnapshot, 9, "the next batch names the tree snapshot the model was shown");
  } finally {
    closeComputerHelper();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("W8: launch, activate and tree-window rebind the batch target and verify it", () => {
  const helper = read("src/computer-helper.mjs");
  assert.match(helper, /let activeAppKey = expectedAppKey;/, "the batch tracks the app it is bound to");
  assert.match(helper, /waitLaunchedIdentity\(launchedPid\)/, "a launch waits for the new window's identity");
  assert.match(helper, /activeAppKey = rebind\.key;/, "a launch rebinds to the launched app");
  assert.match(helper, /afterFg !== hwndAddress\(targetWin\.hwnd\)/, "activate checks the window actually reached the foreground");
  assert.match(helper, /activate could not bring/, "a failed foreground switch stops the batch");
  assert.match(helper, /activeAppKey = activatedIdentity\.key;/, "activate rebinds to the activated app");
  assert.match(helper, /activeAppKey = treeIdentity\.key;/, "tree with a window rebinds to that window's app");
  assert.match(helper, /tree could not verify the identity of the requested window/, "an unidentifiable tree window stops the batch");
  assert.doesNotMatch(helper, /explicitlyRetargeted/, "retargeting is no longer a one-way bypass of the identity check");
});

test("W9: key aliases are judged by the chord they press and tree ids by their labels", () => {
  const risk = (keys: string) => computerRisk({ actions: [{ kind: "key", keys }] }, null, "");
  for (const chord of ["ctrl+w", "control+w", "Control+W", "cmd+q", "meta+q", "super+q", "win+q", "alt+f4", "Option+F4", "shift+delete"]) {
    assert.match(String(risk(chord)), /close, quit or delete/i, `${chord} is risky`);
  }
  for (const chord of ["ctrl+c", "cmd+v", "alt+tab", "control+shift+t"]) {
    assert.equal(risk(chord), null, `${chord} is ordinary`);
  }
  const tree = [
    "[1/1] Window \"Mail\"",
    "  [1/2] Button \"Send\" @(100,20) [invoke]",
    "  [1/3] Button \"Delete\" @(200,20) [invoke]",
    "  [1/4] Button \"Cancel\" @(300,20) [invoke]",
  ].join("\n");
  assert.match(String(computerRisk({ actions: [{ kind: "invoke", element_id: "1/2" }] }, null, tree)), /may send, delete, pay or submit/i);
  assert.match(String(computerRisk({ actions: [{ kind: "click", element_id: "1/3" }] }, null, tree)), /may send, delete, pay or submit/i);
  assert.equal(computerRisk({ actions: [{ kind: "invoke", element_id: "1/4" }] }, null, tree), null);
  assert.match(String(computerRisk({ actions: [{ kind: "invoke", element_id: "1/2" }] }, null, tree)), /Send/);

  const fake = fakeHelper({
    ok: true, desktop: "Fake", width: 100, height: 80,
    tree: "[1/1] Window \"Mail\"\n  [1/2] Button \"Send\" @(100,20) [invoke]",
  });
  return (async () => {
    try {
      await runComputerBatch({ actions: [{ kind: "tree" }] }, { helperPath: fake.helper, scope: "session-risk" });
      assert.match(String(computerBatchRisk({ actions: [{ kind: "invoke", element_id: "1/2" }] }, "session-risk")), /Send/);
      assert.equal(computerBatchRisk({ actions: [{ kind: "invoke", element_id: "1/2" }] }, "other-session"), null, "another conversation's tree is not used");
    } finally {
      closeComputerHelper();
      fs.rmSync(path.dirname(fake.helper), { recursive: true, force: true });
    }
  })();
});

test("W10: typing without an element checks the focused control and refuses a password field", () => {
  const helper = read("src/computer-helper.mjs");
  assert.match(helper, /op: "focused_sensitive"/, "the helper asks the worker about the focused control before typing");
  assert.match(helper, /focus\.password === true/, "a password field stops the batch");
  assert.match(helper, /refused: the focused control is a password field/, "the refusal names the password field");
  assert.match(helper, /could not verify the focused control before typing or pressing a key/, "a failed check refuses conservatively");
  assert.match(helper, /isDesktopUnlocked\(\)/, "UIA actions check the desktop is unlocked");
  const invokeGuard = helper.slice(helper.indexOf('} else if (kind === "invoke")'), helper.indexOf('} else if (kind === "set_value")'));
  const setValueGuard = helper.slice(helper.indexOf('} else if (kind === "set_value")'), helper.indexOf("} else {", helper.indexOf('} else if (kind === "set_value")')));
  assert.match(invokeGuard, /isDesktopUnlocked\(\)/, "invoke checks the lock state");
  assert.match(setValueGuard, /isDesktopUnlocked\(\)/, "set_value checks the lock state");

  const cs = read("src/computer-uia.cs");
  assert.match(cs, /if \(op == "focused_sensitive"\)/, "the worker answers the focused-control query");
  assert.match(cs, /AutomationElement\.FocusedElement/, "it reads the live focused element");
  assert.match(cs, /focused\.Current\.IsPassword/, "it reports whether the focus is a password field");
});
