import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import { runBash } from "../src/bash.js";
import { SessionController } from "../src/controller.js";
import * as environmentModule from "../src/environment.js";

interface FoldResult { changed: boolean; items: ChatMessage[] }
async function foldOldToolResults(
  items: ChatMessage[],
  opts: { keepRecentItems: number; minChars: number; sessionDir: string },
): Promise<FoldResult> {
  const mod = await import("../src/agent.js") as unknown as {
    foldOldToolResults?: (i: ChatMessage[], o: typeof opts) => FoldResult | Promise<FoldResult>;
  };
  assert.equal(typeof mod.foldOldToolResults, "function", "agent.ts must export foldOldToolResults");
  return await mod.foldOldToolResults!(items, opts);
}

function gitEnvironment(workdir: string) {
  return environmentModule.gitEnvironment(workdir);
}

function invalidateGitEnvironmentCache(workdir?: string): void {
  const fn = (environmentModule as unknown as { invalidateGitEnvironmentCache?: (dir?: string) => void }).invalidateGitEnvironmentCache;
  assert.equal(typeof fn, "function", "environment.ts must export invalidateGitEnvironmentCache");
  fn!(workdir);
}
import { SessionStore, loadSettings } from "../src/session.js";
import { startServer } from "../src/server.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { isControllerCall } from "./fixtures/naming.js";

const usage = { promptTokens: 100, completionTokens: 10, cachedPromptTokens: 0 };

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

class ScriptedProvider implements Provider {
  calls = 0;
  constructor(private readonly steps: ModelReply[]) {}
  async chat(messages: ChatMessage[]): Promise<ModelReply> {
    if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
    const idx = this.calls;
    this.calls += 1;
    return this.steps[Math.min(idx, this.steps.length - 1)] ?? { content: "done", toolCalls: [], usage };
  }
}

function toolReply(id: string, name: string, args: Record<string, unknown>): ModelReply {
  return {
    content: "",
    toolCalls: [{ id, name, arguments: args }],
    usage: { ...usage, promptTokens: 500 },
  };
}

function makeAgent(home: string, provider: Provider, cfg: Record<string, unknown> = {}): Agent {
  const sessionDir = path.join(home, "sess-test");
  fs.mkdirSync(sessionDir, { recursive: true });
  return new Agent({
    sessionDir,
    home,
    provider,
    configOverride: { workdir: home, stallThreshold: 0, contextWindow: 1_000_000, toolOutputMaxChars: 40_000, ...cfg },
  });
}

// --- A1: git environment cache + invalidation ---
test("A1: gitEnvironment caches within TTL and can be invalidated explicitly", () => {
  const dir = tmp("nexon-gitenv-");
  try {
    const g = (args: string[]) => {
      execFileSync("git", args, { cwd: dir, stdio: "pipe" });
    };
    g(["init", "-b", "main"]);
    g(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"]);
    invalidateGitEnvironmentCache(dir);
    const a = gitEnvironment(dir);
    assert.ok(a?.repo);
    assert.equal(a?.branch, "main");
    // External branch change without invalidation: cached answer returned (TTL cache).
    g(["checkout", "-b", "other-branch"]);
    const b = gitEnvironment(dir);
    assert.equal(b?.branch, "main", "second read within TTL reuses cached branch without spawning git");
    // Explicit invalidation (called by bash after running a git-mutating command) refreshes it.
    invalidateGitEnvironmentCache(dir);
    const c = gitEnvironment(dir);
    assert.equal(c?.branch, "other-branch");
  } finally {
    invalidateGitEnvironmentCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- A3: read-only shell concurrency whitelist + non-login bash for read-only ---
test("A3: read-only shell whitelist accepts pipes of reads and rejects writes, redirection and substitutions", () => {
  const home = tmp("nexon-ro-bash-");
  try {
    const agent = makeAgent(home, new ScriptedProvider([]));
    const isConcurrent = (agent as unknown as { runsConcurrently(tc: { name: string; arguments: Record<string, unknown> }): boolean }).runsConcurrently.bind(agent);
    const isReadOnlyShell = (agent as unknown as { isReadOnlyShell?(cmd: string): boolean }).isReadOnlyShell?.bind(agent);
    assert.equal(typeof isReadOnlyShell, "function", "Agent exposes isReadOnlyShell classifier");
    const allowed = [
      "grep -rn foo src | head -20",
      "git status --short",
      "git log -3 --oneline",
      "ls -la && cat package.json",
      "cat package.json | grep name",
    ];
    for (const command of allowed) {
      assert.equal(isConcurrent({ name: "bash", arguments: { command } }), true, `should parallelize: ${command}`);
    }
    const denied = [
      "echo hi > out.txt",
      "echo hi >> out.txt",
      "cat a && rm -rf b",
      "echo $(touch marker)",
      "git checkout main",
      "git commit -m x",
      "echo `touch m`",
      "sleep 2 &",
      "python -c 'open(\"x\",\"w\").write(\"y\")'",
      "sed -i s/a/b/ file.txt",
      "sort --output=pwned1.txt in.txt",
      "uniq in.txt pwned2.txt",
      "git branch -f moved HEAD",
      "git stash",
      "git log --ext-diff",
      "git diff --ext-diff",
      "git grep -Ovim foo",
      "./grep x .",
      "bin/cat file.txt",
      'git diff "--ext-"diff',
      'git log -p --"ext-diff"',
      'git diff --ext\\-diff',
      'git diff "--text"conv',
      'git grep "-O"vim foo',
      "shopt -qs extglob",
      "sleep 1 & echo done",
    ];
    for (const command of denied) {
      assert.equal(isConcurrent({ name: "bash", arguments: { command } }), false, `must NOT parallelize: ${command}`);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("A3: read-only bash commands run without login shell (non-login mode) and preserve PATH", async () => {
  const res = await runBash("shopt -q login_shell && echo LOGIN || echo NONLOGIN", process.cwd(), 10, {}, undefined, undefined, { nonLogin: true });
  assert.equal(res.exitCode, 0);
  assert.match(res.output, /^NONLOGIN$/m, `expected non-login shell, got: ${res.output}`);
  const which = await runBash("command -v git && command -v node", process.cwd(), 10, {}, undefined, undefined, { nonLogin: true });
  assert.equal(which.exitCode, 0);
  assert.ok(which.output.includes("git"));
});

test("A3: multiple read-only bash calls in one reply run concurrently", async () => {
  const home = tmp("nexon-par-bash-");
  try {
    fs.writeFileSync(path.join(home, "a.txt"), "alpha", "utf8");
    const provider = new ScriptedProvider([
      {
        content: "",
        toolCalls: [
          { id: "c1", name: "bash", arguments: { command: "cat a.txt && sleep 1", description: "read a" } },
          { id: "c2", name: "bash", arguments: { command: "cat a.txt && sleep 1", description: "read a again" } },
        ],
        usage,
      },
      { content: "done", toolCalls: [], usage },
    ]);
    const agent = makeAgent(home, provider);
    const t0 = performance.now();
    const result = await agent.send("read twice concurrently");
    const elapsed = performance.now() - t0;
    assert.equal(result.status, "done");
    assert.ok(elapsed < 1950, `two 1s read-only commands should overlap, took ${Math.round(elapsed)}ms`);
    const tools = agent.transcript.get().filter((m) => m.role === "tool");
    assert.equal(tools.length, 2);
    assert.equal(tools[0]!.tool_call_id, "c1");
    assert.equal(tools[1]!.tool_call_id, "c2");
    assert.ok(String(tools[0]!.content).includes("alpha"));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// --- A4: non-structural setters do not replace system message reference ---
test("A4: setting identical extraDirs/globalInstructions twice does not rebuild or replace system message", () => {
  const home = tmp("nexon-a4-");
  try {
    const agent = makeAgent(home, new ScriptedProvider([]));
    const sys0 = agent.transcript.get()[0];
    agent.setExtraDirs([path.join(home, "extra")]);
    const sys1 = agent.transcript.get()[0];
    agent.setExtraDirs([path.join(home, "extra")]);
    const sys2 = agent.transcript.get()[0];
    assert.equal(sys2, sys1, "second setExtraDirs with identical content keeps same message object reference");
    agent.setGlobalInstructions("be concise");
    const sys3 = agent.transcript.get()[0];
    agent.setGlobalInstructions("be concise");
    assert.equal(agent.transcript.get()[0], sys3, "identical global instructions keep same object reference");
    assert.notEqual(sys0, sys1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// --- A5: immutable cache for hashed assets, shiki lazy ---
test("A5: /assets hashed files get immutable cache while HTML and boot.js stay no-store", async () => {
  const home = tmp("nexon-web-");
  const webDir = path.join(home, "web");
  fs.mkdirSync(path.join(webDir, "assets"), { recursive: true });
  fs.writeFileSync(path.join(webDir, "index.html"), "<html><head></head><body>ok</body></html>", "utf8");
  fs.writeFileSync(path.join(webDir, "assets", "index-abc12345.js"), "console.log(1)", "utf8");
  process.env.NEXON_HOME = home;
  const running = await startServer({ cwd: home, store: new SessionStore(home), webDir, mcp: false, port: 0 });
  try {
    const origin = new URL(running.url).origin;
    const auth = { Authorization: `Bearer ${running.hub.token}` };
    const asset = await fetch(`${origin}/assets/index-abc12345.js`, { headers: auth });
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get("cache-control") ?? "", /immutable/);
    assert.match(asset.headers.get("cache-control") ?? "", /max-age=31536000/);
    await asset.body?.cancel();

    const html = await fetch(`${origin}/`, { headers: auth });
    assert.equal(html.headers.get("cache-control"), "no-store");
    await html.body?.cancel();

    const boot = await fetch(`${origin}/api/boot.js`, { headers: auth });
    assert.equal(boot.headers.get("cache-control"), "no-store");
    await boot.body?.cancel();
  } finally {
    running.hub.close();
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
    running.http.closeAllConnections?.();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("A5: built renderer index.html does not modulepreload vendor-shiki", () => {
  const html = fs.readFileSync(path.resolve(import.meta.dirname, "../desktop/renderer/dist/index.html"), "utf8");
  assert.equal(html.includes("vendor-shiki"), false, "vendor-shiki must be loaded on demand, not preloaded on first paint");
});

// --- B1: step-wise old tool result folding ---
test("B1: foldOldToolResults folds only old large tool outputs, keeps recent ones and tool_call ids", async () => {
  const foldDir = fs.mkdtempSync(path.join(os.tmpdir(), "fold-test-"));
  try {
  const items: ChatMessage[] = [{ role: "system", content: "sys" }];
  items.push({ role: "user", content: "start" });
  for (let i = 0; i < 40; i += 1) {
    items.push({
      role: "assistant",
      content: "",
      tool_calls: [{ id: `call_${i}`, name: "bash", arguments: { command: `ls ${i}`, description: "list" } }],
    });
    items.push({
      role: "tool",
      tool_call_id: `call_${i}`,
      content: i < 30 ? `OLD-ROW-${i}-` + "x".repeat(6000) : `RECENT-ROW-${i}-` + "y".repeat(6000),
    });
  }
  const out = await foldOldToolResults(items, { keepRecentItems: 20, minChars: 2000, sessionDir: foldDir });
  assert.equal(out.changed, true);
  assert.equal(out.items.length, items.length, "no message removed, no tool pairing broken");
  assert.equal(out.items[1]!.role, "user");
  // Recent tail preserved verbatim:
  const recent = out.items.slice(-20).filter((m) => m.role === "tool");
  assert.ok(recent.length >= 8);
  for (const m of recent) assert.ok(String(m.content).startsWith("RECENT-ROW-"), "recent tool results untouched");
  // Old ones folded:
  let foldedCount = 0;
  for (let i = 0; i < out.items.length; i += 1) {
    const m = out.items[i]!;
    if (m.role === "tool" && String(m.content).includes("folded")) foldedCount += 1;
  }
  assert.ok(foldedCount >= 15, `expected many old outputs folded, got ${foldedCount}`);
  // Folded receipts must carry an existing artifact file path so the model can grep/read it back.
  for (const m of out.items) {
    if (m.role === "tool" && String(m.content).includes("folded-tool")) {
      const pMatch = String(m.content).match(/path=([^\s]+\.txt)/);
      assert.ok(pMatch && fs.existsSync(pMatch[1]!), `folded receipt must include an existing artifact file path, got: ${String(m.content).slice(0, 240)}`);
    }
  }
  // Idempotency:
  const again = await foldOldToolResults(out.items, { keepRecentItems: 20, minChars: 2000, sessionDir: foldDir });
  assert.equal(again.changed, false, "second pass must be idempotent");
  } finally {
    fs.rmSync(foldDir, { recursive: true, force: true });
  }
});

test("B1: a step fold is reported as the harness's own fold, apart from the model trimming its context", async () => {
  const home = tmp("nexon-fold-report-");
  // The working folder sits outside NEXON_HOME: a folder inside it is refused as unsafe to run in.
  const work = tmp("nexon-fold-work-");
  try {
    const store = new SessionStore(home);
    const created = store.create(work, work, { title: "fold report" });
    const { TOOL_RESULT_FOLD_STEP_TOKENS } = await import("../src/agent-context-utils.js") as { TOOL_RESULT_FOLD_STEP_TOKENS: number };
    assert.equal(TOOL_RESULT_FOLD_STEP_TOKENS, 64_000, "the fold step is 64k tokens: fewer, larger folds");

    // The first turn grows the conversation past one fold step with oversized tool outputs; the
    // second turn's first loop pass folds them.
    let calls = 0;
    let controller!: SessionController;
    const provider: Provider = {
      async chat(messages: ChatMessage[]): Promise<ModelReply> {
        if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
        calls += 1;
        if (calls === 1) {
          // The first loop pass skips the fold check and the second establishes its baseline, so
          // this call only keeps the turn going; the growth below then counts against that baseline.
          return {
            content: "starting",
            toolCalls: [{ id: "steps_1", name: "update_steps", arguments: { steps: [{ title: "grow", status: "in_progress" }] } }],
            usage,
          };
        }
        if (calls === 2) {
          const agent = controller.agent;
          // 50 oversized outputs clear one 64k step above the baseline (the system prompt alone is
          // worth roughly ten thousand tokens); the fold runs on the next loop pass of this turn.
          for (let i = 0; i < 50; i += 1) {
            agent.transcript.append({
              role: "assistant", content: "",
              tool_calls: [{ id: `fold_${i}`, name: "bash", arguments: { command: `echo ${i}`, description: "x" } }],
            });
            agent.transcript.append({ role: "tool", tool_call_id: `fold_${i}`, content: "x".repeat(9000) });
          }
          // A control tool keeps the turn going without asking for an approval.
          return {
            content: "grown",
            toolCalls: [{ id: "steps_2", name: "update_steps", arguments: { steps: [{ title: "grow", status: "done" }] } }],
            usage: { ...usage, promptTokens: agent.transcript.estimateTokens() * 3 },
          };
        }
        return { content: "done", toolCalls: [], usage: { ...usage, promptTokens: controller.agent.transcript.estimateTokens() * 3 } };
      },
    };
    controller = new SessionController({ id: created.id, cwd: work, store, provider, configOverride: { workdir: work, stallThreshold: 0 } });
    controller.trust();
    const idle = () => new Promise<void>((resolve) => {
      const off = controller.subscribe((event) => { if (event.type === "turn_end") { off(); resolve(); } });
    });
    try {
      assert.equal(controller.send("grow and fold").result, "sent");
      await idle();
    } finally {
      controller.close();
    }

    const journal = path.join(store.dir(created.id), "log", "journal.jsonl");
    const events = fs.readFileSync(journal, "utf8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { type?: string; source?: string; foldedCount?: number; tokens?: number })
      .filter((event) => event.type === "context_edit");
    const fold = events.find((event) => event.source === "tool_result_fold");
    assert.ok(fold, `the fold reaches the journal with its source: ${JSON.stringify(events)}`);
    assert.ok((fold.foldedCount ?? 0) >= 10, `it says how many outputs it folded: ${fold.foldedCount}`);
    assert.ok((fold.tokens ?? 0) > 0, "it reports the calibrated size");

    // The page words the two apart: a step fold is not the model trimming its own context.
    const { reduceEvent } = await import("../desktop/renderer/src/lib/thread-items.js") as { reduceEvent: (items: unknown[], ev: unknown, live?: boolean) => Array<{ note?: string; count?: number }> };
    const foldedRow = reduceEvent([], { type: "context_edit", tokens: 5, source: "tool_result_fold", foldedCount: 3 })[0]!;
    assert.equal(foldedRow.note, "context-folded");
    assert.equal(foldedRow.count, 3);
    const modelRow = reduceEvent([], { type: "context_edit", tokens: 5 })[0]!;
    assert.equal(modelRow.note, "context-edited");
    assert.equal(modelRow.count, undefined);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
});

interface FoldDecisionApi {
  TOOL_RESULT_FOLD_START_RATIO: number;
  TOOL_RESULT_FOLD_MIN_SAVED_RATIO: number;
  TOOL_RESULT_FOLD_MIN_SAVED_TOKENS: number;
  TOOL_RESULT_FOLD_STEP_TOKENS: number;
  toolResultFoldDue(input: { contextTokens: number; compactThreshold: number; estimatedTokens: number; anchorTokens: number }): boolean;
  decideToolResultFold(input: { contextTokens: number; compactThreshold: number; estimatedTokens: number; anchorTokens: number; savableTokens: number }): { fold: boolean; due: boolean; savedTokens: number; minSavedTokens: number };
}

async function foldDecisionApi(): Promise<FoldDecisionApi> {
  return await import("../src/agent-context-utils.js") as unknown as FoldDecisionApi;
}

test("F1: a big window at a low watermark is never folded, however much a pass could save", async () => {
  const api = await foldDecisionApi();
  assert.equal(api.TOOL_RESULT_FOLD_START_RATIO, 0.8, "the fold starts at 80% of the compaction threshold");
  assert.equal(api.TOOL_RESULT_FOLD_MIN_SAVED_RATIO, 0.1, "a pass must save a tenth of the compaction threshold");
  const compactThreshold = 900_000; // a million-token window at the default 90%
  const at = (contextTokens: number, savableTokens: number) => ({
    due: api.toolResultFoldDue({ contextTokens, compactThreshold, estimatedTokens: Math.round(contextTokens / 3), anchorTokens: 10_000 }),
    ...api.decideToolResultFold({ contextTokens, compactThreshold, estimatedTokens: Math.round(contextTokens / 3), anchorTokens: 10_000, savableTokens }),
  });
  const low = at(400_000, 200_000);
  assert.equal(low.due, false, "400k of a million is not near the limit");
  assert.equal(low.fold, false, "so 600k of savings do not tempt a pass: it would cost a full cache rebuild");
});

test("F1: at the watermark a pass folds only when it saves enough to pay for one cache rebuild", async () => {
  const api = await foldDecisionApi();
  const compactThreshold = 900_000;
  const decide = (contextTokens: number, savableTokens: number) =>
    api.decideToolResultFold({ contextTokens, compactThreshold, estimatedTokens: Math.round(contextTokens / 3), anchorTokens: 10_000, savableTokens });
  // Due at exactly 80% of the threshold, not one token below.
  assert.equal(api.toolResultFoldDue({ contextTokens: 719_999, compactThreshold, estimatedTokens: 240_000, anchorTokens: 0 }), false);
  assert.equal(api.toolResultFoldDue({ contextTokens: 720_000, compactThreshold, estimatedTokens: 240_000, anchorTokens: 0 }), true);
  // The saving is read in the meter's units: at a 3x calibration 30k local tokens are 90k, the minimum here.
  const thin = decide(720_000, 29_000);
  assert.equal(thin.due, true);
  assert.equal(thin.savedTokens, 87_000);
  assert.equal(thin.minSavedTokens, 90_000);
  assert.equal(thin.fold, false, "a pass that saves too little is skipped: the next request would re-bill the whole context");
  assert.equal(decide(720_000, 30_000).fold, true);
  // A small window scales down: 10% of a 180k threshold (a 200k window) is 18k, read at a 2.4x calibration.
  const smallWindow = (savableTokens: number) =>
    api.decideToolResultFold({ contextTokens: 144_000, compactThreshold: 180_000, estimatedTokens: 60_000, anchorTokens: 0, savableTokens });
  assert.equal(smallWindow(7_499).minSavedTokens, 18_000);
  assert.equal(smallWindow(7_499).fold, false);
  assert.equal(smallWindow(7_500).fold, true);
  // Below a tenth of 160k the floor of 16k holds.
  const floor = (savableTokens: number) =>
    api.decideToolResultFold({ contextTokens: 100_000, compactThreshold: 100_000, estimatedTokens: 100_000, anchorTokens: 0, savableTokens });
  assert.equal(floor(15_999).fold, false);
  assert.equal(floor(16_000).fold, true);
});

test("F1: an unknown window keeps the growth step, with the same minimum saving", async () => {
  const api = await foldDecisionApi();
  const step = api.TOOL_RESULT_FOLD_STEP_TOKENS;
  const due = (estimatedTokens: number, anchorTokens: number) =>
    api.toolResultFoldDue({ contextTokens: 0, compactThreshold: 0, estimatedTokens, anchorTokens });
  assert.equal(due(100_000, 0), false, "the first pass only sets the baseline");
  assert.equal(due(100_000, 100_000 - step + 1), false);
  assert.equal(due(100_000, 100_000 - step), true);
  const decide = (savableTokens: number) =>
    api.decideToolResultFold({ contextTokens: 0, compactThreshold: 0, estimatedTokens: 100_000, anchorTokens: 100_000 - step, savableTokens });
  assert.equal(decide(api.TOOL_RESULT_FOLD_MIN_SAVED_TOKENS - 1).fold, false);
  assert.equal(decide(api.TOOL_RESULT_FOLD_MIN_SAVED_TOKENS).fold, true);
});

/**
 * One session whose provider weighs the context as a chosen number of tokens: the second call pads
 * the transcript with oversized tool outputs, then outputs just under the fold line, then thirteen
 * small rounds, so the big outputs sit outside the recent tail a fold keeps. The next loop pass
 * then decides.
 */
async function paddedSession(options: { contextWindow: number; contextTokens: number; bigOutputs: number; bigChars: number; fillerOutputs?: number }): Promise<{
  foldEvents: Array<{ foldedCount?: number }>;
  /** Artifact files after the turn: one per folded output. */
  artifacts: string[];
  foldedMarkers: number;
}> {
  const home = tmp("nexon-fold-band-");
  const work = tmp("nexon-fold-band-work-");
  try {
    const store = new SessionStore(home);
    const created = store.create(work, work, { title: "fold band" });
    let calls = 0;
    let controller!: SessionController;
    const provider: Provider = {
      async chat(messages: ChatMessage[]): Promise<ModelReply> {
        if (isControllerCall(messages)) return { content: "", toolCalls: [], usage };
        calls += 1;
        const agent = controller.agent;
        if (calls === 1) {
          return {
            content: "starting",
            toolCalls: [{ id: "steps_1", name: "update_steps", arguments: { steps: [{ title: "grow", status: "in_progress" }] } }],
            usage,
          };
        }
        if (calls === 2) {
          // What the request weighed, as the loop measured it just before this call.
          const before = agent.transcript.estimateTokens();
          const round = (id: string, output: string): void => {
            agent.transcript.append({
              role: "assistant", content: "",
              tool_calls: [{ id, name: "bash", arguments: { command: `echo ${id}`, description: "x" } }],
            });
            agent.transcript.append({ role: "tool", tool_call_id: id, content: output });
          };
          for (let i = 0; i < options.bigOutputs; i += 1) round(`big_${i}`, "x".repeat(options.bigChars));
          // 5000 characters is under the fold line: it grows the context but is never a candidate.
          for (let i = 0; i < (options.fillerOutputs ?? 0); i += 1) round(`fill_${i}`, "y".repeat(5000));
          for (let j = 0; j < 13; j += 1) round(`small_${j}`, "ok");
          return {
            content: "grown",
            toolCalls: [{ id: "steps_2", name: "update_steps", arguments: { steps: [{ title: "grow", status: "done" }] } }],
            // The meter scales the local estimate by what the request really weighed.
            usage: { ...usage, promptTokens: Math.round(options.contextTokens * before / agent.transcript.estimateTokens()) },
          };
        }
        return { content: "done", toolCalls: [], usage: { ...usage, promptTokens: options.contextTokens } };
      },
    };
    controller = new SessionController({
      id: created.id, cwd: work, store, provider,
      configOverride: { workdir: work, stallThreshold: 0, contextWindow: options.contextWindow },
    });
    controller.trust();
    const idle = () => new Promise<void>((resolve) => {
      const off = controller.subscribe((event) => { if (event.type === "turn_end") { off(); resolve(); } });
    });
    try {
      assert.equal(controller.send("grow and decide").result, "sent");
      await idle();
    } finally {
      controller.close();
    }
    const dir = store.dir(created.id);
    const events = fs.readFileSync(path.join(dir, "log", "journal.jsonl"), "utf8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { type?: string; source?: string; foldedCount?: number })
      .filter((event) => event.type === "context_edit" && event.source === "tool_result_fold");
    const artifactsDir = path.join(dir, "artifacts");
    const transcript = fs.readFileSync(path.join(dir, "transcript.json"), "utf8");
    return {
      foldEvents: events,
      artifacts: fs.existsSync(artifactsDir) ? fs.readdirSync(artifactsDir).filter((name) => name.endsWith(".txt")) : [],
      foldedMarkers: transcript.split("[nexon:folded-tool]").length - 1,
    };
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
}

test("F1: at the watermark a pass that can save little is skipped, writes nothing and reports nothing", async () => {
  // Twelve old 7000-character outputs are about 17k of a 220k-token conversation: under an eighth,
  // the share at which a pass pays for the cache rebuild it costs. The growth step is passed many
  // times over, so a step-triggered fold would have folded them.
  const run = await paddedSession({ contextWindow: 1_000_000, contextTokens: 750_000, bigOutputs: 13, bigChars: 7000, fillerOutputs: 150 });
  assert.equal(run.foldEvents.length, 0, `no fold event: ${JSON.stringify(run.foldEvents)}`);
  assert.equal(run.artifacts.length, 0, "a skipped pass writes no artifact");
  assert.equal(run.foldedMarkers, 0, "history is left byte-stable, so the provider cache still hits");
});

test("F1: at the watermark a pass that can save a lot folds once", async () => {
  // Sixty 9000-character outputs are over 100k local tokens, several times the minimum.
  const run = await paddedSession({ contextWindow: 1_000_000, contextTokens: 750_000, bigOutputs: 60, bigChars: 9000 });
  assert.equal(run.foldEvents.length, 1, `one pass: ${JSON.stringify(run.foldEvents)}`);
  assert.ok((run.foldEvents[0]?.foldedCount ?? 0) >= 40, `it folds every old oversized output: ${JSON.stringify(run.foldEvents)}`);
  assert.equal(run.foldedMarkers, run.foldEvents[0]?.foldedCount, "each folded output left its marker in the transcript");
  assert.equal(run.artifacts.length, run.foldEvents[0]?.foldedCount, "and its artifact file");
});

test("F1: the same long conversation is left alone while the window is far from full", async () => {
  // The same sixty outputs at a quarter of the window: nothing to protect yet, so nothing is rewritten.
  const run = await paddedSession({ contextWindow: 1_000_000, contextTokens: 250_000, bigOutputs: 60, bigChars: 9000 });
  assert.equal(run.foldEvents.length, 0);
  assert.equal(run.foldedMarkers, 0);
});

test("B1: tool_result_fold setting is accepted by schema and settingsFromStorage, default on", async () => {
  const { SETTINGS_KEYS } = await import("../src/settings-schema.js").then((m) => ({ SETTINGS_KEYS: Object.keys(m.SETTINGS_SCHEMA ?? m.SETTINGS ?? {}) })).catch(() => ({ SETTINGS_KEYS: [] as string[] }));
  const home = tmp("nexon-settings-fold-");
  try {
    fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ tool_result_fold: false }), "utf8");
    const loaded = loadSettings(home) as Record<string, unknown>;
    assert.equal(loaded.tool_result_fold, false, "tool_result_fold=false must be persisted and loaded (in SETTINGS_KEYS)");
    assert.ok(SETTINGS_KEYS.length === 0 || SETTINGS_KEYS.includes("tool_result_fold"), "tool_result_fold must be in settings schema");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// --- B3: single-pass journal open + coalesced progress patch with flush ---
test("B3: opening a controller with a large journal does not read journal.jsonl twice via forEachFileLine", async () => {
  const home = tmp("nexon-b3-open-");
  process.env.NEXON_HOME = home;
  const store = new SessionStore(home);
  const cwd = path.join(home, "project");
  fs.mkdirSync(cwd, { recursive: true });
  const created = store.create(cwd, cwd, { title: "bench" });
  const logDir = path.join(store.dir(created.id), "log");
  fs.mkdirSync(logDir, { recursive: true });
  const rows: string[] = [];
  for (let i = 0; i < 600; i += 1) {
    if (i % 3 === 0) rows.push(JSON.stringify({ type: "user", text: `msg ${i}`, n: i / 3, seq: i, at: 1000 + i }));
    else rows.push(JSON.stringify({ type: "tool", name: "bash", done: true, ok: true, callId: `c${i}`, output: "x".repeat(500), seq: i, at: 1000 + i }));
  }
  fs.writeFileSync(path.join(logDir, "journal.jsonl"), rows.join("\n") + "\n", "utf8");

  const provider = new ScriptedProvider([{ content: "ok", toolCalls: [], usage }]);
  const journalPath = path.join(logDir, "journal.jsonl");
  const origOpenSync = fs.openSync;
  let journalOpens = 0;
  fs.openSync = function (file: fs.PathLike, ...rest: unknown[]) {
    if (path.resolve(String(file)) === path.resolve(journalPath) && typeof rest[0] === "string" && rest[0].includes("r")) journalOpens += 1;
    return (origOpenSync as (...a: unknown[]) => number)(file, ...rest);
  } as typeof fs.openSync;
  let controller: SessionController;
  try {
    controller = new SessionController({ id: created.id, cwd, store, provider, configOverride: { workdir: cwd, stallThreshold: 0 } });
    const hist = controller.history();
    assert.ok(hist.length >= 600, `expected history events from journal, got ${hist.length}`);
  } finally {
    fs.openSync = origOpenSync;
  }
  try {
    assert.equal(journalOpens, 1, `opening session and reading history should open journal.jsonl once, opened ${journalOpens} times`);
    assert.equal(controller.state().id, created.id);
  } finally {
    controller.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("B3: SessionStore coalesces progress patches but flushes immediately on demand and on structural patches", () => {
  const home = tmp("nexon-b3-store-");
  try {
    const store = new SessionStore(home);
    const rec = store.create(home, home, { title: "t" });
    const infoFile = path.join(store.dir(rec.id), "info.json");
    if (typeof (store as unknown as { patchProgress?: unknown }).patchProgress !== "function") {
      assert.fail("SessionStore must expose patchProgress (coalesced) and flushProgressPatches");
    }
    const s = store as unknown as {
      patchProgress(id: string, changes: { turns?: number; asked?: number }): void;
      flushProgressPatches(id?: string): void;
    };
    s.patchProgress(rec.id, { turns: 1 });
    s.patchProgress(rec.id, { turns: 2 });
    s.patchProgress(rec.id, { turns: 3 });
    // In-memory read returns latest immediately:
    assert.equal(store.get(rec.id)?.turns, 3);
    // Disk not rewritten yet:
    const diskRaw = fs.readFileSync(infoFile, "utf8");
    assert.notEqual(JSON.parse(diskRaw).turns, 3);
    // Structural patch flushes everything immediately:
    store.patch(rec.id, { mode: "plan" });
    assert.equal(JSON.parse(fs.readFileSync(infoFile, "utf8")).turns, 3);
    // Flush works standalone too:
    s.patchProgress(rec.id, { asked: 7 });
    s.flushProgressPatches(rec.id);
    assert.equal(JSON.parse(fs.readFileSync(infoFile, "utf8")).asked, 7);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// --- A1: frozen tools() avoids per-request re-serialization of unchanged definitions ---
test("A1: tools() in frozen window does not JSON.stringify every unchanged definition on each call", () => {
  const home = tmp("nexon-tools-json-");
  try {
    fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ tool_window_freeze: true }), "utf8");
    const agent = makeAgent(home, new ScriptedProvider([]));
    const toolsFn = (agent as unknown as { tools(): unknown[] }).tools.bind(agent);
    toolsFn(); // initialize window
    const original = JSON.stringify;
    let defStringifies = 0;
    JSON.stringify = function (value: unknown, ...rest: unknown[]) {
      if (value && typeof value === "object" && (value as Record<string, unknown>).type === "function") defStringifies += 1;
      return original(value, ...(rest as []));
    } as typeof JSON.stringify;
    try {
      for (let i = 0; i < 20; i += 1) toolsFn();
    } finally {
      JSON.stringify = original;
    }
    assert.equal(defStringifies, 0, `expected 0 per-request full tool JSON.stringify calls, got ${defStringifies}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("P1 review fix: progress timer lock failure never throws uncaught and preserves pending data", async () => {
  const home = tmp("nexon-b3-lock-");
  try {
    const store = new SessionStore(home);
    const rec = store.create(home, home, { title: "lock-test" });
    const infoFile = path.join(store.dir(rec.id), "info.json");
    const lockFile = infoFile + ".lock";
    fs.writeFileSync(lockFile, String(process.pid), "utf8");
    const s = store as unknown as {
      patchProgress(id: string, changes: { turns?: number; asked?: number }): void;
      flushProgressPatches(id?: string): void;
    };
    s.patchProgress(rec.id, { turns: 99 });
    // Trigger timer by waiting slightly over 1s: must not reject/throw uncaught and must keep pending in memory.
    await new Promise((r) => setTimeout(r, 1300));
    assert.equal(store.get(rec.id)?.turns, 99, "in-memory get() must still serve the pending turns after a lock timeout");
    // Explicit synchronous flush with lock held: must not throw out of flushProgressPatches, and retries later.
    assert.doesNotThrow(() => s.flushProgressPatches(rec.id));
    fs.rmSync(lockFile, { force: true });
    s.flushProgressPatches(rec.id);
    assert.equal(JSON.parse(fs.readFileSync(infoFile, "utf8")).turns, 99, "after lock is released flush writes the value to disk");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
