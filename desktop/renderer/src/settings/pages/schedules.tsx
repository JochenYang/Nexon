"use client";

/**
 * The tasks the service runs on a timer. Nothing here starts a run by itself: the page shows what
 * the service last did, and a task can be run once by hand. A task that is already running says so
 * instead of starting a second time.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/motion/button";
import { Input } from "@/components/motion/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Switch } from "@/components/motion/switch";
import { api, type ScheduleRow } from "../../api";
import { Card, Empty, Field, Row } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

type Mode = "cron" | "every";

/** Epoch milliseconds as a short local time; the service stores absolute instants. */
function when(value: number | null, never: string): string {
  if (value === null) return never;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? never : at.toLocaleString();
}

export function SchedulesPage() {
  const { t } = useSettingsStrings();
  const [rows, setRows] = useState<ScheduleRow[]>([]);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ prompt: "", mode: "every" as Mode, cron: "", minutes: "60" });
  const [askDelete, setAskDelete] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  // What the last read returned, for the poll below to look at without re-rendering on every tick.
  const rowsRef = useRef<ScheduleRow[]>([]);
  const [started, setStarted] = useState<string[]>([]);

  /** Re-read the list. A load failure is reported; a success leaves the last action's message alone. */
  const reload = useCallback(async (): Promise<boolean> => {
    try {
      const data = await api.schedules();
      rowsRef.current = data.schedules;
      setRows(data.schedules);
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      return false;
    }
  }, []);

  useEffect(() => { void reload(); }, [reload]);

  // A run started by hand finishes inside the service, so the page keeps re-reading until the row
  // says what the run did.
  useEffect(() => {
    if (started.length === 0) return;
    const timer = setInterval(() => {
      void reload().then((ok) => {
        if (!ok) return;
        setStarted((current) => {
          const next = current.filter((id) => {
            const row = rowsRef.current.find((candidate) => candidate.id === id);
            return row !== undefined && row.lastRun === null && row.lastError === null;
          });
          return next.length === current.length ? current : next;
        });
      });
    }, 2000);
    return () => clearInterval(timer);
  }, [started, reload]);

  const messageOf = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));
  const note = (id: string, text: string) => setNotes((current) => ({ ...current, [id]: text }));

  /** Run one action against one task, then re-read: the action's outcome is the message to keep. */
  const run = async (id: string, work: () => Promise<string>) => {
    let failure: unknown = null;
    try {
      note(id, await work());
    } catch (error) {
      note(id, "");
      failure = error;
    }
    if (await reload()) setError(failure === null ? "" : messageOf(failure));
  };

  const create = async () => {
    let failure: unknown = null;
    try {
      const minutes = Number(form.minutes);
      await api.saveSchedule({
        prompt: form.prompt.trim(),
        cron: form.mode === "cron" ? form.cron.trim() : null,
        everyMinutes: form.mode === "every" ? (Number.isFinite(minutes) ? minutes : null) : null,
        enabled: true,
      });
      setAdding(false);
      setForm({ prompt: "", mode: "every", cron: "", minutes: "60" });
    } catch (error) {
      failure = error;
    }
    if (await reload()) setError(failure === null ? "" : messageOf(failure));
  };

  const cadence = (row: ScheduleRow): string =>
    row.cron ? row.cron : row.everyMinutes ? t("scheduleEveryHint", { minutes: row.everyMinutes }) : "—";

  return (
    <Card title={t("cardSchedules")}>
      {rows.length === 0 ? <Empty>{t("schedulesEmpty")}</Empty> : null}

      {rows.map((row) => (
        <div key={row.id} data-schedule-id={row.id} className="divide-y divide-border">
          <Row label={row.prompt} hint={cadence(row)}>
            <div className="flex items-center gap-2">
              <Switch
                checked={row.enabled}
                ariaLabel={t("scheduleEnabled")}
                data-testid="schedule-enabled"
                onCheckedChange={(enabled) => void run(row.id, async () => {
                  await api.saveSchedule({
                    id: row.id, prompt: row.prompt, cron: row.cron, everyMinutes: row.everyMinutes,
                    cwd: row.cwd, enabled,
                  });
                  return "";
                })}
              />
              <Button variant="ghost" size="sm" data-testid="schedule-run" onClick={() => void run(row.id, async () => {
                const answer = await api.runSchedule(row.id);
                // The service runs it in the background; the row changes when the run finishes.
                if (answer.started) setStarted((current) => (current.includes(row.id) ? current : [...current, row.id]));
                if (answer.skipped) return t("scheduleSkipped");
                return answer.error ?? "";
              })}>{t("scheduleRun")}</Button>
              <Button variant="ghost" size="sm" data-testid="schedule-delete" onClick={() => setAskDelete(row.id)}>
                {t("providersDelete")}
              </Button>
            </div>
          </Row>

          <div className="flex flex-wrap gap-x-4 gap-y-1 px-4 pb-3 text-caption text-tertiary">
            <span>{t("scheduleLastRun")}: {when(row.lastRun, t("scheduleNever"))}</span>
            <span>{t("scheduleNextRun")}: {when(row.nextRun, t("scheduleNever"))}</span>
            {row.lastError ? <span className="text-pen-pink">{t("scheduleLastError")}: {row.lastError}</span> : null}
          </div>

          {askDelete === row.id ? (
            <div className="flex items-center gap-2 px-4 pb-3" data-testid="schedule-delete-ask">
              <span className="text-caption text-muted-foreground">{t("scheduleDeleteAsk")}</span>
              <Button variant="ghost" size="sm" onClick={() => setAskDelete(null)}>{t("providersCancel")}</Button>
              <Button variant="outline" size="sm" className="text-destructive" data-testid="schedule-delete-confirm"
                onClick={() => void run(row.id, async () => {
                  await api.deleteSchedule(row.id);
                  setAskDelete(null);
                  return "";
                })}>{t("providersDelete")}</Button>
            </div>
          ) : null}

          {notes[row.id] ? (
            <p data-testid="schedule-note" className="px-4 pb-3 text-caption text-tertiary">{notes[row.id]}</p>
          ) : null}
        </div>
      ))}

      {adding ? (
        <div className="space-y-3 px-4 py-3">
          <Field label={t("schedulePrompt")}>
            <Input data-testid="schedule-prompt" value={form.prompt}
              onChange={(value) => setForm((c) => ({ ...c, prompt: value }))} />
          </Field>
          <p className="text-caption text-tertiary">{t("schedulePromptHint")}</p>
          <div className="grid gap-3 md:grid-cols-2">
            <Field label={t("scheduleWhen")}>
              <Select value={form.mode} onValueChange={(value) => setForm((c) => ({ ...c, mode: value as Mode }))}>
                <SelectTrigger className="w-full" aria-label={t("scheduleWhen")} data-testid="schedule-mode"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="every">{t("scheduleModeEvery")}</SelectItem>
                  <SelectItem value="cron">{t("scheduleModeCron")}</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            {form.mode === "cron" ? (
              <Field label={t("scheduleCron")}>
                <Input data-testid="schedule-cron" value={form.cron} spellCheck={false}
                  onChange={(value) => setForm((c) => ({ ...c, cron: value }))} />
              </Field>
            ) : (
              <Field label={t("scheduleEvery")}>
                <Input data-testid="schedule-minutes" value={form.minutes} inputMode="numeric"
                  onChange={(value) => setForm((c) => ({ ...c, minutes: value }))} />
              </Field>
            )}
          </div>
          <div className="flex gap-2">
            <Button size="sm" data-testid="schedule-save" onClick={() => void create()}>{t("providersSave")}</Button>
            <Button variant="ghost" size="sm" onClick={() => setAdding(false)}>{t("providersCancel")}</Button>
          </div>
        </div>
      ) : (
        <Row label={t("scheduleAdd")}>
          <Button variant="secondary" size="sm" data-testid="schedule-add" onClick={() => setAdding(true)}>
            {t("scheduleAdd")}
          </Button>
        </Row>
      )}

      {error ? <p data-testid="schedule-error" className="px-4 pb-3 text-caption text-pen-pink">{error}</p> : null}
    </Card>
  );
}
