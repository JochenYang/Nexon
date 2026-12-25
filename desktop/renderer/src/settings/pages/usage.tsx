"use client";

import { ArrowUpRight, Flame, X } from "lucide-react";
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type MouseEvent,
} from "react";
import { Button } from "@/components/motion/button";
import { Loader } from "@/components/motion/loader";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { formatTokenCount } from "@/components/agents/context-meter";
import { cn } from "@/lib/utils";
import { api, type UsageDayRow, type UsageModelRow, type UsageRange, type UsageReport, type UsageSessionRow } from "../../api";
import { useI18n } from "../../i18n";
import { ActionButton, Card } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

type UsageMetric = "tokens" | "calls";

const MODEL_COLORS = [
  "color-mix(in srgb, var(--chart-2) 72%, var(--background))",
  "color-mix(in srgb, var(--chart-5) 72%, var(--background))",
  "color-mix(in srgb, var(--chart-3) 76%, var(--background))",
  "color-mix(in srgb, var(--chart-4) 72%, var(--background))",
  "color-mix(in srgb, var(--chart-1) 72%, var(--background))",
] as const;

const RANGE_OPTIONS: readonly UsageRange[] = ["7", "30", "90", "365", "all"];

interface ChartTooltipState {
  x: number;
  y: number;
  day: UsageDayRow;
}

interface TooltipHandle {
  show: (el: HTMLElement, day: UsageDayRow) => void;
  hide: (date?: string) => void;
}

function parseLocalDate(dateStr: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) return null;
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12, 0, 0, 0);
}

function heatLevel(value: number, maxVal: number): 0 | 1 | 2 | 3 | 4 {
  if (value <= 0 || maxVal <= 0) return 0;
  const ratio = value / maxVal;
  if (ratio < 0.22) return 1;
  if (ratio < 0.48) return 2;
  if (ratio < 0.76) return 3;
  return 4;
}

function formatDayHeading(dateStr: string, locale: string): string {
  const d = parseLocalDate(dateStr);
  if (!d) return dateStr;
  try {
    const weekday = new Intl.DateTimeFormat(locale, { weekday: "short" }).format(d);
    return `${dateStr} · ${weekday}`;
  } catch {
    return dateStr;
  }
}

/** Isolated tooltip overlay so hovering across ~450 chart marks never re-renders the usage page. */
const FloatingUsageTooltip = memo(forwardRef<TooltipHandle, { locale: string }>(
  function FloatingUsageTooltip({ locale }, ref) {
    const { t } = useSettingsStrings();
    const [tip, setTip] = useState<ChartTooltipState | null>(null);
    const activeDateRef = useRef<string | null>(null);

    useImperativeHandle(ref, () => ({
      show(el, day) {
        if (activeDateRef.current === day.date) return;
        activeDateRef.current = day.date;
        const rect = el.getBoundingClientRect();
        const viewW = typeof window !== "undefined" ? window.innerWidth : 1200;
        const clampedX = Math.max(170, Math.min(viewW - 170, rect.left + rect.width / 2));
        setTip({ x: clampedX, y: Math.max(56, rect.top - 8), day });
      },
      hide(date) {
        if (date && activeDateRef.current !== date) return;
        activeDateRef.current = null;
        setTip(null);
      },
    }), []);

    useEffect(() => {
      const dismiss = () => {
        activeDateRef.current = null;
        setTip(null);
      };
      window.addEventListener("scroll", dismiss, true);
      return () => window.removeEventListener("scroll", dismiss, true);
    }, []);

    if (!tip) return null;
    return (
      <div
        role="tooltip"
        data-testid="usage-floating-tooltip"
        style={{ left: `${tip.x}px`, top: `${tip.y}px`, transform: "translate(-50%, -100%)" }}
        className="pointer-events-none fixed z-overlay min-w-48 rounded-lg border border-border bg-background px-3 py-2 text-caption tabular-nums text-foreground shadow-elevation-low"
      >
        <p className="font-medium text-foreground">{formatDayHeading(tip.day.date, locale)}</p>
        <p className="mt-0.5 text-muted-foreground">
          <span className="font-semibold text-foreground">{formatTokenCount(tip.day.totalTokens)}</span>{" "}
          tokens · {tip.day.calls} {t("usageMetricCalls")}
        </p>
        {tip.day.totalTokens > 0 ? (
          <p className="mt-0.5 text-[11px] text-tertiary">
            {t("usageTrendCached")} {formatTokenCount(tip.day.cachedTokens)} ·{" "}
            {t("usageTrendFresh")} {formatTokenCount(tip.day.freshTokens)} ·{" "}
            {t("usageTrendOutput")} {formatTokenCount(tip.day.outputTokens)}
          </p>
        ) : null}
      </div>
    );
  },
));

const HeatmapCard = memo(function HeatmapCard({
  heatmap,
  metric,
  locale,
  selectedDate,
  onSelectDate,
  onHoverDay,
  onLeaveDay,
}: {
  heatmap: UsageDayRow[];
  metric: UsageMetric;
  locale: string;
  selectedDate: string | null;
  onSelectDate: (date: string) => void;
  onHoverDay: (el: HTMLElement, day: UsageDayRow) => void;
  onLeaveDay: (date?: string) => void;
}) {
  const { t } = useSettingsStrings();

  const dayMap = useMemo(() => {
    const map = new Map<string, UsageDayRow>();
    for (const row of heatmap) map.set(row.date, row);
    return map;
  }, [heatmap]);

  const heatmapLayout = useMemo(() => {
    if (heatmap.length === 0) {
      return { pad: 0, totalCols: 53, markers: [] as { col: number; label: string }[] };
    }
    const first = parseLocalDate(heatmap[0].date);
    const pad = first ? first.getDay() : 0;
    const totalCols = Math.max(1, Math.ceil((pad + heatmap.length) / 7));
    const markers: { col: number; label: string }[] = [];
    const monthFmt = new Intl.DateTimeFormat(locale, { month: "short" });
    let lastMonth = -1;
    for (let idx = 0; idx < heatmap.length; idx += 1) {
      const d = parseLocalDate(heatmap[idx].date);
      if (!d) continue;
      const m = d.getMonth();
      if (m !== lastMonth && d.getDate() <= 7) {
        lastMonth = m;
        markers.push({ col: Math.floor((idx + pad) / 7), label: monthFmt.format(d) });
      }
    }
    return { pad, totalCols, markers };
  }, [locale, heatmap]);

  const heatmapStats = useMemo(() => {
    let max = 0;
    let activeDays = 0;
    let total = 0;
    for (const row of heatmap) {
      const val = metric === "calls" ? row.calls : row.totalTokens;
      if (val > 0) activeDays += 1;
      if (val > max) max = val;
      total += val;
    }
    return { max: Math.max(1, max), activeDays, total };
  }, [metric, heatmap]);

  const weekdayLabels = useMemo(() => {
    const base = new Date(2026, 0, 4, 12, 0, 0, 0);
    const fmt = new Intl.DateTimeFormat(locale, { weekday: "narrow" });
    return [1, 3, 5].map((offset) => {
      const d = new Date(base);
      d.setDate(base.getDate() + offset);
      return { row: offset, label: fmt.format(d) };
    });
  }, [locale]);

  const targetCell = (target: EventTarget | null) => {
    if (!(target instanceof HTMLElement)) return null;
    const button = target.closest<HTMLButtonElement>("button[data-date]");
    if (!button) return null;
    const date = button.dataset.date;
    if (!date) return null;
    const day = dayMap.get(date);
    return day ? { button, day } : null;
  };

  const handlePointerOver = (event: MouseEvent<HTMLDivElement>) => {
    const hit = targetCell(event.target);
    if (hit) onHoverDay(hit.button, hit.day);
  };

  const handleFocus = (event: FocusEvent<HTMLDivElement>) => {
    const hit = targetCell(event.target);
    if (hit) onHoverDay(hit.button, hit.day);
  };

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    const hit = targetCell(event.target);
    if (hit) onSelectDate(hit.day.date);
  };

  return (
    <Card
      title={t("usageCardHeatmap")}
      actions={(
        <div className="flex items-center gap-1 text-[11px] text-tertiary">
          <span>{t("usageHeatmapLess")}</span>
          <span className="size-2.5 rounded-[2px] heat-level-0" />
          <span className="size-2.5 rounded-[2px] heat-level-1" />
          <span className="size-2.5 rounded-[2px] heat-level-2" />
          <span className="size-2.5 rounded-[2px] heat-level-3" />
          <span className="size-2.5 rounded-[2px] heat-level-4" />
          <span>{t("usageHeatmapMore")}</span>
        </div>
      )}
    >
      <div className="flex flex-col gap-2.5 p-4">
        <div className="overflow-x-auto pb-1">
          <div className="min-w-[660px] w-full">
            <div className="relative mb-1.5 ml-6 h-4 text-[11px] text-tertiary">
              {heatmapLayout.markers.map((m) => (
                <span
                  key={`${m.col}-${m.label}`}
                  className="absolute top-0 whitespace-nowrap"
                  style={{ left: `${(m.col / heatmapLayout.totalCols) * 100}%` }}
                >
                  {m.label}
                </span>
              ))}
            </div>
            <div className="flex items-stretch gap-1.5">
              <div className="grid w-4.5 shrink-0 grid-rows-7 gap-[3px] text-right text-[10px] leading-none text-tertiary">
                {[0, 1, 2, 3, 4, 5, 6].map((rowIdx) => (
                  <span key={rowIdx} className="flex items-center justify-end">
                    {weekdayLabels.find((w) => w.row === rowIdx)?.label ?? ""}
                  </span>
                ))}
              </div>
              {/* Data-visualization marks use plain buttons with event delegation to avoid ~365 motion hook trees. */}
              <div
                className="grid flex-1 grid-flow-col grid-rows-7 gap-[3px] p-0.5 [contain:layout_style_paint]"
                style={{ gridTemplateColumns: `repeat(${heatmapLayout.totalCols}, minmax(0, 1fr))` }}
                role="grid"
                aria-label={t("usageCardHeatmap")}
                data-testid="usage-heatmap"
                onMouseOver={handlePointerOver}
                onMouseLeave={() => onLeaveDay()}
                onFocus={handleFocus}
                onBlur={() => onLeaveDay()}
                onClick={handleClick}
              >
                {Array.from({ length: heatmapLayout.pad }).map((_, padIdx) => (
                  <span key={`pad-${padIdx}`} className="aspect-square w-full" aria-hidden="true" />
                ))}
                {heatmap.map((day) => {
                  const val = metric === "calls" ? day.calls : day.totalTokens;
                  const level = heatLevel(val, heatmapStats.max);
                  const active = selectedDate === day.date;
                  return (
                    <Button
                      key={day.date}
                      type="button"
                      variant="ghost"
                      aria-label={`${day.date}: ${formatTokenCount(day.totalTokens)} tokens, ${day.calls}`}
                      data-date={day.date}
                      data-level={level}
                      className={cn(
                        "aspect-square h-auto w-full min-w-0 cursor-pointer rounded-[2px] p-0 hover:bg-transparent hover:outline hover:outline-1 hover:outline-offset-[-1px] hover:outline-foreground/75",
                        `heat-level-${level}`,
                        active && "outline outline-2 outline-offset-[-2px] outline-foreground",
                      )}
                    />
                  );
                })}
              </div>
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-caption tabular-nums text-muted-foreground">
          <span>
            {t("usageHeatmapSummary", {
              days: heatmapStats.activeDays,
              total: metric === "calls"
                ? heatmapStats.total.toLocaleString(locale)
                : formatTokenCount(heatmapStats.total),
            })}
          </span>
          <span className="text-tertiary">{t("usageHeatmapHint")}</span>
        </div>
      </div>
    </Card>
  );
});

const TrendChartCard = memo(function TrendChartCard({
  daily,
  metric,
  windowBadge,
  selectedDate,
  onSelectDate,
  onHoverDay,
  onLeaveDay,
}: {
  daily: UsageDayRow[];
  metric: UsageMetric;
  windowBadge: string;
  selectedDate: string | null;
  onSelectDate: (date: string) => void;
  onHoverDay: (el: HTMLElement, day: UsageDayRow) => void;
  onLeaveDay: (date?: string) => void;
}) {
  const { t } = useSettingsStrings();

  const trendBars = useMemo(() => {
    const rows = daily.length > 90 ? daily.slice(-90) : daily;
    let max = 0;
    const map = new Map<string, UsageDayRow>();
    for (const row of rows) {
      map.set(row.date, row);
      const val = metric === "calls" ? row.calls : row.totalTokens;
      if (val > max) max = val;
    }
    return { rows, max: Math.max(1, max), map };
  }, [metric, daily]);

  const targetBar = (target: EventTarget | null) => {
    if (!(target instanceof HTMLElement)) return null;
    const button = target.closest<HTMLButtonElement>("button[data-date]");
    if (!button) return null;
    const date = button.dataset.date;
    if (!date) return null;
    const day = trendBars.map.get(date);
    return day ? { button, day } : null;
  };

  return (
    <Card
      title={t("usageCardTrend")}
      className="lg:col-span-7"
      fill
      actions={metric === "tokens" ? (
        <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <span className="size-2 rounded-full chart-tone-cache" />
            {t("usageTrendCached")}
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="size-2 rounded-full chart-tone-fresh" />
            {t("usageTrendFresh")}
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="size-2 rounded-full chart-tone-output" />
            {t("usageTrendOutput")}
          </span>
        </div>
      ) : null}
    >
      <div className="flex min-h-0 flex-1 flex-col gap-2 p-4">
        {/* Data-visualization bars use plain buttons with event delegation for smooth 60fps hover.
            The plot grows to the card's height so the bars' baseline sits close to the bottom border,
            leaving the same small inset as the other edges rather than a blank band under the dates. */}
        <div
          className="flex min-h-44 flex-1 items-end gap-1 pt-3 [contain:layout_style_paint]"
          data-testid="usage-daily-chart"
          onMouseOver={(event) => {
            const hit = targetBar(event.target);
            if (hit) onHoverDay(hit.button, hit.day);
          }}
          onMouseLeave={() => onLeaveDay()}
          onFocus={(event) => {
            const hit = targetBar(event.target);
            if (hit) onHoverDay(hit.button, hit.day);
          }}
          onBlur={() => onLeaveDay()}
          onClick={(event) => {
            const hit = targetBar(event.target);
            if (hit) onSelectDate(hit.day.date);
          }}
        >
          {trendBars.rows.map((day) => {
            const total = metric === "calls" ? day.calls : day.totalTokens;
            const heightPct = total > 0 ? Math.max(4, Math.round((total / trendBars.max) * 100)) : 0;
            const selected = selectedDate === day.date;
            const cachePct = day.totalTokens > 0 ? (day.cachedTokens / day.totalTokens) * 100 : 0;
            const freshPct = day.totalTokens > 0 ? (day.freshTokens / day.totalTokens) * 100 : 0;
            const outPct = day.totalTokens > 0 ? (day.outputTokens / day.totalTokens) * 100 : 0;
            return (
              <Button
                key={day.date}
                type="button"
                variant="ghost"
                data-date={day.date}
                aria-label={`${day.date}: ${formatTokenCount(day.totalTokens)} tokens`}
                className={cn(
                  "group flex h-full min-w-[3px] flex-1 cursor-pointer flex-col justify-end rounded-none bg-transparent p-0 hover:bg-transparent",
                  selected && "ring-1 ring-foreground/60",
                )}
              >
                <div
                  className="flex w-full flex-col-reverse overflow-hidden rounded-t-[2px] opacity-90 transition-opacity group-hover:opacity-100"
                  style={{ height: `${heightPct}%` }}
                >
                  {metric === "calls" ? (
                    <span className="h-full w-full chart-tone-fresh" />
                  ) : day.totalTokens > 0 ? (
                    <>
                      <span className="w-full chart-tone-cache" style={{ height: `${cachePct}%` }} />
                      <span className="w-full chart-tone-fresh" style={{ height: `${freshPct}%` }} />
                      <span className="w-full chart-tone-output" style={{ height: `${outPct}%` }} />
                    </>
                  ) : null}
                </div>
              </Button>
            );
          })}
        </div>
        <div className="flex items-center justify-between text-[11px] tabular-nums text-tertiary">
          <span>{trendBars.rows[0]?.date ?? ""}</span>
          <span className="px-2 font-medium text-muted-foreground">{windowBadge}</span>
          <span>{trendBars.rows[trendBars.rows.length - 1]?.date ?? ""}</span>
        </div>
      </div>
    </Card>
  );
});

const ModelsCard = memo(function ModelsCard({
  models,
  activeModel,
  modelDisplay,
  onToggleModel,
}: {
  models: UsageModelRow[];
  activeModel: string;
  modelDisplay: (raw: string) => string;
  onToggleModel: (model: string) => void;
}) {
  const { t } = useSettingsStrings();
  return (
    <Card title={t("usageCardModels")} className="lg:col-span-5">
      <div className="scrollbar-visible flex max-h-[18rem] flex-col gap-1.5 overflow-y-auto p-3 tabular-nums" data-testid="usage-models-list">
        {models.length === 0 ? (
          <p className="px-2 py-8 text-center text-caption text-tertiary">{t("usageEmpty")}</p>
        ) : (
          models.map((row, index) => {
            const color = MODEL_COLORS[index % MODEL_COLORS.length];
            const active = activeModel === row.model;
            return (
              <Button
                key={row.model}
                type="button"
                variant="ghost"
                size="sm"
                data-testid={`usage-model-row-${row.model}`}
                onClick={() => onToggleModel(row.model)}
                className={cn(
                  "flex h-auto w-full flex-col items-stretch gap-1.5 rounded-lg border px-2.5 py-2 text-left font-normal",
                  active ? "border-border-strong bg-sidebar" : "border-transparent hover:bg-hover",
                )}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="size-2 shrink-0 rounded-full" style={{ background: color }} />
                    <span className="truncate font-mono text-caption font-medium text-foreground">
                      {modelDisplay(row.model)}
                    </span>
                  </span>
                  <span className="shrink-0 text-caption font-semibold text-foreground">
                    {formatTokenCount(row.totalTokens)}
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-sidebar">
                  <div
                    className="h-full rounded-full"
                    style={{ width: `${Math.max(2, row.share)}%`, background: color }}
                  />
                </div>
                <div className="flex w-full items-center justify-between gap-2 text-[11px] text-tertiary">
                  <span className="truncate">
                    {t("usageModelStats", {
                      calls: row.calls,
                      share: row.share,
                      hit: row.cacheHitRate,
                      output: formatTokenCount(row.outputTokens),
                    })}
                  </span>
                  {row.avgSpeed !== null ? <span className="shrink-0">{row.avgSpeed} tok/s</span> : null}
                </div>
              </Button>
            );
          })
        )}
        {models.length > 0 ? (
          <p className="px-2 pt-1 text-[11px] text-tertiary">{t("usageModelsHint")}</p>
        ) : null}
      </div>
    </Card>
  );
});

const SessionsCard = memo(function SessionsCard({
  sessions,
  modelDisplay,
  onOpenSession,
}: {
  sessions: UsageSessionRow[];
  modelDisplay: (raw: string) => string;
  onOpenSession?: (id: string) => void;
}) {
  const { t } = useSettingsStrings();
  return (
    <Card title={t("usageCardSessions")}>
      {sessions.length === 0 ? (
        <p className="px-4 py-8 text-center text-caption text-tertiary">{t("usageEmpty")}</p>
      ) : (
        <div className="scrollbar-visible max-h-[18rem] divide-y divide-border overflow-y-auto tabular-nums" data-testid="usage-sessions-list">
          <div className="sticky top-0 z-10 grid grid-cols-[minmax(0,1fr)_9rem_4.5rem_5rem_5.5rem_6rem] items-center gap-2 bg-background px-4 py-2 text-[11px] font-medium text-tertiary">
            <span>{t("usageColSession")}</span>
            <span>{t("usageColModel")}</span>
            <span className="text-right">{t("usageColCalls")}</span>
            <span className="text-right">{t("usageColCache")}</span>
            <span className="text-right">{t("usageColTokens")}</span>
            <span className="text-right">{t("usageColActive")}</span>
          </div>
          {sessions.map((row) => (
            <div
              key={row.id}
              className="grid grid-cols-[minmax(0,1fr)_9rem_4.5rem_5rem_5.5rem_6rem] items-center gap-2 px-4 py-2.5 text-caption"
            >
              <div className="min-w-0">
                {onOpenSession ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => onOpenSession(row.id)}
                    className="h-auto max-w-full justify-start gap-1 rounded px-0 py-0 text-left font-medium text-foreground hover:bg-transparent hover:underline"
                  >
                    <span className="truncate">{row.title}</span>
                    <ArrowUpRight className="size-3 shrink-0 text-tertiary" aria-hidden="true" />
                  </Button>
                ) : (
                  <p className="truncate font-medium text-foreground">{row.title}</p>
                )}
                <p className="truncate text-[11px] text-tertiary">{row.cwd}</p>
              </div>
              <span className="truncate font-mono text-[11px] text-muted-foreground">
                {modelDisplay(row.model)}
              </span>
              <span className="text-right text-muted-foreground">{row.calls}</span>
              <span className="text-right text-muted-foreground">{row.cacheHitRate}%</span>
              <span className="text-right font-semibold text-foreground">{formatTokenCount(row.totalTokens)}</span>
              <span className="text-right text-tertiary">{row.lastDate}</span>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
});

export interface UsagePageProps {
  onOpenSession?: (id: string) => void;
}

export function UsagePage({ onOpenSession }: UsagePageProps) {
  const { t } = useSettingsStrings();
  const { locale } = useI18n();
  const [range, setRange] = useState<UsageRange>("30");
  const [model, setModel] = useState<string>("all");
  const [metric, setMetric] = useState<UsageMetric>("tokens");
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [report, setReport] = useState<UsageReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const tooltipRef = useRef<TooltipHandle | null>(null);

  const modelDisplay = useCallback(
    (raw: string) => (raw === "default" ? t("usageDefaultModel") : raw),
    [t],
  );

  const showChartTip = useCallback((el: HTMLElement, day: UsageDayRow) => {
    tooltipRef.current?.show(el, day);
  }, []);

  const hideChartTip = useCallback((date?: string) => {
    tooltipRef.current?.hide(date);
  }, []);

  const toggleDate = useCallback((date: string) => {
    setSelectedDate((cur) => (cur === date ? null : date));
  }, []);

  const toggleModel = useCallback((name: string) => {
    setModel((cur) => (cur === name ? "all" : name));
  }, []);

  const load = useCallback(async (opts: { range: UsageRange; model: string; date: string | null }): Promise<boolean> => {
    setLoading(true);
    setError(null);
    try {
      const next = await api.usage({
        range: opts.range,
        model: opts.model,
        ...(opts.date ? { date: opts.date } : {}),
      });
      setReport(next);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : t("usageLoadFailed"));
      return false;
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load({ range, model, date: selectedDate });
  }, [load, range, model, selectedDate]);

  const windowBadge = selectedDate
    ? selectedDate
    : range === "all"
      ? t("usageRangeAllBadge")
      : t("usageWindowBadge", { days: range });

  const rangeLabel = (opt: UsageRange) => {
    if (opt === "7") return t("usageRange7");
    if (opt === "30") return t("usageRange30");
    if (opt === "90") return t("usageRange90");
    if (opt === "365") return t("usageRange365");
    return t("usageRangeAll");
  };

  return (
    <div className="flex flex-col gap-4" data-testid="usage-page">
      {/* Lightweight paper-surface filter bar aligned to h-8 controls */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={t("usageWindowTokens")}
            className="inline-flex h-8 items-center gap-0.5 rounded-full border border-border bg-sidebar p-0.5"
          >
            {RANGE_OPTIONS.map((opt) => {
              const active = range === opt && !selectedDate;
              return (
                <Button
                  key={opt}
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid={`usage-range-${opt}`}
                  aria-pressed={active}
                  onClick={() => {
                    setSelectedDate(null);
                    setRange(opt);
                  }}
                  className={cn(
                    "h-6.5 rounded-full px-2.5 text-caption font-normal",
                    active
                      ? "border border-border/70 bg-background font-medium text-foreground shadow-2xs hover:bg-background"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {rangeLabel(opt)}
                </Button>
              );
            })}
          </div>

          <Select value={model} onValueChange={setModel}>
            <SelectTrigger compact className="w-48 bg-background" aria-label={t("usageFilterModel")} data-testid="usage-model-select">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("usageAllModels")}</SelectItem>
              {(report?.availableModels ?? []).map((name) => (
                <SelectItem key={name} value={name}>{modelDisplay(name)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="flex items-center gap-2">
          <div
            role="group"
            aria-label={t("usageCardOverview")}
            className="inline-flex h-8 items-center gap-0.5 rounded-full border border-border bg-sidebar p-0.5"
          >
            {(["tokens", "calls"] as const).map((m) => {
              const active = metric === m;
              return (
                <Button
                  key={m}
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid={`usage-metric-${m}`}
                  aria-pressed={active}
                  onClick={() => setMetric(m)}
                  className={cn(
                    "h-6.5 rounded-full px-2.5 text-caption font-normal",
                    active
                      ? "border border-border/70 bg-background font-medium text-foreground shadow-2xs hover:bg-background"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {m === "tokens" ? t("usageMetricTokens") : t("usageMetricCalls")}
                </Button>
              );
            })}
          </div>

          <ActionButton
            type="button"
            variant="outline"
            size="sm"
            disabled={loading}
            data-testid="usage-refresh"
            className="h-8 gap-1.5 rounded-full bg-background px-3 text-caption"
            onAction={() => load({ range, model, date: selectedDate })}
          >
            {t("usageRefresh")}
          </ActionButton>
        </div>
      </div>

      {/* Selected date drill-down banner */}
      {selectedDate ? (
        <div
          data-testid="usage-date-banner"
          className="flex items-center justify-between gap-2 rounded-lg border border-border-strong bg-sidebar px-3.5 py-2 text-caption"
        >
          <span className="font-medium text-foreground">{t("usageDayFilterBanner", { date: selectedDate })}</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="usage-clear-date"
            className="h-7 gap-1 px-2 text-caption"
            onClick={() => setSelectedDate(null)}
          >
            <X className="size-3.5" aria-hidden="true" />
            <span>{t("usageClearDateFilter")}</span>
          </Button>
        </div>
      ) : null}

      {error ? (
        <div className="rounded-lg border border-destructive/40 bg-background px-4 py-3 text-caption text-destructive">
          {error}
        </div>
      ) : null}

      {loading && !report ? (
        <div className="flex h-40 items-center justify-center rounded-lg border border-border bg-background">
          <Loader variant="dots" size={16} />
        </div>
      ) : report ? (
        <>
          {/* 4-column KPI overview including all-time cumulative tokens */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4 tabular-nums" data-testid="usage-kpi-grid">
            <section className="rounded-lg border border-border bg-background p-3.5">
              <div className="flex items-center justify-between gap-2 text-caption text-tertiary">
                <span>{t("usageCumulativeTokens")}</span>
                <span className="shrink-0 rounded-full border border-border bg-sidebar px-2 py-0.5 text-[11px] leading-none text-muted-foreground">
                  {t("usageRangeAllBadge")}
                </span>
              </div>
              <p className="mt-1.5 text-title font-semibold tracking-tight text-foreground" data-testid="usage-cumulative-tokens">
                {formatTokenCount(report.cumulative.totalTokens)}
              </p>
              <p className="mt-1 text-caption text-muted-foreground">
                {t("usageCumulativeSub", {
                  calls: report.cumulative.calls.toLocaleString(locale),
                  sessions: report.cumulative.sessions,
                  days: report.cumulative.activeDays,
                })}
              </p>
            </section>

            <section className="rounded-lg border border-border bg-background p-3.5">
              <div className="flex items-center justify-between gap-2 text-caption text-tertiary">
                <span>{t("usageWindowTokens")}</span>
                <span className="shrink-0 rounded-full border border-border bg-sidebar px-2 py-0.5 text-[11px] leading-none text-muted-foreground">
                  {windowBadge}
                </span>
              </div>
              <p className="mt-1.5 text-title font-semibold tracking-tight text-foreground" data-testid="usage-window-tokens">
                {formatTokenCount(report.summary.totalTokens)}
              </p>
              <p className="mt-1 text-caption text-muted-foreground">
                {t("usageTokensBreakdown", {
                  input: formatTokenCount(report.summary.inputTokens),
                  output: formatTokenCount(report.summary.outputTokens),
                })}
              </p>
            </section>

            <section className="rounded-lg border border-border bg-background p-3.5">
              <div className="flex items-center justify-between gap-2 text-caption text-tertiary">
                <span>{t("usageCacheHitRate")}</span>
                <span className="shrink-0 rounded-full border border-border bg-sidebar px-2 py-0.5 text-[11px] leading-none text-pen-green">
                  {t("usageCacheSaved", { cached: formatTokenCount(report.summary.cachedTokens) })}
                </span>
              </div>
              <p className="mt-1.5 text-title font-semibold tracking-tight text-foreground" data-testid="usage-cache-rate">
                {report.summary.cacheHitRate}%
              </p>
              <p className="mt-1 text-caption text-muted-foreground">
                {t("usageCacheSub", { fresh: formatTokenCount(report.summary.freshTokens) })}
              </p>
            </section>

            <section className="rounded-lg border border-border bg-background p-3.5">
              <div className="flex items-center justify-between gap-2 text-caption text-tertiary">
                <span>{t("usageTopModel")}</span>
                {report.summary.streakDays > 0 ? (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-sidebar px-2 py-0.5 text-[11px] leading-none text-muted-foreground">
                    <Flame className="size-3 text-pen-orange" aria-hidden="true" />
                    {t("usageStreak", { days: report.summary.streakDays })}
                  </span>
                ) : null}
              </div>
              <div className="mt-1.5 flex items-baseline justify-between gap-2">
                <p className="min-w-0 truncate text-subtitle font-semibold text-foreground" data-testid="usage-top-model">
                  {report.summary.topModel ? modelDisplay(report.summary.topModel) : t("usageNoModelData")}
                </p>
                {report.summary.topModel && report.summary.topModelSpeed !== null ? (
                  <span className="shrink-0 text-[11px] text-tertiary">
                    {t("usageTopModelSpeed", { rate: report.summary.topModelSpeed })}
                  </span>
                ) : null}
              </div>
              <p className="mt-1 text-caption text-muted-foreground">
                {report.summary.topModel
                  ? t("usageTopModelSub", {
                      share: report.summary.topModelShare,
                      calls: report.summary.topModelCalls,
                    })
                  : t("usageActiveDays", { active: report.summary.activeDays, total: report.summary.windowDays })}
              </p>
            </section>
          </div>

          <HeatmapCard
            heatmap={report.heatmap}
            metric={metric}
            locale={locale}
            selectedDate={selectedDate}
            onSelectDate={toggleDate}
            onHoverDay={showChartTip}
            onLeaveDay={hideChartTip}
          />

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            <TrendChartCard
              daily={report.daily}
              metric={metric}
              windowBadge={windowBadge}
              selectedDate={selectedDate}
              onSelectDate={toggleDate}
              onHoverDay={showChartTip}
              onLeaveDay={hideChartTip}
            />
            <ModelsCard
              models={report.models}
              activeModel={model}
              modelDisplay={modelDisplay}
              onToggleModel={toggleModel}
            />
          </div>

          <SessionsCard
            sessions={report.sessions}
            modelDisplay={modelDisplay}
            onOpenSession={onOpenSession}
          />

          <p className="px-1 text-caption text-tertiary">{t("usageSourceNote")}</p>
        </>
      ) : null}

      <FloatingUsageTooltip ref={tooltipRef} locale={locale} />
    </div>
  );
}
