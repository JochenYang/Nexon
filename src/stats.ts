import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveNexonHome } from "./profile.js";

/**
 * Numbers summed across every session folder under `<home>/sessions`.
 *
 * Where the counts come from (the harness persists less than it knows):
 * - `info.json` holds `asked` (messages the person sent) and `turns` (model
 *   calls) — the only two counters the controller writes back to disk.
 * - `log/journal.jsonl` holds one `tool` event per finished tool call, so bash
 *   calls are counted from it; each `turn_end` carries the cumulative
 *   `commands` / `model_calls` / `cost` in its `state`, used as a fallback and
 *   as the cost source.
 * - Token usage is not persisted by the core. A session folder may carry an
 *   optional `usage.json` (`inputTokens`, `outputTokens`, `cachedTokens`,
 *   `costUsd`) written by a caller that does have the counts; when absent the
 *   token fields stay 0 rather than being guessed.
 *
 * A session folder whose `info.json` is missing or malformed is skipped and
 * counted in `errors`; a malformed `usage.json` is counted too but the session
 * still contributes its other counters. One bad folder never aborts the scan.
 */
export interface StatsSummary {
  sessions: number;
  turns: number;
  modelCalls: number;
  commands: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  projects: { path: string; sessions: number }[];
  firstAt: number | null;
  lastAt: number | null;
  errors: number;
}

interface JournalCounts {
  bash: number;
  stateCommands: number;
  stateModelCalls: number;
  stateCost: number;
  users: number;
}

interface UsageCounts {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
}

type JsonRead = { ok: true; value: unknown } | { ok: false; missing: boolean };

function nexonHome(home?: string): string {
  return home ?? resolveNexonHome();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Counters are non-negative integers; anything else (string, negative, NaN) is 0. */
function asCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asTime(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function readJson(file: string): JsonRead {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    return { ok: false, missing: (err as NodeJS.ErrnoException).code === "ENOENT" };
  }
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, missing: false };
  }
}

/**
 * Count what the session's journal already recorded. A half-written last line
 * is normal while a turn runs, so unparsable lines are ignored on purpose.
 */
function scanJournal(file: string): JournalCounts {
  const out: JournalCounts = { bash: 0, stateCommands: 0, stateModelCalls: 0, stateCost: 0, users: 0 };
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return out;
  }
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(event)) continue;
    const type = asText(event.type);
    if (type === "user") {
      out.users++;
      continue;
    }
    if (type === "tool") {
      if (asText(event.name) === "bash") out.bash++;
      continue;
    }
    if (type !== "turn_end" || !isRecord(event.state)) continue;
    const state = event.state;
    // These state fields are cumulative; keep the largest value seen so a
    // truncated or reordered journal still yields the session's total.
    out.stateCommands = Math.max(out.stateCommands, asCount(state.commands));
    out.stateModelCalls = Math.max(out.stateModelCalls, asCount(state.model_calls));
    const cost = asText(state.cost); // formatted as "$0.1234" by the controller
    if (cost.startsWith("$")) {
      const parsed = Number(cost.slice(1));
      if (Number.isFinite(parsed) && parsed > 0) out.stateCost = Math.max(out.stateCost, parsed);
    }
  }
  return out;
}

/** Optional per-session usage file: `null` when absent, `"invalid"` when unusable. */
function readUsage(file: string): UsageCounts | null | "invalid" {
  const parsed = readJson(file);
  if (!parsed.ok) return parsed.missing ? null : "invalid";
  if (!isRecord(parsed.value)) return "invalid";
  const value = parsed.value;
  return {
    inputTokens: asCount(value.inputTokens),
    outputTokens: asCount(value.outputTokens),
    cachedTokens: asCount(value.cachedTokens),
    costUsd: typeof value.costUsd === "number" && Number.isFinite(value.costUsd) && value.costUsd >= 0 ? value.costUsd : 0,
  };
}

export function collectStats(home?: string): StatsSummary {
  const root = nexonHome(home);
  const sessionsDir = path.join(root, "sessions");
  const summary: StatsSummary = {
    sessions: 0, turns: 0, modelCalls: 0, commands: 0,
    inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0,
    projects: [], firstAt: null, lastAt: null, errors: 0,
  };
  const projects = new Map<string, number>();

  let names: string[];
  try {
    names = fs.readdirSync(sessionsDir);
  } catch {
    return summary;
  }

  for (const name of names) {
    const dir = path.join(sessionsDir, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(dir);
    } catch {
      continue;
    }
    // A link named like a session is not a session folder; never follow it.
    if (!stat.isDirectory()) continue;

    const info = readJson(path.join(dir, "info.json"));
    if (!info.ok || !isRecord(info.value)) {
      summary.errors++;
      continue;
    }
    const record = info.value;
    summary.sessions++;

    const journal = scanJournal(path.join(dir, "log", "journal.jsonl"));
    summary.turns += asCount(record.asked) || journal.users;
    summary.modelCalls += asCount(record.turns) || journal.stateModelCalls;
    summary.commands += journal.bash || journal.stateCommands;

    const usage = readUsage(path.join(dir, "usage.json"));
    if (usage === "invalid") {
      summary.errors++;
    } else if (usage) {
      summary.inputTokens += usage.inputTokens;
      summary.outputTokens += usage.outputTokens;
      summary.cachedTokens += usage.cachedTokens;
      summary.costUsd += usage.costUsd;
    } else {
      summary.costUsd += journal.stateCost;
    }

    const project = asText(record.project) || asText(record.cwd) || "(unknown)";
    projects.set(project, (projects.get(project) ?? 0) + 1);

    const created = asTime(record.created) ?? (stat.birthtimeMs || stat.mtimeMs);
    const updated = asTime(record.updated) ?? stat.mtimeMs;
    if (created > 0) summary.firstAt = summary.firstAt === null ? created : Math.min(summary.firstAt, created);
    if (updated > 0) summary.lastAt = summary.lastAt === null ? updated : Math.max(summary.lastAt, updated);
  }

  summary.projects = [...projects]
    .map(([projectPath, sessions]) => ({ path: projectPath, sessions }))
    .sort((a, b) => b.sessions - a.sessions || a.path.localeCompare(b.path));
  // Four decimals is the precision the cost estimate is meaningful at.
  summary.costUsd = Number(summary.costUsd.toFixed(4));
  return summary;
}

const LABEL_WIDTH = 14;

function pad(label: string): string {
  return label.padEnd(LABEL_WIDTH);
}

function group(value: number): string {
  return value.toLocaleString("en-US");
}

/** UTC so the report does not change with the machine's time zone. */
function formatTime(ms: number | null): string {
  return ms === null ? "-" : new Date(ms).toISOString().slice(0, 16).replace("T", " ");
}

export function renderStats(summary: StatsSummary): string {
  const lines = [
    "Nexon session stats",
    `${pad("Sessions")}${group(summary.sessions)}`,
    `${pad("Turns")}${group(summary.turns)}`,
    `${pad("Model calls")}${group(summary.modelCalls)}`,
    `${pad("Commands")}${group(summary.commands)}`,
    `${pad("Tokens")}${group(summary.inputTokens)} in / ${group(summary.outputTokens)} out (${group(summary.cachedTokens)} cached)`,
    `${pad("Cost")}$${summary.costUsd.toFixed(4)}`,
    `${pad("Projects")}${group(summary.projects.length)}`,
  ];
  for (const project of summary.projects) {
    lines.push(`  ${project.path}  ${group(project.sessions)}`);
  }
  lines.push(
    `${pad("First")}${formatTime(summary.firstAt)}`,
    `${pad("Last")}${formatTime(summary.lastAt)}`,
    `${pad("Errors")}${group(summary.errors)}`,
  );
  return lines.join("\n");
}
