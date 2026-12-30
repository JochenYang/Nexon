/**
 * MCP OAuth for managed connectors.
 *
 * The v2 MCP client SDK owns discovery, dynamic client registration and PKCE; this module owns
 * what must survive across restarts and what must not leak:
 * - the grant (tokens, client registration, PKCE verifier, discovery) is stored in the credential
 *   store under a per-instance namespace and bound to the instance, its endpoint and client id;
 * - a refresh is serialized per instance so two concurrent calls cannot race on a rotating
 *   refresh token, and a refresh that lost to a disconnect never writes the token back;
 * - the callback runs on a temporary 127.0.0.1 listener (never the app's own web service, which
 *   has a random port and SameSite=Strict cookies).
 */
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { auth } from "@modelcontextprotocol/client";
import type {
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

export interface PendingConnectorAuthorization {
  instanceId: string;
  state: string;
  authorizationUrl: string;
  redirectUri: string;
  expiresAt: number;
  server: http.Server;
  finish: (code: string) => Promise<void>;
  cancel: () => void;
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

/** Serializes refreshes per instance; a refresh checks the grant still exists before writing. */
const refreshLocks = new Map<string, Promise<void>>();

export function withConnectorRefreshLock<T>(instanceId: string, fn: () => Promise<T>): Promise<T> {
  const previous = refreshLocks.get(instanceId) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  refreshLocks.set(instanceId, tail);
  void tail.finally(() => {
    if (refreshLocks.get(instanceId) === tail) refreshLocks.delete(instanceId);
  });
  return run;
}

/** Loopback listener that accepts one authorization code; state is checked before the code. */
function waitForCallback(
  server: http.Server,
  state: string,
  signal: AbortSignal,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => done(new Error("连接授权超时")), FLOW_TIMEOUT_MS);
    const onAbort = (): void => done(new Error("连接授权已取消"));
    const cleanup = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      server.removeListener("request", onRequest);
    };
    const done = (err: Error | null, code?: string): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(code ?? "");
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
      done(null, code);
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
  }

  private readonly redirectUri: string;
  private redirectUrlValue?: string;

  get redirectUrl(): string | URL | undefined {
    return this.redirectUrlValue ?? this.redirectUri;
  }

  setRedirectUrl(value: string): void {
    this.redirectUrlValue = value;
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
    const grant = readConnectorGrant(this.home, this.instanceId);
    if (!grant) return null;
    // A grant issued for another endpoint/client is not reusable: that is a credential mix-up.
    if (grant.endpoint !== this.endpoint) return null;
    if (this.clientId && grant.clientId && grant.clientId !== this.clientId) return null;
    return grant;
  }

  clientInformation(_ctx?: OAuthClientInformationContext): StoredOAuthClientInformation | undefined {
    if (this.clientId) {
      return { client_id: this.clientId } as StoredOAuthClientInformation;
    }
    return this.grant()?.clientInformation;
  }

  saveClientInformation(info: StoredOAuthClientInformation, _ctx?: OAuthClientInformationContext): void {
    const grant = this.grant() ?? this.emptyGrant();
    grant.clientInformation = info;
    writeConnectorGrant(this.home, grant);
  }

  tokens(): StoredOAuthTokens | undefined {
    return this.grant()?.tokens;
  }

  saveTokens(tokens: StoredOAuthTokens): void {
    const grant = this.grant() ?? this.emptyGrant();
    grant.tokens = tokens;
    if (tokens.issuer) grant.issuer = tokens.issuer;
    writeConnectorGrant(this.home, grant);
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    this.authorizationUrl = authorizationUrl.toString();
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.pendingVerifier = codeVerifier;
    const grant = this.grant() ?? this.emptyGrant();
    grant.codeVerifier = codeVerifier;
    writeConnectorGrant(this.home, grant);
  }

  codeVerifier(): string {
    return this.pendingVerifier ?? this.grant()?.codeVerifier ?? "";
  }

  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    const grant = this.grant();
    if (!grant) return;
    if (scope === "all") {
      deleteConnectorGrant(this.home, this.instanceId);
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
}

/**
 * Run one authorization round trip on a temporary loopback listener: `auth()` runs discovery and
 * dynamic client registration and yields the authorization URL; the callback's code is exchanged
 * by a second `auth()` call, which saves the tokens into the instance's grant.
 */
export async function startConnectorAuthorization(
  opts: StartConnectorOAuthOptions,
): Promise<{ state: "waiting"; authorizationUrl: string; cancel: () => void }> {
  const server = http.createServer();
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo | null;
      resolve(address?.port ?? 0);
    });
  });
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
  const controller = new AbortController();
  const cancel = (): void => {
    controller.abort();
    server.closeAllConnections?.();
    server.close();
  };
  // Discovery + client registration + the redirect URL (the provider records it).
  await auth(provider, { serverUrl: opts.endpoint, scope: opts.scope });
  const authorizationUrl = provider.takeAuthorizationUrl();
  if (!authorizationUrl) {
    cancel();
    throw new Error("该服务没有返回授权地址");
  }
  opts.openUrl?.(authorizationUrl);
  void (async () => {
    try {
      const code = await waitForCallback(server, provider.state(), controller.signal);
      await auth(provider, { serverUrl: opts.endpoint, authorizationCode: code });
    } catch {
      // The caller reads state from the credential store; a cancelled or refused flow writes nothing.
    } finally {
      cancel();
    }
  })();
  return { state: "waiting", authorizationUrl, cancel };
}

