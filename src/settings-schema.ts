/**
 * One schema for every setting Nexon persists in `settings.json`.
 *
 * The keys, types, ranges, defaults and project-override rules live here once. The session store
 * derives its accepted-key set from this table, the HTTP settings route validates generic writes
 * through it, and tests compare the table with the keys the pages show.
 *
 * This module is plain data and pure functions; it imports nothing so a Node test and the browser
 * bundle can use it directly.
 */

export type SettingKind = "boolean" | "string" | "number" | "array" | "object" | "json";

export interface SettingField {
  kind: SettingKind;
  /** Allowed values for a closed string enum. */
  values?: readonly string[];
  min?: number;
  max?: number;
  integer?: boolean;
  /** Array entries are strings; `+name` / `-name` entries extend or remove inherited project values. */
  incremental?: boolean;
  /** A project `.nexon/settings.json` may override this key. */
  project?: boolean;
  /** Default when the setting is absent; used by documentation and diagnostics. */
  default?: unknown;
  description?: string;
}

export const SETTINGS_SCHEMA: Readonly<Record<string, SettingField>> = {
  // Conversation
  default_mode: { kind: "string", values: ["plan", "confirm", "autonomous", "full"], default: "confirm" },
  scheduled_mode: { kind: "string", values: ["plan", "confirm", "autonomous", "full"], default: "autonomous" },
  /** How Nexon works with the person: office (documents, mail, connectors) or code (repositories, tests). */
  work_mode: { kind: "string", values: ["office", "code"], default: "code" },
  /** Revision of the work-mode onboarding guide the person has completed or skipped; compared with ONBOARDING_REVISION. */
  work_mode_onboarding_version: { kind: "string", default: "" },
  language: { kind: "string", default: "system", project: true },
  reasoning_effort: { kind: "string", values: ["", "off", "minimal", "low", "medium", "high", "xhigh", "max"], default: "" },
  progress_updates: { kind: "boolean", default: true, project: true },
  next_question: { kind: "boolean", default: false, project: true },
  prompt_prediction: { kind: "boolean", default: false, project: true },
  auto_compact: { kind: "boolean", default: true, project: true },
  auto_compact_threshold: { kind: "number", integer: true, min: 50, max: 99, default: 85, project: true },
  compact_model: { kind: "string", project: true },
  token_budget: { kind: "number", integer: true, min: 1, max: 1_000_000_000 },
  model_max_retries: { kind: "number", integer: true, min: 0, max: 999, project: true },
  model_retry_budget_s: { kind: "number", integer: true, min: 0, max: 86_400, project: true },
  show_thinking: { kind: "boolean", default: false, project: true },
  send_while_running: { kind: "string", values: ["steer", "queue"], default: "steer", project: true },
  side_questions: { kind: "boolean", default: false, project: true },
  // Coordinator tasks: how many task sessions may run at once; the rest wait in dispatch order.
  task_slots: { kind: "number", integer: true, min: 1, max: 100, default: 20 },

  // Guards
  loop_guard: { kind: "boolean", default: true, project: true },
  read_before_write: { kind: "boolean", default: true, project: true },
  native_search: { kind: "boolean", default: true, project: true },
  tool_window_freeze: { kind: "boolean", default: true, project: true },
  tool_inline_limit: { kind: "number", integer: true, min: 1, max: 100_000_000, project: true },
  tool_result_fold: { kind: "boolean", default: true, project: true },
  trash_auto_clean: { kind: "boolean", default: false, project: false },
  trash_retention_days: { kind: "number", integer: true, min: 1, max: 365, default: 30, project: false },

  // Models and providers
  model: { kind: "string" },
  provider: { kind: "string" },
  worker_model: { kind: "string" },
  worker_provider: { kind: "string" },
  worker_effort: { kind: "string" },
  review_model: { kind: "string", project: true },
  review_provider: { kind: "string", project: true },
  review_mode: { kind: "string", values: ["off", "on_demand", "auto"], default: "off" },
  // Unset follows milestones. Zero disables checks before the final reply.
  review_every_steps: { kind: "number", integer: true, min: 0, max: 1000, project: true },
  proactive_advisor: { kind: "boolean", default: false },
  auto_review_approvals: { kind: "boolean", default: false },
  // The reviewer's own tuning, apart from the working model's effort: "" leaves the level to the
  // model itself; screenshots are off unless turned on. `review_timeout_s` (10-300s) and
  // `review_final_wait_s` (5-300s) are both ceilings: one check is bounded by the smaller of the two.
  review_effort: { kind: "string", values: ["", "off", "low", "medium", "high", "xhigh", "max"], default: "low" },
  review_images: { kind: "boolean", default: false },
  review_timeout_s: { kind: "number", integer: true, min: 10, max: 300, default: 120 },
  review_final_wait_s: { kind: "number", integer: true, min: 5, max: 300, default: 120 },
  media_max_image_bytes: { kind: "number", integer: true, min: 1, project: true },
  media_max_images_per_request: { kind: "number", integer: true, min: 1, project: true },
  media_max_request_body_bytes: { kind: "number", integer: true, min: 1, project: true },

  // Tools and extensions
  // standard: the model calls every tool directly; code_only: only `code` and the interactive
  // controls are declared at top level and the other tools are called from inside a program.
  tool_surface: { kind: "string", values: ["standard", "code_only"], default: "standard", project: true },
  disabled_tools: { kind: "array", incremental: true, project: true },
  enabled_skills: { kind: "array", incremental: true, project: true },
  mcp_npm_registry: { kind: "string", values: ["", "npmmirror"], default: "", project: false },
  computer_enabled: { kind: "boolean", default: true, project: true },
  browser_enabled: { kind: "boolean", default: true, project: true },
  browser_backend: { kind: "string", values: ["builtin", "chrome", "edge", "auto"], default: "builtin", project: true },
  websearch_enabled: { kind: "boolean", default: true, project: true },
  // Code index: off until the person turns it on. Global only: an index reads the folder's files
  // and a repository may not switch on a capability for the machine it is opened on.
  code_index_enabled: { kind: "boolean", default: false },
  code_index_auto_index: { kind: "boolean", default: true },
  code_index_min_files: { kind: "number", integer: true, min: 0, max: 1_000_000, default: 30 },
  code_index_max_files: { kind: "number", integer: true, min: 1, max: 1_000_000, default: 30000 },
  code_index_max_idle_days: { kind: "number", integer: true, min: 0, max: 3650, default: 90 },
  code_index_max_total_mb: { kind: "number", integer: true, min: 0, max: 1_000_000, default: 0 },
  search_url: { kind: "string" },
  subagents: { kind: "array" },
  subagent_overrides: { kind: "object" },
  // Multi-agent collaboration: whether the main model may dispatch sub-agents on its own. Global
  // only: a repository may not grant itself autonomous delegation. Missing means "auto"; `off` is
  // also the single rollback switch (freezes new admission, keeps in-flight tasks visible).
  subagent_dispatch_mode: { kind: "string", values: ["auto", "on_request", "off"], default: "auto" },
  // Sub-agent collaboration budget across one conversation: 0 means no limit. A positive request
  // cap keeps REVIEW_RESERVE_REQUESTS back for the main session's own review and final answer.
  subagent_budget_requests: { kind: "number", integer: true, min: 0, max: 10_000_000, default: 0 },
  subagent_budget_tokens: { kind: "number", integer: true, min: 0, max: 1_000_000_000, default: 0 },

  // Permissions (kept global only: a repository may not grant itself permissions)
  permission_rules: { kind: "array" },
  tool_policies: { kind: "object" },

  // Appearance and terminal
  web_theme: { kind: "string", values: ["system", "light", "dark"], default: "light", project: true },
  theme_preset: { kind: "string", values: ["warm", "frost", "moss", "dusk"], default: "warm", project: true },
  font_scale: { kind: "string", values: ["small", "default", "large"], default: "default", project: true },
  message_width: { kind: "string", values: ["narrow", "standard", "wide"], default: "standard", project: true },
  message_line_height: { kind: "string", values: ["compact", "default", "relaxed"], default: "default", project: true },
  code_font: { kind: "string", default: "system", project: true },
  code_font_size: { kind: "string", values: ["small", "default", "large"], default: "default", project: true },
  terminal_font: { kind: "string", default: "jetbrains", project: true },
  reduce_motion: { kind: "string", values: ["system", "always", "off"], default: "system", project: true },
  density: { kind: "string", values: ["compact", "comfortable", "spacious"], default: "comfortable", project: true },
  terminal_shell: { kind: "string" },
  terminal_prompt: { kind: "boolean", default: true, project: true },
  keybindings: { kind: "object" },
  // Sidebar fold choices are global UI state, never a project override.
  sidebar_fold: { kind: "object" },
  // Remote code review connections (account names, repository lists) and PR chat bindings.
  // Written only by the code-review service routes; never exposed through the generic settings POST.
  code_review: { kind: "object" },
  // Which top destinations the sidebar shows and in what order; global UI state like the fold.
  sidebar_layout: { kind: "object" },
  // The project folder the new-task page starts in, or null for a temporary workspace. Global UI
  // state: localStorage changes origin with the service port.
  recent_project: { kind: "string" },

  // Notifications and updates
  notify: { kind: "string", values: ["system", "off"], default: "system", project: true },
  notify_tasks: { kind: "boolean", default: true, project: true },
  notify_sound: { kind: "boolean", default: true, project: true },
  update_channel: { kind: "string", values: ["stable", "beta"], default: "stable" },
  update_url: { kind: "string" },

  // Files and window
  file_opener_custom_app: { kind: "string" },
  close_action: { kind: "string", values: ["ask", "minimize", "quit"], default: "ask", project: true },
  developer_mode: { kind: "boolean", default: false },
  working_ledger: { kind: "boolean", default: false, project: true },
};

/** Every key accepted in `settings.json`, in schema order. */
export const SETTING_KEYS: readonly string[] = Object.keys(SETTINGS_SCHEMA);

/**
 * Onboarding batch shown to every installation once. Bump this string (not the app version) only
 * when a release must show the guide to every user again, including those who already saw it.
 */
export const ONBOARDING_REVISION = "1";

/** True when this installation has not yet finished or skipped `ONBOARDING_REVISION`. */
export function workModeOnboardingDue(settings: { work_mode_onboarding_version?: unknown }): boolean {
  return settings.work_mode_onboarding_version !== ONBOARDING_REVISION;
}

/** Keys a trusted project `.nexon/settings.json` may override. */
export const PROJECT_SETTING_KEYS: readonly string[] = SETTING_KEYS.filter((key) => SETTINGS_SCHEMA[key]?.project === true);

export function reviewSeconds(key: "review_timeout_s" | "review_final_wait_s", value: unknown): number {
  return typeof value === "number" && !validateSettingValue(key, value) ? value : Number(SETTINGS_SCHEMA[key].default);
}

export function isSettingKey(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(SETTINGS_SCHEMA, key);
}

export function isProjectSettingKey(key: string): boolean {
  return isSettingKey(key) && SETTINGS_SCHEMA[key]?.project === true;
}

/**
 * Validate one setting value. Returns a readable reason when the value is refused, or null when
 * it is acceptable. `null` and `""` clear optional keys unless the key is a boolean switch whose
 * explicit `null` means the default; callers keep their per-key clearing rules where they differ.
 */
export function validateSettingValue(key: string, value: unknown): string | null {
  const field = SETTINGS_SCHEMA[key];
  if (!field) return `${key} is not a setting.`;
  if (value === null || value === undefined) {
    // Clearing an optional key is always accepted; the per-key route decides what the default is.
    return null;
  }
  switch (field.kind) {
    case "boolean":
      return typeof value === "boolean" ? null : `${key} must be a boolean.`;
    case "string": {
      if (typeof value !== "string") return `${key} must be a string.`;
      if (value.length > 4096) return `${key} is too long.`;
      if (field.values && value !== "" && !field.values.includes(value)) {
        return `${key} must be one of ${field.values.join(", ")}.`;
      }
      return null;
    }
    case "number": {
      if (value === "" || value === "auto") return null;
      if (typeof value !== "number" || !Number.isFinite(value)) return `${key} must be a number.`;
      if (field.integer && !Number.isInteger(value)) return `${key} must be an integer.`;
      if (field.min !== undefined && value < field.min) return `${key} must be at least ${field.min}.`;
      if (field.max !== undefined && value > field.max) return `${key} must be at most ${field.max}.`;
      return null;
    }
    case "array": {
      if (!Array.isArray(value)) return `${key} must be an array.`;
      if (value.length > 4096) return `${key} is too long.`;
      const stringsOnly = ["disabled_tools", "enabled_skills"].includes(key);
      if (stringsOnly && value.some((entry) => typeof entry !== "string")) {
        return `${key} must be an array of strings.`;
      }
      return null;
    }
    case "object":
      return value && typeof value === "object" && !Array.isArray(value) ? null : `${key} must be an object.`;
    default:
      return null;
  }
}

/** A JSON Schema for editor completion of `settings.json`. */
export function settingsJsonSchema(): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(SETTINGS_SCHEMA)) {
    const property: Record<string, unknown> = { description: field.description ?? key };
    if (field.values) {
      property.type = "string";
      property.enum = [...field.values];
    } else if (field.kind === "boolean") {
      property.type = ["boolean", "null"];
    } else if (field.kind === "number") {
      property.type = ["number", "null"];
      if (field.integer) property.multipleOf = 1;
      if (field.min !== undefined) property.minimum = field.min;
      if (field.max !== undefined) property.maximum = field.max;
    } else if (field.kind === "array") {
      property.type = ["array", "null"];
      property.items = { type: "string" };
    } else if (field.kind === "object") {
      property.type = ["object", "null"];
    } else {
      property.type = ["string", "null"];
    }
    if (field.default !== undefined) property.default = field.default;
    properties[key] = property;
  }
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "Nexon settings",
    type: "object",
    properties,
    additionalProperties: true,
  };
}
