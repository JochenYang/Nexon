import type { BackgroundWorkResponse } from "../api";

/**
 * What the composer's chip says about background commands: how many still run, and how many carry
 * a result nobody has been told about yet.
 *
 * Sub-agents and team workers have their own lines in the composer, so the chip counts commands
 * only: one run is never both a background task and a sub-agent on the same row. The counts the
 * service sends cover every kind of work, so they are used only when the list itself is missing.
 */
export function commandChipCounts(work: BackgroundWorkResponse | null | undefined): { running: number; undelivered: number } {
  const items = work?.items;
  if (!items) {
    return {
      running: (work?.counts.running ?? 0) + (work?.counts.waiting ?? 0),
      undelivered: work?.counts.undelivered ?? 0,
    };
  }
  const commands = items.filter((item) => item.kind === "task");
  return {
    running: commands.filter((item) => item.status === "running" || item.status === "waiting").length,
    undelivered: commands.filter((item) => item.notice_owed || item.wait_reason === "notice-owed").length,
  };
}
