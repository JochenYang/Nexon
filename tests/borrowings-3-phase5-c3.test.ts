import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SessionController } from "../src/controller.js";
import {
  LEDGER_REVIEW_LOG,
  LedgerError,
  MemoryLedgerStore,
  memoryLedgerPromptText,
  reviewLedgerEntry,
  type LedgerReviewer,
} from "../src/memory-ledger.js";
import { MemoryStore } from "../src/memory.js";
import type { Provider } from "../src/provider.js";
import { RUNTIME_PROMPT } from "../src/prompt.js";
import { SessionStore, loadSettings, saveSettings, trustFolder } from "../src/session.js";
import { startServer } from "../src/server.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";
import { PANEL_STRINGS } from "../desktop/renderer/src/panels/strings.js";
import { SETTINGS_STRINGS } from "../desktop/renderer/src/settings/strings.js";

function temp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows may hold a handle */ }
  }
}

function trustedStore(): { home: string; cwd: string; store: MemoryLedgerStore; dir: string } {
  const home = temp("nexon-c3-home-");
  const cwd = temp("nexon-c3-cwd-");
  trustFolder(cwd, home);
  const dir = temp("nexon-c3-root-");
  return { home, cwd, store: new MemoryLedgerStore({ home, cwd }), dir };
}

function usage(): ModelReply["usage"] {
  return { promptTokens: 10, completionTokens: 10, cachedPromptTokens: 0 };
}

/** A turn plus extraction provider; never called for ledger review (review_mode stays off). */
class TurnProvider implements Provider {
  calls = 0;
  constructor(private extraction: () => ModelReply) {}
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    this.calls += 1;
    const text = messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    if (text.startsWith("You are deciding what to keep")) return this.extraction();
    return { content: "好。", toolCalls: [], usage: usage() };
  }
}

async function waitFor(check: () => boolean, label: string, ms = 8_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("C3 ledger: rows only change status and history survives a restart", async () => {
  const { home, cwd, store, dir } = trustedStore();
  try {
    const row = await store.append({
      operationId: "op-1",
      kind: "constraint",
      name: "use-pnpm",
      description: "package manager",
      body: "Use pnpm in this repository.",
      source: { sessionId: "s1", messageIndex: 2, excerpt: "please use pnpm" },
    });
    assert.equal(row.status, "active");
    assert.equal(row.kind, "constraint");
    assert.equal(row.source.sessionId, "s1");
    assert.equal(row.source.messageIndex, 2);

    const completed = store.transition(row.id, "completed", "work finished", { operationId: "close-1" });
    assert.equal(completed.id, row.id);
    assert.equal(completed.status, "completed");
    assert.equal(completed.closeReason, "work finished");

    const supersededRow = await store.append({
      operationId: "op-2",
      kind: "correction",
      name: "branch-name",
      body: "Use feat/desktop-shell.",
    });
    const superseded = store.transition(supersededRow.id, "superseded", "replaced by newer rule");
    assert.equal(superseded.status, "superseded");

    // History keeps the row rather than deleting it.
    const rows = store.list();
    assert.equal(rows.length, 2, "no row was removed");
    assert.equal(rows.find((r) => r.id === row.id)?.status, "completed");
    assert.equal(rows.find((r) => r.id === row.id)?.closeReason, "work finished");
    assert.equal(rows.find((r) => r.id === supersededRow.id)?.status, "superseded");
    assert.equal(rows.find((r) => r.id === supersededRow.id)?.closeReason, "replaced by newer rule");
    const lines = fs.readFileSync(store.file, "utf8").trim().split("\n");
    assert.equal(lines.length, 4, "two appends and two status events stay in the log");

    // A fresh instance after a restart reads the closed rows and reasons back.
    const reopened = new MemoryLedgerStore({ home, cwd });
    assert.deepEqual(reopened.list().map((r) => [r.id, r.status, r.closeReason]), [
      [row.id, "completed", "work finished"],
      [supersededRow.id, "superseded", "replaced by newer rule"],
    ]);
    assert.equal(reopened.active().length, 0);
    assert.throws(
      () => reopened.transition("missing", "completed", "x"),
      (err: unknown) => err instanceof LedgerError && err.status === 404,
    );
    assert.throws(
      () => reopened.transition(row.id, "completed", ""),
      (err: unknown) => err instanceof LedgerError && /close reason/.test(err.message),
    );
  } finally {
    cleanup(home, cwd, dir);
  }
});

test("C3 ledger: repeated write with the same operation id is idempotent", async () => {
  const { home, cwd, store, dir } = trustedStore();
  try {
    const first = await store.append({
      operationId: "same-op",
      kind: "open-question",
      name: "which-db",
      body: "Decide whether to use SQLite or Postgres.",
      source: { sessionId: "s1", messageIndex: 1, excerpt: "which db?" },
    });
    const second = await store.append({
      operationId: "same-op",
      kind: "open-question",
      name: "which-db",
      body: "A retried write with different text must still be the same row.",
    });
    assert.equal(second.id, first.id);
    assert.equal(second.body, first.body);
    assert.equal(store.list().length, 1);
    assert.equal(fs.readFileSync(store.file, "utf8").trim().split("\n").length, 1);
  } finally {
    cleanup(home, cwd, dir);
  }
});

test("C3 ledger: review rejection does not store the row; timeout passes with a log line", async () => {
  const { home, cwd, store, dir } = trustedStore();
  try {
    const deny: LedgerReviewer = async () => ({ verdict: "deny", reason: "looks like a secret" });
    await assert.rejects(
      () => store.append({
        operationId: "rejected-op",
        kind: "correction",
        name: "blocked",
        body: "This entry must not be stored.",
      }, { reviewer: deny }),
      (err: unknown) => err instanceof LedgerError && err.status === 422 && /rejected by review/.test(err.message),
    );
    assert.equal(store.list().length, 0, "a rejected row is not stored");
    assert.equal(fs.existsSync(store.file), false);

    // A reviewer that hangs: the store's timeout passes the write and records a timeout log line.
    const hanging: LedgerReviewer = () => new Promise(() => undefined);
    const accepted = await store.append({
      operationId: "timeout-op",
      kind: "context-gap",
      name: "missing-context",
      body: "Needs a read of the deploy script.",
    }, { reviewer: hanging, reviewTimeoutMs: 30 });
    assert.equal(accepted.status, "active");
    assert.equal(store.list().length, 1);
    const log = fs.readFileSync(path.join(store.dir, LEDGER_REVIEW_LOG), "utf8");
    assert.match(log, /verdict=timeout/);
    assert.match(log, /decision=pass/);
    assert.ok(log.includes("timeout-op"));

    // The helper over the existing review path treats a slow reviewer as a timeout too.
    const slow: Provider = {
      async chat(): Promise<ModelReply> {
        return new Promise((resolve) => setTimeout(() => resolve({ content: "APPROVE", toolCalls: [], usage: usage() }), 500));
      },
    };
    const outcome = await reviewLedgerEntry(slow, {} as Config, {
      kind: "correction", name: "slow", description: "", body: "slow review",
    }, { timeoutMs: 30 });
    assert.equal(outcome.verdict, "timeout");
  } finally {
    cleanup(home, cwd, dir);
  }
});

test("C3 ledger: ledger prompt carries only active rows and the setting gates it", async () => {
  const { home, cwd, store, dir } = trustedStore();
  try {
    const active = await store.append({
      operationId: "active-op",
      kind: "constraint",
      name: "release-rule",
      description: "How releases are cut",
      body: "Run the release script before tagging.",
    });
    const closed = await store.append({
      operationId: "closed-op",
      kind: "correction",
      name: "old-rule",
      body: "OLD-ONLY-MARKER",
    });
    store.transition(closed.id, "completed", "done");
    assert.equal(store.active().length, 1);

    saveSettings({ working_ledger: true }, home);
    const promptOn = RUNTIME_PROMPT(path.join(cwd, "s", "transcript.json"), { home, cwd });
    assert.match(promptOn, /release-rule/);
    assert.match(promptOn, /Run the release script before tagging/);
    assert.ok(!promptOn.includes("OLD-ONLY-MARKER"), "closed rows are not replayed");
    assert.match(memoryLedgerPromptText({ home, cwd }), /release-rule/);

    saveSettings({ working_ledger: null }, home);
    const promptOff = RUNTIME_PROMPT(path.join(cwd, "s", "transcript.json"), { home, cwd });
    assert.ok(!promptOff.includes("release-rule"), "off keeps ledger out of the prompt");
    assert.equal(memoryLedgerPromptText({ home, cwd }), "");
    assert.equal(active.status, "active");
  } finally {
    cleanup(home, cwd, dir);
  }
});

test("C3 ledger: controller extraction writes ledger rows and supersedes by name", async () => {
  const dir = temp("nexon-c3-extract-");
  const home = path.join(dir, "home");
  const cwd = path.join(dir, "work");
  fs.mkdirSync(cwd, { recursive: true });
  trustFolder(cwd, home);
  saveSettings({ working_ledger: true }, home);
  const ledger = new MemoryLedgerStore({ home, cwd });
  const memory = new MemoryStore({ home, cwd });
  let extraction = 0;
  const provider = new TurnProvider(() => {
    extraction += 1;
    return {
      content: JSON.stringify({
        save: [{
          name: "used-pnpm",
          description: "package manager choice",
          type: "feedback",
          kind: "constraint",
          body: extraction === 1 ? "Use pnpm, not npm." : "Use pnpm for every install.",
        }],
        remove: [],
      }),
      toolCalls: [],
      usage: usage(),
    };
  });
  const sessions = new SessionStore(home);
  const record = sessions.create(cwd);
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store: sessions, provider });
  const idle = () => new Promise<void>((resolve) => {
    const off = controller.subscribe((event) => { if (event.type === "idle") { off(); resolve(); } });
  });
  try {
    const firstDone = idle();
    assert.equal(controller.send("记住：这个项目用 pnpm").result, "sent");
    await firstDone;
    await waitFor(() => ledger.active().some((row) => row.name === "used-pnpm"), "first ledger row");
    const first = ledger.active().find((row) => row.name === "used-pnpm")!;
    assert.equal(first.kind, "constraint");
    assert.equal(first.source.sessionId, record.id);
    assert.equal(typeof first.source.messageIndex, "number");
    assert.match(first.source.excerpt, /pnpm/);
    assert.equal(memory.list().length, 0, "no memory file was written in ledger mode");

    const secondDone = idle();
    assert.equal(controller.send("以后安装都用 pnpm").result, "sent");
    await secondDone;
    await waitFor(() => ledger.list().length === 2 && ledger.active().some((row) => row.name === "used-pnpm" && row.id !== first.id), "superseding row");
    const rows = ledger.list();
    assert.equal(rows.length, 2, "the earlier row is kept");
    assert.equal(rows.find((row) => row.id === first.id)?.status, "superseded");
    assert.match(rows.find((row) => row.id === first.id)?.closeReason ?? "", /superseded by/);
    assert.equal(rows.filter((row) => row.status === "active").length, 1);
    assert.equal(memory.list().length, 0);
  } finally {
    controller.close();
    cleanup(dir);
  }
});

interface ServerLike {
  home: string;
  cwd: string;
  origin: string;
  headers: Record<string, string>;
  close: () => void;
}

async function ledgerServer(): Promise<ServerLike> {
  const home = temp("nexon-c3-http-home-");
  const cwd = temp("nexon-c3-http-cwd-");
  const running = await startServer({ store: new SessionStore(home), cwd, mcp: false });
  const url = new URL(running.url);
  return {
    home,
    cwd,
    origin: url.origin,
    headers: { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" },
    close: () => {
      running.hub.close();
      running.http.close();
    },
  };
}

test("C3 settings: working_ledger is default off, validated and reported", async () => {
  const home = temp("nexon-c3-settings-home-");
  try {
    assert.equal(loadSettings(home).working_ledger, undefined);
    const server = await ledgerServer();
    try {
      const call = async (method: string, route: string, body?: unknown) => {
        const res = await fetch(`${server.origin}${route}`, {
          method,
          headers: server.headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { status: res.status, body: await res.json() as Record<string, unknown> };
      };
      const initial = await call("GET", "/api/settings");
      const initialValues = initial.body.values as Record<string, unknown>;
      assert.equal(initialValues.working_ledger, false, "default off");

      for (const bad of ["yes", 1, {}]) {
        const res = await call("POST", "/api/settings", { key: "working_ledger", value: bad });
        assert.equal(res.status, 400, `working_ledger=${JSON.stringify(bad)} is refused`);
      }
      const on = await call("POST", "/api/settings", { key: "working_ledger", value: true });
      assert.equal((on.body.values as Record<string, unknown>).working_ledger, true);
      const off = await call("POST", "/api/settings", { key: "working_ledger", value: false });
      assert.equal((off.body.values as Record<string, unknown>).working_ledger, false);
      const cleared = await call("POST", "/api/settings", { key: "working_ledger", value: null });
      assert.equal((cleared.body.values as Record<string, unknown>).working_ledger, false);
    } finally {
      server.close();
      cleanup(server.home, server.cwd);
    }
  } finally {
    cleanup(home);
  }
});

test("C3 memory API: off keeps delete; on writes ledger and closes instead of deleting", async () => {
  const server = await ledgerServer();
  try {
    trustFolder(server.cwd, server.home);
    const call = async (method: string, route: string, body?: unknown, headers = server.headers) => {
      const res = await fetch(`${server.origin}${route}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    };

    // Default off: memory files behave exactly as before (write creates a file, delete removes it).
    const offSave = await call("POST", "/api/memory", { name: "plain-note", description: "d", type: "user", body: "b" });
    assert.equal(offSave.status, 200);
    const memoryDir = path.join(server.home, "memory", "projects");
    const filesBefore = fs.existsSync(memoryDir) ? fs.readdirSync(memoryDir) : [];
    assert.ok(filesBefore.length > 0);
    const offDelete = await call("DELETE", "/api/memory/plain-note");
    assert.equal(offDelete.status, 200);
    const afterOff = await call("GET", "/api/memory");
    assert.deepEqual((afterOff.body.entries as unknown[]).length, 0);
    assert.equal((await call("GET", "/api/memory/ledger")).body.rows instanceof Array, true);
    assert.deepEqual((await call("GET", "/api/memory/ledger")).body.rows, [], "nothing entered the ledger while off");

    // On: POST goes to the ledger, DELETE closes the row instead of erasing it.
    await call("POST", "/api/settings", { key: "working_ledger", value: true });
    const onSave = await call("POST", "/api/memory", {
      name: "ledger-note", description: "tracked", type: "project", kind: "constraint", body: "Keep this rule.", operationId: "api-op-1",
    });
    assert.equal(onSave.status, 200);
    const onLedger = await call("GET", "/api/memory/ledger");
    assert.equal((onLedger.body.rows as unknown[]).length, 1);
    const row = (onLedger.body.rows as Array<Record<string, unknown>>)[0];
    assert.equal(row.status, "active");
    assert.equal(row.kind, "constraint");
    const afterOnSave = await call("GET", "/api/memory");
    assert.deepEqual((afterOnSave.body.entries as unknown[]).length, 0, "no memory file was written");

    const ledgerDelete = await call("DELETE", "/api/memory/ledger-note?reason=finished", { status: "completed" });
    assert.equal(ledgerDelete.status, 200);
    const afterDelete = await call("GET", "/api/memory/ledger");
    const rowsAfter = afterDelete.body.rows as Array<Record<string, unknown>>;
    assert.equal(rowsAfter.length, 1, "the row is kept after delete");
    assert.equal(rowsAfter[0].status, "completed");
    assert.equal(rowsAfter[0].closeReason, "finished");

    // Status route supersedes a row and records the reason; unauthenticated access is still refused.
    const second = await call("POST", "/api/memory", {
      name: "second-note", description: "", type: "user", body: "Second rule.", operationId: "api-op-2",
    });
    assert.equal(second.status, 200);
    const allRows = (await call("GET", "/api/memory/ledger")).body.rows as Array<Record<string, unknown>>;
    const secondRow = allRows.find((entry) => entry.name === "second-note")!;
    const closed = await call("POST", "/api/memory/ledger/status", {
      id: secondRow.id, status: "superseded", reason: "replaced by policy",
    });
    assert.equal(closed.status, 200);
    assert.equal((closed.body.row as Record<string, unknown>).closeReason, "replaced by policy");
    const missingReason = await call("POST", "/api/memory/ledger/status", {
      id: secondRow.id, status: "completed", reason: "",
    });
    assert.equal(missingReason.status, 400);
    const denied = await fetch(`${server.origin}/api/memory/ledger`);
    assert.equal(denied.status, 403);
  } finally {
    server.close();
    cleanup(server.home, server.cwd);
  }
});

test("C3 UI strings: ledger labels and close reason placeholders exist in all six locales", () => {
  const settingsKeys = [
    "workingLedger", "workingLedgerHint", "cardLedger", "ledgerEmpty",
    "ledgerActive", "ledgerSuperseded", "ledgerCompleted",
    "ledgerKindCorrection", "ledgerKindConstraint", "ledgerKindOpenQuestion", "ledgerKindContextGap",
    "ledgerClose", "ledgerSupersede", "ledgerReason", "ledgerReasonPlaceholder", "ledgerClosedReason",
  ] as const;
  for (const locale of ["en", "zh-CN", "ja", "ko", "fr", "es"] as const) {
    for (const key of settingsKeys) {
      const value = SETTINGS_STRINGS[locale][key];
      assert.ok(typeof value === "string" && value.trim().length > 0, `${locale}.${key} is present`);
    }
    assert.ok(SETTINGS_STRINGS[locale].ledgerClosedReason.includes("{reason}"), `${locale} keeps the {reason} placeholder`);
    assert.ok(PANEL_STRINGS[locale].contextLedgerActive.trim().length > 0, `${locale}.contextLedgerActive is present`);
  }
});
