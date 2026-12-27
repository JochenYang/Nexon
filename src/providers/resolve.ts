/**
 * Resolve the provider a model call should use.
 *
 * The resolved shape is what the request path needs: protocol, base URL, key,
 * model. A provider whose key is missing resolves to `apiKey: null` with
 * `keySource: "none"` instead of throwing — callers can fail safely with a
 * "not configured" message. With no provider configured the legacy
 * `config.ts` values are returned unchanged, so existing callers keep working.
 *
 * An explicit `providerId` that does not exist is NOT treated as "pick the
 * default": doing so would silently send one provider's key to another
 * endpoint. It resolves as not configured with no key.
 *
 * Disabled profiles (`enabled: false`) are never selected by default and never
 * used by an explicit id: both fail with an explicit error rather than falling
 * back to another profile or to the legacy environment gateway.
 */

import { loadConfig } from "../config.js";
import type { ReasoningEffort } from "../types.js";
import { lookupModelCached } from "./model-catalog.js";
import type { OAuthDescriptor } from "./oauth-types.js";
import type { SessionAffinityMode } from "./session-affinity.js";
import {
  getProvider,
  listProviders,
  parseKeyRef,
  providersPath,
  readKey,
  unreadableProviderIds,
  type ProviderProfile,
  type ProviderProtocol,
} from "./store.js";

export type KeySource = "store" | "env" | "none";

export interface ResolveProviderInput {
  home: string;
  /** Environment to read `env:NAME` references from (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Explicit provider to use. An unknown id resolves as not configured. */
  providerId?: string;
  /** Explicit model override; otherwise the profile default, then the legacy model. */
  model?: string;
  /**
   * Put the profile's `defaultModel` ahead of `model` when it is not disabled. The desktop's
   * "new session" path uses this: the provider's own default is what a new conversation starts
   * with, and a saved `settings.model` only applies when the profile names no usable default.
   */
  preferDefaultModel?: boolean;
  /**
   * The caller's own configuration, used when no profile supplies a value.
   * A caller that loaded a custom config file passes its values here instead
   * of relying on `loadConfig()`'s defaults. `contextWindow` is the window the
   * person configured: it outranks the catalog, and is outranked by a model's own entry.
   */
  fallback?: { apiBase?: string; model?: string; contextWindow?: number };
}

export interface ResolvedProvider {
  providerId: string | null;
  protocol: ProviderProtocol;
  apiBase: string;
  /** Null means "not configured"; never substitute an empty string. */
  apiKey: string | null;
  /**
   * A signed-in profile: the token is fetched per request instead of `apiKey`, so `apiKey` stays
   * null and `keySource` is `"none"` here.
   */
  oauth?: { home: string; descriptor: OAuthDescriptor };
  model: string;
  keySource: KeySource;
  /**
   * The resolved model's `contextWindow`: its profile entry when it has a positive value, else the
   * window the caller configured, else what the catalog copy on disk lists. Absent means "keep the
   * session's own default".
   */
  contextWindow?: number;
  /**
   * The reasoning levels the resolved model was said to have, when its entry names any. A saved
   * effort outside them is not sent; absent means the model was not said to lack any.
   */
  efforts?: ReasoningEffort[];
  /**
   * Whether the resolved model was said to refuse being told not to reason. Only an explicit
   * `false` means a session may never choose `off`; absent means it may.
   */
  reasoningOff?: boolean;
  /** Profile's session-affinity header mode (`auto` when unset). */
  sessionAffinity?: SessionAffinityMode;
  promptCacheKey?: SessionAffinityMode;
  /**
   * The reply's output limit as the harness plans with it: the profile entry's own figure, else
   * what the public catalog lists for the model. It sizes the prompt's limit statement, the
   * compaction reserve and the required `max_tokens` of the Anthropic wire. It is not what the
   * Chat and Responses wires send; see `declaredMaxOutput`.
   */
  maxOutput?: number;
  /**
   * The output limit this profile's own entry states, and the only one sent as `max_tokens` /
   * `max_output_tokens` on the Chat and Responses wires. The catalog's figure describes the model
   * in general, not what this endpoint accepts: a relay that caps the field lower refuses every
   * request that carries a number it never declared.
   */
  declaredMaxOutput?: number;
  /**
   * Whether the model entry lets the provider search the web on its own side. Absent or false
   * leaves the request unchanged.
   */
  nativeSearch?: boolean;
}

function nonEmpty(value: string | undefined): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function modelOf(
  profile: ProviderProfile,
  requested: string | undefined,
  fallback: string,
  preferDefaultModel = false,
): string {
  const models = profile.models ?? [];
  const requestedId = nonEmpty(requested);
  const defaultModel = nonEmpty(profile.defaultModel);
  // A default the profile disabled must never be sent, whichever branch would otherwise pick it.
  const usableDefault = defaultModel !== undefined
    && !models.some((model) => model.id === defaultModel && model.enabled === false)
    ? defaultModel
    : undefined;
  if (preferDefaultModel && usableDefault !== undefined) {
    return usableDefault;
  }
  if (requestedId !== undefined) {
    // An explicitly named model that the profile marks disabled is refused
    // rather than sent: the user asked for a model they turned off.
    if (models.some((model) => model.id === requestedId && model.enabled === false)) {
      throw new Error(
        `Model "${requestedId}" is disabled for provider "${profile.id}"; enable it or pick another model.`,
      );
    }
    return requestedId;
  }
  return (
    usableDefault ??
    models.find((model) => model.enabled !== false)?.id ??
    fallback
  );
}

/** The context window of the resolved model, when the profile carries one. */
function contextWindowOf(profile: ProviderProfile, model: string): number | undefined {
  const entry = profile.models?.find((row) => row.id === model);
  return entry?.contextWindow !== undefined && entry.contextWindow > 0
    ? entry.contextWindow
    : undefined;
}

/**
 * The window the public catalog already on disk lists for this model. A profile entry that names
 * no window used to leave a session without one, so its context meter and its compaction had
 * nothing to measure against, while the settings page showed a window from the same catalog.
 * The copy is read once per process and then kept in memory; a model the catalog does not list
 * still resolves without a window.
 */
function catalogWindowOf(home: string, model: string): number | undefined {
  const answer = lookupModelCached(home, model);
  return answer.found ? answer.contextWindow : undefined;
}

/**
 * The reasoning levels the resolved model was said to have. An empty array is a
 * real answer (the model has none); `undefined` means the profile said nothing.
 */
function effortsOf(profile: ProviderProfile, model: string): ReasoningEffort[] | undefined {
  const efforts = profile.models?.find((row) => row.id === model)?.efforts;
  return Array.isArray(efforts) ? [...efforts] : undefined;
}

/** Whether the resolved model was said to refuse being told not to reason; only `false` is kept. */
function reasoningOffOf(profile: ProviderProfile, model: string): boolean | undefined {
  const off = profile.models?.find((row) => row.id === model)?.reasoningOff;
  return off === false ? false : undefined;
}

/** The resolved model's output limit, when its own entry carries one. */
export function maxOutputOf(profile: ProviderProfile, model: string): number | undefined {
  const limit = profile.models?.find((row) => row.id === model)?.maxOutput;
  return typeof limit === "number" && limit > 0 ? limit : undefined;
}

/**
 * The output limit the public catalog already on disk lists for this model. A profile entry that
 * names none used to leave the Anthropic wire to send a small fixed default, which capped a reply
 * at a few hundred lines of code without saying so; the catalog's figure is the model's own.
 */
function catalogOutputOf(home: string, model: string): number | undefined {
  const answer = lookupModelCached(home, model);
  return answer.found ? answer.maxOutput : undefined;
}

/** The resolved model's native-search flag, when its own entry declares one. */
function nativeSearchOf(profile: ProviderProfile, model: string): boolean | undefined {
  const flag = profile.models?.find((row) => row.id === model)?.nativeSearch;
  return typeof flag === "boolean" ? flag : undefined;
}

function keyOf(
  home: string,
  profile: ProviderProfile,
  env: NodeJS.ProcessEnv,
): { apiKey: string | null; keySource: KeySource } {
  const ref = profile.keyRef === undefined ? null : parseKeyRef(profile.keyRef);
  if (!ref) return { apiKey: null, keySource: "none" };
  if (ref.kind === "env") {
    const value = nonEmpty(env[ref.name]);
    return value === undefined
      ? { apiKey: null, keySource: "none" }
      : { apiKey: value, keySource: "env" };
  }
  // `store:<id>` must be this provider's own entry; `readKey` enforces the
  // same rule, checked here too so a foreign reference never contributes key.
  if (ref.id !== profile.id) return { apiKey: null, keySource: "none" };
  const value = readKey(home, profile.id);
  return value === null
    ? { apiKey: null, keySource: "none" }
    : { apiKey: value, keySource: "store" };
}

function fromProfile(
  input: ResolveProviderInput,
  profile: ProviderProfile,
  env: NodeJS.ProcessEnv,
  fallbackModel: string,
  configuredWindow: number,
): ResolvedProvider {
  // A signed-in profile holds no key at all: the request path fetches a fresh token, so the
  // resolved shape says "no key" and names the login instead of pretending one is missing.
  const signedIn = profile.auth === "oauth" && profile.oauth !== undefined;
  const { apiKey, keySource } = signedIn
    ? { apiKey: null, keySource: "none" as KeySource }
    : keyOf(input.home, profile, env);
  const model = modelOf(profile, input.model, fallbackModel, input.preferDefaultModel === true);
  const resolved: ResolvedProvider = {
    providerId: profile.id,
    protocol: profile.protocol,
    apiBase: profile.apiBase,
    apiKey,
    model,
    keySource,
  };
  if (signedIn) {
    resolved.oauth = { home: input.home, descriptor: profile.oauth as OAuthDescriptor };
  }
  if (profile.sessionAffinity) resolved.sessionAffinity = profile.sessionAffinity;
  if (profile.promptCacheKey) resolved.promptCacheKey = profile.promptCacheKey;
  // The model's own window, then the window the person configured, then what the catalog lists.
  // A configured default is a deliberate choice and outranks a catalog entry; the catalog only
  // answers for a model nothing else said anything about.
  const contextWindow = contextWindowOf(profile, model)
    ?? (configuredWindow > 0 ? configuredWindow : undefined)
    ?? catalogWindowOf(input.home, model);
  if (contextWindow !== undefined) resolved.contextWindow = contextWindow;
  const efforts = effortsOf(profile, model);
  if (efforts !== undefined) resolved.efforts = efforts;
  const reasoningOff = reasoningOffOf(profile, model);
  if (reasoningOff !== undefined) resolved.reasoningOff = reasoningOff;
  // The model's own limit, then what the catalog lists: a profile entry that names none must not
  // leave the wire to guess a small one. Only the entry's own figure is sent on the Chat and
  // Responses wires (`declaredMaxOutput`); the catalog's is for planning and for the Anthropic
  // wire's required field.
  const declaredMaxOutput = maxOutputOf(profile, model);
  const maxOutput = declaredMaxOutput ?? catalogOutputOf(input.home, model);
  if (maxOutput !== undefined) resolved.maxOutput = maxOutput;
  if (declaredMaxOutput !== undefined) resolved.declaredMaxOutput = declaredMaxOutput;
  const nativeSearch = nativeSearchOf(profile, model);
  if (nativeSearch !== undefined) resolved.nativeSearch = nativeSearch;
  return resolved;
}

function legacy(
  input: ResolveProviderInput,
  env: NodeJS.ProcessEnv,
  cfg: ReturnType<typeof loadConfig>,
  withKey: boolean,
): ResolvedProvider {
  const legacyKey = withKey && cfg.apiKeyEnv ? nonEmpty(env[cfg.apiKeyEnv]) : undefined;
  return {
    providerId: null,
    protocol: "openai-chat",
    apiBase: nonEmpty(input.fallback?.apiBase) ?? cfg.apiBase,
    apiKey: legacyKey ?? null,
    model: nonEmpty(input.model) ?? nonEmpty(input.fallback?.model) ?? cfg.model,
    keySource: legacyKey === undefined ? "none" : "env",
  };
}

export function resolveProvider(input: ResolveProviderInput): ResolvedProvider {
  const env = input.env ?? process.env;
  const cfg = loadConfig();
  const explicitId = nonEmpty(input.providerId);

  if (explicitId !== undefined) {
    const explicit = getProvider(input.home, explicitId);
    if (!explicit) {
      // A row that exists but cannot be read must not fall through to another provider: that would
      // send the prompt, and that provider's key, to an endpoint the user did not choose.
      if (unreadableProviderIds(input.home).includes(explicitId)) {
        throw new Error(`Provider "${explicitId}" cannot be read from ${providersPath(input.home)}; fix the row or pick another provider.`);
      }
      // Deliberately no key: an unknown id must not borrow the default
      // provider's (or the legacy environment variable's) credentials.
      return legacy(input, env, cfg, false);
    }
    // A disabled profile is never silently replaced by another one.
    if (explicit.enabled === false) {
      throw new Error(`Provider "${explicit.id}" is disabled; enable it or pick another provider.`);
    }
    return fromProfile(input, explicit, env, nonEmpty(input.fallback?.model) ?? cfg.model, input.fallback?.contextWindow ?? cfg.contextWindow);
  }

  const providers = listProviders(input.home);
  if (providers.length === 0) {
    // Rows that are present but unreadable leave nothing to use; the legacy default gateway and its
    // environment key would then receive a prompt the user never sent there.
    if (unreadableProviderIds(input.home).length > 0) {
      throw new Error(`No readable provider in ${providersPath(input.home)}; fix or remove the invalid rows.`);
    }
    return legacy(input, env, cfg, true);
  }
  // Disabled profiles are skipped, including a pinned one. When every profile
  // is disabled the call fails instead of falling back to the legacy gateway:
  // that gateway would receive a prompt the user disabled every provider for.
  const usable = providers.filter((row) => row.enabled !== false);
  const selected = usable.find((row) => row.pinned === true) ?? usable[0];
  if (!selected) {
    throw new Error(
      `All providers in ${providersPath(input.home)} are disabled; enable one or add a provider.`,
    );
  }
  return fromProfile(input, selected, env, nonEmpty(input.fallback?.model) ?? cfg.model, input.fallback?.contextWindow ?? cfg.contextWindow);
}
