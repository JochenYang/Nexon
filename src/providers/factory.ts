/**
 * Build the transport that a resolved provider profile names.
 *
 * The profile decides the protocol; the resolved key is passed explicitly so a
 * stored credential is used (and a profile without a key never borrows an
 * environment variable or another provider's key). An unknown protocol fails
 * closed: falling back to Chat Completions would send the request to a shape
 * the profile did not ask for.
 *
 * A signed-in profile has no key: its token is fetched per call, so a token that
 * expired while the app was open is refreshed before the request rather than
 * surfacing as a 401 the person has to fix by hand.
 */

import {
  FallbackProvider,
  OpenAIChatProvider,
  OpenAIJsonProvider,
  type ChatOpts,
  type Provider,
} from "../provider.js";
import type { ChatMessage, Config, ModelReply } from "../types.js";
import { AnthropicProvider } from "./anthropic.js";
import { GoogleGenerativeAIProvider } from "./google.js";
import { GoogleInteractionsProvider } from "./google-interactions.js";
import { getOAuthAccessToken, oauthAccountId, oauthTransportOverrides } from "./oauth.js";
import type { OAuthDescriptor } from "./oauth-types.js";
import type { ResolvedProvider } from "./resolve.js";
import { OpenAIResponsesProvider } from "./responses.js";
import { resolveSessionAffinityHeaders } from "./session-affinity.js";

/** Wraps a provider so each call carries the right session-affinity header for the resolved target. */
function withSessionAffinity(inner: Provider, resolved: ResolvedProvider): Provider {
  if (resolved.sessionAffinity === "off") return inner;
  return {
    get searchesItself() {
      return inner.searchesItself;
    },
    get promptCache() {
      return inner.promptCache;
    },
    async chat(messages: ChatMessage[], tools: unknown[], cfg: Config, onEvent?: (e: unknown) => void, opts?: ChatOpts): Promise<ModelReply> {
      const affinity = resolveSessionAffinityHeaders({
        apiBase: resolved.apiBase, providerId: resolved.providerId, mode: resolved.sessionAffinity, sessionId: opts?.cacheKey,
      });
      if (!Object.keys(affinity).length) return inner.chat(messages, tools, cfg, onEvent, opts);
      return inner.chat(messages, tools, cfg, onEvent, { ...opts, headers: { ...opts?.headers, ...affinity } });
    },
  };
}

/** A signed-in profile's login: where its token lives and how to refresh one that expired. */
interface OAuthLogin {
  home: string;
  descriptor: OAuthDescriptor;
}

/**
 * A profile that signs in with an account. Every call fetches the token it must send (refreshing
 * one that is about to expire) and builds the wire transport for that token; the transport is kept
 * per token so a provider that disables its own server-side search stays disabled for the whole
 * token's lifetime.
 */
class OAuthBackedProvider implements Provider {
  private readonly resolved: ResolvedProvider;
  private readonly oauth: OAuthLogin;
  /** The transport built for one token, with the token it was built from. */
  private cached: { token: string; provider: Provider } | null = null;

  constructor(resolved: ResolvedProvider, oauth: OAuthLogin) {
    this.resolved = resolved;
    this.oauth = oauth;
  }

  /**
   * The inner transport's own answer once it exists: a provider that refused its server-side
   * search stops claiming one, and the agent's built-in search comes back. Until then it is
   * derived from the protocol, since only the Messages and Responses wires can search remotely.
   */
  get searchesItself(): boolean {
    if (this.cached) return this.cached.provider.searchesItself === true;
    return this.resolved.nativeSearch === true && this.resolved.protocol !== "openai-chat";
  }

  /** The token does not change how a provider caches a prompt, so this is the protocol's rule. */
  get promptCache(): "explicit" | "automatic" {
    return this.resolved.protocol === "anthropic" ? "explicit" : "automatic";
  }

  async chat(
    messages: ChatMessage[],
    tools: unknown[],
    cfg: Config,
    onEvent?: (e: unknown) => void,
    opts?: ChatOpts,
  ): Promise<ModelReply> {
    const providerId = this.resolved.providerId;
    if (!providerId) throw new Error("This provider has no id to read a token for.");
    // A failure here names no token: the token module redacts every message it produces.
    const token = await getOAuthAccessToken(this.oauth.home, providerId, this.oauth.descriptor);
    return this.providerFor(token).chat(messages, tools, cfg, onEvent, opts);
  }

  /** The wire transport for one token: the account's own host and client identity, then the key. */
  private providerFor(token: string): Provider {
    if (this.cached && this.cached.token === token) return this.cached.provider;
    const accountId = this.resolved.providerId
      ? oauthAccountId(this.oauth.home, this.resolved.providerId)
      : undefined;
    const overrides = oauthTransportOverrides(this.oauth.descriptor, token, this.resolved.apiBase, accountId);
    const baseUrl = overrides.apiBase;
    const headers = overrides.headers;
    const resolved = this.resolved;
    let provider: Provider;
    switch (resolved.protocol) {
      case "openai-chat":
        provider = new FallbackProvider(
          new OpenAIChatProvider({
            apiKey: token,
            baseUrl,
            model: resolved.model,
            maxOutput: resolved.declaredMaxOutput,
            ...(resolved.promptCacheKey ? { promptCacheKey: resolved.promptCacheKey } : {}),
            ...(headers ? { extraHeaders: headers } : {}),
          }),
          new OpenAIJsonProvider({
            apiKey: token,
            baseUrl,
            model: resolved.model,
            maxOutput: resolved.declaredMaxOutput,
            ...(resolved.promptCacheKey ? { promptCacheKey: resolved.promptCacheKey } : {}),
            ...(headers ? { extraHeaders: headers } : {}),
          }),
        );
        break;
      case "anthropic":
        provider = new AnthropicProvider({
          apiKey: token,
          baseUrl,
          model: resolved.model,
          maxOutput: resolved.maxOutput,
          nativeSearch: resolved.nativeSearch === true,
          // A subscription token is a bearer credential; x-api-key is for API keys.
          authScheme: "bearer",
        });
        break;
      case "openai-responses":
        provider = new OpenAIResponsesProvider({
          apiKey: token,
          baseUrl,
          model: resolved.model,
          maxOutput: resolved.declaredMaxOutput,
          nativeSearch: resolved.nativeSearch === true,
          ...(resolved.promptCacheKey ? { promptCacheKey: resolved.promptCacheKey } : {}),
          ...(this.oauth.descriptor.contract === "openai-codex" ? { codex: true } : {}),
          ...(headers ? { extraHeaders: headers } : {}),
        });
        break;
      case "google-generative-ai":
        provider = new GoogleGenerativeAIProvider({
          apiKey: token,
          baseUrl,
          model: resolved.model,
          maxOutput: resolved.declaredMaxOutput,
          authScheme: "bearer",
          ...(headers ? { extraHeaders: headers } : {}),
        });
        break;
      case "google-interactions":
        provider = new GoogleInteractionsProvider({
          apiKey: token,
          baseUrl,
          model: resolved.model,
          maxOutput: resolved.declaredMaxOutput,
          ...(headers ? { extraHeaders: headers } : {}),
        });
        break;
      default: {
        const protocol: never = resolved.protocol;
        throw new Error(`Unsupported provider protocol: ${String(protocol)}`);
      }
    }
    this.cached = { token, provider };
    return provider;
  }
}

function bareProviderForResolved(resolved: ResolvedProvider): Provider {
  if (resolved.oauth) return new OAuthBackedProvider(resolved, resolved.oauth);
  const key = resolved.apiKey;
  switch (resolved.protocol) {
    case "openai-chat":
      // Chat first, then the non-streaming JSON shape when a relay dislikes SSE. The output limit
      // is optional here, so only a figure this profile's own entry states is sent: the catalog's
      // is about the model in general, and an endpoint that caps the field lower refuses it.
      return new FallbackProvider(
        new OpenAIChatProvider({ apiKey: key, baseUrl: resolved.apiBase, model: resolved.model, maxOutput: resolved.declaredMaxOutput, ...(resolved.promptCacheKey ? { promptCacheKey: resolved.promptCacheKey } : {}) }),
        new OpenAIJsonProvider({ apiKey: key, baseUrl: resolved.apiBase, model: resolved.model, maxOutput: resolved.declaredMaxOutput, ...(resolved.promptCacheKey ? { promptCacheKey: resolved.promptCacheKey } : {}) }),
      );
    case "anthropic":
      // The wire requires `max_tokens`, so the planned figure is used: the entry's own, else the
      // catalog's, else the provider's default.
      return new AnthropicProvider({
        apiKey: key,
        baseUrl: resolved.apiBase,
        model: resolved.model,
        maxOutput: resolved.maxOutput,
        nativeSearch: resolved.nativeSearch === true,
      });
    case "openai-responses":
      return new OpenAIResponsesProvider({
        apiKey: key,
        baseUrl: resolved.apiBase,
        model: resolved.model,
        maxOutput: resolved.declaredMaxOutput,
        nativeSearch: resolved.nativeSearch === true,
        ...(resolved.promptCacheKey ? { promptCacheKey: resolved.promptCacheKey } : {}),
      });
    case "google-generative-ai":
      return new GoogleGenerativeAIProvider({
        apiKey: key,
        baseUrl: resolved.apiBase,
        model: resolved.model,
        maxOutput: resolved.declaredMaxOutput,
      });
    case "google-interactions":
      return new GoogleInteractionsProvider({
        apiKey: key,
        baseUrl: resolved.apiBase,
        model: resolved.model,
        maxOutput: resolved.declaredMaxOutput,
      });
    default: {
      // The union is closed, so this is only reachable with data that bypassed
      // validation (a hand-built object or a corrupt store read).
      const protocol: never = resolved.protocol;
      throw new Error(`Unsupported provider protocol: ${String(protocol)}`);
    }
  }
}

export function providerForResolved(resolved: ResolvedProvider): Provider {
  const inner = bareProviderForResolved(resolved);
  return resolved.protocol === "openai-chat"
    || resolved.protocol === "openai-responses"
    || resolved.protocol === "anthropic"
    ? withSessionAffinity(inner, resolved)
    : inner;
}
