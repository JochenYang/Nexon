"use client";

/**
 * Scheduled tasks: create, edit, enable/disable, run now, stop in-flight runs, inspect history,
 * choose working folder & assistant delivery, and apply cron presets.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { History, LoaderCircle, Pencil, Play, Square, Trash2 } from "lucide-react";
import { Button } from "@/components/motion/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Switch } from "@/components/motion/switch";
import { Textarea } from "@/components/motion/textarea";
import { cn } from "@/lib/utils";
import {
  CRON_PRESETS,
  formatTaskTime,
  TaskHistoryPanel,
} from "../../components/task-runner-shared";
import { api, type ProjectGroup, type ScheduleLedgerRow, type ScheduleRow } from "../../api";
import { useI18n } from "../../i18n";
import { ActionButton, Card, Empty, Field, Input, Row } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

type Mode = "cron" | "every";

const EMPTY_FORM = {
  id: "" as string,
  name: "",
  prompt: "",
  script: "",
  mode: "every" as Mode,
  cron: "0 9 * * 1-5",
  minutes: "60",
  cwd: "__default__",
  deliver: false,
  enabled: true,
};

export function SchedulesPage({ projects = [] }: { projects?: ProjectGroup[] }) {
  const { t } = useSettingsStrings();
  const { locale } = useI18n();
  const zh = locale.startsWith("zh");
  const [rows, setRows] = useState<ScheduleRow[]>([]);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [askDelete, setAskDelete] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [historyOpen, setHistoryOpen] = useState<string | null>(null);
  const [historyRows, setHistoryRows] = useState<Record<string, ScheduleLedgerRow[]>>({});
  const [historyLoading, setHistoryLoading] = useState<string | null>(null);
  const [started, setStarted] = useState<string[]>([]);
  const rowsRef = useRef<ScheduleRow[]>([]);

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

  const loadHistory = useCallback(async (id: string) => {
    setHistoryLoading(id);
    try {
      const data = await api.scheduleHistory(id, 20);
      setHistoryRows((cur) => ({ ...cur, [id]: data.history }));
    } catch {
      // keep previous view
    } finally {
      setHistoryLoading((current) => (current === id ? null : current));
    }
  }, []);

  useEffect(() => { void reload(); }, [reload]);

  const anyRunning = rows.some((row) => row.running === true);
  // Poll while any task is in flight or was just triggered (fixes stale polling after the first run).
  useEffect(() => {
    if (!anyRunning && started.length === 0) return;
    const timer = setInterval(() => {
      void reload().then((ok) => {
        if (!ok) return;
        setStarted((current) => {
          const next = current.filter((id) => {
            const row = rowsRef.current.find((candidate) => candidate.id === id);
            return row?.running === true;
          });
          return next.length === current.length ? current : next;
        });
        if (historyOpen) void loadHistory(historyOpen);
      });
    }, 2000);
    return () => clearInterval(timer);
  }, [anyRunning, started, reload, historyOpen, loadHistory]);

  const messageOf = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));
  const note = (id: string, text: string) => setNotes((current) => ({ ...current, [id]: text }));

  const run = async (id: string, work: () => Promise<string>): Promise<boolean> => {
    let failure: unknown = null;
    try {
      note(id, await work());
    } catch (err) {
      note(id, "");
      failure = err;
    }
    const reloaded = await reload();
    if (reloaded) setError(failure === null ? "" : messageOf(failure));
    if (historyOpen === id) void loadHistory(id);
    return failure === null && reloaded;
  };

  const openEdit = (row: ScheduleRow) => {
    setError("");
    setForm({
      id: row.id,
      name: row.name ?? "",
      prompt: row.prompt,
      script: row.script ?? "",
      mode: row.cron ? "cron" : "every",
      cron: row.cron ?? "0 9 * * 1-5",
      minutes: String(row.everyMinutes ?? 60),
      cwd: row.cwd ?? "__default__",
      deliver: row.deliver === "assistant",
      enabled: row.enabled,
    });
    setEditing(true);
  };

  const submitForm = async (): Promise<boolean> => {
    let failure: unknown = null;
    try {
      const minutes = Number(form.minutes);
      await api.saveSchedule({
        ...(form.id ? { id: form.id } : {}),
        name: form.name.trim() || null,
        prompt: form.prompt.trim(),
        ...(form.script.trim() ? { script: form.script.trim() } : {}),
        cron: form.mode === "cron" ? form.cron.trim() : null,
        everyMinutes: form.mode === "every" ? (Number.isFinite(minutes) ? minutes : null) : null,
        cwd: form.cwd === "__default__" ? null : form.cwd,
        deliver: form.deliver ? "assistant" : null,
        enabled: form.id ? form.enabled : true,
      });
      setEditing(false);
      setForm(EMPTY_FORM);
    } catch (err) {
      failure = err;
    }
    const reloaded = await reload();
    if (reloaded) setError(failure === null ? "" : messageOf(failure));
    return failure === null && reloaded;
  };

  const cadence = (row: ScheduleRow): string =>
    row.cron ? row.cron : row.everyMinutes ? t("scheduleEveryHint", { minutes: row.everyMinutes }) : "—";

  return (
    <Card title={t("cardSchedules")}>
      {rows.length === 0 ? <Empty>{t("schedulesEmpty")}</Empty> : null}

      {rows.map((row) => {
        const isRunning = row.running === true;
        const label = row.name?.trim() || row.prompt || row.script || "";
        const showHistory = historyOpen === row.id;
        const entries = historyRows[row.id] ?? [];
        return (
          <div key={row.id} data-schedule-id={row.id} className="space-y-2 px-4 py-3">
            <div className="flex flex-wrap items-start gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate text-body font-medium text-foreground">{label}</span>
                  {isRunning ? (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-pen-blue/35 bg-pen-blue/10 px-2 py-0.5 text-[11px] font-medium leading-none text-pen-blue">
                      <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                      {zh ? "运行中" : "Running"}
                    </span>
                  ) : null}
                  {row.deliver === "assistant" ? (
                    <span className="shrink-0 rounded-full border border-border bg-sidebar px-2 py-0.5 text-[11px] leading-none text-muted-foreground">
                      {zh ? "投递到 Nex精灵" : "Deliver to assistant"}
                    </span>
                  ) : null}
                </div>
                {row.name?.trim() ? (
                  <p className="mt-0.5 line-clamp-2 text-caption text-muted-foreground">{row.prompt || row.script || ""}</p>
                ) : null}
                <p className="mt-1 font-mono text-caption text-tertiary">
                  {cadence(row)}{row.cwd ? ` · ${row.cwd}` : ""}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Switch
                  checked={row.enabled}
                  ariaLabel={t("scheduleEnabled")}
                  data-testid="schedule-enabled"
                  onCheckedChange={(enabled) => void run(row.id, async () => {
                    await api.saveSchedule({
                      id: row.id, name: row.name ?? null, prompt: row.prompt,
                      ...(row.script ? { script: row.script } : {}), cron: row.cron,
                      everyMinutes: row.everyMinutes, cwd: row.cwd, deliver: row.deliver ?? null, enabled,
                    });
                    return "";
                  })}
                />
                {isRunning ? (
                  <ActionButton
                    variant="outline"
                    size="sm"
                    data-testid="schedule-stop"
                    onAction={() => run(row.id, async () => {
                      await api.stopSchedule(row.id);
                      return zh ? "已发送停止信号" : "Stop requested";
                    })}
                  >
                    <Square className="size-3 fill-current" aria-hidden="true" />
                    <span>{zh ? "停止" : "Stop"}</span>
                  </ActionButton>
                ) : (
                  <ActionButton
                    variant="ghost"
                    size="sm"
                    data-testid="schedule-run"
                    onAction={() => run(row.id, async () => {
                      const answer = await api.runSchedule(row.id);
                      if (answer.started) setStarted((cur) => (cur.includes(row.id) ? cur : [...cur, row.id]));
                      if (answer.skipped) return t("scheduleSkipped");
                      return answer.error ?? "";
                    })}
                  >
                    <Play className="size-3.5" aria-hidden="true" />
                    <span>{t("scheduleRun")}</span>
                  </ActionButton>
                )}
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-7 rounded-md"
                  aria-label={zh ? "编辑" : "Edit"}
                  data-testid="schedule-edit"
                  onClick={() => openEdit(row)}
                >
                  <Pencil className="size-3.5" aria-hidden="true" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className={cn("size-7 rounded-md", showHistory && "bg-sidebar-accent text-foreground")}
                  aria-label={zh ? "运行记录" : "Run history"}
                  aria-busy={historyLoading === row.id}
                  data-testid="schedule-history"
                  onClick={() => {
                    if (showHistory) {
                      setHistoryOpen(null);
                      return;
                    }
                    setHistoryOpen(row.id);
                    void loadHistory(row.id);
                  }}
                >
                  {historyLoading === row.id
                    ? <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                    : <History className="size-3.5" aria-hidden="true" />}
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-7 rounded-md text-muted-foreground hover:text-pen-pink"
                  aria-label={t("providersDelete")}
                  data-testid="schedule-delete"
                  onClick={() => setAskDelete(row.id)}
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
            </div>

            <div className="flex flex-wrap gap-x-4 gap-y-1 text-caption tabular-nums text-tertiary">
              <span>{t("scheduleLastRun")}: {formatTaskTime(row.lastRun, t("scheduleNever"))}</span>
              <span>{t("scheduleNextRun")}: {row.enabled ? formatTaskTime(row.nextRun, t("scheduleNever")) : (zh ? "已暂停" : "Paused")}</span>
              {row.lastError ? <span className="text-pen-pink">{t("scheduleLastError")}: {row.lastError}</span> : null}
            </div>

            {showHistory ? (
              <TaskHistoryPanel entries={entries} zh={zh} testId="schedule-history-panel" />
            ) : null}

            {askDelete === row.id ? (
              <div className="flex items-center gap-2" data-testid="schedule-delete-ask">
                <span className="text-caption text-muted-foreground">{t("scheduleDeleteAsk")}</span>
                <Button variant="ghost" size="sm" onClick={() => setAskDelete(null)}>{t("providersCancel")}</Button>
                <ActionButton
                  variant="outline"
                  size="sm"
                  className="text-destructive"
                  data-testid="schedule-delete-confirm"
                  onAction={() => run(row.id, async () => {
                    await api.deleteSchedule(row.id);
                    setAskDelete(null);
                    return "";
                  })}
                >
                  {t("providersDelete")}
                </ActionButton>
              </div>
            ) : null}

            {notes[row.id] ? (
              <p data-testid="schedule-note" className="text-caption text-tertiary">{notes[row.id]}</p>
            ) : null}
          </div>
        );
      })}

      {editing ? (
        <div className="space-y-3 bg-sidebar/30 px-4 py-4">
          <p className="text-body font-semibold text-foreground">
            {form.id ? (zh ? "编辑定时任务" : "Edit schedule") : t("scheduleAdd")}
          </p>
          <Field label={zh ? "任务名称（可选）" : "Name (optional)"}>
            <Input
              data-testid="schedule-name"
              value={form.name}
              placeholder={zh ? "例如：每日代码巡检" : "e.g. Daily repo check"}
              onChange={(value) => setForm((c) => ({ ...c, name: value }))}
            />
          </Field>
          <Field label={t("schedulePrompt")} hint={t("schedulePromptHint")}>
            <Textarea
              data-testid="schedule-prompt"
              value={form.prompt}
              rows={3}
              onChange={(value) => setForm((c) => ({ ...c, prompt: value }))}
            />
          </Field>
          <Field
            label={zh ? "保存的脚本（可选）" : "Saved script (optional)"}
            hint={zh
              ? "相对路径，脚本须在已信任项目的 .nexon/scripts 或 ~/.nexon/scripts 下并已加入 scripts.allowlist.json；填写后到点运行该脚本而不是提示词"
              : "Relative path under a trusted project's .nexon/scripts or ~/.nexon/scripts, listed in scripts.allowlist.json; when set, the job runs the script instead of the prompt"}
          >
            <Input
              data-testid="schedule-script"
              value={form.script}
              placeholder="tools/report.js"
              spellCheck={false}
              onChange={(value) => setForm((c) => ({ ...c, script: value }))}
            />
          </Field>
          <div className="grid gap-3 md:grid-cols-2">
            <Field label={t("scheduleWhen")}>
              <Select value={form.mode} onValueChange={(value) => setForm((c) => ({ ...c, mode: value as Mode }))}>
                <SelectTrigger compact className="w-full" aria-label={t("scheduleWhen")} data-testid="schedule-mode"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="every">{t("scheduleModeEvery")}</SelectItem>
                  <SelectItem value="cron">{t("scheduleModeCron")}</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            {form.mode === "cron" ? (
              <Field label={t("scheduleCron")}>
                <Input
                  data-testid="schedule-cron"
                  value={form.cron}
                  spellCheck={false}
                  onChange={(value) => setForm((c) => ({ ...c, cron: value }))}
                />
              </Field>
            ) : (
              <Field label={t("scheduleEvery")}>
                <Input
                  data-testid="schedule-minutes"
                  value={form.minutes}
                  inputMode="numeric"
                  onChange={(value) => setForm((c) => ({ ...c, minutes: value }))}
                />
              </Field>
            )}
          </div>
          {form.mode === "cron" ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {CRON_PRESETS.map((preset) => (
                <Button
                  key={preset.cron}
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 px-2.5 text-caption"
                  onClick={() => setForm((c) => ({ ...c, cron: preset.cron }))}
                >
                  {zh ? preset.zh : preset.en}
                </Button>
              ))}
            </div>
          ) : null}
          <div className="grid gap-3 md:grid-cols-2">
            <Field label={zh ? "工作目录" : "Working folder"} hint={zh ? "定时任务只在已信任目录中执行" : "Runs only in trusted folders"}>
              <Select value={form.cwd} onValueChange={(value) => { if (value !== null) setForm((c) => ({ ...c, cwd: value })); }}>
                <SelectTrigger compact className="w-full" aria-label={zh ? "工作目录" : "Working folder"} data-testid="schedule-cwd">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__default__">{zh ? "默认目录" : "Default folder"}</SelectItem>
                  {projects.filter((p): p is ProjectGroup & { path: string } => typeof p.path === "string" && p.path.length > 0).map((project) => (
                    <SelectItem key={project.path} value={project.path}>{project.name || project.path}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-background px-3 py-2">
              <div className="min-w-0">
                <p className="text-body text-foreground">{zh ? "结果投递到 Nex精灵" : "Deliver to assistant"}</p>
                <p className="text-caption text-tertiary">{zh ? "完成后追加摘要到助手会话" : "Append final reply to assistant"}</p>
              </div>
              <Switch
                checked={form.deliver}
                ariaLabel={zh ? "结果投递到 Nex精灵" : "Deliver to assistant"}
                onCheckedChange={(deliver) => setForm((c) => ({ ...c, deliver }))}
              />
            </div>
          </div>
          <div className="flex gap-2">
            <ActionButton size="sm" data-testid="schedule-save" onAction={submitForm}>{t("providersSave")}</ActionButton>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setEditing(false);
                setForm(EMPTY_FORM);
              }}
            >
              {t("providersCancel")}
            </Button>
          </div>
        </div>
      ) : (
        <Row label={t("scheduleAdd")}>
          <Button
            variant="secondary"
            size="sm"
            data-testid="schedule-add"
            onClick={() => {
              setForm(EMPTY_FORM);
              setEditing(true);
            }}
          >
            {t("scheduleAdd")}
          </Button>
        </Row>
      )}

      {error ? <p data-testid="schedule-error" className="px-4 pb-3 text-caption text-pen-pink">{error}</p> : null}
    </Card>
  );
}
