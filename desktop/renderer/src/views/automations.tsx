"use client";

/**
 * Automations workbench: multi-step automated workflows triggered manually, on a schedule, or when
 * a foreground session turn finishes. Shares the scheduler's trusted-folder and unattended guards.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CalendarClock,
  History,
  LoaderCircle,
  Pencil,
  Play,
  Plus,
  Sparkles,
  Square,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { Button } from "@/components/motion/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Switch } from "@/components/motion/switch";
import { Textarea } from "@/components/motion/textarea";
import { TooltipButton } from "@/components/tooltip-button";
import { cn } from "@/lib/utils";
import {
  CRON_PRESETS,
  formatTaskTime,
  outcomeBadgeClass,
  outcomeLabel,
  TaskHistoryPanel,
} from "../components/task-runner-shared";
import {
  api,
  type AutomationLedgerRow,
  type AutomationRow,
  type AutomationStep,
  type AutomationTrigger,
  type ProjectGroup,
} from "../api";
import { useI18n } from "../i18n";
import { Card, Empty, Field, Input } from "../settings/shared";

interface TemplateDef {
  id: string;
  zhName: string;
  enName: string;
  zhDesc: string;
  enDesc: string;
  trigger: AutomationTrigger;
  cron: string | null;
  everyMinutes: number | null;
  steps: AutomationStep[];
  deliver: "assistant" | null;
}

const TEMPLATES: readonly TemplateDef[] = [
  {
    id: "daily-git-digest",
    zhName: "每日 Git 变更摘要",
    enName: "Daily Git Digest",
    zhDesc: "每个工作日早上汇总最近提交、改动文件与待跟进事项。",
    enDesc: "Summarize recent commits, changed files, and follow-ups every weekday morning.",
    trigger: "schedule",
    cron: "0 9 * * 1-5",
    everyMinutes: null,
    deliver: "assistant",
    steps: [
      { title: "Inspect recent commits", prompt: "Inspect git log from the last 24 hours and current git status." },
      { title: "Write concise digest", prompt: "Summarize key changes, potential risks, and next suggested actions." },
    ],
  },
  {
    id: "repo-health-check",
    zhName: "代码健康与风险巡检",
    enName: "Repository Health Check",
    zhDesc: "手动触发：检查类型错误、失败测试与遗留 TODO。",
    enDesc: "On-demand check for type errors, failing tests, and stale TODOs.",
    trigger: "manual",
    cron: null,
    everyMinutes: null,
    deliver: "assistant",
    steps: [
      { title: "Check project status", prompt: "Inspect package.json scripts and check git status." },
      { title: "Scan risks", prompt: "Check recent changes for obvious bugs, leftover debug logs, or missing tests." },
    ],
  },
  {
    id: "turn-end-notes",
    zhName: "回合完成自动复盘",
    enName: "Post-Turn Summary",
    zhDesc: "前台会话每完成一轮任务，自动提炼简短进展并投递到 Nex精灵。",
    enDesc: "Whenever a session turn completes, distill a concise recap and deliver it.",
    trigger: "session_end",
    cron: null,
    everyMinutes: null,
    deliver: "assistant",
    steps: [
      { title: "Summarize outcome", prompt: "Review the latest workspace changes and record a 3-bullet recap of what finished and what needs attention." },
    ],
  },
  {
    id: "weekly-docs-audit",
    zhName: "每周文档同步检查",
    enName: "Weekly Docs Audit",
    zhDesc: "每周一检查 README 与代码入口是否保持一致。",
    enDesc: "Every Monday check whether README and docs match the current codebase.",
    trigger: "schedule",
    cron: "0 10 * * 1",
    everyMinutes: null,
    deliver: "assistant",
    steps: [
      { title: "Compare entry points", prompt: "Compare README commands and directory descriptions with package.json and actual files." },
      { title: "Report drift", prompt: "List any outdated documentation lines and propose concise updates." },
    ],
  },
];

interface FormState {
  id: string;
  name: string;
  description: string;
  trigger: AutomationTrigger;
  scheduleMode: "cron" | "every";
  cron: string;
  everyMinutes: string;
  cwd: string;
  deliver: boolean;
  enabled: boolean;
  steps: AutomationStep[];
}

const DEFAULT_FORM: FormState = {
  id: "",
  name: "",
  description: "",
  trigger: "manual",
  scheduleMode: "cron",
  cron: "0 9 * * 1-5",
  everyMinutes: "60",
  cwd: "__default__",
  deliver: true,
  enabled: true,
  steps: [{ title: "", prompt: "" }],
};

export function AutomationsView({
  projects = [],
  onClose,
}: {
  projects?: ProjectGroup[];
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const zh = locale.startsWith("zh");
  const [rows, setRows] = useState<AutomationRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<FormState>(DEFAULT_FORM);
  const [askDelete, setAskDelete] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState<string | null>(null);
  const [historyMap, setHistoryMap] = useState<Record<string, AutomationLedgerRow[]>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [started, setStarted] = useState<string[]>([]);
  const rowsRef = useRef<AutomationRow[]>([]);

  const reload = useCallback(async (): Promise<boolean> => {
    try {
      const data = await api.automations();
      rowsRef.current = data.automations;
      setRows(data.automations);
      setError("");
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setLoading(false);
    }
  }, []);

  const loadHistory = useCallback(async (id: string) => {
    try {
      const data = await api.automationHistory(id, 20);
      setHistoryMap((cur) => ({ ...cur, [id]: data.history }));
    } catch {
      // keep existing rows
    }
  }, []);

  useEffect(() => { void reload(); }, [reload]);

  const anyRunning = rows.some((r) => r.running);
  useEffect(() => {
    if (!anyRunning && started.length === 0) return;
    const timer = setInterval(() => {
      void reload().then((ok) => {
        if (!ok) return;
        setStarted((cur) => cur.filter((id) => rowsRef.current.find((r) => r.id === id)?.running === true));
        if (historyOpen) void loadHistory(historyOpen);
      });
    }, 2000);
    return () => clearInterval(timer);
  }, [anyRunning, started, reload, historyOpen, loadHistory]);

  const stats = useMemo(() => ({
    total: rows.length,
    enabled: rows.filter((r) => r.enabled).length,
    running: rows.filter((r) => r.running).length,
    runs: rows.reduce((sum, r) => sum + (r.runCount || 0), 0),
  }), [rows]);

  const triggerLabel = (trigger: AutomationTrigger) => {
    if (trigger === "schedule") return zh ? "定时触发" : "Scheduled";
    if (trigger === "session_end") return zh ? "回合结束" : "On turn end";
    return zh ? "手动触发" : "Manual";
  };

  const applyTemplate = (tpl: TemplateDef) => {
    setForm({
      id: "",
      name: zh ? tpl.zhName : tpl.enName,
      description: zh ? tpl.zhDesc : tpl.enDesc,
      trigger: tpl.trigger,
      scheduleMode: tpl.cron ? "cron" : "every",
      cron: tpl.cron ?? "0 9 * * 1-5",
      everyMinutes: String(tpl.everyMinutes ?? 60),
      cwd: projects[0]?.path ?? "__default__",
      deliver: tpl.deliver === "assistant",
      enabled: true,
      steps: tpl.steps.map((s) => ({ ...s })),
    });
    setEditing(true);
    setError("");
  };

  const openEdit = (row: AutomationRow) => {
    setForm({
      id: row.id,
      name: row.name,
      description: row.description ?? "",
      trigger: row.trigger,
      scheduleMode: row.cron ? "cron" : "every",
      cron: row.cron ?? "0 9 * * 1-5",
      everyMinutes: String(row.everyMinutes ?? 60),
      cwd: row.cwd ?? "__default__",
      deliver: row.deliver === "assistant",
      enabled: row.enabled,
      steps: row.steps.length > 0 ? row.steps.map((s) => ({ ...s })) : [{ title: "", prompt: "" }],
    });
    setEditing(true);
    setError("");
  };

  const submitForm = async () => {
    try {
      const minutes = Number(form.everyMinutes);
      await api.saveAutomation({
        ...(form.id ? { id: form.id } : {}),
        name: form.name.trim(),
        description: form.description.trim() || null,
        trigger: form.trigger,
        cron: form.trigger === "schedule" && form.scheduleMode === "cron" ? form.cron.trim() : null,
        everyMinutes: form.trigger === "schedule" && form.scheduleMode === "every" && Number.isFinite(minutes) ? minutes : null,
        cwd: form.cwd === "__default__" ? null : form.cwd,
        steps: form.steps.map((s, idx) => ({
          title: s.title.trim() || (zh ? `步骤 ${idx + 1}` : `Step ${idx + 1}`),
          prompt: s.prompt.trim(),
        })),
        deliver: form.deliver ? "assistant" : null,
        enabled: form.id ? form.enabled : true,
      });
      setEditing(false);
      setForm(DEFAULT_FORM);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const updateStep = (index: number, patch: Partial<AutomationStep>) => {
    setForm((cur) => ({
      ...cur,
      steps: cur.steps.map((step, i) => (i === index ? { ...step, ...patch } : step)),
    }));
  };

  const note = (id: string, text: string) => setNotes((cur) => ({ ...cur, [id]: text }));

  return (
    <div className="mx-auto w-full max-w-4xl space-y-4 px-6 py-6" data-testid="automations-view">
      <header className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <Zap className="size-icon-m text-foreground" aria-hidden="true" />
            <h2 className="font-serif text-title text-foreground">{t("automations")}</h2>
          </div>
          <p className="mt-0.5 text-caption text-muted-foreground">
            {zh
              ? "把可复用的多步工作流按定时、手动或回合结束事件自动运行，全程遵循已信任目录与安全边界。"
              : "Run reusable multi-step workflows manually, on a schedule, or when a session turn completes."}
          </p>
        </div>
        <Button
          variant="primary"
          size="sm"
          data-testid="automation-new"
          onClick={() => {
            setForm({ ...DEFAULT_FORM, cwd: projects[0]?.path ?? "__default__" });
            setEditing(true);
            setError("");
          }}
        >
          <Plus className="size-3.5" aria-hidden="true" />
          <span>{zh ? "新建自动化" : "New automation"}</span>
        </Button>
        <TooltipButton label={t("close")} variant="ghost" size="icon" data-testid="automations-close" onClick={onClose}>
          <X className="size-icon-s" aria-hidden="true" />
        </TooltipButton>
      </header>

      {/* KPI overview */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 tabular-nums">
        <section className="rounded-lg border border-border bg-card p-3">
          <p className="text-caption text-tertiary">{zh ? "自动化总数" : "Total"}</p>
          <p className="mt-1 text-title font-semibold text-foreground">{stats.total}</p>
        </section>
        <section className="rounded-lg border border-border bg-card p-3">
          <p className="text-caption text-tertiary">{zh ? "已启用" : "Enabled"}</p>
          <p className="mt-1 text-title font-semibold text-foreground">{stats.enabled}</p>
        </section>
        <section className="rounded-lg border border-border bg-card p-3">
          <p className="text-caption text-tertiary">{zh ? "运行中" : "Running"}</p>
          <p className="mt-1 text-title font-semibold text-pen-blue">{stats.running}</p>
        </section>
        <section className="rounded-lg border border-border bg-card p-3">
          <p className="text-caption text-tertiary">{zh ? "累计执行" : "Total runs"}</p>
          <p className="mt-1 text-title font-semibold text-foreground">{stats.runs}</p>
        </section>
      </div>

      {error ? (
        <div className="rounded-lg border border-destructive/40 bg-background px-4 py-2.5 text-caption text-destructive">
          {error}
        </div>
      ) : null}

      {/* Create / Edit form */}
      {editing ? (
        <Card title={form.id ? (zh ? "编辑自动化" : "Edit automation") : (zh ? "新建自动化" : "New automation")}>
          <div className="space-y-4 px-4 py-4">
            <div className="grid gap-3 md:grid-cols-2">
              <Field label={zh ? "名称" : "Name"}>
                <Input
                  data-testid="automation-name"
                  value={form.name}
                  placeholder={zh ? "例如：每日代码摘要" : "e.g. Daily repo digest"}
                  onChange={(name) => setForm((c) => ({ ...c, name }))}
                />
              </Field>
              <Field label={zh ? "触发方式" : "Trigger"}>
                <Select
                  value={form.trigger}
                  onValueChange={(value) => setForm((c) => ({ ...c, trigger: value as AutomationTrigger }))}
                >
                  <SelectTrigger compact className="w-full" aria-label={zh ? "触发方式" : "Trigger"} data-testid="automation-trigger">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="manual">{zh ? "手动触发（一键工作流）" : "Manual"}</SelectItem>
                    <SelectItem value="schedule">{zh ? "定时触发（Cron / 间隔）" : "Scheduled"}</SelectItem>
                    <SelectItem value="session_end">{zh ? "会话回合完成时" : "On session turn end"}</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            </div>

            <Field label={zh ? "说明（可选）" : "Description (optional)"}>
              <Input
                value={form.description}
                placeholder={zh ? "简短描述这个自动化的用途" : "Brief description of what this automation does"}
                onChange={(description) => setForm((c) => ({ ...c, description }))}
              />
            </Field>

            {form.trigger === "schedule" ? (
              <div className="space-y-2 rounded-lg border border-border bg-sidebar/40 p-3">
                <div className="grid gap-3 md:grid-cols-2">
                  <Field label={zh ? "调度模式" : "Schedule mode"}>
                    <Select
                      value={form.scheduleMode}
                      onValueChange={(value) => setForm((c) => ({ ...c, scheduleMode: value as "cron" | "every" }))}
                    >
                      <SelectTrigger compact className="w-full" aria-label={zh ? "调度模式" : "Schedule mode"}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="cron">{zh ? "Cron 表达式" : "Cron expression"}</SelectItem>
                        <SelectItem value="every">{zh ? "固定间隔（分钟）" : "Interval (minutes)"}</SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                  {form.scheduleMode === "cron" ? (
                    <Field label="Cron">
                      <Input
                        value={form.cron}
                        spellCheck={false}
                        onChange={(cron) => setForm((c) => ({ ...c, cron }))}
                      />
                    </Field>
                  ) : (
                    <Field label={zh ? "每隔（分钟）" : "Every (minutes)"}>
                      <Input
                        value={form.everyMinutes}
                        inputMode="numeric"
                        onChange={(everyMinutes) => setForm((c) => ({ ...c, everyMinutes }))}
                      />
                    </Field>
                  )}
                </div>
                {form.scheduleMode === "cron" ? (
                  <div className="flex flex-wrap gap-1.5">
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
              </div>
            ) : null}

            <div className="grid gap-3 md:grid-cols-2">
              <Field
                label={zh ? "作用项目目录" : "Project folder"}
                hint={form.trigger === "session_end"
                  ? (zh ? "未选项目时在触发它的会话目录运行；仅在已信任目录中自动执行" : "Without a folder, runs in the folder of the conversation that ended the turn; only in trusted folders")
                  : (zh ? "未选项目时在 Nexon 的自动化工作区运行；仅在已信任目录中自动执行" : "Without a folder, runs in Nexon's automation workspace; only in trusted folders")}
              >
                <Select value={form.cwd} onValueChange={(cwd) => { if (cwd !== null) setForm((c) => ({ ...c, cwd })); }}>
                  <SelectTrigger compact className="w-full" aria-label={zh ? "作用项目目录" : "Project folder"}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__default__">
                      {form.trigger === "session_end"
                        ? (zh ? "跟随触发会话目录" : "Follow the conversation's folder")
                        : (zh ? "默认自动化目录" : "Default automation folder")}
                    </SelectItem>
                    {projects.filter((p): p is ProjectGroup & { path: string } => typeof p.path === "string" && p.path.length > 0).map((p) => (
                      <SelectItem key={p.path} value={p.path}>{p.name || p.path}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-background px-3 py-2">
                <div className="min-w-0">
                  <p className="text-body text-foreground">{zh ? "结果投递到 Nex精灵" : "Deliver to assistant"}</p>
                  <p className="text-caption text-tertiary">{zh ? "完成后把摘要追加到助手会话" : "Append summary to assistant chat"}</p>
                </div>
                <Switch
                  checked={form.deliver}
                  ariaLabel={zh ? "结果投递到 Nex精灵" : "Deliver to assistant"}
                  onCheckedChange={(deliver) => setForm((c) => ({ ...c, deliver }))}
                />
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <p className="text-body font-semibold text-foreground">{zh ? "执行步骤" : "Workflow steps"}</p>
                {form.steps.length < 8 ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setForm((c) => ({ ...c, steps: [...c.steps, { title: "", prompt: "" }] }))}
                  >
                    <Plus className="size-3.5" aria-hidden="true" />
                    <span>{zh ? "添加步骤" : "Add step"}</span>
                  </Button>
                ) : null}
              </div>
              {form.steps.map((step, index) => (
                <div key={index} className="space-y-2 rounded-lg border border-border bg-sidebar/30 p-3">
                  <div className="flex items-center gap-2">
                    <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-border bg-background text-[11px] font-medium tabular-nums text-foreground">
                      {index + 1}
                    </span>
                    <Input
                      value={step.title}
                      placeholder={zh ? `步骤 ${index + 1} 标题` : `Step ${index + 1} title`}
                      onChange={(title) => updateStep(index, { title })}
                      className="flex-1"
                    />
                    {form.steps.length > 1 ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-7 rounded-md"
                        aria-label={zh ? "移除步骤" : "Remove step"}
                        onClick={() => setForm((c) => ({ ...c, steps: c.steps.filter((_, i) => i !== index) }))}
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                      </Button>
                    ) : null}
                  </div>
                  <Textarea
                    value={step.prompt}
                    rows={2}
                    placeholder={zh ? "写下这一步要执行的指令…" : "Describe what this step should do…"}
                    onChange={(prompt) => updateStep(index, { prompt })}
                  />
                </div>
              ))}
            </div>

            <div className="flex items-center justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setEditing(false)}>
                {zh ? "取消" : "Cancel"}
              </Button>
              <Button size="sm" data-testid="automation-save" onClick={() => void submitForm()}>
                {zh ? "保存自动化" : "Save automation"}
              </Button>
            </div>
          </div>
        </Card>
      ) : null}

      {/* Automations list */}
      <Card title={zh ? "已配置的自动化" : "Configured automations"}>
        {loading ? (
          <Empty>{zh ? "正在加载…" : "Loading…"}</Empty>
        ) : rows.length === 0 ? (
          <Empty>{zh ? "还没有自动化任务，可以从下方模板一键开始，或点击右上角「新建自动化」。" : "No automations yet. Start from a template below or create one."}</Empty>
        ) : (
          rows.map((row) => {
            const showHistory = historyOpen === row.id;
            const entries = historyMap[row.id] ?? [];
            return (
              <div key={row.id} data-automation-id={row.id} className="space-y-2 px-4 py-3.5">
                <div className="flex flex-wrap items-start gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-body font-semibold text-foreground">{row.name}</span>
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-sidebar px-2 py-0.5 text-[11px] leading-none text-muted-foreground">
                        {row.trigger === "schedule" ? <CalendarClock className="size-3" aria-hidden="true" /> : <Zap className="size-3" aria-hidden="true" />}
                        {triggerLabel(row.trigger)}
                      </span>
                      <span className="shrink-0 rounded-full border border-border bg-background px-2 py-0.5 text-[11px] tabular-nums leading-none text-tertiary">
                        {zh ? `${row.steps.length} 步` : `${row.steps.length} steps`}
                      </span>
                      {row.running ? (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-pen-blue/35 bg-pen-blue/10 px-2 py-0.5 text-[11px] font-medium leading-none text-pen-blue">
                          <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                          {zh ? "运行中" : "Running"}
                        </span>
                      ) : row.lastOutcome ? (
                        <span className={cn("shrink-0 rounded-full border px-2 py-0.5 text-[11px] leading-none", outcomeBadgeClass(row.lastOutcome))}>
                          {outcomeLabel(row.lastOutcome, zh)}
                        </span>
                      ) : null}
                    </div>
                    {row.description ? (
                      <p className="mt-1 text-caption text-muted-foreground">{row.description}</p>
                    ) : null}
                    <p className="mt-1 font-mono text-caption text-tertiary">
                      {row.trigger === "schedule"
                        ? (row.cron ?? `${row.everyMinutes}m`)
                        : row.trigger === "session_end"
                          ? (zh ? "监听前台回合完成" : "Watches foreground turns")
                          : (zh ? "按需手动运行" : "On-demand")}
                      {row.cwd
                        ? ` · ${row.cwd}`
                        : row.trigger === "session_end"
                          ? ` · ${zh ? "跟随触发会话目录" : "follows the triggering folder"}`
                          : ` · ${zh ? "默认自动化目录" : "default automation folder"}`}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Switch
                      checked={row.enabled}
                      ariaLabel={row.name}
                      onCheckedChange={(enabled) => {
                        void api.saveAutomation({
                          id: row.id,
                          name: row.name,
                          description: row.description,
                          trigger: row.trigger,
                          cron: row.cron,
                          everyMinutes: row.everyMinutes,
                          cwd: row.cwd,
                          steps: row.steps,
                          deliver: row.deliver,
                          enabled,
                        }).then(() => reload()).catch((err) => setError(err instanceof Error ? err.message : String(err)));
                      }}
                    />
                    {row.running ? (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          void api.stopAutomation(row.id)
                            .then(() => {
                              note(row.id, zh ? "已发送停止信号" : "Stop requested");
                              return reload();
                            })
                            .catch((err) => setError(err instanceof Error ? err.message : String(err)));
                        }}
                      >
                        <Square className="size-3 fill-current" aria-hidden="true" />
                        <span>{zh ? "停止" : "Stop"}</span>
                      </Button>
                    ) : (
                      <Button
                        variant="ghost"
                        size="sm"
                        data-testid="automation-run"
                        onClick={() => {
                          void api.runAutomation(row.id)
                            .then((res) => {
                              if (res.started) setStarted((cur) => (cur.includes(row.id) ? cur : [...cur, row.id]));
                              if (res.skipped) note(row.id, zh ? "上一轮仍在运行，已跳过。" : "Already running.");
                              return reload();
                            })
                            .catch((err) => setError(err instanceof Error ? err.message : String(err)));
                        }}
                      >
                        <Play className="size-3.5" aria-hidden="true" />
                        <span>{zh ? "运行" : "Run"}</span>
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-7 rounded-md"
                      aria-label={zh ? "编辑" : "Edit"}
                      onClick={() => openEdit(row)}
                    >
                      <Pencil className="size-3.5" aria-hidden="true" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className={cn("size-7 rounded-md", showHistory && "bg-sidebar-accent text-foreground")}
                      aria-label={zh ? "运行记录" : "Run history"}
                      onClick={() => {
                        if (showHistory) {
                          setHistoryOpen(null);
                          return;
                        }
                        setHistoryOpen(row.id);
                        void loadHistory(row.id);
                      }}
                    >
                      <History className="size-3.5" aria-hidden="true" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-7 rounded-md text-muted-foreground hover:text-pen-pink"
                      aria-label={zh ? "删除" : "Delete"}
                      onClick={() => setAskDelete(row.id)}
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                </div>

                <div className="flex flex-wrap gap-x-4 gap-y-1 text-caption tabular-nums text-tertiary">
                  <span>{zh ? "上次" : "Last"}: {formatTaskTime(row.lastRun, zh ? "从未" : "Never")}</span>
                  {row.trigger === "schedule" ? (
                    <span>{zh ? "下次" : "Next"}: {row.enabled ? formatTaskTime(row.nextRun, zh ? "从未" : "Never") : (zh ? "已暂停" : "Paused")}</span>
                  ) : null}
                  <span>{zh ? `累计 ${row.runCount} 次` : `${row.runCount} runs`}</span>
                  {row.lastError ? <span className="text-pen-pink">{row.lastError}</span> : null}
                </div>

                {showHistory ? (
                  <TaskHistoryPanel
                    zh={zh}
                    entries={entries.map((entry) => ({
                      ...entry,
                      extra: triggerLabel(entry.trigger),
                    }))}
                  />
                ) : null}

                {askDelete === row.id ? (
                  <div className="flex items-center gap-2">
                    <span className="text-caption text-muted-foreground">{zh ? "确定删除这个自动化任务？" : "Delete this automation?"}</span>
                    <Button variant="ghost" size="sm" onClick={() => setAskDelete(null)}>{zh ? "取消" : "Cancel"}</Button>
                    <Button
                      variant="outline"
                      size="sm"
                      className="text-destructive"
                      onClick={() => {
                        void api.deleteAutomation(row.id)
                          .then(() => { setAskDelete(null); return reload(); })
                          .catch((err) => setError(err instanceof Error ? err.message : String(err)));
                      }}
                    >
                      {zh ? "删除" : "Delete"}
                    </Button>
                  </div>
                ) : null}

                {notes[row.id] ? <p className="text-caption text-tertiary">{notes[row.id]}</p> : null}
              </div>
            );
          })
        )}
      </Card>

      {/* One-click templates */}
      <Card
        title={zh ? "快速模板" : "Starter templates"}
        actions={<Sparkles className="size-icon-s text-tertiary" aria-hidden="true" />}
      >
        <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2">
          {TEMPLATES.map((tpl) => (
            <div key={tpl.id} className="flex flex-col justify-between gap-3 rounded-lg border border-border bg-background p-3.5">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <p className="text-body font-semibold text-foreground">{zh ? tpl.zhName : tpl.enName}</p>
                  <span className="shrink-0 rounded-full border border-border bg-sidebar px-2 py-0.5 text-[11px] leading-none text-muted-foreground">
                    {triggerLabel(tpl.trigger)}
                  </span>
                </div>
                <p className="mt-1 text-caption text-muted-foreground">{zh ? tpl.zhDesc : tpl.enDesc}</p>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-[11px] text-tertiary">
                  {zh ? `${tpl.steps.length} 个步骤` : `${tpl.steps.length} steps`}
                </span>
                <Button variant="outline" size="sm" onClick={() => applyTemplate(tpl)}>
                  {zh ? "使用模板" : "Use template"}
                </Button>
              </div>
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}
