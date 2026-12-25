"use client";

/**
 * Extensions: the plugin marketplace, the plugins installed on this machine and the ones this
 * folder brings. A plugin is a package of what Nexon already extends with — MCP servers, skills,
 * commands, agents, hooks — so this page installs, switches on and removes packages; it runs
 * nothing itself.
 *
 * The marketplace is one public list: the plugins this app picks from public repositories and then
 * the public catalogue, drawn as a section per group with a flat list inside. Installing takes two
 * steps on purpose: what a plugin would bring is read first and shown, and only then is it written
 * to `~/.nexon/plugins/`. A plugin's MCP servers start programs, so the person sees what they are
 * about to get. There is no way to type a source of one's own any more (removed 2026-12-12): most
 * of what it could be pointed at could not be translated whole, and what was installed that way
 * before is still listed below, where it is switched on and off and removed.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { Info, LayoutGrid, RefreshCw, Search, SlidersHorizontal, X } from "lucide-react";
import { api, withoutAddressSecrets, type MarketplaceEntry, type PluginPreview, type PluginRow, type SearchEngineStatus, type SearchStatus } from "../../api";
import { announceExtensionsChanged } from "../../lib/extensions-changed";
import { useI18n } from "../../i18n";
import { cn } from "@/lib/utils";
import { Button } from "@/components/motion/button";
import { Alert, AlertContent, AlertDescription, AlertIcon, AlertTitle } from "@/components/motion/alert";
import { Switch } from "@/components/motion/switch";
import { CenterMorphModal, CenterMorphModalContent } from "@/components/motion/center-morph-modal";
import { MorphPopover, MorphPopoverContent, MorphPopoverTrigger } from "@/components/motion/popover-morph";
import { TooltipButton } from "@/components/tooltip-button";
import { ActionButton, Card, ConfirmButton, Empty, Input, Row, Value } from "../shared";
import { useSettingsStrings, type SettingsTranslate } from "../use-settings-strings";
import { DetailBody, FeaturedPluginHero, MarketRow, PluginIcon } from "./marketplace-cards";

type Contributes = { mcpServers: string[]; skills: string[]; commands: string[]; hooks: string[]; agents: string[] };

/** What a plugin brings, as the counts the page shows. */
function counts(row: Contributes, t: SettingsTranslate): string {
  return t("pluginsContributes", {
    servers: row.mcpServers.length,
    skills: row.skills.length,
    commands: row.commands.length,
    hooks: row.hooks.length,
    agents: row.agents.length,
  });
}

/** Agent files a plugin carries but does not offer, each line a file and its reason. */
function agentProblems(problems: string[] | undefined, t: SettingsTranslate, testId: string) {
  if (!problems || problems.length === 0) return null;
  return (
    <div className="space-y-1" data-testid={testId}>
      <p className="text-caption text-muted-foreground">{t("pluginsAgentProblems")}</p>
      <ul className="space-y-0.5">
        {problems.map((line) => (
          <li key={line} className="break-all font-mono text-caption text-tertiary">{line}</li>
        ))}
      </ul>
    </div>
  );
}

/** The built-in search engines, by the name each one is known under. */
const ENGINE_LABELS: Record<SearchEngineStatus["id"], string> = {
  anysearch: "AnySearch",
  exa: "Exa",
  parallel: "Parallel",
};

/**
 * The search that ships with Nexon: one switch, the source that answers first, and the keys of
 * each engine. With no key an engine is called anonymously, which is its free quota; the keys a
 * person adds are used in turn, and one that runs out of quota is left alone for a while. The page
 * is told how many keys are stored and how each is masked, never a key itself.
 *
 * These are the rows of the built-in card, not a card of their own: everything Nexon ships with
 * lives under one heading, and the name of this part is a line inside it.
 */
function WebSearchRows() {
  const { t } = useSettingsStrings();
  const [status, setStatus] = useState<SearchStatus | null>(null);
  /** Why the status could not be read; null while it is being read. */
  const [failure, setFailure] = useState<string | null>(null);
  /** Why the last change was refused. */
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** What is typed into each engine's key field; a stored key is never put back into it. */
  const [typed, setTyped] = useState<Record<string, string>>({});
  /** The key whose removal is being confirmed; one at a time. */
  const [asking, setAsking] = useState<string | null>(null);
  const [tested, setTested] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    let alive = true;
    void api.searchStatus()
      .then((data) => { if (alive) { setStatus(data); setFailure(null); } })
      .catch((error: unknown) => { if (alive) setFailure(error instanceof Error ? error.message : String(error)); });
    return () => { alive = false; };
  }, []);

  const run = async (action: () => Promise<void>): Promise<boolean> => {
    setBusy(true);
    setProblem(null);
    try {
      await action();
      return true;
    } catch (error: unknown) {
      setProblem(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const toggle = (on: boolean) => run(async () => {
    await api.saveSetting("websearch_enabled", on);
    setStatus(await api.searchStatus());
  });
  const addKey = (engine: string) => run(async () => {
    setStatus(await api.saveSearchEngineKey(engine, (typed[engine] ?? "").trim()));
    setTyped((old) => ({ ...old, [engine]: "" }));
  });
  const removeKey = (engine: string, keyId: string) => run(async () => {
    setStatus(await api.removeSearchEngineKey(engine, keyId));
    setAsking(null);
  });
  const test = () => run(async () => {
    const result = await api.testSearch();
    // A source that answered with nothing is not a failure, and it has no name to show: say so
    // in the page's own words instead of " answered with 0 results".
    setTested(!result.ok
      ? { ok: false, text: t("webSearchTestFailed", { message: result.message }) }
      : result.results === 0
        ? { ok: true, text: t("webSearchTestEmpty") }
        : { ok: true, text: t("webSearchTestOk", { engine: result.engine ?? "", count: result.results, ms: result.ms }) });
  });

  return (
    <>
      {failure ? (
        <Alert data-testid="websearch-failure" variant="destructive">
          <AlertIcon />
          <AlertContent>
            <AlertTitle>{t("toolsReadFailed")}</AlertTitle>
            <AlertDescription>{failure}</AlertDescription>
          </AlertContent>
        </Alert>
      ) : status === null ? null : (
        <>
          <Row label={t("webSearchEnabled")} hint={t("webSearchEnabledHint")}>
            <Switch
              checked={status.enabled}
              disabled={busy}
              ariaLabel={t("webSearchEnabled")}
              onCheckedChange={(on) => void toggle(on)}
            />
          </Row>
          <Row label={t("webSearchSource")} hint={t("webSearchEndpointNote")}>
            <span data-testid="websearch-source">
              <Value>
                {!status.enabled
                  ? t("webSearchSourceOff")
                  : status.endpoint.url ? t("webSearchSourceEndpoint") : t("webSearchSourceBuiltin")}
              </Value>
            </span>
          </Row>
          <Row
            label={t("networkTitle")}
            hint={status.network === undefined
              ? t("networkHintUnknown")
              : status.network.allowlist === null ? t("networkHintUnset") : t("networkHintSet")}
          >
            <span data-testid="network-allowlist">
              <Value>
                {status.network === undefined
                  ? t("networkUnknown")
                  : status.network.allowlist === null
                    ? t("networkOpen")
                    : status.network.allowlist.length === 0
                      ? t("networkClosed")
                      : t("networkListed", { hosts: status.network.allowlist.join(", ") })}
              </Value>
            </span>
          </Row>
          {status.quota ? (
            // The person's own endpoint is refused for its own reasons (a wrong key, its own
            // limit): saying "free quota used up" there would point at the wrong thing.
            status.quota.engine === "endpoint" ? (
              <Row label={t("webSearchQuotaEndpoint")} hint={t("webSearchEndpointNote")}>
                <span data-testid="websearch-quota" className="text-caption text-pen-pink">
                  {t("webSearchQuotaEndpointBody")}
                </span>
              </Row>
            ) : (
              <Row label={t("webSearchQuota")} hint={t("webSearchQuotaHint")}>
                <span data-testid="websearch-quota" className="text-caption text-pen-pink">
                  {t("webSearchQuotaBody", { engine: ENGINE_LABELS[status.quota.engine as SearchEngineStatus["id"]] ?? status.quota.engine })}
                </span>
              </Row>
            )
          ) : null}
          {/* A search that ended with nothing is the other thing the page must say: the reason is
              the source's own words, shown as text, never as something to act on. */}
          {status.failure ? (
            <Row label={t("webSearchFailure")} hint={t("webSearchFailureHint")}>
              <span data-testid="websearch-failure-reason" className="text-caption text-pen-pink">
                {t("webSearchFailureBody", {
                  source: status.failure.source === "endpoint"
                    ? t("webSearchSourceEndpoint")
                    : ENGINE_LABELS[status.failure.source as SearchEngineStatus["id"]] ?? status.failure.source,
                  reason: status.failure.reason,
                })}
              </span>
            </Row>
          ) : null}
          {status.engines.map((engine) => (
            <Row
              key={engine.id}
              label={ENGINE_LABELS[engine.id] ?? engine.id}
              hint={engine.keys.length > 0 ? t("webSearchKeysSaved", { count: engine.keys.length }) : t("webSearchEngineFree")}
            >
              <div className="flex flex-col items-end gap-2">
                <div className="flex items-center gap-2">
                  <Input
                    type="password"
                    data-testid={`websearch-key-${engine.id}`}
                    className="w-72"
                    value={typed[engine.id] ?? ""}
                    onChange={(value) => setTyped((old) => ({ ...old, [engine.id]: value }))}
                  />
                  <ActionButton
                    size="sm"
                    data-testid={`websearch-key-add-${engine.id}`}
                    disabled={busy || (typed[engine.id] ?? "").trim() === ""}
                    onAction={() => addKey(engine.id)}
                  >
                    {t("webSearchKeyAdd")}
                  </ActionButton>
                </div>
                {/* One chip per stored key: the mask is all the page ever sees, and removing one
                    asks first, because a key that is gone has to be typed again. */}
                {engine.keys.length > 0 ? (
                  <ul className="flex flex-wrap justify-end gap-1" data-testid={`websearch-keys-${engine.id}`}>
                    {engine.keys.map((stored) => {
                      const name = `${engine.id}:${stored.id}`;
                      return (
                        <li key={stored.id}>
                          <ConfirmButton
                            armed={asking === name}
                            label={stored.masked}
                            confirmLabel={t("webSearchKeyRemoveAsk")}
                            testId={`websearch-key-remove-${engine.id}-${stored.id}`}
                            confirmTestId={`websearch-key-remove-confirm-${engine.id}-${stored.id}`}
                            disabled={busy}
                            onArm={() => setAsking(name)}
                            onDisarm={() => setAsking(null)}
                            onConfirm={() => removeKey(engine.id, stored.id)}
                          />
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </div>
            </Row>
          ))}
          <Row label={t("webSearchTest")} hint={t("webSearchTestHint")}>
            <div className="flex items-center gap-2">
              {/* With the switch off the tool is not offered at all, so a test would only send a
                  query the person switched off; the service refuses it as well. */}
              <ActionButton size="sm" variant="outline" data-testid="websearch-test" disabled={busy || !status.enabled} onAction={test}>
                {t("webSearchTest")}
              </ActionButton>
              {tested ? (
                <span
                  data-testid="websearch-test-result"
                  className={tested.ok ? "text-caption text-tertiary" : "text-caption text-pen-pink"}
                >
                  {tested.text}
                </span>
              ) : null}
            </div>
          </Row>
        </>
      )}
      {problem && (
        <Alert data-testid="websearch-problem" variant="destructive">
          <AlertIcon />
          <AlertContent>
            <AlertTitle>{t("pluginsActionFailed")}</AlertTitle>
            <AlertDescription>{problem}</AlertDescription>
          </AlertContent>
        </Alert>
      )}
    </>
  );
}

/** The groups the sections are named after, in this order; what is not known here is shown by its own name and comes last. */
const GROUP_ORDER = ["developer-tools", "development", "productivity", "security", "utilities", "finance", "games"];
const GROUP_TEXT: Record<string, string> = {
  "developer-tools": "marketplaceCategoryDeveloperTools",
  development: "marketplaceCategoryDevelopment",
  productivity: "marketplaceCategoryProductivity",
  security: "marketplaceCategorySecurity",
  finance: "marketplaceCategoryFinance",
  games: "marketplaceCategoryGames",
  utilities: "marketplaceCategoryUtilities",
};
const GROUP_HINT: Record<string, string> = {
  "developer-tools": "marketplaceCategoryDeveloperToolsHint",
  development: "marketplaceCategoryDevelopmentHint",
  productivity: "marketplaceCategoryProductivityHint",
  security: "marketplaceCategorySecurityHint",
  finance: "marketplaceCategoryFinanceHint",
  games: "marketplaceCategoryGamesHint",
  utilities: "marketplaceCategoryUtilitiesHint",
};

const SURFACE_FILTER_KEYS: Array<{ id: string; labelKey: string }> = [
  { id: "skills", labelKey: "marketplaceSurfaceSkills" },
  { id: "commands", labelKey: "marketplaceSurfaceCommands" },
  { id: "agents", labelKey: "marketplaceSurfaceAgents" },
  { id: "hooks", labelKey: "marketplaceSurfaceHooks" },
  { id: "mcp", labelKey: "marketplaceSurfaceMcp" },
  { id: "runtime", labelKey: "marketplaceSurfaceRuntime" },
];

const SURFACE_LABEL_KEYS: Record<string, string> = {
  skills: "marketplaceSurfaceSkills",
  commands: "marketplaceSurfaceCommands",
  agents: "marketplaceSurfaceAgents",
  hooks: "marketplaceSurfaceHooks",
  mcp: "marketplaceSurfaceMcp",
  runtime: "marketplaceSurfaceRuntime",
};

/** The catalogue's own names for its categories, by the group they belong to. */
const CATEGORY_GROUP: Record<string, string> = {
  "developer-tools": "developer-tools",
  development: "development",
  productivity: "productivity",
  security: "security",
  finance: "finance",
  "游戏/3D": "games",
  utilities: "utilities",
};

/** Past this many rows a section shows only the first ones until it is opened up. */
const COLLAPSE_AT = 8;

/** How long an update check stands: opening the page again is not a reason to ask upstream again. */
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

/** What the details panel is showing: an entry of the marketplace, on its way in or on its way up. */
type Detail = { entry: MarketplaceEntry; mode: "install" | "update" };
type ExtensionsTab = "market" | "installed";

/** The group a plugin's section is named after: one of the known categories, or its own name. */
function groupOf(entry: MarketplaceEntry): string {
  return CATEGORY_GROUP[entry.category] ?? entry.category;
}

export function ExtensionsPage({
  variant = "settings",
  onClose,
}: {
  variant?: "settings" | "page";
  onClose?: () => void;
} = {}) {
  const { t } = useSettingsStrings();
  const { locale } = useI18n();
  const [tab, setTab] = useState<ExtensionsTab>("market");
  const [surfaceFilter, setSurfaceFilter] = useState<string>("all");
  const [useNpmMirror, setUseNpmMirror] = useState<boolean>(false);
  const [plugins, setPlugins] = useState<PluginRow[] | null>(null);
  /** Why the list could not be read; null while it is being read for the first time. */
  const [failure, setFailure] = useState<string | null>(null);
  /** The marketplace; null while it is being read. */
  const [marketplace, setMarketplace] = useState<MarketplaceEntry[] | null>(null);
  /** How the reading of the public catalogue went. */
  const [catalogue, setCatalogue] = useState<{ fetchedAt: number | null; failure: string | null }>({ fetchedAt: null, failure: null });
  /** Why the marketplace itself could not be read. */
  const [marketplaceFailure, setMarketplaceFailure] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  /** Whether an update check is running, and whether the last one reached the upstream repositories. */
  const [checking, setChecking] = useState(false);
  const [unreachable, setUnreachable] = useState(false);
  /** What is typed into the marketplace's search. */
  const [query, setQuery] = useState("");
  /** Which long sections are opened up; they are closed until the person opens them. */
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  /** The details panel: what it was opened for, what was read from upstream, and why nothing could be. */
  const [detail, setDetail] = useState<Detail | null>(null);
  const [preview, setPreview] = useState<PluginPreview | null>(null);
  const [previewFailure, setPreviewFailure] = useState<string | null>(null);
  /** The plugin whose removal is being confirmed; one at a time. */
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** Bumped to read the lists again, after a change the service accepted. */
  const [again, setAgain] = useState(0);
  // Every change this page made is told to the page at large: the composer reads the skills and
  // commands its `/` offers once per conversation, and an open conversation then offers what
  // changed without being reopened.
  const announced = useRef(again);
  useEffect(() => {
    if (announced.current === again) return;
    announced.current = again;
    announceExtensionsChanged();
  }, [again]);
  /** Whether the page already asked upstream on its own; the button is the way to ask again sooner. */
  const autoChecked = useRef(false);
  /** The list of installed plugins, which the header's manage button leads to. */
  const manageRef = useRef<HTMLDivElement>(null);

  const readMarketplace = async (refresh: boolean) => {
    const data = refresh ? await api.refreshMarketplace(locale) : await api.marketplace(locale);
    setMarketplace(data.entries);
    setCatalogue(data.catalogue);
    setMarketplaceFailure(null);
  };

  useEffect(() => {
    let alive = true;
    void api.settings()
      .then((data) => {
        if (!alive) return;
        setUseNpmMirror(data.values.mcp_npm_registry === "npmmirror");
      })
      .catch(() => undefined);
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    let alive = true;
    void api.plugins()
      .then((data) => { if (alive) { setPlugins(data.plugins); setFailure(null); } })
      .catch((error: unknown) => { if (alive) setFailure(error instanceof Error ? error.message : String(error)); });
    void api.marketplace(locale)
      .then((data) => {
        if (!alive) return;
        setMarketplace(data.entries);
        setCatalogue(data.catalogue);
        setMarketplaceFailure(null);
      })
      .catch((error: unknown) => { if (alive) setMarketplaceFailure(error instanceof Error ? error.message : String(error)); });
    return () => { alive = false; };
  }, [again, locale]);

  const checkUpdates = async (): Promise<boolean> => {
    setChecking(true);
    try {
      // A repository that did not answer is not a failure of the page: the states stay as they
      // were and the page says so, instead of the list turning into an error.
      setUnreachable(!(await api.checkPluginUpdates()).ok);
      await readMarketplace(false);
      return true;
    } catch (error: unknown) {
      setProblem(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    // An installed entry is compared with upstream when the page opens, at most every six hours:
    // the update is shown here and nowhere else, so there is nothing to gain from asking sooner.
    if (autoChecked.current || marketplace === null) return;
    const installed = marketplace.filter((entry) => entry.installed !== null);
    if (installed.length === 0) return;
    const oldest = Math.min(...installed.map((entry) => entry.update?.checkedAt ?? 0));
    if (Date.now() - oldest < CHECK_EVERY_MS) return;
    // Set before asking: a repository that never answers must not turn the list into a loop.
    autoChecked.current = true;
    void checkUpdates();
  }, [marketplace]);

  const run = async (action: () => Promise<void>): Promise<boolean> => {
    setBusy(true);
    setProblem(null);
    try {
      await action();
      return true;
    } catch (error: unknown) {
      setProblem(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setBusy(false);
    }
  };

  /** Opens the details and reads what the entry's source holds; a read that fails is said inside the panel. */
  const openDetail = async (target: Detail) => {
    setDetail(target);
    setPreview(null);
    setPreviewFailure(null);
    setBusy(true);
    try {
      const data = await api.previewMarketplacePlugin(target.entry.id);
      setPreview({
        manifest: data.manifest,
        files: data.files,
        contributes: data.contributes,
        agentProblems: data.agentProblems,
        digest: data.digest,
        ...(Array.isArray(data.runtimePermissionDelta) && data.runtimePermissionDelta.length > 0
          ? { runtimePermissionDelta: data.runtimePermissionDelta }
          : {}),
        ...(data.runtimeAdded === true ? { runtimeAdded: true } : {}),
      });
    } catch (error: unknown) {
      setPreviewFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  const closeDetail = () => {
    setDetail(null);
    setPreview(null);
    setPreviewFailure(null);
  };
  /** Installs what the details showed. A refusal is said inside the details, where the person is looking. */
  const confirmDetail = async (): Promise<boolean> => {
    if (!detail || !preview) return false;
    setBusy(true);
    try {
      // The digest is what binds this step to what was shown: a source that changed in between is
      // refused, so what is installed is what was read.
      await api.installMarketplacePlugin(detail.entry.id, preview.digest);
      closeDetail();
      setAgain((count) => count + 1);
      return true;
    } catch (error: unknown) {
      setPreviewFailure(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setBusy(false);
    }
  };

  // Two groups, each already in the order the service gave: what the person installed, then what
  // this folder brings. A heading is drawn only when both are present: one group needs no label.
  const pluginIconByName = new Map<string, string>();
  for (const entry of marketplace ?? []) {
    if (entry.icon) pluginIconByName.set(entry.id, entry.icon);
  }
  const ownPlugins = (plugins ?? []).filter((row) => row.scope !== "project");
  const folderPlugins = (plugins ?? []).filter((row) => row.scope === "project");
  const pluginRow = (row: PluginRow) => {
    const own = row.scope !== "project";
    const meta = row.interface;
    const shownName = meta?.displayName ?? row.name;
    const brand = meta?.brandColor && /^#[0-9a-fA-F]{3,8}$/.test(meta.brandColor) ? meta.brandColor : undefined;
    // An address an older install recorded may still carry credentials: it is shown without them.
    const source = withoutAddressSecrets(row.source) ?? row.source;
    const hint = [
      row.blocked || meta?.shortDescription || meta?.description || row.description || source,
      meta?.developerName || meta?.category
        ? [meta.developerName, meta.category].filter(Boolean).join(" · ")
        : null,
      own ? null : t("sourceProject"),
    ]
      .filter((part): part is string => Boolean(part))
      .join(" · ");
    return (
      <Row key={`${row.scope}:${row.name}`} hint={hint} label={
        <span className="flex items-center gap-2">
          {brand ? <span className="h-6 w-1 shrink-0 rounded-full" style={{ backgroundColor: brand }} aria-hidden="true" /> : null}
          <PluginIcon name={row.name} icon={meta?.logo ?? meta?.composerIcon ?? pluginIconByName.get(row.name)} size="row" />
          <span className="flex flex-wrap items-baseline gap-1.5">
            <span>{shownName}</span>
            {shownName !== row.name ? <span className="text-caption text-tertiary">{row.name}</span> : null}
            <span className="text-caption text-tertiary">{row.version}</span>
          </span>
        </span>
      }>
        <div className="flex flex-col items-end gap-2">
          <div className="flex items-center gap-2">
            {meta?.defaultPrompt ? (
              <Button
                size="sm"
                variant="outline"
                data-testid={`plugin-use-prompt-${row.name}`}
                onClick={() => window.dispatchEvent(new CustomEvent("nexon:composer-fill", { detail: { prompt: meta.defaultPrompt } }))}
              >
                {t("pluginsUsePrompt")}
              </Button>
            ) : null}
            {/* The counts are what is loaded right now, and a plugin that is switched off loads
                nothing: to count it here would read as a plugin that brings nothing at all. */}
            <Value>{row.blocked ? t("stateBlocked") : !row.enabled ? t("marketplaceStateOff") : counts(row.contributes, t)}</Value>
            {own && (
              <>
                <Switch
                  checked={row.enabled}
                  disabled={busy}
                  ariaLabel={t("pluginsEnabled", { name: row.name })}
                  onCheckedChange={(on) => run(async () => {
                    await api.setPluginEnabled(row.name, on);
                    setAgain((count) => count + 1);
                  })}
                />
                <ConfirmButton
                  armed={asking === row.name}
                  label={t("pluginsUninstall")}
                  confirmLabel={t("pluginsUninstallAsk")}
                  testId={`plugin-uninstall-${row.name}`}
                  confirmTestId={`plugin-uninstall-confirm-${row.name}`}
                  disabled={busy}
                  onArm={() => setAsking(row.name)}
                  onDisarm={() => setAsking(null)}
                  onConfirm={() => run(async () => {
                    await api.removePlugin(row.name);
                    setAsking(null);
                    setAgain((count) => count + 1);
                  })}
                />
              </>
            )}
          </div>
          {/* A plugin that brings an agent file it cannot offer says which and why: the count
              alone would look as if the file were never there. */}
          {agentProblems(row.problems, t, `plugin-problems-${row.name}`)}
        </div>
      </Row>
    );
  };

  // One line for the header: when the installed entries were last compared with upstream. Nothing
  // is compared while nothing is installed, so then there is nothing to say.
  const installedEntries = (marketplace ?? []).filter((entry) => entry.installed !== null);
  const checkedAt = installedEntries.map((entry) => entry.update?.checkedAt ?? 0);
  const checkedText = installedEntries.length === 0
    ? ""
    : checkedAt.every((at) => at === 0)
      ? t("marketplaceNeverChecked")
      : t("marketplaceChecked", { time: new Date(Math.max(...checkedAt)).toLocaleString() });

  // The public entries, narrowed by the search and surface filter and then grouped into sections.
  const wanted = query.trim().toLowerCase();
  const listed = marketplace ?? [];
  const featuredPicks = useMemo(() => listed.filter((entry) => entry.origin === "pick"), [listed]);
  const filtering = wanted !== "" || surfaceFilter !== "all";
  const sections = useMemo(() => {
    const byGroup = new Map<string, MarketplaceEntry[]>();
    for (const entry of listed) {
      if (wanted !== "" && !entry.name.toLowerCase().includes(wanted)
        && !entry.id.toLowerCase().includes(wanted)
        && !entry.description.toLowerCase().includes(wanted)) {
        continue;
      }
      if (surfaceFilter !== "all" && !entry.surfaces.includes(surfaceFilter as MarketplaceEntry["surfaces"][number])) {
        continue;
      }
      const group = groupOf(entry);
      const list = byGroup.get(group) ?? [];
      list.push(entry);
      byGroup.set(group, list);
    }
    const rank = (group: string) => {
      const index = GROUP_ORDER.indexOf(group);
      return index === -1 ? GROUP_ORDER.length : index;
    };
    return [...byGroup.entries()].sort(([a], [b]) => rank(a) - rank(b));
  }, [listed, wanted, surfaceFilter]);
  const shownCount = sections.reduce((sum, [, entries]) => sum + entries.length, 0);
  const installedCount = plugins?.length ?? 0;
  // What a row says about where a plugin is from: one this app picked, or one of the catalogue.
  const itemLabels = {
    install: t("pluginsInstallConfirm"),
    add: t("marketplaceAdd"),
    details: t("marketplaceDetails"),
    featured: t("marketplaceFeatured"),
    update: t("marketplaceUpdate"),
    updateAvailable: t("marketplaceUpdateAvailable"),
    installed: t("marketplaceInstalled"),
    source: t("marketplaceSourcePublic"),
    pick: t("marketplaceSourcePick"),
  };
  const itemActions = {
    onOpen: (entry: MarketplaceEntry) => void openDetail({ entry, mode: entry.installed ? "update" : "install" }),
    onInstall: (entry: MarketplaceEntry) => void openDetail({ entry, mode: "install" }),
    onUpdate: (entry: MarketplaceEntry) => void openDetail({ entry, mode: "update" }),
    onToggle: (entry: MarketplaceEntry, on: boolean) => run(async () => {
      await api.setPluginEnabled(entry.id, on);
      setAgain((count) => count + 1);
    }),
  };
  const toggleSection = (group: string) => setExpanded((old) => ({ ...old, [group]: !(old[group] ?? false) }));
  const surfaceLabel = (surface: string) => {
    const key = SURFACE_LABEL_KEYS[surface];
    return key ? t(key) : surface;
  };

  const detailEntry = detail?.entry ?? null;
  const detailName = preview?.manifest.name ?? detailEntry?.name ?? "";
  const confirmLabel = detail?.mode === "update" ? t("marketplaceUpdate") : t("pluginsInstallConfirm");

  return (
    <div className="space-y-5">
      {/* Header: title + segmented toggle (Marketplace / Installed) */}
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          {variant === "page" ? (
            <LayoutGrid className="size-icon-m shrink-0 text-foreground" aria-hidden="true" />
          ) : null}
          <h2
            data-testid="marketplace-title"
            className={cn(
              "text-title font-semibold text-foreground",
              variant === "page" && "font-serif",
            )}
          >
            {t("cardMarketplace")}
          </h2>
          <TooltipButton
            label={t("marketplaceRefresh")}
            variant="ghost"
            size="icon"
            data-testid="marketplace-refresh"
            disabled={busy}
            aria-busy={refreshing}
            onClick={() => {
              // Reading the catalogue again changes nothing on this machine, so it must not take
              // the page's `busy`: that dims every row's action at once, which reads as a blink
              // across the whole list. A second press while one read is running is dropped.
              if (refreshing) return;
              setRefreshing(true);
              setProblem(null);
              void readMarketplace(true)
                .catch((error: unknown) => { setProblem(error instanceof Error ? error.message : String(error)); })
                .finally(() => { setRefreshing(false); });
            }}
            className="size-7 rounded-full text-muted-foreground hover:text-foreground"
          >
            {/* One icon that turns while the read runs: swapping it for a spinner remounts the
                button's content and the button blinks with it. */}
            <RefreshCw
              className={cn("size-3.5", refreshing && "animate-spin motion-reduce:animate-none")}
              aria-hidden="true"
            />
          </TooltipButton>
        </div>
        <div className="flex items-center gap-2">
          <div
            role="tablist"
            aria-label={t("cardMarketplace")}
            className="inline-flex items-center rounded-full border border-border bg-sidebar p-0.5"
          >
            <Button
              type="button"
              role="tab"
              size="sm"
              variant="ghost"
              aria-selected={tab === "market"}
              data-testid="marketplace-tab-market"
              onClick={() => setTab("market")}
              className={cn(
                "h-7 rounded-full px-3 text-caption font-medium transition-colors",
                tab === "market"
                  ? "bg-background text-foreground shadow-elevation-low hover:bg-background"
                  : "text-muted-foreground hover:bg-transparent hover:text-foreground",
              )}
            >
              {t("marketplaceTabMarket")}
            </Button>
            <Button
              type="button"
              role="tab"
              size="sm"
              variant="ghost"
              aria-selected={tab === "installed"}
              data-testid="marketplace-manage"
              onClick={() => setTab("installed")}
              className={cn(
                "h-7 gap-1.5 rounded-full px-3 text-caption font-medium transition-colors",
                tab === "installed"
                  ? "bg-background text-foreground shadow-elevation-low hover:bg-background"
                  : "text-muted-foreground hover:bg-transparent hover:text-foreground",
              )}
            >
              <span>{t("marketplaceTabInstalled")}</span>
              {installedCount > 0 ? (
                <span className="tabular-nums text-[11px] text-tertiary">{installedCount}</span>
              ) : null}
            </Button>
          </div>
          {onClose ? (
            <TooltipButton
              label={t("close")}
              variant="ghost"
              size="icon"
              data-testid="plugins-view-close"
              onClick={onClose}
              className="size-8 rounded-full"
            >
              <X className="size-icon-s" aria-hidden="true" />
            </TooltipButton>
          ) : null}
        </div>
      </header>

      {tab === "market" ? (
        <div className="space-y-6" role="tabpanel" data-testid="marketplace-panel">
          {/* Full-width search bar with right-side filter popover */}
          <div className="flex items-center gap-2">
            <Input
              data-testid="marketplace-search"
              className="min-w-0 flex-1"
              classNames={{ field: "h-10 rounded-full bg-sidebar/60 px-3.5", input: "text-body" }}
              leftIcon={<Search className="size-icon-s text-tertiary" aria-hidden="true" />}
              rightIcon={query ? (
                <TooltipButton
                  label={t("marketplaceFilterReset")}
                  variant="ghost"
                  size="icon"
                  onClick={() => setQuery("")}
                  className="size-6 rounded-full text-tertiary hover:text-foreground"
                >
                  <X className="size-3.5" aria-hidden="true" />
                </TooltipButton>
              ) : undefined}
              aria-label={t("marketplaceSearch")}
              placeholder={t("marketplaceSearch")}
              value={query}
              onChange={setQuery}
            />
            <MorphPopover>
              <MorphPopoverTrigger>
                <Button
                  type="button"
                  variant={surfaceFilter !== "all" ? "secondary" : "outline"}
                  size="icon"
                  data-testid="marketplace-filter"
                  aria-label={t("marketplaceFilter")}
                  className="size-10 shrink-0 rounded-full"
                >
                  <SlidersHorizontal className="size-icon-s" aria-hidden="true" />
                </Button>
              </MorphPopoverTrigger>
              <MorphPopoverContent align="end" className="w-60 space-y-3 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-caption font-medium text-foreground">{t("marketplaceFilter")}</span>
                  {surfaceFilter !== "all" ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setSurfaceFilter("all")}
                      className="h-6 px-2 text-caption text-muted-foreground"
                    >
                      {t("marketplaceFilterReset")}
                    </Button>
                  ) : null}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant={surfaceFilter === "all" ? "primary" : "outline"}
                    onClick={() => setSurfaceFilter("all")}
                    className="h-7 rounded-full px-2.5 text-caption"
                  >
                    {t("marketplaceFilterAll")}
                  </Button>
                  {SURFACE_FILTER_KEYS.map((item) => (
                    <Button
                      key={item.id}
                      type="button"
                      size="sm"
                      variant={surfaceFilter === item.id ? "primary" : "outline"}
                      data-testid={`marketplace-filter-${item.id}`}
                      onClick={() => setSurfaceFilter(item.id)}
                      className="h-7 rounded-full px-2.5 text-caption"
                    >
                      {t(item.labelKey)}
                    </Button>
                  ))}
                </div>
                <div className="flex items-start justify-between gap-2 border-t border-border pt-3">
                  <div className="min-w-0">
                    <p className="text-caption font-medium text-foreground">{t("mcpNpmMirror")}</p>
                    <p className="mt-0.5 text-[11px] leading-snug text-tertiary">{t("mcpNpmMirrorHint")}</p>
                  </div>
                  <Switch
                    checked={useNpmMirror}
                    disabled={busy}
                    ariaLabel={t("mcpNpmMirror")}
                    data-testid="mcp-npm-mirror"
                    onCheckedChange={(on) => {
                      setUseNpmMirror(on);
                      void run(async () => {
                        await api.saveSetting("mcp_npm_registry", on ? "npmmirror" : "");
                      }).then((ok) => {
                        if (!ok) setUseNpmMirror(!on);
                      });
                    }}
                  />
                </div>
              </MorphPopoverContent>
            </MorphPopover>
          </div>

          <p className="flex items-center gap-2 text-caption text-muted-foreground">
            <Info className="size-3.5 shrink-0 text-tertiary" aria-hidden="true" />
            <span>{t("marketplaceLiveNote")}</span>
          </p>

          {catalogue.failure !== null ? (
            <p data-testid="marketplace-stale" className="text-caption text-pen-orange">
              {t("marketplaceCatalogueStale")} {catalogue.failure}
            </p>
          ) : null}
          {unreachable ? (
            <p data-testid="marketplace-unreachable" className="text-caption text-pen-pink">{t("marketplaceUnreachable")}</p>
          ) : null}
          {marketplaceFailure ? (
            <Alert data-testid="marketplace-failure" variant="destructive">
              <AlertIcon />
              <AlertContent>
                <AlertTitle>{t("toolsReadFailed")}</AlertTitle>
                <AlertDescription>{marketplaceFailure}</AlertDescription>
              </AlertContent>
            </Alert>
          ) : null}

          {!filtering && featuredPicks.length > 0 ? (
            <FeaturedPluginHero
              entries={featuredPicks}
              busy={busy}
              labels={itemLabels}
              surfaceLabel={surfaceLabel}
              useName={(entry) => t("pluginsEnabled", { name: entry.name })}
              actions={itemActions}
            />
          ) : null}

          {marketplace === null ? null : shownCount === 0 ? (
            <Empty>{t("marketplaceNoMatch")}</Empty>
          ) : (
            <div className="space-y-7">
              {sections.map(([group, entries]) => {
                const open = expanded[group] ?? false;
                const shown = open || entries.length <= COLLAPSE_AT ? entries : entries.slice(0, COLLAPSE_AT);
                const hintKey = GROUP_HINT[group];
                return (
                  <section key={group} data-testid={`marketplace-group-${group}`} className="space-y-3">
                    <div className="flex items-end justify-between gap-3 px-1">
                      <div className="min-w-0">
                        <h3 className="text-subtitle font-semibold text-foreground">
                          {GROUP_TEXT[group] !== undefined ? t(GROUP_TEXT[group] ?? group) : (group || t("marketplaceCategoryOther"))}
                        </h3>
                        <p className="mt-0.5 text-caption text-muted-foreground">
                          {hintKey ? t(hintKey) : t("marketplaceCategoryOtherHint")}
                        </p>
                      </div>
                      {entries.length > COLLAPSE_AT ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          data-testid={`marketplace-group-${group}-toggle`}
                          className="h-7 shrink-0 px-2 text-caption text-tertiary hover:text-foreground"
                          onClick={() => toggleSection(group)}
                        >
                          {open ? t("marketplaceCollapse") : t("marketplaceShowMore", { count: entries.length - COLLAPSE_AT })}
                        </Button>
                      ) : null}
                    </div>
                    <div className="grid grid-cols-1 gap-x-4 gap-y-1.5 md:grid-cols-2">
                      {shown.map((entry) => (
                        <MarketRow
                          key={entry.id}
                          entry={entry}
                          busy={busy}
                          labels={itemLabels}
                          useName={t("pluginsEnabled", { name: entry.name })}
                          actions={itemActions}
                        />
                      ))}
                    </div>
                  </section>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div ref={manageRef} role="tabpanel" data-testid="marketplace-installed-panel" className="space-y-4">
          <Card
            title={t("cardPlugins")}
            actions={
              <>
                {checkedText ? (
                  <span data-testid="marketplace-checked" className="text-caption text-tertiary">{checkedText}</span>
                ) : null}
                <ActionButton
                  size="sm"
                  variant="outline"
                  data-testid="marketplace-check"
                  disabled={busy || checking || installedEntries.length === 0}
                  loadingText={t("marketplaceChecking")}
                  onAction={checkUpdates}
                >
                  {t("marketplaceCheck")}
                </ActionButton>
              </>
            }
          >
            {failure ? (
              <Alert data-testid="plugins-failure" variant="destructive">
                <AlertIcon />
                <AlertContent>
                  <AlertTitle>{t("toolsReadFailed")}</AlertTitle>
                  <AlertDescription>{failure}</AlertDescription>
                </AlertContent>
              </Alert>
            ) : plugins === null ? null : plugins.length === 0 ? <Empty>{t("pluginsEmpty")}</Empty> : (
              <>
                {ownPlugins.length > 0 ? (
                  <>
                    {folderPlugins.length > 0 ? <div className="px-4 py-2 text-caption text-tertiary">{t("pluginsScopeUser")}</div> : null}
                    {ownPlugins.map(pluginRow)}
                  </>
                ) : null}
                {folderPlugins.length > 0 ? (
                  <>
                    {ownPlugins.length > 0 ? <div className="px-4 py-2 text-caption text-tertiary">{t("pluginsScopeProject")}</div> : null}
                    {folderPlugins.map(pluginRow)}
                  </>
                ) : null}
              </>
            )}
          </Card>
        </div>
      )}

      {detail ? (
        <CenterMorphModal open onOpenChange={(next) => { if (!next) closeDetail(); }}>
          <CenterMorphModalContent
            ariaLabel={detailName || t("pluginsPreview")}
            className="w-full max-w-lg border border-border bg-card p-0 shadow-elevation-high"
          >
            <div className="flex items-start gap-3 p-5 pb-4 pr-12">
              <PluginIcon name={detailEntry?.id ?? detailName} icon={detailEntry?.icon} />
              <div className="min-w-0 flex-1">
                <h3 data-testid="plugin-detail-title" className="text-subtitle font-medium text-foreground">
                  {preview
                    ? t("pluginsPreviewTitle", { name: preview.manifest.name, version: preview.manifest.version })
                    : detailName || t("pluginsPreview")}
                </h3>
                {/* What the plugin is, in the page's language: the card's own text. The manifest's
                    description is written in its author's language and stands in only when the
                    entry has none. */}
                <p className="mt-1 text-caption text-tertiary">
                  {detailEntry?.description || preview?.manifest.description}
                </p>
                {/* The repository's own page for the plugin, in the system browser: where it comes
                    from is part of deciding whether to install it. */}
                {detailEntry?.homepage !== undefined ? (
                  <a
                    href={detailEntry.homepage}
                    target="_blank"
                    rel="noreferrer"
                    data-testid={`marketplace-upstream-${detailEntry.id}`}
                    className="mt-1 inline-block text-caption text-tertiary underline-offset-2 hover:text-foreground hover:underline"
                  >
                    {t("marketplaceUpstream")} ↗
                  </a>
                ) : null}
              </div>
            </div>
            <div className="max-h-[55vh] overflow-y-auto px-5 pb-4">
              <DetailBody
                preview={preview}
                failure={previewFailure}
                labels={{
                  loading: t("marketplaceLoading"),
                  servers: t("pluginsPreviewRuns"),
                  hooks: t("pluginsPreviewHooks"),
                  agentProblems: t("pluginsAgentProblems"),
                  files: (count: number) => t("pluginsFiles", { count }),
                }}
                t={t}
              />
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-3">
              {/* After a refusal the details have to be opened again to read the source anew:
                  installing from what was shown before would decide nothing. */}
              <ActionButton
                size="sm"
                data-testid="plugin-install"
                disabled={busy || preview === null || previewFailure !== null}
                onAction={confirmDetail}
              >
                {confirmLabel}
              </ActionButton>
              <Button variant="outline" size="sm" data-testid="plugin-preview-cancel" disabled={busy} onClick={closeDetail}>
                {t("pluginsCancel")}
              </Button>
            </div>
          </CenterMorphModalContent>
        </CenterMorphModal>
      ) : null}

      {problem && (
        <Alert data-testid="plugins-problem" variant="destructive">
          <AlertIcon />
          <AlertContent>
            <AlertTitle>{t("pluginsActionFailed")}</AlertTitle>
            <AlertDescription>{problem}</AlertDescription>
          </AlertContent>
        </Alert>
      )}
    </div>
  );
}

/** Web search and the network allowlist, on their own capability page. */
export function WebNetworkPage() {
  const { t } = useSettingsStrings();
  return (
    <Card title={t("cardWebSearch")}>
      <div className="px-4 py-2.5 text-body font-semibold text-foreground">{t("cardBuiltin")}</div>
      <WebSearchRows />
    </Card>
  );
}
