"use client";

/**
 * Sub-agents: what a delegated run uses. The model starts one itself through the bash tool when a
 * job deserves a fresh context, and reads its report when it is done, so there is nothing to switch
 * on here — only what such a run sends to.
 *
 * The default built-in routes sit at the top so the inherited fallback is clear immediately.
 * Below them, installed sub-agents render in a clean, searchable list with uniform one-line
 * summaries and quiet exception-only badges; clicking a row (or Add) opens a slide-over drawer
 * instead of replacing the whole page.
 */

import { useEffect, useMemo, useState } from "react";
import { ChevronRight, Search, X } from "lucide-react";
import { Alert, AlertAction, AlertContent, AlertIcon, AlertTitle } from "@/components/motion/alert";
import { Button } from "@/components/motion/button";
import { Checkbox } from "@/components/motion/checkbox";
import { Drawer } from "@/components/motion/drawer";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Textarea } from "@/components/motion/textarea";
import { cn } from "@/lib/utils";
import { api, type ProviderRow } from "../../api";
import { ActionButton, Card, ConfirmButton, Empty, Field, Input, Row } from "../shared";
import { useSettingsStrings, type SettingsTranslate } from "../use-settings-strings";
import { EFFORTS, EFFORT_LABELS } from "./models";

/** One installed sub-agent, as `settings.json` keeps it. No `tools` means every tool is allowed. */
interface Profile {
  name: string;
  description: string;
  model?: string;
  provider?: string;
  effort?: string;
  tools?: string[];
  instructions?: string;
  inheritInstructions?: boolean;
  /** Explicit access tier; kept through edits so saving another role never widens this one. */
  access?: "inspect" | "verify" | "edit";
  /** The stored spelling of `inheritInstructions`, for the save request. */
  inherit_instructions?: boolean;
}

/** One built-in sub-agent, as the service describes it. */
interface Builtin {
  name: string;
  description: string;
  /** The tools it may use; null means every tool. */
  tools: string[] | null;
}

/** What the person changed about a built-in sub-agent: only where it sends to. */
type Overrides = Record<string, { model?: string; provider?: string; effort?: string }>;
type FilterTab = "all" | "readonly" | "custom";
type ToolsMode = "all" | "readonly" | "custom";

/** What the model may call a sub-agent: a word it can type in a command line. */
const NAME_PATTERN = /^[a-zA-Z0-9-]{3,50}$/;
/** The tools a conversation can be offered; a sub-agent may be limited to a few of them. */
const BUILTIN_TOOLS = ["read", "grep", "find", "fetch", "websearch", "memory", "session_search", "edit", "write", "bash"] as const;
/** Standard read-only preset when restricting a sub-agent away from writes and shell commands. */
const READONLY_TOOLS = ["read", "grep", "find", "session_search"] as const;
/** The tools that change a folder or run a command: marked, because leaving one out is a decision. */
const RISKY_TOOLS = new Set<string>(["edit", "write", "bash"]);
/** The tools that reach outside the machine: marked the same way, since a search sub-agent has them. */
const NETWORK_TOOLS = new Set<string>(["fetch", "websearch"]);
/** The built-in a delegation gets when it names none; its provider and model are the default ones. */
const DEFAULT_BUILTIN = "general-purpose";

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The list as the page can show it: a hand-edited value of another shape reads as no sub-agent. */
function readProfiles(value: unknown): Profile[] {
  if (!Array.isArray(value)) return [];
  const out: Profile[] = [];
  for (const row of value) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const record = row as Record<string, unknown>;
    const name = text(record.name).trim();
    if (!name) continue;
    const tools = Array.isArray(record.tools)
      ? record.tools.map(text).map((entry) => entry.trim()).filter(Boolean)
      : [];
    const access = record.access === "inspect" || record.access === "verify" || record.access === "edit"
      ? record.access : undefined;
    out.push({
      name,
      description: text(record.description),
      ...(text(record.model) ? { model: text(record.model) } : {}),
      ...(text(record.provider) ? { provider: text(record.provider) } : {}),
      ...(text(record.effort) ? { effort: text(record.effort) } : {}),
      ...(tools.length ? { tools } : {}),
      ...(text(record.instructions) ? { instructions: text(record.instructions) } : {}),
      inheritInstructions: record.inherit_instructions !== false,
      ...(access ? { access } : {}),
    });
  }
  return out;
}

/** One file in the person's agents folder that could not be used, as the service reports it. */
interface DirProblem {
  file: string;
  problem: string;
}

/** The unusable folder files as the page can show them; another shape reads as none. */
function readProblems(value: unknown): DirProblem[] {
  if (!Array.isArray(value)) return [];
  const out: DirProblem[] = [];
  for (const row of value) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const record = row as Record<string, unknown>;
    const file = text(record.file).trim();
    const problem = text(record.problem).trim();
    if (file && problem) out.push({ file, problem });
  }
  return out;
}

function readBuiltins(value: unknown): Builtin[] {
  if (!Array.isArray(value)) return [];
  const out: Builtin[] = [];
  for (const row of value) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const record = row as Record<string, unknown>;
    const name = text(record.name).trim();
    if (!name) continue;
    const tools = Array.isArray(record.tools) ? record.tools.map(text).filter(Boolean) : [];
    out.push({ name, description: text(record.description), tools: tools.length ? tools : null });
  }
  return out;
}

function readOverrides(value: unknown): Overrides {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Overrides = {};
  for (const [name, row] of Object.entries(value as Record<string, unknown>)) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const record = row as Record<string, unknown>;
    const entry: Overrides[string] = {};
    if (text(record.model)) entry.model = text(record.model);
    if (text(record.provider)) entry.provider = text(record.provider);
    if (text(record.effort)) entry.effort = text(record.effort);
    if (Object.keys(entry).length) out[name] = entry;
  }
  return out;
}

function isReadonlyProfile(profile: Profile): boolean {
  return Boolean(profile.tools?.length && !profile.tools.some((entry) => RISKY_TOOLS.has(entry)));
}

function isCustomizedProfile(profile: Profile): boolean {
  return Boolean(profile.provider || profile.model || profile.effort || isReadonlyProfile(profile));
}

function toolsModeOf(tools: string[] | undefined): ToolsMode {
  if (!tools) return "all";
  if (tools.length === READONLY_TOOLS.length && READONLY_TOOLS.every((name) => tools.includes(name))) {
    return "readonly";
  }
  return "custom";
}

/** One whole-number budget field: commits on blur or Enter, refuses out-of-range text. */
function BudgetRow({ label, hint, value, min, max, onCommit, testId, t }: {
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
    <Row label={label} hint={hint} error={error ? t("subagentNumberInvalid", { min, max }) : undefined}>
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

export function SubagentsPage({ settings, change, reloadSettings }: {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown, quiet?: boolean) => Promise<string | null>;
  /** Re-reads the snapshot, so a file edited by hand in the agents folder shows up. */
  reloadSettings?: () => Promise<void>;
}) {
  const { t } = useSettingsStrings();
  const [providers, setProviders] = useState<ProviderRow[]>([]);
  const [providersError, setProvidersError] = useState(false);
  const [providersReload, setProvidersReload] = useState(0);
  useEffect(() => {
    const load = () => {
      void api.providers()
        .then((data) => { setProviders(data.providers); setProvidersError(false); })
        .catch(() => { setProviders([]); setProvidersError(true); });
    };
    load();
    // A profile added on the providers page while this one was open must show up here without a
    // reload, so the list is read again whenever the window takes focus.
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, [providersReload]);

  const profiles = useMemo(() => readProfiles(settings.subagents), [settings.subagents]);
  const problems = useMemo(() => readProblems(settings.subagent_problems), [settings.subagent_problems]);
  const builtins = useMemo(() => readBuiltins(settings.subagent_builtins), [settings.subagent_builtins]);
  const overrides = useMemo(() => readOverrides(settings.subagent_overrides), [settings.subagent_overrides]);
  /** The sub-agent being written inside the drawer; null while only browsing. */
  const [draft, setDraft] = useState<Profile | null>(null);
  /** The name the draft replaces; null when creating a new sub-agent. */
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState("");
  /** The form's removal is armed. */
  const [armed, setArmed] = useState(false);
  const [query, setQuery] = useState("");
  const [filterTab, setFilterTab] = useState<FilterTab>("all");

  const offered = providers.filter((row) => row.enabled !== false);
  /**
   * The profile a run with no provider of its own sends to, in the order the kernel resolves it:
   * the default sub-agent's (`worker_provider`), then the one a run falls to (the pinned profile,
   * else the first switched on). Not `settings.provider`: that is what a new conversation starts
   * with, and a delegated run does not read it.
   */
  const fallbackProvider = String(settings.worker_provider ?? "")
    || (offered.find((row) => row.pinned === true) ?? offered[0])?.id
    || String(settings.provider ?? "");
  /** The models of the provider a run would really send to: the sub-agent's own, or the default. */
  const modelsOf = (providerId: string) => {
    const profile = providers.find((row) => row.id === (providerId || fallbackProvider));
    return (profile?.models ?? []).filter((row) => row.enabled !== false).map((row) => row.id);
  };
  const providerName = (id: string) => offered.find((row) => row.id === id)?.name ?? id;
  const defaultModelLabel = useMemo(() => {
    const wp = String(settings.worker_provider ?? "");
    const wm = String(settings.worker_model ?? "");
    const we = String(settings.worker_effort ?? "");
    const effortKey = we ? (EFFORT_LABELS as Record<string, string | undefined>)[we] : undefined;
    const parts = [
      wp ? providerName(wp) : null,
      wm || null,
      effortKey ? t(effortKey) : we || null,
    ].filter(Boolean);
    return parts.length ? parts.join(" · ") : t("subagentModelInheritMain");
  }, [settings.worker_provider, settings.worker_model, settings.worker_effort, offered, t]);
  /** A choice whose provider was switched off or deleted stays visible, so nothing on disk is hidden. */
  const withStored = (id: string) => (id !== "" && !offered.some((row) => row.id === id)
    ? [...offered, { id, name: id }]
    : offered);
  const withStoredModel = (model: string, listed: string[]) => (model !== "" && !listed.includes(model) ? [model, ...listed] : listed);

  const openNew = () => {
    setEditing(null);
    setError("");
    setArmed(false);
    setDraft({ name: "", description: "", inheritInstructions: true });
  };
  const openEdit = (profile: Profile) => {
    setEditing(profile.name);
    setError("");
    setArmed(false);
    setDraft({ ...profile, ...(profile.tools ? { tools: [...profile.tools] } : {}) });
  };
  const close = () => {
    setDraft(null);
    setEditing(null);
    setError("");
    setArmed(false);
  };
  const save = async (): Promise<boolean> => {
    if (!draft) return false;
    setError("");
    const name = draft.name.trim();
    // The same rules the service applies, checked here so a typo is answered while the form is
    // still open instead of after the drawer has closed.
    if (!NAME_PATTERN.test(name)) { setError(t("subagentNameInvalid")); return false; }
    if (builtins.some((row) => row.name === name) || profiles.some((row) => row.name === name && row.name !== editing)) {
      setError(t("subagentNameDuplicate"));
      return false;
    }
    if (!draft.description.trim()) { setError(t("subagentDescriptionRequired")); return false; }
    if (draft.tools && draft.tools.length === 0) { setError(t("subagentToolsRequired")); return false; }
    const next: Profile = {
      name,
      description: draft.description.trim(),
      ...(draft.model ? { model: draft.model } : {}),
      ...(draft.provider ? { provider: draft.provider } : {}),
      ...(draft.effort ? { effort: draft.effort } : {}),
      ...(draft.tools?.length ? { tools: draft.tools } : {}),
      ...(draft.instructions?.trim() ? { instructions: draft.instructions.trim() } : {}),
      ...(draft.access ? { access: draft.access } : {}),
      inherit_instructions: draft.inheritInstructions !== false,
    };
    // A list the service refuses stays open with its reason beside the button: closing here would
    // throw away what was typed, and the person would have to write it again to try once more.
    const reason = await change("subagents", editing === null ? [...profiles, next] : profiles.map((row) => (row.name === editing ? next : row)), true);
    if (reason) {
      setError(reason);
      return false;
    }
    close();
    return true;
  };
  const remove = async (name: string): Promise<boolean> => {
    setError("");
    const reason = await change("subagents", profiles.filter((row) => row.name !== name), true);
    if (reason) {
      setError(reason);
      return false;
    }
    close();
    return true;
  };
  /** One built-in's provider, model or effort. The general one is the default itself, kept in its own keys. */
  const setOverride = (name: string, patch: { provider?: string; model?: string; effort?: string }) => {
    if (name === DEFAULT_BUILTIN) {
      if (patch.provider !== undefined) change("worker_provider", patch.provider || null);
      if (patch.model !== undefined) change("worker_model", patch.model || null);
      if (patch.effort !== undefined) change("worker_effort", patch.effort || null);
      return;
    }
    const next = { ...overrides, [name]: { ...overrides[name], ...patch } };
    const entry = Object.fromEntries(Object.entries(next[name]).filter(([, value]) => typeof value === "string" && value !== ""));
    if (Object.keys(entry).length) next[name] = entry;
    else delete next[name];
    change("subagent_overrides", Object.keys(next).length ? next : null);
  };

  /** The built-in's name and line in the page's language; the service's own words when it is new. */
  const builtinLabel = (builtin: Builtin) => (builtin.name === "general-purpose" ? t("subagentBuiltinGeneral")
    : builtin.name === "explore" ? t("subagentBuiltinExplore")
      : builtin.name);
  const builtinHint = (builtin: Builtin) => (builtin.name === "general-purpose" ? t("subagentBuiltinGeneralHint")
    : builtin.name === "explore" ? t("subagentBuiltinExploreHint")
      : builtin.description);

  const visibleProfiles = useMemo(() => {
    const clean = query.trim().toLowerCase();
    return profiles.filter((profile) => {
      if (filterTab === "readonly" && !isReadonlyProfile(profile)) return false;
      if (filterTab === "custom" && !isCustomizedProfile(profile)) return false;
      if (!clean) return true;
      return profile.name.toLowerCase().includes(clean) || profile.description.toLowerCase().includes(clean);
    });
  }, [profiles, filterTab, query]);

  const drawerTitle = editing ?? t("subagentAdd");
  const drawerSub = editing ? t("subagentFilePathHint", { name: editing }) : t("subagentDirHint");

  return (
    <>
      {providersError ? (
        <Alert variant="destructive" data-testid="subagent-providers-load-failed">
          <AlertIcon />
          <AlertContent>
            <AlertTitle>{t("providersLoadFailed")}</AlertTitle>
          </AlertContent>
          <AlertAction>
            <Button size="sm" variant="outline" onClick={() => setProvidersReload((value) => value + 1)}>
              {t("settingsRetry")}
            </Button>
          </AlertAction>
        </Alert>
      ) : null}

      {/* Multi-agent collaboration: how the main model may delegate, and the conversation budget. */}
      <Card title={t("cardSubagentCollaboration")}>
        <Row
          label={t("subagentDispatchMode")}
          hint={(() => {
            const mode = settings.subagent_dispatch_mode === "on_request" || settings.subagent_dispatch_mode === "off"
              ? settings.subagent_dispatch_mode : "auto";
            return mode === "auto" ? t("subagentModeAutoHint") : mode === "on_request" ? t("subagentModeOnRequestHint") : t("subagentModeOffHint");
          })()}
        >
          <Select
            value={typeof settings.subagent_dispatch_mode === "string" ? settings.subagent_dispatch_mode : "auto"}
            onValueChange={(value) => { void change("subagent_dispatch_mode", value); }}
          >
            <SelectTrigger compact className="w-56" aria-label={t("subagentDispatchMode")} data-testid="subagent-dispatch-mode"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">{t("subagentModeAuto")}</SelectItem>
              <SelectItem value="on_request">{t("subagentModeOnRequest")}</SelectItem>
              <SelectItem value="off">{t("subagentModeOff")}</SelectItem>
            </SelectContent>
          </Select>
        </Row>
        <div className="px-4 pb-3 text-caption text-tertiary" data-testid="subagent-dispatch-mode-guide">
          <p>{t("subagentModeAuto")}：{t("subagentModeAutoHint")}</p>
          <p className="mt-0.5">{t("subagentModeOnRequest")}：{t("subagentModeOnRequestHint")}</p>
          <p className="mt-0.5">{t("subagentModeOff")}：{t("subagentModeOffHint")}</p>
        </div>
        <BudgetRow
          label={t("subagentBudgetRequests")}
          hint={t("subagentBudgetHint")}
          value={typeof settings.subagent_budget_requests === "number" ? settings.subagent_budget_requests : 0}
          min={0}
          max={10_000_000}
          testId="subagent-budget-requests"
          onCommit={(next) => { void change("subagent_budget_requests", next === 0 ? null : next); }}
          t={t}
        />
        <BudgetRow
          label={t("subagentBudgetTokens")}
          hint={t("subagentBudgetHint")}
          value={typeof settings.subagent_budget_tokens === "number" ? settings.subagent_budget_tokens : 0}
          min={0}
          max={1_000_000_000}
          testId="subagent-budget-tokens"
          onCommit={(next) => { void change("subagent_budget_tokens", next === 0 ? null : next); }}
          t={t}
        />
      </Card>

      {/* Top card: built-in defaults first so inherited routing is obvious at a glance. */}
      <Card title={t("cardSubagentDefaults")}>
        {builtins.map((builtin) => {
          const isDefault = builtin.name === DEFAULT_BUILTIN;
          const providerId = isDefault ? String(settings.worker_provider ?? "") : (overrides[builtin.name]?.provider ?? "");
          const model = isDefault ? String(settings.worker_model ?? "") : (overrides[builtin.name]?.model ?? "");
          const effort = isDefault ? String(settings.worker_effort ?? "") : (overrides[builtin.name]?.effort ?? "");
          const suffix = isDefault ? "" : `-${builtin.name}`;
          return (
            <Row key={builtin.name} label={<span className="font-mono">{builtinLabel(builtin)}</span>} hint={builtinHint(builtin)}>
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                <Select value={providerId} onValueChange={(value) => setOverride(builtin.name, {
                  provider: value,
                  // A model the new provider does not list would be sent to it and fail: the choice
                  // goes back to the default rather than staying behind.
                  ...(model !== "" && !modelsOf(value).includes(model) ? { model: "" } : {}),
                })}>
                  <SelectTrigger compact className="w-32" aria-label={t("subagentProvider")} data-testid={`subagent-provider${suffix}`}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="">{isDefault ? t("subagentInherit") : t("subagentDefault")}</SelectItem>
                    {withStored(providerId).map((row) => (
                      <SelectItem key={row.id} value={row.id}>{row.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select value={model} onValueChange={(value) => setOverride(builtin.name, { model: value })}>
                  <SelectTrigger compact className="w-44" aria-label={t("subagentModel")} data-testid={`subagent-model${suffix}`}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="">{isDefault ? t("subagentInherit") : t("subagentDefault")}</SelectItem>
                    {withStoredModel(model, modelsOf(providerId)).map((id) => (
                      <SelectItem key={id} value={id}>{id}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select value={effort} onValueChange={(value) => setOverride(builtin.name, { effort: value })}>
                  <SelectTrigger compact className="w-28" aria-label={t("effortLabel")} data-testid={`subagent-effort${suffix}`}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="">{t("effortNone")}</SelectItem>
                    {EFFORTS.filter((value) => value !== "").map((value) => (
                      <SelectItem key={value} value={value}>{t(EFFORT_LABELS[value])}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </Row>
          );
        })}
        <p className="px-4 py-2.5 text-caption text-tertiary" data-testid="subagent-note">{t("subagentNote")}</p>
      </Card>

      {/* Main list card: searchable, filterable, scannable single-line summary rows. */}
      <Card
        title={t("cardSubagentInstalled")}
        actions={(
          <div className="flex items-center gap-2">
            {reloadSettings ? (
              <ActionButton
                variant="ghost"
                size="sm"
                data-testid="subagent-reload"
                disabled={draft !== null}
                onAction={async () => {
                  await reloadSettings();
                }}
              >
                {t("subagentReload")}
              </ActionButton>
            ) : null}
            <Button variant="secondary" size="sm" data-testid="subagent-add" onClick={openNew}>{t("subagentAdd")}</Button>
          </div>
        )}
      >
        {profiles.length > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2.5 px-4 py-2.5">
            <div className="min-w-44 flex-1 max-w-xs">
              <Input
                value={query}
                onChange={setQuery}
                placeholder={t("subagentSearchPlaceholder")}
                aria-label={t("subagentSearchPlaceholder")}
                leftIcon={<Search className="size-icon-xs" aria-hidden="true" />}
                rightIcon={query ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={t("subagentClose")}
                    onClick={() => setQuery("")}
                  >
                    <X className="size-icon-xs" aria-hidden="true" />
                  </Button>
                ) : undefined}
                data-testid="subagent-search"
              />
            </div>
            <div className="flex items-center gap-1 rounded-lg border border-border bg-sidebar/50 p-0.5" role="tablist" aria-label={t("cardSubagentInstalled")}>
              {([
                ["all", t("subagentTabAll")],
                ["readonly", t("subagentTabReadonly")],
                ["custom", t("subagentTabCustom")],
              ] as const).map(([key, label]) => (
                <Button
                  key={key}
                  type="button"
                  size="sm"
                  role="tab"
                  aria-selected={filterTab === key}
                  variant={filterTab === key ? "secondary" : "ghost"}
                  data-testid={`subagent-filter-${key}`}
                  onClick={() => setFilterTab(key)}
                  className="h-7 px-2.5 text-caption"
                >
                  {label}
                </Button>
              ))}
            </div>
          </div>
        ) : null}

        {profiles.length === 0 ? (
          <Empty>{t("subagentNamedEmpty")}</Empty>
        ) : visibleProfiles.length === 0 ? (
          <Empty>{t("subagentFilterEmpty")}</Empty>
        ) : (
          visibleProfiles.map((profile) => {
            const readonly = isReadonlyProfile(profile);
            const hasModelOverride = Boolean(profile.provider || profile.model || profile.effort);
            const hasCustomTools = Boolean(profile.tools?.length);
            const effortLabelKey = profile.effort
              ? (EFFORT_LABELS as Record<string, string | undefined>)[profile.effort]
              : undefined;
            const modelParts = [
              profile.provider ? providerName(profile.provider) : null,
              profile.model || null,
              effortLabelKey ? t(effortLabelKey) : profile.effort || null,
            ].filter(Boolean);
            return (
              <button
                key={profile.name}
                type="button"
                data-testid={`subagent-edit-${profile.name}`}
                onClick={() => openEdit(profile)}
                className="flex w-full items-center justify-between gap-4 px-4 py-3 text-left outline-none transition-colors hover:bg-hover/70"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-mono text-body font-medium text-foreground">{profile.name}</span>
                    {readonly ? (
                      <span className="shrink-0 text-caption font-medium text-pen-green">{t("subagentTagReadonly")}</span>
                    ) : null}
                  </div>
                  <p className="mt-0.5 truncate text-caption text-tertiary">{profile.description}</p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {hasModelOverride ? (
                    <Chip testId={`subagent-model-${profile.name}`}>
                      {modelParts.join(" · ")}
                    </Chip>
                  ) : null}
                  {hasCustomTools ? (
                    <Chip testId={`subagent-tools-${profile.name}`}>
                      {t("toolsCount", { count: profile.tools!.length })}
                    </Chip>
                  ) : null}
                  <ChevronRight className="size-icon-s text-tertiary" aria-hidden="true" />
                </div>
              </button>
            );
          })
        )}
        <p className="px-4 py-2.5 text-caption text-tertiary">{t("subagentDirHint")}</p>
      </Card>

      {problems.length ? (
        <Card title={t("cardSubagentProblems")}>
          {problems.map((problem) => (
            <Row key={problem.file} label={<span className="font-mono">{problem.file}</span>} hint={problem.problem} />
          ))}
          <p className="px-4 py-3 text-caption text-tertiary" data-testid="subagent-problems-note">{t("subagentProblemsHint")}</p>
        </Card>
      ) : null}

      <Drawer
        open={draft !== null}
        onOpenChange={(open) => { if (!open) close(); }}
        side="right"
        ariaLabel={drawerTitle}
        labels={{ close: t("subagentClose") }}
        backdropClassName="z-modal"
        className="z-modal w-[720px] max-w-[90vw]"
      >
        {draft !== null ? (
          <div className="flex h-full min-h-0 flex-col" data-testid="subagent-editor-page">
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-5 py-3.5">
              <div className="min-w-0">
                <h3 className="truncate font-mono text-subtitle font-semibold text-foreground">{drawerTitle}</h3>
                <p className="mt-0.5 truncate font-mono text-caption text-tertiary">{drawerSub}</p>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t("subagentClose")}
                data-testid="subagent-back"
                onClick={close}
              >
                <X className="size-icon-s" aria-hidden="true" />
              </Button>
            </div>
            <ProfileForm
              key={editing ?? "new"}
              draft={draft}
              setDraft={setDraft}
              providers={offered}
              modelsOf={modelsOf}
              defaultModelLabel={defaultModelLabel}
              error={error}
              armed={armed}
              setArmed={setArmed}
              onSave={save}
              onCancel={close}
              onDelete={editing === null ? undefined : () => remove(editing)}
              t={t}
            />
          </div>
        ) : null}
      </Drawer>
    </>
  );
}

/** A label on a row: the model a sub-agent runs on, its effort, its tools. */
function Chip({ children, testId }: { children: React.ReactNode; testId?: string }) {
  return (
    <span
      className="max-w-52 truncate rounded-md bg-muted px-1.5 py-0.5 text-caption text-tertiary ring-1 ring-border"
      data-testid={testId}
    >
      {children}
    </span>
  );
}

/**
 * Slide-over sub-agent editor rendered inside `Drawer` so the caller never loses their place in
 * the list. Every control writes into the draft; nothing is saved until Save, and the service
 * checks the list again.
 */
function ProfileForm({ draft, setDraft, providers, modelsOf, defaultModelLabel, error, armed, setArmed, onSave, onCancel, onDelete, t }: {
  draft: Profile;
  setDraft: (next: Profile) => void;
  providers: ProviderRow[];
  modelsOf: (providerId: string) => string[];
  defaultModelLabel: string;
  error: string;
  armed: boolean;
  setArmed: (next: boolean) => void;
  onSave: () => Promise<boolean> | void;
  onCancel: () => void;
  /** Absent while the form creates a sub-agent: there is nothing to remove yet. */
  onDelete?: () => Promise<boolean> | void;
  t: SettingsTranslate;
}) {
  const providerId = draft.provider ?? "";
  const model = draft.model ?? "";
  const listed = modelsOf(providerId);
  const models = model !== "" && !listed.includes(model) ? [model, ...listed] : listed;
  const providerRows = providerId !== "" && !providers.some((row) => row.id === providerId)
    ? [...providers, { id: providerId, name: providerId }]
    : providers;
  /** Whether the drawer reveals explicit provider/model/effort selectors instead of inheriting defaults. */
  const [customModelOpen, setCustomModelOpen] = useState(() => Boolean(draft.provider || draft.model || draft.effort));
  const toolsMode = toolsModeOf(draft.tools);
  const tools = draft.tools ?? [];
  /** Names that are not one of the built-in tools: what an MCP server offers. */
  const others = tools.filter((name) => !(BUILTIN_TOOLS as readonly string[]).includes(name));
  /**
   * What the box holds while it is being typed. The parsed list alone cannot be the box's value: it
   * drops the comma on the keystroke that typed it, so a second name could never be typed.
   */
  const [othersText, setOthersText] = useState(() => others.join(", "));
  const setTools = (next: string[] | undefined) => setDraft({ ...draft, tools: next });

  const switchToolsMode = (nextMode: ToolsMode) => {
    if (nextMode === "all") {
      setOthersText("");
      setTools(undefined);
      return;
    }
    if (nextMode === "readonly") {
      setOthersText("");
      setTools([...READONLY_TOOLS]);
      return;
    }
    setTools(tools.length ? tools : [...BUILTIN_TOOLS]);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="subagent-editor">
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 pb-10">
        <Field label={t("subagentName")} hint={t("subagentNameHint")}>
          <Input
            value={draft.name}
            onChange={(value) => setDraft({ ...draft, name: value })}
            data-testid="subagent-name"
            aria-label={t("subagentName")}
          />
        </Field>
        <Field label={t("subagentDescription")} hint={t("subagentDescriptionHint")}>
          <Textarea
            value={draft.description}
            onChange={(value) => setDraft({ ...draft, description: value })}
            rows={4}
            data-testid="subagent-description"
            aria-label={t("subagentDescription")}
            className="min-h-24 text-body"
          />
        </Field>

        <div className="space-y-3 border-t border-border pt-4">
          <div className="space-y-1.5">
            <span className="block text-caption text-muted-foreground">{t("subagentModel")}</span>
            <Checkbox
              checked={customModelOpen}
              onCheckedChange={(checked) => {
                setCustomModelOpen(checked);
                if (!checked) {
                  setDraft({ ...draft, provider: undefined, model: undefined, effort: undefined });
                }
              }}
              label={t("subagentCustomModel")}
            />
            <p className="text-caption text-tertiary" data-testid="subagent-model-hint">
              {t("subagentCustomModelHint", { current: defaultModelLabel })}
            </p>
          </div>
          {customModelOpen ? (
            // The model column takes the most room: model names are far longer than a provider
            // name or an effort word, and an equal three-way split squeezed them into a wrap.
            <div className="grid gap-3 rounded-lg border border-border bg-sidebar/30 p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_minmax(0,0.7fr)]">
              <Field label={t("subagentProvider")} hint={t("subagentProviderNamedHint")}>
                <Select value={providerId} onValueChange={(value) => {
                  // A model the new provider does not list would be sent to it and fail: the choice
                  // goes back to the default rather than staying behind.
                  const keep = model !== "" && modelsOf(value).includes(model);
                  setDraft({ ...draft, provider: value || undefined, ...(keep ? {} : { model: undefined }) });
                }}>
                  <SelectTrigger compact aria-label={t("subagentProvider")} data-testid="subagent-named-provider"><SelectValue /></SelectTrigger>
                  <SelectContent className="right-auto w-max min-w-full max-w-[320px]">
                    <SelectItem value="" className="whitespace-nowrap">{t("subagentDefault")}</SelectItem>
                    {providerRows.map((row) => (
                      <SelectItem key={row.id} value={row.id} className="whitespace-nowrap">{row.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field label={t("subagentModel")} hint={t("subagentModelNamedHint")}>
                <Select value={model} onValueChange={(value) => setDraft({ ...draft, model: value || undefined })}>
                  <SelectTrigger compact aria-label={t("subagentModel")} data-testid="subagent-named-model"><SelectValue /></SelectTrigger>
                  <SelectContent className="right-auto w-max min-w-full max-w-[360px]">
                    <SelectItem value="" className="whitespace-nowrap">{t("subagentDefault")}</SelectItem>
                    {models.map((id) => (
                      <SelectItem key={id} value={id} className="whitespace-nowrap">{id}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field label={t("effortLabel")} hint={t("subagentEffortHint")}>
                <Select value={draft.effort ?? ""} onValueChange={(value) => setDraft({ ...draft, effort: value || undefined })}>
                  <SelectTrigger compact aria-label={t("effortLabel")} data-testid="subagent-effort"><SelectValue /></SelectTrigger>
                  <SelectContent className="right-auto w-max min-w-full max-w-[240px]">
                    <SelectItem value="" className="whitespace-nowrap">{t("effortNone")}</SelectItem>
                    {EFFORTS.filter((value) => value !== "").map((value) => (
                      <SelectItem key={value} value={value} className="whitespace-nowrap">{t(EFFORT_LABELS[value])}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            </div>
          ) : null}
        </div>

        <div className="space-y-3 border-t border-border pt-4">
          <Field label={t("subagentTools")} hint={t("subagentToolsHint")}>
            <div className="space-y-2.5">
              <div
                className="grid grid-cols-3 gap-1 rounded-lg border border-border bg-sidebar/50 p-0.5"
                role="radiogroup"
                aria-label={t("subagentTools")}
                data-testid="subagent-tools-mode"
              >
                {([
                  ["all", t("subagentToolsAll")],
                  ["readonly", t("subagentToolsReadonly")],
                  ["custom", t("subagentToolsCustom")],
                ] as const).map(([mode, label]) => (
                  <Button
                    key={mode}
                    type="button"
                    size="sm"
                    role="radio"
                    aria-checked={toolsMode === mode}
                    variant={toolsMode === mode ? "secondary" : "ghost"}
                    data-testid={`subagent-tools-mode-${mode}`}
                    onClick={() => switchToolsMode(mode)}
                    className={cn("h-7 px-2 text-caption", toolsMode === mode && "font-medium")}
                  >
                    {label}
                  </Button>
                ))}
              </div>
              {toolsMode === "custom" ? (
                <div className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-lg border border-border p-3 sm:grid-cols-3" data-testid="subagent-tools">
                  {BUILTIN_TOOLS.map((name) => (
                    <span key={name} className="flex items-center gap-1.5">
                      <Checkbox
                        checked={tools.includes(name)}
                        onCheckedChange={(on) => setTools(on ? [...tools, name] : tools.filter((entry) => entry !== name))}
                        label={name}
                      />
                      {RISKY_TOOLS.has(name) ? <span className="size-1.5 shrink-0 rounded-full bg-pen-pink" aria-hidden="true" /> : null}
                      {NETWORK_TOOLS.has(name) ? <span className="size-1.5 shrink-0 rounded-full bg-pen-blue" aria-hidden="true" /> : null}
                    </span>
                  ))}
                </div>
              ) : null}
              {toolsMode !== "all" ? <p className="text-caption text-tertiary" data-testid="subagent-tools-note">{t("subagentToolsNote")}</p> : null}
            </div>
          </Field>

          {toolsMode === "custom" ? (
            <Field label={t("subagentToolsOther")} hint={t("subagentToolsOtherHint")}>
              <Input
                value={othersText}
                onChange={(value) => {
                  setOthersText(value);
                  setTools([
                    ...tools.filter((name) => (BUILTIN_TOOLS as readonly string[]).includes(name)),
                    ...value.split(",").map((entry) => entry.trim()).filter(Boolean),
                  ]);
                }}
                data-testid="subagent-tools-other"
                aria-label={t("subagentToolsOther")}
              />
            </Field>
          ) : null}
        </div>

        <div className="space-y-3 border-t border-border pt-4">
          <Field label={t("subagentInstructions")} hint={t("subagentInstructionsHint")}>
            <Textarea
              value={draft.instructions ?? ""}
              onChange={(value) => setDraft({ ...draft, instructions: value })}
              rows={4}
              data-testid="subagent-instructions"
              aria-label={t("subagentInstructions")}
              className="min-h-24 text-body"
            />
          </Field>
          <div className="space-y-1">
            <Checkbox
              checked={draft.inheritInstructions !== false}
              onCheckedChange={(on) => setDraft({ ...draft, inheritInstructions: on })}
              label={t("subagentInheritInstructions")}
            />
            <p className="text-caption text-tertiary" data-testid="subagent-inherit-instructions-hint">{t("subagentInheritInstructionsHint")}</p>
          </div>
        </div>
      </div>

      <div className="shrink-0 space-y-2 border-t border-border bg-background px-5 py-3">
        {error ? <p className="text-caption text-pen-pink" data-testid="subagent-error">{error}</p> : null}
        <div className="flex items-center justify-between gap-2">
          <div>
            {onDelete ? (
              <ConfirmButton
                armed={armed}
                label={t("subagentRemove")}
                confirmLabel={t("subagentRemoveConfirm")}
                onArm={() => setArmed(true)}
                onConfirm={onDelete}
                onDisarm={() => setArmed(false)}
                testId="subagent-remove"
                confirmTestId="subagent-remove-confirm"
              />
            ) : null}
          </div>
          <div className="flex gap-2">
            <Button variant="ghost" size="sm" data-testid="subagent-cancel" onClick={onCancel}>{t("subagentCancel")}</Button>
            <ActionButton size="sm" data-testid="subagent-save" onAction={onSave}>{t("subagentSave")}</ActionButton>
          </div>
        </div>
      </div>
    </div>
  );
}
