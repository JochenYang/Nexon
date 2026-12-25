"use client";

/**
 * Sub-agents: what a delegated run uses. The model starts one itself through the bash tool when a
 * job deserves a fresh context, and reads its report when it is done, so there is nothing to switch
 * on here — only what such a run sends to.
 *
 * Two lists, as on the pages that manage MCP servers and skills. The built-in ones are always
 * there: the general one a delegation gets when it names none, and the read-only one for searches.
 * A built-in row changes only where it sends to and how hard it thinks, in place. The installed
 * ones are the person's own: New sits beside the heading, and a row opens where it stands.
 */

import { useEffect, useMemo, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { Alert, AlertAction, AlertContent, AlertIcon, AlertTitle } from "@/components/motion/alert";
import { Button } from "@/components/motion/button";
import { Checkbox } from "@/components/motion/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Textarea } from "@/components/motion/textarea";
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

/** What the model may call a sub-agent: a word it can type in a command line. */
const NAME_PATTERN = /^[a-zA-Z0-9-]{3,50}$/;
/** The tools a conversation can be offered; a sub-agent may be limited to a few of them. */
const BUILTIN_TOOLS = ["read", "grep", "find", "fetch", "websearch", "memory", "session_search", "edit", "write", "bash"] as const;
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
    out.push({
      name,
      description: text(record.description),
      ...(text(record.model) ? { model: text(record.model) } : {}),
      ...(text(record.provider) ? { provider: text(record.provider) } : {}),
      ...(text(record.effort) ? { effort: text(record.effort) } : {}),
      ...(tools.length ? { tools } : {}),
      ...(text(record.instructions) ? { instructions: text(record.instructions) } : {}),
      inheritInstructions: record.inherit_instructions !== false,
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
  /** The sub-agent being written; null while the list is only being read. */
  const [draft, setDraft] = useState<Profile | null>(null);
  /** The name the draft replaces; null when it is a new sub-agent. */
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState("");
  /** The form's removal is armed. */
  const [armed, setArmed] = useState(false);
  // Editing is its own page: opening it starts at the top of the settings scroller, and so
  // does the list back on return.
  const editingOpen = draft !== null;
  useEffect(() => {
    document.querySelector("[data-settings-scroll]")?.scrollTo({ top: 0 });
  }, [editingOpen]);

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
    // still open instead of after the list has closed.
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

  const editor = (key: string) => (
    <ProfileForm
      key={key}
      draft={draft as Profile}
      setDraft={setDraft}
      providers={offered}
      modelsOf={modelsOf}
      error={error}
      armed={armed}
      setArmed={setArmed}
      onSave={save}
      onCancel={close}
      onDelete={editing === null ? undefined : () => remove(editing)}
      t={t}
    />
  );

  /** The built-in's name and line in the page's language; the service's own words when it is new. */
  const builtinLabel = (builtin: Builtin) => (builtin.name === "general-purpose" ? t("subagentBuiltinGeneral")
    : builtin.name === "explore" ? t("subagentBuiltinExplore")
      : builtin.name);
  const builtinHint = (builtin: Builtin) => (builtin.name === "general-purpose" ? t("subagentBuiltinGeneralHint")
    : builtin.name === "explore" ? t("subagentBuiltinExploreHint")
      : builtin.description);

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
      {draft !== null ? (
        <div className="flex flex-col gap-4" data-testid="subagent-editor-page">
          <div className="flex items-center gap-3">
            <Button variant="ghost" size="sm" data-testid="subagent-back" onClick={close}>
              <ArrowLeft className="size-icon-s" aria-hidden="true" />
              {t("subagentBack")}
            </Button>
            <span className="font-mono text-body text-foreground">{editing ?? t("subagentAdd")}</span>
          </div>
          <Card>{editor(editing ?? "new")}</Card>
        </div>
      ) : (
      <>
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
        {profiles.length === 0 ? <Empty>{t("subagentNamedEmpty")}</Empty> : null}
        {profiles.map((profile) => (
            <Row
              key={profile.name}
              label={<span className="font-mono">{profile.name}</span>}
              hint={profile.description}
            >
              <div className="flex items-center gap-2">
                <Chip testId={`subagent-model-${profile.name}`}>
                  {profile.provider ? providerName(profile.provider) : t("subagentDefault")}
                  {" · "}
                  {profile.model || t("subagentDefault")}
                </Chip>
                {profile.effort ? <Chip>{profile.effort}</Chip> : null}
                <Chip testId={`subagent-tools-${profile.name}`}>
                  {profile.tools?.length ? t("toolsCount", { count: profile.tools.length }) : t("subagentToolsAll")}
                </Chip>
                <Button variant="ghost" size="sm" data-testid={`subagent-edit-${profile.name}`} onClick={() => openEdit(profile)}>{t("subagentEdit")}</Button>
              </div>
            </Row>
        ))}
      </Card>

      {problems.length ? (
        <Card title={t("cardSubagentProblems")}>
          {problems.map((problem) => (
            <Row key={problem.file} label={<span className="font-mono">{problem.file}</span>} hint={problem.problem} />
          ))}
          <p className="px-4 py-3 text-caption text-tertiary" data-testid="subagent-problems-note">{t("subagentProblemsHint")}</p>
        </Card>
      ) : null}

      <Card title={t("cardSubagentBuiltIn")}>
        {builtins.map((builtin) => {
          const isDefault = builtin.name === DEFAULT_BUILTIN;
          const providerId = isDefault ? String(settings.worker_provider ?? "") : (overrides[builtin.name]?.provider ?? "");
          const model = isDefault ? String(settings.worker_model ?? "") : (overrides[builtin.name]?.model ?? "");
          const effort = isDefault ? String(settings.worker_effort ?? "") : (overrides[builtin.name]?.effort ?? "");
          const suffix = isDefault ? "" : `-${builtin.name}`;
          return (
            <Row key={builtin.name} label={<span className="font-mono">{builtinLabel(builtin)}</span>} hint={builtinHint(builtin)}>
              <div className="flex items-center gap-2">
                <Select value={providerId} onValueChange={(value) => setOverride(builtin.name, {
                  provider: value,
                  // A model the new provider does not list would be sent to it and fail: the choice
                  // goes back to the default rather than staying behind.
                  ...(model !== "" && !modelsOf(value).includes(model) ? { model: "" } : {}),
                })}>
                  <SelectTrigger compact className="w-36" aria-label={t("subagentProvider")} data-testid={`subagent-provider${suffix}`}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="">{isDefault ? t("subagentInherit") : t("subagentDefault")}</SelectItem>
                    {withStored(providerId).map((row) => (
                      <SelectItem key={row.id} value={row.id}>{row.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select value={model} onValueChange={(value) => setOverride(builtin.name, { model: value })}>
                  <SelectTrigger compact className="w-52" aria-label={t("subagentModel")} data-testid={`subagent-model${suffix}`}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="">{isDefault ? t("subagentInherit") : t("subagentDefault")}</SelectItem>
                    {withStoredModel(model, modelsOf(providerId)).map((id) => (
                      <SelectItem key={id} value={id}>{id}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select value={effort} onValueChange={(value) => setOverride(builtin.name, { effort: value })}>
                  <SelectTrigger compact className="w-36" aria-label={t("effortLabel")} data-testid={`subagent-effort${suffix}`}><SelectValue /></SelectTrigger>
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
        <p className="px-4 py-3 text-caption text-tertiary" data-testid="subagent-note">{t("subagentNote")}</p>
      </Card>
      </>
      )}
    </>
  );
}

/** A label on a row: the model a sub-agent runs on, its effort, its tools. */
function Chip({ children, testId }: { children: React.ReactNode; testId?: string }) {
  return (
    <span
      className="max-w-56 truncate rounded-md bg-muted px-1.5 py-0.5 text-caption text-tertiary ring-1 ring-border"
      data-testid={testId}
    >
      {children}
    </span>
  );
}

/**
 * One installed sub-agent, written on its own page (the list gives way to the form, with a back
 * control at its head): a long form in a row would stretch the list page and lose the reading
 * place. Every control writes into the draft; nothing is saved until Save, and the service
 * checks the list again.
 */
function ProfileForm({ draft, setDraft, providers, modelsOf, error, armed, setArmed, onSave, onCancel, onDelete, t }: {
  draft: Profile;
  setDraft: (next: Profile) => void;
  providers: ProviderRow[];
  modelsOf: (providerId: string) => string[];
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
  /** No `tools` means every tool; a list means only these. */
  const custom = draft.tools !== undefined;
  const tools = draft.tools ?? [];
  /** Names that are not one of the built-in tools: what an MCP server offers. */
  const others = tools.filter((name) => !(BUILTIN_TOOLS as readonly string[]).includes(name));
  /**
   * What the box holds while it is being typed. The parsed list alone cannot be the box's value: it
   * drops the comma on the keystroke that typed it, so a second name could never be typed.
   */
  const [othersText, setOthersText] = useState(() => others.join(", "));
  const setTools = (next: string[]) => setDraft({ ...draft, tools: next });

  return (
    <div className="space-y-3 px-4 py-3" data-testid="subagent-editor">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t("subagentName")} hint={t("subagentNameHint")}>
          <Input
            value={draft.name}
            onChange={(value) => setDraft({ ...draft, name: value })}
            data-testid="subagent-name"
            aria-label={t("subagentName")}
          />
        </Field>
        <Field label={t("subagentDescription")} hint={t("subagentDescriptionHint")}>
          <Input
            value={draft.description}
            onChange={(value) => setDraft({ ...draft, description: value })}
            data-testid="subagent-description"
            aria-label={t("subagentDescription")}
          />
        </Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label={t("subagentProvider")} hint={t("subagentProviderNamedHint")}>
          <Select value={providerId} onValueChange={(value) => {
            // A model the new provider does not list would be sent to it and fail: the choice goes
            // back to the default rather than staying behind.
            const keep = model !== "" && modelsOf(value).includes(model);
            setDraft({ ...draft, provider: value || undefined, ...(keep ? {} : { model: undefined }) });
          }}>
            <SelectTrigger compact aria-label={t("subagentProvider")} data-testid="subagent-named-provider"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="">{t("subagentDefault")}</SelectItem>
              {providerRows.map((row) => (
                <SelectItem key={row.id} value={row.id}>{row.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field label={t("subagentModel")} hint={t("subagentModelNamedHint")}>
          <Select value={model} onValueChange={(value) => setDraft({ ...draft, model: value || undefined })}>
            <SelectTrigger compact aria-label={t("subagentModel")} data-testid="subagent-named-model"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="">{t("subagentDefault")}</SelectItem>
              {models.map((id) => (
                <SelectItem key={id} value={id}>{id}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field label={t("effortLabel")} hint={t("subagentEffortHint")}>
          <Select value={draft.effort ?? ""} onValueChange={(value) => setDraft({ ...draft, effort: value || undefined })}>
            <SelectTrigger compact aria-label={t("effortLabel")} data-testid="subagent-effort"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="">{t("effortNone")}</SelectItem>
              {EFFORTS.filter((value) => value !== "").map((value) => (
                <SelectItem key={value} value={value}>{t(EFFORT_LABELS[value])}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      </div>
      <Field label={t("subagentTools")} hint={t("subagentToolsHint")}>
        <div className="space-y-2">
          {/* The width sits on the root: the panel spans the root, not the trigger. */}
          <Select
            className="w-48"
            value={custom ? "custom" : "all"}
            onValueChange={(value) => {
              // Choosing the tools starts from every one of them, so a limit is a matter of taking
              // away rather than of ticking eleven boxes.
              if (value === "all") setDraft({ ...draft, tools: undefined });
              else setTools(tools.length ? tools : [...BUILTIN_TOOLS]);
            }}
          >
            <SelectTrigger compact aria-label={t("subagentTools")} data-testid="subagent-tools-mode"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("subagentToolsAll")}</SelectItem>
              <SelectItem value="custom">{t("subagentToolsCustom")}</SelectItem>
            </SelectContent>
          </Select>
          {custom ? (
            <div className="grid gap-x-4 gap-y-2 rounded-lg border border-border p-3 sm:grid-cols-3" data-testid="subagent-tools">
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
          {custom ? <p className="text-caption text-tertiary" data-testid="subagent-tools-note">{t("subagentToolsNote")}</p> : null}
        </div>
      </Field>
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
      <Field label={t("subagentInstructions")} hint={t("subagentInstructionsHint")}>
        <Textarea
          value={draft.instructions ?? ""}
          onChange={(value) => setDraft({ ...draft, instructions: value })}
          data-testid="subagent-instructions"
          aria-label={t("subagentInstructions")}
          className="text-body"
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
  );
}
