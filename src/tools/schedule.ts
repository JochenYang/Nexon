/**
 * `schedule`: the assistant's view of `<home>/schedules.json`.
 *
 * Three actions only: list, create, run (run it now). Removing a schedule stays on the settings
 * page, where the person can see the whole list before acting. Everything that decides whether a
 * job may run later is the scheduler's own rule; this tool validates the one thing a model can get
 * wrong before a job is stored — the working folder — and reports the reason in the service's own
 * English.
 */

import { checkWorkdirPath, isScratch, isTrusted } from "../session.js";
import { workdirOverlapsHome } from "../unattended.js";
import { nextCronTime, parseCron, type Scheduler } from "../scheduler.js";

const MAX_LIST_ROWS = 50;
const MAX_ROW_CHARS = 400;
/** A schedule the model creates runs at most this often: every run is a whole agent turn. */
export const MIN_TOOL_INTERVAL_MINUTES = 5;

export const SCHEDULE_TOOL = {
  type: "function",
  function: {
    name: "schedule",
    description:
      "Manage the scheduled prompts on this machine. "
      + "`list` shows them; `create` adds one with a five-field cron expression or an interval in minutes (exactly one), "
      + "an optional working folder, and optional delivery of the prompt and final reply into this assistant conversation; "
      + "`run` starts one now. Removing a schedule is done on the settings page, not here. "
      + "A working folder must be a trusted folder or a scratch workspace, and must not overlap Nexon's home folder.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "create", "run"], description: "What to do." },
        prompt: { type: "string", description: "The prompt to run, for create." },
        cron: { type: "string", description: "A five-field cron expression, for create." },
        everyMinutes: { type: "integer", description: "An interval in minutes, for create." },
        workdir: {
          type: "string",
          description: "The folder the run works in; defaults to the assistant's own workspace.",
        },
        deliver: {
          type: "string",
          enum: ["assistant"],
          description: "Set to `assistant` to append the prompt and the final reply to this conversation.",
        },
        id: { type: "string", description: "The schedule id, for run." },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
};

export interface ScheduleToolOptions {
  /** The hub's scheduler; absent in a session that does not own one. */
  scheduler?: Scheduler;
  home: string;
  /** Where a create without a workdir runs: the assistant's own scratch folder. */
  defaultWorkdir: string;
}

export interface ScheduleToolOutcome {
  ok: boolean;
  text: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function refuse(reason: string): ScheduleToolOutcome {
  return { ok: false, text: `[schedule] ${reason}` };
}

function clip(text: string, maxChars = MAX_ROW_CHARS): string {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length <= maxChars ? flat : `${flat.slice(0, Math.max(0, maxChars - 1))}…`;
}

function when(at: number | null): string {
  return at === null || !Number.isFinite(at) ? "not planned" : new Date(at).toISOString();
}

function timing(job: { cron: string | null; everyMinutes: number | null }): string {
  return job.cron ? `cron ${job.cron}` : `every ${job.everyMinutes} min`;
}

/** Run one schedule-tool call. A malformed argument is a readable refusal, never an exception. */
export function runScheduleTool(args: unknown, options: ScheduleToolOptions): ScheduleToolOutcome {
  if (!isRecord(args)) return refuse("arguments must be an object.");
  const scheduler = options.scheduler;
  if (!scheduler) return refuse("scheduling is not available in this session.");
  const action = typeof args.action === "string" ? args.action.trim() : "";

  if (action === "list") {
    const jobs = scheduler.list().slice(0, MAX_LIST_ROWS);
    if (jobs.length === 0) return { ok: true, text: "No scheduled prompts." };
    return {
      ok: true,
      text: jobs.map((job) =>
        clip(`- ${job.id} ${job.enabled ? "enabled" : "disabled"} ${timing(job)} — next ${when(job.nextRun)} — ${job.prompt}`),
      ).join("\n"),
    };
  }

  if (action === "create") {
    const prompt = typeof args.prompt === "string" ? args.prompt : "";
    if (!prompt.trim()) return refuse("create needs a prompt.");
    const cron = typeof args.cron === "string" && args.cron.trim() ? args.cron.trim() : null;
    const everyMinutes = typeof args.everyMinutes === "number" && Number.isInteger(args.everyMinutes)
      ? args.everyMinutes
      : null;
    if ((cron === null) === (everyMinutes === null)) {
      return refuse("choose either cron or everyMinutes, not both.");
    }
    // A person may schedule something every minute; a model may not. Nothing here is a limit on
    // what the person can do on the settings page.
    if (everyMinutes !== null && everyMinutes < MIN_TOOL_INTERVAL_MINUTES) {
      return refuse(`a schedule you create runs at most every ${MIN_TOOL_INTERVAL_MINUTES} minutes.`);
    }
    if (cron !== null) {
      const fields = parseCron(cron);
      if (!fields) return refuse("the cron expression is not valid (five fields: minute hour day month weekday).");
      const first = nextCronTime(fields, Date.now());
      const second = first === null ? null : nextCronTime(fields, first);
      if (first === null || second === null || second - first < MIN_TOOL_INTERVAL_MINUTES * 60_000) {
        return refuse(`a schedule you create runs at most every ${MIN_TOOL_INTERVAL_MINUTES} minutes.`);
      }
    }
    if (args.deliver !== undefined && args.deliver !== "assistant") {
      return refuse("deliver may only be \"assistant\".");
    }
    let workdir: string;
    if (args.workdir === undefined || args.workdir === null || args.workdir === "") {
      workdir = options.defaultWorkdir;
    } else {
      const check = checkWorkdirPath(args.workdir);
      if (!check.ok) return refuse(check.error);
      workdir = check.cwd;
    }
    if (workdirOverlapsHome(options.home, workdir)) {
      return refuse("the working folder overlaps Nexon's home folder, so a run there could rewrite the trust and settings it obeys.");
    }
    if (!isTrusted(workdir, options.home) && !isScratch(workdir, options.home)) {
      return refuse("the working folder must be a trusted folder or a scratch workspace.");
    }
    try {
      const job = scheduler.save({
        prompt,
        cron,
        everyMinutes,
        cwd: workdir,
        deliver: args.deliver === "assistant" ? "assistant" : null,
      });
      return { ok: true, text: `Created schedule ${job.id} (${timing(job)}); next run ${when(job.nextRun)}.` };
    } catch (err) {
      return refuse(err instanceof Error ? err.message : String(err));
    }
  }

  if (action === "run") {
    const id = typeof args.id === "string" ? args.id.trim() : "";
    if (!id) return refuse("run needs the schedule id.");
    const job = scheduler.get(id);
    if (!job) return refuse(`no schedule named "${id}".`);
    const result = scheduler.runNow(id);
    if (!result.ok) return refuse(result.error ?? "the schedule could not be started.");
    const after = scheduler.get(id);
    const next = when(after?.nextRun ?? null);
    return {
      ok: true,
      text: result.skipped
        ? `Schedule ${id} is already running; next run ${next}.`
        : `Started schedule ${id}; next run ${next}.`,
    };
  }

  return refuse("action must be list, create or run.");
}
