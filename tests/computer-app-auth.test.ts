import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { Agent, type GateContext, type ToolGate } from "../src/agent.js";
import { closeComputerHelper, computerBatchRetargets, probeComputerTarget, runComputerBatch } from "../src/computer.js";
import { appIdentityKey } from "../src/computer-helper.mjs";
import { SessionController, type UiEvent } from "../src/controller.js";
import type { Provider } from "../src/provider.js";
import { SessionStore, saveSettings, trustFolder } from "../src/session.js";
import type { ModelReply } from "../src/types.js";
import { startServer } from "../src/server.js";
import { reduceEvent, type Item } from "../desktop/renderer/src/lib/thread-items.js";

after(() => closeComputerHelper());

const KEY_A = "a".repeat(32);
const KEY_B = "b".repeat(32);
const usage = { promptTokens: 8, completionTokens: 4, cachedPromptTokens: 0 };

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** A helper that answers target probes from a JSON file and checks expectedAppKey against it. */
function fakeHelper(dir: string, identityFile: string): { helper: string; log: string } {
  const helper = path.join(dir, "helper.mjs");
  const log = path.join(dir, "requests.jsonl");
  fs.writeFileSync(helper, `
    import fs from "node:fs";
    const identityFile = ${JSON.stringify(identityFile)};
    const log = ${JSON.stringify(log)};
    const identity = () => {
      try { return JSON.parse(fs.readFileSync(identityFile, "utf8")); } catch { return null; }
    };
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
        fs.appendFileSync(log, line + "\\n");
        let req = {};
        try { req = JSON.parse(line); } catch {}
        if (req.target === true) {
          const current = identity();
          process.stdout.write(JSON.stringify(current
            ? { ok: true, target: current }
            : { ok: false, error: "no visible application window is available to target" }) + "\\n");
          continue;
        }
        const current = identity();
        if (typeof req.expectedAppKey === "string" && (!current || current.key !== req.expectedAppKey)) {
          process.stdout.write(JSON.stringify({
            ok: false,
            error: "the target application changed since it was approved; the batch was not run",
            ran: [],
          }) + "\\n");
          continue;
        }
        process.stdout.write(JSON.stringify({
          ok: true, desktop: "this desktop", width: 640, height: 360, windows: 1, png: "",
        }) + "\\n");
      }
    });
    process.stdin.on("end", () => process.exit(0));
  `, "utf8");
  return { helper, log };
}

function readRequests(log: string): Array<Record<string, unknown>> {
  try {
    return fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

function identity(key: string, startedAt = 1_700_000_000_000) {
  return { title: "Browser", pid: 4242, exePath: "C:\\Apps\\browser.exe", startedAt, key };
}

test("a batch that can switch app is recognized: launch, activate and tree with a window", () => {
  assert.equal(computerBatchRetargets({ actions: [{ kind: "wait", ms: 1 }] }), false);
  assert.equal(computerBatchRetargets({ actions: [{ kind: "tree" }] }), false);
  assert.equal(computerBatchRetargets({ actions: [{ kind: "tree", window: "   " }] }), false);
  assert.equal(computerBatchRetargets({ actions: [{ kind: "launch", path: "C:\\Apps\\browser.exe" }] }), true);
  assert.equal(computerBatchRetargets({ actions: [{ kind: "activate", window: "Other" }] }), true);
  assert.equal(computerBatchRetargets({ actions: [{ kind: "tree", window: "Other" }] }), true);
});

test("helper app key follows path and start time: same path, new start time is a new app", () => {
  const first = appIdentityKey("C:\\Apps\\Browser.EXE", 1000);
  assert.match(first, /^[a-f0-9]{32}$/);
  assert.equal(appIdentityKey("c:\\apps\\browser.exe", 1000), first, "the path is case-insensitive");
  assert.notEqual(appIdentityKey("C:\\Apps\\browser.exe", 1001), first, "a relaunched process has a new key");
  assert.notEqual(appIdentityKey("C:\\Apps\\other.exe", 1000), first);
});

test("target probe: reads identity and batches fail closed when the target app changed", async () => {
  const dir = tmp("nexon-app-auth-");
  try {
    const identityFile = path.join(dir, "identity.json");
    fs.writeFileSync(identityFile, JSON.stringify(identity(KEY_A)), "utf8");
    const { helper, log } = fakeHelper(dir, identityFile);

    const probed = await probeComputerTarget({ helperPath: helper });
    assert.equal(probed.ok, true);
    if (probed.ok) {
      assert.deepEqual(probed.target, identity(KEY_A));
    }

    const changed = await runComputerBatch(
      { actions: [{ kind: "click", x: 500, y: 300 }] },
      { helperPath: helper, expectedAppKey: KEY_B },
    );
    assert.equal(changed.ok, false);
    assert.match(changed.text, /target application changed since it was approved/);

    const accepted = await runComputerBatch(
      { actions: [{ kind: "click", x: 500, y: 300 }] },
      { helperPath: helper, expectedAppKey: KEY_A },
    );
    assert.equal(accepted.ok, true, accepted.text);

    const requests = readRequests(log);
    assert.deepEqual(requests[0], { target: true });
    assert.equal(requests[1]?.expectedAppKey, KEY_B);
    assert.equal(requests[2]?.expectedAppKey, KEY_A);

    fs.writeFileSync(identityFile, JSON.stringify({ title: "Browser", pid: 1, exePath: "", startedAt: 1, key: KEY_A }), "utf8");
    const malformed = await probeComputerTarget({ helperPath: helper });
    assert.equal(malformed.ok, false);
    if (!malformed.ok) assert.match(malformed.text, /unusable target identity/);
  } finally {
    closeComputerHelper();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

function scriptedAgent(options: {
  calls: Array<Record<string, unknown>>;
  helper: string;
  beforeCall?: (index: number) => void;
}): { agent: Agent; gateContexts: Array<{ command: string; context?: GateContext }>; run: () => Promise<void>; cleanup: () => void } {
  const home = tmp("nexon-app-auth-home-");
  const cwd = tmp("nexon-app-auth-cwd-");
  trustFolder(cwd, home);
  let next = 0;
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      if (next >= options.calls.length) return { content: "done", toolCalls: [], usage };
      const index = next;
      next += 1;
      options.beforeCall?.(index);
      return {
        content: null,
        toolCalls: [{ id: `call-${index}`, name: "computer", arguments: options.calls[index] }],
        usage,
      };
    },
  };
  const gateContexts: Array<{ command: string; context?: GateContext }> = [];
  const agent = new Agent({
    sessionDir: path.join(cwd, "session"),
    task: "drive the desktop",
    provider,
    home,
    permissionMode: () => "confirm",
    computerHelperPath: options.helper,
    configOverride: { workdir: cwd, stallThreshold: 0 },
  });
  const gate: ToolGate = async (command, _tool, context) => {
    gateContexts.push({ command, context });
    if (context?.allowScope) context.allowScope();
    return "allow";
  };
  agent.setGate(gate);
  return {
    agent,
    gateContexts,
    run: async () => { await agent.run(); },
    cleanup: () => {
      agent.dispose();
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}

test("session grant: a second low-risk batch skips the card, a risky batch still asks", async () => {
  const dir = tmp("nexon-app-auth-run-");
  try {
    const identityFile = path.join(dir, "identity.json");
    fs.writeFileSync(identityFile, JSON.stringify(identity(KEY_A)), "utf8");
    const { helper, log } = fakeHelper(dir, identityFile);
    const low = { actions: [{ kind: "click", x: 500, y: 300 }], rationale: "open the tab" };
    const risky = { actions: [{ kind: "key", keys: "alt+f4" }], rationale: "close the window" };
    const retarget = { actions: [{ kind: "activate", window: "Other" }], rationale: "switch apps" };
    const treeRetarget = { actions: [{ kind: "tree", window: "Other" }], rationale: "read another app" };
    const scripted = scriptedAgent({ calls: [low, low, risky, retarget, treeRetarget], helper });
    try {
      await scripted.run();

      assert.equal(scripted.gateContexts.length, 5, "every batch goes through the gate; the granted one carries sessionGranted");
      const first = scripted.gateContexts[0]!.context;
      assert.equal(first?.app?.name, "browser.exe");
      assert.equal(first?.app?.path, "C:\\Apps\\browser.exe");
      assert.equal(typeof first?.allowScope, "function");
      assert.equal(first?.sessionGranted, undefined);
      const passed = scripted.agent.computerGrants();
      assert.deepEqual(passed.map((row) => [row.key, row.name, row.path]), [[KEY_A, "browser.exe", "C:\\Apps\\browser.exe"]]);
      const grantedContext = scripted.gateContexts[1]!.context;
      assert.equal(grantedContext?.sessionGranted, true, "the second low-risk batch carries the session grant for the gate");
      assert.equal(grantedContext?.allowScope, undefined, "an existing grant offers no second grant");
      assert.equal(scripted.agent.clearComputerGrants(KEY_A), 1);
      assert.equal(scripted.agent.computerGrants().length, 0);

      const riskyContext = scripted.gateContexts[2]!.context;
      assert.equal(riskyContext?.app?.path, "C:\\Apps\\browser.exe", "a risky card still names the app");
      assert.equal(riskyContext?.allowScope, undefined, "a risky batch never offers a session grant");
      assert.equal(riskyContext?.sessionGranted, undefined);
      const retargetContext = scripted.gateContexts[3]!.context;
      assert.equal(retargetContext?.app?.path, "C:\\Apps\\browser.exe");
      assert.equal(retargetContext?.allowScope, undefined, "a batch that switches apps never offers a session grant");
      assert.equal(retargetContext?.sessionGranted, undefined);
      const treeRetargetContext = scripted.gateContexts[4]!.context;
      assert.equal(treeRetargetContext?.app?.path, "C:\\Apps\\browser.exe");
      assert.equal(treeRetargetContext?.allowScope, undefined, "a tree naming another window never offers a session grant");
      assert.equal(treeRetargetContext?.sessionGranted, undefined, "a tree naming another window is not covered by the grant");

      const actionRequests = readRequests(log).filter((request) => Array.isArray(request.actions));
      assert.equal(actionRequests.length, 5);
      assert.deepEqual(actionRequests.map((request) => request.expectedAppKey), [KEY_A, KEY_A, KEY_A, KEY_A, KEY_A]);
    } finally {
      scripted.cleanup();
    }
  } finally {
    closeComputerHelper();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("session grant: a changed app identity asks again and the batch carries the new key", async () => {
  const dir = tmp("nexon-app-auth-change-");
  try {
    const identityFile = path.join(dir, "identity.json");
    fs.writeFileSync(identityFile, JSON.stringify(identity(KEY_A)), "utf8");
    const { helper, log } = fakeHelper(dir, identityFile);
    const low = { actions: [{ kind: "click", x: 500, y: 300 }] };
    const scripted = scriptedAgent({
      calls: [low, low, low],
      helper,
      beforeCall: (index) => {
        // The app is relaunched between the second and third batch: same path, new start time.
        if (index === 2) fs.writeFileSync(identityFile, JSON.stringify(identity(KEY_B, 1_700_000_000_500)), "utf8");
      },
    });
    try {
      await scripted.run();
      assert.equal(scripted.gateContexts.length, 3, "each batch reaches the gate; only the granted one carries sessionGranted");
      assert.equal(scripted.gateContexts[0]!.context?.app?.name, "browser.exe");
      assert.equal(scripted.gateContexts[0]!.context?.sessionGranted, undefined);
      assert.equal(scripted.gateContexts[1]!.context?.app?.name, "browser.exe");
      assert.equal(scripted.gateContexts[1]!.context?.sessionGranted, true);
      assert.equal(scripted.gateContexts[2]!.context?.app?.name, "browser.exe");
      assert.equal(scripted.gateContexts[2]!.context?.sessionGranted, undefined, "the relaunched app is not covered by the old grant");
      assert.deepEqual(scripted.agent.computerGrants().map((row) => [row.key, row.name]), [[KEY_B, "browser.exe"]], "the old instance's grant was dropped");
      const actionRequests = readRequests(log).filter((request) => Array.isArray(request.actions));
      assert.deepEqual(actionRequests.map((request) => request.expectedAppKey), [KEY_A, KEY_A, KEY_B]);
      // Ending the session drops its remaining grants too.
      scripted.agent.dispose();
      assert.equal(scripted.agent.computerGrants().length, 0);
    } finally {
      scripted.cleanup();
    }
  } finally {
    closeComputerHelper();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("approval items: the card keeps the app and the session-scope offer", () => {
  const items = [
    { type: "approval_request", id: "a1", command: "computer", app: { name: "browser.exe", path: "C:\\Apps\\browser.exe" }, session_scope: true },
    { type: "approval_request", id: "a2", command: "computer", app: { name: "browser.exe", path: "C:\\Apps\\browser.exe" } },
  ].reduce((rows, event) => reduceEvent(rows as Item[], event), [] as Item[]);
  const approvals = items.filter((item) => item.kind === "approval");
  assert.equal(approvals.length, 2);
  assert.deepEqual(approvals[0]!.kind === "approval" ? approvals[0]!.app : null, { name: "browser.exe", path: "C:\\Apps\\browser.exe" });
  assert.equal(approvals[0]!.kind === "approval" ? approvals[0]!.sessionScope : undefined, true);
  assert.equal(approvals[1]!.kind === "approval" ? approvals[1]!.sessionScope : undefined, undefined);
});

test("server: grants list and clear endpoints validate and clear through the hub", async () => {
  const dir = tmp("nexon-app-auth-api-");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const home = path.join(dir, "home");
  const provider: Provider = { async chat() { return { content: "", toolCalls: [], usage }; } };
  const running = await startServer({
    store: new SessionStore(home),
    provider,
    mcp: false,
    configOverride: { workdir: work, stallThreshold: 0 },
  });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  let grants = [{ key: KEY_A, name: "browser.exe", path: "C:\\Apps\\browser.exe", startedAt: 1 }];
  const calls: Array<string | undefined> = [];
  const fake = {
    close: () => undefined,
    computerGrants: () => grants,
    clearComputerGrants: (key?: string) => {
      calls.push(key);
      const before = grants.length;
      grants = key ? grants.filter((row) => row.key !== key) : [];
      return before - grants.length;
    },
  };
  (running.hub as unknown as { controllers: Map<string, unknown> }).controllers.set("session-1", fake);
  try {
    const list = await fetch(`${url.origin}/api/computer/grants`, { headers });
    assert.equal(list.status, 200);
    const listed = await list.json() as { grants: Array<Record<string, unknown>> };
    assert.deepEqual(listed.grants.map((row) => [row.session_id, row.key, row.name, row.path]), [
      ["session-1", KEY_A, "browser.exe", "C:\\Apps\\browser.exe"],
    ]);

    const bad = await fetch(`${url.origin}/api/computer/grants/clear`, {
      method: "POST", headers, body: JSON.stringify({ session_id: "session-1", key: "nope" }),
    });
    assert.equal(bad.status, 400);

    const cleared = await fetch(`${url.origin}/api/computer/grants/clear`, {
      method: "POST", headers, body: JSON.stringify({ session_id: "session-1", key: KEY_A }),
    });
    assert.equal(cleared.status, 200);
    const clearedBody = await cleared.json() as { ok: boolean; removed: number; grants: unknown[] };
    assert.deepEqual([clearedBody.ok, clearedBody.removed, clearedBody.grants.length], [true, 1, 0]);

    const all = await fetch(`${url.origin}/api/computer/grants/clear`, {
      method: "POST", headers, body: JSON.stringify({ session_id: "session-1" }),
    });
    assert.equal(all.status, 200);
    assert.deepEqual(calls, [KEY_A, undefined]);
  } finally {
    running.hub.close();
    running.http.closeAllConnections?.();
    running.http.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("controller gate: app and session scope reach the card; allow-scope records, allow-once does not", async () => {
  const dir = tmp("nexon-app-auth-gate-");
  const home = path.join(dir, "home");
  const cwd = path.join(dir, "work");
  fs.mkdirSync(cwd, { recursive: true });
  const store = new SessionStore(home);
  trustFolder(cwd, home);
  const record = store.create(cwd);
  store.patch(record.id, { mode: "confirm" });
  const provider: Provider = { async chat() { return { content: "", toolCalls: [], usage }; } };
  const controller = new SessionController({ id: record.id, cwd, store, provider });
  const events: UiEvent[] = [];
  controller.subscribe((event) => {
    events.push(event);
    if (event.type === "approval_request") {
      const count = events.filter((row) => row.type === "approval_request").length;
      controller.approve(String(event.id), count === 1 ? "allow-scope" : true);
    }
  });
  try {
    type Gate = (command: string, tool?: { name: string; args: unknown }, context?: GateContext) => Promise<string | { deny: string }>;
    const gate = (controller as unknown as { gate: Gate }).gate.bind(controller);
    const args = { actions: [{ kind: "click", x: 500, y: 300 }] };
    const app = { name: "browser.exe", path: "C:\\Apps\\browser.exe", key: KEY_A };
    let scopes = 0;
    const first = await gate("computer", { name: "computer", args }, { app, allowScope: () => { scopes += 1; } });
    assert.equal(first, "allow");
    assert.equal(scopes, 1, "allow-scope ran the session grant callback once");
    const firstCard = events.find((event) => event.type === "approval_request")!;
    assert.deepEqual(firstCard.app, { name: "browser.exe", path: "C:\\Apps\\browser.exe" });
    assert.equal(firstCard.session_scope, true);

    // The same batch again is not reused from the approval ledger: computer batches always ask
    // unless the session grant applies above the gate. This call has no allowScope and gets the
    // session_scope flag off the card.
    const second = await gate("computer", { name: "computer", args }, { app, allowScope: () => { scopes += 1; } });
    assert.equal(second, "allow");
    const cards = events.filter((event) => event.type === "approval_request");
    assert.equal(cards.length, 2, "the second batch asked again");
    assert.equal(scopes, 1, "allow-once did not record the session grant");
    assert.equal(cards[1]!.session_scope, true);

    const third = await gate("computer", { name: "computer", args: { actions: [{ kind: "key", keys: "alt+f4" }] } }, { app });
    assert.equal(third, "allow");
    const riskyCard = events.filter((event) => event.type === "approval_request")[2]!;
    assert.deepEqual(riskyCard.app, { name: "browser.exe", path: "C:\\Apps\\browser.exe" });
    assert.equal(riskyCard.session_scope, undefined, "risky batches do not offer the session grant");

    // A session grant answers only the ordinary confirmation question: no card is shown.
    const beforeGranted = events.filter((event) => event.type === "approval_request").length;
    const granted = await gate("computer", { name: "computer", args }, { app, sessionGranted: true });
    assert.equal(granted, "allow");
    assert.equal(events.filter((event) => event.type === "approval_request").length, beforeGranted, "a granted app asks no card");

    // An always-ask tool policy still asks and wins over the session grant.
    saveSettings({ tool_policies: { computer: "always_ask" } }, home);
    const asked = await gate("computer", { name: "computer", args }, { app, sessionGranted: true });
    assert.equal(asked, "allow");
    assert.equal(events.filter((event) => event.type === "approval_request").length, beforeGranted + 1, "always_ask still shows a card");
    saveSettings({ tool_policies: null }, home);
  } finally {
    controller.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
