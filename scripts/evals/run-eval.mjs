#!/usr/bin/env node
/**
 * Offline eval runner CLI.
 *
 * Usage: node scripts/evals/run-eval.mjs --out <report.json>
 *
 * Runs the built-in scripted paired evaluation (baseline vs candidate arms over the same tasks)
 * and writes the deterministic JSON report. Importing the TypeScript runner directly works on
 * Node versions with type stripping; otherwise the script falls back to the built output or the
 * local tsx loader. No network or model endpoint is used.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");

function usage() {
  return "Usage: node scripts/evals/run-eval.mjs [--out <report.json>]";
}

function parseArgs(argv) {
  const result = { out: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      result.help = true;
      continue;
    }
    if (arg === "--out") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new Error("--out requires a file path.");
      }
      result.out = path.resolve(value);
      index += 1;
      continue;
    }
    if (arg.startsWith("--out=")) {
      const value = arg.slice("--out=".length);
      if (value === "") throw new Error("--out requires a file path.");
      result.out = path.resolve(value);
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }
  return result;
}

async function loadRunner() {
  const candidates = [
    path.join(repoRoot, "src", "eval-runner.ts"),
    path.join(repoRoot, "dist", "eval-runner.js"),
  ];
  let lastError = null;
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const mod = await import(pathToFileURL(candidate).href);
      if (typeof mod.runEval === "function") return mod;
    } catch (err) {
      lastError = err;
    }
  }
  if (process.env.NEXON_EVAL_UNDER_TSX === "1") {
    throw lastError ?? new Error("Could not load src/eval-runner.ts or dist/eval-runner.js.");
  }
  const tsxCli = path.join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");
  if (fs.existsSync(tsxCli)) {
    const replayed = spawnSync(
      process.execPath,
      [tsxCli, fileURLToPath(import.meta.url), ...process.argv.slice(2)],
      { stdio: "inherit", env: { ...process.env, NEXON_EVAL_UNDER_TSX: "1" } },
    );
    process.exit(replayed.status ?? 1);
  }
  throw lastError ?? new Error("Could not load eval runner; build the project or install tsx.");
}

function builtinSpec() {
  const tasks = [
    { id: "arithmetic", prompt: "What is 2 + 2? Reply with the number only.", expect: "4" },
    { id: "capital", prompt: "What is the capital of France? Reply with one word.", expect: "Paris" },
    { id: "list-tools", prompt: "Name the tools you have available.", expect_contains: "bash" },
  ];
  const baseline = {
    arithmetic: { content: "4", usage: { promptTokens: 12, completionTokens: 2 } },
    capital: { content: "Paris", usage: { promptTokens: 12, completionTokens: 2 } },
    "list-tools": { content: "read and grep", usage: { promptTokens: 12, completionTokens: 4 } },
  };
  const candidate = {
    arithmetic: { content: "4", usage: { promptTokens: 14, completionTokens: 2 } },
    capital: { content: "Paris", usage: { promptTokens: 14, completionTokens: 2 } },
    "list-tools": { content: "bash, read, grep", usage: { promptTokens: 14, completionTokens: 5 } },
  };
  return {
    tasks,
    arms: [
      { name: "baseline", model: "scripted-baseline", reply: (task) => baseline[task.id] },
      { name: "candidate", model: "scripted-candidate", reply: (task) => candidate[task.id] },
    ],
    pairs: [{ left: "baseline", right: "candidate" }],
  };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`nexon eval: ${err instanceof Error ? err.message : String(err)}`);
    console.error(usage());
    process.exit(2);
  }
  if (options.help) {
    console.log(usage());
    return;
  }
  try {
    const { runEval, serializeEvalReport } = await loadRunner();
    const report = await runEval(builtinSpec());
    const text = serializeEvalReport(report);
    if (options.out) {
      fs.mkdirSync(path.dirname(options.out), { recursive: true });
      fs.writeFileSync(options.out, text, "utf8");
      const pair = report.pairs[0];
      console.log(
        `eval: wrote ${report.summary.results} results (${report.summary.tasks} tasks, ${report.summary.arms} arms`
        + `${pair ? `, ${pair.left} ${pair.left_score} vs ${pair.right} ${pair.right_score}` : ""}) to ${options.out}`,
      );
    } else {
      process.stdout.write(text);
    }
  } catch (err) {
    console.error(`nexon eval: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

await main();
