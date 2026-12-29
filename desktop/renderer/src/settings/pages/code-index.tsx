"use client";

/**
 * Code index: whether the project's symbols and relations are indexed for the model, the current
 * folder's index state, and the index store on this machine. Off by default. The page only shows
 * what the service reports; every action (refresh, rebuild, remove, sweep) is a person's click
 * and asks before a deletion.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { api, type CodeIndexEntryRow, type CodeIndexPayload } from "../../api";
import { Switch } from "@/components/motion/switch";
import { ActionButton, Card, ConfirmButton, Empty, Input, Row, Value } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

function sizeText(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  const mb = 1024 * 1024;
  if (bytes < mb) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 10 * mb) return `${(bytes / mb).toFixed(1)} MB`;
  if (bytes < 1024 * mb) return `${Math.round(bytes / mb)} MB`;
  return `${(bytes / (1024 * mb)).toFixed(1)} GB`;
}

function ageText(at: number, now: number, t: (key: string, vars?: Record<string, string | number>) => string): string {
  if (!at) return t("codeIndexEntryNeverUsed");
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 60) return t("codeIndexEntryUsedMinutes", { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 48) return t("codeIndexEntryUsedHours", { count: hours });
  return t("codeIndexEntryUsedDays", { count: Math.round(hours / 24) });
}

/** A numeric setting row that saves on blur/Enter and refuses a non-number without losing the text. */
function NumberRow({ label, hint, value, min, max, onCommit, testId, t }: {
  label: string;
  hint: string;
  value: number;
  min: number;
  max: number;
  onCommit: (next: number) => void;
  testId: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  const [text, setText] = useState(String(value));
  const [error, setError] = useState(false);
  useEffect(() => { setText(String(value)); setError(false); }, [value]);
  const commit = () => {
    const trimmed = text.trim();
    const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
      setError(true);
      return;
    }
    setError(false);
    if (parsed !== value) onCommit(parsed);
  };
  return (
    <Row label={label} hint={hint} error={error ? t("codeIndexNumberInvalid", { min, max }) : undefined}>
      <Input
        value={text}
        onChange={(next) => { setText(next); if (error) setError(false); }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
          else if (event.key === "Escape") { setText(String(value)); setError(false); }
        }}
        className="w-32"
        inputMode="numeric"
        aria-label={label}
        aria-invalid={error || undefined}
        data-testid={testId}
      />
    </Row>
  );
}

export function CodeIndexPage({ settings, change, session, overview }: {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown) => void;
  session?: { cwd?: string } | null;
  overview?: { cwd?: string | null } | null;
}) {
  const { t } = useSettingsStrings();
  const cwd = session?.cwd || overview?.cwd || "";
  const [data, setData] = useState<CodeIndexPayload | null>(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [armedRemove, setArmedRemove] = useState<string | null>(null);
  const [armedSweep, setArmedSweep] = useState(false);
  const alive = useRef(true);
  const enabled = settings.code_index_enabled === true;

  const load = useCallback(async (quiet = false): Promise<void> => {
    try {
      const next = await api.codeIndex(cwd || null);
      if (!alive.current) return;
      setData(next);
      setError("");
    } catch (err) {
      if (!alive.current) return;
      if (!quiet) setError(t("codeIndexLoadFailed"));
    }
  }, [cwd, t]);

  useEffect(() => {
    alive.current = true;
    void load();
    return () => { alive.current = false; };
  }, [load, enabled]);

  // While this folder's index is building, keep the progress current; otherwise only when loaded.
  useEffect(() => {
    const building = data?.view?.status?.state === "building";
    const timer = window.setInterval(() => {
      if (!document.hidden) void load(true);
    }, building ? 1500 : 15000);
    return () => window.clearInterval(timer);
  }, [data?.view?.status?.state, load]);

  const act = async (action: () => Promise<CodeIndexPayload>, failKey: string, doneKey?: string): Promise<boolean> => {
    setBusy(true);
    setNote("");
    try {
      const next = await action();
      if (alive.current) {
        setData(next);
        setError("");
        if (doneKey) setNote(t(doneKey));
      }
      return true;
    } catch (err) {
      if (alive.current) setError(t(failKey, { reason: err instanceof Error ? err.message : String(err) }));
      return false;
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const view = data?.view ?? null;
  const status = view?.status ?? null;
  const entries: CodeIndexEntryRow[] = data?.store.entries ?? [];
  const now = Date.now();

  const statusLine = (): string => {
    if (!data) return t("codeIndexStatusLoading");
    if (!data.capability.ok) return t("codeIndexStatusUnavailable", { reason: data.capability.reason });
    if (!enabled) return t("codeIndexStatusOff");
    if (!view) return t("codeIndexStatusNoProject");
    if (!view.indexed) {
      if (/not trusted/i.test(view.reason)) return t("codeIndexStatusNotTrusted");
      return view.reason || t("codeIndexStatusNotApplicable");
    }
    if (!status) return data ? t("codeIndexStatusEmptyNoReason") : t("codeIndexStatusLoading");
    switch (status.state) {
      case "building":
        return t("codeIndexStatusBuilding", { done: status.filesDone ?? 0, total: status.filesTotal ?? 0 });
      case "ready":
        return t("codeIndexStatusReady", { files: status.filesTotal, symbols: status.symbols });
      case "error":
        return t("codeIndexStatusError", { reason: status.error || status.reasonDetail || status.reason || "unknown" });
      default:
        return status.reason ? t("codeIndexStatusEmpty", { reason: status.reason }) : t("codeIndexStatusEmptyNoReason");
    }
  };
  const showActions = Boolean(view?.indexed && enabled);
  const sweepCount = data?.sweepDue?.length ?? 0;

  return (
    <>
      <Card title={t("cardCodeIndex")}>
        <div data-testid="code-index-card">
          <Row label={t("codeIndexEnabled")} hint={t("codeIndexEnabledHint")}>
            <Switch
              checked={enabled}
              ariaLabel={t("codeIndexEnabled")}
              onCheckedChange={(on) => { change("code_index_enabled", on); }}
            />
          </Row>
          <Row
            label={t("codeIndexStatus")}
            hint={(
              <span className="grid gap-0.5">
                <span data-testid="code-index-status" data-state={status?.state ?? (enabled ? "empty" : "off")} aria-live="polite">
                  {status?.state === "building" ? (
                    <LoaderCircle className="mr-1 inline size-3.5 animate-spin align-text-bottom text-tertiary motion-reduce:animate-none" aria-hidden="true" />
                  ) : null}
                  {error || statusLine()}
                </span>
                {view?.root ? <span className="break-all font-mono">{view.root}</span> : null}
              </span>
            )}
          >
            {showActions ? (
              <div className="flex items-center gap-2">
                <ActionButton
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  data-testid="code-index-refresh"
                  onAction={() => act(() => api.codeIndexRefresh(view!.root), "codeIndexRefreshFailed")}
                >
                  {t("codeIndexRefresh")}
                </ActionButton>
                <ActionButton
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  data-testid="code-index-rebuild"
                  onAction={() => act(() => api.codeIndexRebuild(view!.root), "codeIndexRebuildFailed")}
                >
                  {t("codeIndexRebuild")}
                </ActionButton>
              </div>
            ) : null}
          </Row>
          {note ? <p className="px-4 pb-2 text-caption text-tertiary" data-testid="code-index-note">{note}</p> : null}
        </div>
      </Card>

      <Card title={t("cardCodeIndexRules")}>
        <div data-testid="code-index-rules">
          <Row label={t("codeIndexAutoIndex")} hint={t("codeIndexAutoIndexHint")}>
            <Switch
              checked={settings.code_index_auto_index !== false}
              ariaLabel={t("codeIndexAutoIndex")}
              onCheckedChange={(on) => change("code_index_auto_index", on)}
            />
          </Row>
          <NumberRow
            label={t("codeIndexMinFiles")}
            hint={t("codeIndexMinFilesHint")}
            value={typeof settings.code_index_min_files === "number" ? settings.code_index_min_files : 30}
            min={0}
            max={1_000_000}
            onCommit={(next) => change("code_index_min_files", next)}
            testId="code-index-min-files"
            t={t}
          />
          <NumberRow
            label={t("codeIndexMaxFiles")}
            hint={t("codeIndexMaxFilesHint")}
            value={typeof settings.code_index_max_files === "number" ? settings.code_index_max_files : 30000}
            min={1}
            max={1_000_000}
            onCommit={(next) => change("code_index_max_files", next)}
            testId="code-index-max-files"
            t={t}
          />
        </div>
      </Card>

      <Card title={t("cardCodeIndexStore")} actions={entries.length > 0 ? (
        <ConfirmButton
          armed={armedSweep}
          label={t("codeIndexSweep", { count: sweepCount })}
          confirmLabel={t("codeIndexConfirmSweep")}
          onArm={() => setArmedSweep(true)}
          onDisarm={() => setArmedSweep(false)}
          disabled={busy || sweepCount === 0}
          testId="code-index-sweep"
          confirmTestId="code-index-sweep-confirm"
          onConfirm={async () => {
            setArmedSweep(false);
            await act(() => api.codeIndexSweep(cwd || null), "codeIndexSweepFailed", "codeIndexSweepDone");
          }}
        />
      ) : undefined}>
        <div data-testid="code-index-store">
          <Row label={t("codeIndexStoreLocation")} hint={t("codeIndexStoreLocationHint")}>
            {data ? <Value>{data.store.dir}</Value> : null}
          </Row>
          <NumberRow
            label={t("codeIndexIdleDays")}
            hint={t("codeIndexIdleDaysHint")}
            value={typeof settings.code_index_max_idle_days === "number" ? settings.code_index_max_idle_days : 90}
            min={0}
            max={3650}
            onCommit={(next) => change("code_index_max_idle_days", next)}
            testId="code-index-idle-days"
            t={t}
          />
          <NumberRow
            label={t("codeIndexTotalMB")}
            hint={t("codeIndexTotalMBHint")}
            value={typeof settings.code_index_max_total_mb === "number" ? settings.code_index_max_total_mb : 0}
            min={0}
            max={1_000_000}
            onCommit={(next) => change("code_index_max_total_mb", next)}
            testId="code-index-total-mb"
            t={t}
          />
          {data === null && !error ? (
            <p className="px-4 py-3 text-caption text-tertiary" data-testid="code-index-loading">{t("codeIndexStatusLoading")}</p>
          ) : null}
          {data !== null && entries.length === 0 ? <Empty>{t("codeIndexEntriesEmpty")}</Empty> : null}
          {entries.map((entry) => (
            <Row
              key={entry.key}
              label={<span className="break-all">{entry.root ?? entry.key}</span>}
              hint={(
                <span className="grid gap-0.5">
                  <span data-testid={`code-index-entry-state-${entry.key}`}>
                    {entry.state === "ready"
                      ? t("codeIndexEntryReady", { files: entry.files, symbols: entry.symbols })
                      : entry.state === "building"
                        ? t("codeIndexStatusBuilding", { done: entry.filesDone, total: entry.files })
                        : entry.state === "error"
                          ? t("codeIndexEntryError")
                          : entry.state}
                    {" · "}
                    {sizeText(entry.bytes)}
                    {" · "}
                    {ageText(entry.lastUsedAt, now, t)}
                    {entry.inUse ? ` · ${t("codeIndexEntryInUse")}` : ""}
                    {entry.orphan ? ` · ${t("codeIndexEntryOrphan")}` : ""}
                  </span>
                  {entry.error ? <span className="text-pen-pink">{entry.error}</span> : null}
                </span>
              )}
            >
              <ConfirmButton
                armed={armedRemove === entry.key}
                label={t("codeIndexRemove")}
                confirmLabel={t("codeIndexConfirmRemove")}
                onArm={() => setArmedRemove(entry.key)}
                onDisarm={() => setArmedRemove((current) => (current === entry.key ? null : current))}
                disabled={busy || entry.inUse}
                testId={`code-index-remove-${entry.key}`}
                confirmTestId={`code-index-remove-confirm-${entry.key}`}
                onConfirm={async () => {
                  setArmedRemove(null);
                  const current = view?.root === entry.root || entry.root === null;
                  await act(
                    () => api.codeIndexRemove(current && view?.root ? { cwd: view.root } : entry.root ? { cwd: entry.root } : { key: entry.key }),
                    "codeIndexRemoveFailed",
                  );
                }}
              />
            </Row>
          ))}
        </div>
      </Card>
    </>
  );
}
