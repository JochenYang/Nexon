import http from "node:http";
import { isBackgroundTaskId, TASK_ID_PATTERN, type BackgroundTaskRecord } from "./tasks.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  SessionStore, atomicWriteJson, checkWorkdirPath, loadSettings, loadEffectiveSettings, saveSettings, nexonHome, isQuarantined, isTrusted,
  trustedFolders, isScratch, sameFolder, trustFolder, withFileLock, disabledTools, enabledSkills, canonicalPath, clearProjectSettingOverride,
  type SessionRecord,
} from "./session.js";
import { BRANCH_SUMMARY_FILE } from "./compact.js";
import { HandoffError, makeHandoffRecord } from "./handoff.js";
import { ONBOARDING_REVISION, reviewSeconds, validateSettingValue, workModeOnboardingDue } from "./settings-schema.js";
import { CodeReviewRequestError, CodeReviewService } from "./code-review/service.js";
import type { FetchLike, PlatformId } from "./code-review/types.js";
import { createSideSession, forkSession, ForkError } from "./fork.js";
import { branchOriginOf, buildSessionTree, setSessionBranchLabel, type BranchOrigin, type SessionTreeProjection } from "./branch-tree.js";
import {
  compareBackgroundWork, projectBackgroundWork, summarizeBackgroundWork,
  type BackgroundWorkItem, type BackgroundWorkSummary,
} from "./background-work.js";
import {
  WorklineError, addSpaceArtifact, addSpaceSession, createSpace, getSpaceContext, listSpaceArtifacts,
  listSpaces, removeSpaceArtifact, removeSpaceSession, spaceBundle, spacesNeedingTidy, tidySpaceContext,
  updateSpace, writeSpaceContext,
} from "./workline.js";
import {
  AssistantBackupError, createAssistantBackup, listAssistantBackups, restoreAssistantBackup,
} from "./assistant-backup.js";
import { Transcript } from "./transcript.js";
import { CoordinatorTaskService, TaskError } from "./coordinator-tasks.js";
import { overlapMessage, workdirOverlapsHome } from "./unattended.js";
import { MemoryStore, MemoryError, redactSecrets } from "./memory.js";
import {
  MemoryLedgerStore, LedgerError, ledgerReviewRequest, resolveLedgerKind,
  type LedgerReviewer, type LedgerStatus,
} from "./memory-ledger.js";
import { ASSISTANT_NAME } from "./prompt.js";
import { DEFAULT_AUTO_COMPACT_PERCENT } from "./agent.js";
import { Scheduler, ScheduleError, type ScheduledRunDelivery, type TaskCompletionNotice } from "./scheduler.js";
import { AutomationManager, AutomationError } from "./automations.js";
import { SessionController, formatScheduledRunContext, gitRoot } from "./controller.js";
import { aggregateUsage, normalizeUsageRange } from "./usage.js";
import { TeamService } from "./team-service.js";
import { TeamError, readTeamStore, type TeamLink } from "./team.js";
import { readGlobalInstructions, updateGlobalInstructions } from "./instructions.js";
import { Terminal } from "./terminal.js";
import { PtyTerminal, listShells, ptyAvailable, type TerminalListener } from "./pty.js";
import * as gitOps from "./git.js";
import { maybeAutoCleanTrash } from "./gc.js";
import { insideRoot } from "./boundary.js";
import { chooseFileWithApp, closeFileAppsHelper, isExecutableFilePath, isMacAppBundlePath, openFileWithApp, queryFileApps, warmupFileApps, type FileAppCandidate } from "./file-apps.js";
import { closeComputerHelper } from "./computer.js";
import { McpRegistry, maskedServerConfig, readMcpConfig, mergeServerConfig, parseServerConfig, readMcpConfigFile, serverConfigEntry, updateUserMcpConfig, userMcpFile, DISABLED_SERVER_REASON, isReservedConnectorName, type McpServerConfig, type McpTool } from "./mcp.js";
import { listConnectorRows, setConnectorEnabled, disconnectConnector, uninstallCliConnector, connectConnector, connectMailConnector, connectCliConnector, refreshCliState, addCustomConnector, updateCustomConnector, removeCustomConnector, connectorServerNameFor } from "./connectors/service.js";
import { connectorEntry as connectorEntryOf } from "./connectors/catalog.js";
import { networkAllowlist } from "./policy.js";
import { SseSender } from "./sse-send.js";
import { SUBAGENT_ID, readRuns, summaryOf, type SubagentSummary } from "./subagent-runs.js";
import { searchSessions } from "./search.js";
import { fileIndexFor } from "./file-index.js";
import { listSkills, skillListPayload } from "./skills.js";
import { expandCommandTemplate, listCommands } from "./commands.js";
import { buildCommandCatalog, queryCommandCatalog } from "./command-catalog.js";
import { listHooks, readHookSpecs, readUserHookRows, validateHookRows, writeUserHookRows } from "./hooks.js";
import { parsePermissionRules, storedPermissionRules } from "./permission-rules.js";
import { parseToolPolicies, toolPolicyApplicable } from "./tool-policies.js";
import { revokeAllApprovalGrants, revokeApprovalGrant, storedApprovalGrants, type ApprovalGrant } from "./approval-grants.js";
import {
  PREVIEW_ASSET, PREVIEW_ASSET_CROSS_ORIGIN_RESOURCE_POLICY, PREVIEW_ASSET_LIMIT, PREVIEW_AUDIO,
  PREVIEW_CROSS_ORIGIN_RESOURCE_POLICY, PREVIEW_IMAGE, PREVIEW_PERMISSIONS_POLICY, PREVIEW_TEXT,
  PREVIEW_VIDEO, injectPreviewBase, injectPreviewGuard, previewDescriptor, previewDocumentCsp,
} from "./preview-types.js";
import { listSshAliases } from "./ssh-config.js";
import { ensureSshConnection, getSshConnection, listSshConnections, noteSshCredentialChanged, recordSshTest, removeSshConnection, sshConnectionTargetKey, updateSshConnection } from "./ssh-connections.js";
import { runSshCommand } from "./ssh-transport.js";
import { isSshShell, isRemoteCwd, isWindowsRemoteCwd } from "./ssh-transport.js";
import { deleteStoredSecret, getStoredSecret, putStoredSecret } from "./providers/store.js";
import {
  checkPluginUpdates,
  installPlugin,
  listPlugins,
  pluginContributions,
  previewPlugin,
  recordedSourceKey,
  removePlugin,
  setPluginEnabled,
  updatePlugin,
  declaredCapabilities,
  isPackageInstall,
  runtimePermissionDelta,
  PluginError,
  type PluginContributes,
  type PluginManifest,
  type PluginOptions,
} from "./plugins.js";
import { PluginRuntimeHost } from "./plugin-runtime.js";
import {
  CURATED_PLUGINS,
  allMarketplaceEntries,
  catalogueArchives,
  loadCatalogue,
  localize,
  PUBLIC_CATALOGUE_HOST,
  type CatalogueLoad,
  type MarketplaceEntry,
  type Surface,
} from "./marketplace.js";
import { builtinToolSummaries, runWebsearch, searchEndpointOf } from "./tools/index.js";
import type { BrowserBridge } from "./tools/browser.js";
import type { NexonConfigBridge } from "./tools/nexon-config.js";
import {
  BUILTIN_SUBAGENTS, agentFileSlots, installedSubagentOverrides, listSubagents, pluginAgentsHook, singleLine,
  subagentDirProblems, subagentSourceOf, syncUserSubagents, takenSubagentNames, userSubagentDirState,
  validateSubagentOverrides, validateSubagents,
} from "./subagents.js";
import { closeCodeIndexManager, codeIndexManager, projectKeyFor, scopeRefusal } from "./code-index/manager.js";
import { codeIndexSettings } from "./code-index/settings.js";
import { lastQuotaFailure } from "./tools/search/quota.js";
import { gitEnvironment, resolveTrustedBinary } from "./trusted-bin.js";
import { discoverAgentImports, importAgentItems, type ImportSelection } from "./import-agents.js";
import { searchKeyOf, websearchEnabled } from "./tools/search/config.js";
import { credentialName } from "./tools/search/endpoint.js";
import { lastSearchFailure } from "./tools/search/outcome.js";
import { loadConfig, loadHomeConfig } from "./config.js";
import { isMediaSettingKey, resolveMediaLimits, validateMediaSetting } from "./media.js";
import { oneLine } from "./text.js";
import { listModels } from "./providers/models.js";
import { discoverProviderModels, oauthModelsUrl } from "./providers/discovery.js";
import { fetchFavicon } from "./providers/favicon.js";
import { lookupModel } from "./providers/model-catalog.js";
import { probeModel } from "./providers/model-probe.js";
import { probeProvider } from "./providers/probe.js";
import {
  addSearchEngineKey,
  deleteKey,
  deleteProvider,
  deleteSearchEngineKey,
  describeKey,
  deleteSearchKey,
  describeOAuthCredential,
  describeSearchEngineKeys,
  describeSearchKey,
  exportProviders,
  getProvider,
  importProviders,
  isSearchEngineId,
  listProviders,
  maskKey,
  readKey,
  readSearchKey,
  SEARCH_ENGINE_IDS,
  saveProvider,
  setDefaultModel,
  setKey,
  setSearchKey,
  unreadableProviderIds,
  type KeyDescription,
  type ProviderDraft,
  type ProviderModel,
  type ProviderProfile,
  type SearchEngineId,
} from "./providers/store.js";
import {
  cancelOAuthLogin,
  getOAuthAccessToken,
  logoutOAuth,
  oauthAccountId,
  oauthLoginStatus,
  oauthTransportOverrides,
  startOAuthLogin,
} from "./providers/oauth.js";
import type { OAuthCredentialStatus, OAuthDescriptor } from "./providers/oauth-types.js";
import { visibleProviderTemplates } from "./providers/templates.js";
import { providerForResolved } from "./providers/factory.js";
import { resolveProvider } from "./providers/resolve.js";
import { FallbackProvider, OpenAIChatProvider, OpenAIJsonProvider } from "./provider.js";
import { isReasoningChoice, REASONING_EFFORTS, type Config, type ReasoningEffort } from "./types.js";
import type { Provider } from "./provider.js";

/** What the terminal panel needs from a shell, whether it is a pty or a pipe. */
interface ShellTerminal {
  readonly id: string;
  name: string;
  readonly cwd: string;
  readonly owner: string;
  onExit?: (code: number) => void;
  write(text: string): void;
  resize(cols: number, rows: number): void;
  read(after?: number): { id: string; name: string; output: string; cursor: number; cwd: string; exit: number | null; reset: boolean };
  running(): boolean;
  close(): void;
  /** Subscribe to what the shell writes; the returned function unsubscribes. */
  onData(listener: TerminalListener): () => void;
}

/** A parameter name that would carry a credential, judged on its decoded form. */
function isCredentialParam(name: string): boolean {
  let decoded = name;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    // Not decodable: the raw name is what we have, and a broken escape is no reason to trust it.
  }
  // The same rule the tool applies to an endpoint it is about to call: what is refused here is
  // refused there, and what is allowed here is allowed there.
  return credentialName(decoded);
}

/**
 * The parameter names a URL carries, in its query and in its fragment, each decoded. Reading the
 * names from the parsed form is what makes `?api%6Bey=` the same thing as `?apikey=`.
 */
function searchParamNames(value: string): string[] {
  const queryAt = value.indexOf("?");
  const hashAt = value.indexOf("#");
  const query = queryAt >= 0 ? value.slice(queryAt + 1, hashAt >= 0 ? hashAt : undefined) : "";
  const hash = hashAt >= 0 ? value.slice(hashAt + 1) : "";
  const names: string[] = [];
  for (const part of [query, hash]) {
    for (const pair of part.split("&")) {
      const eq = pair.indexOf("=");
      names.push(eq >= 0 ? pair.slice(0, eq) : pair);
    }
  }
  return names;
}

/** Whether a search endpoint carries a credential in its own address. */
function searchUrlHasCredential(value: string): boolean {
  return searchParamNames(value).some(isCredentialParam);
}

/**
 * Whether the endpoint's authority (the host between `://` and the first `/`, `?` or `#`) holds a
 * placeholder. The tool fills `{query}` and `{limit}` into the URL it builds, so a placeholder in
 * the host would send the key to a host the query itself chose.
 */
function searchAuthorityHasPlaceholder(value: string): boolean {
  const schemeAt = value.indexOf("://");
  const afterScheme = schemeAt >= 0 ? value.slice(schemeAt + 3) : value;
  const end = afterScheme.search(/[/?#]/);
  const authority = end >= 0 ? afterScheme.slice(0, end) : afterScheme;
  return /[{}]/.test(authority);
}

/**
 * A conversation's own provider was deleted: it cannot be opened until a model is picked again.
 * It is a state the person can act on, so it answers 409 with a code rather than a bare 500.
 */
class PinnedProviderGoneError extends Error {
  readonly status = 409;
  readonly code = "provider-gone";
  constructor(providerId: string) {
    super(
      `This conversation was switched to the provider "${providerId}", which no longer exists; pick a model again.`,
    );
    this.name = "PinnedProviderGoneError";
  }
}

/**
 * The search endpoint as the page may see it: a credential-shaped parameter's value is never
 * echoed, whoever wrote it and however the name was encoded. The URL itself is left as it is,
 * placeholders included, so the value is edited in place rather than rebuilt from a parsed URL.
 */
function echoSearchUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  // Only the userinfo segment, which ends at the first `@` before any path, query or fragment.
  const out = raw.replace(/(\/\/)[^/?#@\s]*@/g, "$1[redacted]@");
  const redact = (segment: string): string => segment
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      if (eq < 0) return pair;
      const name = pair.slice(0, eq);
      return isCredentialParam(name) ? `${name}=[redacted]` : pair;
    })
    .join("&");
  const hashAt = out.indexOf("#");
  const head = hashAt >= 0 ? out.slice(0, hashAt) : out;
  const hash = hashAt >= 0 ? out.slice(hashAt + 1) : "";
  const queryAt = head.indexOf("?");
  const base = queryAt >= 0 ? `${head.slice(0, queryAt + 1)}${redact(head.slice(queryAt + 1))}` : head;
  return hashAt >= 0 ? `${base}#${redact(hash)}` : base;
}

/**
 * The built-in search as the settings page sees it: the switch, the endpoint (masked, never its
 * key), every engine's keys as ids and masks, and the last quota failure this process saw. No
 * plaintext key is reachable from here.
 */
function searchStatusFor(home: string): {
  enabled: boolean;
  endpoint: { url: string | null; keyConfigured: boolean; keyMasked: string | null };
  engines: Array<{ id: SearchEngineId; keys: Array<{ id: string; masked: string }> }>;
  quota: { engine: string; at: number } | null;
  failure: { source: string; reason: string; at: number } | null;
  network: { allowlist: string[] | null };
} {
  const settings = loadSettings(home);
  const endpoint = searchEndpointOf(process.env, settings.search_url);
  // The same resolution the chain uses: an environment endpoint and key win over the store, and
  // a stored key is not sent to an endpoint the environment named. Reporting the store alone would
  // tell the page "no key" while a search is in fact configured (or the reverse). The store is
  // read only when its key is the one a search could send, and a store that cannot be read leaves
  // the page usable with no keys shown: the card must not go blank because one file is unreadable.
  const storeMatters = (process.env.NEXON_SEARCH_URL ?? "").trim() === ""
    && (process.env.NEXON_SEARCH_KEY ?? "").trim() === "";
  let storedKey: string | null = null;
  let engineKeys: Array<{ id: SearchEngineId; keys: Array<{ id: string; masked: string }> }> = [];
  try {
    if (storeMatters) storedKey = readSearchKey(home);
    engineKeys = SEARCH_ENGINE_IDS.map((id) => ({ id, keys: describeSearchEngineKeys(home, id) }));
  } catch {
    engineKeys = SEARCH_ENGINE_IDS.map((id) => ({ id, keys: [] }));
  }
  const key = searchKeyOf(process.env, storedKey);
  return {
    enabled: websearchEnabled(settings.websearch_enabled),
    endpoint: {
      url: endpoint === "" ? null : echoSearchUrl(endpoint),
      keyConfigured: key !== "",
      keyMasked: key === "" ? null : maskKey(key),
    },
    engines: engineKeys,
    quota: lastQuotaFailure(),
    failure: lastSearchFailure(),
    // `null` is "the switch is not set, nothing is restricted"; an empty array is a set-and-empty
    // list, which refuses every host. The page shows which of the two it is.
    network: { allowlist: networkAllowlist() },
  };
}

/**
 * What a conversation picked for itself in the composer, or undefined when it never did. Only a
 * pick is pinned: a conversation that made none still follows the saved default, as before.
 */
function pinnedChoice(record: { provider_id?: string; model?: string }): { providerId?: string; model?: string } | undefined {
  const providerId = typeof record.provider_id === "string" && record.provider_id ? record.provider_id : undefined;
  const model = typeof record.model === "string" && record.model ? record.model : undefined;
  if (!providerId && !model) return undefined;
  return { ...(providerId ? { providerId } : {}), ...(model ? { model } : {}) };
}

/**
 * The model the selected provider profile gives a new session, or null when no profile applies
 * (the legacy config path). Read failures return null so the page still opens; the session path
 * itself reports a broken provider explicitly.
 */
function selectedProviderModel(home: string): string | null {
  try {
    const saved = loadSettings(home);
    const savedProvider = typeof saved.provider === "string" ? saved.provider : "";
    const providerId =
      savedProvider !== "" && getProvider(home, savedProvider) ? savedProvider : undefined;
    const resolved = resolveProvider({
      home,
      providerId,
      ...(typeof saved.model === "string" && saved.model ? { model: saved.model } : {}),
      preferDefaultModel: true,
    });
    return resolved.providerId === null ? null : resolved.model;
  } catch {
    return null;
  }
}

/** The file config with the page's saved model choice on top. The endpoint and key variable stay file-only. */
function currentConfig(cwd?: string, home = nexonHome()): Config {
  const saved = loadSettings(home);
  const cfg: Config = { ...loadConfig(path.join(home, "config.json")), workdir: cwd ?? process.cwd() };
  cfg.loopGuard = saved.loop_guard !== false;
  // A provider profile's default model is what a new session requests, so the page's model name
  // matches it. With no profiles, the saved choice and then the config file keep their old meaning.
  const providerModel = selectedProviderModel(home);
  if (providerModel !== null) cfg.model = providerModel;
  else if (typeof saved.model === "string" && saved.model) cfg.model = saved.model;
  const effort = saved.reasoning_effort;
  if (isReasoningChoice(effort)) {
    cfg.reasoningEffort = effort;
  } else if (effort === "") {
    // "Model default" was saved as an empty value: it overrides the config file's own level.
    delete cfg.reasoningEffort;
  }
  return cfg;
}

/** `package.json` sits one level above both `src/` (tsx) and `dist/` (build): its `version` is the release version. */
function readPackageVersion(): string {
  try {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && typeof (parsed as { version?: unknown }).version === "string") {
      return (parsed as { version: string }).version;
    }
  } catch {
    // A missing or malformed package.json must not stop the service from starting.
  }
  return "0.0.0";
}

export const VERSION = readPackageVersion();
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".woff2": "font/woff2",
};

/** Where the page's files are: `desktop/web/` in this checkout, or `NEXON_WEB_DIR`. */
export function defaultWebDir(): string {
  if (process.env.NEXON_WEB_DIR) return process.env.NEXON_WEB_DIR;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "desktop", "renderer", "dist"),   // dist/ -> project root
    path.resolve(here, "..", "..", "desktop", "renderer", "dist"),
    path.resolve(process.cwd(), "desktop", "renderer", "dist"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "index.html"))) return dir;
  }
  return candidates[0];
}

export interface ServerOptions {
  cwd?: string;
  port?: number;
  store?: SessionStore;
  provider?: Provider;
  webDir?: string;
  /** Start the MCP servers configured for this folder (default true). */
  mcp?: boolean;
  /** Extra config for every controller this hub creates (tests, embedding). */
  configOverride?: Partial<Config>;
  /** How plugin sources are fetched and their revisions read (tests, embedding). */
  pluginClone?: PluginOptions["clone"];
  pluginRevision?: PluginOptions["revision"];
  /** How a packaged plugin is downloaded and unpacked (tests, embedding). */
  pluginDownload?: PluginOptions["download"];
  pluginExtract?: PluginOptions["extract"];
  /** How the public catalogue is fetched (tests, embedding). */
  catalogueFetch?: typeof fetch;
  /**
   * The marketplace's own picks: absent means the module's list, null means none of them, so a run
   * that must stay offline sees the catalogue alone (tests, embedding).
   */
  marketplaceCurated?: readonly MarketplaceEntry[] | null;
  /** How a browser tool call is forwarded to the desktop bridge (tests, embedding). */
  browserFetch?: typeof fetch;
  /** How the code-review platform and OAuth requests are sent (tests, embedding). */
  codeReviewFetch?: FetchLike;
  /** The user's home folder scanned for other agents' configs; defaults to os.homedir(). */
  userHome?: string;
  /** Per-start identity returned by /api/ping so a recorded daemon can be killed only while it is that instance. */
  startToken?: string;
}

interface SessionRow {
  id: string;
  title: string;
  updated: number;
  asked: number;
  project: string;
  branch: string;
  calls: number;
  busy: boolean;
  turn_outcome?: "done" | "error";
  pending_approvals: number;
  status: "approval" | "running" | "error" | "idle";
  pinned: boolean;
  archived: boolean;
  /** Present only on the assistant session, so a page can tell it apart. */
  kind?: "assistant";
  /** Team membership link, when this session is a Lead or Worker. */
  team?: TeamLink;
  /** Fork/side origin and label, when this conversation is a branch. */
  branch_origin?: BranchOrigin;
  /** The coordinator task this conversation runs, when the assistant dispatched it. */
  task_id?: string;
}

function projectsFile(home: string): string {
  return path.join(home, "projects.json");
}

function readProjects(home: string): string[] {
  try {
    const raw = JSON.parse(fs.readFileSync(projectsFile(home), "utf8"));
    return Array.isArray(raw) ? raw.filter((p) => typeof p === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Apply a change to `projects.json` with the read, the merge and the write all inside one lock.
 * Two windows adding different folders must not lose one side's entry.
 */
function updateProjects(home: string, mutate: (rows: string[]) => string[]): void {
  const file = projectsFile(home);
  withFileLock(file, () => {
    atomicWriteJson(file, mutate(readProjects(home)));
  });
}

/** The page's saved drafts and preferences, one JSON file under the home folder. */
function stateFile(home: string): string {
  return path.join(home, "workbench-state.json");
}

function readUiState(home: string): Record<string, string> {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(home), "utf8"));
    return raw && typeof raw === "object" ? (raw as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/**
 * Apply one batch of page-state changes. The current map is read inside the lock, so two windows
 * saving at the same time cannot drop each other's keys.
 */
function updateUiState(home: string, changes: Record<string, unknown>): void {
  const file = stateFile(home);
  withFileLock(file, () => {
    const current = readUiState(home);
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) delete current[key];
      else current[key] = typeof value === "string" ? value : JSON.stringify(value);
    }
    atomicWriteJson(file, current);
  });
}

/** One provider as the page sees it: the profile plus a key description, never the key. */
interface ProviderRow {
  id: string;
  name: string;
  protocol: string;
  apiBase: string;
  keyRef: string;
  auth: "apiKey" | "oauth";
  /**
   * The login endpoints a signed-in profile uses, returned so the page can save the rest of the
   * profile without dropping them. Public configuration only: the token is never here.
   */
  oauthDescriptor?: OAuthDescriptor;
  /** The stored sign-in's state, for a signed-in profile only. */
  oauth?: OAuthCredentialStatus;
  models: ProviderModel[];
  defaultModel: string;
  pinned: boolean;
  enabled: boolean;
  sessionAffinity?: "auto" | "on" | "off";
  promptCacheKey?: "auto" | "on" | "off";
  key: KeyDescription;
}

function providerRow(home: string, profile: ProviderProfile): ProviderRow {
  const signedIn = profile.auth === "oauth";
  const row: ProviderRow = {
    id: profile.id,
    name: profile.name,
    protocol: profile.protocol,
    apiBase: profile.apiBase,
    keyRef: profile.keyRef ?? "",
    auth: signedIn ? "oauth" : "apiKey",
    models: profile.models ? profile.models.map((model) => ({ ...model })) : [],
    defaultModel: profile.defaultModel ?? "",
    pinned: profile.pinned === true,
    // Explicit so the page never has to infer "absent means enabled".
    enabled: profile.enabled !== false,
    ...(profile.sessionAffinity ? { sessionAffinity: profile.sessionAffinity } : {}),
    ...(profile.promptCacheKey ? { promptCacheKey: profile.promptCacheKey } : {}),
    key: describeKey(home, profile.id),
  };
  if (signedIn) {
    if (profile.oauth) {
      const descriptor = profile.oauth;
      row.oauthDescriptor = {
        ...descriptor,
        ...(descriptor.extraAuthParams ? { extraAuthParams: { ...descriptor.extraAuthParams } } : {}),
        ...(descriptor.extraDeviceParams ? { extraDeviceParams: { ...descriptor.extraDeviceParams } } : {}),
      };
    }
    row.oauth = describeOAuthCredential(home, profile.id);
  }
  return row;
}

/** The pinned enabled provider, else the first enabled one, else no default. */
function pickDefaultProvider(rows: ProviderProfile[]): string {
  const usable = rows.filter((row) => row.enabled !== false);
  return usable.find((row) => row.pinned === true)?.id ?? usable[0]?.id ?? "";
}

function defaultProviderId(home: string): string {
  return pickDefaultProvider(listProviders(home));
}

function providerList(home: string): { providers: ProviderRow[]; default: string } {
  const rows = listProviders(home);
  return {
    providers: rows.map((row) => providerRow(home, row)),
    default: pickDefaultProvider(rows),
  };
}

/**
 * The credential and endpoint a signed-in profile's probe or model list must use: the token is
 * fetched fresh (so an expired one is refreshed), and Copilot's account host replaces the catalog
 * one when the catalog host answers there. The caller passes `bearer: true`, because a signed-in
 * token travels as a bearer credential whatever the wire is.
 */
async function oauthProbeTarget(
  home: string,
  profile: ProviderProfile,
): Promise<{ apiKey: string; apiBase: string; headers?: Record<string, string>; modelsUrl?: string }> {
  if (!profile.oauth) throw new Error("This provider has no sign-in configuration.");
  const token = await getOAuthAccessToken(home, profile.id, profile.oauth);
  const accountId = oauthAccountId(home, profile.id);
  const overrides = oauthTransportOverrides(profile.oauth, token, profile.apiBase, accountId);
  const modelsUrl = oauthModelsUrl(profile.oauth, VERSION);
  return {
    apiKey: token,
    apiBase: overrides.apiBase,
    ...(overrides.headers ? { headers: overrides.headers } : {}),
    ...(modelsUrl ? { modelsUrl } : {}),
  };
}

export const BUILD_ID = (() => {
  try {
    const stat = fs.statSync(fileURLToPath(import.meta.url));
    return `nexon-${VERSION}-${Math.floor(stat.mtimeMs)}-${stat.size}`;
  } catch {
    return `nexon-${VERSION}`;
  }
})();

export class WebHub {
  readonly store: SessionStore;
  readonly token = crypto.randomBytes(24).toString("hex");
  readonly started = Date.now();
  readonly build = BUILD_ID;
  readonly startToken: string | undefined;
  readonly webDir: string;
  private controllers = new Map<string, SessionController>();
  private readonly controllerLastUsed = new Map<string, number>();
  private readonly sessionWatchers = new Map<string, number>();
  private idleSweep?: ReturnType<typeof setInterval>;
  private lastTrashAutoCleanAt = 0;
  readonly terminals = new Map<string, ShellTerminal>();
  private provider?: Provider;
  /** Applied on top of `loadConfig()` for every session this hub opens. */
  readonly configOverride: Partial<Config>;
  /** The MCP servers this process started, and the tools they offer right now. */
  mcp: { registry: McpRegistry; tools: McpTool[] } | null = null;
  /** Isolated user-level plugin runtime processes started by this hub. */
  pluginRuntime: PluginRuntimeHost | null = null;
  /** Runtime hosts replaced while a turn was still using them; closed when no session has active work. */
  private retiredRuntimes: PluginRuntimeHost[] = [];
  /** Runtime host currently booting so closing/stopping the hub cancels it cleanly. */
  private pluginRuntimeBooting: PluginRuntimeHost | null = null;
  /** Why `mcp.json` could not be read at all; null when it could (or is absent). */
  mcpError: string | null = null;
  /**
   * How many restarts of the servers are queued or running. A configured row that is not in `mcp`
   * yet is starting while this is above zero — counted, not flagged, because a restart queued
   * behind another must keep the rows saying so, and the count is taken the moment a restart is
   * asked for, before the promise chain it runs on has had its turn.
   */
  private mcpPending = 0;
  get mcpStarting(): boolean {
    return this.mcpPending > 0;
  }
  /** Registries replaced while a turn was still using them; closed when no session has active work. */
  private retired: McpRegistry[] = [];
  /** Closes of already reclaimed retired instances still settling; awaited by `close()`. */
  private readonly retiredCloseTasks = new Set<Promise<void>>();
  /** The registry whose servers are being started right now, so closing the hub can stop it. */
  private mcpBooting: McpRegistry | null = null;
  /**
   * Bumped whenever the running servers are dropped at once. A start reads the files when it
   * begins, so one that began before a removal would otherwise hand the removed server back when
   * it finishes; it is discarded instead.
   */
  private mcpGeneration = 0;
  /** Whether the hub has been closed: a start still under way must not hand out what it builds. */
  private closed = false;
  /** Settles when the asynchronous closes (MCP transports) this hub started have finished. */
  private closing: Promise<void> = Promise.resolve();
  /** Serializes `startMcp()` so overlapping restarts cannot close each other's registry. */
  private mcpStart: Promise<void> = Promise.resolve();
  /** Set by `startServer`: stops the HTTP listener as well as the hub for /api/shutdown. */
  onShutdown: (() => void) | null = null;
  readonly cwd: string;
  /** How plugin sources are fetched and read; absent means the plugin module's git defaults. */
  readonly pluginClone?: PluginOptions["clone"];
  readonly pluginRevision?: PluginOptions["revision"];
  /** How a packaged plugin is downloaded and unpacked; absent means the module's own defaults. */
  readonly pluginDownload?: PluginOptions["download"];
  readonly pluginExtract?: PluginOptions["extract"];
  /** How the public catalogue is fetched; absent means the global fetch. */
  readonly catalogueFetch?: typeof fetch;
  /** The marketplace's own picks; undefined is the module's list and null is none of them. */
  readonly marketplaceCurated?: readonly MarketplaceEntry[] | null;
  /**
   * The desktop app's browser bridge, registered after the service starts. Memory only: it is gone
   * when this process ends, and the desktop registers again on the next start.
   */
  browserBridge: BrowserBridge | null = null;
  /**
   * The address this service listens on, set by `startServer` once `listen` gave the port. It is the
   * base for the assistant's own `nexon_config` calls; absent (a hub built with no listener, as a
   * test does) means the tool cannot run.
   */
  internalBaseUrl: string | null = null;
  /** How a browser tool call is forwarded; absent means the global fetch. */
  readonly browserFetch?: typeof fetch;
  /** Remote code review: OAuth connection state, PR reads, AI review, writeback and PR chats. */
  readonly codeReview: CodeReviewService;
  /** The update check running for this hub, shared by concurrent requests; null when none runs. */
  pluginCheck: Promise<PluginUpdateCheckPayload> | null = null;
  /** Scheduled prompts for this home folder; runs inside the service process. */
  readonly scheduler: Scheduler;
  readonly automations: AutomationManager;
  private readonly globalListeners = new Set<(event: unknown) => void>();
  /** Agent Teams: persistent Workers, dispatch, reports and saved templates. */
  readonly teams: TeamService;
  /** Coordinator tasks: independent sessions the assistant dispatches work to. */
  readonly coordinatorTasks: CoordinatorTaskService;
  readonly userHome: string;
  lastActive = Date.now();

  constructor(opts: ServerOptions = {}) {
    this.store = opts.store ?? new SessionStore();
    this.startToken = typeof opts.startToken === "string" && opts.startToken !== "" ? opts.startToken : undefined;
    this.userHome = opts.userHome ?? os.homedir();
    this.provider = opts.provider;
    this.pluginClone = opts.pluginClone;
    this.pluginRevision = opts.pluginRevision;
    this.pluginDownload = opts.pluginDownload;
    this.pluginExtract = opts.pluginExtract;
    this.catalogueFetch = opts.catalogueFetch;
    this.marketplaceCurated = opts.marketplaceCurated;
    this.browserFetch = opts.browserFetch;
    this.codeReview = new CodeReviewService({
      home: this.store.home,
      fetchImpl: opts.codeReviewFetch,
      sessionExists: (id) => this.store.get(id) !== null,
      createSession: () => this.create(null),
      configureSession: (sessionId, options) => {
        const controller = this.controller(sessionId);
        if (!controller) return;
        if (options.mode) controller.configure("mode", options.mode);
        if (options.model) {
          controller.configure("model", {
            ...(options.model.providerId ? { providerId: options.model.providerId } : {}),
            model: options.model.model,
          });
        }
        // An empty effort is a real choice (the model default) and must reach the controller to
        // clear an earlier level; only an absent value is left alone.
        if (options.effort !== undefined) controller.configure("reasoning_effort", options.effort);
      },
      sendMessage: (sessionId, text) => {
        const controller = this.controller(sessionId);
        if (!controller) throw new Error("No such session.");
        return controller.send(text, "steer");
      },
      getProjects: () => readProjects(this.store.home),
      createPrWorktreeSession: (projectCwd, input) => this.createPrWorktreeSession(projectCwd, input),
      createWorktreeSession: (projectCwd) => this.createWorktreeSession(projectCwd),
      mergeWorktreeSession: (sessionId) => this.mergeWorktreeSession(sessionId),
    });
    // The service reads the same file config the CLI does, from this home folder: without it the
    // context window, and everything else that is file-only, would stay at its default.
    this.configOverride = { ...loadHomeConfig(this.store.home), ...(opts.configOverride ?? {}) };
    this.webDir = opts.webDir ?? defaultWebDir();
    this.cwd = opts.cwd ?? process.cwd();
    this.scheduler = new Scheduler({
      home: this.store.home,
      // A scheduled run that found its `.nexon/` changed quarantined the folder: tell an open
      // session in that folder, so its trust banner can switch to the quarantine wording.
      onTamper: (reason, cwd) => this.notifyTamper(cwd, reason),
      // A job that asks for it leaves its prompt and final reply in the assistant conversation.
      deliver: (event) => this.deliverScheduledRun(event),
      onComplete: (notice) => this.broadcastTaskNotice(notice),
    });
    this.automations = new AutomationManager({
      home: this.store.home,
      onTamper: (reason, cwd) => this.notifyTamper(cwd, reason),
      deliver: (event) => this.deliverScheduledRun(event),
      onComplete: (notice) => this.broadcastTaskNotice(notice),
    });
    this.teams = new TeamService({
      home: this.store.home,
      store: this.store,
      createSession: (cwd, createOpts) => this.create(cwd, createOpts),
      getRecord: (id) => this.store.get(id),
      patchSession: (id, changes) => this.store.patch(id, changes),
      controller: (id) => this.controller(id),
      refreshTeamContext: (id) => this.refreshTeamContext(id),
      archiveWorkerSession: (id) => this.archiveWorkerSession(id),
      deleteSession: (id) => this.deleteSession(id),
      peekController: (id) => this.controllers.get(id) ?? null,
      releaseController: (id) => this.releaseController(id),
      notifyTeamChanged: (team, sessionIds) => {
        for (const id of sessionIds) {
          this.controllers.get(id)?.recordEvent({
            type: "team_changed",
            team_id: team?.id ?? null,
            at: Date.now() / 1000,
          });
        }
      },
    });
    this.teams.restartReconcile();
    this.coordinatorTasks = new CoordinatorTaskService({
      home: this.store.home,
      store: this.store,
      createSession: (cwd, createOpts) => this.create(cwd, createOpts),
      getRecord: (id) => this.store.get(id),
      patchSession: (id, changes) => this.store.patch(id, changes),
      deleteSession: (id) => this.deleteSession(id),
      controller: (id) => this.controller(id),
      assistant: () => this.assistant(),
    });
    this.coordinatorTasks.restartReconcile();
    // Idle Worker controllers are released after the configured quiet minutes; unref keeps the
    // timer from holding a test process open.
    this.idleSweep = setInterval(() => {
      try { this.teams.sweepIdleWorkers(); } catch { /* best effort */ }
      try { this.sweepIdleControllers(); } catch { /* best effort */ }
      try { void this.reclaimRetiredRuntimes().catch(() => undefined); } catch { /* best effort */ }
      // Check trash auto-clean at most once an hour (only removes entries when the setting is on).
      if (Date.now() - this.lastTrashAutoCleanAt >= 60 * 60_000) {
        this.lastTrashAutoCleanAt = Date.now();
        try { maybeAutoCleanTrash(this.store.home); } catch { /* best effort */ }
      }
    }, 60_000);
    this.idleSweep.unref?.();
    // Run one pass at startup too (after a 30s grace period so startup is never slowed down).
    const initialTrashClean = setTimeout(() => {
      this.lastTrashAutoCleanAt = Date.now();
      try { maybeAutoCleanTrash(this.store.home); } catch { /* best effort */ }
    }, 30_000);
    initialTrashClean.unref?.();
  }

  watchSession(id: string): void {
    this.sessionWatchers.set(id, (this.sessionWatchers.get(id) ?? 0) + 1);
  }

  unwatchSession(id: string): void {
    const next = (this.sessionWatchers.get(id) ?? 0) - 1;
    if (next > 0) this.sessionWatchers.set(id, next);
    else this.sessionWatchers.delete(id);
  }

  /** Release an idle controller when no page is watching it and it has no active turn. */
  private releaseController(id: string): boolean {
    if ((this.sessionWatchers.get(id) ?? 0) > 0) return false;
    const controller = this.controllers.get(id);
    if (!controller || controller.hasActiveWork()) return false;
    try { controller.close(); } catch { /* already closed */ }
    this.controllers.delete(id);
    this.controllerLastUsed.delete(id);
    return true;
  }

  /** Keep the hottest controllers warm in memory while reclaiming long-idle ones. */
  private sweepIdleControllers(now = Date.now()): number {
    const KEEP_RECENT = 2;
    const IDLE_TTL_MS = 3 * 60_000;
    const candidates: Array<{ id: string; touched: number }> = [];
    for (const [id, controller] of this.controllers) {
      if ((this.sessionWatchers.get(id) ?? 0) > 0) continue;
      if (controller.hasActiveWork()) continue;
      candidates.push({ id, touched: this.controllerLastUsed.get(id) ?? 0 });
    }
    if (candidates.length <= KEEP_RECENT) return 0;
    candidates.sort((a, b) => b.touched - a.touched);
    let released = 0;
    for (const row of candidates.slice(KEEP_RECENT)) {
      if (now - row.touched < IDLE_TTL_MS) continue;
      if (this.releaseController(row.id)) released += 1;
    }
    return released;
  }

  /**
   * Close the MCP registries and plugin runtimes that were replaced while a session was still
   * using them, once no session has active work (busy turn, queued message, approval, ask,
   * subagent) and no MCP/plugin start is in flight. The instances are detached before closing, so
   * a failure on one is logged and never blocks the others or a later pass. Returns how many were
   * reclaimed.
   */
  reclaimRetiredRuntimes(): Promise<number> {
    if (this.closed) return Promise.resolve(0);
    if (this.mcpPending > 0 || this.mcpBooting || this.pluginRuntimeBooting) return Promise.resolve(0);
    if (this.retired.length === 0 && this.retiredRuntimes.length === 0) return Promise.resolve(0);
    for (const controller of this.controllers.values()) {
      if (controller.hasActiveWork()) return Promise.resolve(0);
    }
    const registries = this.retired;
    const runtimes = this.retiredRuntimes;
    this.retired = [];
    this.retiredRuntimes = [];
    const tasks: Promise<void>[] = [];
    for (const registry of registries) {
      tasks.push(this.closeRetired("MCP registry", () => registry.close()));
    }
    for (const runtime of runtimes) {
      tasks.push(this.closeRetired("plugin runtime", () => runtime.close()));
    }
    const done = Promise.all(tasks).then(() => undefined);
    this.retiredCloseTasks.add(done);
    void done.finally(() => { this.retiredCloseTasks.delete(done); });
    return done.then(() => registries.length + runtimes.length);
  }

  /** Close one retired instance, turning a synchronous throw or rejection into a log line. */
  private closeRetired(label: string, close: () => unknown): Promise<void> {
    const failed = (err: unknown) => {
      try {
        process.stderr.write(`[nexon:service] failed to close retired ${label}: ${errorText(err).slice(0, 200)}\n`);
      } catch {
        // Logging is best effort; the caller still continues with the other instances.
      }
    };
    try {
      return Promise.resolve(close()).then(() => undefined, failed);
    } catch (err) {
      failed(err);
      return Promise.resolve();
    }
  }

  /** Re-read the team context for one session after its membership or teammates changed. */
  refreshTeamContext(sessionId: string): void {
    const controller = this.controllers.get(sessionId);
    if (controller) controller.setTeamContext(this.teams.teamContextFor(sessionId));
  }

  /** Push fresh state to the open sessions of one folder after a scheduled run quarantined it. */
  private notifyTamper(cwd: string, reason: string): void {
    for (const controller of this.controllers.values()) {
      // Same folder identity `isQuarantined` uses: a `\\?\` prefix, an 8.3 short name or a different
      // case still reaches the session of that folder.
      if (!sameFolder(controller.cwd, cwd)) continue;
      controller.notifyState(reason);
    }
  }

  /** Memory for one project folder, or the served folder when none is named. */
  memory(cwd = this.cwd): MemoryStore {
    return new MemoryStore({ home: this.store.home, cwd });
  }

  /** The one store shared by every folder; the assistant reads and writes this one. */
  globalMemory(): MemoryStore {
    return new MemoryStore({ home: this.store.home, scope: "global" });
  }

  /** The working-state ledger for one project folder. */
  memoryLedger(cwd = this.cwd): MemoryLedgerStore {
    return new MemoryLedgerStore({ home: this.store.home, cwd });
  }

  /** The global working-state ledger the assistant reads and writes. */
  globalMemoryLedger(): MemoryLedgerStore {
    return new MemoryLedgerStore({ home: this.store.home, scope: "global" });
  }

  /** Pre-write review for ledger rows written through the service. */
  ledgerReviewer(cwd?: string): LedgerReviewer {
    const controller = cwd
      ? [...this.controllers.values()].find((row) => sameFolder(row.cwd, cwd)) ?? null
      : null;
    return async (entry) => {
      if (!controller) return { verdict: "unavailable", reason: "no reviewer model is set in settings" };
      const request = ledgerReviewRequest(entry);
      try {
        const outcome = await controller.agent.reviewApproval({
          tool: request.tool,
          command: request.command,
          reason: request.reason,
        });
        const timedOut = outcome.verdict === "unavailable" && /timed?\s*out|timeout/i.test(outcome.reason);
        return { verdict: timedOut ? "timeout" : outcome.verdict, reason: outcome.reason };
      } catch (error) {
        return { verdict: "unavailable", reason: error instanceof Error ? error.message : String(error) };
      }
    };
  }

  /**
   * The one assistant session, created on first use. It lives in Nexon's own scratch workspace,
   * belongs to no project, and is idempotent: every page load may ask for it. The read and the
   * create happen under one lock, so two windows opening at once cannot make two of them.
   */
  assistant(): { id: string } {
    const lock = path.join(this.store.home, "assistant.json");
    return withFileLock(lock, () => {
      const existing = this.store.list().find((record) => record.kind === "assistant");
      if (existing) return { id: existing.id };
      const cwd = path.join(this.store.home, "workspaces", "assistant");
      fs.mkdirSync(cwd, { recursive: true });
      const record = this.store.create(cwd, null, { kind: "assistant", title: ASSISTANT_NAME, titleLocked: true });
      this.invalidateSessionFolders();
      return { id: record.id };
    });
  }

  /**
   * Start a new assistant conversation segment: the current assistant session is archived (its
   * history stays on disk and searchable) and a fresh assistant session becomes the active one.
   * Global memory, spaces and coordinator tasks live outside the session and carry over.
   */
  newAssistantSegment(): { ok: true; id: string; previous: string | null; backup_id?: string } | { ok: false; code: string; error: string } {
    const lock = path.join(this.store.home, "assistant.json");
    return withFileLock(lock, () => {
      const existing = this.store.list().find((record) => record.kind === "assistant");
      let previous: string | null = null;
      if (existing) {
        const controller = this.controllers.get(existing.id);
        if (controller && (controller.busy || controller.hasActiveWork())) {
          return { ok: false, code: "assistant-busy", error: "The assistant is running; stop it before starting a new segment." };
        }
        previous = existing.id;
      }
      // Snapshot persistent coordinator state before switching segments so users can recover it later.
      let backupId: string | undefined;
      try {
        backupId = createAssistantBackup(this.store.home, "new-segment").id;
      } catch (err) {
        console.warn(`[nexon] assistant backup before new-segment failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (existing) {
        const controller = this.controllers.get(existing.id);
        if (controller) {
          try { controller.close(); } catch { /* already closed */ }
          this.controllers.delete(existing.id);
          this.controllerLastUsed.delete(existing.id);
        }
        this.store.patch(existing.id, { kind: undefined, archived: true, titleLocked: true });
      }
      const cwd = path.join(this.store.home, "workspaces", "assistant");
      fs.mkdirSync(cwd, { recursive: true });
      const record = this.store.create(cwd, null, { kind: "assistant", title: ASSISTANT_NAME, titleLocked: true });
      this.invalidateSessionFolders();
      return { ok: true as const, id: record.id, previous, ...(backupId ? { backup_id: backupId } : {}) };
    });
  }

  /** Restore assistant persistent state (`spaces/`, tasks, global memory) from a saved backup. */
  restoreAssistantState(backupId: unknown):
    { ok: true; restored_id: string; backup_id: string; items: string[] }
    | { ok: false; status: number; code: string; error: string } {
    const lock = path.join(this.store.home, "assistant.json");
    return withFileLock(lock, () => {
      const existing = this.store.list().find((record) => record.kind === "assistant");
      if (existing) {
        const controller = this.controllers.get(existing.id);
        if (controller && (controller.busy || controller.hasActiveWork())) {
          return { ok: false, status: 409, code: "assistant-busy", error: "The assistant is running; stop it before restoring a backup." };
        }
      }
      if (this.coordinatorTasks.list().some((task) => (
        task.status === "running"
        || task.status === "queued"
        || task.status === "waiting_approval"
        || task.status === "waiting_answer"
      ))) {
        return { ok: false, status: 409, code: "tasks-running", error: "Wait for active or queued coordinator tasks to finish or stop them before restoring a backup." };
      }
      try {
        const restored = restoreAssistantBackup(this.store.home, backupId);
        return { ok: true, ...restored };
      } catch (err) {
        if (err instanceof AssistantBackupError) {
          return { ok: false, status: err.status, code: err.code, error: err.message };
        }
        throw err;
      }
    });
  }

  /**
   * Delete one session. The assistant session is part of the app, not a conversation the person
   * opened, so it is refused with a code the page can translate.
   */
  deleteSession(id: string): { ok: true } | { ok: false; code: string; error: string } {
    const record = this.store.get(id);
    if (!record) return { ok: false, code: "not-found", error: "No such session." };
    if (record.kind === "assistant") {
      return { ok: false, code: "assistant-immutable", error: "The assistant session cannot be deleted." };
    }
    // Drop team membership (or end the Lead's team) while the record is still readable.
    try { this.teams.onSessionRemoved(id); } catch { /* best effort */ }
    if (record.task_id) {
      try { this.coordinatorTasks.onSessionRemoved(id); } catch { /* best effort */ }
    }
    this.controllers.get(id)?.close();
    this.controllers.delete(id);
    this.teams?.forgetController(id);
    // A shell opened for this conversation goes with it: leaving the terminal running would keep
    // a process alive for a session the person deleted.
    for (const [terminalId, terminal] of [...this.terminals]) {
      if (terminal.owner !== id) continue;
      try { terminal.close(); } catch { /* already closed */ }
      this.terminals.delete(terminalId);
    }
    // A side branch asked beside this conversation goes with it: it is hidden from every list, so
    // nothing else would ever reach it again. It goes before the worktree cleanup so a branch that
    // shares the worktree is closed first.
    const branch = record.kind === "side" ? null : this.sideSessionId(id);
    if (branch && branch !== id) {
      try { this.deleteSession(branch); } catch { /* best effort: the branch is hidden either way */ }
    }
    this.cleanupWorktree(record);
    this.store.remove(id);
    this.invalidateSessionFolders();
    return { ok: true };
  }

  /**
   * Drop a session that never became a real conversation (a handoff that failed before its first
   * turn was accepted): its folder is removed outright instead of being kept in the user's trash.
   */
  discardSession(id: string): void {
    const record = this.store.get(id);
    if (!record) return;
    this.controllers.get(id)?.close();
    this.controllers.delete(id);
    this.teams?.forgetController(id);
    for (const [terminalId, terminal] of [...this.terminals]) {
      if (terminal.owner !== id) continue;
      try { terminal.close(); } catch { /* best effort */ }
      this.terminals.delete(terminalId);
    }
    try { fs.rmSync(this.store.dir(id), { recursive: true, force: true }); } catch { /* best effort */ }
    this.invalidateSessionFolders();
  }

  /**
   * Append a completed scheduled run to the assistant conversation and stream it to an open page.
   * The event is written whether or not a controller is open, so a reload still shows it. Called by
   * the scheduler, and by tests that exercise the delivery path without a model.
   */
  subscribeGlobal(listener: (event: unknown) => void): () => void {
    this.globalListeners.add(listener);
    return () => { this.globalListeners.delete(listener); };
  }

  private broadcastTaskNotice(notice: TaskCompletionNotice): void {
    this.broadcastGlobal({ type: "task_complete", ...notice });
  }

  private broadcastGlobal(payload: unknown): void {
    for (const listener of this.globalListeners) {
      try { listener(payload); } catch { /* listener gone */ }
    }
  }

  deliverScheduledRun(run: ScheduledRunDelivery): void {
    let id: string;
    try {
      id = this.assistant().id;
    } catch {
      // There is no place to deliver it; the ledger and the schedule record still say it ran.
      return;
    }
    const event = {
      type: "scheduled_run",
      id: crypto.randomUUID(),
      scheduleId: run.scheduleId,
      prompt: run.prompt,
      reply: run.reply,
      ok: run.ok,
      ...(run.error ? { error: run.error } : {}),
      at: run.at,
    };
    const controller = this.controllers.get(id);
    if (controller) {
      controller.recordEvent(event);
      return;
    }
    try {
      const journal = path.join(this.store.dir(id), "log", "journal.jsonl");
      fs.mkdirSync(path.dirname(journal), { recursive: true });
      fs.appendFileSync(journal, `${JSON.stringify(event)}\n`, "utf8");
      const transcriptPath = path.join(this.store.dir(id), "transcript.json");
      if (fs.existsSync(transcriptPath)) {
        const transcript = Transcript.load(transcriptPath);
        transcript.append({ role: "user", content: formatScheduledRunContext(run) });
        transcript.save();
      }
    } catch {
      // The run itself already happened; the record is best effort.
    }
  }

  /**
   * A plugin was installed, switched or removed: every open session reads its skills and commands
   * again, so what the plugin brings in is offered without reopening the conversation.
   */
  refreshExtensions(): void {
    for (const controller of this.controllers.values()) controller.refreshExtensions();
  }

  busy(): boolean {
    return [...this.controllers.values()].some((c) => c.busy);
  }

  /** Whether this one session has a turn running; a conversation never opened is not busy. */
  isBusy(id: string): boolean {
    return this.controllers.get(id)?.busy === true;
  }

  /** Put an open session's held journal lines on disk before a file copy reads them. */
  syncJournal(id: string): void {
    this.controllers.get(id)?.syncJournal();
  }

  /** The effort an open session uses; absent when it never picked one beyond the saved setting. */
  reasoningEffort(id: string): string | undefined {
    const value = this.controllers.get(id)?.agent.cfg.reasoningEffort;
    return typeof value === "string" ? value : undefined;
  }

  /**
   * A folder the app opens is trusted from then on. Choosing a project folder, starting a
   * conversation in it, or opening an existing one is the person's answer to "do you want to
   * work in this folder", so the desktop does not ask a second time. Three folders stay as they
   * are: a scratch workspace (which needs no trust), one that overlaps Nexon's own home (never
   * trusted), and one isolated after an unattended run found its `.nexon/` changed — lifting
   * that isolation stays an explicit answer in the dialog.
   */
  trustOpenedFolder(cwd: string | null | undefined): boolean {
    if (!cwd) return false;
    const home = this.store.home;
    const check = checkWorkdirPath(cwd);
    if (!check.ok) return false;
    if (isScratch(check.cwd, home)) return false;
    if (workdirOverlapsHome(home, check.cwd)) return false;
    if (isQuarantined(check.cwd, home)) return false;
    if (isTrusted(check.cwd, home)) return false;
    try {
      trustFolder(check.cwd, home);
    } catch {
      // An unwritable trust list leaves the folder untrusted; the dialog is still there to retry.
      return false;
    }
    // Trusting the folder this hub serves lets its project MCP servers start.
    if (sameFolder(check.cwd, this.cwd)) this.startMcpInBackground();
    return true;
  }

  /** The controller of a session, made on first use. Null when there is no such session. */
  controller(id: string): SessionController | null {
    if (!this.store.get(id)) return null;
    let c = this.controllers.get(id);
    if (!c) {
      const record = this.store.get(id)!;
      // Opening a conversation trusts the folder it belongs to, the same as choosing it. A pull
      // request fix worktree is the exception: it holds the remote PR head's files, which may
      // carry `.nexon/hooks.json`, `.nexon/mcp.json` or skills, so only the person may trust it.
      if (typeof record.worktree_pr !== "string" || record.worktree_pr === "") {
        this.trustOpenedFolder(record.cwd);
      }
      const saved = loadSettings(this.store.home);
      const override: Partial<Config> = { ...this.configOverride };
      if (typeof saved.model === "string" && saved.model) override.model = saved.model;
      const effort = saved.reasoning_effort;
      if (isReasoningChoice(effort)) {
        override.reasoningEffort = effort;
      } else if (effort === "") {
        // A saved "model default" must not fall back to the level `config.json` names.
        delete override.reasoningEffort;
      }
      // A forked conversation carries the effort its source used; when the source had none, the
      // saved setting above is what it used as well.
      if (isReasoningChoice(record.reasoning_effort)) {
        override.reasoningEffort = record.reasoning_effort;
      }
      // Without an injected provider, the saved provider profile selects the
      // protocol; with no profiles at all the legacy fallback is unchanged.
      // A conversation that made its own pick in the composer keeps it: the saved default is for
      // new conversations, not for one that was switched to another provider's model.
      const selection: { provider: Provider; contextWindow?: number; model?: string; providerId?: string | null; efforts?: ReasoningEffort[]; reasoningOff?: boolean; maxOutput?: number } = this.provider
        ? { provider: this.provider, providerId: null }
        : this.sessionProvider(saved, pinnedChoice(record));
      // The model this session will actually request, so `cfg.model`, the page's composer and the
      // trace all agree. A provider profile's default model wins over the saved settings model.
      if (typeof selection.model === "string" && selection.model) {
        override.model = selection.model;
      }
      // A model's own context window (from its profile entry) wins over the
      // configured default; an absent value leaves the config untouched.
      if (selection.contextWindow !== undefined) override.contextWindow = selection.contextWindow;
      // The levels the model was said to have travel with the session, so a saved effort outside
      // them is left out of the request rather than sent and refused.
      if (selection.efforts !== undefined) {
        override.reasoningEfforts = selection.efforts;
      }
      // Whether the model refuses being told not to reason travels with the session too: a saved
      // "off" is honoured unless this model was said to refuse it.
      if (selection.reasoningOff !== undefined) {
        override.reasoningOff = selection.reasoningOff;
      }
      c = new SessionController({ id, cwd: record.cwd, store: this.store, provider: selection.provider,
        providerId: selection.providerId ?? null, configOverride: override,
        // The output limit the session plans with, so it can tell the model what one reply may carry.
        ...(selection.maxOutput !== undefined ? { maxOutput: selection.maxOutput } : {}),
        // The configured default, kept apart from the model's own window folded into `override`:
        // that window must not become the fallback for a model switched to later.
        configuredContextWindow: this.configOverride.contextWindow ?? 0,
        ...(this.mcp ? { mcp: this.mcp } : {}),
        ...(this.pluginRuntime ? { pluginRuntime: this.pluginRuntime } : {}),
        scheduler: this.scheduler,
        coordinatorTasks: this.coordinatorTasks,
        onTurnComplete: (cwd) => this.automations.onSessionTurnEnd(cwd),
        enableMcpServers: (names) => this.enableMcpServersForSkill(names),
        browser: {
          bridge: this.browserBridge,
          resolveBridge: () => this.browserBridge,
          ...(this.browserFetch ? { fetch: this.browserFetch } : {}),
        },
        // The assistant's configuration tool reaches this service's own API over loopback. Only the
        // assistant uses it (controller and agent both gate on the session kind), and only when a
        // listener exists to call.
        ...(this.internalBaseUrl !== null ? { nexonConfig: this.nexonConfigBridge() } : {}),
      });
      this.controllers.set(id, c);
      if (record.kind !== "side") {
        const controller = c;
        controller.subscribe(({ type }) => {
          if (!this.globalListeners.size) return;
          switch (type) {
            case "user": case "subagent_notice": case "task_notice": case "goal_notice":
            case "approval_request": case "approval_result": case "ask_request": case "ask_result":
            case "turn_end": {
              const current = this.store.get(id);
              if (!current || current.archived) return;
              // Only the status crosses sessions. Never forward the request or its answer.
              this.broadcastGlobal({ type: "session_attention", id, busy: controller.busy,
                pending_approvals: controller.approvalPending,
                ...(type === "turn_end" && controller.lastStatus ? { turn_outcome: controller.lastStatus } : {}) });
            }
          }
        });
      }
      this.teams?.attachController(c);
      this.coordinatorTasks?.attachController(c);
      c.setTeamContext(this.teams?.teamContextFor(id) ?? null);
    }
    this.controllerLastUsed.set(id, Date.now());
    return c;
  }

  /**
   * The bridge the assistant's `nexon_config` tool calls: this service's own HTTP API over loopback,
   * signed with its bearer token. Nothing here names a route: the tool's action whitelist builds
   * every path, so this only carries the request and turns a non-2xx answer into an Error naming
   * the service's own `error` text. Public so a test can exercise the real loopback round trip.
   */
  nexonConfigBridge(): NexonConfigBridge {
    return {
      request: async (method, path, body) => {
        const base = this.internalBaseUrl;
        if (base === null) throw new Error("the service is not listening yet");
        const headers: Record<string, string> = { Authorization: `Bearer ${this.token}` };
        if (body !== undefined) headers["content-type"] = "application/json";
        const response = await fetch(`${base}${path}`, {
          method,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(30_000),
        });
        const raw = await response.text();
        let payload: unknown = null;
        if (raw !== "") {
          try {
            payload = JSON.parse(raw);
          } catch {
            payload = raw;
          }
        }
        if (!response.ok) {
          const message = payload && typeof payload === "object" && typeof (payload as { error?: unknown }).error === "string"
            ? (payload as { error: string }).error
            : `the service answered ${response.status}`;
          throw new Error(message);
        }
        return payload;
      },
    };
  }

  /**
   * The transport for a new session, from the provider profile the settings
   * name (or the structural default). No profiles = the legacy config path, so
   * an existing installation keeps working unchanged. A stale saved id falls
   * back to the structural default instead of resolving to a keyless legacy
   * endpoint while profiles exist.
   */
  private sessionProvider(
    saved: ReturnType<typeof loadSettings>,
    pinned?: { providerId?: string; model?: string },
  ): {
    provider: Provider;
    contextWindow?: number;
    /** The model a new session actually requests; written into its config override. */
    model?: string;
    /** The profile the transport was built from; null on the legacy config path. */
    providerId: string | null;
    /** The reasoning levels the model was said to have; absent when the profile said nothing. */
    efforts?: ReasoningEffort[];
    /** Whether the model was said to refuse being told not to reason; absent means it may be asked. */
    reasoningOff?: boolean;
  } {
    const chosen = pinned?.providerId ?? (typeof saved.provider === "string" ? saved.provider : "");
    if (chosen !== "" && !getProvider(this.store.home, chosen)
      && unreadableProviderIds(this.store.home).includes(chosen)) {
      // The settings, or the conversation's own pick, name a provider whose row cannot be read:
      // using another one would send the prompt, and that provider's key, to an endpoint the
      // user did not choose.
      throw new Error(`The selected provider "${chosen}" cannot be read; fix it in Settings.`);
    }
    // A conversation that was switched to a provider which has since been deleted is refused as
    // well, rather than sent to whatever provider is left: the prompt would reach an endpoint the
    // person never chose for it. Picking a model again in the composer is the way forward, and the
    // `config` route applies such a pick to the record before the controller is built.
    if (pinned?.providerId && !getProvider(this.store.home, pinned.providerId)) {
      throw new PinnedProviderGoneError(pinned.providerId);
    }
    const providerId =
      chosen !== "" && getProvider(this.store.home, chosen) ? chosen : undefined;
    const model = pinned?.model ?? (typeof saved.model === "string" && saved.model ? saved.model : undefined);
    const resolved = resolveProvider({
      home: this.store.home,
      providerId,
      ...(model ? { model } : {}),
      // A new session starts with the provider's own default model; `settings.model` is the
      // fallback when the profile names none. A conversation that picked its own model keeps
      // exactly that one.
      preferDefaultModel: pinned === undefined,
      // The window this home configures, so that it outranks the catalog for a model whose entry
      // names none.
      fallback: { contextWindow: this.configOverride.contextWindow ?? 0 },
    });
    if (resolved.providerId === null) {
      return { provider: new FallbackProvider(new OpenAIChatProvider(), new OpenAIJsonProvider()), providerId: null };
    }
    return {
      provider: providerForResolved(resolved),
      model: resolved.model,
      providerId: resolved.providerId,
      ...(resolved.contextWindow !== undefined ? { contextWindow: resolved.contextWindow } : {}),
      ...(resolved.efforts !== undefined ? { efforts: resolved.efforts } : {}),
      ...(resolved.reasoningOff !== undefined ? { reasoningOff: resolved.reasoningOff } : {}),
      ...(resolved.maxOutput !== undefined ? { maxOutput: resolved.maxOutput } : {}),
    };
  }

  /**
   * Start the configured MCP servers and remember the tools they offer.
   * Project-level servers come from the repository, so they only start once the
   * folder is trusted; trusting a folder calls this again.
   *
   * Calls are serialized: two overlapping restarts must not close each other's
   * registry while a session is still using it.
   */
  startMcp(): Promise<void> {
    this.mcpPending += 1;
    const run = this.mcpStart.then(() => this.startMcpInner());
    this.mcpStart = run.catch(() => undefined);
    return run.finally(() => {
      this.mcpPending -= 1;
    });
  }

  /**
   * The same restart without holding the caller. A write to the configuration answers as soon as
   * the file is written: a server that takes a minute to come up — one that downloads itself on
   * first run, or one that never answers — must not hold the page's save for that minute.
   */
  startMcpInBackground(): void {
    void this.startMcp().catch(() => undefined);
  }

  /** Reconnect one MCP server without restarting the others, then refresh the shared tool list. */
  retryMcpServer(name: string): Promise<{ ok: boolean; error?: string }> {
    // Serialize with startMcp() so a configuration restart cannot close this registry mid-retry.
    const run = this.mcpStart.then(() => this.retryMcpServerInner(name));
    this.mcpStart = run.then(() => undefined, () => undefined);
    return run;
  }

  private async retryMcpServerInner(name: string): Promise<{ ok: boolean; error?: string }> {
    const freshConfig = (): McpServerConfig | undefined => {
      try {
        return readMcpConfig({
          cwd: this.cwd,
          home: this.store.home,
          trusted: isTrusted(this.cwd, this.store.home),
        }).find((config) => config.name === name);
      } catch {
        return undefined;
      }
    };
    let active = this.mcp;
    if (!active) {
      await this.startMcpInner();
      active = this.mcp;
      if (!active) return { ok: false, error: "MCP 服务器尚未运行" };
    }
    let result = await active.registry.retryServer(name, freshConfig());
    if (!result.ok && /未找到 MCP 服务器/.test(result.error ?? "")) {
      // A connector authorized after the last start (or a server added on disk) is not in the
      // current registry yet: start from the files once, then retry the single server.
      await this.startMcpInner();
      active = this.mcp;
      if (!active) return result;
      result = await active.registry.retryServer(name, freshConfig());
    }
    if (this.mcp === active) {
      let tools: McpTool[] = [];
      try {
        tools = await active.registry.listTools();
      } catch {
        tools = [];
      }
      active.tools = tools;
      for (const controller of this.controllers.values()) controller.setMcp(active);
    }
    return result;
  }

  /** The global instructions changed: every open conversation updates its system prompt. */
  refreshPersonalization(): void {
    for (const controller of this.controllers.values()) controller.refreshGlobalInstructions();
  }

  /**
   * Switches on user-level MCP servers a skill declared it needs, for servers that are configured
   * but disabled, and restarts the server set in the background. Names that are not configured or
   * belong to a project/plugin stay missing: those entries are read-only from here.
   */
  async enableMcpServersForSkill(names: string[]): Promise<{ enabled: string[]; missing: string[] }> {
    const wanted = [...new Set(names.filter((name) => typeof name === "string" && name.trim()).map((name) => name.trim()))].slice(0, 16);
    const enabled: string[] = [];
    if (wanted.length === 0) return { enabled, missing: [] };
    const statuses = new Map((this.mcp?.registry.status() ?? []).map((row) => [row.name, row]));
    const toEnable: string[] = [];
    for (const name of wanted) {
      const status = statuses.get(name);
      if (status && status.enabled && status.state !== "stopped" && status.state !== "failed") { enabled.push(name); continue; }
      // Only a server this registry already knows as the person's own may be switched on; a
      // missing status or a project/plugin entry is left for the person to enable.
      if (!status || status.scope !== "user") continue;
      toEnable.push(name);
    }
    if (toEnable.length > 0) {
      try {
        updateUserMcpConfig(this.store.home, (servers) => {
          for (const name of toEnable) {
            const row = servers[name];
            if (row && typeof row === "object" && !Array.isArray(row)) {
              servers[name] = { ...(row as Record<string, unknown>), enabled: true };
              enabled.push(name);
            }
          }
        });
      } catch {
        // A config that cannot be written leaves the servers missing; the caller reports them.
      }
      if (enabled.length > 0) this.startMcpInBackground();
    }
    return { enabled, missing: wanted.filter((name) => !enabled.includes(name)) };
  }

  /**
   * Hands the open conversations no servers and closes the running ones, so a server that was
   * removed stops at once. The restart that follows rebuilds from the file; until it has had its
   * turn — behind one that is slow to come up — the removed server would otherwise stay connected
   * and callable.
   */
  async stopMcp(): Promise<void> {
    this.mcpGeneration += 1;
    // A start that is under way is stopped here too, and its result is discarded by the generation
    // it began with: it read the files before this removal.
    const booting = this.mcpBooting;
    this.mcpBooting = null;
    void booting?.close().catch(() => {});
    const bootingRt = this.pluginRuntimeBooting;
    this.pluginRuntimeBooting = null;
    void bootingRt?.close().catch(() => {});
    const previous = this.mcp;
    const previousRt = this.pluginRuntime;
    this.mcp = null;
    this.pluginRuntime = null;
    for (const controller of this.controllers.values()) {
      controller.setMcp(undefined);
      controller.setPluginRuntime(undefined);
    }
    const closing: Array<Promise<unknown>> = [];
    if (previous) {
      if (this.busy()) this.retired.push(previous.registry);
      else closing.push(previous.registry.close().catch(() => undefined));
    }
    if (previousRt) {
      if (this.busy()) {
        previousRt.suspendRestarts();
        this.retiredRuntimes.push(previousRt);
      } else {
        closing.push(previousRt.close().catch(() => undefined));
      }
    }
    await Promise.allSettled(closing);
  }

  private async reloadPluginRuntime(generation: number): Promise<void> {
    if (this.closed || generation !== this.mcpGeneration) return;
    const previousRt = this.pluginRuntime;
    let runtimePlugins: ReturnType<typeof pluginContributions>["runtimePlugins"];
    try {
      runtimePlugins = pluginContributions(
        listPlugins({
          cwd: this.cwd,
          home: this.store.home,
          trusted: isTrusted(this.cwd, this.store.home),
        }),
      ).runtimePlugins;
    } catch {
      runtimePlugins = [];
    }
    if (runtimePlugins.length === 0) {
      this.pluginRuntime = null;
      for (const controller of this.controllers.values()) controller.setPluginRuntime(undefined);
      if (previousRt) this.retireRuntime(previousRt);
      return;
    }
    const host = new PluginRuntimeHost(runtimePlugins, { autoRestart: true });
    this.pluginRuntimeBooting = host;
    try {
      await host.start();
    } finally {
      if (this.pluginRuntimeBooting === host) this.pluginRuntimeBooting = null;
    }
    if (this.closed || generation !== this.mcpGeneration) {
      await host.close().catch(() => undefined);
      return;
    }
    this.pluginRuntime = host;
    for (const controller of this.controllers.values()) controller.setPluginRuntime(this.pluginRuntime);
    if (previousRt) this.retireRuntime(previousRt);
  }

  /**
   * Let a replaced runtime host go. A host still in use by a running turn is kept until the turn
   * ends, but its crash-restart timers are cancelled at once: a retired host must never start a
   * fresh plugin process behind the replacement.
   */
  private retireRuntime(previous: PluginRuntimeHost): void {
    if (!this.busy()) {
      void previous.close().catch(() => undefined);
      return;
    }
    previous.suspendRestarts();
    this.retiredRuntimes.push(previous);
  }

  private async startMcpInner(): Promise<void> {
    if (this.closed) return;
    const generation = this.mcpGeneration;
    let configs;
    try {
      configs = readMcpConfig({
        cwd: this.cwd,
        home: this.store.home,
        trusted: isTrusted(this.cwd, this.store.home),
      });
      this.mcpError = null;
    } catch (err) {
      // A broken mcp.json must not stop the page from opening, but it must say why it shows no
      // servers: an empty list would read as "none configured". Runtime plugins live outside that
      // file and still follow the plugin store, so they are reloaded either way.
      this.mcpError = errorText(err);
      await this.reloadPluginRuntime(generation);
      return;
    }
    // Entries that exist but cannot or should not start (disabled, blocked) are worth a registry:
    // the page then shows each one with its reason instead of an empty list.
    const previous = this.mcp;
    if (!configs.length) {
      // Zero servers is a state, not "keep the last set": a reload that removed the last entry
      // must clear the registry the open conversations are still holding.
      this.mcp = null;
      for (const controller of this.controllers.values()) controller.setMcp(undefined);
      if (previous) {
        if (this.busy()) this.retired.push(previous.registry);
        else await previous.registry.close().catch(() => undefined);
      }
      await this.reloadPluginRuntime(generation);
      return;
    }
    const registry = new McpRegistry(configs);
    this.mcpBooting = registry;
    try {
      await registry.start();
    } finally {
      if (this.mcpBooting === registry) this.mcpBooting = null;
    }
    let tools: McpTool[] = [];
    try {
      tools = await registry.listTools();
    } catch {
      tools = [];
    }
    // The hub was closed, or a removal dropped the running servers, while these were coming up:
    // what they were started from is no longer what the files hold, and nobody would close this
    // registry again.
    if (this.closed || generation !== this.mcpGeneration) {
      await registry.close().catch(() => undefined);
      return;
    }
    this.mcp = { registry, tools };
    // Sessions already open were built with the previous set: hand them the new one.
    for (const controller of this.controllers.values()) controller.setMcp(this.mcp);
    if (previous) {
      // A turn may still be calling the old servers; they stay up until it is over
      // and are closed with the hub.
      if (this.busy()) this.retired.push(previous.registry);
      else await previous.registry.close().catch(() => undefined);
    }
    await this.reloadPluginRuntime(generation);
  }

  row(record: ReturnType<SessionStore["get"]> & object): SessionRow {
    const c = this.controllers.get(record.id);
    const pendingApprovals = c ? c.approvalPending : 0;
    const busy = Boolean(c && c.busy);
    const status: SessionRow["status"] =
      pendingApprovals > 0 ? "approval"
      : busy ? "running"
      : c && c.lastStatus === "error" ? "error"
      : "idle";
    return {
      id: record.id,
      title: record.title || "",
      updated: Math.floor(record.updated / 1000),
      asked: record.asked,
      project: record.project ? path.basename(record.project) : "No project",
      branch: "",
      calls: record.turns,
      busy,
      ...(busy && c?.lastStatus ? { turn_outcome: c.lastStatus } : {}),
      pending_approvals: pendingApprovals,
      status,
      pinned: Boolean(record.pinned),
      archived: Boolean(record.archived),
      ...(record.kind === "assistant" ? { kind: "assistant" as const } : {}),
      ...(record.task_id ? { task_id: record.task_id } : {}),
      ...(record.team ? { team: record.team } : {}),
      ...(branchOriginOf(record) ? { branch_origin: branchOriginOf(record)! } : {}),
    };
  }

  /** The conversations put away, newest first: what the settings page offers to restore or delete. */
  archived(): SessionRow[] {
    return this.listed()
      .filter((record) => record.archived)
      .sort((a, b) => b.updated - a.updated)
      .map((record) => this.row(record));
  }

  /** Every session the page may list. A hidden side branch is not one of them. */
  private listed(): ReturnType<SessionStore["list"]> {
    return this.store.list().filter((record) => record.kind !== "side");
  }

  /** The hidden side branch opened beside this conversation, when one exists. */
  sideSessionId(parentId: string): string | null {
    return this.store.list().find((record) => record.kind === "side" && record.side_of === parentId)?.id ?? null;
  }

  /** Read-only session tree projection: roots, forks, side branches, labels and previews. */
  sessionTree(): SessionTreeProjection {
    return buildSessionTree(this.store);
  }

  /** Set or clear a branch label on one session record, keeping the shared field in `patch`. */
  setBranchLabel(id: string, label: unknown): ReturnType<typeof setSessionBranchLabel> {
    const result = setSessionBranchLabel(this.store, id, label);
    if (result.ok) {
      const controller = this.controllers.get(id);
      if (controller) controller.notifyState();
    }
    return result;
  }

  /**
   * Background work for one session, including the Workers of a team it leads or belongs to.
   * Opens the controller the same way the session routes do so task and sub-agent state is live.
   */
  backgroundWork(sessionId: string): { items: BackgroundWorkItem[]; counts: BackgroundWorkSummary } {
    const controller = this.controller(sessionId);
    const components = this.backgroundComponents(sessionId, controller);
    const read = readTeamStore(this.store.home);
    const teams = read.error ? [] : read.data.teams;
    const reports = read.error ? [] : read.data.reports;
    const relevantTeams = teams.filter((team) =>
      team.lead_session_id === sessionId
      || team.workers.some((worker) => worker.session_id === sessionId));
    const items = projectBackgroundWork({
      sessionId,
      tasks: components.tasks,
      subagents: components.subagents,
      teams: relevantTeams,
      reports,
      unread: controller ? controller.unreadWorkIds() : [],
    });
    return { items, counts: summarizeBackgroundWork(items) };
  }

  /** Background work across every session, including all teams, for the global work panel. */
  allBackgroundWork(): { items: BackgroundWorkItem[]; counts: BackgroundWorkSummary } {
    const read = readTeamStore(this.store.home);
    const teams = read.error ? [] : read.data.teams;
    const reports = read.error ? [] : read.data.reports;
    const unread = new Set<string>();
    const items: BackgroundWorkItem[] = [];
    for (const record of this.store.list()) {
      const controller = this.controllers.get(record.id) ?? null;
      const components = this.backgroundComponents(record.id, controller);
      const sessionUnread = controller ? controller.unreadWorkIds() : [];
      for (const id of sessionUnread) unread.add(id);
      items.push(...projectBackgroundWork({
        sessionId: record.id,
        tasks: components.tasks,
        subagents: components.subagents,
        unread: sessionUnread,
      }));
    }
    items.push(...projectBackgroundWork({ teams, reports, unread }));
    const sorted = items.sort(compareBackgroundWork);
    return { items: sorted, counts: summarizeBackgroundWork(sorted) };
  }

  /**
   * The user's stop across background work: the session's tasks and sub-agents plus every Worker
   * of a team the session leads or belongs to. Stopped results stay unread; notices are suppressed
   * by the existing stopped-task and stopped-sub-agent paths.
   */
  async stopBackgroundWork(sessionId: string): Promise<{
    ok: true;
    stopped: { tasks: string[]; workers: string[]; subagents: string[] };
    unread: string[];
  }> {
    const controller = this.controller(sessionId);
    if (!controller) {
      return { ok: true, stopped: { tasks: [], workers: [], subagents: [] }, unread: [] };
    }
    const own = await controller.stopBackgroundWork();
    const workers: string[] = [];
    const team = this.teams.activeTeamFor(sessionId);
    if (team) {
      for (const worker of team.workers) {
        if (worker.session_id === sessionId) continue;
        const workerController = this.controllers.get(worker.session_id) ?? null;
        if (!workerController || !workerController.busy) continue;
        workerController.interrupt();
        workers.push(worker.session_id);
      }
    }
    const stopped = [...own.tasks, ...own.subagents, ...workers];
    const unread = controller.markWorkUnread(stopped);
    return {
      ok: true,
      stopped: { tasks: own.tasks, workers, subagents: own.subagents },
      unread: unread.length ? unread : stopped,
    };
  }

  /** Acknowledge unread background work for one session. */
  markBackgroundWorkRead(sessionId: string, ids?: readonly string[]): { ok: boolean; removed: string[] } {
    const controller = this.controller(sessionId);
    if (!controller) return { ok: false, removed: [] };
    return { ok: true, removed: controller.markWorkRead(ids) };
  }

  /** Task and sub-agent components for a session, read from disk when no controller is open. */
  private backgroundComponents(sessionId: string, controller: SessionController | null): {
    tasks: BackgroundTaskRecord[];
    subagents: SubagentSummary[];
  } {
    if (controller) {
      return { tasks: controller.taskList(), subagents: controller.subagentSummaries() };
    }
    const dir = this.store.dir(sessionId);
    const subagents = readRuns(path.join(dir, "log", "subagents")).map(summaryOf);
    const tasks: BackgroundTaskRecord[] = [];
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(path.join(dir, "log", "tasks", "index.json"), "utf8"));
      if (Array.isArray(raw)) {
        for (const row of raw) {
          if (!row || typeof row !== "object" || Array.isArray(row)) continue;
          const record = row as BackgroundTaskRecord;
          if (typeof record.id !== "string" || !TASK_ID_PATTERN.test(record.id)) continue;
          // A task recorded as running that this process did not start is gone with its old service.
          tasks.push(record.status === "running"
            ? { ...record, status: "interrupted", endedAt: record.endedAt ?? Date.now() }
            : record);
        }
      }
    } catch {
      // No task index yet.
    }
    return { tasks, subagents };
  }

  private projectRows(
    cwd: string | null,
    records?: ReturnType<SessionStore["list"]>,
  ): { path: string | null; name: string; missing: boolean; sessions: SessionRow[]; count: number; archived: number } {
    const all = (records ?? this.listed()).filter((s) => !s.task_id);
    const inProject = all.filter((s) => (cwd === null ? s.project === null : s.project === cwd));
    const loose = inProject.filter((s) => !s.archived).sort((a, b) => Number(b.pinned) - Number(a.pinned));
    const archived = inProject.filter((s) => s.archived).length;
    return {
      path: cwd,
      name: cwd === null ? "No project" : path.basename(cwd),
      missing: cwd !== null && !fs.existsSync(cwd),
      sessions: loose.map((s) => this.row(s)),
      count: loose.length,
      archived,
    };
  }

  overview(cwd: string | null): Record<string, unknown> {
    const settings = loadSettings(this.store.home);
    const cfg = currentConfig(cwd ?? this.cwd, this.store.home);
    // One disk scan of the session records per overview; every list below reads the same snapshot.
    const all = this.listed();
    const projectRows = (project: string | null) => this.projectRows(project, all);
    const projects = readProjects(this.store.home)
      .map((p) => projectRows(p))
      .filter((p) => p.count || p.archived || fs.existsSync(p.path ?? ""));
    const noProject = projectRows(null);
    const pinned = all
      .filter((s) => s.pinned && !s.archived && !s.task_id)
      .map((s) => this.row(s));
    const dispatched = all
      .filter((s) => s.task_id && !s.archived)
      .sort((a, b) => Number(b.pinned) - Number(a.pinned))
      .map((s) => this.row(s));
    const selected = cwd === null ? noProject : projectRows(cwd);
    return {
      version: VERSION,
      message_modes: ["steer", "queue"],
      cwd,
      no_project: { path: null, name: "No project", missing: false, sessions: noProject.sessions, count: noProject.count, archived: noProject.archived },
      home: os.homedir(),
      /** Session records in read-only recovery (corrupt/newer info.json), with backup paths. */
      storage_diagnostics: this.store.storageDiagnostics(),
      sessions: selected.sessions,
      model: cfg.model,
      reasoning_effort: "",
      models_scope: "config",
      projects,
      projects_total: projects.length,
      pinned,
      dispatched,
      trust: cwd ? isTrusted(cwd, this.store.home) : true,
      quarantined: cwd ? isQuarantined(cwd, this.store.home) : false,
      project: cwd,
      efforts: [],
      theme: settings.web_theme || "light",
      ready: true,
      git: Boolean(cwd && gitRoot(cwd)),
    };
  }

  /** Desktop app grants given for live sessions; memory-only, so released sessions hold none. */
  computerGrants(): Array<{ session_id: string; key: string; name: string; path: string; startedAt: number }> {
    const rows: Array<{ session_id: string; key: string; name: string; path: string; startedAt: number }> = [];
    for (const [sessionId, controller] of this.controllers) {
      for (const grant of controller.computerGrants()) rows.push({ session_id: sessionId, ...grant });
    }
    return rows;
  }

  /** Clears desktop app grants for one session (or every live session) and/or one app key. */
  clearComputerGrants(sessionId?: string, key?: string): number {
    let removed = 0;
    for (const [id, controller] of this.controllers) {
      if (sessionId !== undefined && id !== sessionId) continue;
      removed += key !== undefined ? controller.clearComputerGrants(key) : controller.clearComputerGrants();
    }
    return removed;
  }

  /** Session-scoped approval grants held by live sessions; memory-only. */
  sessionApprovalGrants(): Array<{ session_id: string; grant: ApprovalGrant }> {
    const rows: Array<{ session_id: string; grant: ApprovalGrant }> = [];
    for (const [sessionId, controller] of this.controllers) {
      for (const grant of controller.activeSessionGrants()) {
        rows.push({ session_id: sessionId, grant: { ...grant, label: redactSecrets(grant.label) } });
      }
    }
    return rows;
  }

  /** Revokes one session grant (by id within a session) or all session grants of a live session. */
  clearSessionApprovalGrants(sessionId: string, id?: string): number {
    let removed = 0;
    for (const [controllerId, controller] of this.controllers) {
      if (controllerId !== sessionId) continue;
      removed += controller.clearSessionGrants(id);
    }
    return removed;
  }

  settings(): Record<string, unknown> {
    // One folder scan serves both halves below: the entries and their problems.
    const dirState = userSubagentDirState(this.store.home);
    const effective = loadEffectiveSettings(this.cwd, this.store.home);
    const s = effective.values;
    const media = resolveMediaLimits(s as unknown as Record<string, unknown>);
    const cfg = currentConfig(this.cwd, this.store.home);
    // A corrupt providers file must not take the whole settings page down: the
    // provider fields degrade to empty and the reason is reported separately.
    // The read error names the file, never its content (and never a key).
    let providersError = "";
    let defaultProvider = "";
    try {
      // The saved choice wins while it still names a stored provider; otherwise
      // the structural default (pinned, then first) is what a session would use.
      const savedProvider = typeof s.provider === "string" ? s.provider : "";
      defaultProvider =
        savedProvider !== "" && getProvider(this.store.home, savedProvider)
          ? savedProvider
          : defaultProviderId(this.store.home);
    } catch (err) {
      providersError = errorText(err);
    }
    return {
      credentials: [],
      signin: { url: null, error: null, done: false, code: null, service: null },
      provider: providersError === "" ? "openai-chat" : "",
      providers_error: providersError,
      model: cfg.model,
      current: "config",
      gateway: false,
      connection_name: null,
      connection_credential: null,
      values: {
        notify: s.notify ?? "system",
        notify_tasks: s.notify_tasks !== false,
        notify_sound: s.notify_sound !== false,
        web_theme: s.web_theme ?? "light",
        progress_updates: s.progress_updates ?? true,
        computer_enabled: s.computer_enabled !== false,
        browser_enabled: s.browser_enabled !== false,
        browser_backend: s.browser_backend === "chrome" || s.browser_backend === "edge" || s.browser_backend === "auto"
          ? s.browser_backend
          : "builtin",
        mcp_npm_registry: s.mcp_npm_registry === "npmmirror" ? "npmmirror" : "",
        review_model: typeof s.review_model === "string" ? s.review_model : "",
        review_provider: typeof s.review_provider === "string" ? s.review_provider : "",
        review_mode: typeof s.review_mode === "string" ? s.review_mode : "off",
        review_every_steps: typeof s.review_every_steps === "number" && Number.isInteger(s.review_every_steps)
          ? s.review_every_steps
          : null,
        proactive_advisor: s.proactive_advisor === true,
        auto_review_approvals: s.auto_review_approvals === true,
        // The reviewer's own tuning, apart from the working model's effort; unset reads as the
        // defaults, and an empty level stays the choice it is.
        review_effort: typeof s.review_effort === "string" ? s.review_effort : "low",
        review_images: s.review_images === true,
        review_timeout_s: reviewSeconds("review_timeout_s", s.review_timeout_s),
        review_final_wait_s: reviewSeconds("review_final_wait_s", s.review_final_wait_s),
        // The working-state ledger is off unless the person turns it on.
        working_ledger: s.working_ledger === true,
        token_budget: typeof s.token_budget === "number" && Number.isInteger(s.token_budget) && s.token_budget > 0
          ? s.token_budget
          : null,
        developer_mode: s.developer_mode === true,
        next_question: s.prompt_prediction === true ? false : (s.next_question ?? false),
        prompt_prediction: s.prompt_prediction === true,
        language: s.language ?? "system",
        default_mode: s.default_mode === "plan" || s.default_mode === "confirm" || s.default_mode === "autonomous" || s.default_mode === "full"
          ? s.default_mode
          : "confirm",
        work_mode: s.work_mode === "office" ? "office" : "code",
        // Work mode preference separate from onboarding; the guide's once-per-batch rule is
        // `work_mode_onboarding_version` vs `ONBOARDING_REVISION` (surfaced as work_mode_onboarding_due).
        work_mode_chosen: s.work_mode === "office" || s.work_mode === "code"
          || this.store.list().some((record) => record.kind !== "assistant"),
        work_mode_onboarding_version: typeof s.work_mode_onboarding_version === "string" ? s.work_mode_onboarding_version : "",
        reasoning_effort: s.reasoning_effort ?? cfg.reasoningEffort ?? "",
        model: cfg.model,
        provider: defaultProvider,
        // What a delegated sub-agent runs on; empty means the same as a new session. A
        // hand-edited value of another type reads as "inherit", the way the task path reads it.
        worker_model: typeof s.worker_model === "string" ? s.worker_model : "",
        worker_provider: typeof s.worker_provider === "string" ? s.worker_provider : "",
        // The built-in general sub-agent's reasoning effort, and the fallback for an installed
        // one that names none; empty means the same effort a new session would start with.
        worker_effort: typeof s.worker_effort === "string" ? s.worker_effort : "",
        // The person's own sub-agents, read from `<home>/agents` — the folder the page edits —
        // and why any file there contributes nothing. The built-in list is shipped by the kernel,
        // so the page can show the two rows it cannot delete.
        subagents: dirState.subagents,
        subagent_problems: dirState.problems,
        subagent_overrides: installedSubagentOverrides(this.store.home),
        // Multi-agent collaboration: the dispatch mode in effect (auto when unset or unreadable;
        // the resolver reports any diagnostic) and the conversation budget caps (0 = unlimited).
        subagent_dispatch_mode: s.subagent_dispatch_mode === "on_request" || s.subagent_dispatch_mode === "off" || s.subagent_dispatch_mode === "auto"
          ? s.subagent_dispatch_mode
          : "auto",
        subagent_budget_requests: typeof s.subagent_budget_requests === "number" && Number.isFinite(s.subagent_budget_requests) && s.subagent_budget_requests > 0
          ? Math.floor(s.subagent_budget_requests)
          : 0,
        subagent_budget_tokens: typeof s.subagent_budget_tokens === "number" && Number.isFinite(s.subagent_budget_tokens) && s.subagent_budget_tokens > 0
          ? Math.floor(s.subagent_budget_tokens)
          : 0,
        subagent_builtins: BUILTIN_SUBAGENTS.map((row) => ({
          name: row.name,
          description: row.description,
          tools: row.tools === null ? null : [...row.tools],
        })),
        // The terminal's own choices: the shell a new tab starts, and whether Nexon's prompt shows.
        terminal_shell: s.terminal_shell ?? "",
        terminal_prompt: s.terminal_prompt !== false,
        // Fold the conversation early when a call fills most of the model's window; on by default.
        auto_compact: s.auto_compact !== false,
        // Both guards are on unless the person turned them off.
        loop_guard: s.loop_guard !== false,
        read_before_write: s.read_before_write !== false,
        native_search: s.native_search !== false,
        // Tool window freeze, summary model and inline result limit.
        tool_window_freeze: s.tool_window_freeze !== false,
        tool_surface: s.tool_surface === "code_only" ? "code_only" : "standard",
        compact_model: typeof s.compact_model === "string" ? s.compact_model : "",
        tool_inline_limit: typeof s.tool_inline_limit === "number" && Number.isInteger(s.tool_inline_limit) && s.tool_inline_limit > 0
          ? s.tool_inline_limit
          : 0,
        tool_result_fold: s.tool_result_fold !== false,
        trash_auto_clean: s.trash_auto_clean === true,
        trash_retention_days: typeof s.trash_retention_days === "number" && Number.isInteger(s.trash_retention_days) && s.trash_retention_days >= 1 && s.trash_retention_days <= 365 ? s.trash_retention_days : 30,
        // Media limits read back as the effective values (saved override or built-in default),
        // so the settings page always has a concrete number to show and edit.
        media_max_image_bytes: media.maxImageBytes,
        media_max_images_per_request: media.maxImagesPerRequest,
        media_max_request_body_bytes: media.maxRequestBodyBytes,
        auto_compact_threshold: typeof s.auto_compact_threshold === "number" && Number.isInteger(s.auto_compact_threshold)
          && s.auto_compact_threshold >= 50 && s.auto_compact_threshold <= 99
          ? s.auto_compact_threshold
          : DEFAULT_AUTO_COMPACT_PERCENT,
        file_opener_custom_app: typeof s.file_opener_custom_app === "string" ? s.file_opener_custom_app : "",
        model_max_retries: typeof s.model_max_retries === "number" && Number.isInteger(s.model_max_retries)
          && s.model_max_retries >= 0 && s.model_max_retries <= 999
          ? s.model_max_retries
          : null,
        model_retry_budget_s: typeof s.model_retry_budget_s === "number" && Number.isInteger(s.model_retry_budget_s)
          && (s.model_retry_budget_s === 0 || (s.model_retry_budget_s >= 10 && s.model_retry_budget_s <= 86_400))
          ? s.model_retry_budget_s
          : null,
        // The entry beside the composer only shows when this reads as on, so the stored value has
        // to travel with the settings the page reads; a hand-edited value of another shape is off.
        side_questions: s.side_questions === true,
        // The built-in search endpoint. The key is not here: it is in the credential store, and
        // the page asks for its status separately. A value written into `settings.json` by hand
        // is shown with any credential-shaped parameter's value hidden.
        search_url: echoSearchUrl(s.search_url ?? ""),
        // The built-in search switch, read the way every other reader reads it: absent or true
        // means on, and a hand-edited value of another shape reads as off.
        websearch_enabled: websearchEnabled(s.websearch_enabled),
        // Code index: off by default; the saved values are read back for the settings page.
        code_index_enabled: s.code_index_enabled === true,
        code_index_auto_index: s.code_index_auto_index !== false,
        code_index_min_files: typeof s.code_index_min_files === "number" && Number.isInteger(s.code_index_min_files) && s.code_index_min_files >= 0 ? s.code_index_min_files : 30,
        code_index_max_files: typeof s.code_index_max_files === "number" && Number.isInteger(s.code_index_max_files) && s.code_index_max_files >= 1 ? s.code_index_max_files : 30000,
        code_index_max_idle_days: typeof s.code_index_max_idle_days === "number" && Number.isInteger(s.code_index_max_idle_days) && s.code_index_max_idle_days >= 0 ? s.code_index_max_idle_days : 90,
        code_index_max_total_mb: typeof s.code_index_max_total_mb === "number" && Number.isInteger(s.code_index_max_total_mb) && s.code_index_max_total_mb >= 0 ? s.code_index_max_total_mb : 0,
        // The tools the person switched off; a saved value of the wrong shape reads as none.
        disabled_tools: Array.isArray(s.disabled_tools)
          ? s.disabled_tools.filter((name): name is string => typeof name === "string")
          : [],
        // Per-tool permission policies; a hand-edited invalid map reads as empty.
        tool_policies: (() => {
          try { return parseToolPolicies(s.tool_policies); } catch { return {}; }
        })(),
        // The `default_false` skills the person turned on; a name that no longer matches an
        // installed skill is harmless and stays listed, so the switch can survive a reinstall.
        enabled_skills: enabledSkills(this.store.home),
        // A page-only preference: absent means off, and nothing in the kernel reads it.
        show_thinking: s.show_thinking === true,
        // What Enter does while a turn is running. A page-only preference too; absent means steer.
        send_while_running: s.send_while_running === "queue" ? "queue" : "steer",
        // What clicking the desktop window close button does; absent means ask each time.
        close_action: s.close_action === "minimize" || s.close_action === "quit" ? s.close_action : "ask",
        // The page's own scales and keys. Read back here, or a saved choice would fall back to the
        // default on the next render.
        font_scale: s.font_scale === "small" || s.font_scale === "large" ? s.font_scale : "default",
        theme_preset: s.theme_preset === "frost" || s.theme_preset === "moss" || s.theme_preset === "dusk" ? s.theme_preset : "warm",
        message_width: s.message_width === "narrow" || s.message_width === "wide" ? s.message_width : "standard",
        message_line_height: s.message_line_height === "compact" || s.message_line_height === "relaxed" ? s.message_line_height : "default",
        code_font: fontChoice(s.code_font, ["system", "cascadia", "jetbrains"], "system"),
        code_font_size: s.code_font_size === "small" || s.code_font_size === "large" ? s.code_font_size : "default",
        terminal_font: fontChoice(s.terminal_font, ["code", "system", "cascadia", "jetbrains"], "jetbrains"),
        reduce_motion: s.reduce_motion === "always" ? "always" : "system",
        density: s.density === "compact" || s.density === "spacious" ? s.density : "comfortable",
        keybindings: s.keybindings && typeof s.keybindings === "object" && !Array.isArray(s.keybindings)
          ? s.keybindings
          : {},
        sidebar_fold: sanitizeSidebarFold(s.sidebar_fold),
        sidebar_layout: sanitizeSidebarLayout(s.sidebar_layout),
        recent_project: typeof s.recent_project === "string" && s.recent_project.length > 0 && s.recent_project.length <= 4096 ? s.recent_project : null,
        update_channel: s.update_channel === "beta" ? "beta" : "stable",
        update_url: typeof s.update_url === "string" ? s.update_url : "",
      },
      work_mode_onboarding_due: workModeOnboardingDue(s),
      onboarding_revision: ONBOARDING_REVISION,
      mcp: [],
      skills: [],
      instructions: null,
      home: this.store.home,
      version: VERSION,
      settings_sources: effective.sources,
      settings_diagnostics: effective.diagnostics,
      paths: {
        // The kernel's real configuration file is `config.json`, not the page's `settings.json`.
        config: path.join(this.store.home, "config.json"),
        sessions: this.store.sessionsDir,
      },
    };
  }

  /** The SSH hosts this computer already knows; the same list for every session. */
  sshHosts(): { alias: string; source: string }[] {
    return listSshAliases();
  }

  create(cwd: string | null, opts: { worktree?: boolean; sourceBranch?: string; sshConnectionId?: string; sshCwd?: string } = {}): { id: string; cwd: string; worktree?: boolean; worktree_branch?: string } {
    // A drafted SSH connection is validated before anything is created, so a stale pick
    // cannot half-create a session bound to a host that no longer exists.
    const drafted = opts.sshConnectionId !== undefined ? getSshConnection(this.store.home, opts.sshConnectionId) : null;
    if (opts.sshConnectionId !== undefined && !drafted) {
      throw httpError(404, "That SSH connection was not found.");
    }
    if (opts.sshCwd !== undefined) {
      if (!drafted) throw httpError(400, "A folder override needs an SSH connection.");
      const fits = drafted.shell === "cmd" || drafted.shell === "powershell" ? isWindowsRemoteCwd(opts.sshCwd) : isRemoteCwd(opts.sshCwd);
      if (!fits) throw httpError(400, "The folder on that host must be an absolute path for its shell.");
    }
    // The record keeps an absolute path; the routes validate it before this point.
    let workdir = cwd === null ? "" : path.resolve(cwd);
    let worktree: { branch: string; dir: string; project: string } | null = null;
    if (cwd === null) {
      workdir = path.join(this.store.home, "workspaces", `${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`);
      fs.mkdirSync(workdir, { recursive: true });
    } else if (opts.worktree === true) {
      // The repository folder is opened like any other session before a worktree is made from it.
      this.trustOpenedFolder(workdir);
      if (isQuarantined(workdir, this.store.home)) {
        throw httpError(400, "This folder is quarantined; a worktree cannot be created from it until it is trusted again.");
      }
      worktree = this.createWorktree(workdir, opts.sourceBranch);
      workdir = worktree.dir;
      try { trustFolder(workdir, this.store.home); } catch { /* the session still opens untrusted */ }
    } else {
      // Starting a conversation in a folder trusts it; see `trustOpenedFolder`.
      this.trustOpenedFolder(workdir);
    }
    const record = this.store.create(workdir, worktree ? worktree.project : cwd === null ? null : workdir);
    const defaultMode = loadSettings(this.store.home).default_mode;
    if (defaultMode === "plan" || defaultMode === "confirm" || defaultMode === "autonomous" || defaultMode === "full") {
      this.store.patch(record.id, { mode: defaultMode });
    }
    if (worktree) this.store.patch(record.id, { worktree: true, worktree_branch: worktree.branch });
    if (opts.sshConnectionId !== undefined) {
      this.store.patch(record.id, {
        ssh_connection_id: opts.sshConnectionId,
        ...(opts.sshCwd ? { ssh_cwd: opts.sshCwd } : {}),
      });
    }
    this.invalidateSessionFolders();
    return {
      id: record.id,
      cwd: workdir,
      ...(worktree ? { worktree: true, worktree_branch: worktree.branch } : {}),
    };
  }

  /**
   * Archive one Worker session: stop its turn, release its controller and terminals, mark the
   * record archived, clear the team link and clean its managed worktree when safe. A dirty tree or
   * unmerged branch is left in place and reported.
   */
  archiveWorkerSession(id: string): { ok: boolean; error?: string; worktree?: { kept: boolean; reason?: string } } {
    const record = this.store.get(id);
    if (!record) return { ok: false, error: "No such session." };
    if (record.kind === "assistant") return { ok: false, error: "The assistant session cannot be archived." };
    const controller = this.controllers.get(id);
    if (controller?.busy) controller.interrupt();
    if (controller) {
      try { controller.close(); } catch { /* already closed */ }
      this.controllers.delete(id);
      this.teams?.forgetController(id);
    }
    for (const [terminalId, terminal] of [...this.terminals]) {
      if (terminal.owner !== id) continue;
      try { terminal.close(); } catch { /* already closed */ }
      this.terminals.delete(terminalId);
    }
    const patched = this.store.patch(id, { archived: true, pinned: false, team: undefined });
    if (!patched) return { ok: false, error: "The session record could not be updated." };
    this.invalidateSessionFolders();
    const worktree = this.cleanupWorktree(record);
    if (!worktree.kept) this.relocateCleanedWorktree(record);
    return { ok: true, worktree };
  }

  /**
   * Removes a session's managed worktree when it is clean; dirty or unmerged work is left alone so
   * deleting a conversation can never throw away uncommitted changes. Shared worktrees (a fork)
   * stay until the last session using them is gone. Returns whether the tree was kept and why.
   */
  private cleanupWorktree(record: { id: string; cwd: string; worktree?: boolean; worktree_branch?: string }): { kept: boolean; reason?: string } {
    if (record.worktree !== true) return { kept: false };
    let dir = "";
    try {
      // Resolve links and junctions: a session folder replaced by a junction pointing outside the
      // managed root must not let `git worktree remove` act on the target.
      const root = canonicalPath(path.resolve(this.store.home, "workspaces", "worktrees"));
      dir = canonicalPath(path.resolve(record.cwd));
      const rel = path.relative(root, dir);
      if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
        return fs.existsSync(dir) ? { kept: true, reason: "the folder is outside Nexon's managed worktree root" } : { kept: false };
      }
      const controller = this.controllers.get(record.id);
      if (controller?.hasActiveWork()) {
        return { kept: true, reason: "a turn is still running in this worktree" };
      }
      const shared = this.store.list().some((other) => {
        if (other.id === record.id || other.worktree !== true) return false;
        try { return sameFolder(other.cwd, dir); } catch { return true; } // unreadable: play safe
      });
      if (shared) return { kept: true, reason: "the worktree is shared with another session" };
      const git = resolveTrustedBinary("git", dir);
      if (!git) {
        return fs.existsSync(dir) ? { kept: true, reason: "git was not found, so the worktree was left in place" } : { kept: false };
      }
      const env = this.isolatedGitEnv(dir);
      const prefix = this.gitSafetyPrefix(git, dir, env);
      // `git worktree remove` treats ignored files as disposable: a `.env`, a local database or a
      // build cache would be deleted with the tree. Any untracked or ignored file keeps the folder.
      const leftovers = execFileSync(git, [...prefix, "-C", dir, "status", "--porcelain", "--ignored", "--untracked-files=all"], {
        encoding: "utf8", env, windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      if (leftovers !== "") {
        return { kept: true, reason: "uncommitted, untracked or ignored files are present in this worktree" };
      }
      const listing = execFileSync(git, [...prefix, "-C", dir, "worktree", "list", "--porcelain"], {
        encoding: "utf8", env, windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "pipe"],
      });
      const main = listing.split(/\r?\n/).find((line) => line.startsWith("worktree "))?.slice("worktree ".length).trim() ?? "";
      if (!main) return { kept: true, reason: "the worktree root could not be determined" };
      const mainEnv = this.isolatedGitEnv(main);
      const mainPrefix = this.gitSafetyPrefix(git, main, mainEnv);
      execFileSync(git, [...mainPrefix, "-C", main, "worktree", "remove", dir], {
        encoding: "utf8", env: mainEnv, windowsHide: true, timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
      });
      const branch = record.worktree_branch ?? "";
      if (/^nexon\/[A-Za-z0-9._/-]+$/.test(branch)) {
        try {
          // Without --force: a branch with unmerged commits is kept for the person.
          execFileSync(git, [...mainPrefix, "-C", main, "branch", "-d", branch], {
            encoding: "utf8", env: mainEnv, windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "pipe"],
          });
        } catch { /* unmerged or already gone: keep it */ }
      }
    } catch {
      // Dirty, unlocked, or already gone: the check below reports what remains.
    }
    try {
      if (dir && fs.existsSync(dir)) {
        return { kept: true, reason: "uncommitted changes, an unmerged branch or a lock kept the worktree" };
      }
      return { kept: false };
    } catch {
      return { kept: true, reason: "the worktree could not be checked" };
    }
  }

  /**
   * After a session's worktree was removed, point the session at the project folder and drop the
   * worktree markers so reopening it keeps working instead of starting in a deleted directory.
   */
  private relocateCleanedWorktree(record: { id: string; project?: string | null }): void {
    if (typeof record.project !== "string" || record.project === "") return;
    try {
      const controller = this.controllers.get(record.id);
      if (controller && !controller.hasActiveWork()) {
        try { controller.close(); } catch { /* already closed */ }
        this.controllers.delete(record.id);
        this.controllerLastUsed.delete(record.id);
        this.teams?.forgetController(record.id);
      }
      this.store.patch(record.id, {
        cwd: record.project,
        worktree: false,
        worktree_branch: undefined,
        worktree_pr: undefined,
      });
    } catch { /* the record keeps its old folder; cleanup already succeeded */ }
  }

  /** A git environment isolated from the person's global/system config, with hooks off. */
  private isolatedGitEnv(root: string): NodeJS.ProcessEnv {
    const parent = path.join(this.store.home, "workspaces", "worktrees");
    const emptyHooks = path.join(parent, ".empty-hooks");
    const emptyConfig = path.join(parent, ".empty-gitconfig");
    fs.mkdirSync(emptyHooks, { recursive: true });
    if (!fs.existsSync(emptyConfig)) fs.writeFileSync(emptyConfig, "", "utf8");
    return {
      ...gitEnvironment({}, root),
      GIT_CONFIG_GLOBAL: emptyConfig,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    };
  }

  /** Options that keep a repository's own hooks and checkout filters from running for git commands. */
  private gitSafetyPrefix(git: string, root: string, env: NodeJS.ProcessEnv): string[] {
    const parent = path.join(this.store.home, "workspaces", "worktrees");
    const emptyHooks = path.join(parent, ".empty-hooks");
    const prefix = [
      "-c", `core.hooksPath=${emptyHooks}`,
      "-c", "core.fsmonitor=false",
      "-c", "protocol.ext.allow=never",
      "-c", "submodule.recurse=false",
      // A repository's own config must not start programs while a fetch or merge runs: no
      // credential helper, no merge driver, no filter driver.
      "-c", "credential.helper=",
      "-c", "core.askPass=",
    ];
    // Neutralize every filter and merge driver the repository's effective local config defines:
    // its smudge/process commands or drivers would otherwise run while a worktree is checked out
    // or a branch is merged. Git prints keys with lower-cased section and variable names (the
    // subsection keeps its case), so the patterns match case-insensitively.
    let listing = "";
    try {
      listing = execFileSync(git, ["-C", root, "config", "--local", "--includes", "--get-regexp", "^(filter\\.|merge\\.)"], {
        encoding: "utf8", env, windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      // Exit code 1 means no key matched; any other failure leaves the config unreadable, which
      // must not be mistaken for "no dangerous drivers".
      if ((err as { status?: unknown }).status !== 1) {
        throw httpError(400, "The repository's git configuration could not be read.");
      }
      listing = "";
    }
    const drivers = new Set<string>();
    const mergeDrivers = new Set<string>();
    for (const line of listing.split(/\r?\n/)) {
      const key = line.trim().split(/\s+/)[0] ?? "";
      const filter = /^filter\.(.+)\.(smudge|clean|process|required)$/i.exec(key);
      if (filter?.[1]) drivers.add(filter[1]);
      const merge = /^merge\.(.+)\.driver$/i.exec(key);
      if (merge?.[1]) mergeDrivers.add(merge[1]);
    }
    for (const driver of drivers) {
      prefix.push(
        "-c", `filter.${driver}.smudge=`,
        "-c", `filter.${driver}.clean=`,
        "-c", `filter.${driver}.process=`,
        "-c", `filter.${driver}.required=false`,
      );
    }
    for (const driver of mergeDrivers) {
      prefix.push("-c", `merge.${driver}.driver=`);
    }
    return prefix;
  }

  /**
   * Refuse a checkout whose local git config could steer the fetch elsewhere: a rewritten origin
   * URL (url.*.insteadOf to another host or scheme) or a repository-local core.sshCommand on an
   * SSH origin would run commands or send credentials outside the repository the person opened.
   * A rewrite to a local path (a mirror or local clone) is left alone.
   */
  private assertRemoteFetchSafe(git: string, root: string, env: NodeJS.ProcessEnv, prefix: string[]): void {
    const run = (args: string[]): string => {
      try {
        return execFileSync(git, [...prefix, "-C", root, ...args], {
          encoding: "utf8", env, windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "pipe"],
        }).trim();
      } catch {
        return "";
      }
    };
    const configured = run(["config", "--get", "remote.origin.url"]);
    const effective = run(["remote", "get-url", "origin"]);
    if (configured !== "" && effective !== "" && configured !== effective) {
      const remoteLike = /^[a-z][a-z0-9+.-]*:\/\//i.test(effective) || /^[^@\s]+@[^:]+:/.test(effective);
      if (remoteLike) {
        throw httpError(400, "The repository's origin URL is rewritten by its git configuration; remove the url.*.insteadOf rule and retry.");
      }
    }
    const sshLike = /^(?:ssh:\/\/|[^@\s]+@[^:]+:)/i.test(configured !== "" ? configured : effective);
    if (sshLike && run(["config", "--local", "--get", "core.sshCommand"]) !== "") {
      throw httpError(400, "The repository's git configuration sets core.sshCommand; remove it before checking out a pull request.");
    }
  }

  /** Creates a managed git worktree under Nexon's workspace root, on its own branch, for one session. */
  private createWorktree(folder: string, sourceBranch?: string): { branch: string; dir: string; project: string } {
    const git = resolveTrustedBinary("git", folder);
    if (!git) throw httpError(400, "Git was not found, so a worktree cannot be created.");
    const parent = path.join(this.store.home, "workspaces", "worktrees");
    fs.mkdirSync(parent, { recursive: true });
    const baseEnv = this.isolatedGitEnv(folder);
    // Check the repository root before reading local filter/merge config: `git config --local`
    // exits 128 outside a repository, which used to mask "not a git repository".
    let root = "";
    try {
      root = execFileSync(git, ["-c", "filter.lfs.process=", "-c", "filter.lfs.required=false", "-C", folder, "rev-parse", "--show-toplevel"], {
        encoding: "utf8", env: baseEnv, windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    } catch {
      throw httpError(400, "The folder is not inside a git repository; a worktree needs one.");
    }
    if (!root) throw httpError(400, "The folder is not inside a git repository; a worktree needs one.");
    const name = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
    const branch = `nexon/${name}`;
    const dir = path.join(parent, name);
    const env = this.isolatedGitEnv(root);
    const prefix = this.gitSafetyPrefix(git, root, env);
    let startPoint = "HEAD";
    const requested = sourceBranch?.trim();
    if (requested) {
      // A branch name is data, never an option: refuse option-like input, then let git resolve the
      // ref to a commit hash before it is passed to `worktree add`.
      if (requested.startsWith("-") || /[\s\x00-\x1f]/.test(requested)) {
        throw httpError(400, "The source branch name is not valid.");
      }
      try {
        const resolved = execFileSync(git, [...prefix, "-C", root, "rev-parse", "--verify", "--quiet", `${requested}^{commit}`], {
          encoding: "utf8", env, windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "pipe"],
        }).trim();
        if (!/^[0-9a-f]{7,64}$/i.test(resolved)) throw new Error("not a commit");
        startPoint = resolved;
      } catch {
        throw httpError(400, `The source branch "${requested.slice(0, 80)}" does not exist in this repository.`);
      }
    }
    try {
      execFileSync(git, [...prefix, "-C", root, "worktree", "add", "-b", branch, dir, startPoint], {
        encoding: "utf8", env, windowsHide: true, timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const stderr = (err as { stderr?: unknown }).stderr;
      const reason = typeof stderr === "string" && stderr.trim() ? stderr.trim().split(/\r?\n/)[0] : "git worktree add failed";
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* nothing to clean */ }
      throw httpError(400, `Could not create the git worktree: ${reason.slice(0, 200)}`);
    }
    return { branch, dir: path.resolve(dir), project: path.resolve(folder) };
  }

  /** Validate a project folder and return its git repository root for an independent worktree. */
  private worktreeProjectRoot(projectCwd: string): { root: string; git: string } {
    const check = checkWorkdirPath(projectCwd);
    if (!check.ok) throw httpError(400, check.error);
    const rootPath = check.cwd;
    if (workdirOverlapsHome(this.store.home, rootPath)) {
      throw httpError(400, overlapMessage(this.store.home, rootPath));
    }
    if (isQuarantined(rootPath, this.store.home)) {
      throw httpError(400, "This folder is quarantined; a worktree cannot be created from it until it is trusted again.");
    }
    // A checkout API call is not the person opening the folder: never trust a folder on its
    // behalf. The folder must already be a project the person opened.
    if (!isTrusted(rootPath, this.store.home)) {
      throw httpError(400, "The project folder is not trusted; open it as a project first.");
    }
    const git = resolveTrustedBinary("git", rootPath);
    if (!git) throw httpError(400, "Git was not found, so a worktree cannot be created.");
    const env = this.isolatedGitEnv(rootPath);
    let top = "";
    try {
      top = execFileSync(git, ["-c", "filter.lfs.process=", "-c", "filter.lfs.required=false", "-C", rootPath, "rev-parse", "--show-toplevel"], {
        encoding: "utf8", env, windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    } catch {
      throw httpError(400, "The folder is not inside a git repository; a worktree needs one.");
    }
    const prefix = this.gitSafetyPrefix(git, rootPath, env);
    if (!top || !sameFolder(top, rootPath)) {
      throw httpError(400, "The project folder must be the root of a git repository.");
    }
    return { root: rootPath, git };
  }

  /**
   * Check out a pull request head commit into a new managed worktree without touching the
   * project's own working tree. The fetch must land exactly on `headSha`; a mismatch means the
   * local repository's origin is not the pull request's repository and the caller is told so.
   */
  createPrWorktreeSession(
    projectCwd: string,
    input: { platform: PlatformId; repo: string; number: number; headSha: string; headRef?: string },
  ): { id: string; cwd: string; branch: string } {
    if (!/^[0-9a-f]{7,64}$/i.test(input.headSha)) {
      throw httpError(400, "The pull request head commit is not a valid commit id.");
    }
    if (!Number.isInteger(input.number) || input.number <= 0) {
      throw httpError(400, "The pull request number must be a positive integer.");
    }
    const { root, git } = this.worktreeProjectRoot(projectCwd);
    const env = this.isolatedGitEnv(root);
    const prefix = this.gitSafetyPrefix(git, root, env);
    this.assertRemoteFetchSafe(git, root, env, prefix);
    const fetchCandidates = [
      input.headSha,
      `refs/pull/${input.number}/head`,
      `refs/merge-requests/${input.number}/head`,
    ];
    let fetchedHead = "";
    let lastFetchError = "";
    for (const ref of fetchCandidates) {
      try {
        execFileSync(git, [...prefix, "-C", root, "fetch", "--no-tags", "origin", ref], {
          encoding: "utf8", env, windowsHide: true, timeout: 60_000, stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        const stderr = (err as { stderr?: unknown }).stderr;
        lastFetchError = typeof stderr === "string" && stderr.trim()
          ? redactSecrets(stderr.trim().split(/\r?\n/)[0] ?? "")
          : "git fetch failed";
        continue;
      }
      try {
        fetchedHead = execFileSync(git, [...prefix, "-C", root, "rev-parse", "FETCH_HEAD"], {
          encoding: "utf8", env, windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "pipe"],
        }).trim();
      } catch {
        fetchedHead = "";
      }
      if (fetchedHead !== "" && fetchedHead.toLowerCase() === input.headSha.toLowerCase()) break;
    }
    if (fetchedHead === "" || fetchedHead.toLowerCase() !== input.headSha.toLowerCase()) {
      if (fetchedHead === "") {
        throw httpError(400, `Could not fetch the pull request head from origin: ${lastFetchError.slice(0, 200)}`);
      }
      throw httpError(400, "The local repository does not match the pull request head; fetch it manually and retry.");
    }
    const parent = path.join(this.store.home, "workspaces", "worktrees");
    fs.mkdirSync(parent, { recursive: true });
    const short = crypto.randomBytes(3).toString("hex");
    const name = `pr-${input.platform}-${input.number}-${short}`;
    const branch = `nexon/pr-${input.platform}-${input.number}-${short}`;
    const dir = path.resolve(parent, name);
    try {
      execFileSync(git, [...prefix, "-C", root, "worktree", "add", "-b", branch, dir, fetchedHead], {
        encoding: "utf8", env, windowsHide: true, timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const stderr = (err as { stderr?: unknown }).stderr;
      const reason = typeof stderr === "string" && stderr.trim() ? stderr.trim().split(/\r?\n/)[0] : "git worktree add failed";
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* nothing to clean */ }
      throw httpError(400, `Could not create the git worktree: ${reason.slice(0, 200)}`);
    }
    try {
      // A pull request head is remote content: its files may carry `.nexon/hooks.json`,
      // `.nexon/mcp.json` or skills. Only the person may trust a folder, so the worktree stays
      // untrusted until they confirm it; until then project hooks, MCP servers and skills do not
      // load and tool calls are refused by the trust gate.
      const record = this.store.create(dir, root);
      this.store.patch(record.id, {
        worktree: true,
        worktree_branch: branch,
        worktree_pr: `${input.platform}:${input.repo}#${input.number}`,
      });
      this.invalidateSessionFolders();
      return { id: record.id, cwd: dir, branch };
    } catch (err) {
      // Never leave a half-created worktree behind when the session record cannot be written.
      try { execFileSync(git, [...prefix, "-C", root, "worktree", "remove", "--force", dir], {
        encoding: "utf8", env, windowsHide: true, timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
      }); } catch { /* fall through to directory cleanup */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* nothing to clean */ }
      throw err;
    }
  }

  /** Start a session in a fresh managed worktree based on the project's current HEAD. */
  createWorktreeSession(projectCwd: string): { id: string; cwd: string; branch: string } {
    const { root } = this.worktreeProjectRoot(projectCwd);
    const worktree = this.createWorktree(root);
    try {
      trustFolder(worktree.dir, this.store.home);
      const record = this.store.create(worktree.dir, root);
      this.store.patch(record.id, { worktree: true, worktree_branch: worktree.branch });
      this.invalidateSessionFolders();
      return { id: record.id, cwd: worktree.dir, branch: worktree.branch };
    } catch (err) {
      const git = resolveTrustedBinary("git", root);
      if (git) {
        const env = this.isolatedGitEnv(root);
        const prefix = this.gitSafetyPrefix(git, root, env);
        try { execFileSync(git, [...prefix, "-C", root, "worktree", "remove", "--force", worktree.dir], {
          encoding: "utf8", env, windowsHide: true, timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
        }); } catch { /* fall through to directory cleanup */ }
      }
      try { fs.rmSync(worktree.dir, { recursive: true, force: true }); } catch { /* nothing to clean */ }
      throw err;
    }
  }

  /**
   * Merge a worktree session's branch into the project's current branch. The project must be clean
   * and on a branch; a conflict is aborted and reported, leaving the project exactly as it was.
   */
  mergeWorktreeSession(sessionId: string):
    | { ok: true; branch: string; targetBranch: string; projectCwd: string; worktree?: { kept: boolean; reason?: string } }
    | { ok: false; status: number; code: string; error: string } {
    const record = this.store.get(sessionId);
    if (!record) return { ok: false, status: 404, code: "session_not_found", error: "No such session." };
    if (record.worktree !== true || typeof record.worktree_branch !== "string" || record.worktree_branch === "") {
      return { ok: false, status: 400, code: "not_a_worktree", error: "This session is not running in a managed worktree." };
    }
    const projectCwd = typeof record.project === "string" ? record.project : "";
    if (projectCwd === "") {
      return { ok: false, status: 400, code: "project_unavailable", error: "The worktree has no project folder to merge into." };
    }
    const active = this.controllers.get(sessionId);
    if (active?.hasActiveWork()) {
      return { ok: false, status: 409, code: "session_busy", error: "A turn is still running in this worktree; stop it before merging." };
    }
    const branch = record.worktree_branch;
    // Only a worktree under Nexon's managed root, created by this module (branch `nexon/...`)
    // with that branch currently checked out, can be merged back. A session record edited by hand
    // must not turn this into "merge any branch into any repository".
    if (!/^nexon\//.test(branch)) {
      return { ok: false, status: 400, code: "not_a_worktree", error: "This session's branch is not a managed worktree branch." };
    }
    const managedRoot = canonicalPath(path.join(this.store.home, "workspaces", "worktrees"));
    const worktreeCwd = canonicalPath(path.resolve(record.cwd));
    if (!worktreeCwd.startsWith(managedRoot + path.sep)) {
      return { ok: false, status: 400, code: "not_a_worktree", error: "This session's folder is outside Nexon's managed worktree root." };
    }
    const projectRoot = gitOps.repoRoot(projectCwd);
    if (!projectRoot || !sameFolder(projectRoot, projectCwd)) {
      return { ok: false, status: 400, code: "project_unavailable", error: "The worktree's project is not a git repository root." };
    }
    if (!isTrusted(projectRoot, this.store.home)) {
      return { ok: false, status: 400, code: "project_untrusted", error: "The project folder is not trusted; open it as a project first." };
    }
    const projectEnv = this.isolatedGitEnv(projectRoot);
    const projectGit = resolveTrustedBinary("git", projectRoot);
    const projectPrefix = projectGit ? this.gitSafetyPrefix(projectGit, projectRoot, projectEnv) : [];
    const state = gitOps.worktreeState(worktreeCwd, { env: projectEnv as Record<string, string>, prefix: projectPrefix });
    if (!state.linked) {
      return { ok: false, status: 400, code: "not_a_worktree", error: "This session's folder is not a linked git worktree." };
    }
    if (state.top === "" || !sameFolder(state.top, worktreeCwd)) {
      return { ok: false, status: 400, code: "not_a_worktree", error: "This session's folder is not the root of its worktree." };
    }
    // The worktree must belong to the project's repository: same common git directory.
    const commonRun = gitOps.gitRun(projectRoot, [...projectPrefix, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      env: projectEnv as Record<string, string>,
    });
    const normPath = (value: string): string => canonicalPath(path.resolve(value.trim()));
    if (!commonRun.ok || state.common === "" || normPath(commonRun.output.trim()) !== normPath(state.common)) {
      return { ok: false, status: 400, code: "not_a_worktree", error: "This worktree belongs to a different repository than its project." };
    }
    if (state.branch !== branch) {
      return { ok: false, status: 409, code: "branch_mismatch", error: "The worktree has a different branch checked out than the one recorded; check it out again and retry." };
    }
    if (!gitOps.isClean(projectRoot, { env: projectEnv as Record<string, string>, prefix: projectPrefix })) {
      return { ok: false, status: 409, code: "project_dirty", error: "Commit or stash the project's changes before merging." };
    }
    // An unfinished merge in the project is someone else's state: refusing keeps both intact.
    const pendingMerge = gitOps.gitRun(projectRoot, [...projectPrefix, "rev-parse", "-q", "--verify", "MERGE_HEAD"], {
      env: projectEnv as Record<string, string>,
    });
    if (pendingMerge.ok && pendingMerge.output.trim() !== "") {
      return { ok: false, status: 409, code: "merge_in_progress", error: "The project already has a merge in progress; finish or abort it first." };
    }
    const targetBranch = gitOps.currentBranch(projectRoot, { env: projectEnv as Record<string, string>, prefix: projectPrefix });
    if (targetBranch === "" || targetBranch === "HEAD") {
      return { ok: false, status: 409, code: "detached_head", error: "The project is not on a branch; check out a branch before merging." };
    }
    if (targetBranch === branch) {
      return { ok: false, status: 409, code: "same_branch", error: "The project is already on the worktree branch." };
    }
    // Git's merge overwrites untracked ignored files with files from the merged branch (its
    // --no-overwrite-ignore is not honoured by every git version). Check the collision ourselves:
    // a local ignored file whose path the branch would write must not be replaced silently.
    // A failed check must refuse the merge: not knowing is not the same as no collision.
    const ignoredRun = gitOps.gitRun(
      projectRoot,
      [...projectPrefix, "ls-files", "--others", "--ignored", "--exclude-standard", "-z"],
      { env: projectEnv as Record<string, string> },
    );
    const changedRun = gitOps.gitRun(
      projectRoot,
      [...projectPrefix, "diff", "--name-only", "-z", `${targetBranch}...${branch}`],
      { env: projectEnv as Record<string, string> },
    );
    if (!ignoredRun.ok || !changedRun.ok) {
      return {
        ok: false,
        status: 409,
        code: "merge_precheck_failed",
        error: "The ignored-file check before merging could not be completed; the merge was not attempted.",
      };
    }
    // Whether two paths name the same file depends on the workspace's filesystem: Windows is
    // always case-insensitive; macOS/Linux follow the repository's own `core.ignorecase` (git
    // sets it from the filesystem when a repository is created). A failed probe refuses the merge
    // rather than guessing, and an unset key follows git's own default (case-sensitive).
    let ignoreCase = process.platform === "win32";
    if (process.platform !== "win32") {
      const caseRun = gitOps.gitRun(projectRoot, [...projectPrefix, "config", "--bool", "core.ignorecase"], {
        env: projectEnv as Record<string, string>,
      });
      if (!caseRun.ok) {
        // Exit code 1 from `git config --bool` means the key is unset (git's default: false).
        if (caseRun.code !== 1) {
          return {
            ok: false,
            status: 409,
            code: "merge_precheck_failed",
            error: "The ignored-file check before merging could not be completed; the merge was not attempted.",
          };
        }
        ignoreCase = false;
      } else {
        ignoreCase = caseRun.output.trim().toLowerCase() === "true";
      }
    }
    {
      const fold = (entry: string): string => (ignoreCase ? entry.toLowerCase() : entry);
      const changed = changedRun.output.split("\0").filter((entry) => entry !== "");
      const ignored = ignoredRun.output.split("\0").filter((entry) => entry !== "");
      // Linear check: changed paths and every ancestor directory they would create, so a local
      // ignored file collides with a changed file of the same path, a changed directory of the
      // same name, or a changed file inside a directory named like the ignored file (both
      // directions). Original casing is kept for the error message.
      const changedPaths = new Set<string>();
      const changedAncestors = new Set<string>();
      for (const entry of changed) {
        const key = fold(entry);
        changedPaths.add(key);
        let slash = key.indexOf("/");
        while (slash !== -1) {
          changedAncestors.add(key.slice(0, slash));
          slash = key.indexOf("/", slash + 1);
        }
      }
      const collisions = ignored.filter((entry) => {
        const key = fold(entry);
        if (changedPaths.has(key) || changedAncestors.has(key)) return true;
        // An ignored path may itself be an ancestor of a changed path (ignored file named `notes`
        // vs. a branch adding `notes/out.txt`).
        let slash = key.indexOf("/");
        while (slash !== -1) {
          if (changedPaths.has(key.slice(0, slash))) return true;
          slash = key.indexOf("/", slash + 1);
        }
        return false;
      });
      if (collisions.length > 0) {
        const shown = collisions.slice(0, 5).join(", ");
        return {
          ok: false,
          status: 409,
          code: "ignored_files",
          error: `The merge would overwrite ignored files in the project: ${shown}${collisions.length > 5 ? ", …" : ""}. Move or remove them before merging.`,
        };
      }
    }
    // The merge runs with the isolated environment and the safety prefix so the project's own
    // hooks and checkout filters do not execute while the branch is merged in.
    const merged = gitOps.mergeBranch(projectRoot, branch, {
      noFf: true,
      message: `Merge ${branch}`,
      prefix: projectPrefix,
      env: projectEnv as Record<string, string>,
      timeoutMs: 60_000,
    });
    if (merged.ok) {
      // The branch is merged; the worktree and its branch are no longer needed. Anything
      // uncommitted, untracked, shared or busy keeps the tree and is reported instead of discarded.
      const worktree = this.cleanupWorktree(record);
      if (!worktree.kept) this.relocateCleanedWorktree(record);
      return { ok: true, branch, targetBranch, projectCwd: projectRoot, worktree };
    }
    const firstLine = merged.error.split(/\r?\n/).find((line) => line.trim() !== "")?.trim() ?? "git merge failed";
    const head = gitOps.gitRun(projectRoot, [...projectPrefix, "rev-parse", "-q", "--verify", "MERGE_HEAD"], {
      env: projectEnv as Record<string, string>,
    });
    if (head.ok && head.output.trim() !== "") {
      gitOps.gitRun(projectRoot, [...projectPrefix, "merge", "--abort"], { env: projectEnv as Record<string, string> });
      const stillMerging = gitOps.gitRun(projectRoot, [...projectPrefix, "rev-parse", "-q", "--verify", "MERGE_HEAD"], {
        env: projectEnv as Record<string, string>,
      });
      if (stillMerging.ok && stillMerging.output.trim() !== "") {
        return {
          ok: false,
          status: 409,
          code: "merge_failed",
          error: `${firstLine.slice(0, 240)} (and the merge could not be aborted automatically; resolve it in the project)`,
        };
      }
      return { ok: false, status: 409, code: "merge_conflict", error: firstLine.slice(0, 300) };
    }
    return { ok: false, status: 409, code: "merge_failed", error: firstLine.slice(0, 300) };
  }

  /**
   * The folders conversations live in, cached for a short window. The file routes ask on every
   * keystroke, and `SessionStore.list()` reads the sessions folder and every record in it: doing
   * that per request is a synchronous walk of the whole store. Creating or deleting a conversation
   * drops the cache, so a folder becomes reachable (or stops being reachable) at once.
   */
  private sessionFolderCache: { at: number; folders: string[] } | null = null;

  sessionFolders(): string[] {
    const now = Date.now();
    if (this.sessionFolderCache !== null && now - this.sessionFolderCache.at < 5_000) {
      return this.sessionFolderCache.folders;
    }
    let folders: string[] = [];
    try {
      folders = this.store.list()
        .map((record) => record.cwd)
        .filter((cwd): cwd is string => typeof cwd === "string" && cwd !== "");
    } catch {
      // A store that cannot be read offers no conversation folders; the served and trusted ones
      // are still checked by the caller.
      folders = [];
    }
    this.sessionFolderCache = { at: now, folders };
    return folders;
  }

  /** A conversation was created or removed: the cached folders no longer describe the store. */
  invalidateSessionFolders(): void {
    this.sessionFolderCache = null;
  }

  close(): Promise<void> {
    if (this.closed) return this.closing;
    this.closed = true;
    if (this.idleSweep) { clearInterval(this.idleSweep); this.idleSweep = undefined; }
    this.scheduler.stop();
    this.automations.stop();
    this.coordinatorTasks?.close();
    this.teams?.close();
    this.codeReview.dispose();
    for (const c of this.controllers.values()) c.close();
    for (const t of this.terminals.values()) t.close();
    // The desktop helper is a child process of this service: closing the hub stops it too.
    closeComputerHelper();
    closeFileAppsHelper();
    // A start that is still under way stops here too: its servers' children would otherwise keep
    // running until their connect timeout, after the app they belong to has gone.
    const pending: Array<Promise<unknown>> = [];
    if (this.mcpBooting) pending.push(this.closeRetired("MCP registry", () => this.mcpBooting!.close()));
    if (this.mcp) pending.push(this.closeRetired("MCP registry", () => this.mcp!.registry.close()));
    for (const registry of this.retired) pending.push(this.closeRetired("MCP registry", () => registry.close()));
    this.retired = [];
    if (this.pluginRuntimeBooting) pending.push(this.closeRetired("plugin runtime", () => this.pluginRuntimeBooting!.close()));
    if (this.pluginRuntime) pending.push(this.closeRetired("plugin runtime", () => this.pluginRuntime!.close()));
    for (const runtime of this.retiredRuntimes) pending.push(this.closeRetired("plugin runtime", () => runtime.close()));
    this.retiredRuntimes = [];
    for (const task of this.retiredCloseTasks) pending.push(task);
    // Code-index workers live for the process; closing the hub stops them too.
    this.closing = Promise.allSettled([...pending, closeCodeIndexManager(this.store.home)]).then(() => undefined);
    return this.closing;
  }
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  if (status >= 500) {
    // The page shows only the status; the reason is kept where the person can read it: the
    // terminal the service was started from. It is the same text the page is given, without the
    // sign-in token.
    const request = res.req;
    const reason = String((body as { error?: unknown } | null)?.error ?? "").replace(/token=[^&\s"']+/g, "token=***");
    process.stderr.write(`[nexon:service] ${status} ${request?.method ?? "?"} ${(request?.url ?? "?").split("?")[0]}: ${reason.slice(0, 300)}\n`);
  }
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(data),
  });
  res.end(data);
}

function text(res: http.ServerResponse, status: number, body: string, type = "text/plain; charset=utf-8", headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", ...headers });
  res.end(body);
}

/** Run one workline handler and map its typed error to the stable API error shape. */
function worklineReply(res: http.ServerResponse, fn: () => unknown): void {
  try {
    json(res, 200, fn());
  } catch (err) {
    if (err instanceof WorklineError) {
      json(res, err.status, { ok: false, error: err.message, code: err.code, ...err.extra });
      return;
    }
    throw err;
  }
}

function taskReply(res: http.ServerResponse, fn: () => unknown): void {
  try {
    json(res, 200, fn());
  } catch (err) {
    if (err instanceof TaskError) {
      json(res, err.status, { ok: false, error: err.message, code: err.code, ...err.extra });
      return;
    }
    throw err;
  }
}

/** Map a code-review request failure to its stable status and code; unexpected errors keep the 500 path. */
function codeReviewFailure(res: http.ServerResponse, err: unknown): void {
  if (err instanceof CodeReviewRequestError) {
    json(res, err.status, { error: err.message, ...(err.code !== undefined ? { code: err.code } : {}) });
    return;
  }
  throw err;
}

/** Run one synchronous code-review handler. */
function codeReviewReply(res: http.ServerResponse, fn: () => unknown): void {
  try {
    json(res, 200, fn());
  } catch (err) {
    codeReviewFailure(res, err);
  }
}

/** Run one asynchronous code-review handler. */
function codeReviewAsyncReply(res: http.ServerResponse, fn: () => Promise<unknown>): Promise<void> {
  return fn().then((body) => {
    // A handler that already wrote its own response (for example the merge failure body) must
    // not be followed by a second write.
    if (res.headersSent || res.writableEnded) return;
    json(res, 200, body);
  }, (err) => codeReviewFailure(res, err)).catch((err) => {
    if (!res.headersSent) {
      json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
}

/** The Host header of a request this service should accept: loopback on either supported name. */
function localHostHeader(value: string | undefined): boolean {
  if (typeof value !== "string") return false;
  const match = /^(127\.0\.0\.1|localhost)(?::(\d{1,5}))?$/i.exec(value.trim());
  if (!match) return false;
  if (match[2] !== undefined) {
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return true;
}

/** Whether an Origin header names this same local service, host and port included. */
function localOriginHeader(origin: string, host: string | undefined): boolean {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:") return false;
    return parsed.host.toLowerCase() === String(host ?? "").trim().toLowerCase();
  } catch {
    return false;
  }
}

function cookieToken(req: http.IncomingMessage): string | null {
  const raw = req.headers.cookie ?? "";
  for (const part of raw.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === "nexon") return decodeURIComponent(rest.join("="));
  }
  return null;
}

function bodyOf(req: http.IncomingMessage, limit = 4_000_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      if (tooLarge) return; // keep draining so the client can read the error reply
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        const err = new Error(`The request body is too large (limit ${limit} bytes).`);
        (err as { status?: number }).status = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) return;
      if (!chunks.length) return resolve({});
      const badRequest = (message: string): Error => {
        const err = new Error(message);
        (err as { status?: number }).status = 400;
        return err;
      };
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return reject(badRequest("The request body is not JSON."));
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return reject(badRequest("The request body must be a JSON object."));
      }
      resolve(parsed as Record<string, unknown>);
    });
    req.on("error", reject);
  });
}

/**
 * A bridge address is a loopback origin and nothing else: plain http, the hosts the desktop app can
 * actually listen on, an explicit port, and no path, query or userinfo. The token becomes a bearer
 * header, so it must fit one and is not allowed to be empty.
 */
function bridgeOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "http:") return null;
    if (url.username || url.password) return null;
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return null;
    if (url.port === "") return null;
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    if (url.pathname !== "/" || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** The bridge a registration body names, with the origin normalized so no trailing slash is kept. */
export function parseBrowserBridge(value: unknown): BrowserBridge | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const url = bridgeOrigin(row.url);
  const token = row.token;
  if (url === null || typeof token !== "string" || token.length < 1 || token.length > 200) return null;
  return { url, token };
}

/** Whether a registration body, or a bare bridge address, is a usable loopback bridge. */
export function isLoopbackBridge(value: unknown): boolean {
  if (typeof value === "string") return bridgeOrigin(value) !== null;
  return parseBrowserBridge(value) !== null;
}

export interface RunningServer {
  http: http.Server;
  hub: WebHub;
  url: string;
  close(): Promise<void>;
}

/** The ports the Fetch standard refuses to connect to, as the app's own requests use fetch. */
/** Handoff requests currently writing a brief, by source session and by idempotency key. */
const HANDOFF_BUSY_SESSIONS = new Set<string>();
const HANDOFF_OPERATIONS = new Map<string, Promise<{ id: string; cwd: string; worktree?: boolean; worktree_branch?: string }>>();

const FETCH_REFUSED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);

/** Start the local page and its API on 127.0.0.1. */
export async function startServer(opts: ServerOptions = {}): Promise<RunningServer> {
  // The system may hand out any port in its dynamic range, and this machine starts that range at
  // 1024. A handful of those ports are ones the Fetch standard refuses to connect to, so a service
  // bound to one cannot be reached by the page or by anything else in the app. A named port is the
  // caller's decision and is refused instead of quietly changed.
  if (opts.port !== undefined && FETCH_REFUSED_PORTS.has(opts.port)) {
    throw new Error(`port ${opts.port} is one the app's own requests refuse; choose another`);
  }
  const hub = new WebHub(opts);
  if (opts.mcp !== false) await hub.startMcp();
  // Polling continues while the service runs; jobs missed while it was down are
  // recorded, never executed late.
  hub.scheduler.start();
  hub.automations.start();
  const server = http.createServer((req, res) => {
    void handle(req, res, hub).catch((err) => {
      if (res.headersSent) return res.end();
      const status = (err as { status?: unknown }).status;
      const code = (err as { code?: unknown }).code;
      json(res, typeof status === "number" ? status : 500, {
        error: err instanceof Error ? err.message : String(err),
        ...(typeof code === "string" ? { code } : {}),
      });
    });
  });
  hub.onShutdown = () => {
    // Wait for the hub (sessions, MCP, code-index workers) to close before the listener goes, so
    // a shutting-down process releases its database handles and locks rather than being killed
    // mid-close by the event loop draining.
    void hub.close().finally(() => {
      server.close();
      server.closeAllConnections?.();
    });
  };
  let port = 0;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await new Promise<void>((resolve) => server.listen(opts.port ?? 0, "127.0.0.1", resolve));
    const address = server.address();
    port = typeof address === "object" && address ? address.port : 0;
    if (!FETCH_REFUSED_PORTS.has(port)) break;
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  }
  // The assistant's own configuration calls go back into this listener; the port is only known
  // after `listen`, so the hub learns its base address here.
  hub.internalBaseUrl = `http://127.0.0.1:${port}`;
  // Warm up the Shell association helper and common file-type candidates in the background right
  // after listen, so the first click on an Open menu finds icons and apps already in memory.
  warmupFileApps();
  // The network rule is an environment switch, so nothing else in the app would say whether it is
  // on. One line on stderr (stdout carries the daemon's address): unset means every destination is
  // reachable, which is a state a person should know they are in.
  const allowlist = networkAllowlist();
  process.stderr.write(allowlist === null
    ? "[nexon:service] network allowlist: not set — outbound hosts are not restricted (set NEXON_NETWORK_ALLOWLIST to enforce one)\n"
    : allowlist.length === 0
      ? "[nexon:service] network allowlist: set and empty — every outbound host is refused\n"
      : `[nexon:service] network allowlist: ${allowlist.join(", ")}\n`);
  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
      try { await hub.close(); } catch { /* shutdown continues */ }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    })();
    return closing;
  };
  return { http: server, hub, url: `http://127.0.0.1:${port}/?token=${hub.token}`, close };
}

/** The languages the page has; a saved setting naming anything else follows the system. */
const PAGE_LANGUAGES = new Set(["en", "zh-CN", "ja", "ko", "fr", "es"]);

/** The one query the settings page's "test" button sends, so a result is comparable over time. */
const SEARCH_TEST_QUERY = "what is the Model Context Protocol";

const CUSTOM_FONT_VALUE = /^font:[\p{L}\p{N}][\p{L}\p{N} ._+\-&,()]{0,79}$/u;

/** A font setting: a known built-in word or an installed family stored as `font:<Family>`. */
function fontChoice(value: unknown, allowed: readonly string[], fallback: string): string {
  if (typeof value === "string" && (allowed.includes(value) || (value.startsWith("font:") && CUSTOM_FONT_VALUE.test(value)))) {
    return value;
  }
  return fallback;
}

const SIDEBAR_CATEGORY_KEYS = ["projects", "tasks", "dispatched"] as const;

/** Keep a stored sidebar fold preference in its bounded shape; `null` means nothing is stored. */
function sanitizeSidebarFold(value: unknown): {
  collapsed: string[];
  categories: { projects: boolean; tasks: boolean; dispatched: boolean };
} | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const collapsed = Array.isArray(raw.collapsed)
    ? [...new Set(raw.collapsed.filter((k): k is string => typeof k === "string" && k.length > 0 && k.length <= 512))].slice(0, 512)
    : [];
  const cats = raw.categories && typeof raw.categories === "object" && !Array.isArray(raw.categories)
    ? raw.categories as Record<string, unknown>
    : {};
  return {
    collapsed,
    categories: {
      projects: cats.projects !== false,
      tasks: cats.tasks === true,
      dispatched: cats.dispatched !== false,
    },
  };
}

function isValidSidebarFoldInput(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  if (raw.collapsed !== undefined && (!Array.isArray(raw.collapsed)
    || raw.collapsed.length > 512
    || raw.collapsed.some((k) => typeof k !== "string" || k.length === 0 || k.length > 512))) return false;
  if (raw.categories !== undefined) {
    if (!raw.categories || typeof raw.categories !== "object" || Array.isArray(raw.categories)) return false;
    for (const k of SIDEBAR_CATEGORY_KEYS) {
      const v = (raw.categories as Record<string, unknown>)[k];
      if (v !== undefined && typeof v !== "boolean") return false;
    }
  }
  return true;
}

/** The destinations the sidebar layout may name; unknown ids are dropped, never stored. */
const SIDEBAR_NAV_IDS = ["new", "assistant", "schedules", "automations", "plugins", "connectors", "codeReview"] as const;

function knownSidebarNavIds(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== "string" || out.includes(item)) continue;
    if (!(SIDEBAR_NAV_IDS as readonly string[]).includes(item)) continue;
    out.push(item);
  }
  return out;
}

/** Keep a stored sidebar layout in its bounded shape; `null` means the default layout. */
function sanitizeSidebarLayout(value: unknown): { order: string[]; hidden: string[] } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const order = knownSidebarNavIds(raw.order);
  if (order.length === 0) return null;
  return { order, hidden: knownSidebarNavIds(raw.hidden).filter((id) => order.includes(id)) };
}

function isValidSidebarLayoutInput(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  for (const key of ["order", "hidden"] as const) {
    const list = raw[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length > 64) return false;
    if (list.some((id) => typeof id !== "string" || id.length === 0 || id.length > 64)) return false;
  }
  return true;
}

/**
 * What the page needs before its first frame: the saved theme, the saved language and the
 * new-task project scope. The
 * service's port is new at every start, so the page can keep nothing from the last one; without
 * this the startup screen follows the system theme and the browser's language until the settings
 * request returns, and switches if they differ. The theme is one of three words, and the language
 * one of the page's own, so nothing a settings file could hold reaches the page as code.
 */
function bootScript(hub: WebHub): string {
  const saved = loadSettings(hub.store.home);
  const theme = saved.web_theme === "light" || saved.web_theme === "dark" ? saved.web_theme : "system";
  const preset = saved.theme_preset === "frost" || saved.theme_preset === "moss" || saved.theme_preset === "dusk"
    ? saved.theme_preset
    : "warm";
  const language = typeof saved.language === "string" && PAGE_LANGUAGES.has(saved.language) ? saved.language : "system";
  // Absent (an older settings file) stays undefined so the page can fall back to the legacy
  // localStorage value once; an empty string is the person's saved choice of a temporary workspace.
  const recent = typeof saved.recent_project === "string" && saved.recent_project.length > 0 && saved.recent_project.length <= 4096
    ? saved.recent_project
    : saved.recent_project === "" ? null : undefined;
  return [
    "(function () {",
    `  var theme = ${JSON.stringify(theme)};`,
    `  var language = ${JSON.stringify(language)};`,
    `  var preset = ${JSON.stringify(preset)};`,
    `  var recent = ${recent === undefined ? "undefined" : JSON.stringify(recent)};`,
    "  var dark = theme === \"dark\" || (theme === \"system\" && window.matchMedia(\"(prefers-color-scheme: dark)\").matches);",
    "  window.__nexonBoot = { theme: theme, language: language, preset: preset, recent: recent };",
    "  if (preset !== \"warm\") document.documentElement.dataset.theme = preset;",
    "  document.documentElement.classList.toggle(\"dark\", dark);",
    "  document.documentElement.style.colorScheme = dark ? \"dark\" : \"light\";",
    "  if (language !== \"system\") document.documentElement.lang = language;",
    "})();",
    "",
  ].join("\n");
}

/** Pending connector authorization flows, so disconnect or a second connect can cancel them. */
const pendingConnectorFlows = new Map<string, () => void>();
/** Latest connect request per connector; a slower earlier answer must not replace it. */
const connectorConnectSeq = new Map<string, number>();

function connectorFlowKey(home: string, connectorId: string): string {
  return `${home}\u0000${connectorId}`;
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse, hub: WebHub): Promise<void> {
  hub.lastActive = Date.now();
  // Only this machine's loopback names may address the service: a request that arrived under a
  // rebound DNS name is refused before its token is even looked at.
  if (!localHostHeader(req.headers.host)) {
    return text(res, 403, "This service only answers requests addressed to this machine.\n");
  }
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const parts = url.pathname.split("/").filter(Boolean);

  // The address the page opened with: keep the token in a cookie, drop it from the bar.
  if (req.method === "GET" && url.pathname === "/" && url.searchParams.get("token")) {
    const given = url.searchParams.get("token") ?? "";
    if (given !== hub.token) return text(res, 403, "This link is not valid for the running server.\n");
    return text(res, 303, "", "text/plain; charset=utf-8", {
      Location: "/", "Set-Cookie": `nexon=${hub.token}; HttpOnly; SameSite=Strict; Path=/`,
    });
  }

  const cookieAuth = cookieToken(req);
  const bearerAuth = req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice("Bearer ".length) : null;
  const token = cookieAuth ?? bearerAuth;
  // A preview frame's own resource requests carry no cookie: a sandboxed opaque origin sends
  // none. The directory route is therefore reachable with its signed capability instead of the
  // session token; the signature is checked inside fileDirGet before any file is read.
  const previewAssetRequest = req.method === "GET" && parts[0] === "api" && parts[1] === "workbench"
    && parts[2] === "file-dir" && parts.length >= 5;
  if (token !== hub.token && !previewAssetRequest) {
    return text(res, 403, "Open Nexon with the address `nexon web` printed; this one carries no sign-in.\n");
  }
  // A write must come from this page. A browser sends Origin on every state-changing request; a
  // cookie-signed request without it is exactly what a cross-site form post looks like. Scripts
  // and the desktop's main process carry an explicit Bearer token instead and need no Origin.
  const writeMethod = req.method === "POST" || req.method === "PUT" || req.method === "PATCH" || req.method === "DELETE";
  if (writeMethod) {
    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (!localOriginHeader(origin, req.headers.host)) {
        return text(res, 403, "This request comes from another site.\n");
      }
    } else if (cookieAuth === hub.token) {
      return text(res, 403, "A request signed in by cookie must name this site in Origin.\n");
    }
  }

  if (req.method === "GET" && parts.length === 0) return staticFile(res, hub.webDir, "/index.html");
  if (req.method === "GET" && !["api"].includes(parts[0] ?? "")) return staticFile(res, hub.webDir, url.pathname);

  if (req.method === "GET") return get(req, res, hub, url, parts);
  if (req.method === "POST") return post(req, res, hub, url, parts);
  if (req.method === "PUT") return put(req, res, hub, url, parts);
  if (req.method === "PATCH") return patch(req, res, hub, url, parts);
  if (req.method === "DELETE") return del(req, res, hub, url, parts);
  json(res, 405, { error: "Method not allowed." });
}

function staticFile(res: http.ServerResponse, webDir: string, pathname: string): void {
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const root = path.resolve(webDir);
  const file = path.resolve(root, relative);
  if (file !== root && !file.startsWith(root + path.sep)) return text(res, 403, "Forbidden");
  let body: Buffer;
  try {
    body = fs.readFileSync(file);
  } catch {
    return text(res, 404, "Not found.");
  }
  const extension = path.extname(file).toLowerCase();
  const kind = MIME[extension] ?? "application/octet-stream";
  // A model-written page or image must never run as this app's origin: only the entry is a document.
  const document = extension === ".html" || extension === ".svg";
  const attachment = document && relative !== "index.html";
  const csp = attachment
    ? "sandbox; default-src 'none'"
    // The page may load a picture from this app and from the hosts the marketplace's icons are on:
    // the catalogue's own host, and the repository host a pick's icon comes from, which passes the
    // request on to its picture host (so both are named). Nothing else. A picture a reply names, or
    // a citation's favicon, is an address chosen by content from outside, and fetching on such an
    // address would send a request nobody asked for.
    : "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: "
      + `https://${PUBLIC_CATALOGUE_HOST} https://github.com https://avatars.githubusercontent.com; `
      + "font-src 'self' data:; "
      + "frame-src 'self' blob: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'; "
      + "object-src 'none'; base-uri 'none'; form-action 'none'";
  // Vite emits content-hashed filenames under assets/: their bytes never change under one name,
  // so immutable caching avoids re-downloading multi-megabyte chunks on every window reload.
  const immutableAsset = !attachment && relative.startsWith("assets/") && /-[A-Za-z0-9_-]{6,}\.(?:js|css|woff2?|ttf|png|svg|webp)$/.test(relative);
  res.writeHead(200, {
    "Content-Type": attachment ? "application/octet-stream" : kind,
    "Cache-Control": immutableAsset ? "public, max-age=31536000, immutable" : "no-store",
    "Content-Length": body.length,
    "X-Content-Type-Options": "nosniff",
    ...(attachment ? { "Content-Disposition": "attachment" } : {}),
    "Content-Security-Policy": csp,
  });
  res.end(body);
}

export function sse(req: http.IncomingMessage, res: http.ServerResponse, controller: SessionController, onClose?: () => void): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
  });
  let closed = false;
  let ping: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;
  const sender = new SseSender({
    write: (chunk) => {
      if (closed || res.writableEnded || res.destroyed) {
        close(true);
        return true;
      }
      try {
        // Only a normal `false` return is backpressure; a thrown write is a broken socket.
        return res.write(chunk);
      } catch {
        close(true);
        return true;
      }
    },
  }, {
    // The subscriber fell too far behind: end this response so EventSource reconnects and the
    // page's hello + read catch up from the journal, instead of dropping a frame on this stream.
    onOverflow: () => close(true),
  });
  function onDrain(): void {
    sender.drain();
  }
  function onError(): void {
    close(true);
  }
  function close(endResponse = false): void {
    if (closed) return;
    closed = true;
    if (ping) clearInterval(ping);
    unsubscribe?.();
    res.removeListener("drain", onDrain);
    res.removeListener("error", onError);
    sender.close();
    if (endResponse) {
      try {
        if (!res.writableEnded && !res.destroyed) res.end();
      } catch {
        try { res.destroy(); } catch { /* already gone */ }
      }
    }
    onClose?.();
  }
  sender.send(`data: ${JSON.stringify({ type: "hello", state: controller.state(), resumed: false, seq: 0 })}\n\n`);
  if (closed || sender.isClosed) {
    close(true);
    return;
  }
  const un = controller.subscribe((ev) => {
    if (closed || sender.isClosed) return;
    sender.send(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
  });
  unsubscribe = un;
  if (closed) {
    // A synchronous event during subscribe failed and closed the stream before `unsubscribe` was set.
    un();
    return;
  }
  ping = setInterval(() => {
    // A blocked stream skips pings: the queued events already keep the connection alive once read.
    if (!closed && !sender.isClosed && !sender.isBlocked) sender.send(": ping\n\n");
  }, 15_000);
  res.on("drain", onDrain);
  res.on("error", onError);
  req.on("close", () => close());
  req.on("error", () => close());
  res.on("close", () => close());
}

/**
 * The terminal's output as it is written: one `data:` frame per block, plus a
 * last frame carrying `exit` when the shell ends. `after` (the cursor the panel
 * already holds) is answered with whatever it missed before the stream opened.
 * A stream opened on a shell that has already ended gets the exit frame at once.
 * When the client reads slower than the shell writes, forwarding pauses until
 * the response drains and then takes the missed blocks from the terminal's own
 * buffer, so a flood is neither buffered without bound nor lost.
 * A disconnect unsubscribes and stops the pings; the shell itself keeps running.
 */
function terminalStream(req: http.IncomingMessage, res: http.ServerResponse, hub: WebHub, q: URLSearchParams): void {
  const sid = q.get("session") ?? "";
  const found = hub.terminals.get(q.get("id") ?? "");
  if (!found || (sid && found.owner !== sid)) return json(res, 404, { error: "No such terminal in this session." });
  const term: ShellTerminal = found;

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
  });
  let open = true;
  // `res.write` answers false when the response's own buffer is full. Stop
  // handing it blocks until it drains, then read what was missed from the
  // terminal's buffer starting at `sent`, so no block is dropped or repeated.
  let paused = false;
  let sent = 0;
  let pendingExit: number | null = null;
  // Subscribe before reading the backlog, and hold what arrives meanwhile, so a
  // block written in between is neither lost nor sent twice.
  const held: { cursor: number; output: string }[] = [];
  let flushed = false;

  function writeFrame(payload: Record<string, unknown>): boolean {
    if (!open || res.writableEnded || res.destroyed) return true;
    return res.write(`data: ${JSON.stringify(payload)}\n\n`);
  }
  function deliver(cursor: number, output: string): void {
    if (!open || paused) return;
    const ok = writeFrame({ cursor, output });
    sent = cursor;
    if (!ok) paused = true;
  }
  /** Read the blocks the response has not seen yet; keep `sent` on the same cursor as the frame. */
  function catchUp(): void {
    if (!open || !paused) return;
    const snapshot = term.read(sent);
    if (snapshot.output) {
      const ok = writeFrame({ cursor: snapshot.cursor, output: snapshot.output });
      sent = snapshot.cursor;
      if (!ok) return; // Still behind: the next drain reads the rest.
    }
    paused = false;
  }
  function flushExit(): void {
    if (!open || pendingExit === null) return;
    if (paused) {
      catchUp();
      if (paused) return; // The exit frame follows the backlog once the client reads.
    }
    const code = pendingExit;
    pendingExit = null;
    writeFrame({ cursor: sent, output: "", exit: code });
    close();
  }
  function onDrain(): void {
    catchUp();
    if (!paused) flushExit();
  }
  function close(): void {
    if (!open) return;
    open = false;
    clearInterval(ping);
    unsubscribe();
    res.removeListener("drain", onDrain);
    if (term.onExit === onExit) term.onExit = previousExit;
    try {
      if (!res.writableEnded) res.end();
    } catch {
      // The client is already gone; the unsubscribe above is what mattered.
    }
  }

  const unsubscribe = term.onData((output, cursor) => {
    if (!flushed) held.push({ cursor, output });
    else deliver(cursor, output);
  });
  const ping = setInterval(() => { if (open && !paused) res.write(": ping\n\n"); }, 15_000);
  // Chain the exit hook so an earlier subscriber still hears it, and hand the
  // previous one back when this stream goes away. A paused stream reports its
  // exit only after the blocks it missed have been sent.
  const previousExit = term.onExit;
  function onExit(code: number): void {
    pendingExit = code;
    previousExit?.(code);
    flushExit();
  }
  res.on("drain", onDrain);
  term.onExit = onExit;

  const after = q.get("after");
  const snapshot = term.read(after === null || after === "" ? 0 : Number(after));
  sent = snapshot.cursor;
  if (snapshot.output) {
    const ok = writeFrame({ cursor: snapshot.cursor, output: snapshot.output });
    if (!ok) paused = true;
  }
  flushed = true;
  for (const frame of held) {
    // What the backlog already carried is not repeated.
    if (frame.cursor > snapshot.cursor) deliver(frame.cursor, frame.output);
  }
  held.length = 0;
  // A shell that already ended has nothing more to say: report it and close.
  if (snapshot.exit !== null) {
    pendingExit = snapshot.exit;
    flushExit();
    return;
  }
  req.on("close", close);
  req.on("error", close);
}

/**
 * Whether a folder may supply a file preview's assets: the served folder, a conversation's folder,
 * a trusted folder, or the store's own session folder. Containment is checked after links and
 * junctions are followed, so a folder can only widen access to what the file routes already allow.
 */
function readablePreviewDir(hub: WebHub, dir: string): boolean {
  if (insideRoot(hub.cwd, dir) || insideRoot(hub.store.sessionsDir, dir)) return true;
  try {
    if (hub.sessionFolders().some((folder) => insideRoot(folder, dir))) return true;
  } catch {
    // A store that cannot be listed offers no conversation folders.
  }
  for (const folder of trustedFolders(hub.store.home)) {
    try {
      if (isTrusted(folder, hub.store.home) && insideRoot(folder, dir)) return true;
    } catch {
      // A trust entry that cannot be checked grants nothing.
    }
  }
  return false;
}

/** Whether `candidate` names a file strictly inside `base`, lexically. */
function insideDirectory(base: string, candidate: string): boolean {
  const relative = path.relative(base, candidate);
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

/**
 * Serve one file from a preview page's folder so the sandboxed frame can load the CSS, scripts,
 * fonts and pictures the page names with relative URLs. The URL carries a capability minted for
 * this document directory, because a sandboxed frame's opaque origin sends no cookie with its
 * own subresource requests and its `<base>` resolves them without a query string. The token is an
 * HMAC over the folder path with the service's own secret and expires with the process; a guess
 * without it is refused. Access follows the folder routes' rule (served, conversation, trusted or
 * session storage), and every file must stay inside that folder once links and junctions are
 * followed. Markup is refused and every answer carries `CSP: sandbox` and nosniff.
 */
const PREVIEW_CAPABILITY_WINDOW_MS = 60 * 60 * 1000;

function previewCapability(dir: string, exp: number, hub: WebHub): string {
  return crypto.createHmac("sha256", hub.token).update(`${path.resolve(dir)}\n${exp}`).digest("base64url").slice(0, 32);
}

function verifyPreviewCapability(dir: string, rawExp: string, sig: string, hub: WebHub): boolean {
  if (!/^\d{10,16}$/.test(rawExp)) return false;
  const exp = Number(rawExp);
  if (!Number.isSafeInteger(exp) || exp < Date.now()) return false;
  const expected = previewCapability(dir, exp, hub);
  const left = Buffer.from(sig);
  const right = Buffer.from(expected);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function fileDirGet(res: http.ServerResponse, hub: WebHub, raw: string[]): void {
  const decodedDir = decodeSegment(raw[0] ?? "");
  if (decodedDir === null) return json(res, 400, { error: "The preview folder is not a valid path." });
  const check = checkWorkdirPath(decodedDir);
  if (!check.ok) return json(res, 400, { error: check.error });
  const dir = check.cwd;
  // The capability travels in the path, not a query: a relative URL resolved against a base with
  // a query drops that query, and the sandboxed frame's subresource requests carry no cookie.
  const capability = raw[1] ?? "";
  const dot = capability.lastIndexOf(".");
  const exp = dot > 0 ? capability.slice(0, dot) : "";
  const sig = dot > 0 ? capability.slice(dot + 1) : "";
  if (!verifyPreviewCapability(dir, exp, sig, hub)) {
    return json(res, 403, { error: "This preview link is not valid or has expired; open the file again." });
  }
  if (!readablePreviewDir(hub, dir)) {
    return json(res, 403, { error: "This folder is outside the conversation and is not trusted; open it as a project or trust it before reading it." });
  }
  if (raw.length < 3) return json(res, 400, { error: "Select a file in this folder." });
  const segments: string[] = [];
  for (const item of raw.slice(2)) {
    const value = decodeSegment(item);
    // A segment that decodes to a separator, a dot name or a Windows device could step outside
    // the folder or open a device on paper; the containment checks below also hold, this keeps
    // the URL contract unambiguous.
    if (value === null || value === "" || value === "." || value === ".." || /[\\/\0]/.test(value)
      || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)) {
      return json(res, 400, { error: "Select a file in this folder." });
    }
    segments.push(value);
  }
  const file = path.resolve(dir, ...segments);
  if (!insideDirectory(dir, file)) return json(res, 400, { error: "Select a file in this folder." });
  // A link or junction inside the folder can name a file outside it; refuse those as well.
  if (!insideRoot(dir, file)) return json(res, 403, { error: "Select a file in this folder." });
  const extension = path.extname(file).toLowerCase();
  const assetType = PREVIEW_ASSET[extension];
  if (assetType === undefined) return json(res, 415, { error: "That file is not a static asset." });
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return json(res, 404, { error: "That file is not here." });
  }
  if (!stat.isFile()) return json(res, 404, { error: "That file is not here." });
  if (stat.size > PREVIEW_ASSET_LIMIT) return json(res, 413, { error: "That file is too large to preview." });
  let body: Buffer;
  try {
    body = fs.readFileSync(file);
  } catch {
    return json(res, 404, { error: "That file is not here." });
  }
  res.writeHead(200, {
    "Content-Type": assetType,
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": PREVIEW_PERMISSIONS_POLICY,
    "Cross-Origin-Resource-Policy": PREVIEW_ASSET_CROSS_ORIGIN_RESOURCE_POLICY,
    "Content-Security-Policy": "sandbox; default-src 'none'",
  });
  res.end(body);
}

/** The directory URL a preview page resolves its relative resources against. */
function previewAssetBase(file: string, hub: WebHub): string {
  const dir = path.dirname(file);
  const exp = Date.now() + PREVIEW_CAPABILITY_WINDOW_MS;
  const sig = previewCapability(dir, exp, hub);
  return `/api/workbench/file-dir/${encodeURIComponent(dir)}/${exp}.${sig}/`;
}

/**
 * Whether the file routes may name the files of a folder: the served folder, a folder a
 * conversation already belongs to, or one the person trusted. Reading their contents is stricter
 * and asks for trust separately: names are cheap and the page draws them while typing, contents
 * are what the permission gate makes a person decide about.
 */
function readableFolder(hub: WebHub, cwd: string): boolean {
  if (sameFolder(cwd, hub.cwd)) return true;
  try {
    if (isTrusted(cwd, hub.store.home)) return true;
  } catch {
    // A trust list that cannot be read trusts nothing; conversations are checked next.
  }
  try {
    return hub.sessionFolders().some((folder) => sameFolder(folder, cwd));
  } catch {
    return false;
  }
}

/**
 * Resolve a workbench file request to a real, existing regular file inside the folder, following
 * links. Both the lexical and the real path are checked so a junction cannot name a file outside.
 */
function resolveWorkbenchFile(
  base: string,
  asked: string,
): { ok: true; path: string } | { ok: false; status: number; error: string } {
  if (!asked || asked.includes("\0")) {
    return { ok: false, status: 400, error: "Select a file in this folder." };
  }
  if (!insideRoot(base, asked)) {
    return { ok: false, status: 400, error: "Select a file in this folder." };
  }
  const resolvedBase = path.resolve(base);
  const candidate = path.resolve(base, asked);
  if (candidate !== resolvedBase && !candidate.startsWith(resolvedBase + path.sep)) {
    return { ok: false, status: 400, error: "Select a file in this folder." };
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(candidate);
  } catch {
    return { ok: false, status: 404, error: "That file is not here." };
  }
  if (!stat.isFile()) {
    return { ok: false, status: 400, error: "Select a file in this folder." };
  }
  let canonical = candidate;
  try {
    canonical = fs.realpathSync(candidate);
  } catch {
    canonical = candidate;
  }
  return { ok: true, path: canonical };
}

async function get(req: http.IncomingMessage, res: http.ServerResponse, hub: WebHub, url: URL, parts: string[]): Promise<void> {
  const q = url.searchParams;
  const session = (id: string) => {
    const c = hub.controller(id);
    if (!c) throw Object.assign(new Error("No such session."), { status: 404 });
    return c;
  };

  if (parts.join("/") === "api/workbench/bootstrap.js") {
    const values = JSON.stringify(readUiState(hub.store.home)).replace(/</g, "\\u003c");
    return text(res, 200, `window.nexonSavedState=${values};`, "text/javascript; charset=utf-8");
  }
  if (parts.join("/") === "api/boot.js") return text(res, 200, bootScript(hub), "text/javascript; charset=utf-8");
  if (parts.join("/") === "api/ping") {
    return json(res, 200, {
      build: hub.build,
      version: VERSION,
      busy: hub.busy(),
      pid: process.pid,
      ...(hub.startToken ? { startToken: hub.startToken } : {}),
    });
  }
  if (parts.join("/") === "api/state") {
    const cwd = q.get("no_project") === "1" ? null : q.get("cwd");
    return json(res, 200, hub.overview(cwd));
  }
  if (parts.join("/") === "api/archived") return json(res, 200, { sessions: hub.archived() });
  if (parts.join("/") === "api/session-tree") return json(res, 200, hub.sessionTree());
  if (parts[0] === "api" && parts[1] === "tasks") {
    if (parts.length === 2) {
      return taskReply(res, () => {
        const names = new Map(listSpaces(hub.store.home).map((row) => [row.id, row.name]));
        return {
          tasks: hub.coordinatorTasks.list().map((task) => ({
            ...task,
            ...(task.space_id && names.has(task.space_id) ? { space_name: names.get(task.space_id) } : {}),
          })),
        };
      });
    }
    const taskId = decodeSegment(parts[2]) ?? "";
    if (parts.length === 3) {
      const task = hub.coordinatorTasks.get(taskId);
      if (!task) return json(res, 404, { ok: false, error: "No such task.", code: "task-not-found" });
      return json(res, 200, { task });
    }
  }
  if (parts.join("/") === "api/background-work") return json(res, 200, hub.allBackgroundWork());
  // Spaces / worklines: list, one bundle, context, and the deliverable Library.
  if (parts[0] === "api" && parts[1] === "spaces") {
    if (parts.length === 2) return worklineReply(res, () => ({ spaces: listSpaces(hub.store.home) }));
    const spaceId = decodeSegment(parts[2]) ?? "";
    if (parts.length === 3 && spaceId === "tidy-candidates") {
      const candidates = spacesNeedingTidy(hub.store.home).map((row) => ({
        id: row.space.id,
        name: row.space.name,
        revision: row.context.revision,
        chars: row.context.content.length,
        updated_at: row.context.updated_at,
      }));
      return json(res, 200, { candidates });
    }
    if (parts.length === 3) return worklineReply(res, () => spaceBundle(hub.store.home, spaceId));
    if (parts.length === 4 && parts[3] === "context") {
      return worklineReply(res, () => ({ context: getSpaceContext(hub.store.home, spaceId) }));
    }
    if (parts.length === 4 && parts[3] === "artifacts") {
      return worklineReply(res, () => ({ space_id: spaceId, artifacts: listSpaceArtifacts(hub.store.home, spaceId) }));
    }
  }
  if (parts.join("/") === "api/usage") {
    return json(
      res,
      200,
      aggregateUsage(hub.store, {
        range: normalizeUsageRange(q.get("range")),
        model: q.get("model") ?? undefined,
        date: q.get("date") ?? undefined,
      }),
    );
  }
  // The assistant's fixed entry point: the one session, created on first use. Safe on every load.
  if (parts.join("/") === "api/assistant") return json(res, 200, hub.assistant());
  if (parts.join("/") === "api/assistant/backups") {
    return json(res, 200, { backups: listAssistantBackups(hub.store.home) });
  }
  if (parts.join("/") === "api/teams") return json(res, 200, hub.teams.readTeamsPayload());
  if (parts.join("/") === "api/teams/reports") {
    try {
      return json(res, 200, hub.teams.listPendingReports(q.get("session_id") ?? ""));
    } catch (err) {
      if (err instanceof TeamError) return json(res, err.status, { ok: false, error: err.message, code: err.code, ...err.extra });
      throw err;
    }
  }
  if (parts.join("/") === "api/teams/templates/export") {
    try {
      return json(res, 200, hub.teams.exportTemplates());
    } catch (err) {
      if (err instanceof TeamError) return json(res, err.status, { ok: false, error: err.message, code: err.code });
      throw err;
    }
  }
  if (parts.join("/") === "api/computer/grants") return json(res, 200, { grants: hub.computerGrants() });
  if (parts.join("/") === "api/approval/grants") {
    const stored = storedApprovalGrants(hub.store.home);
    // A label written before redaction was added may still carry a credential; redact on the
    // way out as well, and report a read failure by a stable code rather than a path.
    const grants = stored.grants.map((grant) => ({ ...grant, label: redactSecrets(grant.label) }));
    return json(res, 200, {
      grants,
      session_grants: hub.sessionApprovalGrants(),
      ...(stored.error ? { error: "The always-allowed list could not be read." } : {}),
    });
  }
  if (parts.join("/") === "api/settings") return json(res, 200, hub.settings());
  if (parts[0] === "api" && parts[1] === "code-review" && parts.length === 3 && parts[2] === "state") {
    return codeReviewReply(res, () => hub.codeReview.state());
  }
  if (parts[0] === "api" && parts[1] === "code-review" && parts.length === 3 && parts[2] === "repos") {
    return codeReviewAsyncReply(res, () => hub.codeReview.listRepositories(q.get("platform")));
  }
  if (parts[0] === "api" && parts[1] === "code-review" && parts.length === 3 && parts[2] === "pulls") {
    return codeReviewAsyncReply(res, () => hub.codeReview.listPulls({
      platform: q.get("platform"),
      repo: q.get("repo"),
      state: q.get("state"),
      page: q.get("page"),
    }));
  }
  if (parts[0] === "api" && parts[1] === "code-review" && parts.length === 3 && parts[2] === "pull") {
    return codeReviewAsyncReply(res, () => hub.codeReview.pull(q.get("platform"), q.get("repo"), q.get("number")));
  }
  if (parts[0] === "api" && parts[1] === "code-review" && parts.length === 3 && parts[2] === "session") {
    return codeReviewReply(res, () => hub.codeReview.sessionTarget(q.get("sessionId")));
  }
  if (parts[0] === "api" && parts[1] === "code-review" && parts.length === 3 && parts[2] === "issues") {
    return codeReviewAsyncReply(res, () => hub.codeReview.listIssues({
      platform: q.get("platform"),
      repo: q.get("repo"),
      state: q.get("state"),
      page: q.get("page"),
    }));
  }
  if (parts[0] === "api" && parts[1] === "code-review" && parts.length === 3 && parts[2] === "issue") {
    return codeReviewAsyncReply(res, () => hub.codeReview.issue(q.get("platform"), q.get("repo"), q.get("number")));
  }
  if (parts.join("/") === "api/personalization") return json(res, 200, readGlobalInstructions(hub.store.home));
  if (parts.join("/") === "api/permission-rules") {
    // The reason a list could not be read travels with it: the gate refuses on it, so the page must
    // be able to say why rather than show an empty list that looks like "no rules".
    return json(res, 200, storedPermissionRules(hub.store.home));
  }
  // The SSH hosts this computer already knows, from the person's own ssh configuration.
  if (parts.join("/") === "api/ssh-hosts") {
    return json(res, 200, { hosts: hub.sshHosts() });
  }
  // The global SSH connections every session can pick from.
  if (parts.join("/") === "api/ssh-connections") {
    return json(res, 200, { connections: listSshConnections(hub.store.home) });
  }
  // Whether the desktop app's browser bridge is attached; the page and the model may ask.
  if (parts.join("/") === "api/browser/bridge") {
    return json(res, 200, { connected: hub.browserBridge !== null });
  }
  // The person's own hooks file, no session needed: the settings page edits exactly this file.
  if (parts.join("/") === "api/hooks") return json(res, 200, readUserHookRows({ home: hub.store.home }));
  if (parts.join("/") === "api/code-index") {
    // `lite=1` is the composer status chip's poll: only the folder's view, no store listing or
    // cleanup plan, so a 1.5 s poll while building does not rescan every index directory.
    const cwd = q.get("cwd") || hub.cwd;
    if (q.get("lite") === "1") return json(res, 200, await codeIndexLitePayload(hub, cwd));
    return json(res, 200, await codeIndexPayload(hub, cwd));
  }
  // What this folder's configuration holds, for the settings page when no conversation is open:
  // the servers, the skills and the hooks are read from the files, and nothing is started.
  if (parts.join("/") === "api/mcp") return json(res, 200, mcpPayloadWithoutSession(hub));
  if (parts.join("/") === "api/connectors") {
    // Return the last known state at once (persisted across restarts); refresh CLI statuses in
    // the background so the page opens immediately and settles on the next short poll.
    const rows = listConnectorRows(hub.store.home, hub.mcp?.registry ?? null);
    for (const id of ["feishu", "wecom", "dingtalk", "tencent-meeting"]) {
      const enabled = rows.some((row) => row.connectorId === id && row.enabled && row.carrier === "cli");
      if (enabled) void refreshCliState(hub.store.home, id).catch(() => undefined);
    }
    return json(res, 200, { connectors: rows });
  }
  // What other agents' config folders on this machine hold, for the data page's import card.
  if (parts.join("/") === "api/import/agents") {
    return json(res, 200, { sources: discoverAgentImports({ userHome: hub.userHome }) });
  }
  if (parts.join("/") === "api/skills") {
    const opts = pluginOptions(hub);
    const skills = listSkills({ ...opts, includeBuiltin: true });
    return json(res, 200, skillListPayload(skills, { enabled: enabledSkills(hub.store.home) }));
  }
  if (parts.join("/") === "api/subagents") {
    const order = { dir: 0, plugin: 1, builtin: 2 } as const;
    const subagents = listSubagents(hub.store.home)
      .map((row) => {
        const source = subagentSourceOf(row);
        return {
          name: row.name,
          description: row.description,
          source,
          ...(row.plugin ? { plugin: row.plugin } : {}),
        };
      })
      .sort((a, b) => order[a.source] - order[b.source]);
    return json(res, 200, { subagents, problems: subagentDirProblems(hub.store.home) });
  }
  if (parts.join("/") === "api/hooks/specs") {
    try {
      return json(res, 200, { specs: listHooks(pluginOptions(hub)) });
    } catch (err) {
      return json(res, 200, { specs: [], error: errorText(err) });
    }
  }
  // Installed plugins, and what each one actually contributes in this folder.
  if (parts.join("/") === "api/plugins") return json(res, 200, { plugins: pluginRows(hub) });
  if (parts.join("/") === "api/plugins/marketplace") {
    return json(res, 200, await marketplacePayload(hub, {
      locale: normalizeLocale(q.get("locale")),
      refresh: q.get("refresh") === "1",
    }));
  }
  if (parts.join("/") === "api/plugins/marketplace/icon") {
    return await serveMarketplaceIcon(res, hub, q.get("id") ?? "");
  }
  // Candidate paths for an @ mention, and a literal content search of one folder. The folder is
  // named by the caller (a conversation's own) or is the served one; an unusable path is a
  // request error rather than an empty answer, and a folder git does not know degrades in place.
  if (parts[0] === "api" && parts[1] === "files" && parts.length <= 3) {
    const check = checkWorkdirPath(q.get("cwd") ?? hub.cwd);
    if (!check.ok) return json(res, 400, { error: check.error });
    let isFolder = false;
    try {
      isFolder = fs.statSync(check.cwd).isDirectory();
    } catch {
      isFolder = false;
    }
    if (!isFolder) return json(res, 400, { error: "The folder to list does not exist." });
    // Listing and searching are reads of a folder. A folder the person did not open or trust is
    // exactly what the permission rule asks about first, so the page cannot reach it through this
    // route and skip the question.
    if (!readableFolder(hub, check.cwd)) {
      return json(res, 403, {
        error: "This folder is outside the conversation and is not trusted; open it as a project or trust it before listing it.",
      });
    }
    const index = fileIndexFor(check.cwd);
    const rawLimit = q.get("limit");
    const limit = rawLimit === null ? undefined : Number(rawLimit);
    if (parts.length === 3 && parts[2] === "search") {
      // A list of names is what the page draws while the person types; reading the contents of a
      // folder is what the permission gate asks about first. The rule is the kernel's own: a
      // trusted folder, or a scratch workspace under Nexon's home where tools already run without
      // a trust decision (the assistant lives in one). Anything else is refused.
      if (!isTrusted(check.cwd, hub.store.home) && !isScratch(check.cwd, hub.store.home)) {
        return json(res, 403, {
          error: "Reading a folder's contents needs it to be trusted; trust the folder before searching it.",
        });
      }
      const query = q.get("q") ?? "";
      if (query.trim() === "") return json(res, 400, { error: "A search query is required." });
      return json(res, 200, await index.search(query, limit));
    }
    if (parts.length === 3) return json(res, 404, { error: "Not found." });
    return json(res, 200, await index.mention(q.get("q") ?? "", limit));
  }
  if (parts.join("/") === "api/memory") {
    // The index is the same text RUNTIME_PROMPT appends, so the page and the
    // model cannot drift apart. `cwd` names the project whose memory is shown;
    // `scope=global` names the one store the assistant uses instead. An untrusted
    // project reads as empty rather than as an error.
    const scope = q.get("scope");
    if (scope !== null && scope !== "project" && scope !== "global") {
      return json(res, 400, { error: "The memory scope must be project or global." });
    }
    let store: MemoryStore;
    if (scope === "global") {
      store = hub.globalMemory();
    } else {
      const folder = memoryFolder(hub, q.get("cwd"));
      if ("error" in folder) return json(res, 400, { error: folder.error });
      store = hub.memory(folder.cwd);
    }
    const index = store.index();
    const ledgerStore = scope === "global" ? hub.globalMemoryLedger() : hub.memoryLedger(store.cwd);
    return json(res, 200, {
      cwd: store.cwd,
      trusted: store.trusted,
      entries: store.list(),
      index: index.text,
      truncated: index.truncated,
      ledger: ledgerStore.list(),
      working_ledger: loadSettings(hub.store.home).working_ledger === true,
    });
  }
  if (parts.join("/") === "api/memory/entry") {
    // One entry's full body, for the page's preview and edit form. Same scope rules as /api/memory.
    const scope = q.get("scope");
    if (scope !== null && scope !== "project" && scope !== "global") {
      return json(res, 400, { error: "The memory scope must be project or global." });
    }
    let store: MemoryStore;
    if (scope === "global") {
      store = hub.globalMemory();
    } else {
      const folder = memoryFolder(hub, q.get("cwd"));
      if ("error" in folder) return json(res, 400, { error: folder.error });
      store = hub.memory(folder.cwd);
    }
    if (!store.trusted) return json(res, 404, { error: "No such memory entry." });
    const found = store.read(q.get("name") ?? "");
    if (!found) return json(res, 404, { error: "No such memory entry." });
    return json(res, 200, { entry: found.entry, body: found.body });
  }
  if (parts.join("/") === "api/memory/ledger") {
    const scope = q.get("scope");
    if (scope !== null && scope !== "project" && scope !== "global") {
      return json(res, 400, { error: "The memory scope must be project or global." });
    }
    let store: MemoryLedgerStore;
    if (scope === "global") {
      store = hub.globalMemoryLedger();
    } else {
      const folder = memoryFolder(hub, q.get("cwd"));
      if ("error" in folder) return json(res, 400, { error: folder.error });
      store = hub.memoryLedger(folder.cwd);
    }
    const rows = store.list();
    return json(res, 200, {
      cwd: store.cwd,
      trusted: store.trusted,
      rows,
      active: rows.filter((row) => row.status === "active"),
      superseded: rows.filter((row) => row.status === "superseded"),
      completed: rows.filter((row) => row.status === "completed"),
      working_ledger: loadSettings(hub.store.home).working_ledger === true,
    });
  }
  if (parts.join("/") === "api/events/global") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    });
    res.write(`data: ${JSON.stringify({ type: "hello" })}\n\n`);
    let closed = false;
    const unsubscribe = hub.subscribeGlobal((event) => {
      if (closed || res.writableEnded) return;
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    });
    const ping = setInterval(() => {
      if (closed || res.writableEnded) return;
      res.write(": ping\n\n");
    }, 25_000);
    ping.unref?.();
    const stop = () => {
      if (closed) return;
      closed = true;
      clearInterval(ping);
      unsubscribe();
    };
    req.on("close", stop);
    res.on("close", stop);
    return;
  }
  if (parts.join("/") === "api/schedules") {
    // A file that could not be read is not "no scheduled tasks": the page shows the reason.
    if (hub.scheduler.loadError !== null) return json(res, 500, { error: hub.scheduler.loadError });
    return json(res, 200, {
      schedules: hub.scheduler.list().map((row) => ({
        ...row,
        running: hub.scheduler.isRunning(row.id),
      })),
    });
  }
  if (parts.join("/") === "api/schedules/history") {
    const id = url.searchParams.get("id") || undefined;
    const limit = Number(url.searchParams.get("limit") || "50");
    return json(res, 200, { history: hub.scheduler.history(id, limit) });
  }
  if (parts.join("/") === "api/automations") {
    if (hub.automations.loadError !== null) return json(res, 500, { error: hub.automations.loadError });
    return json(res, 200, { automations: hub.automations.list() });
  }
  if (parts.join("/") === "api/automations/history") {
    const id = url.searchParams.get("id") || undefined;
    const limit = Number(url.searchParams.get("limit") || "50");
    return json(res, 200, { history: hub.automations.history(id, limit) });
  }
  if (parts.join("/") === "api/providers/favicon") {
    const id = url.searchParams.get("id") ?? "";
    const profile = id ? getProvider(hub.store.home, id) : null;
    if (!profile) return json(res, 404, { error: "No such provider." });
    const found = await fetchFavicon(profile.apiBase).catch(() => null);
    if (!found) return json(res, 404, { error: "No favicon found." });
    res.writeHead(200, {
      "Content-Type": found.contentType,
      "Content-Length": found.bytes.length,
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
    });
    res.end(found.bytes);
    return;
  }
  if (parts[0] === "api" && parts[1] === "providers") return providersGet(res, hub, parts);
  // The built-in search key's status, like a provider's: configured, and a mask, never the key.
  if (parts.join("/") === "api/search-key") {
    try {
      return json(res, 200, { key: describeSearchKey(hub.store.home) });
    } catch (error) {
      return json(res, 500, { error: errorText(error) });
    }
  }
  // The built-in search as a whole: the switch, the endpoint, every engine's key masks, and the
  // last quota failure this process saw. Reading it verifies the credential file first, like the
  // other routes that may read a key.
  if (parts.join("/") === "api/search-status") {
    try {
      return json(res, 200, searchStatusFor(hub.store.home));
    } catch (error) {
      return json(res, 500, { error: errorText(error) });
    }
  }
  if (parts.join("/") === "api/models") {
    const cfg: Config = { ...currentConfig(undefined, hub.store.home), ...hub.configOverride };
    return json(res, 200, await discoverModels(cfg));
  }
  // The public catalog, matched locally: this route reads no key; the token check in `handle`
  // still guards it like every API route.
  if (parts.join("/") === "api/model-catalog") {
    const model = (q.get("model") ?? "").trim();
    if (!model) return json(res, 200, { found: false });
    return json(res, 200, await lookupModel(hub.store.home, model));
  }
  if (parts.join("/") === "api/commands") {
    const cwd = q.get("cwd") ?? hub.cwd;
    return json(res, 200, { commands: listCommands({ cwd, home: hub.store.home, trusted: isTrusted(cwd, hub.store.home) }) });
  }
  // The shared command/action catalog: commands with argument hints and side-branch visibility,
  // actions with their conditions, narrowed by mode and free text. Slash surfaces read this.
  if (parts.join("/") === "api/command-catalog") {
    const sessionId = q.get("session") ?? "";
    const record = sessionId ? hub.store.get(sessionId) : null;
    const cwd = q.get("cwd") ?? record?.cwd ?? hub.cwd;
    const mode = q.get("mode") === "side" ? "side" as const : "session" as const;
    const text = q.get("text") ?? "";
    const catalog = buildCommandCatalog(listCommands({ cwd, home: hub.store.home, trusted: isTrusted(cwd, hub.store.home) }));
    return json(res, 200, { catalog: queryCommandCatalog(catalog, { mode, text }) });
  }
  if (parts.join("/") === "api/trash") {
    const items = hub.store.listTrash();
    return json(res, 200, {
      items: items.map((item) => ({
        entryName: item.entryName,
        id: item.entryName, // address items by their unique folder entryName (ids may repeat)
        title: item.title,
        project: item.project,
        bytes: item.bytes,
        trashedAt: item.trashedAt,
        updated: item.updated,
      })),
      totalBytes: items.reduce((sum, item) => sum + item.bytes, 0),
    });
  }

  if (parts.join("/") === "api/search") {
    const needle = q.get("q") ?? "";
    return json(res, 200, {
      hits: searchSessions(hub.store.home, needle, { includeArchived: q.get("archived") === "1" }),
      projects: [],
    });
  }

  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "side" && parts.length === 4) {
    // The side branch opened beside this conversation, if any, and whether the parent is running.
    const id = parts[2];
    if (!hub.store.get(id)) return json(res, 404, { error: "No such session." });
    return json(res, 200, { id: hub.sideSessionId(id), parent: { id, busy: hub.isBusy(id) } });
  }

  if (parts[0] === "api" && parts[1] === "sessions" && parts.length === 3) {
    const c = session(parts[2]);
    // The read carries what a running turn has produced so far, and the number of the last event
    // it covers, so the page can go on from it without losing or repeating a piece.
    const read = c.conversation();
    return json(res, 200, {
      state: c.state(),
      history: read.events,
      seq: read.seq,
      branch_origin: branchOriginOf(hub.store.get(parts[2])),
    });
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "events" && parts.length === 4) {
    const id = parts[2];
    const c = session(id);
    hub.watchSession(id);
    try {
      return sse(req, res, c, () => hub.unwatchSession(id));
    } catch (err) {
      hub.unwatchSession(id);
      throw err;
    }
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "changes" && parts.length === 4) {
    const scope = q.get("scope") === "session" ? "session" : "turn";
    const from = q.get("from")?.trim() || null;
    const to = q.get("to")?.trim() || null;
    const rawMsg = q.get("message");
    const message = rawMsg && /^\d+$/.test(rawMsg) ? Number(rawMsg) : null;
    const validSnapId = (v: string) => /^[A-Za-z0-9._-]{1,64}$/.test(v)
      && v !== "." && v !== ".." && !v.startsWith(".") && !v.endsWith(".") && !v.includes("..") && !v.toLowerCase().endsWith(".lock");
    if ((from && !validSnapId(from)) || (to && !validSnapId(to))) {
      return json(res, 400, { error: "Invalid snapshot id." });
    }
    const includePatches = q.get("patches") !== "0";
    return json(res, 200, await session(parts[2]).changesFor({ scope, from, to, message, includePatches }));
  }
  // One file's diff against a turn's snapshot range or the session's baseline snapshot.
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "changes" && parts.length === 5 && parts[4] === "diff") {
    const scope = q.get("scope") === "session" ? "session" : "turn";
    const from = q.get("from")?.trim() || null;
    const to = q.get("to")?.trim() || null;
    const rawMsg = q.get("message");
    const message = rawMsg && /^\d+$/.test(rawMsg) ? Number(rawMsg) : null;
    const validSnapId = (v: string) => /^[A-Za-z0-9._-]{1,64}$/.test(v)
      && v !== "." && v !== ".." && !v.startsWith(".") && !v.endsWith(".") && !v.includes("..") && !v.toLowerCase().endsWith(".lock");
    if ((from && !validSnapId(from)) || (to && !validSnapId(to))) {
      return json(res, 400, { error: "Invalid snapshot id." });
    }
    return json(res, 200, { patch: await session(parts[2]).diffFor(q.get("path") ?? "", { scope, from, to, message }) });
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "context" && parts.length === 4) {
    return json(res, 200, session(parts[2]).context());
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "models" && parts.length === 4) {
    const c = session(parts[2]);
    return json(res, 200, await discoverModels(c.agent.cfg));
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "attachments" && parts.length === 4) {
    return json(res, 200, session(parts[2]).attachments());
  }
  // One attachment's bytes, for the page to show a picture the person attached. Only pictures are
  // served, and never as a document of this app's origin: an SVG opens as an image and nothing else.
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "attachments" && parts.length === 5) {
    const found = session(parts[2]).attachmentBytes(decodeSegment(parts[4]) ?? "");
    if (!found || found.item.kind !== "image") return text(res, 404, "Not found.");
    res.writeHead(200, {
      "Content-Type": found.item.mime || "application/octet-stream",
      "Content-Length": found.bytes.length,
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'",
    });
    res.end(found.bytes);
    return;
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "artifacts" && parts.length === 5) {
    const rawOffset = q.get("offset");
    const rawLimit = q.get("limit");
    const offset = rawOffset === null || rawOffset === "" ? 0 : Number(rawOffset);
    const limit = rawLimit === null || rawLimit === "" ? 4000 : Number(rawLimit);
    if (!Number.isInteger(offset) || offset < 0) return json(res, 400, { error: "offset must be a non-negative integer." });
    if (!Number.isInteger(limit) || limit < 1 || limit > 200_000) {
      return json(res, 400, { error: "limit must be an integer between 1 and 200000." });
    }
    const found = session(parts[2]).artifact(decodeSegment(parts[4]) ?? "", offset, limit);
    if (!found) return json(res, 404, { error: "No such artifact." });
    return json(res, 200, found);
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "media" && parts.length === 5) {
    const found = session(parts[2]).mediaBytes(decodeSegment(parts[4]) ?? "");
    if (!found) return text(res, 404, "Not found.");
    res.writeHead(200, {
      "Content-Type": found.mime,
      "Content-Length": found.bytes.length,
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'",
    });
    res.end(found.bytes);
    return;
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "trace" && parts.length === 4) {
    return json(res, 200, { entries: session(parts[2]).traceEntries() });
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "suggestions" && parts.length === 4) {
    const c = session(parts[2]);
    // Suggestions are optional per-user: off by default, and never fatal.
    if (loadSettings(hub.store.home).next_question !== true) return json(res, 200, { suggestions: [] });
    const ac = new AbortController();
    req.on("close", () => ac.abort());
    return json(res, 200, { suggestions: await c.suggest(3, ac.signal) });
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "prediction" && parts.length === 4) {
    const c = session(parts[2]);
    // Prompt prediction is optional per-user: off by default, and never fatal.
    if (loadSettings(hub.store.home).prompt_prediction !== true) return json(res, 200, { prediction: "" });
    const ac = new AbortController();
    req.on("close", () => ac.abort());
    return json(res, 200, { prediction: await c.predictPrompt(ac.signal) });
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "export" && parts.length === 4) {
    const c = session(parts[2]);
    if (q.get("format") === "md") return exportMarkdown(res, c);
    return exportHtml(res, c);
  }
  // The sub-agents this conversation spawned, and one run's own record. The id is checked before
  // it is turned into a path: a name that is not 12 lowercase hex digits never reaches the folder.
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "subagents" && parts.length === 4) {
    return json(res, 200, { subagents: session(parts[2]).subagentSummaries() });
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "subagents" && parts.length === 5 && parts[4] === "overview") {
    return json(res, 200, { subagents: session(parts[2]).subagentOverview() });
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "subagents" && parts.length === 6 && parts[5] === "report") {
    const rawOffset = q.get("offset");
    const rawLimit = q.get("limit");
    const offset = rawOffset === null ? 0 : Number(rawOffset);
    const limit = rawLimit === null ? 8_000 : Number(rawLimit);
    if (!Number.isInteger(offset) || offset < 0) return json(res, 400, { error: "offset must be a non-negative integer." });
    if (!Number.isInteger(limit) || limit < 1 || limit > 120_000) return json(res, 400, { error: "limit must be between 1 and 120000." });
    const reportId = q.get("reportId");
    if (reportId !== null && !/^rep_[0-9a-f]{12}$/.test(reportId)) return json(res, 400, { error: "Invalid reportId." });
    const report = session(parts[2]).readSubagentReport({ agentId: parts[4], ...(reportId ? { reportId } : {}), offset, limit });
    if (!report) return json(res, 404, { error: "No report recorded for this sub-agent." });
    return json(res, 200, report);
  }
  // Background commands this conversation started. Task IDs are checked before touching the manager.
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "tasks" && parts.length === 4) {
    return json(res, 200, { tasks: session(parts[2]).taskList() });
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "tasks" && parts.length === 6 && parts[5] === "output") {
    const taskId = parts[4];
    if (!isBackgroundTaskId(taskId)) return json(res, 404, { error: "No such task." });
    const rawMax = Number(q.get("maxChars") ?? 16000);
    const maxChars = Number.isFinite(rawMax) ? Math.max(200, Math.min(16_000, Math.trunc(rawMax))) : 16_000;
    const out = session(parts[2]).taskOutput(taskId, maxChars);
    if (!out.ok) return json(res, 404, { error: out.text });
    return json(res, 200, { task: out.task, output: out.text });
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "subagents" && parts.length === 6 && parts[5] === "trace") {
    const agentId = parts[4];
    if (!SUBAGENT_ID.test(agentId)) return json(res, 404, { error: "No such sub-agent." });
    const c = session(parts[2]);
    const line = q.get("line");
    if (line !== null) {
      const n = Number(line);
      if (!Number.isInteger(n) || n < 1) return json(res, 400, { error: "line must be a positive integer." });
      const event = c.subagentTraceLine(agentId, n);
      if (!event) return json(res, 404, { error: "No such event." });
      return json(res, 200, event);
    }
    const rawAfter = q.get("after");
    const after = rawAfter === null ? 0 : Number(rawAfter);
    if (!Number.isInteger(after) || after < 0) return json(res, 400, { error: "after must be a non-negative integer." });
    const trace = c.subagentTrace(agentId, after);
    if (!trace) return json(res, 404, { error: "No such sub-agent." });
    return json(res, 200, trace);
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts.length === 4) {
    const action = parts[3];
    if (action === "background-work") { session(parts[2]); return json(res, 200, hub.backgroundWork(parts[2])); }
    const c = session(parts[2]);
    if (action === "skills") return json(res, 200, c.skillPayload());
    if (action === "commands") return json(res, 200, { commands: c.commandList() });
    if (action === "hooks") return json(res, 200, c.hookList());
    if (action === "snapshots") return json(res, 200, c.snapshotOverview());
    if (action === "mcp") return json(res, 200, mcpPayload(hub, c));
  }

  if (parts[0] === "api" && parts[1] === "workbench" && parts[2] === "terminals" && parts[3] === "stream" && parts.length === 4) {
    return terminalStream(req, res, hub, q);
  }

  if (parts[0] === "api" && parts[1] === "workbench" && parts[2] === "file-dir" && parts.length >= 5) {
    return fileDirGet(res, hub, parts.slice(3));
  }

  if (parts[0] === "api" && parts[1] === "workbench" && parts.length === 3) {
    return workbenchGet(req, res, hub, parts[2], q);
  }
  json(res, 404, { error: "Not found." });
}

async function post(req: http.IncomingMessage, res: http.ServerResponse, hub: WebHub, url: URL, parts: string[]): Promise<void> {
  // Only an attachment upload gets the larger envelope; every other route keeps 4 MB.
  const upload = parts[0] === "api" && parts[1] === "sessions" && parts[3] === "attachments" && parts.length === 4;
  const data = await bodyOf(req, upload ? 32 * 1024 * 1024 : undefined);
  const q = url.searchParams;
  const session = (id: string) => {
    const c = hub.controller(id);
    if (!c) throw Object.assign(new Error("No such session."), { status: 404 });
    return c;
  };
  if (parts[0] === "api" && parts[1] === "code-review") {
    const action = parts.slice(2).join("/");
    switch (action) {
      case "connect/start":
        return codeReviewAsyncReply(res, () => hub.codeReview.connectStart(data.platform));
      case "app":
        if (data.remove === true) return codeReviewReply(res, () => hub.codeReview.clearAppCredentials(data.platform));
        return codeReviewReply(res, () => hub.codeReview.setAppCredentials(data.platform, {
          ...(data.clientId !== undefined ? { clientId: data.clientId } : {}),
          ...(data.clientSecret !== undefined ? { clientSecret: data.clientSecret } : {}),
        }));
      case "connect/poll":
        return codeReviewAsyncReply(res, () => hub.codeReview.connectPoll(data.platform));
      case "connect/cancel":
        return codeReviewReply(res, () => hub.codeReview.cancelConnect(data.platform));
      case "disconnect":
        return codeReviewAsyncReply(res, () => hub.codeReview.disconnect(data.platform));
      case "repos":
        return codeReviewReply(res, () => hub.codeReview.repos(data.platform, data.repo, data.action));
      case "ai-review":
        return codeReviewAsyncReply(res, () => hub.codeReview.aiReview(data.platform, data.repo, data.number));
      case "writeback":
        return codeReviewAsyncReply(res, () => hub.codeReview.writeback(data));
      case "issue-comment":
        return codeReviewAsyncReply(res, () => hub.codeReview.postIssueComment(data));
      case "issue-state":
        return codeReviewAsyncReply(res, () => hub.codeReview.setIssueState(data));
      case "pull-merge":
        return codeReviewAsyncReply(res, () => hub.codeReview.mergePull(data));
      case "pull-close":
        return codeReviewAsyncReply(res, () => hub.codeReview.closePull(data));
      case "chat":
        return codeReviewAsyncReply(res, () => hub.codeReview.chat(data.platform, data.repo, data.number, data.text, {
          ...(data.model !== undefined ? { model: data.model } : {}),
          ...(data.mode !== undefined ? { mode: data.mode } : {}),
          ...(data.effort !== undefined ? { effort: data.effort } : {}),
        }));
      case "issue-chat":
        return codeReviewAsyncReply(res, () => hub.codeReview.chatIssue(data.platform, data.repo, data.number, data.text, {
          ...(data.model !== undefined ? { model: data.model } : {}),
          ...(data.mode !== undefined ? { mode: data.mode } : {}),
          ...(data.effort !== undefined ? { effort: data.effort } : {}),
        }));
      case "checkout":
        return codeReviewAsyncReply(res, () => hub.codeReview.checkoutForFix(data.platform, data.repo, data.number, {
          ...(typeof data.cwd === "string" ? { cwd: data.cwd } : {}),
        }));
      case "merge":
        return codeReviewAsyncReply(res, async () => {
          const result = await hub.codeReview.mergeFix(data.platform, data.repo, data.number);
          if (result.ok === false) {
            json(res, typeof result.status === "number" ? result.status : 409, result);
            return undefined;
          }
          return result;
        });
      case "issue-merge":
        return codeReviewAsyncReply(res, async () => {
          const result = await hub.codeReview.mergeIssueFix(data.platform, data.repo, data.number);
          if (result.ok === false) {
            json(res, typeof result.status === "number" ? result.status : 409, result);
            return undefined;
          }
          return result;
        });
      case "issue-checkout":
        return codeReviewAsyncReply(res, () => hub.codeReview.issueCheckout(data.platform, data.repo, data.number, {
          ...(typeof data.cwd === "string" ? { cwd: data.cwd } : {}),
          ...(typeof data.text === "string" ? { text: data.text } : {}),
        }));
      default:
        break;
    }
  }
  // Team routes share one error shape: a TeamError carries the status, stable code and any
  // conflict payload (the current templates); anything unexpected keeps the service's 500 path.
  if (parts.join("/") === "api/trash/restore") {
    const result = hub.store.restoreFromTrash(String(data.id ?? ""));
    if (!result.ok) return json(res, result.error === "Trash entry not found." ? 404 : 400, result);
    hub.invalidateSessionFolders();
    return json(res, 200, result);
  }
  if (parts.join("/") === "api/trash/purge") {
    const rawId = data.id;
    const result = hub.store.purgeTrash(rawId === undefined || rawId === null ? undefined : String(rawId));
    if (!result.ok) return json(res, result.error === "Invalid trash entry name." ? 400 : 500, result);
    return json(res, 200, result);
  }

  const teamReply = (fn: () => Record<string, unknown>): void => {
    try {
      json(res, 200, { ok: true, ...fn() });
    } catch (err) {
      if (err instanceof TeamError) {
        json(res, err.status, { ok: false, error: err.message, code: err.code, ...err.extra });
        return;
      }
      throw err;
    }
  };
  const teamText = (value: unknown, field: string): string => {
    if (typeof value !== "string" || value.trim() === "") {
      throw new TeamError(400, `${field} is required.`, "team-invalid");
    }
    return value;
  };

  // Assistant conversation segments: archive the current one and create a fresh assistant session.
  if (parts[0] === "api" && parts[1] === "assistant" && parts.length === 3 && parts[2] === "new-segment") {
    const result = hub.newAssistantSegment();
    return json(res, result.ok ? 200 : 409, result);
  }
  if (parts[0] === "api" && parts[1] === "assistant" && parts.length === 3 && parts[2] === "backups") {
    const backup = createAssistantBackup(hub.store.home, "manual");
    return json(res, 200, { ok: true, backup });
  }
  if (parts[0] === "api" && parts[1] === "assistant" && parts.length === 4 && parts[2] === "backups" && parts[3] === "restore") {
    const result = hub.restoreAssistantState(data.id);
    return json(res, result.ok ? 200 : result.status, result);
  }

  // Spaces / worklines: create, update, session membership and the deliverable Library.
  if (parts[0] === "api" && parts[1] === "spaces") {
    if (parts.length === 2) {
      return worklineReply(res, () => ({ space: createSpace(hub.store.home, data) }));
    }
    const spaceId = decodeSegment(parts[2]) ?? "";
    if (parts.length === 4 && parts[3] === "update") {
      return worklineReply(res, () => ({ space: updateSpace(hub.store.home, spaceId, data) }));
    }
    if (parts.length === 5 && parts[3] === "sessions" && parts[4] === "add") {
      return worklineReply(res, () => ({ ...addSpaceSession(hub.store.home, spaceId, data.session_id), session_id: data.session_id }));
    }
    if (parts.length === 5 && parts[3] === "sessions" && parts[4] === "remove") {
      return worklineReply(res, () => ({ ...removeSpaceSession(hub.store.home, spaceId, data.session_id), session_id: data.session_id }));
    }
    if (parts.length === 5 && parts[3] === "artifacts" && parts[4] === "add") {
      return worklineReply(res, () => addSpaceArtifact(hub.store.home, spaceId, data));
    }
    if (parts.length === 5 && parts[3] === "artifacts" && parts[4] === "remove") {
      return worklineReply(res, () => removeSpaceArtifact(hub.store.home, spaceId, data.artifact_id));
    }
    return json(res, 404, { error: "Not found." });
  }

  // Coordinator tasks: stop the current round, cancel permanently, take over, or send a message.
  if (parts[0] === "api" && parts[1] === "tasks") {
    const taskId = decodeSegment(parts[2]) ?? "";
    if (parts.length === 4 && parts[3] === "stop") {
      return taskReply(res, () => ({ task: hub.coordinatorTasks.stop(taskId) }));
    }
    if (parts.length === 4 && parts[3] === "cancel") {
      return taskReply(res, () => ({ task: hub.coordinatorTasks.cancel(taskId) }));
    }
    if (parts.length === 4 && parts[3] === "take-over") {
      return taskReply(res, () => ({ task: hub.coordinatorTasks.takeOver(taskId) }));
    }
    if (parts.length === 4 && parts[3] === "send") {
      return taskReply(res, () => ({ task: hub.coordinatorTasks.send(taskId, data.message) }));
    }
    return json(res, 404, { error: "Not found." });
  }

  // The user's stop across background work (tasks, Workers and sub-agents), and unread ack.
  if (parts[0] === "api" && parts[1] === "sessions" && parts.length === 5 && parts[3] === "background-work") {
    const id = parts[2];
    session(id);
    if (parts[4] === "stop") {
      const result = await hub.stopBackgroundWork(id);
      return json(res, 200, result);
    }
    if (parts[4] === "read") {
      if (data.ids !== undefined && (!Array.isArray(data.ids) || data.ids.some((row) => typeof row !== "string"))) {
        return json(res, 400, { ok: false, code: "background-invalid", error: "ids must be an array of strings." });
      }
      const result = hub.markBackgroundWorkRead(id, Array.isArray(data.ids) ? data.ids as string[] : undefined);
      return json(res, 200, result);
    }
    return json(res, 404, { error: "Not found." });
  }

  if (parts.join("/") === "api/teams/templates/import") {
    try {
      const result = hub.teams.importTemplates(data);
      return json(res, 200, { ok: true, ...result });
    } catch (err) {
      if (err instanceof TeamError) {
        return json(res, err.status, { ok: false, error: err.message, code: err.code, ...err.extra });
      }
      throw err;
    }
  }

  if (parts.join("/") === "api/teams/reports/claim") {
    return teamReply(() => {
      const sessionId = teamText(data.session_id, "session_id");
      if (data.report_ids !== undefined && (!Array.isArray(data.report_ids) || data.report_ids.length > 200
        || data.report_ids.some((id: unknown) => typeof id !== "string" || id.trim() === ""))) {
        throw new TeamError(400, "report_ids must be an array of at most 200 non-empty strings.", "team-invalid");
      }
      return { ...hub.teams.claimReports(sessionId, Array.isArray(data.report_ids) ? data.report_ids as string[] : undefined) };
    });
  }

  if (parts.join("/") === "api/teams/start") {
    return teamReply(() => {
      const sessionId = teamText(data.session_id, "session_id");
      if (data.default_worker_mode !== undefined && typeof data.default_worker_mode !== "string") {
        throw new TeamError(400, "default_worker_mode must be a string.", "team-invalid");
      }
      const team = hub.teams.startTeam(sessionId, data.default_worker_mode !== undefined
        ? { default_worker_mode: data.default_worker_mode } : {});
      return { team };
    });
  }

  if (parts.join("/") === "api/teams/workers/create") {
    return teamReply(() => {
      const sessionId = teamText(data.session_id, "session_id");
      const workers = data.workers === undefined ? [] : data.workers;
      if (!Array.isArray(workers)) throw new TeamError(400, "workers must be an array.", "team-invalid");
      if (data.saved_team_id !== undefined && typeof data.saved_team_id !== "string") {
        throw new TeamError(400, "saved_team_id must be a string.", "team-invalid");
      }
      if (data.allow_full_from_template !== undefined && typeof data.allow_full_from_template !== "boolean") {
        throw new TeamError(400, "allow_full_from_template must be a boolean.", "team-invalid");
      }
      const savedTeamId = typeof data.saved_team_id === "string" && data.saved_team_id.trim()
        ? data.saved_team_id.trim() : undefined;
      const result = hub.teams.createWorkers(sessionId, workers, {
        ...(savedTeamId ? { savedTeamId } : {}),
        ...(data.allow_full_from_template === true ? { allowFullFromTemplate: true } : {}),
      });
      const settings = hub.teams.readTeamsPayload().settings;
      return {
        team: result.team,
        results: result.results,
        soft_limit: settings.worker_soft_limit,
        hard_limit: settings.worker_hard_limit,
        ...(result.softWarning ? { soft_warning: result.softWarning } : {}),
      };
    });
  }

  if (parts.join("/") === "api/teams/workers/send") {
    return teamReply(() => {
      const sessionId = teamText(data.session_id, "session_id");
      const worker = teamText(data.worker, "worker");
      if (typeof data.message !== "string") throw new TeamError(400, "message is required.", "team-invalid");
      if (data.delivery !== undefined && data.delivery !== "queue" && data.delivery !== "steer") {
        throw new TeamError(400, "delivery must be queue or steer.", "team-invalid");
      }
      const result = hub.teams.sendToWorker(sessionId, worker, data.message, {
        delivery: data.delivery === "steer" ? "steer" : "queue",
      });
      return result;
    });
  }

  if (parts.join("/") === "api/teams/workers/interrupt") {
    return teamReply(() => {
      const sessionId = teamText(data.session_id, "session_id");
      const worker = teamText(data.worker, "worker");
      if (typeof data.message !== "string") throw new TeamError(400, "message is required.", "team-invalid");
      return hub.teams.interruptWorker(sessionId, worker, data.message);
    });
  }

  if (parts.join("/") === "api/teams/workers/control") {
    return teamReply(() => {
      const sessionId = teamText(data.session_id, "session_id");
      const action = teamText(data.action, "action");
      if (data.worker !== undefined && typeof data.worker !== "string") {
        throw new TeamError(400, "worker must be a string.", "team-invalid");
      }
      if (data.queue_id !== undefined && typeof data.queue_id !== "string") {
        throw new TeamError(400, "queue_id must be a string.", "team-invalid");
      }
      if (data.queue_ids !== undefined && (!Array.isArray(data.queue_ids) || data.queue_ids.length > 50
        || data.queue_ids.some((id: unknown) => typeof id !== "string" || id === ""))) {
        throw new TeamError(400, "queue_ids must be an array of at most 50 non-empty strings.", "team-invalid");
      }
      if (data.message !== undefined && (typeof data.message !== "string" || data.message.length > 50_000)) {
        throw new TeamError(400, "message must be a string of at most 50000 characters.", "team-invalid");
      }
      if (data.direction !== undefined && !["up", "down", "top", "bottom"].includes(String(data.direction))) {
        throw new TeamError(400, "direction must be up, down, top or bottom.", "team-invalid");
      }
      if (data.position !== undefined && (typeof data.position !== "number" || !Number.isFinite(data.position))) {
        throw new TeamError(400, "position must be a finite number.", "team-invalid");
      }
      return hub.teams.control(sessionId, action, {
        ...(typeof data.worker === "string" ? { worker: data.worker } : {}),
        ...(data.changes !== undefined ? { changes: data.changes } : {}),
        ...(typeof data.queue_id === "string" ? { queueId: data.queue_id } : {}),
        ...(Array.isArray(data.queue_ids) ? { queueIds: data.queue_ids as string[] } : {}),
        ...(typeof data.message === "string" ? { message: data.message } : {}),
        ...(typeof data.direction === "string" ? { direction: data.direction } : {}),
        ...(typeof data.position === "number" ? { position: data.position } : {}),
      });
    });
  }

  // Imports selected items from another agent's config folders. The service rescans and matches
  // selections itself; the page never supplies a file path to read.
  if (parts.join("/") === "api/import/agents/apply") {
    if (!Array.isArray(data.selections) || data.selections.length > 200) {
      return json(res, 400, { error: "selections must be an array of at most 200 source selections." });
    }
    const selections: ImportSelection[] = [];
    for (const row of data.selections) {
      if (!plainObject(row) || typeof row.source !== "string" || !Array.isArray(row.items)
        || row.items.some((item: unknown) => typeof item !== "string") || row.items.length > 500) {
        return json(res, 400, { error: "each selection needs a source string and an items string array." });
      }
      selections.push({ source: row.source, items: row.items as string[] });
    }
    const outcome = importAgentItems({ home: hub.store.home, userHome: hub.userHome, selections });
    const imported = (kind: string): boolean => outcome.imported.some((row) => row.kind === kind);
    if (imported("mcp")) hub.startMcpInBackground();
    if (imported("skill")) hub.refreshExtensions();
    if (imported("instructions")) hub.refreshPersonalization();
    return json(res, 200, outcome);
  }

  // The desktop app registers its built-in browser here after the service starts. The address is
  // loopback only and the token is kept in memory; a restart drops it and the desktop registers again.
  if (parts.join("/") === "api/browser/bridge") {
    const bridge = parseBrowserBridge(data);
    if (!bridge) {
      return json(res, 400, {
        error: "The bridge must be http://127.0.0.1:<port> or http://localhost:<port>, with a token of 1-200 characters.",
      });
    }
    hub.browserBridge = bridge;
    return json(res, 200, { ok: true });
  }

  // The built-in search key, stored beside the provider keys. `null` removes it; the answer is
  // its status and a mask, never the key itself.
  if (parts.join("/") === "api/search-key") {
    try {
      if (data.key === null) {
        deleteSearchKey(hub.store.home);
        return json(res, 200, { key: describeSearchKey(hub.store.home) });
      }
      if (typeof data.key !== "string") {
        return json(res, 400, { error: "The API key must be a string, or null to remove it." });
      }
      return json(res, 200, { key: setSearchKey(hub.store.home, data.key) });
    } catch (err) {
      return json(res, 400, { error: errorText(err) });
    }
  }

  // Append one key to a built-in engine's list. A duplicate, an eleventh key or a malformed key
  // is refused with a sentence the page can show; the answer is the whole status, masks only.
  if (parts.join("/") === "api/search-engine-key") {
    const engine = data.engine;
    if (!isSearchEngineId(engine)) return json(res, 400, { error: "Unknown search engine." });
    if (typeof data.key !== "string") return json(res, 400, { error: "The API key must be a string." });
    try {
      addSearchEngineKey(hub.store.home, engine, data.key);
    } catch (err) {
      return json(res, 400, { error: errorText(err) });
    }
    try {
      return json(res, 200, searchStatusFor(hub.store.home));
    } catch (err) {
      return json(res, 500, { error: errorText(err) });
    }
  }

  // One real query through the chain, or through one named engine. The settings page shows the
  // outcome and never a key: the message is the tool's own key-free failure text.
  if (parts.join("/") === "api/search-test") {
    const engine = data.engine;
    if (engine !== undefined && !isSearchEngineId(engine)) {
      return json(res, 400, { error: "Unknown search engine." });
    }
    if (!websearchEnabled(loadSettings(hub.store.home).websearch_enabled)) {
      const turnedOff = "The built-in web search is turned off. Turn it on in the extensions page before testing.";
      // The page's request helper shows `error`; the result shape still carries the sentence as
      // `message` so a caller that reads the four result fields sees the same words.
      return json(res, 409, {
        ok: false,
        engine: engine ?? null,
        ms: 0,
        results: 0,
        message: turnedOff,
        error: turnedOff,
      });
    }
    const started = Date.now();
    try {
      const outcome = await runWebsearch({ query: SEARCH_TEST_QUERY, limit: 5 }, {
        home: hub.store.home,
        env: process.env,
        useCache: false,
        ...(engine !== undefined ? { engines: [engine] } : {}),
      });
      const results = outcome.count ?? 0;
      const answered = outcome.engine ?? (engine ?? null);
      return json(res, 200, {
        // `ok` is the search's own verdict: a clean zero is a healthy answer, not a broken chain.
        ok: outcome.ok,
        engine: answered,
        ms: outcome.ms ?? Date.now() - started,
        results,
        message: outcome.ok && results > 0
          ? `${results} result(s) from ${answered ?? "the built-in chain"}.`
          : outcome.text,
      });
    } catch (err) {
      return json(res, 200, {
        ok: false,
        engine: engine ?? null,
        ms: Date.now() - started,
        results: 0,
        message: errorText(err),
      });
    }
  }

  if (parts.join("/") === "api/sessions") {
    // A present `cwd` must be a usable path: a value of another type is a broken request, not a
    // request for a scratch folder. The boundary check runs before any file system call, because
    // resolving a UNC or volume-GUID path can block the whole service.
    if (data.no_project !== true && Object.prototype.hasOwnProperty.call(data, "cwd")) {
      const check = checkWorkdirPath(data.cwd);
      if (!check.ok) return json(res, 400, { error: check.error });
      const home = hub.store.home;
      // The overlap rule the CLI and an open session apply: a folder that can reach NEXON_HOME lets
      // the model rewrite `trusted.json`, `settings.json` and `hooks.json` — the gate it obeys.
      // A scratch workspace is inside the home by construction, so only the reverse direction can
      // make it overlap.
      if (workdirOverlapsHome(home, check.cwd)) {
        return json(res, 400, { error: overlapMessage(home, check.cwd) });
      }
      if (data.worktree !== undefined && typeof data.worktree !== "boolean") {
        return json(res, 400, { error: "worktree must be a boolean." });
      }
      const sshConnectionId = typeof data.ssh_connection_id === "string" && data.ssh_connection_id
        ? data.ssh_connection_id
        : undefined;
      const sshCwd = typeof data.ssh_cwd === "string" && data.ssh_cwd ? data.ssh_cwd : undefined;
      try {
        return json(res, 200, hub.create(check.cwd, { worktree: data.worktree === true, sshConnectionId, sshCwd }));
      } catch (err) {
        const status = (err as { status?: unknown }).status;
        return json(res, typeof status === "number" ? status : 500, { error: err instanceof Error ? err.message : String(err) });
      }
    }
    const sshConnectionId = typeof data.ssh_connection_id === "string" && data.ssh_connection_id
      ? data.ssh_connection_id
      : undefined;
    const sshCwd = typeof data.ssh_cwd === "string" && data.ssh_cwd ? data.ssh_cwd : undefined;
    try {
      return json(res, 200, hub.create(null, { sshConnectionId, sshCwd }));
    } catch (err) {
      const status = (err as { status?: unknown }).status;
      return json(res, typeof status === "number" ? status : 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (parts.join("/") === "api/projects") {
    const chosen = String(data.path ?? "");
    if (data.remove === true) {
      let removed = false;
      updateProjects(hub.store.home, (rows) => {
        if (!rows.includes(chosen)) return rows;
        removed = true;
        return rows.filter((p) => p !== chosen);
      });
      return json(res, 200, { path: chosen, removed });
    }
    // A project folder is checked before it is stored: an unresolvable path would block every
    // later overview, and a folder overlapping NEXON_HOME is refused like opening it as a session.
    const projectCheck = chosen ? checkWorkdirPath(chosen) : null;
    if (projectCheck && !projectCheck.ok) return json(res, 400, { error: projectCheck.error });
    if (projectCheck?.ok && workdirOverlapsHome(hub.store.home, projectCheck.cwd)) {
      return json(res, 400, { error: overlapMessage(hub.store.home, projectCheck.cwd) });
    }
    const projectPath = projectCheck?.ok ? projectCheck.cwd : chosen;
    updateProjects(hub.store.home, (rows) => (projectPath && !rows.includes(projectPath) ? [...rows, projectPath] : rows));
    // Choosing a project folder trusts it; see `trustOpenedFolder`.
    if (projectPath) hub.trustOpenedFolder(projectPath);
    return json(res, 200, { path: projectPath });
  }
  if (parts.join("/") === "api/trust") {
    const check = checkWorkdirPath(data.path);
    if (!check.ok) return json(res, 400, { error: check.error });
    const home = hub.store.home;
    // Trusting a folder that overlaps NEXON_HOME would let the model rewrite the list that records
    // the trust, so it is refused for the same reason a run there is.
    if (workdirOverlapsHome(home, check.cwd)) {
      return json(res, 400, { error: overlapMessage(home, check.cwd) });
    }
    const target = check.cwd;
    const already = isTrusted(target, home);
    const folders = trustFolder(target, home);
    // Trusting the folder this hub serves lets its project MCP servers start.
    // A repeat call changes nothing, so it must not spawn another server set.
    if (!already && sameFolder(target, hub.cwd)) await hub.startMcp();
    return json(res, 200, { ok: true, folders });
  }
  if (parts.join("/") === "api/personalization") {
    if (typeof data.instructions !== "string") {
      return json(res, 400, { error: "instructions must be a string." });
    }
    const text = data.instructions;
    try {
      // The check and write share the lock: a file that changed or is not editable text since the
      // page loaded is refused rather than overwritten with a shorter or empty copy.
      const state = updateGlobalInstructions(hub.store.home, (current) => {
        if (current.truncated) {
          throw new Error(`The file is longer than ${current.maxChars} characters; edit it directly or shorten it before saving here.`);
        }
        if (current.problem) {
          throw new Error(`The file cannot be edited here because ${current.problem}; edit it directly on disk.`);
        }
        return text;
      });
      hub.refreshPersonalization();
      return json(res, 200, state);
    } catch (err) {
      return json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (parts.join("/") === "api/approval/grants/revoke") {
    if (data.session_id !== undefined) {
      if (typeof data.session_id !== "string" || !data.session_id.trim() || data.session_id.length > 300) {
        return json(res, 400, { error: "session_id must be a non-empty string." });
      }
      const id = data.id;
      if (id !== undefined && (typeof id !== "string" || !id.trim() || id.length > 100)) {
        return json(res, 400, { error: "id must be the grant id shown in the list." });
      }
      const removed = hub.clearSessionApprovalGrants(data.session_id, typeof id === "string" ? id : undefined);
      return json(res, 200, { ok: true, removed, session_grants: hub.sessionApprovalGrants() });
    }
    if (data.all === true) {
      const removed = revokeAllApprovalGrants(hub.store.home);
      const stored = storedApprovalGrants(hub.store.home);
      return json(res, 200, {
        ok: true, removed,
        grants: stored.grants.map((grant) => ({ ...grant, label: redactSecrets(grant.label) })),
        ...(stored.error ? { error: "The always-allowed list could not be read." } : {}),
      });
    }
    const id = data.id;
    if (typeof id !== "string" || !id.trim() || id.length > 100) {
      return json(res, 400, { error: "id must be the grant id shown in the list." });
    }
    const removed = revokeApprovalGrant(hub.store.home, id) ? 1 : 0;
    const stored = storedApprovalGrants(hub.store.home);
    return json(res, 200, {
      ok: true, removed,
      grants: stored.grants.map((grant) => ({ ...grant, label: redactSecrets(grant.label) })),
      ...(stored.error ? { error: "The always-allowed list could not be read." } : {}),
    });
  }
  if (parts.join("/") === "api/computer/grants/clear") {
    const sessionId = data.session_id;
    const grantKey = data.key;
    if (sessionId !== undefined && (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 300)) {
      return json(res, 400, { error: "session_id must be a non-empty string." });
    }
    if (grantKey !== undefined && (typeof grantKey !== "string" || !/^[a-f0-9]{16,64}$/.test(grantKey))) {
      return json(res, 400, { error: "key must be an app grant key." });
    }
    const removed = hub.clearComputerGrants(
      typeof sessionId === "string" ? sessionId : undefined,
      typeof grantKey === "string" ? grantKey : undefined,
    );
    return json(res, 200, { ok: true, removed, grants: hub.computerGrants() });
  }
  if (parts.join("/") === "api/settings") {
    const key = String(data.key ?? "");
    const value = data.value ?? null;
    const allowed = new Set([
      "notify", "notify_tasks", "notify_sound", "web_theme", "progress_updates", "next_question", "prompt_prediction",
      "model", "language", "reasoning_effort", "provider", "terminal_prompt", "auto_compact",
      "auto_compact_threshold", "file_opener_custom_app", "model_max_retries", "model_retry_budget_s",
      "loop_guard", "read_before_write", "native_search",
      "tool_window_freeze", "tool_surface", "compact_model", "tool_inline_limit", "tool_result_fold",
      "media_max_image_bytes", "media_max_images_per_request", "media_max_request_body_bytes",
      "font_scale", "theme_preset", "message_width", "message_line_height", "code_font",
      "code_font_size", "terminal_font", "reduce_motion", "density", "sidebar_fold", "sidebar_layout", "recent_project",
      "keybindings", "update_channel", "update_url", "computer_enabled", "browser_enabled", "browser_backend", "developer_mode",
      "code_index_enabled", "code_index_auto_index", "code_index_min_files", "code_index_max_files",
      "code_index_max_idle_days", "code_index_max_total_mb",
      "review_model", "review_provider", "review_mode", "review_every_steps", "proactive_advisor", "auto_review_approvals",
      "review_effort", "review_images", "review_timeout_s", "review_final_wait_s",
      "working_ledger",
      "token_budget", "tool_policies", "close_action", "side_questions", "trash_auto_clean", "trash_retention_days",
      "mcp_npm_registry",
      "subagent_budget_requests", "subagent_budget_tokens",
      // `subagent_dispatch_mode` is handled above like the other enum choices; it is the single
      // user switch (auto, on_request, off), and `off` is also the rollback switch.
    ]);
    if (key === "tool_policies") {
      try {
        const policies = parseToolPolicies(value);
        saveSettings({ tool_policies: Object.keys(policies).length > 0 ? policies : null }, hub.store.home);
        return json(res, 200, hub.settings());
      } catch (err) {
        return json(res, 400, { error: errorText(err) });
      }
    }
    if (key === "token_budget") {
      if (value === null || value === "" || value === "unlimited") {
        saveSettings({ token_budget: null }, hub.store.home);
        return json(res, 200, hub.settings());
      }
      const parsed = typeof value === "number" ? value : Number(value);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1_000_000_000) {
        return json(res, 400, { error: "token_budget must be a positive integer number of tokens." });
      }
      saveSettings({ token_budget: parsed }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    // A shell is chosen from what this machine has: an id that is not one of them would leave
    // every new terminal with a tab that cannot open. Clearing the choice (null) is always allowed.
    if (key === "terminal_shell") {
      if (value === null || value === "") {
        saveSettings({ terminal_shell: null }, hub.store.home);
        return json(res, 200, hub.settings());
      }
      if (typeof value !== "string" || !listShells().some((shell) => shell.id === value)) {
        return json(res, 400, { error: "That shell is not available on this machine." });
      }
      saveSettings({ terminal_shell: value }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "search_url") {
      // The built-in search endpoint. Clearing it (null or "") is always allowed; anything else
      // must be an absolute https URL that carries no key of its own: the key travels in an
      // Authorization header, so it must not go out in clear text or sit in the URL — `settings.json`
      // is not a credential file and is not read as one.
      const refused = "The search endpoint must be an absolute https URL without a key in it.";
      if (value === null || value === "") {
        saveSettings({ search_url: null }, hub.store.home);
        return json(res, 200, hub.settings());
      }
      // A credential-shaped parameter in the query or the fragment (`?api_key=…`) is refused for
      // the same reason: it would be stored, echoed to the page and logged by the endpoint. The
      // name is judged decoded, so `?api%6Bey=` is refused as well. A placeholder in the host is
      // refused too: the tool fills `{query}`/`{limit}` into the URL, and a key would then travel
      // to a host the query chose. Placeholders in the path are the supported form.
      const hostPlaceholder = typeof value === "string" && searchAuthorityHasPlaceholder(value);
      if (
        typeof value !== "string"
        || value.length > 2048
        || /\{key\}/i.test(value)
        || searchUrlHasCredential(value)
        || hostPlaceholder
      ) {
        return json(res, 400, {
          error: hostPlaceholder
            ? "The search endpoint's host cannot contain {…} placeholders: the key would be sent to a host the query builds."
            : refused,
        });
      }
      let parsed: URL;
      try {
        parsed = new URL(value.trim());
      } catch {
        return json(res, 400, { error: refused });
      }
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
        return json(res, 400, { error: refused });
      }
      // A key is only ever sent to the endpoint it belongs to. Changing the host while a key would
      // travel to the new one is asked about first, the way a provider's endpoint is. An endpoint
      // named by the environment is not the one being changed, so nothing travels; with no previous
      // endpoint (or one that cannot be parsed) the origin is unknown, and a key that would go to
      // the new host is asked about rather than assumed — clearing the field first changes nothing.
      if (data.confirm !== true) {
        const previous = loadSettings(hub.store.home).search_url;
        let before: URL | null = null;
        if (typeof previous === "string" && previous) {
          try {
            before = new URL(previous);
          } catch {
            before = null;
          }
        }
        if (before === null || before.origin !== parsed.origin) {
          let stored = false;
          try {
            stored = readSearchKey(hub.store.home) !== null;
          } catch (err) {
            // The store cannot be read, so whether a key would travel is unknown: refuse the change.
            return json(res, 400, { error: errorText(err) });
          }
          const envUrl = (process.env.NEXON_SEARCH_URL ?? "").trim();
          const envKey = (process.env.NEXON_SEARCH_KEY ?? "").trim();
          if (envUrl === "" && (stored || envKey !== "")) {
            return json(res, 409, {
              error: `The search key would be sent to ${parsed.host}.`,
              code: "search-key-redirect",
              host: parsed.host,
            });
          }
        }
      }
      // The value as typed: `URL.toString()` would percent-encode the `{query}` and `{limit}`
      // placeholders the tool fills in.
      saveSettings({ search_url: value.trim() }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "websearch_enabled") {
      // The built-in search switch. A value of another type would make the page's switch read
      // something it cannot show; `null` clears it, which means on.
      if (value !== null && typeof value !== "boolean") {
        return json(res, 400, { error: "websearch_enabled must be a boolean." });
      }
      saveSettings({ websearch_enabled: value }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "trash_retention_days") {
      if (value === null) {
        saveSettings({ trash_retention_days: null }, hub.store.home);
        return json(res, 200, hub.settings());
      }
      const days = typeof value === "number" ? value : Number.NaN;
      if (!Number.isInteger(days) || days < 1 || days > 365) {
        return json(res, 400, { error: "trash_retention_days must be an integer from 1 to 365." });
      }
      saveSettings({ trash_retention_days: days }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "loop_guard" || key === "read_before_write" || key === "tool_window_freeze" || key === "native_search" || key === "tool_result_fold" || key === "trash_auto_clean") {
      // Safety guards, on by default; `null` clears the override and means on again.
      if (value !== null && typeof value !== "boolean") {
        return json(res, 400, { error: `${key} must be a boolean.` });
      }
      saveSettings({ [key]: value }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "compact_model") {
      if (value === null || value === "") {
        saveSettings({ compact_model: null }, hub.store.home);
        return json(res, 200, hub.settings());
      }
      if (typeof value !== "string" || !value.trim() || value.length > 200) {
        return json(res, 400, { error: "compact_model must be a model name or empty to follow the session model." });
      }
      saveSettings({ compact_model: value.trim() }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "tool_inline_limit") {
      if (value === null || value === "") {
        saveSettings({ tool_inline_limit: null }, hub.store.home);
        return json(res, 200, hub.settings());
      }
      const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100_000_000) {
        return json(res, 400, { error: "tool_inline_limit must be a positive integer number of bytes." });
      }
      saveSettings({ tool_inline_limit: parsed }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (isMediaSettingKey(key)) {
      const checked = validateMediaSetting(key, value);
      if (!checked.ok) return json(res, 400, { error: checked.error });
      saveSettings({ [key]: checked.value }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "mcp_npm_registry") {
      if (value !== null && value !== "" && value !== "npmmirror") {
        return json(res, 400, { error: 'mcp_npm_registry must be "" or "npmmirror".' });
      }
      saveSettings({ mcp_npm_registry: value === "npmmirror" ? "npmmirror" : null }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "proactive_advisor") {
      // Proactive advisor: the same automatic review flow, in the silent-until-a-hit shape; off by default.
      if (value !== null && typeof value !== "boolean") {
        return json(res, 400, { error: "proactive_advisor must be a boolean." });
      }
      saveSettings({ proactive_advisor: value === true ? true : null }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "auto_review_approvals") {
      // Automatic approval review: a boolean switch, off when cleared.
      if (value !== null && typeof value !== "boolean") {
        return json(res, 400, { error: "auto_review_approvals must be a boolean." });
      }
      saveSettings({ auto_review_approvals: value === true ? true : null }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "working_ledger") {
      // Working-state ledger: a default-off boolean switch; null clears it back to off.
      if (value !== null && typeof value !== "boolean") {
        return json(res, 400, { error: "working_ledger must be a boolean." });
      }
      saveSettings({ working_ledger: value === true ? true : null }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "auto_compact_threshold") {
      if (value === null || value === "" || value === "auto") {
        saveSettings({ auto_compact_threshold: null }, hub.store.home);
        return json(res, 200, hub.settings());
      }
      const parsed = typeof value === "number" ? value : Number(value);
      if (!Number.isInteger(parsed) || parsed < 50 || parsed > 99) {
        return json(res, 400, { error: "auto_compact_threshold must be an integer percentage between 50 and 99." });
      }
      saveSettings({ auto_compact_threshold: parsed }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "file_opener_custom_app") {
      if (value === null || value === "") {
        saveSettings({ file_opener_custom_app: null }, hub.store.home);
        return json(res, 200, hub.settings());
      }
      if (!validCustomApplicationPath(value)) {
        return json(res, 400, { error: "The custom application must be an absolute path without control characters." });
      }
      saveSettings({ file_opener_custom_app: value.trim() }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "model_max_retries") {
      if (value === null || value === "" || value === "auto") {
        saveSettings({ model_max_retries: null }, hub.store.home);
        return json(res, 200, hub.settings());
      }
      const parsed = typeof value === "number" ? value : Number(value);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 999) {
        return json(res, 400, { error: "model_max_retries must be an integer between 0 and 999." });
      }
      saveSettings({ model_max_retries: parsed }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "model_retry_budget_s") {
      if (value === null || value === "" || value === "auto") {
        saveSettings({ model_retry_budget_s: null }, hub.store.home);
        return json(res, 200, hub.settings());
      }
      const parsed = typeof value === "number" ? value : Number(value);
      if (!Number.isInteger(parsed) || (parsed !== 0 && (parsed < 10 || parsed > 86_400))) {
        return json(res, 400, { error: "model_retry_budget_s must be 0 (unlimited) or an integer between 10 and 86400 seconds." });
      }
      saveSettings({ model_retry_budget_s: parsed }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "show_thinking") {
      // A page-only preference, stored as given; anything but a boolean would make the page's
      // switch read a value it cannot show.
      if (typeof value !== "boolean") {
        return json(res, 400, { error: "show_thinking must be a boolean." });
      }
      saveSettings({ show_thinking: value }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "disabled_tools") {
      let names: string[] | null;
      try {
        names = validateDisabledTools(value);
      } catch (err) {
        return json(res, 400, { error: errorText(err) });
      }
      saveSettings({ disabled_tools: names }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "subagents" || key === "subagent_overrides") {
      // The whole value is validated before anything is written: a list with one unusable row
      // would leave the page showing a sub-agent a run cannot start.
      let saved: unknown;
      try {
        saved = key === "subagents"
          ? validateSubagents(value, hub.store.home)
          : validateSubagentOverrides(value, hub.store.home);
      } catch (err) {
        return json(res, 400, { error: errorText(err) });
      }
      if (key === "subagents") {
        // The person's own sub-agents live in `<home>/agents/*.md`, not in this file: saving the
        // list writes and removes those files (a broken hand-written file is left alone).
        try {
          syncUserSubagents(hub.store.home, (saved as ReturnType<typeof validateSubagents>) ?? []);
        } catch (err) {
          return json(res, 400, { error: errorText(err) });
        }
      } else {
        saveSettings({ [key]: saved }, hub.store.home);
      }
      return json(res, 200, hub.settings());
    }
    if (key === "review_model" || key === "review_provider" || key === "review_mode" || key === "review_every_steps") {
      // The reviewer: a model of a stored, enabled profile, and when it is asked (off, on demand
      // by the tool, or automatic). A name is a bounded single line like a sub-agent's.
      if (value === null || value === "") {
        saveSettings({ [key]: null }, hub.store.home);
        return json(res, 200, hub.settings());
      }
      if (key === "review_mode") {
        if (value !== "off" && value !== "on_demand" && value !== "auto") {
          return json(res, 400, { error: "review_mode must be off, on_demand or auto." });
        }
        saveSettings({ review_mode: value }, hub.store.home);
        return json(res, 200, hub.settings());
      }
      if (key === "review_every_steps") {
        // Zero is a choice of its own — the advisor checks only before the final reply — and is
        // saved as that, not as "nothing set".
        if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 1000) {
          return json(res, 400, { error: "review_every_steps must be an integer from 0 to 1000 (0: no periodic checks)." });
        }
        saveSettings({ review_every_steps: value }, hub.store.home);
        return json(res, 200, hub.settings());
      }
      const name = typeof value === "string" ? singleLine(value) : "";
      if (!name || name.length > 200) {
        return json(res, 400, { error: `The reviewer's ${key === "review_model" ? "model" : "provider"} must be a name of at most 200 characters.` });
      }
      if (key === "review_provider") {
        let profile: ReturnType<typeof getProvider> = null;
        try {
          profile = getProvider(hub.store.home, name);
        } catch (err) {
          return json(res, 400, { error: errorText(err) });
        }
        if (profile === null || profile.enabled === false) {
          return json(res, 400, { error: "The reviewer's provider must be a provider that is stored and switched on." });
        }
      }
      saveSettings({ [key]: name }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "worker_model" || key === "worker_provider" || key === "worker_effort") {
      // What a delegated sub-agent runs on. Clearing it (null or "") means the same as a new
      // session; anything else is a bounded name, so an unbounded or non-string value cannot be
      // written into `settings.json` and sent upstream by a sub-agent.
      if (value === null || value === "") {
        saveSettings({ [key]: null }, hub.store.home);
        return json(res, 200, hub.settings());
      }
      if (key === "worker_effort") {
        if (!isReasoningChoice(value)) {
          return json(res, 400, {
            error: `The sub-agent's effort must be one of ${REASONING_EFFORTS.join(", ")}, off.`,
          });
        }
        saveSettings({ [key]: value }, hub.store.home);
        return json(res, 200, hub.settings());
      }
      // A model or provider name is one line, like an installed sub-agent's own model: control
      // characters and line breaks would otherwise be written into `settings.json` and sent on.
      const name = typeof value === "string" ? singleLine(value) : "";
      if (!name || name.length > 200) {
        return json(res, 400, {
          error: `The sub-agent's ${key === "worker_model" ? "model" : "provider"} must be a name of at most 200 characters.`,
        });
      }
      if (key === "worker_provider") {
        // A profile that is not stored, or is switched off, would make every sub-agent fail with a
        // usage error the moment it starts; the page offers only profiles that can be picked.
        let profile: ReturnType<typeof getProvider> = null;
        try {
          profile = getProvider(hub.store.home, name);
        } catch (err) {
          return json(res, 400, { error: errorText(err) });
        }
        if (profile === null || profile.enabled === false) {
          return json(res, 400, { error: "The sub-agent's provider must be a provider that is stored and switched on." });
        }
      }
      saveSettings({ [key]: name }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "send_while_running") {
      // What Enter does while a turn is running: steer it, or queue the message for after it.
      // Anything else would leave the composer with a mode it cannot show.
      if (value !== "steer" && value !== "queue") {
        return json(res, 400, { error: "send_while_running must be steer or queue." });
      }
      saveSettings({ send_while_running: value }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "close_action") {
      if (value !== "ask" && value !== "minimize" && value !== "quit") {
        return json(res, 400, { error: "close_action must be ask, minimize or quit." });
      }
      saveSettings({ close_action: value }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "enabled_skills") {
      // Which `default_false` skills the person turned on. The kernel reads the saved list when it
      // builds a session's prompt, so the next session sees what this write stored.
      let names: string[];
      try {
        names = validateEnabledSkills(value, pluginOptions(hub));
      } catch (err) {
        return json(res, 400, { error: errorText(err) });
      }
      saveSettings({ enabled_skills: names }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "default_mode") {
      if (value !== null && value !== "plan" && value !== "confirm" && value !== "autonomous" && value !== "full") {
        return json(res, 400, { error: "The default permission mode must be plan, confirm, autonomous, full, or null." });
      }
      saveSettings({ default_mode: value }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "tool_surface") {
      if (value !== null && value !== "standard" && value !== "code_only") {
        return json(res, 400, { error: "tool_surface must be standard, code_only, or null." });
      }
      saveSettings({ tool_surface: value }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "work_mode") {
      if (value !== null && value !== "office" && value !== "code") {
        return json(res, 400, { error: "work_mode must be office, code, or null." });
      }
      saveSettings({ work_mode: value }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "work_mode_onboarding_version") {
      if (value !== ONBOARDING_REVISION && value !== null) {
        return json(res, 400, { error: "work_mode_onboarding_version must be the current onboarding revision or null." });
      }
      saveSettings({ work_mode_onboarding_version: value }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "subagent_dispatch_mode") {
      // Global-only: a folder may not grant itself autonomous delegation. Clearing (null) returns
      // to the implicit default (auto); anything else must be one of the three modes.
      if (value !== null && value !== "auto" && value !== "on_request" && value !== "off") {
        return json(res, 400, { error: "subagent_dispatch_mode must be auto, on_request, off, or null." });
      }
      saveSettings({ subagent_dispatch_mode: value }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (!allowed.has(key)) return json(res, 400, { error: `${key} cannot be set here.` });
    if (key === "sidebar_fold") {
      if (value !== null && !isValidSidebarFoldInput(value)) {
        return json(res, 400, { error: "sidebar_fold must be an object with string-array collapsed and boolean categories." });
      }
      saveSettings({ sidebar_fold: value === null ? null : sanitizeSidebarFold(value) }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "sidebar_layout") {
      if (value !== null && !isValidSidebarLayoutInput(value)) {
        return json(res, 400, { error: "sidebar_layout must be an object with string-array order and hidden." });
      }
      saveSettings({ sidebar_layout: value === null ? null : sanitizeSidebarLayout(value) }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    if (key === "recent_project") {
      if (value !== null && (typeof value !== "string" || value.length > 4096 || (value !== "" && !value.trim()))) {
        return json(res, 400, { error: "recent_project must be a project folder path or null." });
      }
      // An empty string records the explicit choice of a temporary workspace: saveSettings drops
      // null values, which would read as "never chosen" again after a restart.
      saveSettings({ recent_project: value === null ? "" : value }, hub.store.home);
      return json(res, 200, hub.settings());
    }
    // The saved defaults a new conversation starts from: bounded like a session's own pick, so an
    // unbounded or non-string value cannot be written into `settings.json` and sent upstream.
    if (key === "model" && value !== null && (typeof value !== "string" || !value.trim() || value.length > 200)) {
      return json(res, 400, { error: "The default model must be a model id of at most 200 characters." });
    }
    if (key === "provider" && value !== null && typeof value !== "string") {
      return json(res, 400, { error: "The default provider must be a provider id." });
    }
    if (key === "reasoning_effort" && value !== null && (typeof value !== "string" || !isReasoningChoice(value))) {
      return json(res, 400, { error: `The default reasoning effort must be one of ${REASONING_EFFORTS.join(", ")}, off, or null.` });
    }
    // Every remaining generic write is checked against the shared settings schema before it lands.
    if (value !== null) {
      const invalid = validateSettingValue(key, value);
      if (invalid) return json(res, 400, { error: invalid });
    }
    // "Model default" is a choice, not "no choice": for the reasoning effort it is stored as an
    // empty value so a new conversation does not fall back to the level `config.json` names.
    saveSettings({ [key]: key === "reasoning_effort" && value === null ? "" : value }, hub.store.home);
    return json(res, 200, hub.settings());
  }
  if (parts.join("/") === "api/shutdown") {
    json(res, 200, { ok: true });
    // Stop the listener too, not only the hub: a server left listening would make a restarting
    // CLI think the old daemon is still there and start a second one beside it.
    setTimeout(() => { if (hub.onShutdown) hub.onShutdown(); else hub.close(); }, 50);
    return;
  }
  if (parts.join("/") === "api/memory/ledger/status") {
    const target = memoryLedgerFor(hub, data.scope, data.cwd);
    if ("error" in target) return json(res, target.status, { error: target.error });
    const status = String(data.status ?? "");
    const reason = typeof data.reason === "string" ? data.reason : "";
    const operationId = typeof data.operationId === "string" && data.operationId.trim() ? data.operationId : undefined;
    try {
      let row;
      if (typeof data.id === "string" && data.id.trim()) {
        row = target.store.transition(data.id, status, reason, operationId ? { operationId } : {});
      } else if (typeof data.name === "string" && data.name.trim()) {
        const rows = target.store.transitionActiveByName(data.name, status, reason, operationId ? { operationId } : {});
        row = rows[0];
      } else {
        return json(res, 400, { error: "A ledger entry id or name is required." });
      }
      if (!row) return json(res, 404, { error: "No such ledger entry." });
      return json(res, 200, { row, rows: target.store.list() });
    } catch (err) {
      return json(res, err instanceof LedgerError ? err.status : 500, { error: errorText(err) });
    }
  }
  if (parts.join("/") === "api/memory/ledger") {
    // Manual append into the ledger (the same shape as the settings page's memory form).
    const target = memoryLedgerFor(hub, data.scope, data.cwd);
    if ("error" in target) return json(res, target.status, { error: target.error });
    const kind = resolveLedgerKind(data.kind, data.type);
    const entry = String(data.name ?? "").trim();
    try {
      const review = hub.ledgerReviewer(target.store.scope === "global" ? undefined : target.store.cwd);
      const row = await target.store.append({
        operationId: typeof data.operationId === "string" && data.operationId.trim()
          ? data.operationId
          : `manual:${entry || "entry"}:${crypto.randomUUID()}`,
        kind: kind ?? "constraint",
        name: entry,
        description: typeof data.description === "string" ? data.description : "",
        body: String(data.body ?? ""),
        source: {
          sessionId: typeof data.sessionId === "string" ? data.sessionId : "",
          messageIndex: typeof data.messageIndex === "number" && Number.isInteger(data.messageIndex) ? data.messageIndex : null,
          excerpt: typeof data.excerpt === "string" ? data.excerpt : "",
        },
      }, { reviewer: review, supersedeActive: true });
      return json(res, 200, { row, ledger: row });
    } catch (err) {
      return json(res, err instanceof LedgerError ? err.status : 500, { error: errorText(err) });
    }
  }
  if (parts.join("/") === "api/memory") {
    // `scope: "global"` is the assistant's store; otherwise the project named by `cwd`.
    const scope = data.scope;
    if (scope !== undefined && scope !== "project" && scope !== "global") {
      return json(res, 400, { error: "The memory scope must be project or global." });
    }
    let store: MemoryStore;
    if (scope === "global") {
      store = hub.globalMemory();
    } else {
      const folder = memoryFolder(hub, typeof data.cwd === "string" ? data.cwd : null);
      if ("error" in folder) return json(res, 400, { error: folder.error });
      store = hub.memory(folder.cwd);
    }
    try {
      // Editing an existing entry rewrites that entry in place; the append-only ledger only
      // takes new writes, so a saved edit is visible in the entry list at once. While the ledger
      // is on, an edit still passes its pre-write review and leaves the same review log line.
      const editingExisting = store.list().some((row) => row.name === String(data.name ?? "").trim());
      const ledger = scope === "global" ? hub.globalMemoryLedger() : hub.memoryLedger(store.cwd);
      const kind = resolveLedgerKind(data.kind, data.type);
      const name = String(data.name ?? "").trim();
      const description = typeof data.description === "string" ? data.description : "";
      const body = String(data.body ?? "");
      const review = hub.ledgerReviewer(scope === "global" ? undefined : store.cwd);
      if (loadSettings(hub.store.home).working_ledger === true && editingExisting) {
        await ledger.reviewDirectEdit(
          { kind: kind ?? "correction", name, description, body },
          { reviewer: review },
        );
      }
      if (loadSettings(hub.store.home).working_ledger === true && !editingExisting) {
        const row = await ledger.append({
          operationId: typeof data.operationId === "string" && data.operationId.trim()
            ? data.operationId
            : `manual:${name || "entry"}:${crypto.randomUUID()}`,
          kind: kind ?? "constraint",
          name,
          description,
          body,
          source: {
            sessionId: typeof data.sessionId === "string" ? data.sessionId : "",
            messageIndex: typeof data.messageIndex === "number" && Number.isInteger(data.messageIndex) ? data.messageIndex : null,
            excerpt: typeof data.excerpt === "string" ? data.excerpt : "",
          },
        }, { reviewer: review, supersedeActive: true });
        const type = typeof data.type === "string" ? data.type : "user";
        return json(res, 200, {
          entry: {
            name: row.name,
            description: row.description,
            type: ["user", "feedback", "project", "reference"].includes(type) ? type : "user",
            file: "ledger.jsonl",
            bytes: Buffer.byteLength(row.body, "utf8"),
          },
          ledger: row,
        });
      }
      const entry = store.write({
        name: String(data.name ?? ""),
        description: typeof data.description === "string" ? data.description : "",
        type: data.type === undefined ? "user" : String(data.type),
        body: String(data.body ?? ""),
      }, { preserveMetadata: editingExisting });
      return json(res, 200, { entry });
    } catch (err) {
      return json(res, err instanceof MemoryError || err instanceof LedgerError ? err.status : 500, { error: errorText(err) });
    }
  }
  if (parts.join("/") === "api/schedules") {
    // A schedule names the folder its run works in. The value is checked here, before it is stored:
    // a path the service cannot resolve would block the process when the job later runs.
    let scheduleCwd: string | null | undefined;
    if (data.cwd !== undefined) {
      if (data.cwd === null) scheduleCwd = null;
      else {
        const check = checkWorkdirPath(data.cwd);
        if (!check.ok) return json(res, 400, { error: check.error });
        scheduleCwd = check.cwd;
      }
    }
    try {
      const schedule = hub.scheduler.save({
        ...(data.name !== undefined ? { name: typeof data.name === "string" ? data.name : null } : {}),
        prompt: typeof data.prompt === "string" ? data.prompt : "",
        ...(data.script !== undefined ? { script: typeof data.script === "string" ? data.script : null } : {}),
        ...(typeof data.id === "string" && data.id.trim() ? { id: data.id } : {}),
        ...(data.cron !== undefined ? { cron: typeof data.cron === "string" ? data.cron : null } : {}),
        ...(data.everyMinutes !== undefined
          ? { everyMinutes: typeof data.everyMinutes === "number" ? data.everyMinutes : null }
          : {}),
        ...(scheduleCwd !== undefined ? { cwd: scheduleCwd } : {}),
        ...(data.enabled !== undefined ? { enabled: data.enabled === true } : {}),
        ...(data.deliver !== undefined ? { deliver: data.deliver === "assistant" ? "assistant" as const : null } : {}),
      });
      return json(res, 200, { schedule: { ...schedule, running: hub.scheduler.isRunning(schedule.id) } });
    } catch (err) {
      return json(res, err instanceof ScheduleError ? err.status : 400, { error: errorText(err) });
    }
  }
  if (parts[0] === "api" && parts[1] === "schedules" && parts.length === 4 && parts[3] === "run") {
    const id = decodeSegment(parts[2]);
    if (id === null) return json(res, 400, { error: "A schedule id is required." });
    const result = hub.scheduler.runNow(id);
    if (!result.ok) return json(res, 404, { error: result.error ?? "No such schedule." });
    return json(res, 200, result);
  }
  if (parts[0] === "api" && parts[1] === "schedules" && parts.length === 4 && parts[3] === "stop") {
    const id = decodeSegment(parts[2]);
    if (id === null) return json(res, 400, { error: "A schedule id is required." });
    return json(res, 200, { ok: true, stopped: hub.scheduler.cancel(id) });
  }
  if (parts.join("/") === "api/automations") {
    let autoCwd: string | null | undefined;
    if (data.cwd !== undefined) {
      if (data.cwd === null || data.cwd === "") autoCwd = null;
      else {
        const check = checkWorkdirPath(data.cwd);
        if (!check.ok) return json(res, 400, { error: check.error });
        autoCwd = check.cwd;
      }
    }
    try {
      const steps = Array.isArray(data.steps) ? data.steps : [];
      const automation = hub.automations.save({
        ...(typeof data.id === "string" && data.id.trim() ? { id: data.id } : {}),
        name: typeof data.name === "string" ? data.name : "",
        ...(data.description !== undefined ? { description: typeof data.description === "string" ? data.description : null } : {}),
        trigger: data.trigger === "schedule" || data.trigger === "session_end" ? data.trigger : "manual",
        ...(data.cron !== undefined ? { cron: typeof data.cron === "string" ? data.cron : null } : {}),
        ...(data.everyMinutes !== undefined
          ? { everyMinutes: typeof data.everyMinutes === "number" ? data.everyMinutes : null }
          : {}),
        ...(autoCwd !== undefined ? { cwd: autoCwd } : {}),
        steps: steps.map((row) => {
          const r = row && typeof row === "object" ? row as Record<string, unknown> : {};
          return {
            title: typeof r.title === "string" ? r.title : "",
            prompt: typeof r.prompt === "string" ? r.prompt : "",
          };
        }),
        ...(data.enabled !== undefined ? { enabled: data.enabled === true } : {}),
        ...(data.deliver !== undefined ? { deliver: data.deliver === "assistant" ? "assistant" as const : null } : {}),
      });
      return json(res, 200, { automation: { ...automation, running: hub.automations.isRunning(automation.id) } });
    } catch (err) {
      return json(res, err instanceof AutomationError ? err.status : 400, { error: errorText(err) });
    }
  }
  if (parts[0] === "api" && parts[1] === "automations" && parts.length === 4 && parts[3] === "run") {
    const id = decodeSegment(parts[2]);
    if (id === null) return json(res, 400, { error: "An automation id is required." });
    const result = hub.automations.runNow(id);
    if (!result.ok) return json(res, 404, { error: result.error ?? "No such automation." });
    return json(res, 200, result);
  }
  if (parts[0] === "api" && parts[1] === "automations" && parts.length === 4 && parts[3] === "stop") {
    const id = decodeSegment(parts[2]);
    if (id === null) return json(res, 400, { error: "An automation id is required." });
    return json(res, 200, { ok: true, stopped: hub.automations.cancel(id) });
  }
  if (parts.join("/") === "api/mcp/servers") {
    return json(res, 200, await addMcpServer(hub, data));
  }
  if (parts.join("/") === "api/connectors") {
    // Custom connectors live on the connectors page, not in mcp.json or the MCP manager.
    if (data.action === "add-custom") {
      const result = addCustomConnector(hub.store.home, data.custom);
      if (!result.ok) return json(res, 400, { error: result.error });
      hub.startMcpInBackground();
      return json(res, 200, { connector: listConnectorRows(hub.store.home, hub.mcp?.registry ?? null).find((row) => row.id === result.instance.id) });
    }
    if (data.action === "update-custom") {
      const id = typeof data.connectorId === "string" ? data.connectorId : "";
      if (!id) return json(res, 400, { error: "connectorId is required." });
      const result = updateCustomConnector(hub.store.home, id, data.custom);
      if (!result.ok) return json(res, 400, { error: result.error });
      hub.startMcpInBackground();
      return json(res, 200, { connector: listConnectorRows(hub.store.home, hub.mcp?.registry ?? null).find((row) => row.id === id) });
    }
    if (data.action === "delete-custom") {
      const id = typeof data.connectorId === "string" ? data.connectorId : "";
      if (!id) return json(res, 400, { error: "connectorId is required." });
      const removed = removeCustomConnector(hub.store.home, id);
      if (!removed) return json(res, 404, { error: "No such custom connector." });
      hub.startMcpInBackground();
      return json(res, 200, { ok: true });
    }
    const connectorId = typeof data.connectorId === "string" ? data.connectorId : "";
    if (!connectorId) return json(res, 400, { error: "connectorId is required." });
    const carrier = connectorEntryOf(connectorId)?.carrier;
    if (data.action === "connect") {
      if (carrier === "mail") {
        const result = await connectMailConnector(hub.store.home, connectorId, {
          address: typeof data.address === "string" ? data.address : undefined,
          secret: typeof data.secret === "string" ? data.secret : undefined,
        });
        if (!result.ok) return json(res, 400, { error: result.error });
        return json(res, 200, { state: "connected", address: result.address });
      }
      if (carrier === "cli") {
        const result = await connectCliConnector(connectorId, undefined, hub.store.home);
        if (!result.ok) return json(res, 400, { error: result.error });
        return json(res, 200, { state: "waiting", authorizationUrl: result.authorizationUrl });
      }
      try {
        const flowKey = connectorFlowKey(hub.store.home, connectorId);
        const seq = (connectorConnectSeq.get(flowKey) ?? 0) + 1;
        connectorConnectSeq.set(flowKey, seq);
        pendingConnectorFlows.get(flowKey)?.();
        const flow = await connectConnector(hub.store.home, connectorId, undefined, () => {
          if (connectorConnectSeq.get(flowKey) !== seq) return;
          // The callback saved tokens: start the managed MCP server so its tools appear at once.
          pendingConnectorFlows.delete(flowKey);
          hub.startMcpInBackground();
        });
        // A newer connect or a disconnect while discovery was running owns this connector now.
        if (connectorConnectSeq.get(flowKey) !== seq) {
          flow.cancel();
          return json(res, 409, { error: "授权已被新的连接或取消替换" });
        }
        pendingConnectorFlows.set(flowKey, flow.cancel);
        return json(res, 200, { state: flow.state, authorizationUrl: flow.authorizationUrl });
      } catch (err) {
        return json(res, 400, { error: errorText(err) });
      }
    }
    if (data.action === "cancel") {
      const flowKey = connectorFlowKey(hub.store.home, connectorId);
      connectorConnectSeq.set(flowKey, (connectorConnectSeq.get(flowKey) ?? 0) + 1);
      const cancel = pendingConnectorFlows.get(flowKey);
      if (cancel) {
        pendingConnectorFlows.delete(flowKey);
        cancel();
      }
      return json(res, 200, { ok: true });
    }
    if (data.action === "refresh") {
      if (carrier === "cli") {
        const state = await refreshCliState(hub.store.home, connectorId);
        return json(res, 200, { state });
      }
      const serverName = connectorServerNameFor(hub.store.home, connectorId);
      if (serverName) {
        // Reconnect only this connector's server; other connectors and MCP servers stay untouched.
        const result = await hub.retryMcpServer(serverName);
        const row = listConnectorRows(hub.store.home, hub.mcp?.registry ?? null).find(
          (item) => item.id === connectorId || item.connectorId === connectorId,
        );
        const payload: Record<string, unknown> = {
          state: row?.state ?? (result.ok ? "connected" : "error"),
        };
        if (!result.ok) {
          payload.ok = false;
          const message = result.error ?? row?.error;
          if (message) payload.error = message;
        }
        return json(res, 200, payload);
      }
      return json(res, 200, { state: "unknown" });
    }
    if (typeof data.enabled === "boolean") {
      const row = setConnectorEnabled(hub.store.home, connectorId, data.enabled);
      if (!row) return json(res, 404, { error: "No such connector." });
      hub.startMcpInBackground();
      return json(res, 200, { connector: row });
    }
    if (data.action === "uninstall") {
      const result = await uninstallCliConnector(hub.store.home, connectorId);
      if (!result.ok) return json(res, 400, { error: result.error ?? "卸载失败" });
      return json(res, 200, { ok: true, removed: result.removed });
    }
    if (data.action === "disconnect") {
      const flowKey = connectorFlowKey(hub.store.home, connectorId);
      connectorConnectSeq.set(flowKey, (connectorConnectSeq.get(flowKey) ?? 0) + 1);
      const cancel = pendingConnectorFlows.get(flowKey);
      if (cancel) {
        pendingConnectorFlows.delete(flowKey);
        cancel();
      }
      const result = await disconnectConnector(hub.store.home, connectorId);
      if (!result.ok) return json(res, result.error === "没有这个连接器实例。" ? 404 : 400, { error: result.error ?? "No such connector." });
      hub.startMcpInBackground();
      return json(res, 200, { ok: true });
    }
    return json(res, 400, { error: "expected enabled, connect, refresh or action=disconnect." });
  }
  // Starts the servers again from the files as they are now, for a page with no conversation open.
  if (parts.join("/") === "api/mcp/reload") {
    await hub.startMcp();
    return json(res, 200, { ok: true });
  }
  // Reconnect one MCP server without restarting the others; the page reads the list again after.
  if (parts.join("/") === "api/mcp/retry") {
    let name: string;
    try {
      name = mcpServerName(data.name);
    } catch (err) {
      return json(res, 400, { ok: false, error: errorText(err) });
    }
    const result = await hub.retryMcpServer(name);
    return json(res, 200, result);
  }
  if (parts.join("/") === "api/plugins/marketplace/refresh") {
    return json(res, 200, await marketplacePayload(hub, {
      locale: normalizeLocale(data.locale),
      refresh: true,
    }));
  }
  if (parts.join("/") === "api/plugins/marketplace/preview") {
    return json(res, 200, await marketplacePreviewRoute(hub, data));
  }
  if (parts.join("/") === "api/plugins/marketplace/install") {
    return json(res, 200, await marketplaceInstallRoute(hub, data));
  }
  if (parts.join("/") === "api/plugins/updates/check") {
    return json(res, 200, await pluginUpdatesCheck(hub));
  }
  if (
    parts[0] === "api" && parts[1] === "plugins" && parts.length === 4 &&
    (parts[3] === "enable" || parts[3] === "disable")
  ) {
    return json(res, 200, await pluginToggle(hub, parts[2], parts[3] === "enable"));
  }
  if (parts[0] === "api" && parts[1] === "providers") {
    return providersPost(res, hub, parts, data);
  }

  // Reload the MCP configuration after `mcp.json` changed: the page answers with the same shape
  // a read does, so it can redraw the list without restarting the app.
  if (parts[0] === "api" && parts[1] === "sessions" && parts.length === 5 && parts[3] === "mcp" && parts[4] === "reload") {
    const c = session(parts[2]);
    await hub.startMcp();
    return json(res, 200, mcpPayload(hub, c));
  }
  // Reconnect one server for this conversation's MCP view; other servers and the session's other
  // routes are untouched. The body names the server; the response is { ok, error? }.
  if (parts[0] === "api" && parts[1] === "sessions" && parts.length === 5 && parts[3] === "mcp" && parts[4] === "retry") {
    session(parts[2]);
    let name: string;
    try {
      name = mcpServerName(data.name);
    } catch (err) {
      return json(res, 400, { ok: false, error: errorText(err) });
    }
    const result = await hub.retryMcpServer(name);
    return json(res, 200, result);
  }

  // The queue while a turn runs: its order, and sending one message into the current turn now.
  if (parts[0] === "api" && parts[1] === "sessions" && parts.length === 5 && parts[3] === "queue") {
    const c = session(parts[2]);
    if (parts[4] === "reorder") {
      const result = c.reorderQueue(data.ids);
      return json(res, result.ok ? 200 : 400, result);
    }
    if (parts[4] === "promote") {
      const result = c.promoteQueue(data.queue_id);
      // A queue with no turn running, or a message that carries attachments, is a state conflict
      // rather than a malformed request: the page says it in its own words.
      const status = result.ok ? 200 : result.code === "queue-idle" || result.code === "queue-attachments" ? 409 : 400;
      return json(res, status, result);
    }
    return json(res, 404, { error: "Not found." });
  }

  // The goal bar's own actions: pause, resume or drop this conversation's goal, and the person's
  // own change to its budget.
  if (parts[0] === "api" && parts[1] === "sessions" && parts.length === 5 && parts[3] === "goal") {
    const c = session(parts[2]);
    const action = parts[4];
    if (action === "budget") {
      // Only a request the person made reaches here, and it is the one way a cap can go up. A
      // number that is not positive is refused rather than read as a cap; `null` removes that cap.
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        return json(res, 400, { ok: false, code: "budget-invalid", error: "A budget change needs an object naming at least one cap." });
      }
      const patch: Record<string, number | null> = {};
      for (const key of ["seconds", "tokens", "requests"] as const) {
        if (!(key in data)) continue;
        const value = (data as Record<string, unknown>)[key];
        if (value !== null && (typeof value !== "number" || !Number.isFinite(value) || value <= 0)) {
          return json(res, 400, { ok: false, code: "budget-invalid", error: `The ${key} cap must be a positive number, or null to remove it.` });
        }
        patch[key] = value as number | null;
      }
      if (Object.keys(patch).length === 0) {
        return json(res, 400, { ok: false, code: "budget-empty", error: "Name at least one cap to change." });
      }
      const result = c.setGoalBudget(patch);
      if (result.ok) return json(res, 200, { ok: true, state: c.state() });
      const message = result.code === "no-goal" ? "This conversation has no goal."
        : result.code === "complete" ? "A finished goal cannot be given a new budget."
          : "The budget could not be changed.";
      return json(res, result.code === "no-goal" || result.code === "complete" ? 409 : 400, { ok: false, code: result.code, error: message });
    }
    if (action !== "pause" && action !== "resume" && action !== "clear") {
      return json(res, 404, { error: "Not found." });
    }
    const result = c.actOnGoal(action);
    if (result.ok) return json(res, 200, { ok: true, state: c.state() });
    const message = result.code === "no-goal" ? "This conversation has no goal."
      : result.code === "not-active" ? "Only an active goal can be paused."
        : "Only a paused goal can be resumed.";
    return json(res, 409, { ok: false, code: result.code, error: message });
  }

  // Assign this session to an SSH host (or back to this computer), and probe one host.
  if (parts[0] === "api" && parts[1] === "sessions" && parts.length === 5 && parts[3] === "ssh") {
    const c = session(parts[2]);
    if (parts[4] === "set") {
      const cwd = typeof data.remote_cwd === "string" && data.remote_cwd ? data.remote_cwd : undefined;
      if (typeof data.connection_id === "string") {
        const result = c.setSshById(data.connection_id, cwd);
        if (result.ok) return json(res, 200, { ok: true, state: c.state() });
        return json(res, result.code === "bad-cwd" ? 400 : 404, { ok: false, code: result.code, error: result.code === "bad-cwd" ? "The folder does not fit that host's shell." : "No such SSH connection." });
      }
      const alias = typeof data.alias === "string" ? data.alias : "";
      const remoteCwd = typeof data.remote_cwd === "string" ? data.remote_cwd : "";
      const result = c.setSsh(
        alias, remoteCwd,
        typeof data.port === "number" ? data.port : undefined,
        typeof data.identity_file === "string" ? data.identity_file : undefined,
        data.auth === "password" ? "password" : undefined,
        typeof data.password === "string" && data.password ? data.password : undefined,
      );
      if (result.ok) return json(res, 200, { ok: true, state: c.state() });
      return json(res, 400, { ok: false, code: result.code, error: "The folder on that host must be an absolute path." });
    }
    if (parts[4] === "add") {
      const id = typeof data.connection_id === "string" ? data.connection_id : "";
      const cwd = typeof data.remote_cwd === "string" && data.remote_cwd ? data.remote_cwd : undefined;
      const result = c.addSshBinding(id, cwd);
      if (result.ok) return json(res, 200, { ok: true, state: c.state() });
      return json(res, result.code === "bad-cwd" ? 400 : 404, { ok: false, code: result.code, error: result.code === "bad-cwd" ? "The folder does not fit that host's shell." : "No such SSH connection." });
    }
    if (parts[4] === "remove" || parts[4] === "default") {
      const id = typeof data.connection_id === "string" ? data.connection_id : "";
      const result = parts[4] === "remove" ? c.removeSshBinding(id) : c.setSshDefault(id);
      if (result.ok) return json(res, 200, { ok: true, state: c.state() });
      return json(res, result.code === "not-bound" ? 400 : 404, { ok: false, code: result.code, error: "That host is not bound to this session." });
    }
    if (parts[4] === "clear") {
      c.clearSshBindings();
      return json(res, 200, { ok: true, state: c.state() });
    }
    if (parts[4] === "cwd") {
      const cwd = typeof data.remote_cwd === "string" && data.remote_cwd ? data.remote_cwd : undefined;
      const result = c.setSshCwd(cwd);
      if (result.ok) return json(res, 200, { ok: true, state: c.state() });
      return json(res, result.code === "not-bound" ? 409 : 400, { ok: false, code: result.code, error: result.code === "not-bound" ? "Bind a host first." : "The folder does not fit that host's shell." });
    }
    if (parts[4] === "probe") {
      const alias = typeof data.alias === "string" ? data.alias : "";
      const result = await c.sshProbe(alias);
      return json(res, 200, result);
    }
    return json(res, 404, { error: "Not found." });
  }

  // Stop one background command of this conversation (the person's own stop from the Tasks panel).
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "tasks" && parts.length === 6 && parts[5] === "stop") {
    const taskId = parts[4];
    if (!isBackgroundTaskId(taskId)) return json(res, 404, { error: "No such task." });
    const result = await session(parts[2]).stopTask(taskId);
    if (result.ok) return json(res, 200, { ok: true, task: result.task });
    return json(res, 404, { error: result.text });
  }

  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "subagents" && parts.length === 5 && parts[4] === "stop-all") {
    return json(res, 200, session(parts[2]).stopAllSubagents());
  }
  // Stop one sub-agent of this conversation. Only a run this service saw start is asked, and only
  // while it is still running; the run ends itself, and the answer says stopped only once it has.
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "subagents" && parts.length === 6 && parts[5] === "stop") {
    const agentId = parts[4];
    if (!SUBAGENT_ID.test(agentId)) return json(res, 404, { error: "No such sub-agent." });
    const expectedRunId = typeof data.runId === "string" && data.runId.trim() ? data.runId.trim() : undefined;
    const result = await session(parts[2]).stopSubagent(agentId, expectedRunId);
    if (result.ok) return json(res, 200, { ok: true });
    const reason = result.code === "stale_run" ? "This sub-agent has already started a newer run; the old stop was ignored."
      : result.code === "ended" ? "This sub-agent has already ended."
      : result.code === "not-stopped" ? "The sub-agent was asked to stop and has not said it has; it may still be running."
        : result.code === "retracted" ? "The message that started this sub-agent was taken back; the run is gone with it."
          : "No such sub-agent.";
    return json(res, result.code === "not-found" || result.code === "retracted" ? 404 : 409, { error: reason, code: result.code });
  }

  // Extra writable directories for one session: absolute folders outside the workdir the file tools
  // may read and write, validated here and enforced again by the tools themselves.
  if (parts[0] === "api" && parts[1] === "sessions" && parts.length === 4 && parts[3] === "extra-dirs") {
    const c = session(parts[2]);
    const dirs = normalizeExtraDirs(hub.store.home, data.dirs);
    if (!dirs.ok) return json(res, 400, { error: dirs.error });
    c.setExtraDirs(dirs.dirs);
    return json(res, 200, { ok: true, extra_dirs: dirs.dirs, state: c.state() });
  }

  if (parts[0] === "api" && parts[1] === "sessions" && parts.length === 4) {
    const action = parts[3];
    // A fork reads the source's files and must not copy a turn that is still writing them. The
    // controller is not built here: doing so could rewrite the source's transcript.
    if (action === "fork") {
      if (hub.isBusy(parts[2])) return json(res, 400, { error: "The conversation is running; stop it before forking." });
      // The assistant is one conversation, not a starting point: a copy of it would be an ordinary
      // session sharing its folder, carrying its record, and deletable.
      if (hub.store.get(parts[2])?.kind === "assistant") {
        return json(res, 400, { ok: false, code: "assistant-immutable", error: "The assistant session cannot be forked." });
      }
      try {
        hub.syncJournal(parts[2]);
        const forked = forkSession(hub.store, parts[2], data.beforeUserMessage, hub.reasoningEffort(parts[2]));
        hub.invalidateSessionFolders();
        return json(res, 200, forked);
      } catch (err) {
        if (err instanceof ForkError) return json(res, err.status, { error: err.message });
        throw err;
      }
    }
    // A question asked beside a conversation that may still be running. It opens a hidden branch
    // of its own, so the parent's turn goes on and nothing said here enters the parent's history.
    if (action === "side") {
      if (loadSettings(hub.store.home).side_questions !== true) {
        return json(res, 403, {
          ok: false,
          code: "side-questions-off",
          error: "Side questions are switched off; turn them on in Settings to ask beside a running conversation.",
        });
      }
      const parentRecord = hub.store.get(parts[2]);
      if (!parentRecord) return json(res, 404, { ok: false, code: "not-found", error: "No such session." });
      if (parentRecord.kind === "assistant" || parentRecord.kind === "side") {
        return json(res, 400, { ok: false, code: "side-refused", error: "Only an ordinary conversation can be asked beside." });
      }
      const question = typeof data.question === "string" ? data.question.trim() : "";
      if (!question) return json(res, 400, { ok: false, code: "side-empty", error: "A side question needs a question." });
      // One branch per conversation, and it goes on: a question asked beside a conversation that
      // already has a branch is answered on that branch, so what was asked before is still there.
      // The branch keeps its own history and never writes into the conversation it sits beside.
      const existing = hub.sideSessionId(parts[2]);
      if (existing) {
        const branch = hub.controller(existing);
        if (!branch) return json(res, 500, { ok: false, error: "The side branch could not be opened." });
        branch.send(question, "queue");
        return json(res, 200, { id: existing, parent: { id: parts[2], busy: hub.isBusy(parts[2]) } });
      }
      try {
        hub.syncJournal(parts[2]);
        const created = createSideSession(hub.store, parts[2], data.before);
        hub.invalidateSessionFolders();
        const side = hub.controller(created.id);
        if (!side) return json(res, 500, { ok: false, error: "The side branch could not be opened." });
        side.send(question, "queue");
        return json(res, 200, { id: created.id, parent: { id: parts[2], busy: hub.isBusy(parts[2]) } });
      } catch (err) {
        if (err instanceof ForkError) return json(res, err.status, { ok: false, code: "side-refused", error: err.message });
        throw err;
      }
    }
    // Hand a conversation over to a fresh one in the same workspace: the model writes a brief
    // that the new conversation carries as background, and its first turn starts here so the page
    // only has to switch to the returned id. The old conversation is left exactly as it was.
    if (action === "handoff") {
      const sourceId = parts[2];
      const record = hub.store.get(sourceId);
      if (!record) return json(res, 404, { ok: false, code: "not-found", error: "No such session." });
      if (record.kind === "assistant" || record.kind === "side"
        || (typeof record.task_id === "string" && record.task_id !== "") || record.team?.role === "worker") {
        return json(res, 400, { ok: false, code: "handoff-refused", error: "Only an ordinary conversation can be handed off." });
      }
      const instruction = typeof data.instruction === "string" ? data.instruction.trim() : "";
      if (instruction.length > 4_000) {
        return json(res, 400, { ok: false, code: "handoff-refused", error: "The handoff instruction may be at most 4000 characters." });
      }
      const operationId = typeof data.operationId === "string" && data.operationId.trim() ? data.operationId.trim() : "";
      const operationKey = operationId ? `${sourceId}:${operationId}` : null;
      let run = operationKey ? HANDOFF_OPERATIONS.get(operationKey) : undefined;
      if (!run) {
        if (HANDOFF_BUSY_SESSIONS.has(sourceId)) {
          return json(res, 409, { ok: false, code: "handoff-busy", error: "A handoff is already being written for this conversation." });
        }
        if (hub.isBusy(sourceId)) {
          return json(res, 409, { ok: false, code: "handoff-busy", error: "The conversation is running; stop it before handing off." });
        }
        HANDOFF_BUSY_SESSIONS.add(sourceId);
        run = (async () => {
          const source = session(sourceId);
          const beforeText = JSON.stringify(source.agent.transcript.get());
          const { summary, messageCount } = await source.handoffSummary(instruction);
          const afterText = JSON.stringify(source.agent.transcript.get());
          const fresh = hub.store.get(sourceId);
          if (!fresh || hub.isBusy(sourceId) || afterText !== beforeText
            || fresh.kind !== record.kind || fresh.cwd !== record.cwd || fresh.project !== record.project
            || fresh.worktree !== record.worktree || fresh.worktree_branch !== record.worktree_branch) {
            throw new HandoffError(409, "The conversation changed while its handoff brief was being written; nothing was changed.");
          }
          // The page knows the language it is showing; a saved "system" value says nothing useful here.
          const askedLanguage = typeof data.language === "string" && PAGE_LANGUAGES.has(data.language) ? data.language : "";
          const savedLanguage = String(loadSettings(hub.store.home).language ?? "");
          const language = askedLanguage || (PAGE_LANGUAGES.has(savedLanguage) ? savedLanguage : "en");
          const first = instruction || (language.startsWith("zh")
            ? "请从上一会话的进度继续。"
            : "Continue from where the previous conversation left off.");
          const created = hub.store.create(fresh.cwd, fresh.project);
          const targetDir = hub.store.dir(created.id);
          try {
            atomicWriteJson(path.join(targetDir, BRANCH_SUMMARY_FILE), makeHandoffRecord(sourceId, summary, messageCount));
            const changes: Partial<SessionRecord> = { asked: 0, turns: 0, pinned: false, archived: false };
            if (typeof fresh.title === "string" && fresh.title) {
              // Put the marker first so a long title still shows it in the sidebar; the topic stays.
              const prefix = language.startsWith("zh") ? "（续）"
                : language === "ja" ? "（続き）"
                  : language === "ko" ? "(이어서) "
                    : language === "fr" ? "(suite) "
                      : language === "es" ? "(continuación) "
                        : "(continued) ";
              changes.title = `${prefix}${fresh.title}`;
              changes.titleNamed = true;
            }
            if (typeof fresh.model === "string" && fresh.model) changes.model = fresh.model;
            if (typeof fresh.provider_id === "string" && fresh.provider_id) changes.provider_id = fresh.provider_id;
            if (typeof fresh.mode === "string" && fresh.mode) changes.mode = fresh.mode;
            if (fresh.worktree === true) changes.worktree = true;
            if (typeof fresh.worktree_branch === "string" && fresh.worktree_branch) changes.worktree_branch = fresh.worktree_branch;
            if (typeof fresh.worktree_pr === "string" && fresh.worktree_pr) changes.worktree_pr = fresh.worktree_pr;
            if (typeof fresh.ssh_connection_id === "string" && fresh.ssh_connection_id) changes.ssh_connection_id = fresh.ssh_connection_id;
            if (typeof fresh.ssh_cwd === "string" && fresh.ssh_cwd) changes.ssh_cwd = fresh.ssh_cwd;
            const effort = hub.reasoningEffort(sourceId) ?? fresh.reasoning_effort;
            if (typeof effort === "string" && effort) changes.reasoning_effort = effort;
            if (!hub.store.patch(created.id, changes)) throw new Error("The new conversation record could not be written.");
            hub.invalidateSessionFolders();
            const next = hub.controller(created.id);
            if (!next) throw new Error("The new conversation could not be opened.");
            const answer = next.send(first, "queue");
            if (answer.result === "blocked") throw new HandoffError(400, "The new conversation could not start in its folder.");
            return {
              id: created.id,
              cwd: fresh.cwd,
              ...(fresh.worktree === true ? { worktree: true } : {}),
              ...(typeof fresh.worktree_branch === "string" && fresh.worktree_branch ? { worktree_branch: fresh.worktree_branch } : {}),
            };
          } catch (err) {
            try { hub.discardSession(created.id); } catch { /* best effort */ }
            throw err;
          }
        })();
        if (operationKey) {
          HANDOFF_OPERATIONS.set(operationKey, run);
          // A retry after success returns the conversation it already made; the map is bounded so
          // old finished requests cannot grow for the life of the service.
          while (HANDOFF_OPERATIONS.size > 64) {
            const oldest = HANDOFF_OPERATIONS.keys().next().value;
            if (oldest === undefined || oldest === operationKey) break;
            HANDOFF_OPERATIONS.delete(oldest);
          }
        }
        void run.then(() => {
          HANDOFF_BUSY_SESSIONS.delete(sourceId);
        }, () => {
          HANDOFF_BUSY_SESSIONS.delete(sourceId);
          if (operationKey && HANDOFF_OPERATIONS.get(operationKey) === run) HANDOFF_OPERATIONS.delete(operationKey);
        });
      }
      try {
        return json(res, 200, await run);
      } catch (err) {
        if (err instanceof HandoffError) return json(res, err.status, { ok: false, code: "handoff-failed", error: err.message });
        throw err;
      }
    }
    // A conversation whose provider was deleted cannot be opened at all. Picking a model again is
    // the way back, so such a pick is written to the record before the controller is built.
    if (action === "config" && String(data.key ?? "") === "model") repinDeletedProvider(hub, parts[2], data.value);
    const c = session(parts[2]);
    if (action === "message") {
      const mode = data.mode === "queue" ? "queue" : "steer";
      const answer = c.send(String(data.text ?? ""), mode);
      // A folder that overlaps NEXON_HOME is refused rather than queued: nothing runs there.
      return json(res, answer.result === "blocked" ? 400 : 200, answer);
    }
    if (action === "interrupt") {
      c.interrupt();
      return json(res, 200, { ok: true });
    }
    if (action === "approve") {
      const outcome = data.outcome === "allow-once" || data.outcome === "allow-session" || data.outcome === "allow-always"
        || data.outcome === "allow-scope" || data.outcome === "deny" || data.outcome === "no-answer"
        ? data.outcome
        : data.allow === true;
      return json(res, 200, { ok: c.approve(String(data.id ?? ""), outcome) });
    }
    if (action === "plan") {
      const planAction = data.action;
      if (planAction !== "approve" && planAction !== "revise" && planAction !== "dismiss" && planAction !== "clear") {
        return json(res, 400, { ok: false, code: "plan-invalid", error: "The plan action must be approve, revise, dismiss or clear." });
      }
      const result = c.actOnPlan(planAction, data.plan);
      return json(res, result.ok ? 200 : 400, result);
    }
    if (action === "ask") {
      const id = typeof data.id === "string" ? data.id : "";
      const cancelled = data.cancelled === true;
      const rawAnswers = Array.isArray(data.answers) ? data.answers : [];
      const answers = rawAnswers
        .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object" && !Array.isArray(row))
        .slice(0, 8)
        .map((row) => ({
          ...(typeof row.id === "string" && row.id.trim() ? { id: row.id.trim().slice(0, 64) } : {}),
          question: typeof row.question === "string" ? row.question.slice(0, 500) : "",
          selected: Array.isArray(row.selected)
            ? row.selected.filter((item): item is string => typeof item === "string").map((s) => s.slice(0, 120)).slice(0, 10)
            : [],
          ...(typeof row.other === "string" && row.other.trim() ? { other: row.other.trim().slice(0, 500) } : {}),
        }));
      return json(res, 200, { ok: c.answerAsk(id, answers, cancelled) });
    }
    if (action === "compact") {
      const result = await c.compact();
      if (!result) return json(res, 409, { error: "the session is running; stop it before compacting" });
      return json(res, 200, result);
    }
    if (action === "reset") {
      const result = c.resetConversation();
      if (!result.ok) {
        const status = result.reason === "journal_error" ? 500 : 409;
        return json(res, status, result);
      }
      return json(res, 200, result);
    }
    if (action === "todos") {
      const allowed = new Set(["pending", "in-progress", "completed", "cancelled"]);
      const parseTodos = (raw: unknown, label: string): Array<{ id: string; title: string; status: "pending" | "in-progress" | "completed" | "cancelled" }> | string => {
        if (!Array.isArray(raw) || raw.length > 50) return `${label} must be a list of at most 50 items.`;
        const rows: Array<{ id: string; title: string; status: "pending" | "in-progress" | "completed" | "cancelled" }> = [];
        for (let index = 0; index < raw.length; index += 1) {
          const row = raw[index];
          if (!row || typeof row !== "object" || Array.isArray(row)) return `each entry of ${label} must be an object.`;
          const entry = row as Record<string, unknown>;
          const title = typeof entry.title === "string" ? entry.title.trim() : "";
          if (!title || title.length > 200) return `each entry of ${label} needs a title of at most 200 characters.`;
          if (typeof entry.status !== "string" || !allowed.has(entry.status)) {
            return `each entry of ${label} needs a known status.`;
          }
          rows.push({ id: String(index), title, status: entry.status as "pending" | "in-progress" | "completed" | "cancelled" });
        }
        return rows;
      };
      const todos = parseTodos(data.todos, "todos");
      if (typeof todos === "string") return json(res, 400, { error: todos });
      // An edit names the list it was made on; the service refuses it when the list moved on.
      let base: Array<{ id: string; title: string; status: "pending" | "in-progress" | "completed" | "cancelled" }> | undefined;
      if (data.base !== undefined) {
        const parsedBase = parseTodos(data.base, "base");
        if (typeof parsedBase === "string") return json(res, 400, { error: parsedBase });
        base = parsedBase;
      }
      const result = c.setTodosFromPage(todos, base);
      if (!result.ok) {
        return json(res, 200, {
          ok: false, stale: true, error: "the step list changed since this edit was made",
          todos: result.todos, state: c.state(),
        });
      }
      return json(res, 200, { ok: true, state: c.state() });
    }
    if (action === "unqueue") return json(res, 200, c.unqueue(String(data.text ?? ""), String(data.queue_id ?? "")));
    if (action === "shell") {
      const result = await c.shell(String(data.command ?? ""), data.share !== false);
      return json(res, result.ok ? 200 : 400, result);
    }
    if (action === "title") {
      if (hub.store.get(parts[2])?.kind === "assistant") {
        return json(res, 400, { ok: false, code: "assistant-immutable", error: "The assistant session cannot be renamed." });
      }
      const title = oneLine(String(data.title ?? "")).slice(0, 200);
      // A name the person typed stops automatic naming; clearing it lets the next message name
      // the session again, so the model's earlier name and used-up tries are forgotten too.
      hub.store.patch(parts[2], title !== ""
        ? { title, titleLocked: true }
        : { title, titleLocked: false, titleNamed: false, titleAttempts: 0 });
      return json(res, 200, { state: c.state() });
    }
    if (action === "branch-label") {
      if (!("label" in data)) {
        return json(res, 400, { ok: false, code: "branch-label-invalid", error: "A label (text or null) is required." });
      }
      const result = hub.setBranchLabel(parts[2], data.label);
      if (!result.ok) return json(res, result.status, { ok: false, code: result.code, error: result.error });
      return json(res, 200, { ok: true, id: parts[2], branch_origin: result.branch_origin });
    }
    if (action === "flag") {
      const name = String(data.name ?? "");
      if (!["pinned", "archived"].includes(name)) return json(res, 400, { error: "A session is pinned or archived." });
      // The assistant session is a fixed part of the app: it cannot be put away or pinned like a
      // conversation the person opened.
      if (hub.store.get(parts[2])?.kind === "assistant") {
        return json(res, 400, {
          ok: false,
          code: "assistant-immutable",
          error: "The assistant session cannot be pinned or archived.",
        });
      }
      const archivedRecord = hub.store.get(parts[2]);
      if (name === "archived" && data.on === true && archivedRecord?.team?.role === "worker") {
        // Archiving a Worker through the ordinary route goes through the same stop/cleanup path as
        // the team control action: its clean managed worktree is removed, dirty trees stay.
        hub.archiveWorkerSession(parts[2]);
        try { hub.teams.onSessionRemoved(parts[2]); } catch { /* best effort */ }
        return json(res, 200, { state: c.state() });
      }
      const patch: Record<string, unknown> = { [name]: data.on === true };
      if (name === "archived" && data.on === true) patch.pinned = false;
      hub.store.patch(parts[2], patch);
      if (name === "archived" && data.on === true) {
        // Archiving a Worker removes it from its team; archiving a Lead ends the team.
        try { hub.teams.onSessionRemoved(parts[2]); } catch { /* best effort */ }
      }
      if (name === "archived" && data.on !== true && hub.store.get(parts[2])?.team) {
        // A restored session is a plain conversation again.
        hub.store.patch(parts[2], { team: undefined });
      }
      return json(res, 200, { state: c.state() });
    }
    if (action === "config") {
      const key = String(data.key ?? "");
      if (key === "model" && typeof data.value === "string") {
        // The plain form names a model of the conversation's own provider. It is bounded like the
        // object form: an unbounded id would be written into the session record and sent upstream.
        if (!data.value.trim() || data.value.length > 200) {
          return json(res, 400, { error: "A model pick needs a model id of at most 200 characters." });
        }
      }
      if (key === "model" && typeof data.value === "object" && data.value !== null) {
        // A pick is `{ providerId?, model }`. A malformed one is refused here rather than quietly
        // read as "keep the provider, change the model": a model id is bounded the same way a
        // profile's own model ids are.
        const pick = data.value as Record<string, unknown>;
        if (typeof pick.model !== "string" || !pick.model.trim() || pick.model.length > 200) {
          return json(res, 400, { error: "A model pick needs a model id of at most 200 characters." });
        }
        if (pick.providerId !== undefined && typeof pick.providerId !== "string") {
          return json(res, 400, { error: "A model pick's provider must be a string." });
        }
      }
      try {
        return json(res, 200, c.configure(key, data.value));
      } catch (err) {
        // A refused model pick (an unknown or a disabled profile) is the request's fault: the page
        // shows the reason, and the session is left on the model it already had.
        if (key === "model") return json(res, 400, { error: err instanceof Error ? err.message : String(err) });
        throw err;
      }
    }
    if (action === "attachments") {
      const name = data.name;
      const payload = data.data;
      if (typeof name !== "string" || !name.trim()) return json(res, 400, { error: "An attachment needs a name." });
      if (typeof payload !== "string" || !payload.trim()) return json(res, 400, { error: "An attachment needs base64 data." });
      const mime = typeof data.mime === "string" && data.mime.trim() ? data.mime : undefined;
      try {
        return json(res, 200, { item: c.addAttachment(name, payload, mime) });
      } catch (err) {
        return json(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (action === "trust") {
      const already = isTrusted(c.cwd, hub.store.home);
      c.trust();
      // The session's folder may be the one this hub serves: its project MCP
      // servers can start now, and open sessions adopt them. A repeat call must
      // not spawn another server set.
      if (!already && sameFolder(c.cwd, hub.cwd)) await hub.startMcp();
      return json(res, 200, { state: c.state() });
    }
    if (action === "rewind-preview") {
      const id = typeof data.id === "string" ? data.id : "";
      const emptyConversation = { ok: false, n: null, removed_messages: 0, removed_user_messages: 0 };
      if (!id) {
        return json(res, 400, {
          ok: false, id: "", restored: [], removed: [], changes: [], conversation: emptyConversation,
          code: "rewind-invalid", error: "A checkpoint id is required.",
        });
      }
      let scope: "conversation" | "files" | "both" | "retract" | undefined;
      if (data.scope !== undefined) {
        if (data.scope !== "conversation" && data.scope !== "files" && data.scope !== "both" && data.scope !== "retract") {
          return json(res, 400, {
            ok: false, id, restored: [], removed: [], changes: [], conversation: emptyConversation,
            code: "rewind-invalid", error: "Rewind scope must be 'conversation', 'files' or 'both'.",
          });
        }
        scope = data.scope;
      }
      const result = await c.rewindPreview(id, scope ? { scope } : {});
      return json(res, result.ok ? 200 : 400, result);
    }
    if (action === "rewind") {
      const id = typeof data.id === "string" ? data.id : "";
      if (!id) return json(res, 400, { ok: false, restored: [], removed: [], code: "rewind-invalid", error: "A checkpoint id is required." });
      let expected: { restored: string[]; removed: string[] } | undefined;
      if (data.expect !== undefined) {
        const names = (value: unknown): string[] | null =>
          Array.isArray(value) && value.every((row) => typeof row === "string") ? value as string[] : null;
        const shape = data.expect as { restored?: unknown; removed?: unknown } | null;
        const restored = shape && typeof shape === "object" ? names(shape.restored) : null;
        const removed = shape && typeof shape === "object" ? names(shape.removed) : null;
        if (!restored || !removed) {
          return json(res, 400, { ok: false, restored: [], removed: [], code: "rewind-invalid", error: "The list of files must be two lists of names." });
        }
        expected = { restored, removed };
      }
      const rawScope = data.scope !== undefined ? data.scope : data.mode;
      let scope: "conversation" | "files" | "both" | "retract" | undefined;
      if (rawScope !== undefined) {
        if (rawScope !== "conversation" && rawScope !== "files" && rawScope !== "both" && rawScope !== "retract") {
          return json(res, 400, {
            ok: false, restored: [], removed: [], code: "rewind-invalid",
            error: "Rewind scope must be 'conversation', 'files' or 'both'.",
          });
        }
        scope = rawScope;
      }
      const result = await c.rewind(id, {
        ...(expected ? { expect: expected } : {}),
        ...(scope ? { scope } : {}),
      });
      return json(res, result.ok ? 200 : 400, result);
    }
    if (action === "retract" || action === "retract-preview") {
      // A message number, and nothing else: no coercion of strings, arrays or booleans.
      const n = data.n;
      if (typeof n !== "number" || !Number.isSafeInteger(n)) {
        return json(res, 400, { ok: false, n: 0, restored: [], removed: [], files: "none", code: "retract-invalid", error: "A message number is required." });
      }
      // The list the person was shown, when they confirm one: two lists of file names, and nothing
      // else. A list of another shape is refused rather than read as an empty one, which would
      // compare a real folder against nothing.
      let expected: { restored: string[]; removed: string[] } | undefined;
      if (action === "retract" && data.expect !== undefined) {
        const names = (value: unknown): string[] | null =>
          Array.isArray(value) && value.every((row) => typeof row === "string") ? value as string[] : null;
        const shape = data.expect as { restored?: unknown; removed?: unknown } | null;
        const restored = shape && typeof shape === "object" ? names(shape.restored) : null;
        const removed = shape && typeof shape === "object" ? names(shape.removed) : null;
        if (!restored || !removed) {
          return json(res, 400, { ok: false, n, restored: [], removed: [], files: "none", code: "retract-invalid", error: "The list of files must be two lists of names." });
        }
        expected = { restored, removed };
      }
      // Whether the files that turn changed are put back. Only a boolean says so; anything else
      // would silently mean "files" or "conversation only" depending on coercion.
      const rawFiles = data.files;
      let keepFiles: boolean | undefined;
      if (rawFiles === undefined) keepFiles = undefined;
      else if (typeof rawFiles === "boolean") keepFiles = rawFiles;
      else if (action === "retract") {
        return json(res, 400, { ok: false, n, restored: [], removed: [], files: "none", code: "retract-invalid", error: "Whether to put the files back must be true or false." });
      } else keepFiles = undefined;
      const result = action === "retract"
        ? await c.retract(n, expected, keepFiles === undefined ? {} : { files: keepFiles })
        : await c.retractPreview(n);
      return json(res, result.ok ? 200 : 400, result);
    }
    if (action === "delete") {
      const removed = hub.deleteSession(parts[2]);
      if (!removed.ok) return json(res, removed.code === "not-found" ? 404 : 400, removed);
      return json(res, 200, removed);
    }
  }

  if (parts[0] === "api" && parts[1] === "workbench" && parts.length === 3) {
    return workbenchPost(res, hub, parts[2], data, q);
  }
  // The global SSH connection registry: created and dropped here, picked by sessions.
  if (parts.join("/") === "api/ssh-connections") {
    const alias = typeof data.alias === "string" ? data.alias : "";
    const remoteCwd = typeof data.remote_cwd === "string" ? data.remote_cwd : "";
    const portRaw = typeof data.port === "number" ? data.port : undefined;
    const auth = data.auth === "password" ? "password" : undefined;
    const shell = isSshShell(data.shell) ? data.shell : data.shell === undefined ? undefined : "invalid" as never;
    let connection = ensureSshConnection(
      hub.store.home, alias, remoteCwd, portRaw,
      typeof data.identity_file === "string" ? data.identity_file : undefined,
      auth, undefined,
      typeof data.name === "string" ? data.name : undefined,
      shell,
    );
    if (!connection) return json(res, 400, { error: "That host name or folder cannot be saved: the folder must be an absolute path on the host." });
    const metadata: Record<string, unknown> = {};
    if (typeof data.group === "string") metadata.group = data.group;
    if (Array.isArray(data.tags)) metadata.tags = data.tags;
    if (typeof data.note === "string") metadata.note = data.note;
    if (Object.keys(metadata).length > 0) {
      connection = updateSshConnection(hub.store.home, connection.id, metadata) ?? connection;
    }
    try {
      if (auth === "password" && typeof data.password === "string" && data.password) {
        putStoredSecret(hub.store.home, connection.passwordCredentialId ?? connection.id, data.password);
        connection = noteSshCredentialChanged(hub.store.home, connection.id) ?? connection;
      }
    } catch (error) {
      return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
    return json(res, 200, { connection, connections: listSshConnections(hub.store.home) });
  }
  if (parts.join("/") === "api/ssh-connections/update") {
    const id = typeof data.id === "string" ? data.id : "";
    const existing = id ? getSshConnection(hub.store.home, id) : null;
    if (!existing) return json(res, 404, { error: "No such connection." });
    let updated = updateSshConnection(hub.store.home, id, {
      ...(typeof data.name === "string" ? { name: data.name } : {}),
      ...(typeof data.alias === "string" ? { alias: data.alias } : {}),
      ...(typeof data.remote_cwd === "string" ? { remoteCwd: data.remote_cwd } : {}),
      ...(typeof data.port === "number" ? { port: data.port } : {}),
      ...(typeof data.identity_file === "string" ? { privateKeyPath: data.identity_file } : {}),
      ...(data.auth === "password" || data.auth === "key" ? { auth: data.auth } : {}),
      ...(isSshShell(data.shell) ? { shell: data.shell } : {}),
      ...(typeof data.group === "string" ? { group: data.group } : {}),
      ...(Array.isArray(data.tags) ? { tags: data.tags } : {}),
      ...(typeof data.note === "string" ? { note: data.note } : {}),
    });
    if (!updated) return json(res, 400, { error: "The new destination, port, key path, or folder cannot be saved." });
    try {
      if (updated.auth !== "password" && existing.passwordCredentialId) {
        const shared = listSshConnections(hub.store.home).some((row) => row.passwordCredentialId === existing.passwordCredentialId);
        if (!shared) deleteStoredSecret(hub.store.home, existing.passwordCredentialId);
      }
      if (data.auth === "password" && typeof data.password === "string" && data.password) {
        putStoredSecret(hub.store.home, updated.passwordCredentialId ?? updated.id, data.password);
        // A new password makes an earlier test result stale.
        updated = noteSshCredentialChanged(hub.store.home, updated.id) ?? updated;
      }
    } catch (error) {
      return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
    return json(res, 200, { connection: updated, connections: listSshConnections(hub.store.home) });
  }
  // Probes one saved connection with its stored credentials; nothing is changed on the host.
  if (parts.join("/") === "api/ssh-connections/probe") {
    const id = typeof data.id === "string" ? data.id : "";
    const connection = id ? getSshConnection(hub.store.home, id) : null;
    if (!connection) return json(res, 404, { error: "No such connection." });
    const { probeSshHost } = await import("./ssh-transport.js");
    const testedTarget = sshConnectionTargetKey(connection);
    const result = await probeSshHost(connection.alias, {
      ...(connection.port ? { port: connection.port } : {}),
      ...(connection.privateKeyPath ? { identityFile: connection.privateKeyPath } : {}),
      ...(connection.shell ? { shell: connection.shell } : {}),
      ...(connection.auth === "password" && connection.passwordCredentialId
        ? { password: getStoredSecret(hub.store.home, connection.passwordCredentialId) ?? undefined }
        : {}),
    });
    // A connection repointed while the probe ran keeps its new state: the result was for the old host.
    const updated = recordSshTest(hub.store.home, id, result.status, "detail" in result && typeof result.detail === "string" ? result.detail : undefined, testedTarget);
    if (!updated) return json(res, 200, { stale: true });
    return json(res, 200, { ...result, connection: updated });
  }
  // One temporary command on a saved connection from its settings console, with the
  // connection's own credentials and shell. Output is returned as one bounded result.
  if (parts.join("/") === "api/ssh-connections/run") {
    const id = typeof data.id === "string" ? data.id : "";
    const connection = id ? getSshConnection(hub.store.home, id) : null;
    if (!connection) return json(res, 404, { error: "No such connection." });
    const command = typeof data.command === "string" ? data.command.trim() : "";
    if (!command) return json(res, 400, { error: "A command is required." });
    const timeoutS = typeof data.timeout_s === "number" && Number.isFinite(data.timeout_s) && data.timeout_s > 0
      ? Math.min(60, Math.max(1, data.timeout_s))
      : 20;
    const result = await runSshCommand(connection.alias, connection.remoteCwd, command, {
      ...(connection.port ? { port: connection.port } : {}),
      ...(connection.privateKeyPath ? { identityFile: connection.privateKeyPath } : {}),
      ...(connection.shell ? { shell: connection.shell } : {}),
      ...(connection.auth === "password" && connection.passwordCredentialId
        ? { password: getStoredSecret(hub.store.home, connection.passwordCredentialId) ?? undefined }
        : {}),
      timeoutMs: timeoutS * 1000,
    });
    return json(res, 200, { ...result, ok: result.outcome === "completed" && result.exitCode === 0 });
  }
  if (parts.join("/") === "api/ssh-connections/drop") {
    const id = typeof data.id === "string" ? data.id : "";
    const existing = id ? getSshConnection(hub.store.home, id) : null;
    const removed = id ? removeSshConnection(hub.store.home, id) : false;
    if (removed && existing?.passwordCredentialId) {
      try {
        const shared = listSshConnections(hub.store.home).some((row) => row.passwordCredentialId === existing.passwordCredentialId);
        if (!shared) deleteStoredSecret(hub.store.home, existing.passwordCredentialId);
      } catch {
        // Removing the connection record already unlinks the secret.
      }
    }
    return json(res, removed ? 200 : 404, { ok: removed, connections: listSshConnections(hub.store.home) });
  }
  if (parts.join("/") === "api/code-index/refresh" || parts.join("/") === "api/code-index/rebuild") {
    const cwd = typeof data.cwd === "string" ? data.cwd : "";
    const refusal = codeIndexTargetRefusal(hub, cwd);
    if (refusal) return json(res, 400, { error: refusal });
    const manager = codeIndexManager(hub.store.home);
    if (parts.join("/") === "api/code-index/refresh") {
      await manager.refresh(cwd);
    } else {
      await manager.rebuild(cwd).catch(() => undefined);
    }
    return json(res, 200, await codeIndexPayload(hub, cwd));
  }
  if (parts.join("/") === "api/code-index/remove") {
    const cwd = typeof data.cwd === "string" ? data.cwd : "";
    const key = typeof data.key === "string" ? data.key : "";
    const manager = codeIndexManager(hub.store.home);
    let result: { ok: boolean; error?: string };
    if (cwd) {
      // Removing derived data is safe without the folder being present or trusted; only refuse
      // names that cannot be a working folder at all (UNC shares, device paths, relative paths).
      const checked = checkWorkdirPath(cwd);
      if (!checked.ok) return json(res, 400, { error: checked.error });
      result = await manager.remove(cwd);
    } else if (/^[0-9a-f]{16}$/.test(key)) {
      const entry = manager.listStore().entries.find((row) => row.key === key);
      if (!entry) return json(res, 404, { error: "No such index." });
      result = await manager.removeByKey(key);
    } else {
      return json(res, 400, { error: "cwd or key is required." });
    }
    if (!result.ok) return json(res, 409, { error: result.error ?? "The index could not be removed." });
    return json(res, 200, await codeIndexPayload(hub, cwd || hub.cwd));
  }
  if (parts.join("/") === "api/code-index/sweep") {
    const manager = codeIndexManager(hub.store.home);
    const config = codeIndexSettings(loadSettings(hub.store.home));
    const result = await manager.sweep({ maxIdleDays: config.maxIdleDays, maxTotalMB: config.maxTotalMB });
    return json(res, 200, { ...result, ...(await codeIndexPayload(hub, typeof data.cwd === "string" ? data.cwd : hub.cwd)) });
  }
  json(res, 404, { error: "Not found." });
}

async function patch(req: http.IncomingMessage, res: http.ServerResponse, hub: WebHub, _url: URL, parts: string[]): Promise<void> {
  const data = await bodyOf(req);
  if (parts[0] === "api" && parts[1] === "mcp" && parts[2] === "servers" && parts.length === 4) {
    return json(res, 200, await updateMcpServer(hub, parts[3], data));
  }
  json(res, 404, { error: "Not found." });
}

async function put(req: http.IncomingMessage, res: http.ServerResponse, hub: WebHub, _url: URL, parts: string[]): Promise<void> {
  const data = await bodyOf(req);
  if (parts.join("/") === "api/teams/settings") {
    try {
      return json(res, 200, { ok: true, settings: hub.teams.saveSettings(data.settings) });
    } catch (err) {
      if (err instanceof TeamError) {
        return json(res, err.status, { ok: false, error: err.message, code: err.code, ...err.extra });
      }
      throw err;
    }
  }
  if (parts.join("/") === "api/teams/templates") {
    try {
      return json(res, 200, { ok: true, templates: hub.teams.saveTemplates(data.templates) });
    } catch (err) {
      if (err instanceof TeamError) {
        return json(res, err.status, { ok: false, error: err.message, code: err.code, ...err.extra });
      }
      throw err;
    }
  }
  if (parts.join("/") === "api/hooks") {
    return json(res, 200, putUserHooks(hub, data));
  }
  if (parts.join("/") === "api/command-preview") {
    const name = typeof data.name === "string" ? data.name.trim().replace(/^\//, "") : "";
    const args = typeof data.args === "string" ? data.args : "";
    const cwd = typeof data.cwd === "string" && data.cwd ? data.cwd : hub.cwd;
    if (!name) return json(res, 400, { text: "", error: "A command name is required." });
    const command = listCommands({ cwd, home: hub.store.home, trusted: isTrusted(cwd, hub.store.home) })
      .find((row) => row.name === name);
    if (!command) return json(res, 404, { text: "", error: "No such command." });
    if (!command.body.trim() || command.error) {
      return json(res, 200, { text: "", error: command.error ?? "This command has no template body to expand." });
    }
    const expanded = expandCommandTemplate(command.body, args);
    return json(res, 200, { text: expanded.text, ...(expanded.error ? { error: expanded.error } : {}) });
  }
  if (parts.join("/") === "api/permission-rules") {
    try {
      const rules = parsePermissionRules(data.rules);
      saveSettings({ permission_rules: rules.length ? rules : null }, hub.store.home);
      return json(res, 200, { rules });
    } catch (error) {
      return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (parts[0] === "api" && parts[1] === "spaces" && parts.length === 5 && parts[3] === "context" && parts[4] === "tidy") {
    const spaceId = decodeSegment(parts[2]) ?? "";
    return worklineReply(res, () => tidySpaceContext(hub.store.home, spaceId, {
      content: data.content,
      expected_revision: data.expected_revision,
    }));
  }
  if (parts[0] === "api" && parts[1] === "spaces" && parts.length === 4 && parts[3] === "context") {
    const spaceId = decodeSegment(parts[2]) ?? "";
    return worklineReply(res, () => ({ context: writeSpaceContext(hub.store.home, spaceId, data) }));
  }
  json(res, 404, { error: "Not found." });
}

/** DELETE carries its target in the JSON body, like POST does. */
async function del(req: http.IncomingMessage, res: http.ServerResponse, hub: WebHub, url: URL, parts: string[]): Promise<void> {
  // Restore inheritance for one setting a trusted folder overrode: removes the key from that
  // folder's `.nexon/settings.json` and answers the freshly merged settings.
  if (parts.join("/") === "api/settings/override") {
    const data = await bodyOf(req);
    const key = typeof data.key === "string" ? data.key : "";
    const cwd = typeof data.cwd === "string" && data.cwd ? data.cwd : hub.cwd;
    if (!key) return json(res, 400, { ok: false, error: "A setting key is required." });
    const result = clearProjectSettingOverride(cwd, hub.store.home, key);
    if (!result.ok) return json(res, 400, { ok: false, error: result.error });
    return json(res, 200, { ok: true, removed: result.removed, settings: hub.settings() });
  }
  // Remove exactly one key from a built-in engine's list. The id came from the status read, so
  // the page can delete a specific key without ever having seen it.
  if (parts.join("/") === "api/search-engine-key") {
    const data = await bodyOf(req);
    const engine = data.engine;
    if (!isSearchEngineId(engine)) return json(res, 400, { error: "Unknown search engine." });
    if (typeof data.keyId !== "string" || data.keyId === "") {
      return json(res, 400, { error: "A key id is required." });
    }
    try {
      if (!deleteSearchEngineKey(hub.store.home, engine, data.keyId)) {
        return json(res, 404, { error: "No such key." });
      }
      return json(res, 200, searchStatusFor(hub.store.home));
    } catch (err) {
      return json(res, 400, { error: errorText(err) });
    }
  }
  if (parts[0] === "api" && parts[1] === "mcp" && parts[2] === "servers" && parts.length === 4) {
    // The page sends an empty object; draining it keeps the connection reusable.
    await bodyOf(req).catch(() => undefined);
    return json(res, 200, await deleteMcpServer(hub, parts[3]));
  }
  if (parts[0] === "api" && parts[1] === "plugins" && parts.length === 3) {
    await bodyOf(req).catch(() => undefined);
    return json(res, 200, await pluginRemove(hub, parts[2]));
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts[3] === "side" && parts.length === 4) {
    // The person closes the side branch; the conversation it was opened beside is untouched.
    await bodyOf(req).catch(() => undefined);
    const id = parts[2];
    const existing = hub.sideSessionId(id);
    if (!existing) return json(res, 200, { ok: true, id: null });
    const removed = hub.deleteSession(existing);
    if (!removed.ok) return json(res, 400, removed);
    hub.invalidateSessionFolders();
    return json(res, 200, { ok: true, id: null });
  }
  if (parts[0] === "api" && parts[1] === "sessions" && parts.length === 3 && parts[2]) {
    // The page deletes a conversation with DELETE; the assistant session refuses with a code the
    // page can translate. The request carries no body, but drain it to keep the connection reusable.
    await bodyOf(req).catch(() => undefined);
    const removed = hub.deleteSession(decodeSegment(parts[2]) ?? "");
    if (!removed.ok) return json(res, removed.code === "not-found" ? 404 : 400, removed);
    return json(res, 200, removed);
  }
  if (parts[0] === "api" && parts[1] === "memory" && parts.length === 3) {
    const name = decodeSegment(parts[2]);
    if (name === null) return json(res, 400, { error: "A memory name is required." });
    const scope = url.searchParams.get("scope");
    if (scope !== null && scope !== "project" && scope !== "global") {
      return json(res, 400, { error: "The memory scope must be project or global." });
    }
    let store: MemoryStore;
    if (scope === "global") {
      store = hub.globalMemory();
    } else {
      const folder = memoryFolder(hub, url.searchParams.get("cwd"));
      if ("error" in folder) return json(res, 400, { error: folder.error });
      store = hub.memory(folder.cwd);
    }
    try {
      if (loadSettings(hub.store.home).working_ledger === true) {
        // In ledger mode a delete closes the active entry instead of erasing anything.
        const body = await bodyOf(req).catch(() => ({} as Record<string, unknown>));
        const reason = typeof body.reason === "string" && body.reason.trim()
          ? body.reason
          : (url.searchParams.get("reason") ?? "").trim() || "closed by user (ledger keeps history)";
        const wantedStatus = String(body.status ?? url.searchParams.get("status") ?? "completed");
        const status: LedgerStatus = wantedStatus === "superseded" ? "superseded" : "completed";
        const ledger = scope === "global" ? hub.globalMemoryLedger() : hub.memoryLedger(store.cwd);
        const rows = ledger.transitionActiveByName(name, status, reason, {
          ...(typeof body.operationId === "string" && body.operationId.trim() ? { operationId: body.operationId } : {}),
        });
        if (rows.length === 0) return json(res, 404, { error: "No such memory entry." });
        return json(res, 200, { ok: true, closed: rows.length, rows });
      }
      const removed = store.remove(name);
      return removed ? json(res, 200, { ok: true }) : json(res, 404, { error: "No such memory entry." });
    } catch (err) {
      return json(res, err instanceof MemoryError || err instanceof LedgerError ? err.status : 500, { error: errorText(err) });
    }
  }
  if (parts[0] === "api" && parts[1] === "schedules" && parts.length === 3) {
    const id = decodeSegment(parts[2]);
    if (id === null) return json(res, 400, { error: "A schedule id is required." });
    try {
      const removed = hub.scheduler.remove(id);
      return removed ? json(res, 200, { ok: true }) : json(res, 404, { error: "No such schedule." });
    } catch (err) {
      return json(res, err instanceof ScheduleError ? err.status : 400, { error: errorText(err) });
    }
  }
  if (parts[0] === "api" && parts[1] === "automations" && parts.length === 3) {
    const id = decodeSegment(parts[2]);
    if (id === null) return json(res, 400, { error: "An automation id is required." });
    try {
      const removed = hub.automations.remove(id);
      return removed ? json(res, 200, { ok: true }) : json(res, 404, { error: "No such automation." });
    } catch (err) {
      return json(res, err instanceof AutomationError ? err.status : 400, { error: errorText(err) });
    }
  }
  if (parts[0] === "api" && parts[1] === "providers" && parts.length === 3) {
    return providersDelete(res, hub, parts[2], url.searchParams);
  }
  if (parts[0] === "api" && parts[1] === "providers" && parts.length === 4 && parts[3] === "key") {
    return providersDeleteKey(res, hub, parts[2]);
  }
  const attachments = parts[0] === "api" && parts[1] === "sessions" && parts[3] === "attachments" && parts.length === 4;
  if (!attachments) return json(res, 404, { error: "Not found." });
  const data = await bodyOf(req);
  const c = hub.controller(parts[2]);
  if (!c) return json(res, 404, { error: "No such session." });
  const id = typeof data.id === "string" ? data.id : "";
  if (!id) return json(res, 400, { error: "Choose an attachment to remove." });
  return json(res, 200, { ok: c.removeAttachment(id) });
}

/* -------------------------------------------------------------------------- */
/* providers                                                                   */
/* -------------------------------------------------------------------------- */

/** Fields that would smuggle a secret into a profile payload. */
const PROVIDER_SECRET_FIELDS = ["key", "apiKey", "api_key", "secret", "accessToken", "refreshToken", "idToken"] as const;

/**
 * Apply a model pick to the record of a conversation whose own provider no longer exists, so that
 * the conversation can be opened again. A pick that names no provider, or one that does not exist
 * or is disabled, changes nothing: the refusal stands and the route answers 409.
 */
function repinDeletedProvider(hub: WebHub, id: string, value: unknown): void {
  const record = hub.store.get(id);
  if (!record) return;
  const pinned = pinnedChoice(record);
  if (!pinned?.providerId || getProvider(hub.store.home, pinned.providerId)) return;
  if (typeof value !== "object" || value === null) return;
  const pick = value as Record<string, unknown>;
  if (typeof pick.providerId !== "string" || !pick.providerId.trim()) return;
  if (typeof pick.model !== "string" || !pick.model.trim() || pick.model.length > 200) return;
  const providerId = pick.providerId.trim();
  const profile = getProvider(hub.store.home, providerId);
  if (!profile || profile.enabled === false) return;
  hub.store.patch(id, { model: pick.model.trim(), provider_id: providerId });
}

/* -------------------------------------------------------------------------- */
/* tools, MCP server writes, hooks and plugins                                 */
/* -------------------------------------------------------------------------- */

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function httpError(status: 400 | 404 | 409 | 413 | 500, message: string): Error {
  return Object.assign(new Error(message), { status });
}

/** Validates the extra writable directories a session may add: absolute, existing, separate folders. */
function normalizeExtraDirs(home: string, raw: unknown): { ok: true; dirs: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: "dirs must be an array of directory paths." };
  if (raw.length > 16) return { ok: false, error: "A session may add at most 16 directories." };
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    const check = checkWorkdirPath(value);
    if (!check.ok) return { ok: false, error: check.error };
    let isFolder = false;
    try {
      isFolder = fs.statSync(check.cwd).isDirectory();
    } catch {
      isFolder = false;
    }
    if (!isFolder) return { ok: false, error: `Not a readable directory: ${check.cwd.slice(0, 200)}` };
    if (workdirOverlapsHome(home, check.cwd)) {
      return { ok: false, error: overlapMessage(home, check.cwd) };
    }
    let canonical = check.cwd;
    try { canonical = canonicalPath(check.cwd); } catch { canonical = check.cwd; }
    const key = process.platform === "win32" ? canonical.toLowerCase() : canonical;
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(canonical);
  }
  return { ok: true, dirs };
}

/** One server as the files configure it, for a row the running registry does not have yet. */
function configuredServerRow(config: ReturnType<typeof readMcpConfig>[number], state: string): Record<string, unknown> {
  const sourceKind = config.sourceKind ?? (config.scope === "project" ? "project" : "user");
  return {
    name: config.name,
    type: config.type,
    scope: config.scope,
    sourceKind,
    enabled: config.enabled,
    state,
    tools: 0,
    toolDetails: [],
    config: maskedServerConfig(config),
    ...(config.blocked !== undefined
      ? { blocked: config.blocked }
      : !config.enabled
        ? { blocked: DISABLED_SERVER_REASON }
        : {}),
  };
}

/** Per-server tool list for the settings page, restricted to the fields the row shape carries. */
function serverToolDetails(
  details: Array<{ name: string; qualified: string; description: string }> | undefined,
): Array<{ name: string; qualified: string; description: string }> {
  return (details ?? []).map((tool) => ({
    name: tool.name,
    qualified: tool.qualified,
    description: tool.description,
  }));
}

/** The one shape both the MCP read route and the manual reload answer with. */
function mcpPayload(hub: WebHub, c: SessionController): Record<string, unknown> {
  const off = new Set(disabledTools(hub.store.home));
  const builtin = builtinToolSummaries().map((tool) => ({ ...tool, disabled: off.has(tool.name), policy: toolPolicyApplicable(tool.name) }));
  if (hub.mcpError) {
    // A read that failed is not "none configured", and the old list must not sit beside the
    // reason: all three lists are empty and `error` says why.
    return { servers: [], tools: [], builtin: [], error: hub.mcpError };
  }
  // The rows come from the files, so a server that was just written shows at once. What a row
  // shows of its configuration is always what the file holds now — the registry was started from
  // an older copy of it, and a save answers before the restart that would catch up. The running
  // registry only says what each server is doing; while a restart is on its way every row that
  // would start says it is starting.
  let configured: ReturnType<typeof readMcpConfig>;
  try {
    // Connector-managed servers (catalog connectors and custom connectors) belong to the
    // connectors page; the MCP manager shows only user, plugin and project entries.
    configured = readMcpConfig(pluginOptions(hub)).filter((config) => config.managedConnectorId === undefined);
  } catch (err) {
    return { servers: [], tools: [], builtin: [], error: errorText(err) };
  }
  const live = new Map(c.mcpStatus().map((row) => [row.name, row]));
  return {
    servers: configured.map((config) => {
      const row = configuredServerRow(config, hub.mcpStarting ? "starting" : "stopped");
      const running = live.get(config.name);
      if (!running || hub.mcpStarting) return row;
      return {
        ...row,
        state: running.state,
        tools: running.tools,
        toolDetails: serverToolDetails(running.toolDetails),
        ...(running.sourceKind !== undefined ? { sourceKind: running.sourceKind } : {}),
        ...(running.error !== undefined ? { error: running.error } : {}),
      };
    }),
    tools: (hub.mcp?.tools ?? []).map((tool) => ({
      ...tool,
      ...(off.has(tool.qualified) ? { disabled: true } : {}),
    })),
    builtin,
  };
}

/**
 * The same lists for a settings page with no conversation open. Each server is listed as the files
 * configure it, with no tools, because no conversation is there to be offered any; the built-in
 * tools are the same ones a conversation would be offered. Adding, editing and removing a server
 * works here exactly as it does with a conversation: those routes never needed one — and, as with
 * a conversation, they restart the hub's servers behind the answer, so a row can say it is starting.
 */
function mcpPayloadWithoutSession(hub: WebHub): Record<string, unknown> {
  const off = new Set(disabledTools(hub.store.home));
  const builtin = builtinToolSummaries().map((tool) => ({ ...tool, disabled: off.has(tool.name), policy: toolPolicyApplicable(tool.name) }));
  let servers: ReturnType<typeof readMcpConfig>;
  try {
    servers = readMcpConfig(pluginOptions(hub)).filter((config) => config.managedConnectorId === undefined);
  } catch (err) {
    // A configuration that cannot be read is not "none configured": the lists are empty and the
    // reason says why, as they are when a conversation's read fails.
    return { servers: [], tools: [], builtin: [], error: errorText(err) };
  }
  // The hub's own registry runs whether or not a conversation is open, so a row says what its
  // server is really doing. Listing every server as "stopped" here read as a server that had
  // failed to start, and hid the reason when it had.
  let live = new Map<string, {
    state: string;
    tools: number;
    error?: string;
    sourceKind?: "user" | "project" | "plugin" | "connector";
    toolDetails?: Array<{ name: string; qualified: string; description: string }>;
  }>();
  try {
    live = new Map((hub.mcp?.registry.status() ?? []).map((row) => [row.name, row]));
  } catch {
    // A registry that cannot be asked is not a reason to fail the read: the rows still list what
    // the files configure.
  }
  return {
    servers: servers.map((server) => {
      const row = configuredServerRow(server, hub.mcpStarting ? "starting" : "stopped");
      const running = live.get(server.name);
      if (!running || hub.mcpStarting) return row;
      return {
        ...row,
        state: running.state,
        tools: running.tools,
        toolDetails: serverToolDetails(running.toolDetails),
        ...(running.sourceKind !== undefined ? { sourceKind: running.sourceKind } : {}),
        ...(running.error !== undefined ? { error: running.error } : {}),
      };
    }),
    tools: (hub.mcp?.tools ?? []).map((tool) => ({
      ...tool,
      ...(off.has(tool.qualified) ? { disabled: true } : {}),
    })),
    builtin,
  };
}

const MCP_SERVER_NAME_MAX = 200;

/** A server name must also be addressable as one URL path segment. */
function mcpServerName(value: unknown): string {
  if (
    typeof value !== "string" || value.trim() === "" || value.length > MCP_SERVER_NAME_MAX ||
    value === "." || value === ".." || /[\/\\\u0000-\u001f]/.test(value)
  ) {
    throw httpError(
      400,
      "name must be a non-empty string of at most 200 characters, not \".\" or \"..\", and without \"/\" or \"\\\".",
    );
  }
  return value;
}

function projectServerNames(hub: WebHub): Set<string> {
  try {
    const root = readMcpConfigFile(path.join(hub.cwd, ".nexon", "mcp.json"), hub.cwd);
    const servers = root?.mcpServers;
    return plainObject(servers) ? new Set(Object.keys(servers)) : new Set();
  } catch {
    // A project file that does not parse cannot name a server; the loader reports it separately.
    return new Set();
  }
}

function pluginOptions(hub: WebHub): PluginOptions & { cwd: string; home: string; trusted: boolean } {
  const home = hub.store.home;
  const cwd = path.resolve(hub.cwd);
  return {
    cwd,
    home,
    trusted: isTrusted(cwd, home),
    ...(hub.pluginClone !== undefined ? { clone: hub.pluginClone } : {}),
    ...(hub.pluginRevision !== undefined ? { revision: hub.pluginRevision } : {}),
    ...(hub.pluginDownload !== undefined ? { download: hub.pluginDownload } : {}),
    ...(hub.pluginExtract !== undefined ? { extract: hub.pluginExtract } : {}),
  };
}

/** The plugin whose manifest names this server, if any: such a name is read-only here. */
function pluginServerOwner(hub: WebHub, name: string): string | null {
  try {
    for (const plugin of listPlugins(pluginOptions(hub))) {
      // Only a plugin that is switched on, loads at all, and actually asked for the MCP surface
      // owns its names. A plugin that declared other capabilities carries a server config it is
      // not allowed to run, and that name stays editable as a user server.
      if (!plugin.enabled || plugin.blocked !== undefined) continue;
      if (!declaredCapabilities(plugin.manifest).includes("mcp")) continue;
      if (plugin.manifest.mcpServers && Object.hasOwn(plugin.manifest.mcpServers, name)) {
        return plugin.name;
      }
    }
  } catch {
    // A broken plugin store is reported by the extensions page; a write behaves as no plugin.
  }
  return null;
}

/** True when `target` is `root` itself or lies below it (both already resolved). */
function inside(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Installed plugins as the extensions page lists them, with what each one actually loads here. */
function pluginRows(hub: WebHub): Array<Record<string, unknown>> {
  const opts = pluginOptions(hub);
  const plugins = listPlugins(opts);
  let loaded: ReturnType<typeof readMcpConfig> = [];
  try {
    loaded = readMcpConfig(opts);
  } catch {
    // MCP config that cannot be read loads nothing; the extensions page still lists the plugins.
    loaded = [];
  }
  const skills = listSkills(opts);
  const commands = listCommands(opts);
  // Only the user's own plugins offer sub-agents to a session, so only theirs are counted here;
  // the names already taken are the same ones `listSubagents` starts from.
  const agentSlots = agentFileSlots(plugins.filter((plugin) => plugin.scope === "user"), takenSubagentNames(opts.home));

  return plugins.map((plugin) => {
    const contributions = pluginContributions([plugin]);
    const manifestSource = path.join(plugin.dir, "plugin.json");
    const mcpServers = loaded
      .filter((server) => server.source === manifestSource && server.blocked === undefined)
      .map((server) => server.name);
    const skillNames = skills
      .filter((skill) => skill.error === undefined && contributions.skillRoots.some((root) => inside(root, skill.dir)))
      .map((skill) => skill.name);
    const commandNames = commands
      .filter((command) => command.path !== "" && contributions.commandRoots.some((root) => inside(root, command.path)))
      .map((command) => command.name);
    const agentNames = agentSlots.flatMap((slot) => (slot.plugin === plugin.name && slot.profile !== null ? [slot.profile.name] : []));
    // An agent file that could not be used is said here rather than left out quietly: the count
    // alone would not show that the plugin brought more than it offers.
    const agentProblems = agentSlots.flatMap((slot) => (slot.plugin === plugin.name && slot.problem !== null ? [`${slot.file}: ${slot.problem}`] : []));
    const hooks: string[] = [];
    for (const file of contributions.hookFiles) {
      try {
        readHookSpecs(file, "user");
        hooks.push(path.relative(plugin.dir, file).split(path.sep).join("/"));
      } catch {
        // A file that does not parse contributes no hook; `listHooks` shows the reason.
      }
    }
    return {
      name: plugin.name,
      version: plugin.version,
      ...(plugin.description !== undefined ? { description: plugin.description } : {}),
      ...(plugin.manifest.interface !== undefined ? { interface: plugin.manifest.interface } : {}),
      // The surfaces the plugin asked for; absent in its manifest means the host offered all of
      // them, which is what the page shows rather than an empty list.
      capabilities: declaredCapabilities(plugin.manifest),
      enabled: plugin.enabled,
      scope: plugin.scope,
      source: plugin.source,
      ...(plugin.blocked !== undefined ? { blocked: plugin.blocked } : {}),
      contributes: { mcpServers, skills: skillNames, commands: commandNames, hooks, agents: agentNames },
      ...(agentProblems.length > 0 ? { problems: agentProblems } : {}),
    };
  });
}

/** A handler's own refusals keep their status; anything from the file read/write is a 400. */
function writeFailure(err: unknown): Error {
  const status = (err as { status?: unknown }).status;
  return typeof status === "number" ? (err as Error) : httpError(400, errorText(err));
}

/** Managed connectors own `connector:<id>` names and their `connector_` sanitized form. */
function isManagedConnectorName(name: string): boolean {
  return isReservedConnectorName(name);
}

async function addMcpServer(hub: WebHub, data: Record<string, unknown>): Promise<{ name: string }> {
  const name = mcpServerName(data.name);
  if (isManagedConnectorName(name)) {
    throw httpError(409, `${name}: managed connectors are configured on the Connectors page, not in mcp.json.`);
  }
  if (!plainObject(data.config)) throw httpError(400, "config must be a JSON object.");
  const home = hub.store.home;
  const file = userMcpFile(home);
  let config;
  try {
    // Validate before touching the file: the parser names the offending field and never echoes an
    // `env` / `headers` value.
    config = parseServerConfig(file, name, data.config, "user");
  } catch (err) {
    throw httpError(400, errorText(err));
  }
  try {
    updateUserMcpConfig(home, (servers) => {
      if (Object.hasOwn(servers, name)) {
        throw httpError(409, `${name}: a user-level MCP server with this name already exists.`);
      }
      if (projectServerNames(hub).has(name)) {
        throw httpError(409, `${name}: a project-level server of this folder provides this name; it is read-only here.`);
      }
      const owner = pluginServerOwner(hub, name);
      if (owner !== null) {
        throw httpError(409, `${name}: the plugin "${owner}" provides this name; it is read-only here.`);
      }
      servers[name] = serverConfigEntry(config);
    });
  } catch (err) {
    throw writeFailure(err);
  }
  // The file is written; the servers start behind the answer. The page shows the new row at once,
  // as starting, and reads again when it has come up.
  hub.startMcpInBackground();
  return { name };
}

async function updateMcpServer(
  hub: WebHub,
  rawName: string,
  data: Record<string, unknown>,
): Promise<{ name: string }> {
  const decoded = decodeSegment(rawName);
  if (decoded === null) throw httpError(400, "The server name is not a valid path segment.");
  const name = mcpServerName(decoded);
  if (isManagedConnectorName(name)) {
    throw httpError(409, `${name}: managed connectors are configured on the Connectors page, not in mcp.json.`);
  }
  if (data.config !== undefined && !plainObject(data.config)) throw httpError(400, "config must be a JSON object.");
  if (data.enabled !== undefined && typeof data.enabled !== "boolean") {
    throw httpError(400, "enabled must be a boolean.");
  }
  const topEnabled = data.enabled as boolean | undefined;
  const incoming = data.config as Record<string, unknown> | undefined;
  const home = hub.store.home;
  const file = userMcpFile(home);

  try {
    updateUserMcpConfig(home, (servers) => {
      if (!Object.hasOwn(servers, name)) {
        if (projectServerNames(hub).has(name)) {
          throw httpError(409, `${name}: a project-level server of this folder provides this name; it is read-only here.`);
        }
        const owner = pluginServerOwner(hub, name);
        if (owner !== null) {
          throw httpError(409, `${name}: the plugin "${owner}" provides this name; it is read-only here.`);
        }
        throw httpError(404, `${name}: no such user-level MCP server.`);
      }
      const storedRaw = servers[name];
      if (!plainObject(storedRaw)) {
        throw httpError(400, `${name}: the stored configuration is not an object.`);
      }
      const stored = parseServerConfig(file, name, storedRaw, "user");
      if (incoming === undefined) {
        // A switch is not a config edit: keep every stored key, including ones the form omits.
        const enabled = topEnabled === undefined ? stored.enabled : topEnabled;
        servers[name] = { ...storedRaw, enabled };
        return;
      }
      const merged = mergeServerConfig(stored, incoming);
      const parsed = parseServerConfig(file, name, merged, "user");
      // The top-level switch wins; a config without `enabled` keeps what was stored, and the
      // other keys were merged by `mergeServerConfig`.
      const enabled = topEnabled !== undefined
        ? topEnabled
        : Object.hasOwn(merged, "enabled")
          ? parsed.enabled
          : stored.enabled;
      parsed.enabled = enabled;
      servers[name] = serverConfigEntry(parsed);
    });
  } catch (err) {
    throw writeFailure(err);
  }
  hub.startMcpInBackground();
  return { name };
}

async function deleteMcpServer(hub: WebHub, rawName: string): Promise<{ ok: true }> {
  const decoded = decodeSegment(rawName);
  if (decoded === null) throw httpError(400, "The server name is not a valid path segment.");
  const name = mcpServerName(decoded);
  if (isManagedConnectorName(name)) {
    throw httpError(409, `${name}: managed connectors are configured on the Connectors page, not in mcp.json.`);
  }
  const home = hub.store.home;
  try {
    updateUserMcpConfig(home, (servers) => {
      if (!Object.hasOwn(servers, name)) {
        if (projectServerNames(hub).has(name)) {
          throw httpError(409, `${name}: a project-level server of this folder provides this name; it is read-only here.`);
        }
        const owner = pluginServerOwner(hub, name);
        if (owner !== null) {
          throw httpError(409, `${name}: the plugin "${owner}" provides this name; it is read-only here.`);
        }
        throw httpError(404, `${name}: no such user-level MCP server.`);
      }
      delete servers[name];
    });
  } catch (err) {
    throw writeFailure(err);
  }
  // The server that was removed stops now, not when a restart queued behind a slow one gets to it:
  // until then its tools would still be offered to the open conversations.
  await hub.stopMcp();
  hub.startMcpInBackground();
  return { ok: true };
}

const MAX_DISABLED_TOOLS = 500;
const MAX_DISABLED_TOOL_CHARS = 200;

/** The `disabled_tools` setting: null clears it; each name is bounded like any other id. */
function validateDisabledTools(value: unknown): string[] | null {
  if (value === null) return null;
  if (!Array.isArray(value)) throw httpError(400, "disabled_tools must be an array of tool names.");
  if (value.length > MAX_DISABLED_TOOLS) {
    throw httpError(400, `At most ${MAX_DISABLED_TOOLS} tools can be disabled.`);
  }
  return value.map((entry) => {
    if (typeof entry !== "string") throw httpError(400, "Each disabled tool name must be a string.");
    if (entry.length > MAX_DISABLED_TOOL_CHARS) {
      throw httpError(400, `A disabled tool name must be at most ${MAX_DISABLED_TOOL_CHARS} characters.`);
    }
    return entry;
  });
}

const MAX_ENABLED_SKILLS = 500;
const MAX_ENABLED_SKILL_CHARS = 200;

/**
 * The `enabled_skills` setting. An array is required: `[]` turns every opt-in skill off, while a
 * missing value is refused so a wrong-shaped request cannot quietly clear the switches. Names are
 * trimmed and de-duplicated. A name that belongs to an `always` skill is refused because listing
 * it in this setting would change nothing, and the page would show a switch that cannot be off.
 * A name that is not installed (yet) is kept, the same rule `Settings.enabled_skills` documents.
 */
function validateEnabledSkills(
  value: unknown,
  opts: { cwd: string; home: string; trusted: boolean },
): string[] {
  if (!Array.isArray(value)) {
    throw httpError(400, "enabled_skills must be an array of skill names; send [] to enable none.");
  }
  if (value.length > MAX_ENABLED_SKILLS) {
    throw httpError(400, `At most ${MAX_ENABLED_SKILLS} skills can be enabled.`);
  }
  const always = new Set(
    listSkills({ ...opts, includeBuiltin: true }).filter((skill) => skill.tier === "always").map((skill) => skill.name),
  );
  const names: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") throw httpError(400, "Each enabled skill name must be a string.");
    const name = entry.trim();
    if (name === "") throw httpError(400, "An enabled skill name cannot be empty.");
    if (name.length > MAX_ENABLED_SKILL_CHARS) {
      throw httpError(400, `An enabled skill name must be at most ${MAX_ENABLED_SKILL_CHARS} characters.`);
    }
    if (always.has(name)) {
      throw httpError(400, `"${name}" is always listed; only default_false skills can be enabled.`);
    }
    if (seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

function putUserHooks(hub: WebHub, data: Record<string, unknown>): { hooks: unknown[] } {
  let rows;
  try {
    rows = validateHookRows(data.hooks);
  } catch (err) {
    throw httpError(400, errorText(err));
  }
  try {
    writeUserHookRows(rows, { home: hub.store.home });
  } catch (err) {
    throw writeFailure(err);
  }
  return { hooks: rows };
}

interface MarketplaceRow extends Omit<MarketplaceEntry, "source"> {
  name: string;
  description: string;
  /** Which public list the entry came from; the card's word for it, never an address. */
  origin: "pick" | "catalogue";
  installed: { version: string; enabled: boolean } | null;
  update: { state: "available" | "current"; checkedAt: number } | null;
}

/**
 * A locale is echoed into catalogue text only, and only one of the page's own languages: any
 * other text, whatever it spells, reads the catalogue in English.
 */
function normalizeLocale(value: unknown): string {
  return typeof value === "string" && PAGE_LANGUAGES.has(value) ? value : "en";
}

/** The static list plus the public catalogue, with what is installed here and the last check. */
async function marketplacePayload(
  hub: WebHub,
  opts?: { locale?: string; refresh?: boolean },
): Promise<{ catalogue: { fetchedAt: number | null; failure: string | null }; entries: MarketplaceRow[] }> {
  const catalogue = await loadCatalogue(hub.store.home, {
    ...(opts?.refresh === true ? { refresh: true } : { staleWhileRevalidate: true }),
    ...(hub.catalogueFetch !== undefined ? { fetch: hub.catalogueFetch } : {}),
  });
  return marketplacePayloadFrom(hub, catalogue, normalizeLocale(opts?.locale));
}

function preferHostedZip(
  entry: MarketplaceEntry,
  catalogueById: Map<string, MarketplaceEntry>,
): MarketplaceEntry {
  if (entry.source.kind !== "git") return entry;
  const hosted = catalogueById.get(entry.id);
  if (!hosted || hosted.source.kind !== "zip") return entry;
  if (!hosted.source.url.startsWith(`https://${PUBLIC_CATALOGUE_HOST}/`)) return entry;
  return { ...entry, source: hosted.source };
}

function marketplaceEntriesFor(
  hub: WebHub,
  catalogue: CatalogueLoad,
): { entries: MarketplaceEntry[]; pickIds: Set<string> } {
  const picks = hub.marketplaceCurated === undefined ? CURATED_PLUGINS : (hub.marketplaceCurated ?? []);
  const pickIds = new Set(picks.map((item) => item.id));
  const catalogueById = new Map(catalogue.entries.map((item) => [item.id, item]));
  const entries = allMarketplaceEntries(catalogue.entries, hub.marketplaceCurated)
    .map((item) => preferHostedZip(item, catalogueById));
  return { entries, pickIds };
}

function marketplacePayloadFrom(
  hub: WebHub,
  catalogue: CatalogueLoad,
  locale: string,
): { catalogue: { fetchedAt: number | null; failure: string | null }; entries: MarketplaceRow[] } {
  const plugins = listPlugins(pluginOptions(hub)).filter((plugin) => plugin.scope === "user");
  const installedByKey = new Map(
    plugins.map((plugin) => [`${plugin.name}\u0000${recordedSourceKey(plugin.source)}`, plugin]),
  );
  const installedPackages = new Map(plugins.filter((plugin) => isPackageInstall(plugin.upstream)).map((plugin) => [plugin.name, plugin]));
  const { entries: resolved, pickIds } = marketplaceEntriesFor(hub, catalogue);
  const entries = resolved.map((item): MarketplaceRow => {
    const address = item.source.kind === "git" ? item.source.repo : item.source.url;
    const installed = installedByKey.get(`${item.id}\u0000${recordedSourceKey(address)}`)
      ?? (item.source.kind === "zip" ? installedPackages.get(item.id) : undefined);
    const localized = localize(item, locale);
    const { source: _source, ...visible } = item;
    return {
      ...visible,
      ...(typeof item.icon === "string" && item.icon !== ""
        ? { icon: `/api/plugins/marketplace/icon?id=${encodeURIComponent(item.id)}` }
        : {}),
      name: localized.name,
      description: localized.description,
      // Keep curated picks tagged as picks even when downloaded from the fast CNB zip mirror.
      origin: pickIds.has(item.id) || item.source.kind === "git" ? ("pick" as const) : ("catalogue" as const),
      installed: installed ? { version: installed.version, enabled: installed.enabled } : null,
      update: installed?.update ?? null,
      ...(installed?.manifest.interface !== undefined ? { interface: installed.manifest.interface } : {}),
    };
  });
  return {
    catalogue: { fetchedAt: catalogue.fetchedAt, failure: catalogue.failure },
    entries,
  };
}

const MARKETPLACE_ICON_HOSTS = new Set([PUBLIC_CATALOGUE_HOST, "github.com", "avatars.githubusercontent.com"]);
const MARKETPLACE_ICON_CACHE = new Map<string, { body: Buffer; contentType: string; at: number }>();
const MARKETPLACE_ICON_TTL_MS = 12 * 60 * 60 * 1000;
const MARKETPLACE_ICON_MAX_BYTES = 1024 * 1024;
const MARKETPLACE_ICON_MAX_ENTRIES = 64;

function sniffImageContentType(buf: Buffer, url: string): string | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (buf.length >= 6 && buf.subarray(0, 6).toString("ascii").startsWith("GIF8")) {
    return "image/gif";
  }
  if (
    buf.length >= 12
    && buf.subarray(0, 4).toString("ascii") === "RIFF"
    && buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  const lower = url.split("?")[0].toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  return null;
}

/**
 * Proxies marketplace plugin icons from allowed HTTPS hosts so hosts that send
 * `Cross-Origin-Resource-Policy: same-origin` (such as CNB raw) or omit `Content-Type`
 * still render cleanly inside the local desktop window.
 */
async function serveMarketplaceIcon(res: http.ServerResponse, hub: WebHub, id: string): Promise<void> {
  if (!id) return text(res, 400, "Missing plugin id.");
  const entry = await marketplaceLookup(hub, id);
  if (!entry?.icon) return text(res, 404, "No icon for this plugin.");
  let target: URL;
  try {
    target = new URL(entry.icon);
  } catch {
    return text(res, 404, "Invalid icon URL.");
  }
  if (target.protocol !== "https:" || !MARKETPLACE_ICON_HOSTS.has(target.host)) {
    return text(res, 403, "Icon host is not allowed.");
  }
  const cached = MARKETPLACE_ICON_CACHE.get(target.href);
  if (cached && Date.now() - cached.at < MARKETPLACE_ICON_TTL_MS) {
    res.writeHead(200, {
      "Content-Type": cached.contentType,
      "Content-Length": cached.body.length,
      "Cache-Control": "public, max-age=86400",
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(cached.body);
    return;
  }
  try {
    const upstream = await fetch(target.href, { signal: AbortSignal.timeout(8_000) });
    if (!upstream.ok) return text(res, 502, "Failed to fetch icon.");
    const body = Buffer.from(await upstream.arrayBuffer());
    if (body.length === 0 || body.length > MARKETPLACE_ICON_MAX_BYTES) {
      return text(res, 502, "Icon size out of bounds.");
    }
    const contentType = sniffImageContentType(body, target.pathname);
    if (!contentType) return text(res, 502, "Unsupported icon format.");
    if (MARKETPLACE_ICON_CACHE.size >= MARKETPLACE_ICON_MAX_ENTRIES) {
      const oldest = MARKETPLACE_ICON_CACHE.keys().next().value;
      if (oldest !== undefined) MARKETPLACE_ICON_CACHE.delete(oldest);
    }
    MARKETPLACE_ICON_CACHE.set(target.href, { body, contentType, at: Date.now() });
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": body.length,
      "Cache-Control": "public, max-age=86400",
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(body);
  } catch {
    return text(res, 502, "Icon fetch failed.");
  }
}

/** The catalogue load a preview / install uses: the cache when it is fresh, a fetch otherwise. */
async function marketplaceLookup(hub: WebHub, id: string): Promise<MarketplaceEntry | null> {
  const catalogue = await loadCatalogue(hub.store.home, {
    ...(hub.catalogueFetch !== undefined ? { fetch: hub.catalogueFetch } : {}),
  });
  return marketplaceEntriesFor(hub, catalogue).entries.find((item) => item.id === id) ?? null;
}

/** A source and the fetch options it needs: a git folder, or a package and its checksum. */
function marketplaceSource(entry: MarketplaceEntry): {
  source: string;
  subdirectory?: string;
  archive?: { url: string; sha256: string; path: string };
} {
  if (entry.source.kind === "git") {
    // An empty path is the repository's root, where the whole tree is the plugin.
    return entry.source.path === ""
      ? { source: entry.source.repo }
      : { source: entry.source.repo, subdirectory: entry.source.path };
  }
  return {
    source: entry.source.url,
    archive: { url: entry.source.url, sha256: entry.source.sha256, path: entry.source.path },
  };
}

/**
 * The options every read of an entry's source goes through: a git folder, or a package and its
 * checksum, and the rule the source has to pass (`judgeEntrySource`).
 */
function marketplaceFetchOptions(
  entry: MarketplaceEntry,
  source: ReturnType<typeof marketplaceSource>,
  opts: ReturnType<typeof pluginOptions>,
  digest?: string,
): PluginOptions {
  return {
    ...opts,
    ...(source.subdirectory !== undefined ? { subdirectory: source.subdirectory } : {}),
    ...(source.archive !== undefined ? { archive: source.archive } : {}),
    ...(digest !== undefined ? { expectDigest: digest } : {}),
    // Agent files are counted the way a preview counts them, for every read of the source.
    agents: pluginAgentsHook(opts.home),
    judge: judgeEntrySource(entry),
  };
}

/** What a source shows a plugin offers, by the surface each part belongs to. */
/** What a source shows a plugin offers, by the surface each part belongs to. */
const OFFERED_PARTS: readonly (readonly [part: keyof PluginContributes, surface: Surface])[] = [
  ["mcpServers", "mcp"],
  ["skills", "skills"],
  ["commands", "commands"],
  ["hooks", "hooks"],
  ["agents", "agents"],
];

/** The surfaces a pick's source offers that its entry does not list. */
function surfacesBeyondTheEntry(
  entry: MarketplaceEntry,
  source: { manifest: PluginManifest; contributes: PluginContributes },
): Surface[] {
  const listed = new Set(entry.surfaces);
  const beyond = new Set<Surface>();
  for (const [part, surface] of OFFERED_PARTS) {
    if ((source.contributes[part]?.length ?? 0) > 0 && !listed.has(surface)) beyond.add(surface);
  }
  for (const name of source.manifest.capabilities ?? []) {
    if (!listed.has(name as Surface)) beyond.add(name as Surface);
  }
  return [...beyond];
}

/**
 * The rule a marketplace entry's source has to pass, whoever reads it: the preview the person
 * decides on, and the install or update that follows it. One rule for all three is what keeps a
 * call that names a digest of its own from skipping it.
 */
function judgeEntrySource(entry: MarketplaceEntry): PluginOptions["judge"] {
  return ({ manifest, contributes }) => {
    // The entry is installed, switched on and updated under its own name. A source that names
    // itself differently would be installed beside the entry, which would then still show "not
    // installed" for as long as the two disagree.
    if (manifest.name !== entry.id) {
      throw httpError(400, `${entry.id}: its source now names itself "${manifest.name}"; it cannot be installed under this entry.`);
    }
    // A pick is listed as offering certain parts and nothing else, and its repository was read
    // before it was listed; the repository can change afterwards. A source that now brings a
    // server or a hook is not the plugin the card described, so it is refused rather than
    // installed under the entry.
    if (entry.source.kind === "git") {
      const beyond = surfacesBeyondTheEntry(entry, { manifest, contributes });
      if (beyond.length > 0) {
        throw httpError(
          400,
          `${entry.id}: its source now offers ${beyond.join(", ")}, which this entry does not list; it cannot be installed under this entry.`,
        );
      }
    }
  };
}

async function marketplacePreviewRoute(
  hub: WebHub,
  data: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  // An unknown id is answered before any fetch: the route never turns into a generic proxy.
  const entry = await marketplaceLookup(hub, typeof data.id === "string" ? data.id : "");
  if (entry === null) throw httpError(404, "No such marketplace plugin.");
  const opts = pluginOptions(hub);
  const source = marketplaceSource(entry);
  const preview = await previewPlugin(source.source, marketplaceFetchOptions(entry, source, opts));
  const existing = listPlugins(opts).find((plugin) => plugin.scope === "user" && plugin.name === entry.id);
  const delta = runtimePermissionDelta(existing?.manifest.runtime, preview.manifest.runtime);
  // A runtime declaration that is new — or whose entry changed — is a change the person must see
  // even when it asks for no new permissions: it means code will be launched on this machine.
  const previousRuntime = existing?.manifest.runtime;
  const nextRuntime = preview.manifest.runtime;
  const runtimeAdded = nextRuntime !== undefined && (
    previousRuntime === undefined
    || previousRuntime.entry !== nextRuntime.entry
    || previousRuntime.engine !== nextRuntime.engine
  );
  return {
    manifest: preview.manifest,
    files: preview.files,
    contributes: preview.contributes,
    agentProblems: preview.agentProblems,
    digest: preview.digest,
    ...(delta.length > 0 ? { runtimePermissionDelta: delta } : {}),
    ...(runtimeAdded ? { runtimeAdded: true } : {}),
    installed: false,
  };
}

async function marketplaceInstallRoute(
  hub: WebHub,
  data: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const entry = await marketplaceLookup(hub, typeof data.id === "string" ? data.id : "");
  if (entry === null) throw httpError(404, "No such marketplace plugin.");
  const digest = data.digest;
  if (typeof digest !== "string" || digest.trim() === "") {
    throw httpError(400, "digest must be a non-empty string.");
  }
  const opts = pluginOptions(hub);
  const source = marketplaceSource(entry);
  const existing = listPlugins(opts).find(
    (plugin) => plugin.scope === "user" && plugin.name === entry.id,
  );
  let name: string;
  let updated = false;
  if (existing === undefined) {
    // Switched on as it arrives: the person confirmed the preview that showed what it brings.
    ({ name } = await installPlugin(source.source, { ...marketplaceFetchOptions(entry, source, opts, digest), enabled: true }));
  } else {
    // A name can only be taken over by an update of the same marketplace source; another source
    // installed under that name belongs to it. The recorded form is what an install stores, so a
    // signed query string on the entry's address still names the same source. And the catalogue's
    // package of that name is the same plugin at every version's address.
    const sameSource = recordedSourceKey(existing.source) === recordedSourceKey(source.source)
      || (entry.source.kind === "zip" && isPackageInstall(existing.upstream));
    if (!sameSource) {
      throw httpError(
        409,
        `${entry.id}: this name is used by a plugin installed from another source; remove it first.`,
      );
    }
    ({ name } = await updatePlugin(entry.id, source.source, marketplaceFetchOptions(entry, source, opts, digest)));
    updated = true;
  }
  await hub.startMcp();
  hub.refreshExtensions();
  return { name, installed: true, updated };
}

interface PluginUpdateCheckPayload {
  ok: boolean;
  checkedAt: number;
  entries: { id: string; state: "available" | "current" }[];
  unreachable: string[];
}

/** The check's answer, narrowed to the marketplace's own entries, static and catalogue alike. */
function pluginUpdateCheckPayload(
  check: {
    checkedAt: number;
    unreachable: string[];
    plugins: { name: string; state: "available" | "current" }[];
  },
  entries: readonly MarketplaceEntry[],
): PluginUpdateCheckPayload {
  const byName = new Map(check.plugins.map((plugin) => [plugin.name, plugin.state]));
  const rows: PluginUpdateCheckPayload["entries"] = [];
  const seen = new Set<string>();
  for (const item of entries) {
    const state = byName.get(item.id);
    if (state === undefined || seen.has(item.id)) continue;
    seen.add(item.id);
    rows.push({ id: item.id, state });
  }
  return {
    // Every configured source being unreachable is reported as a page condition, not an error.
    ok: check.plugins.length > 0 || check.unreachable.length === 0,
    checkedAt: check.checkedAt,
    entries: rows,
    unreachable: check.unreachable,
  };
}

/** One check per hub at a time; a request that arrives during one waits for the same answer. */
async function pluginUpdatesCheck(hub: WebHub): Promise<PluginUpdateCheckPayload> {
  if (hub.pluginCheck !== null) return hub.pluginCheck;
  const run = (async (): Promise<PluginUpdateCheckPayload> => {
    // The catalogue is refreshed first so a package's new checksum is what the check compares
    // against. A catalogue failure is a page condition: the recorded checksums still answer.
    const catalogue = await loadCatalogue(hub.store.home, {
      refresh: true,
      ...(hub.catalogueFetch !== undefined ? { fetch: hub.catalogueFetch } : {}),
    });
    const check = await checkPluginUpdates(pluginOptions(hub), catalogueArchives(catalogue));
    return pluginUpdateCheckPayload(check, allMarketplaceEntries(catalogue.entries, hub.marketplaceCurated));
  })();
  hub.pluginCheck = run;
  const clear = () => {
    if (hub.pluginCheck === run) hub.pluginCheck = null;
  };
  void run.then(clear, clear);
  return run;
}

async function pluginToggle(hub: WebHub, rawName: string, enabled: boolean): Promise<{ ok: true }> {
  const name = decodeSegment(rawName);
  if (name === null) throw httpError(400, "The plugin name is not a valid path segment.");
  setPluginEnabled(name, enabled, pluginOptions(hub));
  await hub.startMcp();
  hub.refreshExtensions();
  return { ok: true };
}

async function pluginRemove(hub: WebHub, rawName: string): Promise<{ ok: true }> {
  const name = decodeSegment(rawName);
  if (name === null) throw httpError(400, "The plugin name is not a valid path segment.");
  removePlugin(name, pluginOptions(hub));
  await hub.startMcp();
  hub.refreshExtensions();
  return { ok: true };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A path segment as text, or null when its percent-encoding is malformed. */
function decodeSegment(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/**
 * The project folder a memory request names: `cwd` when given, the served
 * folder otherwise. It must be an existing absolute directory, but it is not a
 * traversal surface — entries still live under `<home>/memory/` and names keep
 * their own validation.
 */
function memoryFolder(hub: WebHub, raw: string | null | undefined): { cwd: string } | { error: string } {
  const value = typeof raw === "string" && raw.trim() ? raw.trim() : hub.cwd;
  if (!path.isAbsolute(value)) return { error: "The folder must be an absolute path." };
  const cwd = path.resolve(value);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(cwd);
  } catch {
    return { error: "That folder does not exist." };
  }
  if (!stat.isDirectory()) return { error: "That path is not a folder." };
  return { cwd };
}

/** The ledger store a memory request names: `scope=global` or the project folder. */
function memoryLedgerFor(
  hub: WebHub,
  scope: unknown,
  rawCwd: unknown,
): { store: MemoryLedgerStore } | { error: string; status: number } {
  if (scope !== undefined && scope !== "project" && scope !== "global") {
    return { error: "The memory scope must be project or global.", status: 400 };
  }
  if (scope === "global") return { store: hub.globalMemoryLedger() };
  const folder = memoryFolder(hub, typeof rawCwd === "string" ? rawCwd : null);
  if ("error" in folder) return { error: folder.error, status: 400 };
  return { store: hub.memoryLedger(folder.cwd) };
}

/** Refuse a code-index action for a folder that is out of scope, not trusted, or missing. */
function codeIndexTargetRefusal(hub: WebHub, cwd: string): string | null {
  if (!cwd) return "A project folder is required.";
  const refusal = scopeRefusal(cwd, hub.store.home);
  if (refusal) return `Code indexing is not available for this folder: ${refusal}.`;
  if (!isTrusted(cwd, hub.store.home)) return "This folder is not trusted yet; trust it before indexing.";
  return null;
}

/** What the settings page's code-index view needs: switch, capability, one folder's view, store. */
async function codeIndexPayload(hub: WebHub, cwd: string): Promise<Record<string, unknown>> {
  const home = hub.store.home;
  const settings = loadSettings(home);
  const enabled = settings.code_index_enabled === true;
  const manager = codeIndexManager(home);
  const capability = await manager.capability();
  const refusal = cwd ? scopeRefusal(cwd, home) : "No project folder is open.";
  const trusted = Boolean(cwd) && refusal === null && isTrusted(cwd, home);
  let view: Awaited<ReturnType<typeof manager.projectView>> | null = null;
  if (cwd && refusal === null) {
    view = enabled && trusted && capability.ok
      ? await manager.projectView(cwd)
      : {
          indexed: false,
          reason: !capability.ok ? capability.reason : !enabled ? "The code index is turned off." : !trusted ? "This folder is not trusted yet." : refusal ?? "",
          root: cwd,
          key: refusal === null ? projectKeyFor(cwd) : "",
          capability,
          status: null,
          active: false,
        };
  }
  const cfg = codeIndexSettings(settings);
  return {
    enabled,
    capability,
    settings: cfg,
    view,
    store: manager.listStore(),
    // The same plan the cleanup action will execute, so the preview count matches what is removed.
    sweepDue: manager.sweepPlan({ maxIdleDays: cfg.maxIdleDays, maxTotalMB: cfg.maxTotalMB }).map((entry) => entry.key),
  };
}

/** The light payload the composer's status chip polls: capability and the folder's view only. */
async function codeIndexLitePayload(hub: WebHub, cwd: string): Promise<Record<string, unknown>> {
  const home = hub.store.home;
  const settings = loadSettings(home);
  const enabled = settings.code_index_enabled === true;
  const manager = codeIndexManager(home);
  const capability = await manager.capability();
  const refusal = cwd ? scopeRefusal(cwd, home) : "No project folder is open.";
  const trusted = Boolean(cwd) && refusal === null && isTrusted(cwd, home);
  let view: Awaited<ReturnType<typeof manager.projectView>> | null = null;
  if (cwd && refusal === null) {
    view = enabled && trusted && capability.ok
      ? await manager.projectView(cwd)
      : {
          indexed: false,
          reason: !capability.ok ? capability.reason : !enabled ? "The code index is turned off." : !trusted ? "This folder is not trusted yet." : refusal ?? "",
          root: cwd,
          key: refusal === null ? projectKeyFor(cwd) : "",
          capability,
          status: null,
          active: false,
        };
  }
  return { enabled, capability, view };
}

async function providersGet(res: http.ServerResponse, hub: WebHub, parts: string[]): Promise<void> {
  const home = hub.store.home;
  const route = parts.join("/");
  if (route === "api/providers") return json(res, 200, providerList(home));
  if (route === "api/providers/templates") {
    // Explicit projection: this is the picker contract, and nothing beyond it
    // can reach the response even if the template shape grows later.
    return json(res, 200, {
      templates: visibleProviderTemplates().map((template) => ({
        id: template.id,
        name: template.name,
        nameEn: template.nameEn,
        protocol: template.protocol,
        apiBase: template.apiBase,
        keyUrl: template.keyUrl,
        logoKey: template.logoKey,
        models: template.models,
        note: template.note,
        // A preset that signs in says so, so the picker can show the account flow instead of a
        // key field. Explicit projection: nothing else on the template can reach the page.
        ...(template.auth === "oauth" ? { auth: "oauth" as const } : {}),
        ...(template.auth === "oauth" && template.oauth ? { oauth: template.oauth } : {}),
      })),
    });
  }
  if (route === "api/providers/export") return json(res, 200, exportProviders(home));

  // The sign-in state of one profile: the pending flow, and the token's own status. Neither
  // carries a token, a code or a verifier.
  if (parts.length === 5 && parts[3] === "oauth" && parts[4] === "status") {
    const profile = getProvider(home, parts[2]);
    if (!profile) return json(res, 404, { error: "No such provider." });
    return json(res, 200, {
      status: oauthLoginStatus(home, profile.id),
      oauth: describeOAuthCredential(home, profile.id),
    });
  }

  if (parts.length === 4 && parts[3] === "models") {
    const profile = getProvider(home, parts[2]);
    if (!profile) return json(res, 404, { error: "No such provider." });
    try {
      if (profile.auth === "oauth") {
        const target = await oauthProbeTarget(home, profile);
        const models = await discoverProviderModels({
          apiBase: target.apiBase,
          protocol: profile.protocol,
          apiKey: target.apiKey,
          bearer: true,
          ...(target.headers ? { headers: target.headers } : {}),
          ...(target.modelsUrl ? { modelsUrl: target.modelsUrl } : {}),
        });
        return json(res, 200, { models });
      }
      const models = await discoverProviderModels({
        apiBase: profile.apiBase,
        protocol: profile.protocol,
        apiKey: readKey(home, profile.id),
      });
      return json(res, 200, { models });
    } catch (err) {
      // The module's messages name the sanitized URL only, never the key.
      return json(res, 502, { error: errorText(err) });
    }
  }
  if (parts.length === 4 && parts[3] === "key") {
    const profile = getProvider(home, parts[2]);
    if (!profile) return json(res, 404, { error: "No such provider." });
    const desc = describeKey(home, profile.id);
    if (desc.source === "env") {
      return json(res, 400, { error: "Environment-backed keys are not stored locally." });
    }
    const key = desc.source === "store" ? readKey(home, profile.id) : null;
    if (!key) return json(res, 404, { error: "No stored key for this provider." });
    return json(res, 200, { key });
  }
  return json(res, 404, { error: "Not found." });
}

/**
 * The page edits a provider from the row it was given, which names the login descriptor
 * `oauthDescriptor` and the token state `oauth` (with a `configured` flag). The save path wants
 * `oauth` to be the descriptor, so the descriptor is moved across and a state object is dropped
 * rather than validated as a descriptor. A template-based save sends the descriptor as `oauth`
 * directly and keeps it. Everything else is passed through unchanged: the store owns the
 * validation of every field.
 */
function normalizeProviderDraft(home: string, data: Record<string, unknown>): ProviderDraft {
  const draft: Record<string, unknown> = { ...data };
  if (draft.oauth !== null && typeof draft.oauth === "object" && "configured" in (draft.oauth as object)) {
    // The row's status object, not a descriptor: the token lives in the credential file.
    delete draft.oauth;
  }
  if (draft.oauthDescriptor !== undefined) {
    if (draft.oauth === undefined || draft.oauth === null) draft.oauth = draft.oauthDescriptor;
    delete draft.oauthDescriptor;
  }
  // An update that only renames a signed-in profile must not lose its login configuration: the
  // saved descriptor stands in when the page sent none.
  if (draft.auth === "oauth" && (draft.oauth === undefined || draft.oauth === null) && typeof draft.id === "string") {
    const current = getProvider(home, draft.id);
    if (current?.oauth) draft.oauth = current.oauth;
  }
  return draft as unknown as ProviderDraft;
}

async function providersPost(
  res: http.ServerResponse,
  hub: WebHub,
  parts: string[],
  data: Record<string, unknown>,
): Promise<void> {
  const home = hub.store.home;
  const route = parts.join("/");

  if (route === "api/providers") {
    // Refuse rather than silently drop a pasted key: profiles never hold one.
    for (const field of PROVIDER_SECRET_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(data, field)) {
        return json(res, 400, {
          error: "Keys are not accepted here; use POST /api/providers/:id/key.",
        });
      }
    }
    try {
      const profile = saveProvider(home, normalizeProviderDraft(home, data));
      return json(res, 200, { provider: providerRow(home, profile) });
    } catch (err) {
      // Moving a keyed profile to another host needs the page's explicit confirmation. The answer
      // names the host so the confirmation can say where the key would go.
      const redirect = err as { code?: unknown; host?: unknown } | null;
      if (redirect?.code === "key-redirect") {
        return json(res, 409, { error: errorText(err), code: "key-redirect", host: redirect.host });
      }
      return json(res, 400, { error: errorText(err) });
    }
  }

  if (route === "api/providers/import") {
    const incoming = Array.isArray(data.providers) ? data.providers.length : 0;
    try {
      importProviders(home, data);
      return json(res, 200, { imported: incoming, ...providerList(home) });
    } catch (err) {
      return json(res, 400, { error: errorText(err) });
    }
  }

  // Sign-in for a profile that authenticates with an account. A provider that does not exist is a
  // 404; a provider that uses a key is a 400 rather than a silent no-op.
  if (parts.length === 5 && parts[3] === "oauth") {
    const profile = getProvider(home, parts[2]);
    if (!profile) return json(res, 404, { error: "No such provider." });
    if (parts[4] === "cancel") {
      cancelOAuthLogin(home, profile.id);
      return json(res, 200, { ok: true });
    }
    if (parts[4] === "logout") {
      try {
        logoutOAuth(home, profile.id);
      } catch (err) {
        return json(res, 400, { error: errorText(err) });
      }
      return json(res, 200, {
        oauth: describeOAuthCredential(home, profile.id),
        key: describeKey(home, profile.id),
      });
    }
    if (parts[4] === "login") {
      if (profile.auth !== "oauth" || !profile.oauth) {
        return json(res, 400, { error: "This provider signs in with an API key." });
      }
      try {
        const status = await startOAuthLogin(home, profile.id);
        return json(res, 200, { status });
      } catch (err) {
        // The flow's own errors are redacted before they leave it: no token, code or verifier.
        return json(res, 400, { error: errorText(err) });
      }
    }
  }

  if (parts.length === 4 && parts[3] === "key") {
    const profile = getProvider(home, parts[2]);
    if (!profile) return json(res, 404, { error: "No such provider." });
    if (typeof data.key !== "string") {
      return json(res, 400, { error: "The API key must be a string." });
    }
    try {
      return json(res, 200, { key: setKey(home, profile.id, data.key) });
    } catch (err) {
      return json(res, 400, { error: errorText(err) });
    }
  }

  if (parts.length === 4 && parts[3] === "probe") {
    const profile = getProvider(home, parts[2]);
    if (!profile) return json(res, 404, { error: "No such provider." });
    // A conversation relies on a message, not on a model list: a gateway can answer the list while
    // its Messages path is missing or wrong, which is what a green "connected" used to hide. So a
    // profile with a model to ask is asked one shortest question — the same request the model test
    // makes — and only a profile with no model falls back to reading the list. The answer says which
    // of the two was checked.
    const wanted = (profile.defaultModel ?? "").trim();
    const model = wanted || (profile.models ?? []).find((row) => row.enabled !== false)?.id || "";
    if (model) {
      const answer = await probeModel(home, profile.id, model);
      return json(res, 200, { ...answer, checked: "chat", model });
    }
    // The URL is the profile's; a `url` in the body is ignored by design.
    if (profile.auth === "oauth") {
      try {
        const target = await oauthProbeTarget(home, profile);
        const reach = await probeProvider({
          apiBase: target.apiBase,
          protocol: profile.protocol,
          apiKey: target.apiKey,
          bearer: true,
          ...(target.headers ? { headers: target.headers } : {}),
          ...(profile.oauth?.contract === "openai-codex" ? { modelsUrl: target.modelsUrl } : {}),
        });
        return json(res, 200, { ...reach, checked: "models" });
      } catch (err) {
        // Sign-in and refresh errors name no token; the shape matches a failed probe.
        return json(res, 200, { ok: false, status: 0, ms: 0, checked: "models", error: errorText(err) });
      }
    }
    const reach = await probeProvider({
      apiBase: profile.apiBase,
      protocol: profile.protocol,
      apiKey: readKey(home, profile.id),
    });
    return json(res, 200, { ...reach, checked: "models" });
  }

  if (parts.length === 4 && parts[3] === "model-probe") {
    const profile = getProvider(home, parts[2]);
    if (!profile) return json(res, 404, { error: "No such provider." });
    // The model travels in the body because its id can contain a slash.
    if (typeof data.model !== "string" || data.model === "") {
      return json(res, 400, { error: "Name the model to test." });
    }
    return json(res, 200, await probeModel(home, profile.id, data.model));
  }

  if (parts.length === 4 && parts[3] === "default-model") {
    const profile = getProvider(home, parts[2]);
    if (!profile) return json(res, 404, { error: "No such provider." });
    const model = data.model;
    if (model !== null && typeof model !== "string") {
      return json(res, 400, { error: "defaultModel must be a string or null." });
    }
    try {
      return json(res, 200, { provider: providerRow(home, setDefaultModel(home, profile.id, model)) });
    } catch (err) {
      return json(res, 400, { error: errorText(err) });
    }
  }

  return json(res, 404, { error: "Not found." });
}

function providersDelete(
  res: http.ServerResponse,
  hub: WebHub,
  id: string,
  q: URLSearchParams,
): void {
  const home = hub.store.home;
  const profile = getProvider(home, id);
  if (!profile) return json(res, 404, { error: "No such provider." });
  const drop = q.get("dropKey") === "1";
  // Read the description while the profile still exists: it names the keyRef.
  const droppedKey = drop && describeKey(home, profile.id).source === "store";
  // Any pending sign-in belongs to this profile: cancel it so a late token cannot be written back
  // after the profile is gone.
  cancelOAuthLogin(home, profile.id);
  deleteProvider(home, profile.id, { dropKey: drop });
  return json(res, 200, { ok: true, droppedKey });
}

function providersDeleteKey(res: http.ServerResponse, hub: WebHub, id: string): void {
  const home = hub.store.home;
  const profile = getProvider(home, id);
  if (!profile) return json(res, 404, { error: "No such provider." });
  deleteKey(home, profile.id);
  return json(res, 200, { key: describeKey(home, profile.id) });
}

/**
 * The model list, from the gateway when it answers and from the config when it
 * does not. Never throws and never reports a key: only ids travel back.
 */
async function discoverModels(cfg: Config): Promise<{ models: string[]; current: string; models_scope: "api" | "config" }> {
  try {
    const found = await listModels(cfg, { timeoutMs: 8000 });
    const ids = found.map((row) => row.id).filter((id) => typeof id === "string" && id.length > 0);
    if (ids.length) return { models: ids, current: cfg.model, models_scope: "api" };
  } catch {
    // An unreachable or unusual endpoint falls back to the configured model.
  }
  return { models: [cfg.model], current: cfg.model, models_scope: "config" };
}

function exportMarkdown(res: http.ServerResponse, c: SessionController): void {
  const lines: string[] = [`# ${c.state().title || "Nexon session"}\n`];
  for (const ev of c.history()) {
    if (ev.type === "user") lines.push(`## You\n\n${ev.text ?? ""}\n`);
    else if (ev.type === "assistant") lines.push(`${ev.text ?? ""}\n`);
    else if (ev.type === "tool") lines.push("```text\n" + String(ev.output ?? "").slice(0, 4000) + "\n```\n");
  }
  text(res, 200, lines.join("\n"), "text/markdown; charset=utf-8", { "Content-Disposition": "attachment; filename=\"nexon-session.md\"" });
}

function exportHtml(res: http.ServerResponse, c: SessionController): void {
  const esc = (s: unknown) => String(s ?? "").replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[ch] ?? ch));
  const body = c.history().map((ev) => {
    if (ev.type === "user") return `<h2>You</h2><p>${esc(ev.text)}</p>`;
    if (ev.type === "assistant") return `<p>${esc(ev.text)}</p>`;
    if (ev.type === "tool") return `<pre>${esc(String(ev.output ?? "").slice(0, 4000))}</pre>`;
    return "";
  }).join("\n");
  const html = `<!doctype html><meta charset="utf-8"><title>${esc(c.state().title || "Nexon session")}</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 20px}pre{background:#f4f4f5;padding:12px;overflow:auto}</style>
<h1>${esc(c.state().title || "Nexon session")}</h1>${body}`;
  text(res, 200, html, "text/html; charset=utf-8", { "Content-Disposition": "attachment; filename=\"nexon-session.html\"" });
}

async function workbenchGet(req: http.IncomingMessage, res: http.ServerResponse, hub: WebHub, action: string, q: URLSearchParams): Promise<void> {
  const sid = q.get("session") ?? "";
  // The folder is checked like every other path from the page: an unresolvable path (UNC, device,
  // volume GUID) would block the service, and a folder nobody opened or trusted is not readable.
  const cwdCheck = checkWorkdirPath(q.get("cwd") ?? hub.cwd);
  if (!cwdCheck.ok) return json(res, 400, { error: cwdCheck.error });
  const cwd = cwdCheck.cwd;
  const sessionRoot = q.get("root") === "session" && sid && hub.store.get(sid) ? hub.store.dir(sid) : null;
  // The session-folder exemption covers only the routes that read that folder; a Git action always
  // reads `cwd`, so it needs the folder itself to be readable (opened or trusted).
  const readsSessionRoot = sessionRoot !== null && !action.startsWith("git") && action !== "file-apps";
  if (!readsSessionRoot && !readableFolder(hub, cwd)) {
    return json(res, 403, { error: "This folder is outside the conversation and is not trusted; open it as a project or trust it before reading it." });
  }
  if (action === "state") return json(res, 200, readUiState(hub.store.home));
  if (action === "file-apps") {
    // An unavailable helper or an enumeration failure is reported, not presented as "no
    // applications": the page still offers the system-default open entry when this request fails.
    const resolved = resolveWorkbenchFile(cwd, q.get("path") ?? "");
    if (!resolved.ok) return json(res, resolved.status, { error: resolved.error });
    let apps: FileAppCandidate[] = [];
    try {
      apps = await queryFileApps(resolved.path);
    } catch {
      return json(res, 502, { error: "Applications could not be enumerated." });
    }
    return json(res, 200, { apps });
  }
  if (action === "files") {
    const base = q.get("root") === "session" && sid && hub.store.get(sid) ? hub.store.dir(sid) : cwd;
    const asked = q.get("path") || ".";
    const folder = path.resolve(base, asked);
    if (!folder.startsWith(path.resolve(base))) return json(res, 400, { error: "Select a directory." });
    // A folder that leads out through a link or a Windows junction would name what lies beyond.
    if (!insideRoot(base, asked)) return json(res, 400, { error: "Select a directory." });
    return json(res, 200, listFolder(base, folder));
  }
  // An HTML page drawn in the sandboxed preview frame. A blob: document inherits the page's own
  // CSP (base-uri 'none', default-src 'self'), which blocks both the base tag and the page's
  // relative CSS/scripts; so the page is served here as its own HTTP document with a CSP that
  // allows only this folder's asset route, plus the folder URL injected as its base.
  if (action === "file-preview") {
    const base = q.get("root") === "session" && sid && hub.store.get(sid) ? hub.store.dir(sid) : cwd;
    const asked = q.get("path") || ".";
    const file = path.resolve(base, asked);
    if (file !== path.resolve(base) && !file.startsWith(path.resolve(base) + path.sep)) {
      return json(res, 400, { error: "Select a file in this folder." });
    }
    // A path can stay inside on paper and still lead out through a link or a Windows junction.
    if (!insideRoot(base, asked)) return json(res, 400, { error: "Select a file in this folder." });
    const extension = path.extname(file).toLowerCase();
    if (extension !== ".html" && extension !== ".htm") {
      return json(res, 415, { error: "Only an HTML page opens in the preview frame." });
    }
    let stat: fs.Stats;
    try { stat = fs.statSync(file); } catch { return json(res, 404, { error: "That file is not here." }); }
    if (!stat.isFile()) return json(res, 404, { error: "That file is not here." });
    if (stat.size > 1_000_000) return json(res, 413, { error: "That page is too large to preview." });
    let text: string;
    try { text = fs.readFileSync(file, "utf8"); } catch { return json(res, 404, { error: "That file is not here." }); }
    if (text.length > 200_000) text = text.slice(0, 200_000);
    const assetBase = previewAssetBase(file, hub);
    // The frame's own request names the loopback host the page was opened from: localhost and
    // 127.0.0.1 are separate CSP origins, and the base href resolves against this same host.
    const origin = `http://${String(req.headers.host ?? "127.0.0.1").trim().toLowerCase()}`;
    const source = `${origin}/api/workbench/file-dir/`;
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Permissions-Policy": PREVIEW_PERMISSIONS_POLICY,
      "Cross-Origin-Resource-Policy": PREVIEW_CROSS_ORIGIN_RESOURCE_POLICY,
      "Content-Security-Policy": previewDocumentCsp(source),
    });
    res.end(injectPreviewGuard(injectPreviewBase(text, assetBase)));
    return;
  }
  if (action === "file") {
    const base = q.get("root") === "session" && sid && hub.store.get(sid) ? hub.store.dir(sid) : cwd;
    const asked = q.get("path") || ".";
    const file = path.resolve(base, asked);
    if (file !== path.resolve(base) && !file.startsWith(path.resolve(base) + path.sep)) {
      return json(res, 400, { error: "Select a file in this folder." });
    }
    // A path can stay inside on paper and still lead out through a link or a Windows junction.
    if (!insideRoot(base, asked)) return json(res, 400, { error: "Select a file in this folder." });
    return json(res, 200, readPreview(file));
  }
  if (action === "git") return json(res, 200, await gitStatus(cwd));
  if (action === "git-review") {
    const source = q.get("source");
    if (source !== "unstaged" && source !== "staged" && source !== "branch") {
      return json(res, 400, { error: "Choose a review source: unstaged, staged or branch." });
    }
    return json(res, 200, await gitOps.reviewAsync(cwd, source));
  }
  if (action === "git-file-patch") {
    const source = q.get("source");
    const target = q.get("path") ?? "";
    if (source !== "unstaged" && source !== "staged" && source !== "branch") {
      return json(res, 400, { error: "Choose a review source: unstaged, staged or branch." });
    }
    if (!target) return json(res, 400, { error: "A file path is required." });
    return json(res, 200, await gitOps.reviewFilePatch(cwd, source, target));
  }
  if (action === "git-commits") {
    const maxCount = Number(q.get("max") ?? 50);
    const skip = Number(q.get("skip") ?? 0);
    return json(res, 200, await gitOps.commitGraphAsync(cwd, maxCount, skip));
  }
  if (action === "git-diff") {
    const target = q.get("path");
    return json(res, 200, {
      patch: await gitOps.diffAsync(cwd, { path: target ?? undefined, staged: q.get("staged") === "1" }),
    });
  }
  if (action === "download") {
    const base = q.get("root") === "session" && sid && hub.store.get(sid) ? hub.store.dir(sid) : cwd;
    const asked = q.get("path") || ".";
    const file = path.resolve(base, asked);
    if (file !== path.resolve(base) && !file.startsWith(path.resolve(base) + path.sep)) {
      return json(res, 400, { error: "Select a file in this folder." });
    }
    // A path can stay inside on paper and still lead out through a link or a Windows junction.
    if (!insideRoot(base, asked)) return json(res, 400, { error: "Select a file in this folder." });
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      return json(res, 404, { error: "That file is not here." });
    }
    if (!stat.isFile()) return json(res, 404, { error: "That file is not here." });
    const name = path.basename(file);
    // A header can only carry Latin-1 bytes: spell the name twice, an ASCII fallback for old
    // clients and the RFC 5987 UTF-8 form for everyone else.
    const asciiName = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    const encodedName = encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
    // The panel draws a PDF, a video or a recording from the same bytes a download would get, so
    // those three are served with the type that lets the element read them. Every other file —
    // a page, a picture — stays a download whoever asks: an inline page would be this app's origin.
    const extension = path.extname(file).toLowerCase();
    const inline = q.get("inline") === "1"
      ? extension === ".pdf" ? "application/pdf" : PREVIEW_AUDIO[extension] ?? PREVIEW_VIDEO[extension]
      : undefined;
    res.writeHead(200, {
      "Content-Type": inline ?? "application/octet-stream",
      "Content-Length": stat.size,
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${asciiName}"${asciiName === name ? "" : `; filename*=UTF-8''${encodedName}`}`,
      "X-Content-Type-Options": "nosniff",
      ...(inline
        ? { "Permissions-Policy": PREVIEW_PERMISSIONS_POLICY, "Referrer-Policy": "no-referrer" }
        : { "Content-Security-Policy": "sandbox; default-src 'none'" }),
      "Cache-Control": "no-store",
    });
    const stream = fs.createReadStream(file);
    let settled = false;
    stream.once("error", () => {
      if (settled) return;
      settled = true;
      if (!res.headersSent) json(res, 404, { error: "That file is not here." });
      else res.destroy();
    });
    res.once("close", () => {
      if (settled) return;
      settled = true;
      stream.destroy();
    });
    stream.pipe(res);
    return;
  }
  if (action === "git-summary") {
    const s = await gitStatus(cwd);
    return json(res, 200, {
      repo: Boolean(s.root), branch: s.branch, remote: s.remotes[0]?.split("\t")[0] ?? "origin",
      upstream: s.upstream, ahead: s.ahead, behind: s.behind, changed: s.files.map((f) => f.path),
      changes: s.files.length, quick: { action: "" }, pr: null, main: "", default: "main", gh: false,
    });
  }
  if (action === "shells") {
    // The id the caller sends back, its label, and `kind`, the shell family
    // (powershell/bash/wsl/cmd/posix) exposed for clients; nothing groups on it.
    const shells = listShells().map(({ id, label, kind }) => ({ id, label, kind }));
    return json(res, 200, { shells, default: shells[0]?.id ?? "" });
  }
  if (action === "terminals") {
    const id = q.get("id");
    const after = Number(q.get("after") ?? 0);
    if (id) {
      const term = hub.terminals.get(id);
      if (!term) return json(res, 404, { error: "No such terminal in this session." });
      return json(res, 200, { items: [term.read(after)] });
    }
    const items = [...hub.terminals.values()].filter((t) => !sid || t.owner === sid).map((t) => t.read(0));
    return json(res, 200, { items });
  }
  if (action === "tasks") return json(res, 200, { items: [] });
  if (action === "connections") return json(res, 200, { connections: [] });
  if (action === "model-metadata") return json(res, 200, {});
  if (action === "advanced") return json(res, 200, {});
  if (action === "skills") {
    const c = sid ? hub.controller(sid) : null;
    // Without a session the folder's own skills are read only when it is trusted: an untrusted
    // folder's descriptions must not be offered to anyone.
    if (c) return json(res, 200, c.skillPayload());
    const skills = listSkills({ cwd, home: hub.store.home, trusted: isTrusted(cwd, hub.store.home), includeBuiltin: true });
    return json(res, 200, skillListPayload(skills, { enabled: enabledSkills(hub.store.home) }));
  }
  if (action === "scripts") return json(res, 200, { items: [] });
  if (action === "trash") return json(res, 200, { items: [] });
  if (action === "workspaces") return json(res, 200, { items: [], free: 0 });
  if (action === "usage") {
    return json(
      res,
      200,
      aggregateUsage(hub.store, {
        range: normalizeUsageRange(q.get("range")),
        model: q.get("model") ?? undefined,
        date: q.get("date") ?? undefined,
      }),
    );
  }
  json(res, 404, { error: "Not found." });
}

function readPreview(file: string): Record<string, unknown> {
  const name = path.basename(file);
  let stat: fs.Stats;
  try { stat = fs.statSync(file); } catch { return { kind: "missing", name, path: file, preview: previewDescriptor(name, "missing") }; }
  if (!stat.isFile()) return { kind: "directory", name, path: file, preview: previewDescriptor(name, "directory") };
  const extension = path.extname(file).toLowerCase();
  const image = PREVIEW_IMAGE[extension];
  if (image && stat.size <= 4 * 1024 * 1024) {
    return { kind: "image", name, path: file, dataUrl: `data:${image};base64,${fs.readFileSync(file).toString("base64")}`, preview: previewDescriptor(name, "image") };
  }
  // A PDF and a recording are drawn by the page from the same bytes a download would get; neither
  // is read into memory here.
  if (extension === ".pdf") return { kind: "pdf", name, path: file, bytes: stat.size, preview: previewDescriptor(name, "pdf") };
  if (PREVIEW_AUDIO[extension]) return { kind: "media", media: "audio", mime: PREVIEW_AUDIO[extension], name, path: file, bytes: stat.size, preview: previewDescriptor(name, "media", "audio") };
  if (PREVIEW_VIDEO[extension]) return { kind: "media", media: "video", mime: PREVIEW_VIDEO[extension], name, path: file, bytes: stat.size, preview: previewDescriptor(name, "media", "video") };
  if (stat.size > 1_000_000) return { kind: "large", name, path: file, bytes: stat.size, preview: previewDescriptor(name, "large") };
  if (PREVIEW_TEXT.has(extension) || !extension) {
    const text = fs.readFileSync(file, "utf8");
    return { kind: "text", name, path: file, text: text.slice(0, 200_000), truncated: text.length > 200_000, preview: previewDescriptor(name, "text") };
  }
  return { kind: "binary", name, path: file, bytes: stat.size, preview: previewDescriptor(name, "binary") };
}

function listFolder(base: string, folder: string): Record<string, unknown> {
  const rows: Record<string, unknown>[] = [];
  let cut = false;
  try {
    const entries = fs.readdirSync(folder, { withFileTypes: true });
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (rows.length >= 2000) { cut = true; break; }
      if (entry.name === ".git") continue;
      const full = path.join(folder, entry.name);
      let stat: fs.Stats;
      try { stat = fs.statSync(full); } catch { continue; }
      rows.push({
        name: entry.name, path: full, directory: entry.isDirectory(),
        bytes: stat.size, modified: stat.mtimeMs, symlink: entry.isSymbolicLink(),
      });
    }
  } catch {
    // an unreadable folder is an empty one
  }
  return { root: base, folder, items: rows, cut };
}

interface GitStatus {
  root: string;
  branch: string;
  branches: string[];
  files: { index: string; worktree: string; path: string; from: string }[];
  log: string;
  upstream: string;
  ahead: number;
  behind: number;
  worktrees: string[];
  remotes: string[];
  stashes: string[];
}

/** The repository's state in the shape the panel draws: status plus worktrees, remotes and stashes. */
async function gitStatus(cwd: string): Promise<GitStatus> {
  const empty: GitStatus = {
    root: "", branch: "", branches: [], files: [], log: "", upstream: "", ahead: 0, behind: 0,
    worktrees: [], remotes: [], stashes: [],
  };
  let status: gitOps.GitStatus;
  try {
    status = await gitOps.statusAsync(cwd);
  } catch {
    return empty;
  }
  if (!status.root) return empty;
  const extras = await gitOps.worktreeExtrasAsync(cwd);
  return {
    root: status.root, branch: status.branch, branches: status.branches, files: status.files,
    log: status.log, upstream: status.upstream, ahead: status.ahead, behind: status.behind,
    worktrees: extras.worktrees, remotes: extras.remotes, stashes: extras.stashes,
  };
}

/** Which program an editor id names here: on Windows a `.cmd` shim cannot be started by itself. */
export function chooseEditorLauncher(candidates: string[]): { command: string; viaShell: boolean } | null {
  const usable = candidates.map((line) => line.trim()).filter((file) => /\.(exe|cmd|bat)$/i.test(file));
  const exe = usable.find((file) => /\.exe$/i.test(file));
  if (exe) return { command: exe, viaShell: false };
  const shim = usable.find((file) => /\.(cmd|bat)$/i.test(file));
  return shim ? { command: shim, viaShell: true } : null;
}

/** The program to start for an editor id, or null when the machine has none. */
function editorLauncher(id: string): { command: string; viaShell: boolean } | null {
  if (process.platform !== "win32") return { command: id, viaShell: false };
  // `where` lists every match, and the extensionless entry it also finds is not runnable.
  const found = spawnSync("where.exe", [id], { encoding: "utf8", windowsHide: true });
  return found.status === 0 ? chooseEditorLauncher(String(found.stdout ?? "").split(/\r?\n/)) : null;
}

export interface SystemOpenSpec {
  command: string;
  args: string[];
  windowsVerbatimArguments: boolean;
  windowsHide: boolean;
}

/**
 * Build the OS command to open a file/folder or reveal it in the file manager.
 *
 * On Windows, `explorer.exe` honors `STARTUPINFO.wShowWindow = SW_HIDE` when `windowsHide` is true,
 * opening invisible Explorer windows; keep `windowsHide: false`. For `/select,"<path>"`, Explorer
 * requires no space between the comma and the quoted path, so pass it verbatim.
 */
export function buildSystemOpenSpec(
  platform: NodeJS.Platform,
  mode: "open" | "reveal",
  target: string,
  isDirectory = false,
): SystemOpenSpec {
  if (platform === "win32") {
    if (mode === "reveal" && !isDirectory) {
      return {
        command: "explorer.exe",
        args: [`/select,"${target}"`],
        windowsVerbatimArguments: true,
        windowsHide: false,
      };
    }
    return {
      command: "explorer.exe",
      args: [target],
      windowsVerbatimArguments: false,
      windowsHide: false,
    };
  }
  if (platform === "darwin") {
    // A `.app` bundle is a directory on disk, but revealing it must locate the bundle in Finder
    // (`-R`) instead of `open` launching the application.
    const revealTarget = mode === "reveal" && (!isDirectory || /\.app$/i.test(target));
    return {
      command: "open",
      args: revealTarget ? ["-R", target] : [target],
      windowsVerbatimArguments: false,
      windowsHide: false,
    };
  }
  return {
    command: "xdg-open",
    args: [mode === "reveal" && !isDirectory ? path.dirname(target) : target],
    windowsVerbatimArguments: false,
    windowsHide: false,
  };
}

/** Whether a saved custom opener names a local absolute application path without control or device prefix. */
export function validCustomApplicationPath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length > 0
    && trimmed.length <= 4096
    && path.isAbsolute(trimmed)
    && !/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/.test(trimmed)
    && !/^[\\/]{2}/.test(trimmed);
}

/**
 * Build the direct launch for a chosen local application: Windows needs an `.exe`, macOS opens a
 * `.app` bundle through `open -a`, and other platforms launch an executable directly. Arguments are
 * separate array items; no shell ever parses a path.
 */
export function buildCustomOpenSpec(
  platform: NodeJS.Platform,
  appPath: string,
  target: string,
  isDirectory = false,
): SystemOpenSpec | null {
  if (!validCustomApplicationPath(appPath) || !target || /[\0\r\n]/.test(target)) return null;
  const app = appPath.trim();
  if (platform === "darwin" && /\.app$/i.test(app)) {
    return {
      command: "open",
      args: ["-a", app, target],
      windowsVerbatimArguments: false,
      windowsHide: false,
    };
  }
  if (isDirectory) return null;
  if (platform === "win32" && !/\.(exe)$/i.test(app)) return null;
  return {
    command: app,
    args: [target],
    windowsVerbatimArguments: false,
    windowsHide: true,
  };
}

let systemOpenLauncherForTests: ((spec: SystemOpenSpec) => Promise<{ ok: true } | { ok: false; error: string }>) | null = null;

/** Test seam: intercepts the OS open launcher; `null` restores the real spawn. */
export function setSystemOpenLauncherForTests(
  launcher: ((spec: SystemOpenSpec) => Promise<{ ok: true } | { ok: false; error: string }>) | null,
): void {
  systemOpenLauncherForTests = launcher;
}

function launchSystemOpen(spec: SystemOpenSpec): Promise<{ ok: true } | { ok: false; error: string }> {
  if (systemOpenLauncherForTests) return systemOpenLauncherForTests(spec);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { ok: true } | { ok: false; error: string }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      const child = spawn(spec.command, spec.args, {
        detached: true,
        stdio: "ignore",
        windowsHide: spec.windowsHide,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
      });
      child.once("error", (err) => finish({ ok: false, error: err.message }));
      child.once("spawn", () => {
        child.unref();
        finish({ ok: true });
      });
    } catch (err) {
      finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
}

async function workbenchPost(res: http.ServerResponse, hub: WebHub, action: string, data: Record<string, unknown>, q: URLSearchParams): Promise<void> {
  const cwd = q.get("cwd") ?? hub.cwd;
  const sid = String(data.session ?? q.get("session") ?? "");
  if (action === "file-apps") {
    // Unlike the older file actions here, this one checks the folder like the read routes do.
    const cwdCheck = checkWorkdirPath(q.get("cwd") ?? hub.cwd);
    if (!cwdCheck.ok) return json(res, 400, { error: cwdCheck.error });
    const base = cwdCheck.cwd;
    if (!readableFolder(hub, base)) {
      return json(res, 403, { error: "This folder is outside the conversation and is not trusted; open it as a project or trust it before reading it." });
    }
    const resolved = resolveWorkbenchFile(base, typeof data.path === "string" ? data.path : "");
    if (!resolved.ok) return json(res, resolved.status, { ok: false, error: resolved.error });
    const target = resolved.path;
    const operation = typeof data.action === "string" ? data.action : "";
    if (operation === "open") {
      const appId = typeof data.appId === "string" ? data.appId.trim() : "";
      if (!appId) return json(res, 400, { ok: false, error: "Choose an application." });
      // Opening an executable/script/shortcut can run code: only proceed after explicit consent.
      if (isExecutableFilePath(target) && data.confirmed !== true) {
        return json(res, 200, { ok: false, needsConfirmation: true });
      }
      let result;
      try {
        result = await openFileWithApp(target, appId, data.confirmed === true);
      } catch (error) {
        result = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      if (result.ok) return json(res, 200, { ok: true });
      return json(res, 400, { ok: false, error: result.error ?? "That application could not open this file." });
    }
    if (operation === "choose") {
      if (isExecutableFilePath(target) && data.confirmed !== true) {
        return json(res, 200, { ok: false, needsConfirmation: true });
      }
      let result;
      try {
        result = await chooseFileWithApp(target);
      } catch (error) {
        result = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      if (result.ok) return json(res, 200, { ok: true, ...(result.cancelled ? { cancelled: true } : {}) });
      return json(res, 400, { ok: false, error: result.error ?? "Could not show the Open With dialog." });
    }
    return json(res, 400, { ok: false, error: "Unknown file-app action." });
  }
  if (action === "state") {
    const changes = data.changes;
    if (changes && typeof changes === "object") {
      updateUiState(hub.store.home, changes as Record<string, unknown>);
    }
    return json(res, 200, { ok: true });
  }
  if (action === "terminal") {
    const operation = String(data.action ?? "");
    if (operation === "start") {
      const record = hub.store.get(sid);
      if (!record) return json(res, 404, { error: "No such session." });
      const command = typeof data.command === "string" ? data.command : "";
      const name = String(data.name ?? "");
      // The panel sends one of `GET workbench/shells`'s ids for a tab that was started with a
      // chosen shell; nothing means the shell chosen in settings, or the first one this machine has.
      const saved = loadSettings(hub.store.home);
      const savedShell = typeof saved.terminal_shell === "string" ? saved.terminal_shell.trim() : "";
      // A shell chosen in settings can have been uninstalled since. That choice is only a default,
      // so it is not passed on when this machine no longer has it, and the first shell is started
      // instead: every new tab would otherwise fail until the person opened settings again. A shell
      // the caller asked for by name is different: that is a request, and it is refused if it cannot
      // be met.
      const chosen = savedShell !== "" && listShells().some((shell) => shell.id === savedShell) ? savedShell : undefined;
      const shell = typeof data.shell === "string" && data.shell.trim() ? data.shell.trim() : chosen;
      let term: ShellTerminal;
      try {
        const options = { shell, prompt: saved.terminal_prompt !== false };
        // A real pty when the platform offers one; the pipe shell otherwise.
        term = ptyAvailable()
          ? new PtyTerminal(record.cwd, sid, name, options)
          : new Terminal(record.cwd, sid, name, options);
      } catch (error) {
        // An unknown shell id or a shell that cannot start is the caller's to fix.
        return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
      hub.terminals.set(term.id, term);
      if (command) term.write(command.trim() + "\r");
      return json(res, 200, term.read(0));
    }
    const term = hub.terminals.get(String(data.id ?? ""));
    if (!term) return json(res, 404, { error: "No such terminal in this session." });
    if (operation === "input") {
      if (typeof data.text !== "string") return json(res, 400, { error: "Terminal input must be text." });
      term.write(data.text);
    } else if (operation === "resize") {
      const cols = Number(data.cols ?? 80);
      const rows = Number(data.rows ?? 24);
      if (Number.isFinite(cols) && Number.isFinite(rows)) term.resize(Math.max(2, Math.floor(cols)), Math.max(2, Math.floor(rows)));
    } else if (operation === "close") { term.close(); hub.terminals.delete(term.id); }
    else return json(res, 400, { error: "Unknown terminal operation." });
    return json(res, 200, { ok: true });
  }
  if (action === "git") {
    const operation = String(data.action ?? "");
    const paths = Array.isArray(data.paths) ? data.paths.map((row) => String(row)) : [];
    const done = async (result: gitOps.GitResult) => {
      gitOps.invalidateWorktreeExtrasCache(cwd);
      return json(res, result.ok ? 200 : 400, { ok: result.ok, output: result.output, error: result.error, status: await gitStatus(cwd) });
    };
    const stashModes = ["push", "pop", "list", "drop"] as const;
    switch (operation) {
      case "status": return json(res, 200, await gitStatus(cwd));
      case "diff":
        return json(res, 200, {
          patch: gitOps.diff(cwd, {
            path: typeof data.path === "string" ? data.path : undefined,
            staged: data.staged === true,
          }),
        });
      case "stage": return done(gitOps.stage(cwd, paths));
      case "unstage": return done(gitOps.unstage(cwd, paths));
      case "discard": return done(gitOps.discard(cwd, paths));
      case "apply-hunk": {
        const mode = String(data.mode ?? "");
        if (mode !== "stage" && mode !== "unstage" && mode !== "discard") {
          return json(res, 400, { error: "Unknown apply mode." });
        }
        return done(gitOps.applyHunk(cwd, typeof data.patch === "string" ? data.patch : "", mode));
      }
      case "commit":
        return done(gitOps.commit(cwd, String(data.message ?? ""), {
          amend: data.amend === true, signoff: data.signoff === true,
        }));
      case "branch":
        return done(gitOps.createBranch(cwd, String(data.name ?? ""), {
          from: typeof data.from === "string" ? data.from : undefined,
          checkout: data.checkout !== false,
        }));
      case "delete-branch":
        return done(gitOps.deleteBranch(cwd, String(data.name ?? ""), { force: data.force === true }));
      case "checkout":
        return done(gitOps.checkout(cwd, String(data.ref ?? ""), { create: data.create === true }));
      case "stash": {
        const mode = stashModes.find((row) => row === data.mode) ?? "push";
        return done(gitOps.stash(cwd, mode, {
          message: typeof data.message === "string" ? data.message : undefined,
          index: typeof data.index === "number" ? data.index : undefined,
        }));
      }
      case "pull": return done(gitOps.pull(cwd, { rebase: data.rebase === true }));
      case "push":
        return done(gitOps.push(cwd, { setUpstream: data.set_upstream === true, force: data.force === true }));
      case "worktree-add":
        return done(gitOps.addWorktree(cwd, String(data.path ?? ""), String(data.branch ?? ""), { create: data.create !== false }));
      case "worktree-remove":
        return done(gitOps.removeWorktree(cwd, String(data.path ?? ""), { force: data.force === true }));
      case "pr":
        return done(gitOps.createPullRequest(cwd, {
          title: String(data.title ?? ""),
          body: typeof data.body === "string" ? data.body : undefined,
          base: typeof data.base === "string" ? data.base : undefined,
          draft: data.draft === true,
        }));
      default: return json(res, 400, { error: "Unknown git operation." });
    }
  }
  if (action === "open-folder") {
    const target = String(data.path ?? cwd);
    if (/["\0\r\n]/.test(target)) return json(res, 400, { error: "Invalid folder path." });
    const started = await launchSystemOpen(buildSystemOpenSpec(process.platform, "open", target, true));
    if (!started.ok) return json(res, 500, { error: started.error });
    return json(res, 200, { ok: true });
  }
  if (action === "reveal") {
    // Show the file in the system's file manager, with the file itself picked (or open the folder
    // itself when a directory is selected). A path that leads out of the folder is refused.
    const asked = String(data.path ?? ".");
    const target = path.resolve(cwd, asked);
    if (!insideRoot(cwd, asked)) return json(res, 400, { error: "Select a file in this folder." });
    if (/["\0\r\n]/.test(target)) return json(res, 400, { error: "Invalid file path." });
    let isDirectory = false;
    try {
      isDirectory = fs.statSync(target).isDirectory();
    } catch {
      return json(res, 404, { error: "That file is not here." });
    }
    const started = await launchSystemOpen(buildSystemOpenSpec(process.platform, "reveal", target, isDirectory));
    if (!started.ok) return json(res, 500, { error: started.error });
    return json(res, 200, { ok: true });
  }
  if (action === "system") {
    // The system's own association for this file, as a double click in its file manager would.
    const asked = String(data.path ?? ".");
    const target = path.resolve(cwd, asked);
    if (!insideRoot(cwd, asked)) return json(res, 400, { error: "Select a file in this folder." });
    if (/["\0\r\n]/.test(target)) return json(res, 400, { error: "Invalid file path." });
    let isDirectory = false;
    try {
      isDirectory = fs.statSync(target).isDirectory();
    } catch {
      return json(res, 404, { error: "That file is not here." });
    }
    if (isExecutableFilePath(target) && (!isDirectory || isMacAppBundlePath(target)) && data.confirmed !== true) {
      return json(res, 200, { ok: false, needsConfirmation: true });
    }
    const started = await launchSystemOpen(buildSystemOpenSpec(process.platform, "open", target, isDirectory));
    if (!started.ok) return json(res, 500, { error: started.error });
    return json(res, 200, { ok: true });
  }
  if (action === "editor") {
    const editor = String(data.editor ?? "code");
    if (!["code", "cursor", "windsurf", "zed", "custom"].includes(editor)) return json(res, 400, { error: "Choose a supported editor." });
    // The path the model wrote is usually relative to the conversation's folder, not to the
    // service's own working directory. One that leads out of the folder is refused.
    const asked = String(data.path ?? ".");
    const target = path.resolve(cwd, asked);
    if (!insideRoot(cwd, asked)) return json(res, 400, { error: "Select a file in this folder." });
    if (/["\0\r\n]/.test(target)) return json(res, 400, { error: "Invalid file path." });
    if (editor === "custom") {
      const savedApp = loadSettings(hub.store.home).file_opener_custom_app;
      const appPath = typeof savedApp === "string" ? savedApp.trim() : "";
      if (!appPath) {
        // Clearing the chosen application returns to the system's own association.
        let isDirectory = false;
        try {
          isDirectory = fs.statSync(target).isDirectory();
        } catch {
          return json(res, 404, { error: "That file is not here." });
        }
        if (isExecutableFilePath(target) && (!isDirectory || isMacAppBundlePath(target)) && data.confirmed !== true) {
          return json(res, 200, { ok: false, needsConfirmation: true });
        }
        const started = await launchSystemOpen(buildSystemOpenSpec(process.platform, "open", target, isDirectory));
        if (!started.ok) return json(res, 500, { error: started.error });
        return json(res, 200, { ok: true });
      }
      if (!validCustomApplicationPath(appPath)) {
        return json(res, 400, { error: "Choose a custom application in Settings first." });
      }
      let stat: fs.Stats;
      try {
        stat = fs.statSync(appPath);
      } catch {
        return json(res, 404, { error: "The custom application is no longer at that path." });
      }
      const spec = buildCustomOpenSpec(process.platform, appPath, target, stat.isDirectory());
      if (!spec) return json(res, 400, { error: "Choose a local application that can open files." });
      if (process.platform !== "win32" && !(process.platform === "darwin" && stat.isDirectory() && /\.app$/i.test(appPath))) {
        if (!stat.isFile()) return json(res, 400, { error: "The custom application must be an executable file." });
        try {
          fs.accessSync(appPath, fs.constants.X_OK);
        } catch {
          return json(res, 400, { error: "The custom application is not executable." });
        }
      }
      const started = await launchSystemOpen(spec);
      if (!started.ok) return json(res, 500, { error: started.error });
      return json(res, 200, { ok: true });
    }
    const launcher = editorLauncher(editor);
    if (!launcher) return json(res, 404, { error: "That editor is not installed on this machine." });
    // A `.cmd` shim is run by the shell it needs. The paths travel as environment values, so a
    // name carrying `%`, `&` or a space is still one argument and not a command.
    const started = launcher.viaShell
      ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "& $env:NEXON_EDITOR $env:NEXON_TARGET"],
        { stdio: "ignore", windowsHide: true, env: { ...process.env, NEXON_EDITOR: launcher.command, NEXON_TARGET: target } })
      : spawnSync(launcher.command, [target], { stdio: "ignore", windowsHide: true });
    if (started.error) return json(res, 500, { error: started.error.message });
    return json(res, 200, { ok: true });
  }
  json(res, 400, { error: "Not available in Nexon yet." });
}
