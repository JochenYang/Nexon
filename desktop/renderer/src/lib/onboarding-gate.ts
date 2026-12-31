/**
 * Pure decision helpers for the work-mode onboarding guide and setting writes.
 * Kept separate from App.tsx so the failure/retry and visibility rules are directly testable.
 */

/** Fields the guide must not optimistically apply before the service confirms them. */
const CONFIRM_FIRST_KEYS = new Set(["work_mode", "work_mode_onboarding_version"]);

/** True when a setting write may update local state before the server answers. */
export function settingWriteIsOptimistic(key: string): boolean {
  return !CONFIRM_FIRST_KEYS.has(key);
}

/**
 * Local settings snapshot after a write fails. Optimistic keys roll back to the previous
 * confirmed snapshot when a re-read also fails; confirm-first keys never left it, so they stay
 * unchanged and a retry still sends the write.
 */
export function settingsAfterFailedWrite<T extends Record<string, unknown>>(
  previous: T,
  current: T,
  key: string,
): T {
  if (!settingWriteIsOptimistic(key)) return current;
  return { ...current, [key]: previous[key] };
}

/** Whether the full-screen guide is visible in this window. */
export function isWorkModeOnboardingOpen(input: {
  splashed: boolean;
  settingsLoaded: boolean;
  settingsLoadFailed: boolean;
  replayOpen: boolean;
  due: unknown;
}): boolean {
  return input.splashed
    && input.settingsLoaded
    && !input.settingsLoadFailed
    && (input.replayOpen || input.due === true);
}
