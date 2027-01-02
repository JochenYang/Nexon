#!/usr/bin/env node
/**
 * Performance gate organized by user paths.
 *
 * Usage:
 *   node scripts/perf-gate.mjs [path...] [--only a,b] [--seed N] [--out FILE]
 *   node scripts/perf-gate.mjs --list [--json]
 *
 * Each path builds fixed synthetic input from a fixed seed and runs in its own child process.
 * The child times the workload with `process.hrtime.bigint()` and returns JSON numbers; the
 * parent writes the combined report (default `.tmp/perf-gate.json`) and prints it to stdout so
 * runs with the same seed/schema can be compared.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const rootDir = path.dirname(path.dirname(scriptPath));
const moduleUrl = (relativePath) => pathToFileURL(path.join(rootDir, relativePath)).href;

export const DEFAULT_SEED = 20261220;
export const DEFAULT_OUT = path.join(".tmp", "perf-gate.json");

export class PerfUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "PerfUsageError";
  }
}

/** Deterministic PRNG (Mulberry32) so synthetic input is reproducible across runs. */
export function createRng(seed) {
  let state = Number(seed) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function roundMs(value) {
  return Math.round(value * 1000) / 1000;
}

function pick(rng, values) {
  return values[Math.floor(rng() * values.length) % values.length];
}

function buildPolicyCommands(rng, count) {
  const dirs = ["src", "tests", "docs", "scripts", "desktop"];
  const files = ["config.ts", "policy.ts", "server.ts", "README.md", "notes.txt"];
  const commands = [];
  for (let i = 0; i < count; i++) {
    const dir = pick(rng, dirs);
    const file = pick(rng, files);
    const kind = Math.floor(rng() * 8);
    switch (kind) {
      case 0: commands.push(`ls -la ${dir}`); break;
      case 1: commands.push(`cat ${dir}/${file}`); break;
      case 2: commands.push(`grep -rn "policy" ${dir}`); break;
      case 3: commands.push(`find ${dir} -name "*.ts"`); break;
      case 4: commands.push("git status --short"); break;
      case 5: commands.push("git diff --stat"); break;
      case 6: commands.push(`rm -rf build/${i}`); break;
      default: commands.push(`mkdir -p .tmp/perf-${i}`); break;
    }
  }
  return commands;
}

function buildBudgetSamples(rng, count) {
  const words = ["policy", "transcript", "approval", "context", "tool", "session", "预算", "截断", "事件", "日志"];
  const samples = [];
  for (let i = 0; i < count; i++) {
    const length = 18 + Math.floor(rng() * 180);
    let text = "";
    for (let w = 0; w < length; w++) {
      text += words[Math.floor(rng() * words.length) % words.length] + (w % 7 === 0 ? "\n" : " ");
    }
    samples.push(text);
  }
  return samples;
}

function buildConfigSamples(rng, count) {
  const samples = [];
  for (let i = 0; i < count; i++) {
    samples.push({
      model: `model-${Math.floor(rng() * 1000)}`,
      apiBase: "https://perf.example.test/v1",
      apiKeyEnv: "NEXON_PERF_KEY",
      workdir: "/nexon-perf-work",
      bashTimeoutS: 30 + Math.floor(rng() * 120),
      maxTurns: Math.floor(rng() * 20),
      pricing: {
        input: Math.floor(rng() * 10),
        output: Math.floor(rng() * 10),
        cachedInput: 0,
      },
    });
  }
  return samples;
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeTempDir(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // Best-effort cleanup: a transient Windows handle lock must not fail the benchmark record.
  }
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/** Deterministic synthetic session journal: user/model_call/tool_start/tool_end/tool mix. */
function buildSessionJournalEvents(rng, count) {
  const commands = ["ls -la src", "cat README.md", "grep -rn policy src", "git status --short", "node --version"];
  const verbs = ["fix", "check", "explain", "audit"];
  const events = [];
  let seq = 0;
  let turn = 0;
  const baseAt = 1700000000;
  while (events.length < count) {
    const at = baseAt + turn * 1.5;
    const command = `${pick(rng, commands)} #${turn}`;
    const output = `output-${turn}-${Math.floor(rng() * 1000)}`;
    events.push({ type: "user", text: `request ${turn} ${pick(rng, verbs)} ${Math.floor(rng() * 1000)}`, at, seq: ++seq });
    events.push({
      type: "model_call",
      usage: { promptTokens: 800 + turn, completionTokens: 40 + (turn % 17), cachedPromptTokens: 200 },
      estimateTokens: 700 + turn,
      at: at + 0.1,
      seq: ++seq,
    });
    events.push({ type: "tool_start", name: "bash", args: { command, description: `step ${turn}` }, callId: `call-${turn}`, at: at + 0.2, seq: ++seq });
    events.push({ type: "tool_end", name: "bash", args: { command, description: `step ${turn}` }, callId: `call-${turn}`, ok: true, output, at: at + 0.3, seq: ++seq });
    events.push({ type: "tool", name: "bash", command, ok: true, output, callId: `call-${turn}`, at: at + 0.3, seq: ++seq });
    turn += 1;
  }
  return events.slice(0, count);
}

/** Deterministic long-session replay: settled turns, then a long streamed answer. */
function buildStreamBaseEvents(rng, turns) {
  const words = ["policy", "context", "session", "stream", "tool", "budget", "事件", "日志", "截断", "摘要"];
  const actions = ["ls", "cat", "grep", "git"];
  const targets = ["src", "tests", "docs", "scripts"];
  const events = [];
  const baseAt = 1700000000;
  for (let turn = 0; turn < turns; turn++) {
    const at = baseAt + turn * 2;
    const command = `${pick(rng, actions)} ${pick(rng, targets)} #${turn}`;
    const seq = () => events.length + 1;
    events.push({ type: "user", text: `turn ${turn} ${pick(rng, words)}`, at, seq: seq() });
    events.push({
      type: "model_call",
      usage: { promptTokens: 500 + turn, completionTokens: 30 + (turn % 10), cachedPromptTokens: 100 },
      durationMs: 120,
      at: at + 0.1,
      seq: seq(),
    });
    events.push({ type: "tool_start", name: "bash", args: { command, description: `run ${turn}` }, callId: `call-${turn}`, at: at + 0.2, seq: seq() });
    events.push({ type: "tool_output", callId: `call-${turn}`, delta: `chunk-${turn} ${pick(rng, words)}\n`, at: at + 0.3, seq: seq() });
    events.push({ type: "tool_end", name: "bash", args: { command }, callId: `call-${turn}`, ok: true, output: `output-${turn}`, at: at + 0.4, seq: seq() });
    events.push({
      type: "model_call",
      usage: { promptTokens: 600 + turn, completionTokens: 40 + (turn % 10), cachedPromptTokens: 120 },
      durationMs: 100,
      at: at + 0.5,
      seq: seq(),
    });
    events.push({ type: "assistant", text: `answer ${turn} ${pick(rng, words)}`, at: at + 0.6, seq: seq() });
    events.push({ type: "turn_end", status: "done", at: at + 0.7, seq: seq() });
  }
  return events;
}

/** Fixed context inputs: ASCII/CJK text, nested tool calls, image payloads and tool definitions. */
function buildContextSamples(rng) {
  const asciiWords = ["policy", "transcript", "approval", "context", "tool", "session", "budget", "output", "preview", "stream"];
  const cjkWords = ["预算", "截断", "事件", "日志", "上下文", "工具", "会话", "输出", "预览", "模型"];
  const messages = [];
  for (let i = 0; i < 1000; i++) {
    const pieces = [];
    const wordCount = 8 + Math.floor(rng() * 16);
    for (let w = 0; w < wordCount; w++) pieces.push(w % 3 === 0 ? pick(rng, cjkWords) : pick(rng, asciiWords));
    const text = `m${i} ${pieces.join(" ")}`;
    const role = i % 4 === 0 ? "user" : i % 4 === 1 ? "assistant" : i % 4 === 2 ? "tool" : "system";
    if (i % 5 === 0) {
      messages.push({
        role,
        content: [
          { type: "text", text },
          { type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(512)}` } },
        ],
      });
    } else if (i % 7 === 0) {
      messages.push({
        role,
        content: text,
        tool_calls: [{
          id: `call-${i}`,
          type: "function",
          function: { name: "bash", arguments: JSON.stringify({ command: `echo ${i}`, description: pick(rng, asciiWords) }) },
        }],
      });
    } else {
      messages.push({ role, content: text });
    }
  }
  const tools = [];
  for (let i = 0; i < 32; i++) {
    tools.push({
      type: "function",
      function: {
        name: `tool_${i}`,
        description: `tool description ${i} ${pick(rng, cjkWords)}`,
        parameters: {
          type: "object",
          properties: { path: { type: "string", description: "file path" }, query: { type: "string" }, limit: { type: "number" } },
          required: ["path"],
        },
      },
    });
  }
  return {
    systemPrompt: `You are a helpful assistant. ${"system ".repeat(120)}`,
    memory: `memory notes ${pick(rng, cjkWords)} ${"memory ".repeat(80)}`,
    tools,
    skills: `skills ${"skill ".repeat(60)}`,
    messages,
    other: `other context ${"other ".repeat(40)}`,
  };
}

function isFiniteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export const PERF_PATHS = Object.freeze([
  {
    name: "command-policy",
    description: "Shell command inspection and decision (policy inspectCommand/decide)",
    async run({ seed }) {
      const policy = await import(moduleUrl("src/policy.ts"));
      const rng = createRng(seed);
      const commands = buildPolicyCommands(rng, 200);
      const cwd = "/nexon-perf-work";
      const home = "/nexon-perf-home";

      for (let i = 0; i < 6; i++) {
        policy.inspectCommand(commands[i], cwd);
        policy.decide(commands[i], "confirm", cwd, undefined, home);
      }

      const start = process.hrtime.bigint();
      const hash = createHash("sha256");
      for (const command of commands) {
        const facts = policy.inspectCommand(command, cwd);
        const verdict = policy.decide(command, "confirm", cwd, undefined, home);
        hash.update(`${command}\u0000${verdict.action}\u0000${verdict.reason ?? ""}\u0000${facts.mutating ? 1 : 0}\u0001`);
      }
      const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
      return { iterations: commands.length, ms: elapsedMs, checksum: hash.digest("hex") };
    },
  },
  {
    name: "context-budget",
    description: "Transcript token estimate and truncation (estimateTokens/fitTextBudget)",
    async run({ seed }) {
      const contracts = await import(moduleUrl("src/harness-contracts.ts"));
      const rng = createRng(seed);
      const samples = buildBudgetSamples(rng, 200);

      for (let i = 0; i < 6; i++) {
        contracts.estimateTokens(samples[i]);
        contracts.fitTextBudget(samples[i], 512, "full.txt");
      }

      const start = process.hrtime.bigint();
      let tokens = 0;
      let keptChars = 0;
      const hash = createHash("sha256");
      for (const text of samples) {
        tokens += contracts.estimateTokens(text);
        const fit = contracts.fitTextBudget(text, 512, "full.txt");
        keptChars += fit.text.length;
        hash.update(fit.text.slice(0, 32));
        hash.update("\n");
      }
      const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
      return {
        iterations: samples.length,
        ms: elapsedMs,
        checksum: hash.digest("hex"),
        units: { estimatedTokens: tokens, keptChars },
      };
    },
  },
  {
    name: "config-load",
    description: "Config validation and default resolution (validateConfig)",
    async run({ seed }) {
      const config = await import(moduleUrl("src/config.ts"));
      const rng = createRng(seed);
      const samples = buildConfigSamples(rng, 200);

      for (let i = 0; i < 6; i++) config.validateConfig(samples[i]);

      const start = process.hrtime.bigint();
      const hash = createHash("sha256");
      for (const raw of samples) {
        const cfg = config.validateConfig(raw);
        hash.update(`${cfg.model}:${cfg.bashTimeoutS}:${cfg.maxTurns}:${cfg.pricing.input}:${cfg.pricing.output}\n`);
      }
      const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
      return { iterations: samples.length, ms: elapsedMs, checksum: hash.digest("hex") };
    },
  },
  {
    name: "session-open",
    description: "Session open, journal scan and history replay (SessionController)",
    async run({ seed }) {
      const session = await import(moduleUrl("src/session.ts"));
      const controllerModule = await import(moduleUrl("src/controller.ts"));
      const rng = createRng(seed);
      const root = makeTempDir("nexon-perf-session-");
      const home = path.join(root, "home");
      const cwd = path.join(root, "work");
      fs.mkdirSync(cwd, { recursive: true });
      const events = buildSessionJournalEvents(rng, 1200);
      const opens = 3;
      let controller = null;
      try {
        const store = new session.SessionStore(home);
        const record = store.create(cwd, cwd, { title: "perf-session" });
        const journal = path.join(store.dir(record.id), "log", "journal.jsonl");
        fs.writeFileSync(journal, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`, "utf8");

        const hash = createHash("sha256");
        let historyEvents = 0;
        const start = process.hrtime.bigint();
        for (let open = 0; open < opens; open++) {
          controller = new controllerModule.SessionController({ id: record.id, cwd, store });
          const history = controller.history();
          historyEvents = history.length;
          hash.update(`${history.length}\u0000`);
          for (const event of history) {
            hash.update(`${event.type}\u0000${event.seq ?? ""}\u0000${event.text ?? ""}\u0000${event.callId ?? ""}\u0000${event.command ?? ""}\u0000${event.output ?? ""}\u0001`);
          }
          controller.close();
          controller = null;
        }
        const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
        return {
          iterations: opens,
          ms: elapsedMs,
          checksum: hash.digest("hex"),
          units: { events: events.length, historyEvents, opens },
        };
      } finally {
        try { controller?.close(); } catch { /* already closed */ }
        removeTempDir(root);
      }
    },
  },
  {
    name: "stream-long-session",
    description: "Long-session event replay and streamed text deltas (reduceEvent)",
    async run({ seed }) {
      const thread = await import(moduleUrl("desktop/renderer/src/lib/thread-items.ts"));
      const rng = createRng(seed);
      const baseEvents = buildStreamBaseEvents(rng, 84);
      const words = ["policy", "context", "session", "stream", "tool", "budget", "事件", "日志", "截断", "摘要"];
      let items = [];
      for (const event of baseEvents) items = thread.reduceEvent(items, event, false);

      const deltaCount = 800;
      const deltas = [];
      for (let i = 0; i < deltaCount; i++) {
        deltas.push({ type: "text", delta: `${pick(rng, words)} `, at: 1700001000 + i * 0.01, seq: baseEvents.length + i + 1 });
      }
      const start = process.hrtime.bigint();
      for (const event of deltas) items = thread.reduceEvent(items, event, true);
      const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;

      let lastAssistant = null;
      for (let index = items.length - 1; index >= 0; index--) {
        if (items[index].kind === "assistant") { lastAssistant = items[index]; break; }
      }
      const text = lastAssistant?.text ?? "";
      const hash = createHash("sha256");
      hash.update(`${items.length}\u0000${text.length}\u0000${text}`);
      return {
        iterations: deltaCount,
        ms: elapsedMs,
        checksum: hash.digest("hex"),
        units: { baseEvents: baseEvents.length, deltas: deltaCount, items: items.length, textChars: text.length },
      };
    },
  },
  {
    name: "context-long",
    description: "Context usage over a long message list (estimateContextUsage)",
    async run({ seed }) {
      const context = await import(moduleUrl("src/context-usage.ts"));
      const rng = createRng(seed);
      const parts = buildContextSamples(rng);
      const options = { window: 200000 };
      // Warm the per-message/tool/text caches once; timed rounds measure the steady cached path.
      context.estimateContextUsage(parts, options);

      const rounds = 8;
      const hash = createHash("sha256");
      let last = null;
      const start = process.hrtime.bigint();
      for (let round = 0; round < rounds; round++) {
        last = context.estimateContextUsage(parts, options);
        hash.update(`${last.totalTokens}\u0000`);
        for (const component of context.CONTEXT_COMPONENTS) {
          hash.update(`${component}:${last.components[component]}\u0000`);
        }
      }
      const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
      return {
        iterations: rounds,
        ms: elapsedMs,
        checksum: hash.digest("hex"),
        units: { messages: parts.messages.length, rounds, totalTokens: last.totalTokens },
      };
    },
  },
  {
    name: "tool-output",
    description: "Large bash output spilled to a file with a bounded preview (runBash)",
    async run() {
      const bash = await import(moduleUrl("src/bash.ts"));
      const root = makeTempDir("nexon-perf-tool-");
      const cwd = path.join(root, "work");
      const spillFile = path.join(root, "outputs", "large.txt");
      fs.mkdirSync(cwd, { recursive: true });
      try {
        const pattern = "0123456789abcdef";
        const repeat = 131072;
        const expected = pattern.length * repeat;
        const nodeBin = process.execPath.replace(/\\/g, "/");
        const command = `${shellQuote(nodeBin)} -e ${shellQuote(`process.stdout.write(${JSON.stringify(pattern)}.repeat(${repeat}))`)}`;
        const env = bash.filterEnv(process.env);
        const maxOutputChars = 8000;
        // Exercise the caller's progress callback with a bounded budget like Agent's (B1).
        const callbackChars = 4096;
        let callbackCharsSeen = 0;
        const onOutput = (delta) => {
          const room = callbackChars - callbackCharsSeen;
          if (room > 0) callbackCharsSeen += (delta.length > room ? delta.slice(0, room) : delta).length;
        };
        const start = process.hrtime.bigint();
        const result = await bash.runBash(command, cwd, 30, env, undefined, onOutput, {
          spill: { maxOutputChars, file: spillFile },
        });
        const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
        if (result.exitCode !== 0) {
          throw new Error(`tool-output command failed with exit ${result.exitCode}: ${result.output.slice(0, 200)}`);
        }
        if (callbackCharsSeen > callbackChars) throw new Error("tool-output progress callback exceeded its budget");
        if (result.spilled !== true) throw new Error("tool-output did not spill");
        if (result.totalChars !== expected) throw new Error(`tool-output totalChars ${result.totalChars} != ${expected}`);
        if (result.output.length > maxOutputChars) throw new Error(`tool-output preview ${result.output.length} > ${maxOutputChars}`);
        if (result.fullPath !== spillFile) throw new Error(`tool-output fullPath ${result.fullPath} != ${spillFile}`);
        const fileSize = fs.statSync(spillFile).size;
        if (fileSize !== expected) throw new Error(`tool-output spill file ${fileSize} != ${expected}`);
        const hash = createHash("sha256");
        const fd = fs.openSync(spillFile, "r");
        const probe = Buffer.alloc(64);
        try {
          const headRead = fs.readSync(fd, probe, 0, 64, 0);
          hash.update(`${result.totalChars}\u0000${result.output.length}\u0000${fileSize}\u0000${callbackCharsSeen}\u0000`);
          hash.update(probe.subarray(0, headRead));
          const tailRead = fs.readSync(fd, probe, 0, 64, Math.max(0, fileSize - 64));
          hash.update("\u0000");
          hash.update(probe.subarray(0, tailRead));
        } finally {
          fs.closeSync(fd);
        }
        return {
          iterations: 1,
          ms: elapsedMs,
          checksum: hash.digest("hex"),
          units: { totalChars: result.totalChars, previewChars: result.output.length, fileBytes: fileSize, callbackChars: callbackCharsSeen },
        };
      } finally {
        removeTempDir(root);
      }
    },
  },
  {
    name: "overview-scale",
    description: "Session overview listing over many sessions (SessionStore.list)",
    async run({ seed }) {
      const session = await import(moduleUrl("src/session.ts"));
      const rng = createRng(seed);
      const root = makeTempDir("nexon-perf-overview-");
      const home = path.join(root, "home");
      const cwd = path.join(root, "work");
      fs.mkdirSync(cwd, { recursive: true });
      try {
        const store = new session.SessionStore(home);
        const sessions = 80;
        const tags = ["alpha", "beta", "gamma", "delta"];
        for (let i = 0; i < sessions; i++) {
          const title = `perf-${i}-${pick(rng, tags)}`;
          const record = store.create(cwd, cwd, { title });
          // create() derives its id from wall time and random bytes; rename to a deterministic id
          // so the checksum stays comparable across fixed-seed runs.
          const id = `perf-${String(i).padStart(3, "0")}`;
          const sourceDir = store.dir(record.id);
          const targetDir = store.dir(id);
          fs.renameSync(sourceDir, targetDir);
          const infoPath = path.join(targetDir, "info.json");
          const raw = JSON.parse(fs.readFileSync(infoPath, "utf8"));
          raw.id = id;
          // Fixed timestamps make list()'s updated-descending order deterministic across runs.
          raw.created = 1700000000000 + i * 1000;
          raw.updated = 1700000000000 + i * 1000;
          fs.writeFileSync(infoPath, `${JSON.stringify(raw)}\n`, "utf8");
        }

        const rounds = 5;
        const hash = createHash("sha256");
        let listed = 0;
        const start = process.hrtime.bigint();
        for (let round = 0; round < rounds; round++) {
          const rows = store.list();
          listed = rows.length;
          // Hash the returned order and the fields overview uses, not a re-sorted id set.
          for (const row of rows) hash.update(`${row.id}\u0000${row.title}\u0000${row.updated}\u0001`);
          hash.update("\u0002");
        }
        const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
        return {
          iterations: rounds,
          ms: elapsedMs,
          checksum: hash.digest("hex"),
          units: { sessions, listed, rounds },
        };
      } finally {
        removeTempDir(root);
      }
    },
  },
  {
    name: "worker-lifecycle",
    description: "Code worker create, run and close lifecycle (CodeWorker)",
    async run() {
      const codeRunner = await import(moduleUrl("src/code-runner.ts"));
      const root = makeTempDir("nexon-perf-worker-");
      const workdir = path.join(root, "work");
      fs.mkdirSync(workdir, { recursive: true });
      const runTool = async () => ({ ok: true, text: "ok" });
      const rounds = 3;
      const hash = createHash("sha256");
      try {
        let elapsedMs = 0;
        for (let round = 0; round < rounds; round++) {
          const start = process.hrtime.bigint();
          const worker = new codeRunner.CodeWorker({ workdir });
          let result;
          try {
            result = await worker.run("result = 1 + 1;", { workdir, runTool });
          } finally {
            worker.close();
          }
          elapsedMs += Number(process.hrtime.bigint() - start) / 1e6;
          if (!result.ok || !result.text.includes("[result]\n2")) {
            throw new Error(`worker-lifecycle round ${round} failed: ${JSON.stringify(result)}`);
          }
          hash.update(`${result.ok ? 1 : 0}:${result.text}\u0001`);
          // Let the killed child process release its handles before the next round / cleanup.
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        return {
          iterations: rounds,
          ms: elapsedMs,
          checksum: hash.digest("hex"),
          units: { rounds },
        };
      } finally {
        removeTempDir(root);
      }
    },
  },
]);

function splitNames(value) {
  return value.split(",").map((name) => name.trim()).filter(Boolean);
}

function parseSeed(value) {
  const seed = Number(value);
  if (!Number.isInteger(seed) || !Number.isFinite(seed) || seed < 0) {
    throw new PerfUsageError(`Invalid seed: ${value} (expected a non-negative integer)`);
  }
  return seed;
}

function parseArgs(argv) {
  const parsed = {
    list: false,
    json: false,
    help: false,
    seed: DEFAULT_SEED,
    out: DEFAULT_OUT,
    names: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--list") {
      parsed.list = true;
    } else if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else if (arg === "--seed") {
      const value = argv[++i];
      if (value === undefined) throw new PerfUsageError("--seed requires an integer");
      parsed.seed = parseSeed(value);
    } else if (arg.startsWith("--seed=")) {
      parsed.seed = parseSeed(arg.slice("--seed=".length));
    } else if (arg === "--out") {
      const value = argv[++i];
      if (!value) throw new PerfUsageError("--out requires a file path");
      parsed.out = value;
    } else if (arg.startsWith("--out=")) {
      const value = arg.slice("--out=".length);
      if (!value) throw new PerfUsageError("--out requires a file path");
      parsed.out = value;
    } else if (arg === "--only") {
      const value = argv[++i];
      if (!value) throw new PerfUsageError("--only requires one or more comma-separated path names");
      parsed.names.push(...splitNames(value));
    } else if (arg.startsWith("--only=")) {
      const value = arg.slice("--only=".length);
      if (!value) throw new PerfUsageError("--only requires one or more comma-separated path names");
      parsed.names.push(...splitNames(value));
    } else if (arg.startsWith("-")) {
      throw new PerfUsageError(`Unknown option: ${arg}`);
    } else {
      parsed.names.push(...splitNames(arg));
    }
  }
  return parsed;
}

function selectPaths(names) {
  const unique = [...new Set(names)];
  if (unique.length === 0) return [...PERF_PATHS];
  const byName = new Map(PERF_PATHS.map((spec) => [spec.name, spec]));
  const unknown = unique.filter((name) => !byName.has(name));
  if (unknown.length > 0) {
    throw new PerfUsageError(
      `Unknown perf path${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}. Available: ${PERF_PATHS.map((spec) => spec.name).join(", ")}`,
    );
  }
  return unique.map((name) => byName.get(name));
}

function parseWorkerRecord(output, name) {
  const lines = String(output ?? "").trim().split(/\r?\n/).filter(Boolean);
  let parsed;
  try {
    parsed = JSON.parse(lines.at(-1) ?? "");
  } catch {
    throw new Error(`perf path "${name}" returned invalid JSON: ${String(output ?? "").trim()}`);
  }
  const valid = parsed
    && parsed.name === name
    && typeof parsed.ms === "number" && Number.isFinite(parsed.ms) && parsed.ms >= 0
    && typeof parsed.iterations === "number" && Number.isFinite(parsed.iterations)
    && typeof parsed.checksum === "string"
    && typeof parsed.pid === "number"
    && validMemoryAfter(parsed.memoryAfter);
  if (!valid) throw new Error(`perf path "${name}" returned an invalid record: ${JSON.stringify(parsed)}`);
  return parsed;
}

/** `runWorker` always writes `memoryAfter`; older injected records may omit it, but when present it must be valid. */
function validMemoryAfter(value) {
  if (value === undefined) return true;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return isFiniteNonNegative(value.rss) && isFiniteNonNegative(value.heapUsed) && isFiniteNonNegative(value.external);
}

/**
 * Run selected paths, one isolated child process each, and return the comparable report.
 * `spawn`, `cwd`, `nodePath` and `out` are injectable for tests.
 */
export function runPerfGate(options = {}) {
  const {
    names = [],
    seed = DEFAULT_SEED,
    out = DEFAULT_OUT,
    spawn = spawnSync,
    cwd = rootDir,
    nodePath = process.execPath,
  } = options;
  const selected = selectPaths(names);
  const records = [];
  for (const spec of selected) {
    const result = spawn(
      nodePath,
      ["--import", "tsx", scriptPath, "--worker", spec.name, "--seed", String(seed)],
      { cwd, env: process.env, encoding: "utf8" },
    );
    if (result.error) {
      throw new Error(`perf path "${spec.name}" failed to start: ${result.error.message}`);
    }
    if (result.status !== 0) {
      const stderr = String(result.stderr ?? "").trim();
      throw new Error(`perf path "${spec.name}" exited with ${result.status ?? "signal"}${stderr ? `: ${stderr}` : ""}`);
    }
    records.push(parseWorkerRecord(result.stdout, spec.name));
  }

  const report = {
    schema: 1,
    seed,
    unit: "ms",
    node: process.version,
    platform: process.platform,
    generatedAt: new Date().toISOString(),
    paths: records,
  };

  let outPath = null;
  if (out && out !== "-") {
    outPath = path.resolve(rootDir, String(out));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  return { report, outPath };
}

async function runWorker(name, seed) {
  const spec = PERF_PATHS.find((entry) => entry.name === name);
  if (!spec) throw new PerfUsageError(`Unknown perf path: ${name}`);
  const result = await spec.run({ seed });
  const record = {
    name: spec.name,
    iterations: result.iterations,
    ms: roundMs(result.ms),
    checksum: result.checksum,
    pid: process.pid,
  };
  if (result.units) record.units = result.units;
  // Snapshot taken after timing and assertions, not a peak reading.
  const memory = process.memoryUsage();
  record.memoryAfter = { rss: memory.rss, heapUsed: memory.heapUsed, external: memory.external };
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

function printUsage() {
  console.log([
    "usage: node scripts/perf-gate.mjs [path...] [--only a,b] [--seed N] [--out FILE]",
    "       node scripts/perf-gate.mjs --list [--json]",
    "exit codes: 0 passed, 1 benchmark failed, 2 usage error / unknown path",
  ].join("\n"));
}

export async function main(argv = process.argv.slice(2)) {
  if (argv[0] === "--worker") {
    const name = argv[1];
    if (!name) throw new PerfUsageError("--worker requires a path name");
    let seed = DEFAULT_SEED;
    const seedIndex = argv.indexOf("--seed");
    if (seedIndex !== -1) {
      const value = argv[seedIndex + 1];
      if (value === undefined) throw new PerfUsageError("--seed requires an integer");
      seed = parseSeed(value);
    }
    await runWorker(name, seed);
    return 0;
  }

  const parsed = parseArgs(argv);
  if (parsed.help) {
    printUsage();
    return 0;
  }
  if (parsed.list) {
    if (parsed.json) {
      console.log(JSON.stringify(PERF_PATHS.map((spec) => ({ name: spec.name, description: spec.description })), null, 2));
    } else {
      for (const spec of PERF_PATHS) console.log(`${spec.name}\t${spec.description}`);
    }
    return 0;
  }

  const { report } = runPerfGate({ names: parsed.names, seed: parsed.seed, out: parsed.out });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    if (err instanceof PerfUsageError) {
      console.error(err.message);
      process.exitCode = 2;
    } else {
      console.error(err instanceof Error ? err.stack ?? err.message : String(err));
      process.exitCode = 1;
    }
  });
}
