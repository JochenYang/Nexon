#!/usr/bin/env node
import path from "node:path";
import { Agent } from "./agent.js";
import { loadConfig } from "./config.js";
import { listHooks, type HookSpec } from "./hooks.js";
import { isScratch, nexonHome, recordTamper, trustedFile } from "./session.js";
import { scheduledMode, unattendedVerdict } from "./scheduler.js";
import {
  homeInsideWorkdir,
  pinNexonDir,
  resolveUnattendedTrust,
  unattendedHooks,
  workdirContainsHome,
  type NexonDirPin,
} from "./unattended.js";
import { oneLine } from "./text.js";
import type { Config } from "./types.js";

const args = process.argv.slice(2);
const has = (flag: string): boolean => args.includes(flag);
const val = (flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const help = has("--help") || has("-h");

function usage(): string {
  return `nexon — a minimal agent harness that leaves the decisions to the model

Usage:
  nexon "task description" [options]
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
  --config FILE       JSON config file
  --model NAME        Model name (overrides config)
  --workdir DIR       Bash working directory
  --max-turns N       Max loop iterations
  --json-provider     Use non-streaming Chat Completions (for relays without SSE)
  --resume            Continue an existing session (default: refuse to overwrite)
  --trust             Trust the working directory and continue without asking
  --quiet             Suppress event log on stderr
  -h, --help          Show this help

Exit codes:
  0  success
  1  stopped (for example, the project's .nexon/ changed during the run)
  2  invalid usage
  3  the folder was refused (not trusted, quarantined after a tamper, or its .nexon/ could not be checked)
  4  the tamper was detected but its record could not be written; remove <NEXON_HOME>/trusted.json by hand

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

if (args[0] === "web") {
  const { runWeb } = await import("./web.js");
  await runWeb(args.slice(1));
  // The background mode prints an address and ends; the page's own server keeps running in its own process.
  // A handshake that failed has already said why, and must not leave exit status 0 behind.
  if (args.includes("--background")) process.exit(process.exitCode ?? 0);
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

  let task = val("--task");
  if (!task) {
    const tf = val("--task-file");
    if (tf) {
      const fs = await import("node:fs");
      task = fs.readFileSync(tf, "utf8");
    } else {
      const positional = args.filter((a) => !a.startsWith("-") && a !== val("--session") && a !== val("--config") && a !== val("--model") && a !== val("--workdir") && a !== val("--max-turns"));
      task = positional[0];
    }
  }
  if (!task) {
    const { tuiAvailable, startTui } = await import("./tui.js");
    if (tuiAvailable()) {
      const { code } = await startTui({
        cwd: process.cwd(),
        sessionDir: val("--session"),
        home: process.env.NEXON_HOME,
        model: val("--model"),
      });
      process.exitCode = code;
    } else {
      console.error("nexon: no task given. See --help.");
      process.exitCode = 2;
    }
  } else {
    await runTask(task);
  }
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

/** The one-off task path: one agent loop, its reply on stdout. */
async function runTask(task: string): Promise<void> {
  const quiet = args.includes("--quiet");
  const useJson = args.includes("--json-provider");
  const cfgPath = val("--config");
  const override: Partial<Config> = {};
  if (val("--model")) override.model = val("--model");
  if (val("--workdir")) override.workdir = val("--workdir");
  if (val("--max-turns")) {
    const n = Number(val("--max-turns"));
    if (!Number.isFinite(n) || n < 1) {
      console.error("nexon: --max-turns must be a positive integer");
      process.exitCode = 2;
      return;
    }
    override.maxTurns = n;
  }

  // The folder the agent will actually run in, computed the same way `Agent` computes it:
  // `--workdir` overrides the config file's `workdir`, which overrides the process folder. The
  // trust gate and the command gate must judge that folder, not wherever the CLI was started.
  const effective = { ...loadConfig(cfgPath), ...override };
  const cwd = path.resolve(effective.workdir);
  const home = nexonHome();

  // NEXON_HOME holds the trust list, the quarantine list and the user's hooks. If the model can reach
  // it from the working directory, it can re-trust its own folder or edit the guard it must obey.
  // A scratch folder (`<home>/workspaces/...`) always sits inside NEXON_HOME by construction, so it
  // is exempt from that reverse check; it is still refused when the workdir contains NEXON_HOME.
  const overlaps = isScratch(cwd, home)
    ? workdirContainsHome(home, cwd)
    : homeInsideWorkdir(home, cwd);
  if (overlaps) {
    console.error(
      `nexon: NEXON_HOME ("${oneLine(home)}") overlaps the working directory ("${oneLine(cwd)}"), so a model could `
      + `rewrite the trust and settings files there. Set NEXON_HOME to a folder outside "${oneLine(cwd)}" and try again.`,
    );
    process.exitCode = 3;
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
    process.exitCode = 3;
    return;
  }

  let pin: NexonDirPin;
  let hookSpecs: HookSpec[];
  try {
    ({ pin, specs: hookSpecs } = prepare(trust.trusted));
  } catch (err) {
    console.error(`nexon: ${oneLine(err instanceof Error ? err.message : String(err))}`);
    process.exitCode = 3;
    return;
  }

  const sessionDir = val("--session") ?? path.join(cwd, ".nexon-session");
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
  agent = new Agent({
    sessionDir,
    task,
    configPath: cfgPath,
    configOverride: override,
    useJsonProvider: useJson,
    resume,
    hooks,
    onEvent: (kind, data) => {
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
  // Nobody is at the screen: the scheduled permission mode decides, and anything it would ask
  // about is refused.
  agent.setGate(async (command) => unattendedVerdict(command, scheduledMode(home), cwd));

  const result = await agent.run();
  if (tampered !== null) {
    // A half-finished answer must not look like a complete one.
    console.error(`nexon: Stopped: the project's .nexon/ changed during the run (${oneLine(tampered)}).`);
    if (tamperRecordFailure !== null) {
      console.error(
        `nexon: ${oneLine(tamperRecordFailure)}. The folder may still be listed as trusted; `
        + `remove "${oneLine(trustedFile(home))}" by hand before running Nexon here again.`,
      );
      process.exitCode = 4;
      return;
    }
    process.exitCode = 1;
    return;
  }
  process.stdout.write(result.reply + "\n");
  if (!quiet) {
    console.error(`\n[nexon] status=${result.status} turns=${result.meta.turn} bash=${result.meta.bashCalls} edits=${result.meta.transcriptEdits} cost=$${result.meta.costUsd.toFixed(4)}`);
  }
}
