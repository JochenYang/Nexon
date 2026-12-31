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

/**
 * Whether the full-screen guide is mounted in this window. It mounts as soon as settings say it
 * is due (or the person opened it from settings) and sits under the splash while the splash is
 * still on screen (the splash's layer is above the guide), so the opening animation fades
 * straight into the guide instead of flashing the main workspace first.
 */
export function isWorkModeOnboardingOpen(input: {
  settingsLoaded: boolean;
  settingsLoadFailed: boolean;
  replayOpen: boolean;
  due: unknown;
}): boolean {
  return input.settingsLoaded
    && !input.settingsLoadFailed
    && (input.replayOpen || input.due === true);
}

/** The first settings read gets a deadline: a hung service must not hold the splash forever. */
export const SETTINGS_LOAD_TIMEOUT_MS = 2500;

export type SettingsLoadOutcome<T> = { ok: true; data: T } | { ok: false };

/**
 * Race a settings read against a deadline. A response that arrives after the deadline is ignored,
 * so a late answer cannot replace the timed-out state or reopen the guide.
 */
export function loadSettingsWithTimeout<T>(
  load: () => Promise<T>,
  timeoutMs: number = SETTINGS_LOAD_TIMEOUT_MS,
): Promise<SettingsLoadOutcome<T>> {
  return new Promise((resolve) => {
    let settled = false;
    const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ ok: false });
    }, timeoutMs);
    load().then(
      (data) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: true, data });
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false });
      },
    );
  });
}

/** Splash exit timings; reduced motion shortens both the hold and the fade. */
export function splashExitTiming(reduceMotion: boolean): { holdMs: number; fadeMs: number } {
  return reduceMotion ? { holdMs: 250, fadeMs: 350 } : { holdMs: 550, fadeMs: 500 };
}
