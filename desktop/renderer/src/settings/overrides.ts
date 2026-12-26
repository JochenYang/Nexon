import type { SettingsStringKey } from "./strings";

/**
 * Labels for settings a trusted folder may override. The settings store keeps keys
 * (`auto_compact`, `model`, ...) while pages label them through strings; this map names the
 * common ones for the folder-override list. A key with no entry is shown as its own name.
 */
const SETTING_LABELS: Readonly<Record<string, SettingsStringKey>> = {
  web_theme: "theme",
  language: "language",
  font_scale: "fontSize",
  reduce_motion: "reduceMotion",
  density: "density",
  model: "defaultModel",
  provider: "defaultProvider",
  reasoning_effort: "effortLabel",
  default_mode: "defaultMode",
  auto_compact: "autoCompact",
  auto_compact_threshold: "autoCompactThreshold",
  compact_model: "compactModel",
  token_budget: "tokenBudget",
  model_max_retries: "modelMaxRetries",
  model_retry_budget_s: "modelRetryBudget",
  progress_updates: "progressUpdates",
  next_question: "nextQuestion",
  prompt_prediction: "promptPrediction",
  show_thinking: "showThinking",
  review_model: "reviewModel",
  review_provider: "reviewProvider",
  review_mode: "reviewMode",
  review_every_steps: "reviewEvery",
  review_effort: "reviewEffort",
  review_images: "reviewImages",
  review_timeout_s: "reviewTimeout",
  proactive_advisor: "proactiveAdvisor",
  auto_review_approvals: "reviewAutoApprove",
  browser_enabled: "browserEnabled",
  computer_enabled: "computerEnabled",
  native_search: "nativeSearch",
  tool_surface: "toolSurface",
  working_ledger: "workingLedger",
  read_before_write: "readBeforeWrite",
  loop_guard: "loopGuard",
  side_questions: "sideQuestions",
};

/** The label a person reads for a setting key, or the key itself when no label is known. */
export function settingDisplayLabel(
  key: string,
  t: (key: SettingsStringKey) => string,
): string {
  const mapped = SETTING_LABELS[key];
  return mapped ? t(mapped) : key;
}

/** The setting keys a folder overrides, in stable order. */
export function projectOverrideKeys(sources: Record<string, unknown>): string[] {
  return Object.keys(sources)
    .filter((key) => sources[key] === "project")
    .sort();
}
