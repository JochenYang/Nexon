"use client";

/**
 * The providers page as two panes: the profiles on the left, and on the right either the catalogue
 * of built-in presets to add from or the settings of the profile that is selected.
 *
 * The view holds no data of its own: the page owns the service calls and passes rows, presets and
 * callbacks in, so every change here is a request the page can refuse or report. A profile's key is
 * the one thing that is never shown: the input is empty until something is typed into it, and the
 * service says only whether one exists.
 */

import { useEffect, useRef, useState } from "react";
import { Activity, ChevronRight, Eye, EyeOff, Loader2, MoreHorizontal, Pencil, Plus, Search, Trash2 } from "lucide-react";
import { Button } from "@/components/motion/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/motion/dropdown-menu";
import { Input } from "@/components/motion/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Switch } from "@/components/motion/switch";
import { TooltipButton } from "@/components/tooltip-button";
import { cn } from "@/lib/utils";
import type { KeyDescription, ModelProbe, ProviderProtocol } from "../api";
import { ProviderLogo } from "./provider-logo";
import { Field } from "./shared";
import { useSettingsStrings } from "./use-settings-strings";

/** The API formats a profile can speak, with the path each one posts to. */
const PROTOCOLS: Array<{ value: ProviderProtocol; label: string; path: string }> = [
  { value: "anthropic", label: "Anthropic Messages", path: "/v1/messages" },
  { value: "openai-chat", label: "Chat Completions", path: "/chat/completions" },
  { value: "openai-responses", label: "Responses", path: "/responses" },
];

/** A list row: a button that reads as a row of the list it is in, with the library's press and focus. */
const ROW = "h-auto w-full justify-start rounded-md px-2 py-2 text-left font-normal";

/** One model of a profile, as the page shows it. */
export interface ProviderModelView {
  id: string;
  /** Context window in tokens; shown as a badge and used by the composer's meter. */
  contextWindow?: number;
  /** Whether the model takes images. */
  vision?: boolean;
  /** A model that is off stays listed but is not offered to a session. */
  enabled?: boolean;
}

/** What testing a model came to: it is still being asked, or it answered or refused. */
type ModelTest = { running: true } | { running: false; ok: boolean; text: string };

/** A built-in preset: what a new profile starts from. */
export interface ProviderPresetView {
  id: string;
  name: string;
  /** Lower-cased names a search may match: the catalogue's Chinese and English names and the id. */
  keywords: string;
  protocol: ProviderProtocol;
  apiBase: string;
  /** Where a key is requested; the "Get an API key" link. */
  keyUrl?: string;
  /** Which of the provider's marks to show; absent for a preset that has none. */
  logoKey?: string;
  /** The models the provider lists, so a profile made from the preset starts with them. */
  models?: string[];
}

/** One profile, as the page shows it. */
export interface ProviderViewRow {
  id: string;
  name: string;
  protocol: ProviderProtocol;
  apiBase: string;
  key: KeyDescription;
  models: ProviderModelView[];
  /** The model a conversation starts with while this profile is the default; unset means the first listed. */
  defaultModel?: string;
  pinned?: boolean;
  enabled?: boolean;
  /** Where a key for this profile is requested, when a preset says so. */
  keyUrl?: string;
  /** The mark of the preset this profile was made from, when one matches. */
  logoKey?: string;
}

/** What a profile's fields may change to; the page turns this into a draft. */
export interface ProviderChanges {
  apiBase?: string;
  protocol?: ProviderProtocol;
  models?: ProviderModelView[];
  enabled?: boolean;
  pinned?: boolean;
  /** A model id, or `null` to follow the list's order again. */
  defaultModel?: string | null;
}

export interface ProviderViewProps {
  providers: ProviderViewRow[];
  /** The built-in presets to add from, in the catalogue's order. */
  presets: ProviderPresetView[];
  /** The profile whose settings show on the right; `null` shows the catalogue. */
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onCreateFromPreset: (preset: ProviderPresetView) => void;
  onCreateCustom: (draft: { name: string; protocol: ProviderProtocol; apiBase: string; key: string }) => void;
  onChange: (id: string, changes: ProviderChanges) => void;
  /** May answer with a promise: a key typed and left is still being written when a button is clicked. */
  onSetKey: (id: string, key: string) => void | Promise<void>;
  onClearKey: (id: string) => void;
  onProbe: (id: string) => void;
  /** Asks one of the profile's models a shortest question and says what came back. */
  onTestModel: (id: string, model: string) => Promise<ModelProbe>;
  onFetchModels: (id: string) => void;
  onMakeDefault: (id: string) => void;
  onDelete: (id: string, withKey: boolean) => void;
  /** The profile new conversations reach first. */
  defaultId?: string;
  /** What the last action on a profile said, by profile id. */
  notes: Record<string, string>;
  /** A failure that is not about one profile. */
  error?: string;
  /** The service's own words when the profiles file cannot be read. */
  broken?: string;
}

function keyWord(key: KeyDescription, t: (key: string) => string): string {
  if (!key.configured) return t("providersKeyMissing");
  if (key.source === "env") return t("providersKeyEnv");
  return key.masked ? `${t("providersKeySet")} · ${key.masked}` : t("providersKeySet");
}

export function ProviderView({
  providers,
  presets,
  selectedId,
  onSelect,
  onCreateFromPreset,
  onCreateCustom,
  onChange,
  onSetKey,
  onClearKey,
  onProbe,
  onTestModel,
  onFetchModels,
  onMakeDefault,
  onDelete,
  defaultId,
  notes,
  error,
  broken,
}: ProviderViewProps) {
  const { t } = useSettingsStrings();
  const selected = providers.find((row) => row.id === selectedId) ?? null;
  const [creating, setCreating] = useState(false);

  return (
    <div className="grid overflow-hidden rounded-lg border border-border md:grid-cols-[220px_minmax(0,1fr)]">
      <aside className="border-b border-border md:border-b-0 md:border-r">
        <ul className="p-2">
          {providers.map((row) => (
            <li key={row.id}>
              <Button
                variant="ghost"
                data-testid={`provider-row-${row.id}`}
                aria-current={row.id === selectedId ? "true" : undefined}
                onClick={() => { setCreating(false); onSelect(row.id); }}
                className={cn(
                  ROW,
                  "gap-2 text-foreground",
                  row.id === selectedId && !creating && "bg-muted",
                )}
              >
                <ProviderLogo logoKey={row.logoKey} />
                <span className="min-w-0 flex-1 truncate text-body">{row.name}</span>
                {row.id === defaultId ? (
                  <span className="shrink-0 text-caption text-tertiary">{t("providersDefaultTag")}</span>
                ) : null}
                <span
                  aria-hidden="true"
                  className={cn("size-1.5 shrink-0 rounded-full", row.key.configured ? "bg-pen-green" : "bg-pen-orange")}
                />
                <span className="sr-only" data-testid="provider-key-state">{keyWord(row.key, t)}</span>
              </Button>
            </li>
          ))}
          <li>
            <Button
              variant="ghost"
              data-testid="provider-add"
              aria-current={!selected && !creating ? "true" : undefined}
              onClick={() => { setCreating(false); onSelect(null); }}
              className={cn(ROW, "gap-2 text-foreground", !selected && !creating && "bg-muted")}
            >
              <span className="grid size-7 shrink-0 place-items-center rounded-md border border-border text-tertiary">
                <Plus className="size-icon-s" aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1 truncate text-body">{t("providersAdd")}</span>
            </Button>
          </li>
        </ul>
      </aside>

      <section className="min-w-0 p-4">
        {broken ? (
          <p data-testid="providers-broken" className="pb-3 text-caption text-pen-pink">{broken}</p>
        ) : null}
        {creating ? (
          <CustomProviderForm
            onCancel={() => setCreating(false)}
            onCreate={(draft) => { setCreating(false); onCreateCustom(draft); }}
          />
        ) : selected ? (
          <ProviderDetail
            row={selected}
            note={notes[selected.id] ?? ""}
            isDefault={selected.id === defaultId}
            onChange={(changes) => onChange(selected.id, changes)}
            onSetKey={(key) => onSetKey(selected.id, key)}
            onClearKey={() => onClearKey(selected.id)}
            onProbe={() => onProbe(selected.id)}
            onTestModel={(model) => onTestModel(selected.id, model)}
            onFetchModels={() => onFetchModels(selected.id)}
            onMakeDefault={() => onMakeDefault(selected.id)}
            onDelete={(withKey) => onDelete(selected.id, withKey)}
          />
        ) : (
          <ProviderCatalog presets={presets} onPick={onCreateFromPreset} onCustom={() => setCreating(true)} />
        )}
        {error && error !== broken ? (
          <p data-testid="provider-error" className="pt-3 text-caption text-pen-pink">{error}</p>
        ) : null}
      </section>
    </div>
  );
}

/**
 * The presets to add from, as one list behind a search: Nexon has no providers of its own, so
 * nothing in the catalogue ranks above the rest. The custom profile is the first card.
 */
function ProviderCatalog({ presets, onPick, onCustom }: {
  presets: ProviderPresetView[];
  onPick: (preset: ProviderPresetView) => void;
  onCustom: () => void;
}) {
  const { t } = useSettingsStrings();
  const [needle, setNeedle] = useState("");
  const query = needle.trim().toLowerCase();
  const shown = query ? presets.filter((preset) => preset.keywords.includes(query)) : presets;
  const card = "h-auto w-full justify-start gap-3 rounded-lg px-3 py-3 text-left font-normal";
  return (
    <div className="space-y-3">
      <h3 className="text-subtitle font-medium text-foreground">{t("providersAdd")}</h3>
      <Input
        data-testid="provider-search"
        value={needle}
        onChange={setNeedle}
        placeholder={t("providersSearch")}
        aria-label={t("providersSearch")}
        leftIcon={<Search className="size-icon-s" />}
        classNames={{ field: "h-8" }}
      />
      <div className="grid gap-2 sm:grid-cols-2">
        <Button variant="outline" data-testid="provider-preset-custom" onClick={onCustom} className={card}>
          <span className="grid size-8 shrink-0 place-items-center rounded-md border border-border text-tertiary">
            <Plus className="size-icon-s" aria-hidden="true" />
          </span>
          <span className="min-w-0 flex-1 truncate text-body">{t("providersPresetCustom")}</span>
          <ChevronRight className="size-icon-s shrink-0 text-tertiary" aria-hidden="true" />
        </Button>
        {shown.map((preset) => (
          <Button
            key={preset.id}
            variant="outline"
            data-testid={`provider-preset-${preset.id}`}
            onClick={() => onPick(preset)}
            className={card}
          >
            <ProviderLogo logoKey={preset.logoKey} />
            <span className="min-w-0 flex-1 truncate text-body">{preset.name}</span>
            <ChevronRight className="size-icon-s shrink-0 text-tertiary" aria-hidden="true" />
          </Button>
        ))}
      </div>
      {presets.length > 0 && shown.length === 0 ? (
        <p data-testid="provider-no-matches" className="text-caption text-tertiary">{t("providersNoMatches")}</p>
      ) : null}
    </div>
  );
}

/** A profile with nothing preset behind it: the person names it and says where it is. */
function CustomProviderForm({ onCreate, onCancel }: {
  onCreate: (draft: { name: string; protocol: ProviderProtocol; apiBase: string; key: string }) => void;
  onCancel: () => void;
}) {
  const { t } = useSettingsStrings();
  const [name, setName] = useState("");
  const [protocol, setProtocol] = useState<ProviderProtocol>("openai-chat");
  const [apiBase, setApiBase] = useState("");
  const [key, setKey] = useState("");
  const ready = name.trim() !== "" && apiBase.trim() !== "";
  return (
    <div className="space-y-3">
      <h3 className="text-subtitle font-medium text-foreground">{t("providersPresetCustom")}</h3>
      <Field label={t("providersName")}>
        <Input data-testid="provider-name" value={name} onChange={setName} />
      </Field>
      <Field label={t("providersBaseUrl")}>
        <Input data-testid="provider-endpoint" value={apiBase} onChange={setApiBase} placeholder="https://api.example.com/v1" />
      </Field>
      <Field label={t("providersProtocol")}>
        <Select value={protocol} onValueChange={(value) => setProtocol(value as ProviderProtocol)}>
          <SelectTrigger className="w-full" aria-label={t("providersProtocol")}><SelectValue /></SelectTrigger>
          <SelectContent>
            {PROTOCOLS.map((row) => (
              <SelectItem key={row.value} value={row.value}>
                {row.label} <span className="text-tertiary">({row.path})</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      <Field label={t("providersKey")}>
        <Input type="password" data-testid="provider-new-key" value={key} onChange={setKey} />
      </Field>
      <p className="text-caption text-tertiary">{t("providersKeyHint")}</p>
      <div className="flex gap-2">
        <Button size="sm" data-testid="provider-save" disabled={!ready}
          onClick={() => onCreate({ name: name.trim(), protocol, apiBase: apiBase.trim(), key: key.trim() })}>
          {t("providersSave")}
        </Button>
        <Button variant="ghost" size="sm" onClick={onCancel}>{t("providersCancel")}</Button>
      </div>
    </div>
  );
}

/** The value of the default-model row that means "no default: follow the list's order". */
const FIRST_LISTED = "first-listed";

/**
 * One profile: the model a conversation starts with, where the provider is, which format it speaks,
 * its key, and the models it offers.
 */
function ProviderDetail({
  row,
  note,
  isDefault,
  onChange,
  onSetKey,
  onClearKey,
  onProbe,
  onTestModel,
  onFetchModels,
  onMakeDefault,
  onDelete,
}: {
  row: ProviderViewRow;
  note: string;
  isDefault: boolean;
  onChange: (changes: ProviderChanges) => void;
  onSetKey: (key: string) => void;
  onClearKey: () => void;
  onProbe: () => void;
  onTestModel: (model: string) => Promise<ModelProbe>;
  onFetchModels: () => void;
  onMakeDefault: () => void;
  onDelete: (withKey: boolean) => void;
}) {
  const { t } = useSettingsStrings();
  const [apiBase, setApiBase] = useState(row.apiBase);
  const [keyText, setKeyText] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [askDelete, setAskDelete] = useState(false);
  /** What the last test of each model said, by model id; another profile clears it. */
  const [tests, setTests] = useState<Record<string, ModelTest>>({});
  /** The key write that may still be in flight when a button is pressed. */
  const keySave = useRef<Promise<unknown>>(Promise.resolve());
  /** Which profile is on screen now, for an answer that comes back after another was selected. */
  const profileRef = useRef(row.id);
  profileRef.current = row.id;

  // Another profile was selected: the fields follow it.
  useEffect(() => {
    setApiBase(row.apiBase);
    setKeyText("");
    setShowKey(false);
    setEditing(null);
    setAskDelete(false);
    setTests({});
  }, [row.id, row.apiBase]);

  const commitKey = () => {
    if (!keyText.trim()) return;
    keySave.current = Promise.resolve(onSetKey(keyText.trim())).catch(() => undefined);
    setKeyText("");
  };
  /** A probe or a model list must not run against the key that is still being written. */
  const afterKey = (work: () => void) => () => { void keySave.current.then(work); };
  /** One shortest question to one model; the answer stays under its row until the next test. */
  const testModel = (model: string) => () => {
    const profile = row.id;
    void keySave.current.then(async () => {
      setTests((current) => ({ ...current, [model]: { running: true } }));
      let result: ModelTest;
      try {
        const answer = await onTestModel(model);
        result = {
          running: false,
          ok: answer.ok,
          text: answer.ok
            ? t("providersTestModelOk", { ms: answer.ms, reply: answer.reply ?? "" })
            : t("providersTestModelFail", { error: answer.error ?? "" }),
        };
      } catch (failure) {
        result = { running: false, ok: false, text: failure instanceof Error ? failure.message : String(failure) };
      }
      // Another profile was selected while this one was being asked: its rows show its own tests.
      if (profileRef.current !== profile) return;
      setTests((current) => ({ ...current, [model]: result }));
    });
  };
  const models = row.models ?? [];
  const defaultModel = row.defaultModel ?? "";
  const offered = models.filter((model) => model.enabled !== false);
  // A default that has been switched off stays listed, so the row can still show what is set.
  const choices = defaultModel && !offered.some((model) => model.id === defaultModel)
    ? [...offered, { id: defaultModel, enabled: false }]
    : offered;
  const saveModel = (model: ProviderModelView, previous?: string) => {
    const next = previous
      ? models.map((item) => (item.id === previous ? model : item))
      : [...models, model];
    onChange({ models: next });
    setEditing(null);
  };

  return (
    <div className="space-y-4">
      <header className="flex items-center gap-3">
        <ProviderLogo logoKey={row.logoKey} />
        <h3 className="min-w-0 flex-1 truncate text-subtitle font-medium text-foreground">{row.name}</h3>
        <Switch
          checked={row.enabled !== false}
          onCheckedChange={(enabled) => onChange({ enabled })}
          ariaLabel={t("providersEnabled")}
        />
        <DropdownMenu>
          <DropdownMenuTrigger>
            <TooltipButton label={t("providersMore")} variant="ghost" size="icon" data-testid="provider-menu">
              <MoreHorizontal className="size-icon-s" aria-hidden="true" />
            </TooltipButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuItem data-testid="provider-menu-pin" onSelect={() => onChange({ pinned: !row.pinned })}>
              {row.pinned ? t("providersUnpin") : t("providersPin")}
            </DropdownMenuItem>
            <DropdownMenuItem data-testid="provider-menu-default" disabled={isDefault} onSelect={onMakeDefault}>
              {t("providersMakeDefault")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              data-testid="provider-menu-clear-key"
              disabled={!row.key.configured || row.key.source === "env"}
              onSelect={onClearKey}
            >
              {t("providersClearKey")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem data-testid="provider-menu-delete" tone="destructive" onSelect={() => setAskDelete(true)}>
              {t("providersDelete")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      {askDelete ? (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-border px-3 py-2" data-testid="provider-delete-ask">
          <span className="text-caption text-muted-foreground">{t("providersDeleteAsk")}</span>
          <Button variant="ghost" size="sm" onClick={() => setAskDelete(false)}>{t("providersCancel")}</Button>
          <Button variant="secondary" size="sm" data-testid="provider-delete-keep" onClick={() => { setAskDelete(false); onDelete(false); }}>
            {t("providersDelete")}
          </Button>
          <Button variant="outline" size="sm" data-testid="provider-delete-with-key" className="text-destructive"
            onClick={() => { setAskDelete(false); onDelete(true); }}>
            {t("providersDeleteWithKey")}
          </Button>
        </div>
      ) : null}

      <Field label={t("providersDefaultModel")} hint={t("providersDefaultModelHint")}>
        <Select
          value={defaultModel || FIRST_LISTED}
          onValueChange={(value) => onChange({ defaultModel: value === FIRST_LISTED ? null : value })}
          disabled={offered.length === 0}
        >
          <SelectTrigger className="w-full" data-testid="provider-default-model" aria-label={t("providersDefaultModel")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={FIRST_LISTED}>
              {offered.length > 0 ? t("providersDefaultModelAuto") : t("providersModelsEmpty")}
            </SelectItem>
            {choices.map((model) => (
              <SelectItem key={model.id} value={model.id} disabled={model.enabled === false}>{model.id}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>

      <Field label={t("providersBaseUrl")}>
        <Input
          data-testid="provider-base-url"
          value={apiBase}
          onChange={setApiBase}
          onBlur={() => { if (apiBase.trim() && apiBase.trim() !== row.apiBase) onChange({ apiBase: apiBase.trim() }); }}
        />
      </Field>

      <Field label={t("providersProtocol")}>
        <Select value={row.protocol} onValueChange={(value) => onChange({ protocol: value as ProviderProtocol })}>
          <SelectTrigger className="w-full" aria-label={t("providersProtocol")}><SelectValue /></SelectTrigger>
          <SelectContent>
            {PROTOCOLS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label} <span className="text-tertiary">({option.path})</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>

      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-caption text-muted-foreground">{t("providersKey")}</span>
          {row.keyUrl ? (
            <a href={row.keyUrl} target="_blank" rel="noreferrer"
              className="text-caption text-tertiary underline-offset-2 hover:text-foreground hover:underline">
              {t("providersGetKey")}
            </a>
          ) : null}
        </div>
        <Input
          type={showKey ? "text" : "password"}
          data-testid="provider-key-input"
          value={keyText}
          onChange={setKeyText}
          aria-label={t("providersKey")}
          placeholder={keyWord(row.key, t)}
          onBlur={commitKey}
          onKeyDown={(event) => { if (event.key === "Enter") commitKey(); }}
          rightIcon={
            <TooltipButton
              label={showKey ? t("providersHideKey") : t("providersShowKey")}
              variant="ghost"
              size="icon"
              className="size-6 text-tertiary"
              onClick={() => setShowKey((shown) => !shown)}
            >
              {showKey ? <EyeOff className="size-icon-s" /> : <Eye className="size-icon-s" />}
            </TooltipButton>
          }
        />
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-caption text-muted-foreground">{t("providersModelsTitle")}</h4>
          <div className="flex items-center gap-1">
            {models.length > 1 ? (
              <>
                <Button variant="ghost" size="sm" data-testid="provider-select-all"
                  onClick={() => onChange({ models: models.map((item) => ({ ...item, enabled: true })) })}>
                  {t("providersSelectAll")}
                </Button>
                <Button variant="ghost" size="sm" data-testid="provider-deselect-all"
                  onClick={() => onChange({ models: models.map((item) => ({ ...item, enabled: false })) })}>
                  {t("providersDeselectAll")}
                </Button>
              </>
            ) : null}
            <Button variant="ghost" size="sm" data-testid="provider-fetch-models" onClick={afterKey(onFetchModels)}>
              {t("providersModels")}
            </Button>
            <Button variant="secondary" size="sm" data-testid="provider-add-model" onClick={() => setEditing("new")}>
              <Plus className="size-icon-s" aria-hidden="true" /> {t("providersAddModel")}
            </Button>
          </div>
        </div>
        {editing === "new" ? <ModelForm onCancel={() => setEditing(null)} onSave={(model) => saveModel(model)} /> : null}
        {models.length === 0 && editing !== "new" ? (
          <p className="text-caption text-tertiary">{t("providersModelsEmpty")}</p>
        ) : null}
        <ul className="divide-y divide-border rounded-md border border-border" data-testid="provider-model-list">
          {models.map((model) => {
            const test = tests[model.id];
            return (
              <li key={model.id} className="px-3 py-2">
                {editing === model.id ? (
                  <ModelForm initial={model} onCancel={() => setEditing(null)} onSave={(next) => saveModel(next, model.id)} />
                ) : (
                  <>
                    <div className="flex items-center gap-2" data-testid="provider-model-row">
                      <span className="min-w-0 flex-1 truncate font-mono text-caption text-foreground">{model.id}</span>
                      {/* The badges take a fixed width, so a row's controls sit where every other row's do. */}
                      <span className="flex w-44 shrink-0 items-center gap-1 overflow-hidden">
                        {model.id === defaultModel ? (
                          <span data-testid="provider-model-default-tag" className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-caption text-tertiary">
                            {t("providersDefaultTag")}
                          </span>
                        ) : null}
                        {model.contextWindow ? (
                          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-caption text-tertiary">
                            {compactTokens(model.contextWindow)}
                          </span>
                        ) : null}
                        {model.vision ? (
                          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-caption text-tertiary">{t("providersModelVision")}</span>
                        ) : null}
                      </span>
                      <span className="ml-auto flex shrink-0 items-center justify-end gap-1">
                        <TooltipButton label={test?.running ? t("providersTesting") : t("providersTestModel")} variant="ghost" size="icon"
                          className="text-muted-foreground" data-testid="provider-test-model" onClick={testModel(model.id)}>
                          {test?.running
                            ? <Loader2 className="size-icon-s animate-spin" aria-hidden="true" />
                            : <Activity className="size-icon-s" aria-hidden="true" />}
                        </TooltipButton>
                        <TooltipButton label={t("providersEditModel")} variant="ghost" size="icon" className="text-muted-foreground"
                          onClick={() => setEditing(model.id)}>
                          <Pencil className="size-icon-s" aria-hidden="true" />
                        </TooltipButton>
                        <TooltipButton label={t("providersRemoveModel")} variant="ghost" size="icon" className="text-muted-foreground"
                          onClick={() => onChange({
                            models: models.filter((item) => item.id !== model.id),
                            // A default that was removed must not linger as a choice nobody can pick.
                            ...(model.id === defaultModel ? { defaultModel: null } : {}),
                          })}>
                          <Trash2 className="size-icon-s" aria-hidden="true" />
                        </TooltipButton>
                        <Switch
                          checked={model.enabled !== false}
                          onCheckedChange={(enabled) => onChange({
                            models: models.map((item) => (item.id === model.id ? { ...item, enabled } : item)),
                          })}
                          ariaLabel={t("providersModelEnabled", { model: model.id })}
                        />
                      </span>
                    </div>
                    {test && !test.running ? (
                      <p data-testid="provider-model-test-result" data-state={test.ok ? "ok" : "failed"}
                        className={cn("mt-1 break-words text-caption", test.ok ? "text-tertiary" : "text-pen-pink")}>
                        {test.text}
                      </p>
                    ) : null}
                  </>
                )}
              </li>
            );
          })}
        </ul>
      </div>

      <footer className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" data-testid="provider-test" onClick={afterKey(onProbe)}>{t("providersProbe")}</Button>
        {note ? <span data-testid="provider-note" className="text-caption text-tertiary">{note}</span> : null}
      </footer>
    </div>
  );
}

/** One model, added or edited in place. */
function ModelForm({ initial, onSave, onCancel }: {
  initial?: ProviderModelView;
  onSave: (model: ProviderModelView) => void;
  onCancel: () => void;
}) {
  const { t } = useSettingsStrings();
  const [id, setId] = useState(initial?.id ?? "");
  const [context, setContext] = useState(initial?.contextWindow ? String(initial.contextWindow) : "");
  const [vision, setVision] = useState(initial?.vision ?? false);
  const tokens = Number(context.replace(/[^\d]/g, ""));
  return (
    <div className="flex flex-wrap items-end gap-2">
      <Field label={t("providersModelId")}>
        <Input data-testid="provider-model-id" value={id} onChange={setId} className="w-48" />
      </Field>
      <Field label={t("providersModelContext")}>
        <Input data-testid="provider-model-context" value={context} onChange={setContext} inputMode="numeric" className="w-28" />
      </Field>
      <span className="flex items-center gap-2 pb-2">
        <Switch checked={vision} onCheckedChange={setVision} ariaLabel={t("providersModelVision")} />
        <span className="text-caption text-muted-foreground">{t("providersModelVision")}</span>
      </span>
      <Button size="sm" data-testid="provider-model-save" disabled={!id.trim()}
        onClick={() => onSave({
          id: id.trim(),
          contextWindow: Number.isFinite(tokens) && tokens > 0 ? tokens : undefined,
          vision,
          enabled: initial?.enabled ?? true,
        })}>
        {t("providersSave")}
      </Button>
      <Button variant="ghost" size="sm" onClick={onCancel}>{t("providersCancel")}</Button>
    </div>
  );
}

/** 128000 reads as "128K" on a model row. */
function compactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${Math.round(tokens / 1_000_000)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}
