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
    && typeof parsed.pid === "number";
  if (!valid) throw new Error(`perf path "${name}" returned an invalid record: ${JSON.stringify(parsed)}`);
  return parsed;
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
