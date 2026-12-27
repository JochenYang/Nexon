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

import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { motion, useReducedMotion } from "motion/react";
import {
  Activity,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  GripVertical,
  Loader2,
  LogIn,
  LogOut,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  Star,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/motion/button";
import { Checkbox } from "@/components/motion/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/motion/dropdown-menu";
import { CenterMorphModal, CenterMorphModalContent } from "@/components/motion/center-morph-modal";
import { MorphPopover, MorphPopoverContent, MorphPopoverTrigger } from "@/components/motion/popover-morph";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/motion/tabs";
import { Switch } from "@/components/motion/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/motion/tooltip";
import { TooltipButton } from "@/components/tooltip-button";
import { cn } from "@/lib/utils";
import { EASE_OUT } from "@/lib/ease";
import type {
  KeyDescription,
  ModelProbe,
  ProviderOAuthCredentialStatus,
  ProviderOAuthDescriptor,
  ProviderOAuthLoginStatus,
  ProviderProtocol,
} from "../api";
import { ProviderLogo } from "./provider-logo";
import { ActionButton, Field, Input } from "./shared";
import { useSettingsStrings } from "./use-settings-strings";

/** The API formats a profile can speak, with the path each one posts to. */
const PROTOCOLS: Array<{ value: ProviderProtocol; label: string; path: string }> = [
  { value: "anthropic", label: "Anthropic Messages", path: "/v1/messages" },
  { value: "openai-chat", label: "Chat Completions", path: "/chat/completions" },
  { value: "openai-responses", label: "Responses", path: "/responses" },
  { value: "google-generative-ai", label: "Gemini API", path: "/models/:model:generateContent" },
  { value: "google-interactions", label: "Gemini Interactions", path: "/interactions:createPerUserQuota" },
];

/**
 * The two API formats whose models can run a search on the provider's own side. The switch that
 * says so is offered for these only: on Chat Completions nothing would read it.
 */
const SEARCHES_ITSELF_PROTOCOLS = new Set<ProviderProtocol>(["anthropic", "openai-responses"]);

/** How a model row slides to where the dragged row leaves room for it. */
const ROW_MOVE = { duration: 0.18, ease: EASE_OUT } as const;

/** A list row: a button that reads as a row of the list it is in, with the library's press and focus. */
const ROW = "h-auto w-full justify-start rounded-md px-2 py-1.5 text-left font-normal";

/** One model of a profile, as the page shows it. */
export interface ProviderModelView {
  id: string;
  /** Context window in tokens; shown as a badge and used by the composer's meter. */
  contextWindow?: number;
  /** Whether the model takes images; kept in step with `inputs`. */
  vision?: boolean;
  /** A model that is off stays listed but is not offered to a session. */
  enabled?: boolean;
  /** The reasoning levels the model has; absent means every level is offered, an empty list means it has none. */
  efforts?: string[];
  /** Said the model refuses being told not to reason; only an explicit false hides the off stop. */
  reasoningOff?: boolean;
  /** What the model takes as input, when that was said for it. */
  inputs?: string[];
  /** The most tokens the model may answer with; absent means the request carries no limit. */
  maxOutput?: number;
  /** The provider runs web search on its own side for this model; the built-in search is then left out. */
  nativeSearch?: boolean;
}

/**
 * What is known about one model id: what the provider itself says, else what the catalogue knows.
 * `maxOutput` is the provider's own figure alone — a catalogue figure written into the entry would
 * be sent as if this endpoint had declared it, and a relay that caps the field lower refuses it.
 */
export interface ModelCatalogueEntry {
  contextWindow?: number;
  /** The output limit the provider itself states for the model; the only one filled in. */
  maxOutput?: number;
  /** The output limit the public catalogue lists for the model in general; shown, never saved. */
  catalogueMaxOutput?: number;
  /** The levels the model has; an empty list means it has none. */
  efforts?: string[];
  /** What the model takes as input, when the provider says so. */
  inputs?: string[];
}

/** What a model can be said to take as input, and the word for each. */
const MODEL_INPUTS = ["text", "image", "file", "audio", "video"] as const;
const INPUT_LABEL = { text: "inputText", image: "inputImage", file: "inputFile", audio: "inputAudio", video: "inputVideo" } as const;

/** The reasoning levels, least to most, and the word for each. */
const MODEL_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const EFFORT_LABEL = { minimal: "effortMinimal", low: "effortLow", medium: "effortMedium", high: "effortHigh", xhigh: "effortXhigh", max: "effortMax" } as const;

/** What a model takes as input as the page knows it: what was said, else images when it was marked as seeing them. */
function inputsOf(model: ProviderModelView): string[] {
  return model.inputs ?? (model.vision ? ["text", "image"] : []);
}

/** What testing a model came to: it is still being asked, or it answered or refused. */
type ModelTest = { running: true } | { running: false; ok: boolean; text: string };

/** Opens an authorization page in the system browser when the desktop bridge is there. */
function openExternalUrl(url: string): void {
  const bridge = (window as { nexonDesktop?: { openExternal?: (url: string) => Promise<unknown> } }).nexonDesktop;
  if (bridge?.openExternal) {
    void bridge.openExternal(url).catch(() => undefined);
    return;
  }
  window.open(url, "_blank", "noopener");
}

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
  /** `oauth` when the preset signs in with an account instead of an API key. */
  auth?: "oauth";
  oauth?: ProviderOAuthDescriptor;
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
  sessionAffinity?: "auto" | "on" | "off";
  promptCacheKey?: "auto" | "on" | "off";
  /** Where a key for this profile is requested, when a preset says so. */
  keyUrl?: string;
  /** The mark of the preset this profile was made from, when one matches. */
  logoKey?: string;
  /** `oauth` for a profile that signs in with an account; absent/`apiKey` for a keyed profile. */
  auth?: "apiKey" | "oauth";
  oauth?: ProviderOAuthCredentialStatus;
}

/** What a profile's fields may change to; the page turns this into a draft. */
export interface ProviderChanges {
  apiBase?: string;
  protocol?: ProviderProtocol;
  models?: ProviderModelView[];
  enabled?: boolean;
  pinned?: boolean;
  sessionAffinity?: "auto" | "on" | "off";
  promptCacheKey?: "auto" | "on" | "off";
  /** A model id, or `null` to follow the list's order again. */
  defaultModel?: string | null;
  /** Said after the person was told that a key will be sent to the new host of the endpoint. */
  confirmKeyRedirect?: boolean;
}

/** What the last action on a profile said, and whether a probe succeeded. */
export interface ProviderNote {
  text: string;
  ok?: boolean;
}

export interface ProviderViewProps {
  providers: ProviderViewRow[];
  /** The built-in presets to add from, in the catalogue's order. */
  presets: ProviderPresetView[];
  /** The profile whose settings show on the right; `null` shows the catalogue. */
  selectedId: string | null;
  /** The custom-provider form is showing. */
  creating: boolean;
  onStartCustom: () => void;
  onCancelCustom: () => void;
  onSelect: (id: string | null) => void;
  onCreateFromPreset: (preset: ProviderPresetView) => Promise<boolean>;
  onCreateCustom: (draft: { name: string; protocol: ProviderProtocol; apiBase: string; key: string }) => Promise<boolean>;
  /** Resolves once the change is saved and the list re-read; false when the service refused it. */
  onChange: (id: string, changes: ProviderChanges) => Promise<boolean>;
  /** May answer with a promise: a key typed and left is still being written when a button is clicked. */
  onSetKey: (id: string, key: string) => void | Promise<void>;
  /** Loads the stored credential on explicit user click so the Eye toggle can reveal saved keys. */
  onRevealKey?: (id: string) => Promise<string>;
  onClearKey: (id: string) => void;
  onProbe: (id: string) => Promise<boolean> | void;
  /** Asks one of the profile's models a shortest question and says what came back. */
  onTestModel: (id: string, model: string) => Promise<ModelProbe>;
  /** What the provider and the catalogue know about a model id; `null` when neither knows anything. */
  onLookupModel: (model: string, providerId: string) => Promise<ModelCatalogueEntry | null>;
  onFetchModels: (id: string) => Promise<boolean> | void;
  onMakeDefault: (id: string) => Promise<boolean> | void;
  onDelete: (id: string, withKey: boolean) => Promise<boolean> | void;
  onOAuthLogin: (id: string) => Promise<ProviderOAuthLoginStatus>;
  onOAuthStatus: (id: string) => Promise<{ status: ProviderOAuthLoginStatus; oauth: ProviderOAuthCredentialStatus }>;
  onOAuthCancel: (id: string) => Promise<void>;
  onOAuthLogout: (id: string) => Promise<boolean>;
  onReload: () => Promise<void>;
  /** The profile new conversations reach first. */
  defaultId?: string;
  /** What the last action on a profile said, by profile id. */
  notes: Record<string, ProviderNote>;
  /** A failure that is not about one profile. */
  error?: string;
  /** The service's own words when the profiles file cannot be read. */
  broken?: string;
}

function keyPlaceholder(key: KeyDescription, t: (key: string) => string): string {
  if (!key.configured) return t("providersKeyMissing");
  if (key.source === "env") return t("providersKeyEnv");
  // Keep saved store keys visually masked by default instead of showing partial characters.
  return "••••••••••••";
}

export function ProviderView({
  providers,
  presets,
  selectedId,
  creating,
  onStartCustom,
  onCancelCustom,
  onSelect,
  onCreateFromPreset,
  onCreateCustom,
  onChange,
  onSetKey,
  onRevealKey,
  onClearKey,
  onProbe,
  onTestModel,
  onLookupModel,
  onFetchModels,
  onMakeDefault,
  onDelete,
  onOAuthLogin,
  onOAuthStatus,
  onOAuthCancel,
  onOAuthLogout,
  onReload,
  defaultId,
  notes,
  error,
  broken,
}: ProviderViewProps) {
  const { t } = useSettingsStrings();
  const selected = providers.find((row) => row.id === selectedId) ?? null;

  return (
    <div className="flex flex-col overflow-hidden rounded-lg border border-border bg-background md:flex-row">
      <aside className="flex shrink-0 flex-col border-b border-border bg-muted/20 md:w-56 md:border-b-0 md:border-r">
        <ul className="space-y-0.5 p-2">
          {providers.map((row) => {
            const active = row.id === selectedId && !creating;
            return (
              <li key={row.id}>
                <Button
                  variant="ghost"
                  data-testid={`provider-row-${row.id}`}
                  aria-current={row.id === selectedId ? "true" : undefined}
                  onClick={() => onSelect(row.id)}
                  className={cn(
                    ROW,
                    "gap-2 text-foreground transition-colors",
                    active
                      ? "bg-card font-medium shadow-xs ring-1 ring-border"
                      : "hover:bg-muted/60",
                  )}
                >
                  <ProviderLogo logoKey={row.logoKey} name={row.name} providerId={row.id} />
                  <span className="min-w-0 flex-1 truncate text-caption">{row.name}</span>
                  {row.id === defaultId ? (
                    <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-caption font-medium text-primary">
                      {t("providersDefaultTag")}
                    </span>
                  ) : null}
                  <span
                    aria-hidden="true"
                    className={cn("size-1.5 shrink-0 rounded-full", row.key.configured || row.oauth?.configured ? "bg-pen-green" : "bg-pen-orange")}
                  />
                  <span className="sr-only" data-testid="provider-key-state">
                    {row.auth === "oauth"
                      ? (row.oauth?.configured ? t("providersOAuthSignedIn") : t("providersOAuthSignedOut"))
                      : (row.key.configured ? (row.key.source === "env" ? t("providersKeyEnv") : t("providersKeySet")) : t("providersKeyMissing"))}
                  </span>
                </Button>
              </li>
            );
          })}
        </ul>
      </aside>

      <section className="min-w-0 flex-1 p-5">
        {broken ? (
          <p data-testid="providers-broken" className="pb-3 text-caption text-pen-pink">{broken}</p>
        ) : null}
        {creating ? (
          <CustomProviderForm
            onCancel={onCancelCustom}
            onCreate={async (draft) => {
              const ok = await onCreateCustom(draft);
              if (ok) onCancelCustom();
              return ok;
            }}
          />
        ) : selected ? (
          <ProviderDetail
            row={selected}
            note={notes[selected.id] ?? null}
            isDefault={selected.id === defaultId}
            onChange={(changes) => onChange(selected.id, changes)}
            onSetKey={(key) => onSetKey(selected.id, key)}
            onRevealKey={onRevealKey ? () => onRevealKey(selected.id) : undefined}
            onClearKey={() => onClearKey(selected.id)}
            onProbe={() => onProbe(selected.id)}
            onTestModel={(model) => onTestModel(selected.id, model)}
            onLookupModel={onLookupModel}
            onFetchModels={() => onFetchModels(selected.id)}
            onMakeDefault={() => onMakeDefault(selected.id)}
            onDelete={(withKey) => onDelete(selected.id, withKey)}
            onOAuthLogin={() => onOAuthLogin(selected.id)}
            onOAuthStatus={() => onOAuthStatus(selected.id)}
            onOAuthCancel={() => onOAuthCancel(selected.id)}
            onOAuthLogout={() => onOAuthLogout(selected.id)}
            onReload={onReload}
          />
        ) : (
          <ProviderCatalog presets={presets} onPick={onCreateFromPreset} onCustom={onStartCustom} />
        )}
        {error && error !== broken ? (
          <p data-testid="provider-error" className="pt-3 text-caption text-pen-pink">{error}</p>
        ) : null}
      </section>
    </div>
  );
}

/** Whether a preset points to a self-hosted server running on this machine. */
function isLocalPreset(preset: ProviderPresetView): boolean {
  return /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(preset.apiBase);
}

/**
 * The presets to add from, split between remote providers and self-hosted local servers behind a
 * search: Nexon has no providers of its own, so nothing in the catalogue ranks above the rest.
 * The custom profile is the first card.
 */
type ProviderCatalogTab = "all" | "account" | "apiKey" | "local";

function ProviderCatalog({ presets, onPick, onCustom }: {
  presets: ProviderPresetView[];
  onPick: (preset: ProviderPresetView) => Promise<boolean>;
  onCustom: () => void;
}) {
  const { t } = useSettingsStrings();
  const [needle, setNeedle] = useState("");
  const [tab, setTab] = useState<ProviderCatalogTab>("all");
  /** Guards a second click while the first create request is still in flight, without dimming the list. */
  const picking = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);
  const query = needle.trim().toLowerCase();
  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [tab, query]);
  const inTab = (preset: ProviderPresetView) => {
    const local = isLocalPreset(preset);
    if (tab === "all") return true;
    if (tab === "account") return preset.auth === "oauth";
    if (tab === "local") return local;
    return preset.auth !== "oauth" && !local;
  };
  const shown = presets.filter((preset) => inTab(preset) && (!query || preset.keywords.includes(query)));
  const remoteShown = shown.filter((preset) => !isLocalPreset(preset));
  const localShown = shown.filter(isLocalPreset);
  const showCustom = tab === "all" || tab === "apiKey";
  const showSectionHeaders = tab === "all" && localShown.length > 0;
  const card = "h-auto w-full justify-start gap-3 rounded-lg px-3 py-3 text-left font-normal";
  const pick = async (preset: ProviderPresetView) => {
    if (picking.current) return;
    picking.current = true;
    try {
      await onPick(preset);
    } finally {
      picking.current = false;
    }
  };
  const renderCard = (preset: ProviderPresetView) => (
    <Button
      key={preset.id}
      variant="outline"
      data-testid={`provider-preset-${preset.id}`}
      onClick={() => void pick(preset)}
      className={card}
    >
      <ProviderLogo logoKey={preset.logoKey} name={preset.name} />
      <span className="min-w-0 flex-1 truncate text-caption">{preset.name}</span>
      <ChevronRight className="size-icon-s shrink-0 text-tertiary" aria-hidden="true" />
    </Button>
  );
  return (
    <div className="space-y-3">
      <h3 className="text-subtitle font-medium text-foreground">{t("providersAdd")}</h3>
      <Tabs<ProviderCatalogTab> value={tab} onValueChange={setTab} variant="segment" className="w-fit">
        <TabsList>
          <TabsTrigger value="all" data-testid="provider-tab-all">{t("providersTabAll")}</TabsTrigger>
          <TabsTrigger value="account" data-testid="provider-tab-account">{t("providersTabAccount")}</TabsTrigger>
          <TabsTrigger value="apiKey" data-testid="provider-tab-api-key">{t("providersTabApiKey")}</TabsTrigger>
          <TabsTrigger value="local" data-testid="provider-tab-local">{t("providersGroupLocal")}</TabsTrigger>
        </TabsList>
      </Tabs>
      <Input
        data-testid="provider-search"
        value={needle}
        onChange={setNeedle}
        placeholder={t("providersSearch")}
        aria-label={t("providersSearch")}
        leftIcon={<Search className="size-icon-xs" />}
        classNames={{ field: "h-7", input: "text-caption" }}
      />
      <div
        ref={listRef}
        data-testid="provider-preset-list"
        className="scrollbar-visible max-h-[min(56vh,28rem)] space-y-3 overflow-y-auto p-0.5 pr-1.5"
      >
        {(showCustom || remoteShown.length > 0) ? (
          <section className="space-y-2" data-testid="provider-group-vendors">
            {showSectionHeaders ? (
              <h4 className="text-caption font-medium text-tertiary">{t("providersGroupVendors")}</h4>
            ) : null}
            <div className="grid gap-2 sm:grid-cols-2">
              {showCustom ? (
                <Button variant="outline" data-testid="provider-preset-custom" onClick={onCustom} className={card}>
                  <span className="grid size-8 shrink-0 place-items-center rounded-md border border-border text-tertiary">
                    <Plus className="size-icon-s" aria-hidden="true" />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-body">{t("providersPresetCustom")}</span>
                  <ChevronRight className="size-icon-s shrink-0 text-tertiary" aria-hidden="true" />
                </Button>
              ) : null}
              {remoteShown.map(renderCard)}
            </div>
          </section>
        ) : null}
        {localShown.length > 0 ? (
          <section className={cn("space-y-2", showSectionHeaders && "pt-1")} data-testid="provider-group-local">
            {showSectionHeaders ? (
              <h4 className="text-caption font-medium text-tertiary">{t("providersGroupLocal")}</h4>
            ) : null}
            <div className="grid gap-2 sm:grid-cols-2">
              {localShown.map(renderCard)}
            </div>
          </section>
        ) : null}
        {shown.length === 0 && (presets.length > 0 || tab !== "all") ? (
          <p data-testid="provider-no-matches" className="text-caption text-tertiary">{t("providersNoMatches")}</p>
        ) : null}
      </div>
    </div>
  );
}

const ENDPOINT_SUFFIXES: ReadonlyArray<{ suffix: string; stripChars: number }> = [
  { suffix: "/chat/completions", stripChars: "/chat/completions".length },
  { suffix: "/responses", stripChars: "/responses".length },
  { suffix: "/v1/messages", stripChars: "/messages".length },
  { suffix: "/messages", stripChars: "/messages".length },
];

function detectBaseSuffix(raw: string): { suffix: string; suggestedBase: string } | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  for (const row of ENDPOINT_SUFFIXES) {
    if (lower.endsWith(row.suffix) && trimmed.length > row.stripChars) {
      return {
        suffix: trimmed.slice(trimmed.length - row.suffix.length),
        suggestedBase: trimmed.slice(0, trimmed.length - row.stripChars),
      };
    }
  }
  return null;
}

function resolvedEndpointUrl(raw: string, protocol: ProviderProtocol): string {
  const base = raw.trim().replace(/\/+$/, "");
  if (!base) return "";
  if (protocol === "anthropic") {
    const root = /\/v1$/i.test(base) ? base : `${base}/v1`;
    return `${root}/messages`;
  }
  if (protocol === "openai-responses") return `${base}/responses`;
  if (protocol === "google-generative-ai") return `${base}/models/:model:generateContent`;
  if (protocol === "google-interactions") return `${base}/interactions:createPerUserQuota`;
  return `${base}/chat/completions`;
}

function BaseUrlHint({
  apiBase,
  protocol,
  onFix,
}: {
  apiBase: string;
  protocol: ProviderProtocol;
  onFix: (nextBase: string) => void;
}) {
  const { t } = useSettingsStrings();
  const resolved = resolvedEndpointUrl(apiBase, protocol);
  if (!resolved) return null;
  const suffixHit = detectBaseSuffix(apiBase);
  return (
    <div className="space-y-1 pt-1">
      <Tooltip>
        <TooltipTrigger asChild>
          <p className="truncate font-mono text-caption text-tertiary">
            {t("providersEndpointResolved", { url: resolved })}
          </p>
        </TooltipTrigger>
        <TooltipContent side="top" interactive={false}>
          <span className="max-w-sm break-all font-mono">{resolved}</span>
        </TooltipContent>
      </Tooltip>
      {suffixHit ? (
        <div className="flex flex-wrap items-center gap-2 text-caption text-pen-orange" data-testid="provider-base-suffix-warning">
          <span className="min-w-0 flex-1">{t("providersBaseSuffixHint", { suffix: suffixHit.suffix })}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 px-2 text-caption"
            data-testid="provider-base-suffix-fix"
            onClick={() => onFix(suffixHit.suggestedBase)}
          >
            {t("providersBaseSuffixFix")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function KeyEyeToggle({
  shown,
  disabled,
  onToggle,
}: {
  shown: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  const { t } = useSettingsStrings();
  return (
    <TooltipButton
      label={shown ? t("providersHideKey") : t("providersShowKey")}
      variant="ghost"
      size="icon"
      disabled={disabled}
      className="size-7 text-tertiary"
      // Prevent blurring the key input before toggle fires; otherwise `onBlur={commitKey}` saves and wipes `keyText`.
      onMouseDown={(event) => event.preventDefault()}
      onClick={onToggle}
    >
      {shown ? <EyeOff className="size-icon-s" /> : <Eye className="size-icon-s" />}
    </TooltipButton>
  );
}

/** A profile with nothing preset behind it: the person names it and says where it is. */
function CustomProviderForm({ onCreate, onCancel }: {
  onCreate: (draft: { name: string; protocol: ProviderProtocol; apiBase: string; key: string }) => Promise<boolean>;
  onCancel: () => void;
}) {
  const { t } = useSettingsStrings();
  const [name, setName] = useState("");
  const [protocol, setProtocol] = useState<ProviderProtocol>("openai-chat");
  const [apiBase, setApiBase] = useState("");
  const [key, setKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const ready = name.trim() !== "" && apiBase.trim() !== "";
  return (
    <div className="space-y-3">
      <h3 className="text-subtitle font-medium text-foreground">{t("providersPresetCustom")}</h3>
      <Field label={t("providersName")}>
        <Input data-testid="provider-name" value={name} onChange={setName} />
      </Field>
      <Field label={t("providersBaseUrl")}>
        <Input data-testid="provider-endpoint" value={apiBase} onChange={setApiBase} placeholder="https://api.example.com/v1" />
        <BaseUrlHint apiBase={apiBase} protocol={protocol} onFix={setApiBase} />
      </Field>
      <Field label={t("providersProtocol")}>
        <Select value={protocol} onValueChange={(value) => setProtocol(value as ProviderProtocol)}>
          <SelectTrigger compact className="w-full" data-testid="provider-new-protocol" aria-label={t("providersProtocol")}><SelectValue /></SelectTrigger>
          <SelectContent>
            {PROTOCOLS.map((row) => (
              <SelectItem key={row.value} value={row.value} label={row.label}>
                {row.label} <span className="text-tertiary">({row.path})</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      <Field label={t("providersKey")}>
        <Input
          type={showKey ? "text" : "password"}
          data-testid="provider-new-key"
          value={key}
          onChange={setKey}
          classNames={{ input: "font-mono text-caption tracking-normal pr-10" }}
          rightIcon={
            <KeyEyeToggle
              shown={showKey}
              disabled={key.length === 0}
              onToggle={() => setShowKey((current) => !current)}
            />
          }
        />
      </Field>
      <p className="text-caption text-tertiary">{t("providersKeyHint")}</p>
      <div className="flex gap-2">
        <ActionButton size="sm" data-testid="provider-save" disabled={!ready}
          onAction={() => onCreate({ name: name.trim(), protocol, apiBase: apiBase.trim(), key: key.trim() })}>
          {t("providersSave")}
        </ActionButton>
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
  onRevealKey,
  onClearKey,
  onProbe,
  onTestModel,
  onLookupModel,
  onFetchModels,
  onMakeDefault,
  onDelete,
  onOAuthLogin,
  onOAuthStatus,
  onOAuthCancel,
  onOAuthLogout,
  onReload,
}: {
  row: ProviderViewRow;
  note: ProviderNote | null;
  isDefault: boolean;
  onChange: (changes: ProviderChanges) => Promise<boolean>;
  onSetKey: (key: string) => void;
  onRevealKey?: () => Promise<string>;
  onClearKey: () => void;
  onProbe: () => Promise<boolean> | void;
  onTestModel: (model: string) => Promise<ModelProbe>;
  onLookupModel: (model: string, providerId: string) => Promise<ModelCatalogueEntry | null>;
  onFetchModels: () => Promise<boolean> | void;
  onMakeDefault: () => Promise<boolean> | void;
  onDelete: (withKey: boolean) => Promise<boolean> | void;
  onOAuthLogin: () => Promise<ProviderOAuthLoginStatus>;
  onOAuthStatus: () => Promise<{ status: ProviderOAuthLoginStatus; oauth: ProviderOAuthCredentialStatus }>;
  onOAuthCancel: () => Promise<void>;
  onOAuthLogout: () => Promise<boolean>;
  onReload: () => Promise<void>;
}) {
  const { t } = useSettingsStrings();
  const reduce = useReducedMotion();
  const [apiBase, setApiBase] = useState(row.apiBase);
  const [keyText, setKeyText] = useState("");
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [showKey, setShowKey] = useState(false);
  const [editing, setEditing] = useState<string | "new" | null>(null);
  /** What the model list is narrowed by; empty shows the whole list. */
  const [needle, setNeedle] = useState("");
  /** A narrowed list shows a part of the saved order, so it is not reordered while it is narrowed. */
  const filtering = needle.trim() !== "";
  const [askDelete, setAskDelete] = useState(false);
  const [deleteKeyToo, setDeleteKeyToo] = useState(false);
  /** The model whose delete confirmation popover is open, if any. */
  const [confirming, setConfirming] = useState<string | null>(null);
  /** The account sign-in in progress on this profile, if any. */
  const [oauth, setOauth] = useState<ProviderOAuthLoginStatus | null>(null);
  const [oauthBusy, setOauthBusy] = useState(false);
  const [oauthError, setOauthError] = useState("");
  const [copied, setCopied] = useState(false);
  /**
   * The row being dragged: the index it started at, the index it would land at, and how far the
   * pointer has moved it. The list keeps its saved order while this is set — the rows are moved
   * with transforms, so the dragged element is never taken out of the document mid-drag.
   */
  const [drag, setDrag] = useState<{ from: number; to: number; dy: number } | null>(null);
  /** The same, for the pointer handlers that end the drag and need what the last move left. */
  const dragRef = useRef<{ from: number; to: number; dy: number } | null>(null);
  /** Where each row stood when the drag began: its top and its height, by index. */
  const boxes = useRef<{ top: number; height: number }[]>([]);
  const listRef = useRef<HTMLUListElement | null>(null);
  const setDragState = (next: { from: number; to: number; dy: number } | null) => {
    dragRef.current = next;
    setDrag(next);
  };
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
    setRevealedKey(null);
    setShowKey(false);
    setEditing(null);
    setNeedle("");
    setAskDelete(false);
    setDeleteKeyToo(false);
    setConfirming(null);
    setOauth(null);
    setOauthBusy(false);
    setOauthError("");
    setCopied(false);
    setDrag(null);
    setTests({});
  }, [row.id, row.apiBase]);

  // A pending sign-in is polled until it settles; the callbacks are read through a ref so a
  // re-render of the page never restarts the timer.
  const pendingOAuth = oauth !== null && (oauth.state === "starting" || oauth.state === "device" || oauth.state === "browser");
  const oauthPoll = useRef({ onOAuthStatus, onReload, t });
  oauthPoll.current = { onOAuthStatus, onReload, t };
  useEffect(() => {
    if (!pendingOAuth) return;
    let alive = true;
    let timer: number | undefined;
    // One request at a time: a slow answer delays the next poll instead of racing it.
    const schedule = () => {
      if (alive) timer = window.setTimeout(() => { void tick(); }, 1500);
    };
    const tick = async () => {
      try {
        const answer = await oauthPoll.current.onOAuthStatus();
        if (!alive) return;
        setOauth(answer.status);
        if (answer.status.state === "success") {
          setOauthError("");
          await oauthPoll.current.onReload();
          return;
        }
        if (answer.status.state === "error") {
          setOauthError(answer.status.error || oauthPoll.current.t("providersOAuthFailed", { error: "" }));
          return;
        }
      } catch (failure) {
        if (alive) setOauthError(failure instanceof Error ? failure.message : String(failure));
      }
      schedule();
    };
    schedule();
    return () => { alive = false; if (timer !== undefined) window.clearTimeout(timer); };
  }, [pendingOAuth, row.id]);

  const startOAuth = async () => {
    if (oauthBusy) return;
    setOauthBusy(true);
    setOauthError("");
    setCopied(false);
    try {
      const status = await onOAuthLogin();
      setOauth(status);
      if (status.state === "browser" && status.verificationUrl) {
        openExternalUrl(status.verificationUrl);
      }
      if (status.state === "error") setOauthError(status.error || t("providersOAuthFailed", { error: "" }));
    } catch (failure) {
      setOauthError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setOauthBusy(false);
    }
  };
  const cancelOAuth = async () => {
    try {
      await onOAuthCancel();
    } catch {
      // The session is dropped on the page either way; the service owns its own cleanup.
    }
    setOauth(null);
    setOauthError("");
  };
  const logoutOAuth = async () => {
    if (oauthBusy) return;
    setOauthBusy(true);
    setOauthError("");
    try {
      await onOAuthLogout();
      setOauth(null);
    } catch (failure) {
      setOauthError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setOauthBusy(false);
    }
  };

  // While a row is dragged the pointer keeps the grabbing cursor wherever it goes, and nothing
  // can be selected under it. A browser drag is not involved at all: it draws a "no drop" cursor
  // over everything that does not accept a drop, and nothing here should refuse the pointer.
  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;
    const body = document.body.style;
    const cursor = body.cursor;
    const select = body.userSelect;
    body.cursor = "grabbing";
    body.userSelect = "none";
    return () => {
      body.cursor = cursor;
      body.userSelect = select;
    };
  }, [dragging]);

  const commitKey = () => {
    if (!keyText.trim()) return;
    keySave.current = Promise.resolve(onSetKey(keyText.trim())).catch(() => undefined);
    setKeyText("");
    setRevealedKey(null);
    setShowKey(false);
  };
  const toggleShowKey = async () => {
    if (keyText.length > 0) {
      setShowKey((shown) => !shown);
      return;
    }
    if (showKey) {
      setShowKey(false);
      setRevealedKey(null);
      return;
    }
    if (!row.key.configured || row.key.source !== "store" || !onRevealKey) return;
    const targetId = row.id;
    try {
      await keySave.current;
      const secret = await onRevealKey();
      if (profileRef.current !== targetId) return;
      setRevealedKey(secret);
      setShowKey(true);
    } catch {
      // Ignore transient lookup failures; saved placeholder remains hidden.
    }
  };
  /** A probe or a model list must not run against the key that is still being written. */
  const afterKey = (work: () => Promise<boolean> | void) => async (): Promise<boolean> => {
    await keySave.current;
    return (await work()) !== false;
  };
  /** The run of a test each model's answer belongs to; editing or removing the model makes its run stale. */
  const testRuns = useRef<Record<string, number>>({});
  /** The timer that takes a successful answer away; a new test for the model replaces it. */
  const successTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const runCount = useRef(0);
  useEffect(() => () => {
    for (const timer of Object.values(successTimers.current)) clearTimeout(timer);
  }, []);
  /** Forgets what a test said about a model: it was edited or removed, so the answer is not about what is saved. */
  const forgetTests = (ids: string[]) => {
    for (const id of ids) {
      delete testRuns.current[id];
      clearTimeout(successTimers.current[id]);
      delete successTimers.current[id];
    }
    setTests((current) => {
      const rest = { ...current };
      for (const id of ids) delete rest[id];
      return rest;
    });
  };
  /** One shortest question to one model; the answer stays under its row until the next test. */
  const testModel = (model: string) => () => {
    const profile = row.id;
    const run = ++runCount.current;
    testRuns.current[model] = run;
    void keySave.current.then(async () => {
      setTests((current) => ({ ...current, [model]: { running: true } }));
      let result: ModelTest;
      try {
        const answer = await onTestModel(model);
        // The test says whether the model can be reached and nothing more: the status on its own,
        // then the reason when there is one.
        result = answer.ok
          ? { running: false, ok: true, text: t("providersTestModelOk", { status: answer.status ?? 200, ms: answer.ms }) }
          : {
            running: false,
            ok: false,
            text: t("providersTestModelFail", {
              status: answer.status === undefined ? "" : ` ${answer.status}`,
              error: reasonOf(answer.error),
            }),
          };
      } catch (failure) {
        result = { running: false, ok: false, text: failure instanceof Error ? failure.message : String(failure) };
      }
      // Another profile was selected while this one was being asked: its rows show its own tests.
      if (profileRef.current !== profile) return;
      // The model was edited or removed while it was being asked: the answer is not about what is saved.
      if (testRuns.current[model] !== run) return;
      setTests((current) => ({ ...current, [model]: result }));
      // A success is a passing glance, not a line to keep: it leaves after a few seconds. A failure
      // stays until the next test or an edit, because its reason has to be read.
      if (result.ok) {
        clearTimeout(successTimers.current[model]);
        successTimers.current[model] = setTimeout(() => {
          if (testRuns.current[model] !== run) return;
          delete successTimers.current[model];
          setTests((current) => {
            const rest = { ...current };
            delete rest[model];
            return rest;
          });
        }, 4000);
      }
    });
  };
  const models = row.models ?? [];
  const defaultModel = row.defaultModel ?? "";
  const offered = models.filter((model) => model.enabled !== false);
  // A default that has been switched off stays listed, so the row can still show what is set.
  const choices = defaultModel && !offered.some((model) => model.id === defaultModel)
    ? [...offered, { id: defaultModel, enabled: false }]
    : offered;
  const saveModel = async (model: ProviderModelView, previous?: string): Promise<boolean> => {
    const next = previous
      ? models.map((item) => (item.id === previous ? model : item))
      : [...models, model];
    // A default that was renamed follows the model it named.
    const renamed = previous !== undefined && previous !== model.id && previous === defaultModel;
    const ok = await onChange({ models: next, ...(renamed ? { defaultModel: model.id } : {}) });
    if (!ok) return false;
    // What a test said was about the model as it was. An edited model starts with no result, so
    // the row shows what is saved and nothing else.
    forgetTests(previous !== undefined && previous !== model.id ? [model.id, previous] : [model.id]);
    setEditing(null);
    return true;
  };
  /** The ids with `id` put where `target` is; the order as it is when either is not in the list. */
  const movedOrder = (id: string, target: string): string[] => {
    const ids = models.map((model) => model.id);
    const from = ids.indexOf(id);
    const to = ids.indexOf(target);
    if (from < 0 || to < 0) return ids;
    ids.splice(from, 1);
    ids.splice(to, 0, id);
    return ids;
  };
  /** Save the list in a new order; nothing is written when the order did not change. */
  const saveOrder = (order: string[]) => {
    const byId = new Map(models.map((model) => [model.id, model]));
    const next = order.map((id) => byId.get(id)).filter((model): model is ProviderModelView => model !== undefined);
    if (next.length !== models.length || next.every((model, at) => model.id === models[at].id)) return;
    onChange({ models: next });
  };
  const moveModel = (id: string, target: string) => saveOrder(movedOrder(id, target));
  /** One step up or down, for the handle's arrow keys. */
  const moveModelBy = (id: string, step: number) => {
    // A narrowed list is left alone: its visible places are not the saved order.
    if (filtering) return;
    const at = models.findIndex((model) => model.id === id);
    const to = at + step;
    if (at < 0 || to < 0 || to >= models.length) return;
    moveModel(id, models[to].id);
  };
  /**
   * Press on a row and move: the row itself lifts and follows the pointer, and the rows it passes
   * make room. A press on one of the row's own buttons is left to that button, and a press that
   * never moves is a click. The handlers live on the window so the row may be re-rendered, moved
   * by a transform or scrolled without the drag losing the pointer.
   */
  const startRowDrag = (index: number) => (event: ReactPointerEvent<HTMLLIElement>) => {
    if (event.button !== 0) return;
    // A narrowed list shows only part of the saved order, so it is not reordered while narrowed.
    if (filtering) return;
    const target = event.target as HTMLElement;
    if (target.closest("button, a, input, textarea, select, [data-no-drag]")) return;
    const startY = event.clientY;
    let started = false;
    const move = (ev: PointerEvent) => {
      const dy = ev.clientY - startY;
      if (!started) {
        if (Math.abs(dy) < 4) return;
        const list = listRef.current;
        if (!list) return;
        boxes.current = Array.from(list.querySelectorAll<HTMLLIElement>(":scope > li")).map((li) => {
          const box = li.getBoundingClientRect();
          return { top: box.top, height: box.height };
        });
        started = true;
        setDragState({ from: index, to: index, dy });
        return;
      }
      const current = dragRef.current;
      if (!current) return;
      // Where the dragged row's middle is decides where it would land: a row is passed once its
      // middle is behind the pointer, so the rows do not trade places under it over and over.
      const rows = boxes.current;
      const middle = rows[current.from].top + rows[current.from].height / 2 + dy;
      let to = 0;
      for (let at = 0; at < rows.length; at += 1) if (middle >= rows[at].top) to = at;
      setDragState({ from: current.from, to, dy });
    };
    // Escape ends the drag and nothing else: the page behind it must not close on the same key,
    // on the way down or on the way up.
    const swallowEscapeKeyup = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      window.removeEventListener("keyup", swallowEscapeKeyup, true);
    };
    const finish = (commit: boolean) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("keyup", swallowEscapeKeyup, true);
      const current = dragRef.current;
      setDragState(null);
      if (!commit || !current || current.from === current.to) return;
      const order = models.map((model) => model.id);
      const [moved] = order.splice(current.from, 1);
      order.splice(current.to, 0, moved);
      saveOrder(order);
    };
    const up = () => finish(true);
    const cancel = () => finish(false);
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      finish(false);
      window.addEventListener("keyup", swallowEscapeKeyup, true);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key, true);
  };
  /** How far a row is moved out of its place while one is dragged. */
  const rowShift = (index: number): number => {
    if (!drag) return 0;
    if (index === drag.from) return drag.dy;
    const height = boxes.current[drag.from]?.height ?? 0;
    if (drag.from < drag.to && index > drag.from && index <= drag.to) return -height;
    if (drag.to < drag.from && index >= drag.to && index < drag.from) return height;
    return 0;
  };
  const visible = filtering
    ? models.filter((model) => model.id.toLowerCase().includes(needle.trim().toLowerCase()))
    : models;

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-center gap-2.5 border-b border-border pb-3">
        <ProviderLogo logoKey={row.logoKey} name={row.name} providerId={row.id} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="min-w-0 truncate text-body font-medium text-foreground">{row.name}</h3>
            {isDefault ? (
              <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-caption font-medium text-primary">
                {t("providersDefaultTag")}
              </span>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {!isDefault ? (
            <ActionButton variant="outline" size="sm" className="h-7 px-2.5 text-caption" onAction={onMakeDefault}>
              {t("providersMakeDefault")}
            </ActionButton>
          ) : null}
          <ActionButton variant="outline" size="sm" className="h-7 px-2.5 text-caption" data-testid="provider-test" onAction={afterKey(onProbe)}>
            {t("providersProbe")}
          </ActionButton>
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
              {row.auth !== "oauth" ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    data-testid="provider-menu-clear-key"
                    disabled={!row.key.configured || row.key.source === "env"}
                    onSelect={onClearKey}
                  >
                    {t("providersClearKey")}
                  </DropdownMenuItem>
                </>
              ) : null}
              <DropdownMenuSeparator />
              <DropdownMenuItem data-testid="provider-menu-delete" tone="destructive" onSelect={() => setAskDelete(true)}>
                {t("providersDelete")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>
      {note?.text ? (
        <p
          data-testid="provider-note"
          data-note-ok={note.ok === undefined ? undefined : note.ok ? "true" : "false"}
          className={cn(
            "text-caption",
            note.ok === true ? "text-pen-green" : note.ok === false ? "text-pen-pink" : "text-tertiary",
          )}
        >
          {note.text}
        </p>
      ) : null}

      {askDelete ? (
        <CenterMorphModal open onOpenChange={(next) => {
          if (!next) {
            setAskDelete(false);
            setDeleteKeyToo(false);
          }
        }}>
          <CenterMorphModalContent
            ariaLabel={t("providersDeleteAsk")}
            className="w-full max-w-md border border-border bg-card p-0 shadow-elevation-high"
          >
            <div className="p-5" data-testid="provider-delete-ask">
              <h3 className="text-subtitle font-medium text-foreground">{t("providersDeleteAsk")}</h3>
              <p className="mt-2 text-body text-muted-foreground">
                {t(row.auth === "oauth" ? "providersDeleteBodyOAuth" : "providersDeleteBody")}
              </p>
              {row.auth !== "oauth" ? (
                <div className="mt-4" data-testid="provider-delete-drop-key">
                  <Checkbox
                    checked={deleteKeyToo}
                    onCheckedChange={(checked) => setDeleteKeyToo(checked)}
                    label={t("providersDeleteWithKey")}
                  />
                </div>
              ) : null}
              <div className="mt-5 flex justify-end gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="provider-delete-cancel"
                  onClick={() => { setAskDelete(false); setDeleteKeyToo(false); }}
                >
                  {t("providersCancel")}
                </Button>
                <ActionButton
                  variant="outline"
                  size="sm"
                  className="text-destructive"
                  data-testid="provider-delete-confirm"
                  onAction={async () => {
                    const ok = await onDelete(row.auth === "oauth" ? true : deleteKeyToo);
                    if (ok !== false) {
                      setAskDelete(false);
                      setDeleteKeyToo(false);
                    }
                    return ok;
                  }}
                >
                  {t("providersDelete")}
                </ActionButton>
              </div>
            </div>
          </CenterMorphModalContent>
        </CenterMorphModal>
      ) : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label={t("providersDefaultModel")} hint={t("providersDefaultModelHint")}>
          <Select
            value={defaultModel || FIRST_LISTED}
            onValueChange={(value) => onChange({ defaultModel: value === FIRST_LISTED ? null : value })}
            disabled={offered.length === 0}
          >
            <SelectTrigger compact className="w-full" data-testid="provider-default-model" aria-label={t("providersDefaultModel")}>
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

        <Field label={t("providersProtocol")}>
          <Select value={row.protocol} onValueChange={(value) => onChange({ protocol: value as ProviderProtocol })}>
            <SelectTrigger compact className="w-full" data-testid="provider-protocol" aria-label={t("providersProtocol")}><SelectValue /></SelectTrigger>
            <SelectContent>
              {PROTOCOLS.map((option) => (
                <SelectItem key={option.value} value={option.value} label={option.label}>
                  {option.label} <span className="text-tertiary">({option.path})</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>

        {row.protocol === "openai-chat" || row.protocol === "openai-responses" || row.protocol === "anthropic" ? (
          <Field label={t("providersAffinity")} hint={t("providersAffinityHint")}>
            <Select value={row.sessionAffinity ?? "auto"} onValueChange={(value) => onChange({ sessionAffinity: value as "auto" | "on" | "off" })}>
              <SelectTrigger compact className="w-full" data-testid="provider-affinity" aria-label={t("providersAffinity")}><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">{t("providersAffinityAuto")}</SelectItem>
                <SelectItem value="on">{t("providersAffinityOn")}</SelectItem>
                <SelectItem value="off">{t("providersAffinityOff")}</SelectItem>
              </SelectContent>
            </Select>
          </Field>
        ) : null}

        {row.protocol === "openai-chat" || row.protocol === "openai-responses" ? (
          <Field label={t("providersPromptKey")} hint={t("providersPromptKeyHint")}>
            <Select value={row.promptCacheKey ?? "auto"} onValueChange={(value) => onChange({ promptCacheKey: value as "auto" | "on" | "off" })}>
              <SelectTrigger compact className="w-full" data-testid="provider-prompt-cache-key" aria-label={t("providersPromptKey")}><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">{t("providersPromptKeyAuto")}</SelectItem>
                <SelectItem value="on">{t("providersPromptKeyOn")}</SelectItem>
                <SelectItem value="off">{t("providersPromptKeyOff")}</SelectItem>
              </SelectContent>
            </Select>
          </Field>
        ) : null}
      </div>

      <Field label={t("providersBaseUrl")}>
        <Input
          data-testid="provider-base-url"
          value={apiBase}
          onChange={setApiBase}
          onBlur={() => { if (apiBase.trim() && apiBase.trim() !== row.apiBase) onChange({ apiBase: apiBase.trim() }); }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && apiBase.trim() && apiBase.trim() !== row.apiBase) {
              void onChange({ apiBase: apiBase.trim() });
            }
          }}
        />
        <BaseUrlHint
          apiBase={apiBase}
          protocol={row.protocol}
          onFix={(nextBase) => {
            setApiBase(nextBase);
            if (nextBase && nextBase !== row.apiBase) void onChange({ apiBase: nextBase });
          }}
        />
      </Field>

      {row.auth === "oauth" ? (
        <div className="space-y-2" data-testid="provider-oauth">
          <div className="flex items-center justify-between gap-2">
            <span className="text-caption text-muted-foreground">{t("providersOAuthTitle")}</span>
            <span
              data-testid="provider-oauth-state"
              className={cn("text-caption", row.oauth?.configured ? "text-pen-green" : "text-tertiary")}
            >
              {row.oauth?.configured ? t("providersOAuthSignedIn") : t("providersOAuthSignedOut")}
            </span>
          </div>
          {pendingOAuth ? (
            <div className="space-y-2 rounded-lg border border-border bg-card/40 p-3" data-testid="provider-oauth-pending">
              {oauth.state === "device" && oauth.userCode ? (
                <>
                  <p className="text-caption text-muted-foreground">{t("providersOAuthDeviceHint")}</p>
                  <div className="flex items-center gap-2">
                    <code
                      data-testid="provider-oauth-code"
                      className="rounded bg-muted px-2 py-1 font-mono text-subtitle font-medium tracking-wider text-foreground"
                    >
                      {oauth.userCode}
                    </code>
                    <TooltipButton
                      label={copied ? t("providersOAuthCopied") : t("providersOAuthCopy")}
                      variant="ghost"
                      size="icon"
                      className="size-7 text-tertiary"
                      onClick={() => {
                        const value = oauth.userCode ?? "";
                        void navigator.clipboard?.writeText(value).then(() => {
                          setCopied(true);
                          window.setTimeout(() => setCopied(false), 1500);
                        }).catch(() => undefined);
                      }}
                    >
                      {copied ? <Check className="size-icon-xs" aria-hidden="true" /> : <Copy className="size-icon-xs" aria-hidden="true" />}
                    </TooltipButton>
                  </div>
                  {oauth.verificationUrl ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      data-testid="provider-oauth-open"
                      onClick={() => openExternalUrl(oauth.verificationUrl ?? "")}
                    >
                      <ExternalLink className="size-icon-xs" aria-hidden="true" /> {t("providersOAuthOpen")}
                    </Button>
                  ) : null}
                </>
              ) : (
                <p className="text-caption text-muted-foreground" data-testid="provider-oauth-waiting">
                  {t("providersOAuthWaiting")}
                </p>
              )}
              <div className="flex items-center gap-2">
                {oauth.state === "browser" && oauth.verificationUrl ? (
                  <Button
                    variant="outline"
                    size="sm"
                    data-testid="provider-oauth-open"
                    onClick={() => openExternalUrl(oauth.verificationUrl ?? "")}
                  >
                    <ExternalLink className="size-icon-xs" aria-hidden="true" /> {t("providersOAuthOpen")}
                  </Button>
                ) : null}
                <Button variant="ghost" size="sm" data-testid="provider-oauth-cancel" onClick={() => void cancelOAuth()}>
                  {t("providersOAuthCancel")}
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {row.oauth?.configured ? (
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="provider-oauth-logout"
                  disabled={oauthBusy}
                  onClick={() => void logoutOAuth()}
                >
                  <LogOut className="size-icon-xs" aria-hidden="true" /> {t("providersOAuthLogout")}
                </Button>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  data-testid="provider-oauth-login"
                  disabled={oauthBusy}
                  onClick={() => void startOAuth()}
                >
                  <LogIn className="size-icon-xs" aria-hidden="true" /> {t("providersOAuthLogin")}
                </Button>
              )}
              {row.oauth?.account ? (
                <span className="text-caption text-tertiary">{row.oauth.account}</span>
              ) : null}
            </div>
          )}
          {oauthError ? (
            <p data-testid="provider-oauth-error" className="text-caption text-pen-pink">{oauthError}</p>
          ) : null}
        </div>
      ) : (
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
          value={keyText === "" && showKey && revealedKey !== null ? revealedKey : keyText}
          onChange={(next) => {
            if (next === "" && revealedKey !== null) setShowKey(false);
            setRevealedKey(null);
            setKeyText(next);
          }}
          aria-label={t("providersKey")}
          placeholder={keyPlaceholder(row.key, t)}
          classNames={{ input: "font-mono text-caption tracking-normal pr-10" }}
          onBlur={commitKey}
          onKeyDown={(event) => { if (event.key === "Enter") commitKey(); }}
          rightIcon={
            <KeyEyeToggle
              shown={showKey}
              disabled={keyText.length === 0 && (!row.key.configured || row.key.source !== "store" || !onRevealKey)}
              onToggle={() => void toggleShowKey()}
            />
          }
        />
      </div>
      )}

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-caption text-muted-foreground">{t("providersModelsTitle")}</h4>
          <div className="flex items-center gap-1">
            {/* Fetching opens a dialog with the result; the list itself is the feedback, so the
                button stays a plain action without a running/success label swap. */}
            <Button variant="ghost" size="sm" data-testid="provider-fetch-models" onClick={() => { void afterKey(onFetchModels)(); }}>
              {t("providersModels")}
            </Button>
            <Button variant="secondary" size="sm" data-testid="provider-add-model" onClick={() => setEditing("new")}>
              <Plus className="size-icon-s" aria-hidden="true" /> {t("providersAddModel")}
            </Button>
          </div>
        </div>
        {models.length === 0 ? (
          <p className="text-caption text-tertiary">{t("providersModelsEmpty")}</p>
        ) : (
          <Input
            value={needle}
            onChange={setNeedle}
            placeholder={t("providersModelSearch")}
            aria-label={t("providersModelSearch")}
            leftIcon={<Search className="size-icon-s" />}
            classNames={{ field: "h-8 ring-0", input: "text-caption" }}
            data-testid="provider-model-search"
          />
        )}
        {filtering && visible.length === 0 ? (
          <p data-testid="provider-model-no-matches" className="text-caption text-tertiary">{t("providersModelNoMatches")}</p>
        ) : null}
        <ul
          ref={listRef}
          className="max-h-[32rem] divide-y divide-border overflow-y-auto overscroll-contain rounded-lg border border-border bg-card/30"
          data-testid="provider-model-list"
        >
          {visible.map((model, index) => {
            const test = tests[model.id];
            const off = model.enabled === false;
            const lifted = drag?.from === index;
            const handle = (
              <span
                role="button"
                tabIndex={0}
                // While the tooltip is there it names the handle; during a drag, when it is not,
                // the handle keeps a name of its own.
                aria-label={drag === null ? undefined : t("providersModelDrag")}
                data-testid="provider-model-drag"
                className={cn(
                  "grid size-6 shrink-0 cursor-grab place-items-center rounded-full text-tertiary active:cursor-grabbing",
                  drag === null && "hover:bg-hover hover:text-foreground",
                )}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                  event.preventDefault();
                  moveModelBy(model.id, event.key === "ArrowUp" ? -1 : 1);
                }}
              >
                <GripVertical className="size-icon-s" aria-hidden="true" />
              </span>
            );
            const hasMeta = Boolean(
              model.contextWindow
              || model.maxOutput
              || inputsOf(model).includes("image")
              || (model.efforts && model.efforts.length > 0)
              || (model.efforts && model.efforts.length === 0)
              || (model.reasoningOff !== false && !model.efforts),
            );
            return (
              <motion.li
                key={model.id}
                layout={!reduce && drag === null}
                transition={ROW_MOVE}
                data-model-id={model.id}
                className={cn(
                  // A row is dragged by pressing on it, so its text must not turn into a selection
                  // that follows the pointer instead.
                  "group min-h-16 select-none px-3 py-2.5 transition-colors hover:bg-muted/35",
                  // The whole row is the drag source; its own buttons keep their clicks. A row
                  // that is dragged follows the pointer at once, the others slide aside.
                  lifted ? "relative z-10 cursor-grabbing bg-card shadow-elevation-high" : "cursor-grab",
                  dragging && !reduce && !lifted && "transition-transform duration-150 ease-out",
                )}
                style={drag ? { transform: `translateY(${rowShift(index)}px)` } : undefined}
                onPointerDown={startRowDrag(index)}
              >
                <div className="flex items-center gap-2.5" data-testid="provider-model-row">
                  {/* The grip is the handle for the keyboard: the arrow keys move the row. The
                      pointer drags the row itself, which the grip only marks. The tooltip's
                      wrapper stays mounted for the whole drag, and only its label is left out
                      while the rows move under the pointer. */}
                  <Tooltip asLabel>
                    <TooltipTrigger asChild>{handle}</TooltipTrigger>
                    {drag === null ? <TooltipContent side="bottom" interactive={false}>{t("providersModelDrag")}</TooltipContent> : null}
                  </Tooltip>
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-1.5">
                      <span className={cn("min-w-0 truncate font-mono text-caption font-medium", off ? "text-tertiary" : "text-foreground")}>{model.id}</span>
                      {off ? (
                        <span data-testid="provider-model-off-tag" className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-caption text-tertiary">{t("providersModelOff")}</span>
                      ) : null}
                      {model.id === defaultModel ? (
                        <span data-testid="provider-model-default-tag" className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-caption font-medium text-primary">
                          {t("providersDefaultTag")}
                        </span>
                      ) : null}
                    </div>
                    {hasMeta ? (
                      // One small tag per fact, each saying what it is, so a row reads at a glance
                      // however many facts a model has.
                      <div className="flex flex-wrap items-center gap-1 text-caption text-tertiary">
                        {model.contextWindow ? (
                          <span data-testid="provider-model-context-tag" className="rounded bg-muted px-1.5 py-0.5">
                            {t("providersModelContext")} {compactTokens(model.contextWindow)}
                          </span>
                        ) : null}
                        {model.maxOutput ? (
                          <span data-testid="provider-model-output-tag" className="rounded bg-muted px-1.5 py-0.5">
                            {t("providersModelOutput")} {compactTokens(model.maxOutput)}
                          </span>
                        ) : null}
                        {inputsOf(model).includes("image") ? (
                          <span data-testid="provider-model-image-tag" className="rounded bg-muted px-1.5 py-0.5">{t("inputImage")}</span>
                        ) : null}
                        {model.efforts && model.efforts.length > 0 ? (
                          <span data-testid="provider-model-efforts-tag" className="rounded bg-muted px-1.5 py-0.5">
                            {[
                              ...(model.reasoningOff !== false ? [t("providersModelOffLevel")] : []),
                              ...MODEL_EFFORTS.filter((level) => model.efforts?.includes(level)).map((level) => t(EFFORT_LABEL[level])),
                            ].join(" · ")}
                          </span>
                        ) : null}
                        {model.efforts && model.efforts.length === 0 ? (
                          <span data-testid="provider-model-no-reasoning-tag" className="rounded bg-muted px-1.5 py-0.5">
                            {[t("providersModelNoReasoning"), ...(model.reasoningOff !== false ? [t("providersModelOffLevel")] : [])].join(" · ")}
                          </span>
                        ) : null}
                        {model.reasoningOff !== false && !model.efforts ? (
                          <span data-testid="provider-model-off-capable-tag" className="rounded bg-muted px-1.5 py-0.5">{t("providersModelOffLevel")}</span>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  {/* The result of a test sits before the actions, so it is read before looking for
                      the control that asked it. Its own line wraps below; this one keeps the row. */}
                    {test && !test.running ? (
                    <p data-testid="provider-model-test-result" data-state={test.ok ? "ok" : "failed"}
                      // The size sits on the text itself: a size class and a colour class given to one
                      // `cn` are merged as the same kind, and the size is the one that goes.
                      className={cn("hidden max-w-56 min-w-0 shrink truncate whitespace-nowrap sm:block", test.ok ? "text-pen-green" : "text-pen-pink")}>
                      <span className="text-caption">{test.text}</span>
                    </p>
                  ) : null}
                  {/* The actions sit at the row's right edge, so they line up in every row. */}
                  <span className="ml-auto flex shrink-0 items-center justify-end gap-1 opacity-75 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                    {/* A row on its way out is already gone from the profile: testing it would ask
                        about a model that is not there, and saving an edit would put it back. */}
                    {model.id !== defaultModel && !off ? (
                      <TooltipButton label={t("providersMakeDefault")} variant="ghost" size="icon" className="text-muted-foreground"
                        data-testid="provider-model-make-default" onClick={() => onChange({ defaultModel: model.id })}>
                        <Star className="size-icon-s" aria-hidden="true" />
                      </TooltipButton>
                    ) : null}
                    <TooltipButton label={test?.running ? t("providersTesting") : t("providersTestModel")} variant="ghost" size="icon"
                      className="text-muted-foreground" data-testid="provider-test-model"
                      onClick={testModel(model.id)}>
                      {test?.running
                        ? <Loader2 className="size-icon-s animate-spin motion-reduce:animate-none" aria-hidden="true" />
                        : <Activity className="size-icon-s" aria-hidden="true" />}
                    </TooltipButton>
                    <TooltipButton label={t("providersEditModel")} variant="ghost" size="icon" className="text-muted-foreground"
                      data-testid="provider-edit-model" onClick={() => setEditing(model.id)}>
                      <Pencil className="size-icon-s" aria-hidden="true" />
                    </TooltipButton>
                    {/* A model that is off stays listed and is switched back on here, so the row
                        says so without opening the dialog. `data-no-drag`: a press on the switch
                        is not a press on the row. */}
                    <span className="inline-flex items-center px-1" data-no-drag data-testid="provider-model-enabled-switch">
                      <Switch
                        checked={!off}
                        onCheckedChange={(enabled) => onChange({ models: models.map((item) => (item.id === model.id ? { ...item, enabled } : item)) })}
                        ariaLabel={t("providersModelEnabledLabel")}
                      />
                    </span>
                    {/* The delete confirmation floats above the bin instead of sliding over the
                        switch beside it. `data-no-drag`: a press inside the control is not a
                        press on the row. */}
                    <span className="inline-flex size-8 shrink-0 items-center justify-center" data-no-drag>
                      <MorphPopover
                        open={confirming === model.id}
                        onOpenChange={(next) => setConfirming(next ? model.id : null)}
                        className="inline-flex"
                      >
                        <MorphPopoverTrigger>
                          <Button
                            variant="ghost"
                            size="icon"
                            data-testid="provider-remove-model"
                            aria-label={t("providersRemoveModel")}
                            className="size-8 text-muted-foreground hover:text-destructive"
                          >
                            <Trash2 className="size-icon-s" aria-hidden="true" />
                          </Button>
                        </MorphPopoverTrigger>
                        <MorphPopoverContent side="top" align="end" sideOffset={6} className="w-56 p-3">
                          <div data-testid="provider-remove-model-panel">
                            <p className="text-caption text-foreground">{t("providersRemoveModelAsk")}</p>
                            <div className="mt-3 flex justify-end gap-2">
                              <Button
                                variant="ghost"
                                size="sm"
                                data-testid="provider-remove-model-cancel"
                                onClick={() => setConfirming(null)}
                              >
                                {t("providersCancel")}
                              </Button>
                              <ActionButton
                                variant="outline"
                                size="sm"
                                className="text-destructive"
                                data-testid="provider-remove-model-confirm"
                                onAction={async () => {
                                  const saved = await onChange({
                                    models: models.filter((item) => item.id !== model.id),
                                    // A default that was removed must not linger as a choice nobody can pick.
                                    ...(model.id === defaultModel ? { defaultModel: null } : {}),
                                  });
                                  if (!saved) return false;
                                  // A removed model takes its test result with it: a model added under the
                                  // same name later starts with none.
                                  forgetTests([model.id]);
                                  setConfirming(null);
                                  return true;
                                }}
                              >
                                {t("providersRemoveModelConfirm")}
                              </ActionButton>
                            </div>
                          </div>
                        </MorphPopoverContent>
                      </MorphPopover>
                    </span>
                  </span>
                </div>
                {test && !test.running ? (
                  <p data-testid="provider-model-test-result-detail" data-state={test.ok ? "ok" : "failed"}
                    className={cn("mt-1 break-words sm:hidden", test.ok ? "text-pen-green" : "text-pen-pink")}>
                    <span className="text-caption">{test.text}</span>
                  </p>
                ) : null}
              </motion.li>
            );
          })}
        </ul>
        {editing !== null ? (
          <ModelDialog
            key={editing}
            initial={editing === "new" ? undefined : models.find((model) => model.id === editing)}
            listed={models.map((model) => model.id)}
            protocol={row.protocol}
            onLookup={(model) => onLookupModel(model, row.id)}
            onCancel={() => setEditing(null)}
            onSave={(model) => saveModel(model, editing === "new" ? undefined : editing)}
          />
        ) : null}
      </div>
    </div>
  );
}

/** One choice in a group where any number may be on: it looks pressed while it is. */
function Choice({ pressed, name, onClick, children }: { pressed: boolean; name: string; onClick: () => void; children: string }) {
  return (
    <Button
      variant="outline"
      size="sm"
      aria-pressed={pressed}
      data-testid={name}
      onClick={onClick}
      className={cn("h-7 rounded-full px-2.5 text-caption font-normal", pressed && "border-primary bg-primary/10 text-foreground")}
    >
      {children}
    </Button>
  );
}

/**
 * One model, added or edited in a dialog: everything said about it is in one place, and the row
 * behind it stays a line. The sizes, the levels and the inputs can be filled from what the provider
 * and the catalogue know as the id is typed — only into fields that are still empty, so what the
 * person wrote is never replaced.
 */
function ModelDialog({ initial, listed, protocol, onLookup, onSave, onCancel }: {
  initial?: ProviderModelView;
  /** The ids the profile already lists; a model cannot be listed twice. */
  listed: string[];
  /** The API format the profile speaks: only two of them can search on the provider's own side. */
  protocol: ProviderProtocol;
  onLookup: (model: string) => Promise<ModelCatalogueEntry | null>;
  onSave: (model: ProviderModelView) => Promise<boolean> | void;
  onCancel: () => void;
}) {
  const { t } = useSettingsStrings();
  const [id, setId] = useState(initial?.id ?? "");
  const [context, setContext] = useState(initial?.contextWindow ? String(initial.contextWindow) : "");
  const [output, setOutput] = useState(initial?.maxOutput ? String(initial.maxOutput) : "");
  // What the model takes as input starts from what was said for it, and from nothing when nothing
  // was: saving then leaves it unsaid, which never refuses an image.
  const [inputs, setInputs] = useState<string[]>(() => initial?.inputs ?? (initial?.vision ? ["text", "image"] : []));
  // The levels have three states: nothing said (every level is offered), none (the model does not
  // reason), and the levels chosen. `none` is a switch of its own so an empty list can be saved.
  const [efforts, setEfforts] = useState<string[] | undefined>(initial?.efforts);
  const [none, setNone] = useState(initial?.efforts !== undefined && initial.efforts.length === 0);
  /** Said the model refuses being told not to reason; the off choice is offered unless this is false. */
  const [reasoningOff, setReasoningOff] = useState(initial?.reasoningOff !== false);
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  // A model that searches on its provider's own side needs no third-party search key, and the
  // built-in search is then not offered beside it.
  const [nativeSearch, setNativeSearch] = useState(initial?.nativeSearch ?? false);
  const [filled, setFilled] = useState(false);
  /** What the public catalogue lists for this id: a hint beside the output field, never a value. */
  const [catalogueOutput, setCatalogueOutput] = useState<number | undefined>(undefined);
  /** What the person has already decided: an answer that arrives late never replaces it. */
  const touched = useRef({ efforts: false, inputs: false });
  const toggle = (list: string[], set: (next: string[]) => void, value: string) => {
    set(list.includes(value) ? list.filter((item) => item !== value) : [...list, value]);
  };
  const chooseInput = (kind: string) => {
    touched.current.inputs = true;
    toggle(inputs, setInputs, kind);
  };
  const chooseEffort = (level: string) => {
    touched.current.efforts = true;
    if (none) {
      setNone(false);
      setEfforts([level]);
      return;
    }
    const list = efforts ?? [];
    setEfforts(list.includes(level) ? list.filter((item) => item !== level) : [...list, level]);
  };
  const chooseNone = () => {
    touched.current.efforts = true;
    if (none) {
      setNone(false);
      setEfforts(undefined);
    } else {
      setNone(true);
      setEfforts([]);
    }
  };

  const name = id.trim();
  const contextTokens = parseTokens(context);
  const outputTokens = parseTokens(output);
  const contextBad = context.trim() !== "" && contextTokens === undefined;
  const outputBad = output.trim() !== "" && outputTokens === undefined;
  const clash = name !== "" && name !== initial?.id && listed.includes(name);
  const ready = name !== "" && !clash && !contextBad && !outputBad;

  /** What the fields are right now, for an answer that arrives after the person has typed. */
  const now = useRef({ context, output, efforts, inputs, none, touched });
  now.current = { context, output, efforts, inputs, none, touched };
  /** The id the catalogue was last asked about: it is asked once per id, not once per edit. */
  const asked = useRef<string | null>(null);
  /** The lookup as it is now. The effect reads it through this, so a re-render of the page behind
   *  the dialog neither cancels a question that is on its way nor asks the same id again. */
  const lookup = useRef(onLookup);
  lookup.current = onLookup;

  // What is known about an id is asked once for each id the person settles on, and only into a
  // field that is still empty when the answer comes: a field that was filled and then cleared
  // stays cleared, and a level or an input the person chose is never replaced.
  useEffect(() => {
    if (name.length < 3 || asked.current === name) return;
    asked.current = name;
    setCatalogueOutput(undefined);
    let alive = true;
    const timer = setTimeout(() => {
      void lookup.current(name).then((found) => {
        if (!alive || !found) return;
        const at = now.current;
        const chosen = at.touched.current;
        const levels = found.efforts;
        const kinds = found.inputs;
        const fillContext = !at.context.trim() && found.contextWindow !== undefined;
        const fillOutput = !at.output.trim() && found.maxOutput !== undefined;
        const fillEfforts = !chosen.efforts && !at.none && at.efforts === undefined && levels !== undefined;
        const fillInputs = !chosen.inputs && at.inputs.length === 0 && kinds !== undefined;
        const hint = found.catalogueMaxOutput !== undefined;
        const fills = fillContext || fillOutput || fillEfforts || fillInputs;
        if (!fills && !hint) return;
        if (fillContext) setContext(String(found.contextWindow));
        if (fillOutput) setOutput(String(found.maxOutput));
        if (fillEfforts && levels !== undefined) {
          if (levels.length === 0) setNone(true);
          else setEfforts(levels);
        }
        if (fillInputs && kinds !== undefined) setInputs(kinds);
        if (hint) setCatalogueOutput(found.catalogueMaxOutput);
        if (fills) setFilled(true);
      }).catch(() => undefined);
    }, 500);
    return () => { alive = false; clearTimeout(timer); };
  }, [name]);

  return (
    <CenterMorphModal open onOpenChange={(next) => { if (!next) onCancel(); }}>
      <CenterMorphModalContent
        ariaLabel={initial ? t("providersEditModel") : t("providersAddModel")}
        // A column of three: the title and the actions stay on the card and only the fields
        // between them scroll, so nothing slides under the close control and the card never grows
        // past the window.
        className="flex max-h-[min(46rem,calc(100dvh-7rem))] w-full max-w-lg flex-col border border-border bg-card p-0 shadow-elevation-high"
      >
        <div className="shrink-0 px-5 pt-5 pb-3 pr-14">
          <h3 className="text-subtitle font-medium text-foreground">{initial ? t("providersEditModel") : t("providersAddModel")}</h3>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-4" data-testid="provider-model-form">
          <div className="space-y-3">
            <Field label={t("providersModelId")}>
              <Input data-testid="provider-model-id" value={id} onChange={setId} error={clash} />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t("providersModelContext")} hint={contextTokens ? compactTokens(contextTokens) : t("providersModelTokensHint")}>
                <Input data-testid="provider-model-context" value={context} onChange={setContext} inputMode="numeric"
                  placeholder="128000" error={contextBad} />
              </Field>
              <Field label={t("providersModelOutput")} hint={outputTokens ? compactTokens(outputTokens) : t("providersModelTokensHint")}>
                <Input data-testid="provider-model-output" value={output} onChange={setOutput} inputMode="numeric"
                  placeholder={catalogueOutput !== undefined ? String(catalogueOutput) : "8192"} error={outputBad} />
                {/* What the public catalogue says is about this field alone, so it sits under it. */}
                {catalogueOutput !== undefined && output.trim() === "" ? (
                  <span data-testid="provider-model-output-catalogue" className="block text-caption text-tertiary">
                    {t("providersModelOutputCatalogue", { tokens: compactTokens(catalogueOutput) })}
                  </span>
                ) : null}
                {catalogueOutput !== undefined && outputTokens === catalogueOutput ? (
                  <span data-testid="provider-model-output-from-catalogue" className="block text-caption text-tertiary">
                    {t("providersModelOutputFromCatalogue")}
                  </span>
                ) : null}
              </Field>
            </div>
          </div>
          {clash ? <p data-testid="provider-model-clash" className="mt-1 text-caption text-pen-pink">{t("providersModelDuplicate")}</p> : null}
          {filled ? <p data-testid="provider-model-autofill" className="mt-1 text-caption text-tertiary">{t("providersModelAutoFill")}</p> : null}

          {/* A name and its choices in two columns, so a second line of choices starts where the
              first one did instead of at the dialog's edge. */}
          <div className="mt-4 grid gap-x-3 gap-y-3 sm:grid-cols-[7rem_minmax(0,1fr)]">
            <span className="pt-1 text-caption text-muted-foreground">{t("providersModelInputs")}</span>
            <div className="flex flex-wrap items-center gap-2">
              {MODEL_INPUTS.map((kind) => (
                <Choice key={kind} pressed={inputs.includes(kind)} name={`provider-model-input-${kind}`} onClick={() => chooseInput(kind)}>
                  {t(INPUT_LABEL[kind])}
                </Choice>
              ))}
              {inputs.length === 0 ? <span className="text-caption text-tertiary">{t("providersModelInputsUnset")}</span> : null}
            </div>
            <span className="pt-1 text-caption text-muted-foreground">{t("providersModelEfforts")}</span>
            <div data-testid="provider-model-efforts" className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                {/* Off is not a level but a choice of its own, so it comes first, before the least. */}
                <Choice pressed={reasoningOff} name="provider-model-effort-off" onClick={() => setReasoningOff((on) => !on)}>
                  {t("providersModelOffLevel")}
                </Choice>
                {MODEL_EFFORTS.map((level) => (
                  <Choice key={level} pressed={!none && (efforts ?? []).includes(level)} name={`provider-model-effort-${level}`} onClick={() => chooseEffort(level)}>
                    {t(EFFORT_LABEL[level])}
                  </Choice>
                ))}
                <Choice pressed={none} name="provider-model-effort-none" onClick={chooseNone}>
                  {t("providersModelNoReasoning")}
                </Choice>
                {!none && (efforts ?? []).length === 0 ? <span className="text-caption text-tertiary">{t("providersModelAllEfforts")}</span> : null}
              </div>
              <p className="text-caption text-tertiary">{t("providersModelEffortsHint")}</p>
            </div>
          </div>

          <div className="mt-4 flex items-center justify-between gap-2" data-testid="provider-model-enabled">
            <span className="text-caption text-muted-foreground">{t("providersModelEnabledLabel")}</span>
            <Switch checked={enabled} onCheckedChange={setEnabled} ariaLabel={t("providersModelEnabledLabel")} />
          </div>

          {SEARCHES_ITSELF_PROTOCOLS.has(protocol) ? (
            <div className="mt-2 flex items-center justify-between gap-2" data-testid="provider-model-native-search">
              <span className="text-caption text-muted-foreground">
                {t("providersModelNativeSearch")}
                <span className="block text-tertiary">{t("providersModelNativeSearchHint")}</span>
              </span>
              <Switch checked={nativeSearch} onCheckedChange={setNativeSearch} ariaLabel={t("providersModelNativeSearch")} />
            </div>
          ) : null}
        </div>
        <div className="flex shrink-0 justify-end gap-2 border-t border-border px-5 py-4">
          <Button variant="ghost" size="sm" onClick={onCancel}>{t("providersCancel")}</Button>
          <ActionButton size="sm" data-testid="provider-model-save" disabled={!ready}
            onAction={() => onSave({
              id: name,
              contextWindow: contextTokens,
              maxOutput: outputTokens,
              // The old single switch is kept in step with the inputs, for whatever still reads it.
              vision: inputs.includes("image"),
              // Nothing chosen is not a choice of "text only": it is left unsaid.
              inputs: inputs.length > 0 ? inputs : undefined,
              // Saved from the least to the most, whatever order they were chosen in; a model said
              // to have no levels saves an empty list, which is not the same as nothing said.
              efforts: none ? [] : efforts && efforts.length > 0 ? MODEL_EFFORTS.filter((level) => efforts.includes(level)) : undefined,
              // Saved as said only when the model refuses it; elsewhere the field stays absent and
              // the model may be asked not to reason.
              reasoningOff: reasoningOff ? undefined : false,
              enabled,
              // Saved as said only where it means something; elsewhere it stays off, so a profile
              // that changes format does not carry a switch nothing reads.
              nativeSearch: SEARCHES_ITSELF_PROTOCOLS.has(protocol) && nativeSearch,
            })}>
            {t("providersSave")}
          </ActionButton>
        </div>
      </CenterMorphModalContent>
    </CenterMorphModal>
  );
}

/**
 * A token count as a person may write it: `128000`, `128,000`, `128K` or `1.5M`. A suffix counts
 * in units of 1024, as the sizes model makers quote are counted (`128K` is 131072). Anything else
 * is not a count, and a field holding one cannot be saved.
 */
function parseTokens(text: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)\s*([km])?$/i.exec(text.trim().replace(/[,_\s]/g, ""));
  if (!match) return undefined;
  const scale = match[2]?.toLowerCase() === "k" ? 1024 : match[2]?.toLowerCase() === "m" ? 1024 * 1024 : 1;
  const tokens = Math.round(Number(match[1]) * scale);
  return Number.isFinite(tokens) && tokens > 0 ? tokens : undefined;
}

/** Why a model test failed, without the prefix the transport puts on it: the status is shown on its own. */
function reasonOf(error: string | undefined): string {
  return (error ?? "").replace(/^(?:\w+ )?HTTP \d+(?: from \S+)?:?\s*/i, "").trim();
}

/** 128000 reads as "128K" on a model row. */
function compactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${Math.round(tokens / 1_000_000)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}
