/**
 * Mapping the person's saved settings to the code index's options. One place so the service, a
 * session's agent and a standalone CLI run all read the same keys and defaults.
 */
import type { Settings } from "../session.js";
import type { CodeIndexConfig } from "./manager.js";

/** Whether the code index capability is switched on at all (off by default). */
export function codeIndexEnabled(settings: Settings): boolean {
  return settings.code_index_enabled === true;
}

/** The index options from settings; every key falls back to its schema default. */
export function codeIndexSettings(settings: Settings): CodeIndexConfig {
  const number = (value: unknown, fallback: number, min: number): number =>
    typeof value === "number" && Number.isInteger(value) && value >= min ? value : fallback;
  return {
    autoIndex: settings.code_index_auto_index !== false,
    minFilesToAutoIndex: number(settings.code_index_min_files, 30, 0),
    maxFiles: number(settings.code_index_max_files, 30000, 1),
    exclude: [],
    maxIdleDays: number(settings.code_index_max_idle_days, 90, 0),
    maxTotalMB: number(settings.code_index_max_total_mb, 0, 0),
  };
}
