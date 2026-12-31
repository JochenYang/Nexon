/**
 * MCP OAuth for managed connectors.
 *
 * The v2 MCP client SDK owns discovery, dynamic client registration and PKCE; this module owns
 * what must survive across restarts and what must not leak:
 * - the grant (tokens, client registration, PKCE verifier, discovery) is stored in the credential
 *   store under a per-instance namespace and bound to the instance, its endpoint and client id;
 * - every write of a grant is gated on the instance still existing: a disconnect deletes the grant
 *   and bumps a per-instance generation, so a refresh or authorization that finishes afterwards
 *   can no longer write a token back (the old code silently recreated the grant);
 * - the callback runs on a temporary 127.0.0.1 listener (never the app's own web service, which
 *   has a random port and SameSite=Strict cookies).
 */
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { UnauthorizedError, auth, extractWWWAuthenticateParams } from "@modelcontextprotocol/client";
import type {
  AuthProvider,
  OAuthClientInformationContext,
  OAuthClientMetadata,
  OAuthClientProvider,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";

import { deleteStoredSecret, getStoredSecret, putStoredSecret } from "../providers/store.js";
import { connectorCredentialRef } from "./store.js";

const FLOW_TIMEOUT_MS = 5 * 60 * 1000;

export interface ConnectorGrant {
  instanceId: string;
  connectorId: string;
  /** Endpoint the grant was issued for; a changed endpoint must not reuse it. */
  endpoint: string;
  clientId?: string;
  tokens?: StoredOAuthTokens;
  clientInformation?: StoredOAuthClientInformation;
  codeVerifier?: string;
  issuer?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readConnectorGrant(home: string, instanceId: string): ConnectorGrant | null {
  const raw = getStoredSecret(home, connectorCredentialRef(instanceId));
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    if (typeof parsed.instanceId !== "string" || typeof parsed.connectorId !== "string") return null;
    if (typeof parsed.endpoint !== "string") return null;
    return parsed as unknown as ConnectorGrant;
  } catch {
    return null;
  }
}

export function writeConnectorGrant(home: string, grant: ConnectorGrant): void {
  putStoredSecret(home, connectorCredentialRef(grant.instanceId), JSON.stringify(grant));
}

export function deleteConnectorGrant(home: string, instanceId: string): boolean {
  return deleteStoredSecret(home, connectorCredentialRef(instanceId));
}

/** Serializes refreshes per instance so a rotating refresh token is not raced by two 401s. */
const refreshLocks = new Map<string, Promise<void>>();

export function withConnectorRefreshLock<T>(instanceId: string, fn: () => Promise<T>, home?: string): Promise<T> {
  const key = home === undefined ? instanceId : `${home}\u0000${instanceId}`;
  const previous = refreshLocks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  refreshLocks.set(key, tail);
  void tail.finally(() => {
    if (refreshLocks.get(key) === tail) refreshLocks.delete(key);
  });
  return run;
}

/**
 * A transport-facing AuthProvider that refreshes through `auth()` under the per-instance lock.
 * Passing the raw OAuthClientProvider lets the SDK run its own un-serialized refresh on 401.
 */
export function connectorAuthProvider(home: string, provider: ConnectorOAuthProvider): AuthProvider {
  return {
    token: async () => provider.tokens()?.access_token,
    onUnauthorized: async (ctx) => {
      // Single-flight: remember the token pair this 401 was answered for; a request that queued
      // behind another refresh finds the pair already changed and reuses the new token instead of
      // refreshing again (a rotating refresh token would otherwise be spent N times).
      const before = provider.tokens();
      await withConnectorRefreshLock(
        provider.connectorInstanceId,
        async () => {
          const current = provider.tokens();
          if (
            current !== undefined
            && (current.access_token !== before?.access_token || current.refresh_token !== before?.refresh_token)
          ) {
            return;
          }
          const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(ctx.response);
          const result = await auth(provider, {
            serverUrl: ctx.serverUrl,
            resourceMetadataUrl,
            scope,
            fetchFn: ctx.fetchFn,
          });
          if (result !== "AUTHORIZED") throw new UnauthorizedError();
        },
        home,
      );
    },
  };
}

/**
 * Per-instance generation. A disconnect or a new authorization increments it; a provider created
 * before that point remembers the generation it started with and refuses every later write. This
 * is what stops a late refresh or a cancelled callback from re-creating a deleted grant.
 */
const instanceGenerations = new Map<string, number>();

function generationKey(home: string, instanceId: string): string {
  return `${home}\u0000${instanceId}`;
}

export function connectorGeneration(home: string, instanceId: string): number {
  return instanceGenerations.get(generationKey(home, instanceId)) ?? 0;
}

/** Invalidates every provider created before this call without deleting existing tokens. */
export function bumpConnectorGeneration(home: string, instanceId: string): void {
  instanceGenerations.set(generationKey(home, instanceId), connectorGeneration(home, instanceId) + 1);
}

/** Invalidates every provider created before this call and deletes the stored grant. */
export function revokeConnectorGrant(home: string, instanceId: string): boolean {
  bumpConnectorGeneration(home, instanceId);
  return deleteConnectorGrant(home, instanceId);
}

/** Loopback listener that accepts one authorization code; state is checked before the code. */
function waitForCallback(
  server: http.Server,
  state: string,
  signal: AbortSignal,
): Promise<{ code: string; iss?: string }> {
  return new Promise<{ code: string; iss?: string }>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => done(new Error("连接授权超时")), FLOW_TIMEOUT_MS);
    const onAbort = (): void => done(new Error("连接授权已取消"));
    const cleanup = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      server.removeListener("request", onRequest);
    };
    const done = (err: Error | null, result?: { code: string; iss?: string }): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(result ?? { code: "" });
    };
    const reply = (res: http.ServerResponse, ok: boolean, status: number): void => {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><meta charset="utf-8"><title>Nexon</title><body style="font-family:system-ui;padding:40px">` +
          (ok ? "授权完成，可以关闭此页面并回到 Nexon。" : "授权未完成，请回到 Nexon 重试。") +
          "</body>",
      );
    };
    const onRequest = (req: http.IncomingMessage, res: http.ServerResponse): void => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/callback") {
        reply(res, false, 404);
        return;
      }
      if (url.searchParams.get("state") !== state) {
        reply(res, false, 400);
        return;
      }
      if (url.searchParams.get("error") !== null) {
        reply(res, false, 400);
        done(new Error("授权被拒绝"));
        return;
      }
      const code = url.searchParams.get("code");
      if (!code) {
        reply(res, false, 400);
        done(new Error("授权未返回 code"));
        return;
      }
      reply(res, true, 200);
      const iss = url.searchParams.get("iss") ?? undefined;
      done(null, { code, ...(iss ? { iss } : {}) });
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    server.on("request", onRequest);
  });
}

/**
 * The provider the v2 client transport talks to. One instance per connector instance; a grant
 * written by a different endpoint or client id is refused rather than silently reused.
 */
export class ConnectorOAuthProvider implements OAuthClientProvider {
  private readonly home: string;
  private readonly instanceId: string;
  private readonly connectorId: string;
  private readonly endpoint: string;
  private readonly clientId?: string;
  private readonly scope?: string;
  private readonly stateValue: string;
  /** Generation at construction; a later disconnect makes every save a no-op. */
  private readonly startGeneration: number;
  private pendingVerifier?: string;
  private authorizationUrl?: string;

  constructor(opts: {
    home: string;
    instanceId: string;
    connectorId: string;
    endpoint: string;
    clientId?: string;
    scope?: string;
    redirectUrl: string;
  }) {
    this.home = opts.home;
    this.instanceId = opts.instanceId;
    this.connectorId = opts.connectorId;
    this.endpoint = opts.endpoint;
    this.clientId = opts.clientId;
    this.scope = opts.scope;
    this.stateValue = crypto.randomBytes(16).toString("hex");
    this.redirectUri = opts.redirectUrl;
    this.startGeneration = connectorGeneration(opts.home, opts.instanceId);
  }

  private readonly redirectUri: string;
  private redirectUrlValue?: string;

  get redirectUrl(): string | URL | undefined {
    return this.redirectUrlValue ?? this.redirectUri;
  }

  setRedirectUrl(value: string): void {
    this.redirectUrlValue = value;
  }

  /** True while no disconnect happened since this provider was created. */
  private stillValid(): boolean {
    return connectorGeneration(this.home, this.instanceId) === this.startGeneration;
  }

  get connectorInstanceId(): string {
    return this.instanceId;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      redirect_uris: [this.redirectUrlValue ?? this.redirectUri],
      client_name: "Nexon",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(this.scope ? { scope: this.scope } : {}),
    };
  }

  state(): string {
    return this.stateValue;
  }

  private grant(): ConnectorGrant | null {
    if (!this.stillValid()) return null;
    const grant = readConnectorGrant(this.home, this.instanceId);
    if (!grant) return null;
    // A grant issued for another endpoint/client is not reusable: that is a credential mix-up.
    if (grant.endpoint !== this.endpoint) return null;
    if (this.clientId && grant.clientId && grant.clientId !== this.clientId) return null;
    return grant;
  }

  clientInformation(_ctx?: OAuthClientInformationContext): StoredOAuthClientInformation | undefined {
    // A pre-registered client id still uses the stored registration for its secret/issuer.
    const stored = this.grant()?.clientInformation;
    if (this.clientId) {
      return stored && stored.client_id === this.clientId
        ? stored
        : ({ client_id: this.clientId } as StoredOAuthClientInformation);
    }
    return stored;
  }

  saveClientInformation(info: StoredOAuthClientInformation, _ctx?: OAuthClientInformationContext): void {
    if (!this.stillValid()) return;
    const grant = this.grant() ?? this.emptyGrant();
    grant.clientInformation = info;
    writeConnectorGrant(this.home, grant);
  }

  tokens(): StoredOAuthTokens | undefined {
    return this.grant()?.tokens;
  }

  saveTokens(tokens: StoredOAuthTokens): void {
    if (!this.stillValid()) return;
    const grant = this.grant() ?? this.emptyGrant();
    grant.tokens = tokens;
    if (tokens.issuer) grant.issuer = tokens.issuer;
    writeConnectorGrant(this.home, grant);
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    this.authorizationUrl = authorizationUrl.toString();
  }

  saveCodeVerifier(codeVerifier: string): void {
    if (!this.stillValid()) return;
    this.pendingVerifier = codeVerifier;
    const grant = this.grant() ?? this.emptyGrant();
    grant.codeVerifier = codeVerifier;
    writeConnectorGrant(this.home, grant);
  }

  codeVerifier(): string {
    return this.pendingVerifier ?? this.grant()?.codeVerifier ?? "";
  }

  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    if (!this.stillValid()) return;
    const grant = this.grant();
    if (!grant) return;
    if (scope === "all") {
      revokeConnectorGrant(this.home, this.instanceId);
      return;
    }
    if (scope === "client") delete grant.clientInformation;
    if (scope === "tokens") delete grant.tokens;
    if (scope === "verifier") {
      delete grant.codeVerifier;
      this.pendingVerifier = undefined;
    }
    writeConnectorGrant(this.home, grant);
  }

  /** The URL the SDK asked us to send the person to, if it produced one. */
  takeAuthorizationUrl(): string | undefined {
    const url = this.authorizationUrl;
    this.authorizationUrl = undefined;
    return url;
  }

  private emptyGrant(): ConnectorGrant {
    return {
      instanceId: this.instanceId,
      connectorId: this.connectorId,
      endpoint: this.endpoint,
      ...(this.clientId ? { clientId: this.clientId } : {}),
    };
  }
}

export interface StartConnectorOAuthOptions {
  home: string;
  instanceId: string;
  connectorId: string;
  endpoint: string;
  clientId?: string;
  scope?: string;
  /** Called with the authorization URL so the page can open it in a browser. */
  openUrl?: (url: string) => void;
  /** Called once the callback's code was exchanged and the grant was saved. */
  onAuthorized?: () => void;
}

/** The authorization flow currently waiting for a callback, per home+instance. */
const activeFlows = new Map<string, { token: object; abort: () => void }>();

/**
 * Run one authorization round trip on a temporary loopback listener: `auth()` runs discovery and
 * dynamic client registration and yields the authorization URL; the callback's code is exchanged
 * by a second `auth()` call, which saves the tokens into the instance's grant. The listener is
 * closed on any failure, and the returned `cancel` aborts a pending callback and invalidates the
 * provider so no late token write can land.
 */
export async function startConnectorAuthorization(
  opts: StartConnectorOAuthOptions,
): Promise<{ state: "waiting"; authorizationUrl: string; cancel: () => void }> {
  const flowKey = generationKey(opts.home, opts.instanceId);
  const server = http.createServer();
  const controller = new AbortController();
  const closeServer = (): void => {
    controller.abort();
    server.closeAllConnections?.();
    server.close();
  };
  // Register this flow before the first await: a concurrent connect replaces the previous flow at
  // once, and a late discovery answer from a replaced flow must not overwrite the newer one.
  activeFlows.get(flowKey)?.abort();
  // A new authorization invalidates every in-flight refresh/provider from before it, so an old
  // refresh that finishes later cannot overwrite the new account's tokens. The previous grant
  // stays in place until the new one is saved (a failed attempt does not log the person out).
  bumpConnectorGeneration(opts.home, opts.instanceId);
  const myGeneration = connectorGeneration(opts.home, opts.instanceId);
  const flowToken = {};
  const isCurrentFlow = (): boolean => activeFlows.get(flowKey)?.token === flowToken;
  const closeFlow = (): void => {
    closeServer();
    if (isCurrentFlow()) activeFlows.delete(flowKey);
  };
  activeFlows.set(flowKey, { token: flowToken, abort: closeFlow });
  let port = 0;
  try {
    port = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address() as AddressInfo | null;
        resolve(address?.port ?? 0);
      });
    });
  } catch (err) {
    closeFlow();
    throw err;
  }
  if (!isCurrentFlow()) {
    closeFlow();
    throw new Error("授权已被新的连接或取消替换");
  }
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const provider = new ConnectorOAuthProvider({
    home: opts.home,
    instanceId: opts.instanceId,
    connectorId: opts.connectorId,
    endpoint: opts.endpoint,
    clientId: opts.clientId,
    scope: opts.scope,
    redirectUrl: redirectUri,
  });
  // Discovery + client registration + the redirect URL (the provider records it). Reconnecting
  // always goes through a fresh authorization: a stored refresh token must not skip the page.
  try {
    await auth(provider, { serverUrl: opts.endpoint, scope: opts.scope, forceReauthorization: true });
  } catch (err) {
    closeFlow();
    throw err;
  }
  const authorizationUrl = provider.takeAuthorizationUrl();
  if (!isCurrentFlow()) {
    closeFlow();
    throw new Error("授权已被新的连接或取消替换");
  }
  if (!authorizationUrl) {
    closeFlow();
    throw new Error("该服务没有返回授权地址");
  }
  opts.openUrl?.(authorizationUrl);
  void (async () => {
    try {
      const callback = await waitForCallback(server, provider.state(), controller.signal);
      // The exchange writes tokens under the same per-instance lock as refreshes, and only while
      // the instance generation is unchanged (a later connect or disconnect makes it a no-op).
      await withConnectorRefreshLock(
        opts.instanceId,
        async () => {
          await auth(provider, {
            serverUrl: opts.endpoint,
            authorizationCode: callback.code,
            ...(callback.iss ? { iss: callback.iss } : {}),
          });
        },
        opts.home,
      );
      if (isCurrentFlow() && readConnectorGrant(opts.home, opts.instanceId)?.tokens !== undefined) {
        opts.onAuthorized?.();
      }
    } catch {
      // The caller reads state from the credential store; a cancelled or refused flow writes nothing.
    } finally {
      closeFlow();
    }
  })();
  return {
    state: "waiting",
    authorizationUrl,
    cancel: () => {
      closeFlow();
      // Cancel only stops this flow from writing; it must not delete an already-valid grant, and
      // a stale cancel must not invalidate a newer flow that replaced this one.
      if (connectorGeneration(opts.home, opts.instanceId) === myGeneration) {
        bumpConnectorGeneration(opts.home, opts.instanceId);
      }
    },
  };
}
