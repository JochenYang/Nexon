import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { SessionRecord, SessionStore } from "./session.js";

export type UsageRange = "7" | "30" | "90" | "365" | "all";

export interface UsageBucket {
  calls: number;
  inputTokens: number;
  cachedTokens: number;
  freshTokens: number;
  outputTokens: number;
  totalTokens: number;
  durationMs: number;
  rateTokens: number;
  streamMs: number;
}

export interface UsageDayRow extends UsageBucket {
  date: string;
}

export interface UsageModelRow extends UsageBucket {
  model: string;
  providerId?: string;
  cacheHitRate: number;
  avgSpeed: number | null;
  share: number;
}

export interface UsageSessionRow extends UsageBucket {
  id: string;
  title: string;
  cwd: string;
  model: string;
  providerId?: string;
  kind?: "assistant";
  archived: boolean;
  cacheHitRate: number;
  lastAt: number;
  lastDate: string;
}

export interface UsageReport {
  cumulative: {
    totalTokens: number;
    inputTokens: number;
    cachedTokens: number;
    freshTokens: number;
    outputTokens: number;
    cacheHitRate: number;
    calls: number;
    sessions: number;
    activeDays: number;
  };
  summary: {
    totalTokens: number;
    inputTokens: number;
    cachedTokens: number;
    freshTokens: number;
    outputTokens: number;
    cacheHitRate: number;
    calls: number;
    activeDays: number;
    windowDays: number;
    streakDays: number;
    topModel: string | null;
    topModelShare: number;
    topModelCalls: number;
    topModelSpeed: number | null;
  };
  availableModels: string[];
  heatmap: UsageDayRow[];
  daily: UsageDayRow[];
  models: UsageModelRow[];
  sessions: UsageSessionRow[];
}

interface DayModelAgg {
  calls: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  durationMs: number;
  rateTokens: number;
  streamMs: number;
  providerId?: string;
  lastAt: number;
}

interface CachedSessionEntry {
  mtimeMs: number;
  size: number;
  fallbackModel: string;
  fallbackProviderId?: string;
  dayModels: Record<string, Record<string, DayModelAgg>>;
}

interface UsageCacheFile {
  version: 1;
  sessions: Record<string, CachedSessionEntry>;
}

const CACHE_VERSION = 1;
const MIN_STREAM_PIECES = 4;
const PLAUSIBLE_MAX_RATE = 350;

function emptyBucket(): UsageBucket {
  return {
    calls: 0,
    inputTokens: 0,
    cachedTokens: 0,
    freshTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    durationMs: 0,
    rateTokens: 0,
    streamMs: 0,
  };
}

function addToBucket(
  target: UsageBucket,
  src: { calls: number; inputTokens: number; cachedTokens: number; outputTokens: number; durationMs: number; rateTokens: number; streamMs: number },
): void {
  target.calls += src.calls;
  target.inputTokens += src.inputTokens;
  const cached = Math.min(src.cachedTokens, src.inputTokens);
  target.cachedTokens += cached;
  target.freshTokens += Math.max(0, src.inputTokens - cached);
  target.outputTokens += src.outputTokens;
  target.totalTokens += src.inputTokens + src.outputTokens;
  target.durationMs += src.durationMs;
  target.rateTokens += src.rateTokens;
  target.streamMs += src.streamMs;
}

/** Local calendar date (`YYYY-MM-DD`) for a millisecond epoch timestamp. */
export function localDateKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function parseDateKey(dateKey: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) return null;
  const d = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12, 0, 0, 0);
  if (localDateKey(d.getTime()) !== dateKey) return null;
  return d;
}

function buildDateRange(endMs: number, count: number): string[] {
  const end = new Date(endMs);
  end.setHours(12, 0, 0, 0);
  const out: string[] = [];
  for (let i = count - 1; i >= 0; i -= 1) {
    const d = new Date(end);
    d.setDate(end.getDate() - i);
    out.push(localDateKey(d.getTime()));
  }
  return out;
}

function forEachFileLine(file: string, onLine: (line: string) => void): void {
  const fd = fs.openSync(file, "r");
  const decoder = new StringDecoder("utf8");
  const buf = Buffer.allocUnsafe(64 * 1024);
  let carry = "";
  try {
    for (;;) {
      const bytes = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytes <= 0) break;
      carry += decoder.write(buf.subarray(0, bytes));
      let start = 0;
      for (;;) {
        const nl = carry.indexOf("\n", start);
        if (nl < 0) break;
        const line = carry.slice(start, nl);
        if (line.trim()) onLine(line);
        start = nl + 1;
      }
      if (start > 0) carry = carry.slice(start);
    }
    carry += decoder.end();
    if (carry.trim()) onLine(carry);
  } finally {
    fs.closeSync(fd);
  }
}

function safeRateSample(ev: Record<string, unknown>, outputTokens: number, durationMs: number): { tokens: number; ms: number } {
  if (outputTokens <= 0) return { tokens: 0, ms: 0 };
  const startMs = typeof ev.answerStartMs === "number" && Number.isFinite(ev.answerStartMs) ? ev.answerStartMs : null;
  const endMs = typeof ev.answerEndMs === "number" && Number.isFinite(ev.answerEndMs) ? ev.answerEndMs : null;
  const windowMs = startMs !== null && endMs !== null && endMs > startMs ? endMs - startMs : 0;
  const answerChars = typeof ev.answerChars === "number" && Number.isFinite(ev.answerChars) ? ev.answerChars : 0;
  const thinkingChars = typeof ev.thinkingChars === "number" && Number.isFinite(ev.thinkingChars) ? ev.thinkingChars : 0;
  const pieces = typeof ev.answerPieces === "number" && Number.isFinite(ev.answerPieces) ? ev.answerPieces : 0;
  const totalChars = answerChars + thinkingChars;
  const ansTokens = answerChars > 0 && totalChars > 0 ? outputTokens * (answerChars / totalChars) : 0;
  if (pieces >= MIN_STREAM_PIECES && windowMs > 0 && ansTokens > 0 && (ansTokens * 1000) / windowMs <= PLAUSIBLE_MAX_RATE) {
    return { tokens: ansTokens, ms: windowMs };
  }
  const firstMs = typeof ev.firstContentMs === "number" && Number.isFinite(ev.firstContentMs) && ev.firstContentMs > 0 ? ev.firstContentMs : 0;
  const span = durationMs > firstMs ? durationMs - firstMs : durationMs;
  if (span > 0) return { tokens: outputTokens, ms: span };
  return { tokens: 0, ms: 0 };
}

function scanJournalUsage(
  journalPath: string,
  fallbackModel: string,
  fallbackProviderId?: string,
): Record<string, Record<string, DayModelAgg>> {
  const dayModels: Record<string, Record<string, DayModelAgg>> = {};
  forEachFileLine(journalPath, (line) => {
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (ev.type !== "model_call") return;
    const atSec = Number(ev.at ?? 0);
    if (!Number.isFinite(atSec) || atSec <= 0) return;
    const atMs = atSec * 1000;
    const dateKey = localDateKey(atMs);

    const usage = ev.usage && typeof ev.usage === "object" && !Array.isArray(ev.usage)
      ? (ev.usage as Record<string, unknown>)
      : null;
    const rawIn = Number(usage?.promptTokens ?? 0);
    const rawOut = Number(usage?.completionTokens ?? 0);
    const rawCache = Number(usage?.cachedPromptTokens ?? 0);
    const inputTokens = Number.isFinite(rawIn) && rawIn > 0 ? rawIn : 0;
    const outputTokens = Number.isFinite(rawOut) && rawOut > 0 ? rawOut : 0;
    const cachedTokens = Number.isFinite(rawCache) && rawCache > 0 ? Math.min(rawCache, inputTokens) : 0;
    const durationMs = typeof ev.durationMs === "number" && Number.isFinite(ev.durationMs) && ev.durationMs > 0 ? ev.durationMs : 0;
    const rate = safeRateSample(ev, outputTokens, durationMs);

    const rawModel = typeof ev.model === "string" && ev.model.trim() ? ev.model.trim() : fallbackModel;
    const model = rawModel || "default";
    const providerId = typeof ev.providerId === "string" && ev.providerId.trim()
      ? ev.providerId.trim()
      : fallbackProviderId;

    const perDay = (dayModels[dateKey] ??= {});
    const bucket = (perDay[model] ??= {
      calls: 0,
      inputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      durationMs: 0,
      rateTokens: 0,
      streamMs: 0,
      ...(providerId ? { providerId } : {}),
      lastAt: atMs,
    });
    bucket.calls += 1;
    bucket.inputTokens += inputTokens;
    bucket.cachedTokens += cachedTokens;
    bucket.outputTokens += outputTokens;
    bucket.durationMs += durationMs;
    bucket.rateTokens += rate.tokens;
    bucket.streamMs += rate.ms;
    if (providerId && !bucket.providerId) bucket.providerId = providerId;
    if (atMs > bucket.lastAt) bucket.lastAt = atMs;
  });
  return dayModels;
}

function readCache(cacheFile: string): UsageCacheFile {
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as Partial<UsageCacheFile>;
    if (parsed && parsed.version === CACHE_VERSION && parsed.sessions && typeof parsed.sessions === "object") {
      return { version: CACHE_VERSION, sessions: parsed.sessions };
    }
  } catch {
    // Missing or unreadable cache starts fresh cleanly.
  }
  return { version: CACHE_VERSION, sessions: {} };
}

function writeCache(cacheFile: string, cache: UsageCacheFile): void {
  const tmp = `${cacheFile}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(cache), "utf8");
    fs.renameSync(tmp, cacheFile);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
  }
}

export function normalizeUsageRange(raw: unknown): UsageRange {
  if (raw === "7" || raw === "30" || raw === "90" || raw === "365" || raw === "all") return raw;
  return "30";
}

/**
 * Incrementally aggregates per-day, per-model, and per-session token usage across all local
 * conversations using streaming 64KB reads and an `mtimeMs+size` index (`usage-cache.json`).
 */
export function aggregateUsage(
  store: SessionStore,
  opts: { range?: UsageRange; model?: string; date?: string; now?: number } = {},
): UsageReport {
  const range = normalizeUsageRange(opts.range);
  const modelFilter = typeof opts.model === "string" && opts.model.trim() && opts.model !== "all"
    ? opts.model.trim()
    : "all";
  const selectedDate = typeof opts.date === "string" && parseDateKey(opts.date) ? opts.date : null;
  const nowMs = opts.now ?? Date.now();

  // A hidden side branch spends inside the conversation it was opened beside; it is not a row here.
  const records: SessionRecord[] = store.list().filter((record) => record.kind !== "side");
  const cacheFile = path.join(store.home, "usage-cache.json");
  const cache = readCache(cacheFile);
  const nextCache: UsageCacheFile = { version: CACHE_VERSION, sessions: {} };
  let cacheDirty = false;

  const sessionEntries: { record: SessionRecord; dayModels: Record<string, Record<string, DayModelAgg>> }[] = [];

  for (const record of records) {
    const journalPath = path.join(store.dir(record.id), "log", "journal.jsonl");
    const fallbackModel = record.model?.trim() || "default";
    const fallbackProvider = record.provider_id?.trim() || undefined;
    let stat: fs.Stats | null = null;
    try {
      stat = fs.statSync(journalPath);
    } catch {
      stat = null;
    }
    if (!stat || !stat.isFile() || stat.size === 0) {
      if (cache.sessions[record.id]) cacheDirty = true;
      continue;
    }
    const cached = cache.sessions[record.id];
    if (
      cached
      && cached.mtimeMs === stat.mtimeMs
      && cached.size === stat.size
      && cached.fallbackModel === fallbackModel
      && cached.fallbackProviderId === fallbackProvider
    ) {
      nextCache.sessions[record.id] = cached;
      sessionEntries.push({ record, dayModels: cached.dayModels });
    } else {
      const dayModels = scanJournalUsage(journalPath, fallbackModel, fallbackProvider);
      const entry: CachedSessionEntry = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        fallbackModel,
        ...(fallbackProvider ? { fallbackProviderId: fallbackProvider } : {}),
        dayModels,
      };
      nextCache.sessions[record.id] = entry;
      cacheDirty = true;
      sessionEntries.push({ record, dayModels });
    }
  }

  for (const prevId of Object.keys(cache.sessions)) {
    if (!nextCache.sessions[prevId]) {
      cacheDirty = true;
      break;
    }
  }
  if (cacheDirty) writeCache(cacheFile, nextCache);

  // All-time daily buckets per model (unfiltered by model & filtered by model)
  const allDates = new Set<string>();
  const modelAllTimeTokens = new Map<string, number>();
  const cumulativeBucket = emptyBucket();
  const cumulativeDays = new Set<string>();
  const cumulativeSessions = new Set<string>();

  for (const { record, dayModels } of sessionEntries) {
    let sessionMatchedAny = false;
    for (const [dateKey, perModel] of Object.entries(dayModels)) {
      allDates.add(dateKey);
      for (const [modelName, agg] of Object.entries(perModel)) {
        const tok = agg.inputTokens + agg.outputTokens;
        modelAllTimeTokens.set(modelName, (modelAllTimeTokens.get(modelName) ?? 0) + tok);
        if (modelFilter !== "all" && modelName !== modelFilter) continue;
        addToBucket(cumulativeBucket, agg);
        if (agg.calls > 0) {
          cumulativeDays.add(dateKey);
          sessionMatchedAny = true;
        }
      }
    }
    if (sessionMatchedAny) cumulativeSessions.add(record.id);
  }

  const availableModels = [...modelAllTimeTokens.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name]) => name);

  // Determine the 365-day calendar grid for heatmap and the active window dates for trend/summary.
  const heatmapDates = buildDateRange(nowMs, 365);
  let activeDates: string[];
  let activeDateSet: Set<string> | null = null;
  if (selectedDate) {
    activeDates = [selectedDate];
    activeDateSet = new Set([selectedDate]);
  } else if (range === "all") {
    const sortedDates = [...allDates].sort();
    if (sortedDates.length === 0) {
      activeDates = buildDateRange(nowMs, 30);
    } else {
      const startDate = parseDateKey(sortedDates[0])!;
      const endDate = new Date(nowMs);
      endDate.setHours(12, 0, 0, 0);
      const diffDays = Math.max(1, Math.round((endDate.getTime() - startDate.getTime()) / 86_400_000) + 1);
      // Cap generated zero-fill calendar days at 730 for rendering sanity; `cumulative` remains exact all-time.
      activeDates = buildDateRange(nowMs, Math.min(diffDays, 730));
    }
    activeDateSet = null;
  } else {
    activeDates = buildDateRange(nowMs, Number(range));
    activeDateSet = new Set(activeDates);
  }

  // Build heatmap rows (365 days, respecting `modelFilter`).
  const heatmapMap = new Map<string, UsageDayRow>(heatmapDates.map((date) => [date, { date, ...emptyBucket() }]));
  const trendMap = new Map<string, UsageDayRow>(activeDates.map((date) => [date, { date, ...emptyBucket() }]));
  const windowModelMap = new Map<string, UsageBucket & { providerId?: string }>();
  const summaryBucket = emptyBucket();
  const windowActiveDays = new Set<string>();
  const sessionList: UsageSessionRow[] = [];

  for (const { record, dayModels } of sessionEntries) {
    const sessionBucket = emptyBucket();
    let sessionLastAt = 0;
    const sessionModelCount = new Map<string, { tokens: number; providerId?: string }>();

    for (const [dateKey, perModel] of Object.entries(dayModels)) {
      const inHeatmap = heatmapMap.get(dateKey);
      const inWindow = activeDateSet === null || activeDateSet.has(dateKey);
      const inTrend = trendMap.get(dateKey);

      for (const [modelName, agg] of Object.entries(perModel)) {
        if (inHeatmap && (modelFilter === "all" || modelName === modelFilter)) {
          addToBucket(inHeatmap, agg);
        }
        if (!inWindow) continue;

        // Window model breakdown includes all models in the active date range so the user can filter by clicking.
        const mRow = windowModelMap.get(modelName) ?? { ...emptyBucket(), ...(agg.providerId ? { providerId: agg.providerId } : {}) };
        addToBucket(mRow, agg);
        if (agg.providerId && !mRow.providerId) mRow.providerId = agg.providerId;
        windowModelMap.set(modelName, mRow);

        if (modelFilter !== "all" && modelName !== modelFilter) continue;

        if (inTrend) addToBucket(inTrend, agg);
        addToBucket(summaryBucket, agg);
        if (agg.calls > 0) windowActiveDays.add(dateKey);

        addToBucket(sessionBucket, agg);
        if (agg.lastAt > sessionLastAt) sessionLastAt = agg.lastAt;
        const prevM = sessionModelCount.get(modelName) ?? { tokens: 0, providerId: agg.providerId };
        prevM.tokens += agg.inputTokens + agg.outputTokens;
        sessionModelCount.set(modelName, prevM);
      }
    }

    if (sessionBucket.calls > 0) {
      let primaryModel = record.model?.trim() || "default";
      let primaryProvider = record.provider_id?.trim() || undefined;
      let maxModelTok = -1;
      for (const [mName, info] of sessionModelCount.entries()) {
        if (info.tokens > maxModelTok) {
          maxModelTok = info.tokens;
          primaryModel = mName;
          if (info.providerId) primaryProvider = info.providerId;
        }
      }
      sessionList.push({
        id: record.id,
        title: record.title || record.id,
        cwd: record.cwd,
        model: primaryModel,
        ...(primaryProvider ? { providerId: primaryProvider } : {}),
        ...(record.kind === "assistant" ? { kind: "assistant" as const } : {}),
        archived: Boolean(record.archived),
        cacheHitRate: sessionBucket.inputTokens > 0
          ? Math.round((sessionBucket.cachedTokens / sessionBucket.inputTokens) * 100)
          : 0,
        lastAt: sessionLastAt || record.updated,
        lastDate: localDateKey(sessionLastAt || record.updated),
        ...sessionBucket,
      });
    }
  }

  const heatmap = heatmapDates.map((d) => heatmapMap.get(d)!);
  const daily = activeDates.map((d) => trendMap.get(d)!);

  // Consecutive active days ending today (or yesterday if no calls today yet).
  let streakDays = 0;
  for (let i = heatmap.length - 1; i >= 0; i -= 1) {
    if (heatmap[i].calls > 0) {
      streakDays += 1;
    } else if (i === heatmap.length - 1) {
      // Allow today to still be empty without breaking streak from yesterday.
      continue;
    } else {
      break;
    }
  }

  const windowTotalTokensAllModels = Math.max(
    1,
    [...windowModelMap.values()].reduce((sum, row) => sum + row.totalTokens, 0),
  );
  const models: UsageModelRow[] = [...windowModelMap.entries()]
    .map(([model, row]) => ({
      model,
      ...(row.providerId ? { providerId: row.providerId } : {}),
      calls: row.calls,
      inputTokens: row.inputTokens,
      cachedTokens: row.cachedTokens,
      freshTokens: row.freshTokens,
      outputTokens: row.outputTokens,
      totalTokens: row.totalTokens,
      durationMs: row.durationMs,
      rateTokens: row.rateTokens,
      streamMs: row.streamMs,
      cacheHitRate: row.inputTokens > 0 ? Math.round((row.cachedTokens / row.inputTokens) * 100) : 0,
      avgSpeed: row.streamMs > 0 && row.rateTokens > 0 ? Math.round((row.rateTokens * 1000) / row.streamMs) : null,
      share: Math.round((row.totalTokens / windowTotalTokensAllModels) * 100),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls || a.model.localeCompare(b.model));

  const activeTop = modelFilter === "all"
    ? models[0] ?? null
    : models.find((m) => m.model === modelFilter) ?? null;

  const sessions = sessionList
    .sort((a, b) => b.totalTokens - a.totalTokens || b.lastAt - a.lastAt)
    .slice(0, 12);

  return {
    cumulative: {
      totalTokens: cumulativeBucket.totalTokens,
      inputTokens: cumulativeBucket.inputTokens,
      cachedTokens: cumulativeBucket.cachedTokens,
      freshTokens: cumulativeBucket.freshTokens,
      outputTokens: cumulativeBucket.outputTokens,
      cacheHitRate: cumulativeBucket.inputTokens > 0
        ? Math.round((cumulativeBucket.cachedTokens / cumulativeBucket.inputTokens) * 100)
        : 0,
      calls: cumulativeBucket.calls,
      sessions: cumulativeSessions.size,
      activeDays: cumulativeDays.size,
    },
    summary: {
      totalTokens: summaryBucket.totalTokens,
      inputTokens: summaryBucket.inputTokens,
      cachedTokens: summaryBucket.cachedTokens,
      freshTokens: summaryBucket.freshTokens,
      outputTokens: summaryBucket.outputTokens,
      cacheHitRate: summaryBucket.inputTokens > 0
        ? Math.round((summaryBucket.cachedTokens / summaryBucket.inputTokens) * 100)
        : 0,
      calls: summaryBucket.calls,
      activeDays: windowActiveDays.size,
      windowDays: selectedDate ? 1 : activeDates.length,
      streakDays,
      topModel: activeTop && activeTop.totalTokens > 0 ? activeTop.model : null,
      topModelShare: activeTop ? activeTop.share : 0,
      topModelCalls: activeTop ? activeTop.calls : 0,
      topModelSpeed: activeTop ? activeTop.avgSpeed : null,
    },
    availableModels,
    heatmap,
    daily,
    models,
    sessions,
  };
}
