import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SessionController, type UiEvent } from "../src/controller.js";
import type { Provider } from "../src/provider.js";
import { SessionStore, trustFolder } from "../src/session.js";
import {
  SkillCatalogWindow,
  type SkillCatalogEntry,
} from "../src/skill-catalog-window.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

const usage = { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0 };

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function skill(name: string, description: string, extra: Partial<SkillCatalogEntry> = {}): SkillCatalogEntry {
  return {
    name,
    description,
    path: `/skills/${name}/SKILL.md`,
    source: "nexon",
    body: `Body of ${name}`,
    tier: "always",
    ...extra,
  };
}

function writeSkill(root: string, name: string, description: string, body = "Body."): void {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`,
    "utf8",
  );
}

test("skill catalog window freezes <available_skills>, reports deviations and tracks delivery state", () => {
  const base: SkillCatalogEntry[] = [
    skill("alpha", "Alpha description"),
    skill("beta", "Beta description"),
  ];
  const win = SkillCatalogWindow.open({ skills: base, contextWindowTokens: 200_000, now: 1 }, "first_turn");
  assert.equal(win.reason(), "first_turn");
  assert.ok(win.catalogText().startsWith("<available_skills>"));
  assert.match(win.catalogText(), /alpha: Alpha description/);
  assert.match(win.catalogText(), /beta: Beta description/);
  assert.equal(win.stateSnapshot().contextWindowTokens, 200_000);

  // A changed catalog while the window is open produces deviations without rewriting the block.
  const changed: SkillCatalogEntry[] = [
    skill("alpha", "Alpha description", { body: "Changed body" }),
    skill("gamma", "Gamma description"),
  ];
  const before = JSON.stringify(win.exportState());
  const preview = win.preview({ skills: changed, contextWindowTokens: 200_000 });
  assert.equal(preview.changed, true);
  assert.deepEqual(preview.newDeviations.map((entry) => `${entry.kind}:${entry.name}`).sort(), [
    "added:gamma",
    "modified:alpha",
    "removed:beta",
  ]);
  assert.equal(JSON.stringify(win.exportState()), before, "preview is read-only");
  const frozenCatalog = win.catalogText();
  const reconcile = win.reconcile({ skills: changed, contextWindowTokens: 200_000 });
  assert.equal(reconcile.changed, true);
  assert.equal(win.catalogText(), frozenCatalog, "the frozen catalog bytes stay unchanged");
  assert.ok(!win.catalogText().includes("gamma"), "the new skill is not in the frozen block");

  const plan = win.planReminder();
  assert.ok(plan);
  assert.match(plan.text, /skill catalog reminder/);
  assert.match(plan.text, /added: gamma/);
  assert.match(plan.text, /modified: alpha/);
  assert.match(plan.text, /removed: beta/);
  const stateBeforePlan = JSON.stringify(win.exportState());
  win.planReminder();
  assert.equal(JSON.stringify(win.exportState()), stateBeforePlan, "planReminder is read-only");

  win.markAttempted(plan.ids);
  assert.deepEqual(win.reminderState().attempted.sort(), [...plan.ids].sort());
  assert.deepEqual(win.reminderState().told, []);
  win.markTold(plan.ids);
  assert.deepEqual(win.reminderState().told.sort(), [...plan.ids].sort());
  assert.deepEqual(win.reminderState().confirmed, []);
  win.markConfirmed(plan.ids);
  assert.deepEqual(win.reminderState().confirmed.sort(), [...plan.ids].sort());
  assert.equal(win.planReminder(), null, "a confirmed reminder is not repeated");

  // State round-trips across a process boundary and is JSON-serialisable.
  const exported = JSON.parse(JSON.stringify(win.exportState()));
  const restored = SkillCatalogWindow.fromState(exported);
  assert.ok(restored);
  assert.equal(restored.catalogText(), win.catalogText());
  assert.equal(restored.reason(), "first_turn");
  assert.deepEqual(restored.deviations().map((entry) => entry.id), win.deviations().map((entry) => entry.id));
  assert.deepEqual(restored.reminderState(), win.reminderState());
});

test("W17: declared routes are frozen, digested and summarised so a route edit is a modification", () => {
  const base: SkillCatalogEntry[] = [skill("alpha", "Alpha", { routes: ["alpha work"] })];
  const win = SkillCatalogWindow.open({ skills: base, contextWindowTokens: 200_000, now: 1 }, "first_turn");
  assert.match(win.catalogText(), /alpha work → alpha/);
  const exported = JSON.parse(JSON.stringify(win.exportState()));
  const restored = SkillCatalogWindow.fromState(exported);
  assert.ok(restored);
  assert.deepEqual(restored.stateSnapshot().entries[0]?.routes, ["alpha work"]);

  const summary = win.summary() as { routes?: Array<{ name: string; routes: string[] }> };
  assert.deepEqual(summary.routes, [{ name: "alpha", routes: ["alpha work"] }], "the summary carries frozen routes");

  const changed: SkillCatalogEntry[] = [skill("alpha", "Alpha", { routes: ["alpha other"] })];
  const preview = win.reconcile({ skills: changed, contextWindowTokens: 200_000 });
  assert.equal(preview.changed, true);
  assert.equal(preview.newDeviations[0]?.kind, "modified");
  assert.match(preview.newDeviations[0]?.detail ?? "", /routes/);
  assert.equal(win.catalogText(), restored.catalogText(), "the frozen catalogue keeps the old route");
});

test("skill catalog window resets for window change, upstream risk, compaction and missing state", () => {
  const base = [skill("alpha", "Alpha")];
  const win = SkillCatalogWindow.open({ skills: base, contextWindowTokens: 100_000, upstreamRisk: "risk-a" }, "first_turn");

  const windowChange = win.reconcile({ skills: base, contextWindowTokens: 200_000, upstreamRisk: "risk-a" });
  assert.equal(windowChange.resetReason, "window_changed");
  assert.equal(win.reason(), "window_changed");
  assert.equal(win.stateSnapshot().contextWindowTokens, 200_000);

  const riskChange = win.reconcile({ skills: base, contextWindowTokens: 200_000, upstreamRisk: "risk-b" });
  assert.equal(riskChange.resetReason, "upstream_risk");
  assert.equal(win.reason(), "upstream_risk");

  // Changing the provenance of an existing skill is also an upstream risk reset.
  const moved = [skill("alpha", "Alpha", { source: "project" })];
  const provenance = win.reconcile({ skills: moved, contextWindowTokens: 200_000, upstreamRisk: "risk-b" });
  assert.equal(provenance.resetReason, "upstream_risk");

  const compacted = win.reconcile({ skills: moved, contextWindowTokens: 200_000, upstreamRisk: "risk-b", reason: "compacted" });
  assert.equal(compacted.resetReason, "compacted");
  assert.equal(win.reason(), "compacted");

  const noState = SkillCatalogWindow.restore(undefined, { skills: base, contextWindowTokens: 100_000 });
  assert.equal(noState.reason(), "no_state_restart");
  const first = SkillCatalogWindow.restore(undefined, { skills: base, contextWindowTokens: 100_000, fresh: true });
  assert.equal(first.reason(), "first_turn");
  assert.equal(SkillCatalogWindow.fromState({ version: 2 }), null, "malformed state is ignored");
});

class CaptureProvider implements Provider {
  readonly seen: ChatMessage[][] = [];
  private readonly scripts: ModelReply[];
  constructor(scripts: ModelReply[]) {
    this.scripts = scripts;
  }
  async chat(messages: ChatMessage[], _tools: unknown[], _cfg: Config): Promise<ModelReply> {
    if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
    this.seen.push(structuredClone(messages));
    return this.scripts.shift() ?? { content: "done", toolCalls: [], usage };
  }
}

async function turn(controller: SessionController, text: string): Promise<UiEvent[]> {
  const events: UiEvent[] = [];
  const idle = new Promise<void>((resolve) => {
    const off = controller.subscribe((ev) => {
      events.push(ev);
      if (ev.type === "idle") { off(); resolve(); }
    });
  });
  assert.equal(controller.send(text).result, "sent");
  await idle;
  return events;
}

function systemText(messages: ChatMessage[]): string {
  const first = messages[0];
  return first?.role === "system" && typeof first.content === "string" ? first.content : "";
}

function tailText(messages: ChatMessage[]): string {
  return String(messages.at(-1)?.content ?? "");
}

test("controller: skill catalog stays frozen within a window; changes arrive as user reminders with confirmed state", async () => {
  const root = tmp("nexon-skill-window-");
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  writeSkill(path.join(home, "skills"), "alpha", "first alpha description", "A1");
  trustFolder(work, home);
  const store = new SessionStore(home);
  const record = store.create(work);
  const provider = new CaptureProvider([
    { content: "one", toolCalls: [], usage },
    { content: "two", toolCalls: [], usage },
    { content: "three", toolCalls: [], usage },
  ]);
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider });
  try {
    await turn(controller, "hello");
    assert.equal(provider.seen.length, 1);
    const firstPrompt = systemText(provider.seen[0]!);
    assert.match(firstPrompt, /<available_skills>/);
    assert.match(firstPrompt, /first alpha description/);
    const saved = store.get(record.id)?.skill_catalog_window as { reason?: string; catalog?: string } | undefined;
    assert.equal(saved?.reason, "first_turn");
    assert.match(String(saved?.catalog), /<available_skills>/);

    // Add a skill and modify an existing one between turns: the prompt catalog must not change.
    writeSkill(path.join(home, "skills"), "beta", "beta description", "B1");
    writeSkill(path.join(home, "skills"), "alpha", "second alpha description", "A2");
    await turn(controller, "next");
    assert.equal(provider.seen.length, 2);
    assert.equal(systemText(provider.seen[1]!), firstPrompt, "the frozen catalog bytes are unchanged");
    const reminder = tailText(provider.seen[1]!);
    assert.match(reminder, /skill catalog reminder/);
    assert.match(reminder, /added: beta/);
    assert.match(reminder, /modified: alpha/);
    const afterChange = store.get(record.id)?.skill_catalog_window as {
      reason?: string;
      deviations?: Array<{ kind: string; name: string }>;
      reminder?: { attempted: string[]; told: string[]; confirmed: string[] };
    };
    assert.equal(afterChange?.reason, "first_turn", "no new window was opened for a deviation");
    assert.deepEqual(
      afterChange?.deviations?.map((entry) => `${entry.kind}:${entry.name}`).sort(),
      ["added:beta", "modified:alpha"],
    );
    assert.ok((afterChange?.reminder?.attempted.length ?? 0) >= 2);
    assert.ok((afterChange?.reminder?.told.length ?? 0) >= 2);
    assert.ok((afterChange?.reminder?.confirmed.length ?? 0) >= 2, "delivery is confirmed after the model answers");

    // Delete a skill: the reminder names it, while the frozen catalog still lists it.
    fs.rmSync(path.join(home, "skills", "beta"), { recursive: true, force: true });
    await turn(controller, "again");
    assert.equal(provider.seen.length, 3);
    assert.equal(systemText(provider.seen[2]!), firstPrompt);
    assert.match(tailText(provider.seen[2]!), /removed: beta/);
    const afterDelete = store.get(record.id)?.skill_catalog_window as {
      deviations?: Array<{ kind: string; name: string }>;
      reminder?: { confirmed: string[] };
    };
    assert.ok(afterDelete?.deviations?.some((entry) => entry.kind === "removed" && entry.name === "beta"));
    assert.ok((afterDelete?.reminder?.confirmed.length ?? 0) >= 3);

    // Cross-process export carries the frozen block and delivery state.
    const exported = JSON.parse(JSON.stringify(store.get(record.id)?.skill_catalog_window));
    const restored = SkillCatalogWindow.fromState(exported);
    assert.ok(restored);
    assert.equal(restored.catalogText(), String(saved?.catalog));
  } finally {
    controller.close();
    cleanup(root);
  }
});

test("controller: compaction starts a new catalog window with the compacted reason", async () => {
  const root = tmp("nexon-skill-window-compact-");
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  writeSkill(path.join(home, "skills"), "alpha", "alpha description", "A1");
  trustFolder(work, home);
  const store = new SessionStore(home);
  const record = store.create(work);
  const provider = new CaptureProvider([
    { content: "one", toolCalls: [], usage },
    { content: "done", toolCalls: [], usage: { promptTokens: 185_000, completionTokens: 5, cachedPromptTokens: 0 } },
  ]);
  const controller = new SessionController({
    id: record.id,
    cwd: record.cwd,
    store,
    provider,
    configOverride: { contextWindow: 200_000, compactionKeepRecent: 4 } as Partial<Config>,
  });
  try {
    await turn(controller, "first");
    assert.equal((store.get(record.id)?.skill_catalog_window as { reason?: string })?.reason, "first_turn");
    const items = controller.agent.transcript.get();
    const history: ChatMessage[] = [items[0]!];
    for (let index = 0; index < 20; index += 1) {
      history.push({ role: index % 2 ? "assistant" : "user", content: `history ${index}` });
    }
    controller.agent.transcript.replaceAll(history);
    const events = await turn(controller, "continue");
    assert.ok(events.some((event) => event.type === "compaction"), "the high usage triggered a fold");
    assert.equal(controller.agent.meta.compactions, 1);
    const window = store.get(record.id)?.skill_catalog_window as { reason?: string; catalog?: string } | undefined;
    assert.equal(window?.reason, "compacted");
    assert.match(String(window?.catalog), /<available_skills>/);
    assert.match(String(window?.catalog), /alpha description/);
  } finally {
    controller.close();
    cleanup(root);
  }
});
