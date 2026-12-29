#!/usr/bin/env node
/**
 * Aggregate quality-gate entry point.
 *
 * Usage:
 *   node scripts/run-gates.mjs [gate...] [--only a,b] [--list] [--list --json]
 *
 * Behavior:
 * - `--list` prints every gate (one `name<TAB>description` line, or JSON with `--json`).
 * - Gate names select and order the gates to run; no names runs the whole registry.
 * - Gates run one at a time in an isolated child process (or a built-in check), and the run
 *   stops at the first failure.
 * - Exit codes: 0 all selected gates passed, 1 a gate failed, 2 usage/unknown gate.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { checkDependencyDeclarations, checkDependencyPins } from "./check-deps.mjs";
import { checkStructure } from "./check-structure.mjs";

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const node = process.execPath;
const tscBin = path.join(rootDir, "node_modules", "typescript", "bin", "tsc");
const tsxCli = path.join(rootDir, "node_modules", "tsx", "dist", "cli.mjs");

export class GateUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "GateUsageError";
  }
}

/**
 * Static invariants that are cheap to check and guard wiring between the gate scripts and the
 * kernel entry points they exercise.
 */
export function runStaticInvariants(root = rootDir) {
  const issues = [];
  const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

  const config = read("src/config.ts");
  for (const symbol of ["validateConfig", "CONFIG_CATALOG"]) {
    if (!new RegExp(`export\\s+(?:function|const)\\s+${symbol}\\b`).test(config)) {
      issues.push(`src/config.ts must export ${symbol}`);
    }
  }

  const perf = read("scripts/perf-gate.mjs");
  if (!/process\.hrtime\.bigint\(\)/.test(perf)) {
    issues.push("scripts/perf-gate.mjs must time workloads with process.hrtime.bigint()");
  }
  if (!/spawnSync/.test(perf)) {
    issues.push("scripts/perf-gate.mjs must run each benchmark path in an independent child process");
  }

  return issues;
}

export const GATES = Object.freeze([
  {
    name: "static",
    description: "Static invariants: config catalog/validation exports and perf gate isolation",
    run() {
      const issues = runStaticInvariants();
      if (issues.length > 0) return { ok: false, exitCode: 1, message: issues.join("; ") };
      return { ok: true, exitCode: 0 };
    },
  },
  {
    name: "types",
    description: "Core TypeScript type check (tsc --noEmit)",
    command: [node, tscBin, "-p", "tsconfig.json", "--noEmit"],
  },
  {
    name: "config-validation",
    description: "Config validation, defaults and catalog tests",
    command: [node, tsxCli, "--test", "tests/config-validation.test.ts"],
  },
  {
    name: "harness-gates",
    description: "Gate scripts tests (run-gates and perf-gate)",
    command: [node, tsxCli, "--test", "tests/harness-gates.test.ts"],
  },
  {
    name: "deps",
    description: "Source imports are declared in package.json dependencies",
    run() {
      const issues = checkDependencyDeclarations(rootDir);
      if (issues.length > 0) return { ok: false, exitCode: 1, message: issues.join("; ") };
      return { ok: true, exitCode: 0 };
    },
  },
  {
    name: "deps-pinned",
    description: "Dependency specifiers use explicit pinned versions",
    run() {
      const issues = checkDependencyPins(rootDir);
      if (issues.length > 0) return { ok: false, exitCode: 1, message: issues.join("; ") };
      return { ok: true, exitCode: 0 };
    },
  },
  {
    name: "structure",
    description: "Structure rules: UI controls and colors, renderer and kernel boundaries, Electron preferences, explicit any",
    run() {
      const issues = checkStructure(rootDir);
      if (issues.length > 0) {
        return {
          ok: false,
          exitCode: 1,
          message: issues.map((issue) => `${issue.file}:${issue.line}:${issue.column} ${issue.ruleId}`).join("; "),
        };
      }
      return { ok: true, exitCode: 0 };
    },
  },
]);

function splitNames(value) {
  return value.split(",").map((name) => name.trim()).filter(Boolean);
}

function parseArgs(argv) {
  const parsed = { list: false, json: false, help: false, names: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--list") {
      parsed.list = true;
    } else if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else if (arg === "--only") {
      const value = argv[++i];
      if (!value) throw new GateUsageError("--only requires one or more comma-separated gate names");
      parsed.names.push(...splitNames(value));
    } else if (arg.startsWith("--only=")) {
      const value = arg.slice("--only=".length);
      if (!value) throw new GateUsageError("--only requires one or more comma-separated gate names");
      parsed.names.push(...splitNames(value));
    } else if (arg.startsWith("-")) {
      throw new GateUsageError(`Unknown option: ${arg}`);
    } else {
      parsed.names.push(...splitNames(arg));
    }
  }
  return parsed;
}

function selectGates(names, gates) {
  const unique = [...new Set(names)];
  if (unique.length === 0) return [...gates];
  const byName = new Map(gates.map((gate) => [gate.name, gate]));
  const unknown = unique.filter((name) => !byName.has(name));
  if (unknown.length > 0) {
    throw new GateUsageError(
      `Unknown gate${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}. Available: ${gates.map((gate) => gate.name).join(", ")}`,
    );
  }
  return unique.map((name) => byName.get(name));
}

function executeGate(gate, { cwd, spawn, stdio }) {
  try {
    if (typeof gate.run === "function") {
      const outcome = gate.run();
      if (outcome === false) return { ok: false, exitCode: 1 };
      if (outcome && typeof outcome === "object") {
        const exitCode = outcome.exitCode ?? (outcome.ok === false ? 1 : 0);
        return {
          ok: outcome.ok !== false && exitCode === 0,
          exitCode,
          message: outcome.message,
        };
      }
      return { ok: true, exitCode: 0 };
    }
    if (!Array.isArray(gate.command) || gate.command.length === 0) {
      return { ok: false, exitCode: 1, message: `gate "${gate.name}" has neither run() nor command` };
    }
    const [command, ...args] = gate.command;
    const result = spawn(command, args, {
      cwd: gate.cwd ?? cwd,
      env: process.env,
      stdio,
    });
    if (result.error) {
      return { ok: false, exitCode: result.status ?? undefined, message: result.error.message };
    }
    return { ok: result.status === 0, exitCode: result.status ?? undefined };
  } catch (err) {
    return { ok: false, exitCode: 1, message: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Run selected gates by name, stopping after the first failure.
 * `log`/`error` and `spawn`/`stdio` are injectable so tests can drive the aggregation contract.
 */
export function runGates(options = {}) {
  const {
    names = [],
    gates = GATES,
    cwd = rootDir,
    spawn = spawnSync,
    stdio = "inherit",
    log = (line) => console.log(line),
    error = (line) => console.error(line),
  } = options;

  const selected = selectGates(names, gates);
  const ran = [];
  let failed = null;

  for (const gate of selected) {
    log(`RUN ${gate.name}`);
    const result = executeGate(gate, { cwd, spawn, stdio });
    ran.push({ name: gate.name, ok: result.ok, exitCode: result.exitCode });
    if (!result.ok) {
      failed = { name: gate.name, exitCode: result.exitCode, message: result.message };
      const code = result.exitCode === undefined ? "" : ` (exit ${result.exitCode})`;
      const detail = result.message ? `: ${result.message}` : "";
      error(`FAIL ${gate.name}${code}${detail}`);
      break;
    }
    log(`PASS ${gate.name}`);
  }

  const skipped = selected.slice(ran.length).map((gate) => gate.name);
  if (failed) {
    error(`gates: ${ran.length - 1} passed, 1 failed, ${skipped.length} not run`);
  } else {
    log(`gates: ${ran.length} passed`);
  }

  return {
    ok: failed === null,
    exitCode: failed ? 1 : 0,
    ran,
    failed: failed ? failed.name : null,
    failedGate: failed,
    skipped,
  };
}

function printUsage() {
  console.log([
    "usage: node scripts/run-gates.mjs [gate...] [--only a,b] [--list] [--json]",
    "exit codes: 0 passed, 1 gate failed, 2 usage error / unknown gate",
  ].join("\n"));
}

export function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    if (err instanceof GateUsageError) {
      console.error(err.message);
      return 2;
    }
    throw err;
  }

  if (parsed.help) {
    printUsage();
    return 0;
  }
  if (parsed.list) {
    if (parsed.json) {
      console.log(JSON.stringify(GATES.map((gate) => ({ name: gate.name, description: gate.description })), null, 2));
    } else {
      for (const gate of GATES) console.log(`${gate.name}\t${gate.description}`);
    }
    return 0;
  }

  try {
    const result = runGates({ names: parsed.names });
    return result.exitCode;
  } catch (err) {
    if (err instanceof GateUsageError) {
      console.error(err.message);
      return 2;
    }
    throw err;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exitCode = 1;
  }
}
