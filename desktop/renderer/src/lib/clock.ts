import { useEffect, useState } from "react";

/**
 * One clock for everything that counts seconds on screen.
 *
 * Two timers that start from the same instant still showed different numbers when each kept its
 * own interval: one had ticked and the other had not. Every reader here is handed the same moment
 * at the same time, so a thought's own count and the status line beside it cannot disagree.
 */
const readers = new Set<(now: number) => void>();
let timer: number | undefined;

function tick() {
  const now = Date.now() / 1000;
  for (const read of readers) read(now);
}

/** Seconds since the epoch, refreshed together with every other reader while `active`. */
export function useNowSeconds(active: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    if (!active) return;
    readers.add(setNow);
    if (timer === undefined) timer = window.setInterval(tick, intervalMs);
    setNow(Date.now() / 1000);
    return () => {
      readers.delete(setNow);
      if (readers.size === 0 && timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
    };
  }, [active, intervalMs]);
  return now;
}
