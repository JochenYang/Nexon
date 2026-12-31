#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { Agent } from "./agent.js";
import { loadConfig, loadHomeConfig } from "./config.js";
import { isReasoningChoice } from "./types.js";
import { listHooks, type HookSpec } from "./hooks.js";
import { atomicWriteText, loadSettings, nexonHome, recordTamper, trustedFile } from "./session.js";
import { resolveSubagent, effectiveSubagentTools, subagentToolsFor, SUBAGENT_EXECUTE_CEILING, SUBAGENT_IDENTITY } from "./subagents.js";
import { globalInstructionsPrompt, instructionPrompt, listInstructions } from "./instructions.js";
import { scheduledMode, unattendedGate } from "./scheduler.js";
import {
  pinNexonDir,
  resolveUnattendedTrust,
  unattendedHooks,
  workdirOverlapsHome,
  type NexonDirPin,
} from "./unattended.js";
import { oneLine } from "./text.js";
import { applyCliProfile } from "./profile.js";
import { redactSecrets } from "./memory.js";
import {
  appendTraceLine, newSubagentId, stopPath, SUBAGENT_ID, tracePath, TRACED_EVENTS, writeRun,
  type SubagentRun, type SubagentStatus,
} from "./subagent-runs.js";
import {
  EXIT_CODES, makeExecEvent, makeExecResult, mapExecEvent, newExecId, serializeExecLine,
  validateExecOutput, validateExecSchema,
  type ExecError, type ExecErrorCode, type ExecResult, type ExecResultInit, type ExecStatus, type ExecUsage,
} from "./exec-protocol.js";
import type { Config, RunResult } from "./types.js";

// A named profile selects an isolated state directory before anything reads Nexon's home.
// An invalid name is a usage error and never falls back to the default profile.
const profileResult = applyCliProfile(process.argv.slice(2));
if (!profileResult.ok) {
  console.error(`nexon: ${oneLine(profileResult.error ?? "invalid profile")}`);
  process.exit(2);
}
const rawArgs = profileResult.argv;
/** `nexon exec` is the explicit machine-run entry point; it never opens the TUI. */
const execCommand = rawArgs[0] === "exec";
const args = execCommand ? rawArgs.slice(1) : rawArgs;
const has = (flag: string): boolean => args.includes(flag);
const val = (flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const help = has("--help") || has("-h");

type OutputFormat = "text" | "json" | "stream-json";

interface OutputOptions {
  ok: boolean;
  format: OutputFormat;
  error?: string;
  schema?: { present: boolean; raw?: string };
  lastMessagePath?: string;
}

const VALUE_FLAGS = new Set([
  "--task", "--task-file", "--session", "--config", "--model", "--workdir", "--max-turns", "--subagent",
  "--output-format", "--output-schema", "--output-last-message",
]);

/** Read a value-taking flag and distinguish "absent" from "present with no value". */
function flagOption(flag: string): { present: boolean; value: string | undefined } {
  const i = args.indexOf(flag);
  if (i < 0) return { present: false, value: undefined };
  const next = args[i + 1];
  if (next === undefined || next.startsWith("--")) return { present: true, value: undefined };
  return { present: true, value: next };
}

function positionalArgs(): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("-")) {
      if (VALUE_FLAGS.has(arg)) i += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

function parseOutputOptions(): OutputOptions {
  const formatOption = flagOption("--output-format");
  let format: OutputFormat = "text";
  if (formatOption.present) {
    if (formatOption.value === undefined) {
      return { ok: false, format, error: "--output-format requires a value: text, json or stream-json" };
    }
    if (formatOption.value !== "text" && formatOption.value !== "json" && formatOption.value !== "stream-json") {
      return { ok: false, format, error: `--output-format must be text, json or stream-json (got "${oneLine(formatOption.value)}")` };
    }
    format = formatOption.value;
  }
  const schemaOption = flagOption("--output-schema");
  if (schemaOption.present && schemaOption.value === undefined) {
    return { ok: false, format, error: "--output-schema requires a schema path or inline JSON" };
  }
  const lastMessageOption = flagOption("--output-last-message");
  if (lastMessageOption.present && lastMessageOption.value === undefined) {
    return { ok: false, format, error: "--output-last-message requires a file path" };
  }
  return {
    ok: true,
    format,
    schema: schemaOption.present ? { present: true, raw: schemaOption.value } : { present: false },
    lastMessagePath: lastMessageOption.present && lastMessageOption.value !== undefined
      ? path.resolve(lastMessageOption.value)
      : undefined,
  };
}

function outputFlagsPresent(): boolean {
  return args.includes("--output-format") || args.includes("--output-schema") || args.includes("--output-last-message");
}

/** Report a pre-run failure; machine formats also get a complete result envelope on stdout. */
function reportUsageFailure(output: OutputOptions, message: string, exitCode = EXIT_CODES.USAGE, errorCode: ExecErrorCode = "usage_error"): void {
  console.error(`nexon: ${oneLine(message)}`);
  if (output.format !== "text") {
    const now = Date.now();
    process.stdout.write(serializeExecLine(makeExecResult({
      runId: newExecId("run"),
      sessionId: null,
      turnId: null,
      status: "error",
      ok: false,
      output: "",
      error: { code: errorCode, message },
      durationMs: 0,
      exitCode,
      startedAt: new Date(now).toISOString(),
    })));
  }
  process.exitCode = exitCode;
}

function usage(): string {
  return `nexon — a personal agent harness: autonomous execution, steered by you

Usage:
  nexon "task description" [options]
  nexon exec "task description" [options]   non-interactive machine run (never opens the TUI)
  nexon --task "one word"   [options]   (a single bare word is read as a command name)
  nexon --task-file path.md [options]
  nexon                     interactive terminal UI (when on a TTY)
  nexon web [options]       the local page (browser, or the desktop app's service)
  nexon stats [--json]      session counters across every session folder
  nexon doctor [--network] [--json]
                            environment checks; exits 1 when a check fails
  nexon gc [--older-than N] [--no-trash] [--include-pinned] [--apply]
                            show (or with --apply run) the session cleanup plan
  nexon update [--offline]  compare the installed version with the registry

Task options:
  --session DIR       Session directory (default: .nexon-session in the working directory)
  --profile NAME      Use an isolated state folder under <NEXON_HOME>/profiles/<name> (or NEXON_PROFILE)
  --config FILE       JSON config file
  --model NAME        Model name (overrides config)
  --subagent NAME     Run this task as the named sub-agent: its model, provider, effort, tools and instructions
  --workdir DIR       Bash working directory
  --max-turns N       Max loop iterations per message (0 = no limit)
  --json-provider     Use non-streaming Chat Completions (for relays without SSE)
  --resume            Continue an existing session (default: refuse to overwrite)
  --output-format FMT text (default), json (one result envelope) or stream-json (JSONL events + result)
  --output-schema X   JSON Schema path or inline JSON; the final answer must be valid JSON matching it
  --output-last-message FILE
                      atomically write the final answer to FILE
  --trust             Trust the working directory and continue without asking
  --quiet             Suppress event log on stderr
  -h, --help          Show this help

Exit codes:
  0  success
  1  stopped (for example, the project's .nexon/ changed during the run)
  2  invalid usage (including an unreadable or invalid --output-schema)
  3  the folder was refused (not trusted, quarantined after a tamper, or its .nexon/ could not be checked)
  4  the tamper was detected but its record could not be written; remove <NEXON_HOME>/trusted.json by hand
  5  the final answer did not match --output-schema
  6  --output-last-message could not be written

During an unattended run the project's .nexon/ is treated as read-only: hooks.json and
the scripts it calls are pinned before the run starts, and any change stops the whole run.

Web options:
  nexon web                  start it and open the browser
  nexon web --port N         listen on a given port (default: any free one)
  nexon web --no-open        print the address instead of opening a browser
  nexon web --background     use the service running in the background, or start one
  nexon web --json           print the address as one JSON line

Config keys (JSON): model, apiBase, apiKeyEnv, workdir, bashTimeoutS,
  toolOutputMaxChars, contextWindow, maxTurns, maxCostUsd, reasoningEffort,
  pricing.{input,output,cachedInput}
Key is read from the env var named by apiKeyEnv (never stored in config).`;
}

async function runStats(): Promise<number> {
  const { collectStats, renderStats } = await import("./stats.js");
  const summary = collectStats();
  process.stdout.write((has("--json") ? JSON.stringify(summary, null, 2) : renderStats(summary)) + "\n");
  return 0;
}

async function runDoctor(): Promise<number> {
  const { runDoctor: check, renderDoctor } = await import("./doctor.js");
  const checks = await check({ network: has("--network") });
  process.stdout.write((has("--json") ? JSON.stringify(checks, null, 2) : renderDoctor(checks)) + "\n");
  return checks.some((row) => !row.ok) ? 1 : 0;
}

async function runGc(): Promise<number> {
  const { runGc: gc } = await import("./gc.js");
  const raw = val("--older-than");
  let olderThanDays: number | undefined;
  if (raw !== undefined) {
    const days = Number(raw);
    if (!Number.isFinite(days) || days < 0) {
      console.error("nexon gc: --older-than must be a non-negative number of days.");
      return 2;
    }
    olderThanDays = days;
  }
  const apply = has("--apply");
  let plan: ReturnType<typeof gc>;
  try {
    plan = gc({
      olderThanDays,
      includeTrash: !has("--no-trash"),
      keepPinned: !has("--include-pinned"),
      dryRun: !apply,
    });
  } catch (err) {
    console.error(`nexon gc: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const mb = (plan.bytes / 1024 / 1024).toFixed(1);
  console.log(`Nexon gc — ${plan.dryRun ? "dry run (nothing deleted)" : "applied"}`);
  console.log(`${plan.remove.length} folder(s) ${plan.dryRun ? "would be removed" : "removed"}, ${plan.keep} kept, ${mb} MB`);
  for (const row of plan.remove) console.log(`  ${row.path}  (${row.reason})`);
  if (plan.dryRun && plan.remove.length) console.log("Run with --apply to delete.");
  return 0;
}

async function runUpdate(): Promise<number> {
  const { checkUpdate, renderUpdate } = await import("./update.js");
  const info = await checkUpdate({ offline: has("--offline") });
  console.log(renderUpdate(info));
  return 0;
}

/** A bare lowercase first token is a command name, not a task: a typo must not start an agent run. */
const SUBCOMMAND = /^[a-z][a-z0-9-]*$/;

if (execCommand) {
  if (help) {
    console.log(usage());
    process.exit(0);
  }
  await runExec();
} else if (args[0] === "web") {
  const { runWeb } = await import("./web.js");
  await runWeb(args.slice(1));
  // The background mode prints an address and ends; the page's own server keeps running in its own process.
  // With --exit-with-parent this process itself is the server the desktop holds, so it stays alive.
  // A handshake that failed has already said why, and must not leave exit status 0 behind.
  if (args.includes("--background") && !args.includes("--exit-with-parent")) process.exit(process.exitCode ?? 0);
} else if (args[0] === "stats" || args[0] === "doctor" || args[0] === "gc" || args[0] === "update") {
  if (help) {
    console.log(usage());
    process.exit(0);
  }
  const code = args[0] === "stats" ? await runStats()
    : args[0] === "doctor" ? await runDoctor()
      : args[0] === "gc" ? await runGc()
        : await runUpdate();
  // Set the code instead of exiting: a piped stdout must flush first.
  process.exitCode = code;
} else if (args[0] && SUBCOMMAND.test(args[0])) {
  console.error(`nexon: unknown command "${args[0]}". Run nexon --help for the commands.`);
  console.error(`To run a one-word task, pass it explicitly: nexon --task "${args[0]}"`);
  process.exitCode = 2;
} else {
  if (help) {
    console.log(usage());
    process.exit(0);
  }

  // A named sub-agent brings its own provider, while --json-provider forces the legacy transport
  // and drops that choice entirely. Refuse the combination before a task file is even read.
  if (args.includes("--json-provider") && val("--subagent") !== undefined) {
    console.error("nexon: --subagent and --json-provider cannot be used together.");
    process.exitCode = 2;
  } else {
    let task: string | undefined;
    let taskError: string | null = null;
    try {
      task = readTaskFromArgs();
    } catch (err) {
      taskError = err instanceof Error ? err.message : String(err);
    }
    if (taskError !== null) {
      reportUsageFailure(parseOutputOptions(), taskError);
    } else if (!task) {
      if (outputFlagsPresent()) {
        const output = parseOutputOptions();
        reportUsageFailure(output, output.ok ? "no task given. See --help." : (output.error ?? "invalid output options"));
      } else {
        const { tuiAvailable, startTui } = await import("./tui.js");
        if (tuiAvailable()) {
          const { code } = await startTui({
            cwd: process.cwd(),
            sessionDir: val("--session"),
            home: nexonHome(),
            model: val("--model"),
          });
          process.exitCode = code;
        } else {
          console.error("nexon: no task given. See --help.");
          process.exitCode = 2;
        }
      }
    } else {
      await runTask(task);
    }
  }
}

function readTaskFromArgs(): string | undefined {
  let task = val("--task");
  if (!task) {
    const tf = val("--task-file");
    if (tf) {
      task = fs.readFileSync(tf, "utf8");
    } else {
      task = positionalArgs()[0];
    }
  }
  return task;
}

/** `nexon exec`: a non-interactive task run with a structured failure if no task was given. */
async function runExec(): Promise<void> {
  let task: string | undefined;
  let taskError: string | null = null;
  try {
    task = readTaskFromArgs();
  } catch (err) {
    taskError = err instanceof Error ? err.message : String(err);
  }
  if (taskError !== null) {
    reportUsageFailure(parseOutputOptions(), taskError);
    return;
  }
  if (!task) {
    const output = parseOutputOptions();
    reportUsageFailure(output, output.ok ? "no task given. See --help." : (output.error ?? "invalid output options"));
    return;
  }
  await runTask(task);
}

/** Ask once, on a TTY. EOF or a closed stdin resolves to an empty answer, which is a refusal. */
function askTrust(cwd: string): Promise<string> {
  return import("node:readline").then((readline) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    const answer = new Promise<string>((resolve) => {
      let settled = false;
      const finish = (text: string): void => {
        if (settled) return;
        settled = true;
        resolve(text);
      };
      rl.once("close", () => finish(""));
      rl.question(
        `Trust ${oneLine(cwd)}? Nexon will run commands in this directory and read its project configuration. [y/N] `,
        (text) => {
          finish(text);
          rl.close();
        },
      );
    });
    return answer.finally(() => rl.close());
  });
}

/** A non-empty text setting; a hand-edited value of another type is ignored rather than guessed. */
function textSetting(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** The one-off task path: one agent loop, its reply on stdout. */
async function runTask(task: string): Promise<void> {
  const output = parseOutputOptions();
  const format = output.format;
  const quiet = args.includes("--quiet");
  const useJson = args.includes("--json-provider");
  const cfgPath = val("--config");
  const home = nexonHome();
  const settings = loadSettings(home);
  const runId = newExecId("run");
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  let sessionId: string | null = val("--session") ? path.basename(path.resolve(val("--session")!)) : null;
  let turnId: string | null = null;
  let eventSeq = 0;
  let resultEmitted = false;
  const emitResult = (result: ExecResult): void => {
    if (format === "text" || resultEmitted) return;
    resultEmitted = true;
    process.stdout.write(serializeExecLine(result));
  };
  const emitFailureEnvelope = (
    code: ExecErrorCode,
    message: string,
    exitCode: number,
    extra: Partial<ExecResultInit> = {},
    details?: unknown,
  ): void => {
    if (format === "text") return;
    emitResult(makeExecResult({
      runId,
      sessionId,
      turnId,
      status: extra.status ?? "error",
      ok: false,
      output: extra.output ?? "",
      model: extra.model ?? null,
      provider: extra.provider ?? null,
      usage: extra.usage ?? null,
      turns: extra.turns ?? null,
      bashCalls: extra.bashCalls ?? null,
      toolCalls: extra.toolCalls ?? null,
      error: { code, message, ...(details !== undefined ? { details } : {}) },
      exitCode,
      durationMs: Date.now() - startedAtMs,
      startedAt,
    }));
  };
  if (!output.ok) {
    const message = output.error ?? "invalid output options";
    console.error(`nexon: ${oneLine(message)}`);
    emitFailureEnvelope("usage_error", message, EXIT_CODES.USAGE);
    process.exitCode = EXIT_CODES.USAGE;
    return;
  }
  let schemaPresent = false;
  let outputSchema: unknown = undefined;
  if (output.schema?.present) {
    schemaPresent = true;
    const raw = output.schema.raw ?? "";
    let text = raw;
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[") && trimmed !== "true" && trimmed !== "false") {
      try {
        text = fs.readFileSync(path.resolve(raw), "utf8");
      } catch (err) {
        const message = `cannot read output schema "${raw}": ${err instanceof Error ? err.message : String(err)}`;
        console.error(`nexon: ${oneLine(message)}`);
        emitFailureEnvelope("output_schema_invalid", message, EXIT_CODES.USAGE, {}, { reason: "read_failed" });
        process.exitCode = EXIT_CODES.USAGE;
        return;
      }
    }
    try {
      outputSchema = JSON.parse(text);
    } catch (err) {
      const message = `output schema is not valid JSON: ${err instanceof Error ? err.message : String(err)}`;
      console.error(`nexon: ${oneLine(message)}`);
      emitFailureEnvelope("output_schema_invalid", message, EXIT_CODES.USAGE, {}, { reason: "invalid_json" });
      process.exitCode = EXIT_CODES.USAGE;
      return;
    }
    const schemaErrors = validateExecSchema(outputSchema);
    if (schemaErrors.length > 0) {
      const first = schemaErrors[0];
      const message = `invalid output schema at ${first.path}: ${first.message}`;
      console.error(`nexon: ${oneLine(message)}`);
      emitFailureEnvelope("output_schema_invalid", message, EXIT_CODES.USAGE, {}, { errors: schemaErrors });
      process.exitCode = EXIT_CODES.USAGE;
      return;
    }
  }
  // A named sub-agent is resolved before anything else: an unknown name is a usage error, the
  // same way an unknown provider is, and must not start a run on the wrong model.
  const subagentName = val("--subagent");
  const subagent = subagentName === undefined ? null : resolveSubagent(home, subagentName);
  if (subagentName !== undefined && subagent === null) {
    console.error(`nexon: Unknown sub-agent: ${oneLine(subagentName)}. Run nexon --help for the names.`);
    emitFailureEnvelope("usage_error", `Unknown sub-agent: ${oneLine(subagentName)}`, EXIT_CODES.USAGE);
    process.exitCode = EXIT_CODES.USAGE;
    return;
  }
  // Where a spawned run registers itself. An empty or relative value is not a folder: the run then
  // behaves exactly as a one-off command always has.
  const envFolder = process.env.NEXON_SUBAGENTS;
  const subagentFolder = typeof envFolder === "string" && envFolder !== "" && path.isAbsolute(envFolder)
    ? envFolder : undefined;
  const taskLine = oneLine(task);
  // A task file's title line carries its heading marks, which are not part of what was asked.
  const taskDescription = taskLine.replace(/^#{1,6}\s+/, "").slice(0, 200);
  // The person's own `<home>/config.json` is the floor for a task run: the turn cap, recursion
  // depth, timeouts and compaction settings they chose apply here too. An explicit `--config`
  // replaces it rather than being layered on top, so what the caller passed is all there is.
  const override: Partial<Config> = cfgPath ? {} : loadHomeConfig(home);
  // The home file's `model` is not an explicit request: a provider profile's own default model
  // outranks it. It still travels as the fallback, so a run against the home endpoint (no profile,
  // or a profile with no usable model) pairs that endpoint and key with the model written beside
  // them instead of the kernel default.
  const fallbackModel = cfgPath ? undefined : textSetting(override.model);
  if (!cfgPath) delete override.model;
  const explicitModel = val("--model");
  if (explicitModel) {
    override.model = explicitModel;
  } else if (subagent?.model) {
    // The profile names where this sub-agent runs; an explicit --model still wins over it.
    override.model = subagent.model;
  } else {
    // A delegated run may be told to use a cheaper model than the conversation that spawned it.
    // Only this task path reads the setting, so the person's main session is unchanged. The
    // environment wins over the file, so a wrapper can override it for one call.
    const workerModel = textSetting(process.env.NEXON_WORKER_MODEL) ?? textSetting(settings.worker_model);
    if (workerModel) override.model = workerModel;
  }
  // A named sub-agent's provider wins over the worker default; the environment still overrides
  // the saved worker value, and an unnamed run keeps its old behaviour.
  const workerProvider = subagent?.provider
    ?? textSetting(process.env.NEXON_WORKER_PROVIDER)
    ?? textSetting(settings.worker_provider);
  // A sub-agent's own effort is the first choice; `worker_effort` is the built-in general
  // sub-agent's effort and the fallback for an installed one that names none. With neither, the
  // home (or explicit `--config`) file's `reasoningEffort` stays in place as the last resort.
  const subagentEffort = subagent?.effort;
  const workerEffort = textSetting(settings.worker_effort);
  if (subagentEffort) override.reasoningEffort = subagentEffort;
  else if (workerEffort && isReasoningChoice(workerEffort)) override.reasoningEffort = workerEffort;
  if (val("--workdir")) override.workdir = val("--workdir");
  if (val("--max-turns") !== undefined) {
    const n = Number(val("--max-turns"));
    if (!Number.isInteger(n) || n < 0) {
      console.error("nexon: --max-turns must be a non-negative integer (0 = no limit)");
      emitFailureEnvelope("usage_error", "--max-turns must be a non-negative integer (0 = no limit)", EXIT_CODES.USAGE);
      process.exitCode = EXIT_CODES.USAGE;
      return;
    }
    override.maxTurns = n;
  }

  // The folder the agent will actually run in, computed the same way `Agent` computes it:
  // `--workdir` overrides the config file's `workdir`, which overrides the process folder. The
  // trust gate and the command gate must judge that folder, not wherever the CLI was started.
  const effective = { ...loadConfig(cfgPath), ...override };
  const cwd = path.resolve(effective.workdir);

  // NEXON_HOME holds the trust list, the quarantine list and the user's hooks. If the model can reach
  // it from the working directory, it can re-trust its own folder or edit the guard it must obey.
  // The rule is shared with the service's create route and its runtime check, so the three cannot
  // drift; a scratch folder (`<home>/workspaces/...`) is exempt from the reverse direction only.
  const overlaps = workdirOverlapsHome(home, cwd);
  if (overlaps) {
    console.error(
      `nexon: NEXON_HOME ("${oneLine(home)}") overlaps the working directory ("${oneLine(cwd)}"), so a model could `
      + `rewrite the trust and settings files there. Set NEXON_HOME to a folder outside "${oneLine(cwd)}" and try again.`,
    );
    emitFailureEnvelope(
      "folder_refused",
      `NEXON_HOME ("${oneLine(home)}") overlaps the working directory ("${oneLine(cwd)}")`,
      EXIT_CODES.FOLDER_REFUSED,
    );
    process.exitCode = EXIT_CODES.FOLDER_REFUSED;
    return;
  }

  // Pin the project's guard before recording trust and before reading its hooks: a folder whose
  // `.nexon/` cannot be inspected must not be left permanently trusted.
  let prepared: { pin: NexonDirPin; specs: HookSpec[] } | null = null;
  const prepare = (trusted: boolean): { pin: NexonDirPin; specs: HookSpec[] } => {
    if (prepared) return prepared;
    const pin = pinNexonDir(cwd);
    // A scratch folder may run commands without a trust prompt (the overlap gate exempts it from
    // the "home contains the workdir" rule), but its `.nexon/` was not chosen by the person (a
    // previous session's model could have written it): only user hooks run there.
    const specs = listHooks({ cwd, home, trusted })
      .filter((spec) => trusted || spec.scope === "user");
    prepared = { pin, specs };
    return prepared;
  };

  const trust = await resolveUnattendedTrust({
    cwd,
    home,
    trust: has("--trust"),
    // Never wait for input when stdin is not a terminal: a cron job or a pipe has no answerer.
    confirm: process.stdin.isTTY ? () => askTrust(cwd) : undefined,
    beforeTrust: () => { prepare(true); },
  });
  if (!trust.ok) {
    console.error(`nexon: ${oneLine(trust.message)}`);
    emitFailureEnvelope("folder_refused", trust.message, EXIT_CODES.FOLDER_REFUSED);
    process.exitCode = EXIT_CODES.FOLDER_REFUSED;
    return;
  }

  let pin: NexonDirPin;
  let hookSpecs: HookSpec[];
  try {
    ({ pin, specs: hookSpecs } = prepare(trust.trusted));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`nexon: ${oneLine(message)}`);
    emitFailureEnvelope("folder_refused", message, EXIT_CODES.FOLDER_REFUSED);
    process.exitCode = EXIT_CODES.FOLDER_REFUSED;
    return;
  }

  const sessionDir = val("--session") ?? path.join(cwd, ".nexon-session");
  sessionId = path.basename(path.resolve(sessionDir));
  const resume = args.includes("--resume");
  let tampered: string | null = null;
  let tamperRecordFailure: string | null = null;
  let agent: Agent | null = null;
  const hooks = unattendedHooks({
    cwd,
    home,
    specs: hookSpecs,
    pin,
    onTamper: (reason) => {
      tampered = reason;
      // The tampered tree must not become the next run's baseline: quarantine it first, then
      // withdraw trust. The two writes are independent, so a read-only file or a full disk that
      // makes one fail does not skip the other; when both fail, `recordTamper` says so and the
      // person is told which file to remove.
      const recorded = recordTamper(cwd, home, reason);
      tamperRecordFailure = recorded.failure;
      agent?.interrupt();
      agent?.setGate(async () => ({
        deny: `the project's .nexon/ changed during this run (${oneLine(reason)}); no further commands will run`,
      }));
    },
  });
  // Set once the run has registered itself; the events the page draws then go to the trace too,
  // whether or not `--quiet` keeps them off stderr.
  let traceFile: string | null = null;
  /** Set once the run looks for the parent's request that it end; cleared when the run is over. */
  let stopWatch: NodeJS.Timeout | null = null;
  /** Where that request would be, once the run has registered itself. */
  let askedPath: string | null = null;
  /**
   * What the model is thinking, held until the thought is over. The trace keeps a thought the way
   * the conversation's own record keeps one: whole, once, and with anything shaped like a key taken
   * out. A key arrives from the provider in pieces, so there is nothing to take out of the pieces
   * one by one — only the whole thought can be read for one.
   */
  let thought = "";
  let thoughtStartedAt = 0;
  const keepThought = (): void => {
    const whole = thought;
    thought = "";
    if (traceFile === null || !whole) return;
    appendTraceLine(traceFile, "reasoning", { delta: redactSecrets(whole) }, thoughtStartedAt);
  };
  try {
    const inheritedInstructions = subagent?.inheritInstructions && trust.trusted
      ? instructionPrompt(listInstructions(cwd, { trustedRoot: cwd, home }).filter((file) => file.scope !== "every folder"))
      : "";
    const subagentSuffix = subagent
      ? [SUBAGENT_IDENTITY, inheritedInstructions, subagent.instructions.trim()].filter(Boolean).join("\n\n")
      : "";
    const subagentAllowedTools = subagent ? effectiveSubagentTools(subagent) : null;
    agent = new Agent({
      sessionDir,
      task,
      configPath: cfgPath,
      configOverride: override,
      // A one-off CLI run is unattended task work: no conversation review or advisor checks.
      reviewExcluded: true,
      ...(fallbackModel ? { fallbackModel } : {}),
      ...(workerProvider ? { providerId: workerProvider } : {}),
      ...(subagentSuffix ? { promptSuffix: subagentSuffix } : {}),
      globalInstructions: globalInstructionsPrompt(home),
      ...(subagentAllowedTools !== null ? { allowedTools: subagentAllowedTools } : {}),
      ...(subagent ? { allowAgentTool: false } : {}),
      // A registered run shows its long command's output while it runs: that is the progress the
      // parent's page draws. A plain one-off run keeps the environment it always had.
      ...(subagentFolder ? { subagentFolder, progressUpdates: true } : {}),
      useJsonProvider: useJson,
      resume,
      hooks,
      onEvent: (kind, data) => {
        if (format === "stream-json") {
          const mapped = mapExecEvent(kind, data);
          if (mapped !== null) {
            const event = makeExecEvent({
              event: mapped.event,
              runId,
              sessionId,
              turnId,
              seq: ++eventSeq,
              data: mapped.data,
            });
            process.stdout.write(serializeExecLine(event));
          }
        }
        if (traceFile !== null) {
          if (kind === "reasoning") {
            if (!thought) thoughtStartedAt = Date.now() / 1000;
            thought += String((data as { delta?: unknown }).delta ?? "");
          } else if (kind !== "stream") {
            // Anything else the run does means the thought is over. The provider's stream events
            // are left out altogether: each is a piece of something the run's own events say once
            // already, and one arrives between every two pieces of a thought. Of the run's own
            // events only those the page draws are kept: nothing that is not shown is written down.
            keepThought();
            if (TRACED_EVENTS.has(kind)) appendTraceLine(traceFile, kind, data, Date.now() / 1000);
          }
        }
        if (quiet) return;
        if (kind === "model_call" || kind === "done" || kind === "error" || kind === "context_edit") {
          console.error(`[nexon:${kind}]`, JSON.stringify(data));
        } else if (kind === "tool") {
          const d = data as { command?: string };
          // The command is model-generated: a raw ESC/CR would repaint the terminal or forge a log line.
          console.error(`[nexon:tool] $ ${oneLine(d.command ?? "").slice(0, 160)}`);
        }
      },
    });
  } catch (err) {
    // A worker setting names an outside value (an environment variable or settings.json); an unknown
    // or disabled provider must be a readable usage error, not a stack trace.
    const message = err instanceof Error ? err.message : String(err);
    console.error(`nexon: ${oneLine(message)}`);
    emitFailureEnvelope("usage_error", message, EXIT_CODES.USAGE);
    process.exitCode = EXIT_CODES.USAGE;
    return;
  }

  const startedMs = Date.now();
  let registration: SubagentRun | null = null;
  if (subagentFolder !== undefined) {
    const parent = process.env.NEXON_SUBAGENT_PARENT;
    const run: SubagentRun = {
      id: newSubagentId(),
      name: subagentName ?? "general-purpose",
      description: taskDescription,
      tools: subagent ? subagentToolsFor(subagent) : [...SUBAGENT_EXECUTE_CEILING],
      parent: typeof parent === "string" && SUBAGENT_ID.test(parent) ? parent : null,
      pid: process.pid,
      startedAt: startedMs / 1000,
      status: "running",
      endedAt: null,
      durationMs: null,
      toolCalls: null,
      modelCalls: null,
    };
    // Registering is a convenience for the parent, never a condition for the task: a folder that
    // refuses the write leaves a working one-off run, just without a card.
    if (writeRun(subagentFolder, run)) {
      registration = run;
      traceFile = tracePath(subagentFolder, run.id);
      appendTraceLine(traceFile, "task", { text: task }, startedMs / 1000);
      // A run this one spawns names it as its parent. The bash tool reads this environment, so the
      // number travels down without changing the model's view of the command.
      process.env.NEXON_SUBAGENT_PARENT = run.id;
      // The parent ends this run by asking: it writes `<id>.stop` beside the registration, and the
      // run ends itself the way a stopped turn does, with the command it is running. Nothing ends
      // it from outside, so no process number ever has to be trusted — least of all one written in
      // a file, which a command can write. The request is a plain file and nothing else: a folder
      // of that name is not one and is left alone, and nothing that happens while looking for it
      // may end the run — the security review of 2026-12-13 had a folder there crash it.
      const askedFor = stopPath(subagentFolder, run.id);
      askedPath = askedFor;
      let endedByRequest = false;
      stopWatch = setInterval(() => {
        if (endedByRequest) return;
        let asked = false;
        try { asked = fs.lstatSync(askedFor).isFile(); } catch { /* not asked yet */ }
        if (!asked) return;
        endedByRequest = true;
        try { fs.rmSync(askedFor, { force: true }); } catch { /* it could not be taken away; the run still ends */ }
        agent?.interrupt();
      }, 250);
      stopWatch.unref?.();
      if (process.platform !== "win32") {
        // A parent that signals says the same thing as its request file.
        const onSignal = (): void => { agent?.interrupt(); };
        process.once("SIGTERM", onSignal);
        process.once("SIGINT", onSignal);
      }
    }
  }

  const finishRegistration = (status: string, meta: { toolCalls: number; modelCalls: number }): void => {
    // A request that comes now is for a run that is over: the look for it stops, and one that
    // landed between the last look and this moment is taken away with it.
    if (stopWatch !== null) {
      clearInterval(stopWatch);
      stopWatch = null;
    }
    if (askedPath !== null) {
      try { fs.rmSync(askedPath, { force: true }); } catch { /* nothing was asked, or it is not this run's to remove */ }
      askedPath = null;
    }
    // A run stopped while the model was thinking still keeps what it had thought by then.
    keepThought();
    if (registration === null || subagentFolder === undefined) return;
    const endedMs = Date.now();
    const finalStatus: SubagentStatus = status === "done" ? "done"
      : status === "interrupted" ? "interrupted" : "failed";
    writeRun(subagentFolder, {
      ...registration,
      status: finalStatus,
      endedAt: endedMs / 1000,
      durationMs: Math.max(0, endedMs - startedMs),
      toolCalls: meta.toolCalls,
      modelCalls: meta.modelCalls,
    });
    registration = null;
  };

  // Nobody is at the screen: the scheduled permission mode decides, and anything it would ask
  // about is refused.
  agent.setGate(async (command, tool) => unattendedGate(command, scheduledMode(home), cwd, home, tool));

  // A run that throws still says so in its registration before the error goes on.
  turnId = newExecId("turn");
  if (format === "stream-json") {
    const started = makeExecEvent({
      event: "run_started",
      runId,
      sessionId,
      turnId,
      seq: ++eventSeq,
      data: { model: agent.cfg.model, provider: agent.currentProviderId() },
    });
    process.stdout.write(serializeExecLine(started));
  }
  let result: RunResult;
  try {
    result = await agent.run();
  } catch (err) {
    finishRegistration("error", agent.meta);
    const message = err instanceof Error ? err.message : String(err);
    console.error(`nexon: ${oneLine(message)}`);
    emitFailureEnvelope("run_failed", message, EXIT_CODES.RUN_FAILED, {
      model: agent.cfg.model,
      provider: agent.currentProviderId(),
      usage: {
        inputTokens: agent.meta.inputTokens,
        outputTokens: agent.meta.outputTokens,
        cachedTokens: agent.meta.cachedTokens,
        costUsd: agent.meta.costUsd,
        modelCalls: agent.meta.modelCalls,
        toolCalls: agent.meta.toolCalls,
      },
      turns: agent.meta.turn,
      bashCalls: agent.meta.bashCalls,
      toolCalls: agent.meta.toolCalls,
    });
    process.exitCode = EXIT_CODES.RUN_FAILED;
    return;
  }
  finishRegistration(result.status, result.meta);
  const usage: ExecUsage = {
    inputTokens: result.meta.inputTokens,
    outputTokens: result.meta.outputTokens,
    cachedTokens: result.meta.cachedTokens,
    costUsd: result.meta.costUsd,
    modelCalls: result.meta.modelCalls,
    toolCalls: result.meta.toolCalls,
  };
  const model = agent.cfg.model;
  const provider = agent.currentProviderId();
  let exitCode: number = result.status === "done" ? EXIT_CODES.OK : EXIT_CODES.RUN_FAILED;
  let error: ExecError | null = null;
  if (result.status === "interrupted") {
    error = { code: "cancelled", message: "run was interrupted" };
  } else if (result.status !== "done") {
    error = { code: "run_failed", message: `run ended with status ${result.status}`, details: { status: result.status } };
  }
  // The report is the folder's record; the command line is where its absence ends a process.
  // An embedded service session keeps running with the run's own status instead.
  const reportFailure = agent.reportFailure ?? null;
  if (reportFailure !== null) {
    console.error(
      `nexon: the run report at ${oneLine(path.join(sessionDir, "log", "result.md"))} could not be written: `
      + oneLine(reportFailure),
    );
    exitCode = EXIT_CODES.RUN_FAILED;
    if (error === null) error = { code: "run_report_failed", message: `run report could not be written: ${reportFailure}` };
  }
  if (tampered !== null) {
    // A half-finished answer must not look like a complete one.
    console.error(`nexon: Stopped: the project's .nexon/ changed during the run (${oneLine(tampered)}).`);
    if (tamperRecordFailure !== null) {
      console.error(
        `nexon: ${oneLine(tamperRecordFailure)}. The folder may still be listed as trusted; `
        + `remove "${oneLine(trustedFile(home))}" by hand before running Nexon here again.`,
      );
      exitCode = EXIT_CODES.TAMPER_RECORD_FAILED;
      error = { code: "tamper_record_failed", message: tamperRecordFailure };
    } else {
      exitCode = EXIT_CODES.RUN_FAILED;
      error = { code: "tamper_detected", message: `the project's .nexon/ changed during the run (${oneLine(tampered)})` };
    }
    if (format !== "text") {
      emitResult(makeExecResult({
        runId, sessionId, turnId, status: result.status, ok: false, output: result.reply, error,
        model, provider, usage, durationMs: Date.now() - startedAtMs, turns: result.meta.turn,
        bashCalls: result.meta.bashCalls, toolCalls: result.meta.toolCalls, exitCode, startedAt,
      }));
    }
    process.exitCode = exitCode;
    return;
  }
  if (result.status === "done" && reportFailure === null) {
    if (output.lastMessagePath !== undefined) {
      try {
        atomicWriteText(output.lastMessagePath, result.reply);
      } catch (err) {
        const message = `could not write --output-last-message ${oneLine(output.lastMessagePath)}: `
          + (err instanceof Error ? err.message : String(err));
        console.error(`nexon: ${message}`);
        exitCode = EXIT_CODES.OUTPUT_WRITE_FAILED;
        error = { code: "output_write_failed", message };
      }
    }
    if (exitCode === EXIT_CODES.OK && schemaPresent) {
      const validation = validateExecOutput(result.reply, outputSchema);
      if (!validation.ok) {
        const message = "output did not match --output-schema";
        console.error(`nexon: ${message}`);
        exitCode = EXIT_CODES.OUTPUT_SCHEMA_MISMATCH;
        error = { code: "output_schema_mismatch", message, details: { errors: validation.errors } };
      }
    }
  }
  if (format !== "text") {
    emitResult(makeExecResult({
      runId, sessionId, turnId, status: result.status, ok: exitCode === EXIT_CODES.OK && error === null,
      output: result.reply, error, model, provider, usage,
      durationMs: Date.now() - startedAtMs, turns: result.meta.turn,
      bashCalls: result.meta.bashCalls, toolCalls: result.meta.toolCalls,
      exitCode, startedAt,
    }));
    process.exitCode = exitCode;
    return;
  }
  process.stdout.write(result.reply + "\n");
  if (!quiet) {
    console.error(`\n[nexon] status=${result.status} turns=${result.meta.turn} bash=${result.meta.bashCalls} edits=${result.meta.transcriptEdits} cost=$${result.meta.costUsd.toFixed(4)}`);
  }
  process.exitCode = exitCode;
}
