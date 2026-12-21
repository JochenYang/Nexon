/**
 * Parsing for the built-in `/team` command: the first argument may name an enabled saved or
 * built-in template (by command alias or name, quoted when it contains spaces). The rest is the
 * task handed to the Lead. Keeping this host-side makes `saved_team_id` deterministic instead of
 * asking the model to guess a template from free text.
 */

import { readTeamStore, type SavedTeamView } from "./team.js";
import {
  builtinTeamTemplate,
  builtinTemplateToSaved,
  enabledBuiltinTemplateIds,
} from "./team-templates.js";

export interface TeamCommandMatch {
  template?: SavedTeamView;
  builtin?: boolean;
  /** Text after the template name or alias. */
  task: string;
  /** The first argument as the person typed it (without quotes). */
  first: string;
}

/** Split a leading quoted or whitespace-delimited token from the rest of the arguments. */
export function parseTeamCommandArgs(args: string): { first: string; rest: string } {
  const text = args.trim();
  if (!text) return { first: "", rest: "" };
  const quote = text[0];
  if (quote === "\"" || quote === "'") {
    const end = text.indexOf(quote, 1);
    if (end > 0) {
      return { first: text.slice(1, end).trim(), rest: text.slice(end + 1).trim() };
    }
  }
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(text);
  if (!match) return { first: text, rest: "" };
  return { first: match[1], rest: (match[2] ?? "").trim() };
}

/** Resolve the first `/team` argument against user templates and enabled built-in presets. */
export function resolveTeamCommand(home: string, args: string): TeamCommandMatch {
  const { first, rest } = parseTeamCommandArgs(args);
  if (!first) return { task: "", first: "" };
  const needle = first.toLowerCase();
  const read = readTeamStore(home);
  if (!read.error) {
    const user = read.data.saved_teams.find((row) => row.command?.toLowerCase() === needle)
      ?? read.data.saved_teams.find((row) => row.name.toLowerCase() === needle);
    if (user) return { template: user, builtin: false, task: rest, first };
    const enabled = new Set(enabledBuiltinTemplateIds(read.data.settings));
    const builtin = read.data.settings.enabled_builtin_templates
      .map((id) => builtinTeamTemplate(id))
      .find((row) => row !== undefined && enabled.has(row.id)
        && (row.command.toLowerCase() === needle || row.name.toLowerCase() === needle));
    if (builtin) return { template: builtinTemplateToSaved(builtin), builtin: true, task: rest, first };
  }
  return { task: args.trim(), first };
}

/** Suffix the expanded `/team` prompt with the resolved template id or the automatic-team rule. */
export function teamCommandInstruction(match: TeamCommandMatch): string {
  if (match.template) {
    const template = match.template;
    const task = match.task.trim();
    return [
      `Selected team template: "${template.name}" (saved_team_id: ${template.id}).`,
      `Call start_team with saved_team_id "${template.id}" so exactly this template's Workers are created; do not create extra Workers unless the task explicitly needs them and the person asked.`,
      task ? `Task: ${task}` : "No task was given after the template name: ask the person what the team should do before dispatching work.",
    ].join("\n");
  }
  const task = match.task.trim();
  return [
    "No saved team template matched the first argument, so the person wants a team planned for this task.",
    "Plan the roles the task actually needs from the task (for example product, design, developer, tester and reviewer), create them in one create_workers call within the team's Worker limits, and dispatch their tasks with send_to_worker. Do not ask whether to create Workers when the task is clear; only ask when the task itself is missing or ambiguous.",
    task ? `Task: ${task}` : "No task was given: ask the person what the team should do instead of creating Workers blindly.",
  ].join("\n");
}
