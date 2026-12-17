/**
 * Built-in Agent Team templates. They are read-only presets defined in code and are disabled in
 * every new profile until the person turns one on under Settings → Team; an enabled preset can be
 * started from `/team <alias> ...` or copied into a normal editable template.
 *
 * The catalog imports only types from team.ts so the store can validate aliases without a cycle.
 */

import type { SavedTeamView, TeamSettings, TeamWorkerSpec } from "./team.js";

export interface BuiltinTeamTemplate {
  /** Stable id stored as the saved_team_id of a started team; never generated at runtime. */
  id: string;
  /** Short command alias used after `/team`, unique across built-in and user templates. */
  command: string;
  /** Canonical fallback name for prompt text and older data; the UI localizes by nameKey. */
  name: string;
  description: string;
  nameKey: string;
  descriptionKey: string;
  members: TeamWorkerSpec[];
}

const ROLE_PROMPTS = {
  product: "You are the product lead: clarify the goal, users, requirements and acceptance criteria, then give a concise product brief and priorities. Do not change code unless the Lead explicitly asks.",
  designer: "You are the designer: propose concrete interface, interaction and content decisions from the requirements, including states, edge cases and accessibility. Do not change code unless the Lead explicitly asks.",
  developer: "You are the developer: implement the requested change with focused, maintainable code, follow the project's conventions, and report the files changed and any checks run.",
  tester: "You are the tester: derive tests from the requirements, run the project's test command, and report exact commands, failures and uncovered risks. Do not change production code unless asked.",
  reviewer: "You are the reviewer: inspect the implementation and tests against the requirements and report concrete issues with file and line references. Do not modify files; a read-only review reports evidence only.",
  researcher: "You are the researcher: gather relevant facts from the project and available sources, separate evidence from assumptions, and present a concise summary with sources or locations.",
  analyst: "You are the analyst: inspect the data or codebase, calculate and verify results, and report the method, findings and limitations with reproducible evidence.",
  writer: "You are the writer: produce clear, well-structured prose for the requested audience, keep facts accurate, and report what was produced and where it was saved.",
  editor: "You are the editor: improve structure, clarity, consistency and accuracy without changing the intended meaning; report the edits made and any open questions.",
  verifier: "You are the verifier: independently check the fix or output against the stated requirements, reproduce the relevant path, and report evidence for whether it passes.",
} as const;

function member(role: string, label: string, responsibility: string | undefined): TeamWorkerSpec {
  return { role, label, ...(responsibility ? { rolePrompt: responsibility } : {}) };
}

export const BUILTIN_TEAM_TEMPLATES: readonly BuiltinTeamTemplate[] = [
  {
    id: "builtin-design",
    command: "design",
    name: "Product design",
    description: "Product, interface design and review with concrete states and acceptance criteria.",
    nameKey: "teamBuiltinDesignName",
    descriptionKey: "teamBuiltinDesignDesc",
    members: [
      member("product", "pm", ROLE_PROMPTS.product),
      member("designer", "ux", ROLE_PROMPTS.designer),
      member("reviewer", "rev", ROLE_PROMPTS.reviewer),
    ],
  },
  {
    id: "builtin-dev",
    command: "dev",
    name: "Software development",
    description: "Implementation, tests and code review for a concrete feature or change.",
    nameKey: "teamBuiltinDevName",
    descriptionKey: "teamBuiltinDevDesc",
    members: [
      member("developer", "dev", ROLE_PROMPTS.developer),
      member("tester", "qa", ROLE_PROMPTS.tester),
      member("reviewer", "rev", ROLE_PROMPTS.reviewer),
    ],
  },
  {
    id: "builtin-hotfix",
    command: "hotfix",
    name: "Bug fix",
    description: "Reproduce a defect, fix it, add regression coverage and verify the result.",
    nameKey: "teamBuiltinHotfixName",
    descriptionKey: "teamBuiltinHotfixDesc",
    members: [
      member("developer", "fix", ROLE_PROMPTS.developer),
      member("tester", "qa", ROLE_PROMPTS.tester),
      member("reviewer", "verify", ROLE_PROMPTS.verifier),
    ],
  },
  {
    id: "builtin-research",
    command: "research",
    name: "Research and analysis",
    description: "Investigate a question, turn evidence into findings and review the conclusion.",
    nameKey: "teamBuiltinResearchName",
    descriptionKey: "teamBuiltinResearchDesc",
    members: [
      member("researcher", "research", ROLE_PROMPTS.researcher),
      member("analyst", "analysis", ROLE_PROMPTS.analyst),
      member("reviewer", "rev", ROLE_PROMPTS.reviewer),
    ],
  },
  {
    id: "builtin-writing",
    command: "writing",
    name: "Content writing",
    description: "Draft, edit and review a document or longer piece of writing.",
    nameKey: "teamBuiltinWritingName",
    descriptionKey: "teamBuiltinWritingDesc",
    members: [
      member("writer", "draft", ROLE_PROMPTS.writer),
      member("editor", "edit", ROLE_PROMPTS.editor),
      member("reviewer", "rev", ROLE_PROMPTS.reviewer),
    ],
  },
  {
    id: "builtin-data",
    command: "data",
    name: "Data analysis",
    description: "Analyze data or metrics and have the result checked before reporting.",
    nameKey: "teamBuiltinDataName",
    descriptionKey: "teamBuiltinDataDesc",
    members: [
      member("analyst", "data", ROLE_PROMPTS.analyst),
      member("reviewer", "check", ROLE_PROMPTS.reviewer),
    ],
  },
];

const BUILTIN_IDS = new Set(BUILTIN_TEAM_TEMPLATES.map((row) => row.id));
const BUILTIN_COMMANDS = new Set(BUILTIN_TEAM_TEMPLATES.map((row) => row.command));

export function isBuiltinTemplateId(id: string): boolean {
  return BUILTIN_IDS.has(id);
}

/** Whether a user template alias would collide with a built-in alias. */
export function isBuiltinTemplateCommand(command: string): boolean {
  return BUILTIN_COMMANDS.has(command.toLowerCase());
}

export function builtinTeamTemplate(id: string): BuiltinTeamTemplate | undefined {
  return BUILTIN_TEAM_TEMPLATES.find((row) => row.id === id);
}

/** Built-in ids the person has switched on; unknown ids in an old store are ignored. */
export function enabledBuiltinTemplateIds(settings: Pick<TeamSettings, "enabled_builtin_templates">): string[] {
  return settings.enabled_builtin_templates.filter((id) => BUILTIN_IDS.has(id));
}

/** The built-in catalog in the internal template shape, for saving and starting a team. */
export function builtinTemplateToSaved(template: BuiltinTeamTemplate): SavedTeamView {
  return {
    id: template.id,
    name: template.name,
    revision: 1,
    command: template.command,
    description: template.description,
    members: template.members.map((row) => ({ ...row })),
    created_at: 0,
    updated_at: 0,
  };
}

export interface TemplateMatch {
  /** The template that matched the first argument, when one did. */
  template?: SavedTeamView;
  builtin?: boolean;
  /** What remains after the template name or alias. */
  task: string;
  matched: boolean;
}
