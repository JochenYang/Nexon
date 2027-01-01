/**
 * Coordinates theme/palette visual commits (inside a View Transition) with server persistence.
 *
 * Single source of truth for the on-screen target is `intent` ({ web_theme, theme_preset }).
 * Every visual callback reads `intent` AT WRITE TIME (never a stale captured pair), so a
 * superseded or rolled-back choice can never be written back by a late callback.
 *
 * Rules:
 * - Save requests for the same key are sent in click order, each with a bounded timeout so a hung
 *   request cannot stall later writes forever. A timed-out request triggers a bounded read-back
 *   of the server value, re-checking the click id afterwards.
 * - A save response or rollback is applied to React state ONLY after this click's own visual
 *   callback has landed on screen (never from a superseded click's response, which the newer
 *   transition's callback presents together in one piece).
 * - Responses/rollbacks touch ONLY their own key and keep nested `values` in sync.
 * - External settings snapshots carry the request-start `epoch` and `pendingAtRequest` flags so
 *   neither a late pre-click GET nor a GET issued mid-save can overwrite a local theme choice.
 */

export type ThemeKey = "web_theme" | "theme_preset";
export type ThemePair = { web_theme: unknown; theme_preset: unknown };

export interface ThemeCommitDeps {
  readState: () => Record<string, unknown>;
  /** Starts a visual transition that runs `apply` on screen; resolves true if `apply` ran. */
  applyVisual: (apply: () => void) => Promise<boolean>;
  /** Sends one setting to the server with a timeout; resolves with the server's snapshot/values. */
  save: (key: string, value: unknown, timeoutMs: number) => Promise<Record<string, unknown>>;
  /** Commits a state update to React (`sync=true` uses flushSync inside a transition callback). */
  commitState: (nextState: Record<string, unknown>, sync?: boolean) => void;
  /** Writes `<html>` theme attributes directly (before React layout effects run). */
  applyDom: (webTheme: unknown, themePreset: unknown) => void;
  /** Optional read of confirmed settings after a timeout (bounded timeoutMs). */
  readServer?: (timeoutMs?: number) => Promise<Record<string, unknown>>;
}

export class ThemeCommitController {
  private intent: ThemePair;
  private confirmed: ThemePair;
  private chains: Record<ThemeKey, Promise<unknown>> = { web_theme: Promise.resolve(), theme_preset: Promise.resolve() };
  private pendingCount: Record<ThemeKey, number> = { web_theme: 0, theme_preset: 0 };
  private clickSeq: Record<ThemeKey, number> = { web_theme: 0, theme_preset: 0 };
  private visualGen = 0;
  private visualPending = false;
  private externalEpoch = 0;

  constructor(private deps: ThemeCommitDeps) {
    const s = deps.readState();
    this.intent = { web_theme: s.web_theme ?? "system", theme_preset: s.theme_preset ?? "warm" };
    this.confirmed = { ...this.intent };
  }

  /** Seed from the initial settings load. */
  seed(state: Record<string, unknown>): void {
    this.intent = { web_theme: state.web_theme ?? "system", theme_preset: state.theme_preset ?? "warm" };
    this.confirmed = { ...this.intent };
    this.externalEpoch += 1;
  }

  currentEpoch(): number {
    return this.externalEpoch;
  }

  pendingFlags(): Record<ThemeKey, boolean> {
    return { web_theme: this.pendingCount.web_theme > 0, theme_preset: this.pendingCount.theme_preset > 0 };
  }

  mergeExternal(
    snapshot: Record<string, unknown>,
    epoch = this.currentEpoch(),
    pendingAtRequest?: Record<ThemeKey, boolean>,
  ): Record<string, unknown> {
    const base: Record<string, unknown> = { ...snapshot };
    for (const key of ["web_theme", "theme_preset"] as const) {
      const wasPendingAtRequest = pendingAtRequest ? pendingAtRequest[key] : false;
      const protectLocal = this.pendingCount[key] > 0 || wasPendingAtRequest || (this.clickSeq[key] > 0 && epoch < this.externalEpoch);
      if (protectLocal) {
        base[key] = this.deps.readState()[key] ?? this.intent[key];
      } else if (this.visualPending) {
        // A local visual callback has not landed yet: adopt this external field into our intent
        // and confirmed, but do NOT publish it to React — publishing here would wake
        // `useThemeSurface` and start a competing external transition that cancels the local one.
        // The local callback will publish the combined intent in one piece when it runs.
        this.intent[key] = base[key] ?? (key === "web_theme" ? "system" : "warm");
        this.confirmed[key] = this.intent[key];
        base[key] = this.deps.readState()[key] ?? this.intent[key];
      } else {
        const nextVal = base[key] ?? (key === "web_theme" ? "system" : "warm");
        this.intent[key] = nextVal;
        this.confirmed[key] = nextVal;
      }
    }
    // Keep nested `values` in sync with the settled pair so any later re-expansion of `values`
    // (e.g. spreading a settings object again) never re-applies a stale theme.
    if (base.values && typeof base.values === "object" && !Array.isArray(base.values)) {
      const nextValues = { ...(base.values as Record<string, unknown>) };
      nextValues.web_theme = base.web_theme;
      nextValues.theme_preset = base.theme_preset;
      base.values = nextValues;
    }
    return base;
  }

  /** Merges a raw server settings payload using the epoch/flags captured BEFORE the request. */
  applyExternalPayload(
    raw: Record<string, unknown>,
    requestEpoch = this.currentEpoch(),
    pendingAtRequest?: Record<ThemeKey, boolean>,
  ): Record<string, unknown> {
    const safe = this.mergeExternal(raw, requestEpoch, pendingAtRequest);
    this.deps.commitState(safe);
    return safe;
  }

  pair(): ThemePair {
    return { ...this.intent };
  }

  private commitWithValues(next: Record<string, unknown>, nextPair?: Partial<ThemePair>): void {
    const merged: Record<string, unknown> = { ...next, ...nextPair };
    if (merged.values && typeof merged.values === "object" && !Array.isArray(merged.values)) {
      merged.values = { ...(merged.values as Record<string, unknown>), web_theme: merged.web_theme, theme_preset: merged.theme_preset };
    }
    this.deps.commitState(merged);
  }

  private reconcile(sync = false): void {
    this.deps.applyDom(this.intent.web_theme, this.intent.theme_preset);
    const next: Record<string, unknown> = { ...this.deps.readState(), ...this.intent };
    if (next.values && typeof next.values === "object" && !Array.isArray(next.values)) {
      next.values = { ...(next.values as Record<string, unknown>), web_theme: this.intent.web_theme, theme_preset: this.intent.theme_preset };
    }
    this.deps.commitState(next, sync);
  }

  set(key: ThemeKey, value: unknown, timeoutMs = 15_000): Promise<string | null> {
    this.clickSeq[key] += 1;
    this.externalEpoch += 1;
    this.pendingCount[key] += 1;
    const clickId = this.clickSeq[key];
    this.intent[key] = value;
    this.visualGen += 1;
    const myGen = this.visualGen;
    void myGen;

    // Start visual transition IMMEDIATELY; callback reads live `intent` at write time.
    let appliedByCallback = false;
    this.visualPending = true;
    const myVisualGen = this.visualGen;
    const visualPromise = this.deps.applyVisual(() => {
      if (myVisualGen !== this.visualGen) return;
      appliedByCallback = true;
      this.visualPending = false;
      this.reconcile(true);
    });
    // Ensure visualPending clears once the visual settles even if superseded by a non-controller path.
    void visualPromise.then(() => {
      if (myVisualGen === this.visualGen) this.visualPending = false;
    }, () => { if (myVisualGen === this.visualGen) this.visualPending = false; });

    const prevSameKey = this.chains[key];
    const task = (async (): Promise<string | null> => {
      await prevSameKey.catch(() => undefined);
      let response: Record<string, unknown> | null = null;
      let failure: unknown = null;
      try {
        response = await this.deps.save(key, value, timeoutMs);
      } catch (err) {
        failure = err;
      }
      // Bound the wait for visual commit so a stuck animation can never stall persistence.
      await Promise.race([
        visualPromise.catch(() => false),
        new Promise<void>((r) => setTimeout(r, 2_000)),
      ]);

      if (failure === null && response) {
        const values = (response.values && typeof response.values === "object" ? response.values : response) as Record<string, unknown>;
        const effective = values[key] !== undefined ? values[key] : value;
        this.confirmed[key] = effective;
        if (this.clickSeq[key] === clickId) {
          this.intent[key] = effective;
          // Only update React from this response once this click's own callback already landed;
          // otherwise the newer transition's callback will present the latest intent in one piece.
          if (appliedByCallback) {
            const current = this.deps.readState();
            if (current[key] !== effective) {
              this.commitWithValues(current, { [key]: effective });
            }
          }
        }
        return null;
      }

      const reason = failure instanceof Error ? failure.message : String(failure ?? "save failed");
      if (this.clickSeq[key] === clickId) {
        if (this.deps.readServer && /timed out|timeout|abort/i.test(reason)) {
          try {
            const snap = await Promise.race([
              this.deps.readServer(5_000),
              new Promise<null>((r) => setTimeout(() => r(null), 5_000)),
            ]);
            if (snap) {
              const values = (snap.values && typeof snap.values === "object" ? snap.values : snap) as Record<string, unknown>;
              if (values[key] !== undefined) this.confirmed[key] = values[key];
            }
          } catch { /* keep last known confirmed */ }
        }
        // Re-check after async read-back: a newer click during read-back is never overwritten.
        if (this.clickSeq[key] === clickId) {
          this.intent[key] = this.confirmed[key];
          if (appliedByCallback || this.deps.readState()[key] !== this.intent[key]) {
            this.reconcile(false);
          }
        }
      }
      return reason;
    })();

    this.chains[key] = task.then(
      (result) => { this.pendingCount[key] -= 1; return result; },
      (err) => { this.pendingCount[key] -= 1; throw err; },
    ).catch(() => null);
    return task;
  }
}
