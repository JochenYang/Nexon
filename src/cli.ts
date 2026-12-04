#!/usr/bin/env node
import { Agent } from "./agent.js";
import { loadConfig } from "./config.js";
import type { Provider } from "./provider.js";

const args = process.argv.slice(2);
const help = args.includes("--help") || args.includes("-h");

if (args[0] === "web") {
  const { runWeb } = await import("./web.js");
  await runWeb(args.slice(1));
  // The background mode prints an address and ends; the page's own server keeps running in its own process.
  if (args.includes("--background")) process.exit(0);
} else {
  if (help) {
    console.log(`nexon — a minimal agent harness (TypeScript port of the Freehand core)

Usage:
  nexon "task description" [options]
  nexon --task-file path.md [options]
  nexon web [options]        the local page (browser, or the desktop app's service)

Options:
  --session DIR       Session directory (default: ./.nexon-session)
  --config FILE       JSON config file
  --model NAME        Model name (overrides config)
  --workdir DIR       Bash working directory
  --max-turns N       Max loop iterations
  --json-provider     Use non-streaming Chat Completions (for relays without SSE)
  --resume            Continue an existing session (default: refuse to overwrite)
  --quiet             Suppress event log on stderr
  -h, --help          Show this help

Web options:
  nexon web                  start it and open the browser
  nexon web --port N         listen on a given port (default: any free one)
  nexon web --no-open        print the address instead of opening a browser
  nexon web --background     use the service running in the background, or start one
  nexon web --json           print the address as one JSON line

Config keys (JSON): model, apiBase, apiKeyEnv, workdir, bashTimeoutS,
  toolOutputMaxChars, contextWindow, maxTurns, maxCostUsd, pricing.{input,output,cachedInput}
Key is read from the env var named by apiKeyEnv (never stored in config).`);
    process.exit(0);
  }

  const val = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };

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
    console.error("nexon: no task given. See --help.");
    process.exit(2);
  }

  const quiet = args.includes("--quiet");
  const useJson = args.includes("--json-provider");
  const cfgPath = val("--config");
  const cfg = loadConfig(cfgPath);
  const override: Record<string, unknown> = {};
  if (val("--model")) override.model = val("--model");
  if (val("--workdir")) override.workdir = val("--workdir");
  if (val("--max-turns")) {
    const n = Number(val("--max-turns"));
    if (!Number.isFinite(n) || n < 1) {
      console.error("nexon: --max-turns must be a positive integer");
      process.exit(2);
    }
    override.maxTurns = n;
  }

  const sessionDir = val("--session") ?? "./.nexon-session";
  const resume = args.includes("--resume");
  const agent = new Agent({
    sessionDir,
    task,
    configPath: cfgPath,
    configOverride: override,
    useJsonProvider: useJson,
    resume,
    onEvent: (kind, data) => {
      if (quiet) return;
      if (kind === "model_call" || kind === "done" || kind === "error" || kind === "context_edit") {
        console.error(`[nexon:${kind}]`, JSON.stringify(data));
      } else if (kind === "tool") {
        const d = data as { command?: string };
        console.error(`[nexon:tool] $ ${(d.command ?? "").slice(0, 160)}`);
      }
    },
  });

  const result = await agent.run();
  process.stdout.write(result.reply + "\n");
  if (!quiet) {
    console.error(`\n[nexon] status=${result.status} turns=${result.meta.turn} bash=${result.meta.bashCalls} edits=${result.meta.transcriptEdits} cost=$${result.meta.costUsd.toFixed(4)}`);
  }
}
