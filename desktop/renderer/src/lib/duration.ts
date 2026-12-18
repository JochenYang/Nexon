/**
 * How long something took, in words.
 *
 * It is kept apart from the page so that the three shapes can be checked on their own.
 */

/** The wording of one shape, supplied by the language the page is in. */
export type DurationTranslate = (
  key: "tookSeconds" | "tookMinutesSeconds" | "tookHours",
  values: Record<string, string | number>,
) => string;

/**
 * A length of time as the language says it: in seconds while it is under a minute, in minutes and
 * seconds while it is under an hour, and in hours, minutes and seconds after that. A length that
 * is under a second but not zero counts as one second, so nothing reads as no time at all.
 */
export function durationText(seconds: number, t: DurationTranslate): string {
  const whole = Number.isFinite(seconds) && seconds > 0 ? Math.max(1, Math.round(seconds)) : 0;
  if (whole < 60) return t("tookSeconds", { seconds: whole });
  const minutes = Math.floor(whole / 60);
  if (minutes < 60) return t("tookMinutesSeconds", { minutes, seconds: whole % 60 });
  return t("tookHours", { hours: Math.floor(minutes / 60), minutes: minutes % 60, seconds: whole % 60 });
}

/** Short tabular duration (`6s`, `3m 11s`, `1h 2m`) for the compact turn footer; hover shows full text. */
export function compactDurationText(seconds: number): string {
  const whole = Number.isFinite(seconds) && seconds > 0 ? Math.max(1, Math.round(seconds)) : 0;
  if (whole < 60) return `${whole}s`;
  const minutes = Math.floor(whole / 60);
  if (minutes < 60) {
    const remSec = whole % 60;
    return remSec > 0 ? `${minutes}m ${remSec}s` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
}
