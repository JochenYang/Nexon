/**
 * OAuth contracts for GitHub, Gitee and CNB.
 *
 * Endpoints are fixed official origins; callers cannot pass a host. GitHub and CNB use the
 * RFC 8628 device flow, Gitee uses authorization code with a loopback callback and refresh
 * tokens. Client secrets stay on the server: they are read from explicit options or environment
 * variables, stored as non-enumerable properties and never included in public descriptors,
 * credential status or error messages.
 *
 * Source notes:
 * - GitHub device flow: POST https://github.com/login/device/code, token at
 *   https://github.com/login/oauth/access_token with `Accept: application/json`.
 * - Gitee OAuth doc (https://gitee.com/api/v5/oauth_doc): authorize/token at gitee.com/oauth/*,
 *   scopes `user_info projects pull_requests issues notes keys hook groups gists enterprises`.
 *   `pull_requests` covers pull requests, `notes` covers comments. Refresh example uses
 *   `grant_type=refresh_token&refresh_token=...`; the token endpoint accepts form fields.
 * - CNB: the public swagger lists per-token permissions `repo-pr:r|rw`, `repo-notes:r|rw`,
 *   `repo-code:r`, `account-profile:r`. The device authorization endpoint
 *   `https://cnb.cool/oauth2/device/auth` and token endpoint `https://cnb.cool/oauth2/token`
 *   (grant_type `urn:ietf:params:oauth:grant-type:device_code`) match the official
 *   `@cnbcool/cnb-cli` client, which sends only `client_id`; scopes are configured on the app.
 */
import { CodeReviewError, platformName } from "./errors.js";
import type { FetchLike, PlatformId } from "./types.js";

export type OAuthFlow = "device-code" | "authorization-code";

export interface OAuthToken {
  accessToken: string;
  refreshToken?: string;
  /** Epoch milliseconds; absent when the platform does not report an expiry. */
  expiresAt?: number;
  scope?: string;
  account?: string;
}

/** What the page may know about a stored credential; never carries a token. */
export interface OAuthCredentialStatus {
  configured: boolean;
  account?: string;
  expiresAt?: number;
}

export interface PlatformOAuthOptions {
  clientId?: string;
  clientSecret?: string;
  redirectPort?: number;
}

export interface PlatformOAuthConfig {
  configured: true;
  platform: PlatformId;
  flow: OAuthFlow;
  clientId: string;
  /** Server-side only and non-enumerable, so JSON serialization never leaks it. */
  clientSecret?: string;
  hasClientSecret: boolean;
  apiBase: string;
  authorizeUrl?: string;
  deviceAuthorizationUrl?: string;
  tokenUrl: string;
  userUrl: string;
  revokeUrl?: string;
  scopes: string;
  redirectPort?: number;
  redirectUri?: string;
}

export interface PlatformOAuthUnconfigured {
  configured: false;
  platform: PlatformId;
  reason: string;
}

export type PlatformOAuthResult = PlatformOAuthConfig | PlatformOAuthUnconfigured;

export interface PublicOAuthDescriptor {
  configured: boolean;
  platform: PlatformId;
  flow?: OAuthFlow;
  clientId?: string;
  hasClientSecret?: boolean;
  scopes?: string;
  redirectUri?: string;
  endpoints?: {
    apiBase: string;
    authorizeUrl?: string;
    deviceAuthorizationUrl?: string;
    tokenUrl: string;
    userUrl: string;
    revokeUrl?: string;
  };
  reason?: string;
}

export interface DeviceFlowStart {
  userCode: string;
  verificationUrl: string;
  /** Sensitive: only the server holds this while polling. Never log or return it to the page. */
  deviceCode: string;
  intervalMs: number;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export interface DevicePollResult {
  status: "pending" | "success" | "error";
  token?: OAuthToken;
  intervalMs?: number;
  error?: string;
}

export interface PollDeviceOptions extends PlatformOAuthOptions {
  /** Current polling interval, used to increase it on `slow_down`. */
  intervalMs?: number;
}

export interface RevokeResult {
  revoked: boolean;
  supported: boolean;
}

interface EndpointSpec {
  apiBase: string;
  authorizeUrl?: string;
  deviceAuthorizationUrl?: string;
  tokenUrl: string;
  userUrl: string;
  revokeUrl?: string;
  scopes: string;
  flow: OAuthFlow;
}

/** Gitee requires the authorize redirect_uri to match the registered app callback exactly. */
export const DEFAULT_REDIRECT_PORT = 53682;

/** Deadline for one OAuth HTTP request; a stalled endpoint surfaces as a network error. */
const REQUEST_TIMEOUT_MS = 30_000;

export const OAUTH_ENDPOINTS: Readonly<Record<PlatformId, EndpointSpec>> = Object.freeze({
  github: {
    apiBase: "https://api.github.com",
    deviceAuthorizationUrl: "https://github.com/login/device/code",
    tokenUrl: "https://github.com/login/oauth/access_token",
    userUrl: "https://api.github.com/user",
    scopes: "repo read:user",
    flow: "device-code",
  },
  gitee: {
    apiBase: "https://gitee.com/api/v5",
    authorizeUrl: "https://gitee.com/oauth/authorize",
    tokenUrl: "https://gitee.com/oauth/token",
    userUrl: "https://gitee.com/api/v5/user",
    // Official Gitee scopes: user_info projects pull_requests issues notes keys hook groups gists
    // enterprises. `pull_requests` reads/writes pull requests; `notes` posts comments; `issues`
    // reads issues and closes/reopens them.
    scopes: "user_info projects pull_requests issues notes",
    flow: "authorization-code",
  },
  cnb: {
    apiBase: "https://api.cnb.cool",
    authorizeUrl: "https://cnb.cool/oauth2/auth",
    deviceAuthorizationUrl: "https://cnb.cool/oauth2/device/auth",
    tokenUrl: "https://cnb.cool/oauth2/token",
    userUrl: "https://api.cnb.cool/user",
    revokeUrl: "https://cnb.cool/oauth2/revoke",
    // Permissions named by the CNB swagger (`repo-pr`, `repo-notes`, `repo-code`, `repo-issue`,
    // `repo-basic-info`, `account-profile`); the device request sends only client_id, so the app's
    // configured scopes decide what the token carries. Issue read/write needs `repo-issue:rw`
    // and reading repository access needs `repo-basic-info:r`.
    scopes: "repo-pr:rw repo-notes:rw repo-issue:rw repo-basic-info:r repo-code:r account-profile:r",
    flow: "device-code",
  },
});

const OFFICIAL_ORIGINS: Record<PlatformId, readonly string[]> = {
  github: ["https://api.github.com", "https://github.com"],
  gitee: ["https://gitee.com"],
  cnb: ["https://api.cnb.cool", "https://cnb.cool"],
};

const PLATFORMS: readonly PlatformId[] = ["github", "gitee", "cnb"];

export function isPlatformId(value: unknown): value is PlatformId {
  return typeof value === "string" && (PLATFORMS as readonly string[]).includes(value);
}

/** Reject any URL that does not use an official https origin for the platform. */
export function assertOfficialUrl(platform: PlatformId, url: string, label = "URL"): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CodeReviewError({
      platform,
      code: "validation",
      message: `${platformName(platform)} ${label} is not a valid URL`,
    });
  }
  if (parsed.protocol !== "https:") {
    throw new CodeReviewError({
      platform,
      code: "validation",
      message: `${platformName(platform)} ${label} must use https`,
    });
  }
  if (!OFFICIAL_ORIGINS[platform].includes(parsed.origin)) {
    throw new CodeReviewError({
      platform,
      code: "validation",
      message: `${platformName(platform)} ${label} must use an official ${platformName(platform)} host`,
    });
  }
  return parsed;
}

/** Authorization-code callbacks are only accepted on the fixed loopback shape. */
export function assertLoopbackRedirectUri(uri: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw new CodeReviewError({
      platform: "gitee",
      code: "validation",
      message: "OAuth redirect URI is not a valid URL",
    });
  }
  const port = parsed.port === "" ? NaN : Number(parsed.port);
  const validPort = Number.isInteger(port) && port > 0 && port <= 65535;
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    !validPort ||
    parsed.pathname !== "/callback" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new CodeReviewError({
      platform: "gitee",
      code: "validation",
      message: "OAuth redirect URI must be http://127.0.0.1:<port>/callback",
    });
  }
  return parsed;
}

function readEnv(name: string): string | undefined {
  const value = process.env[name];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Public client identifiers that ship with Nexon so Connect works without registering an
 * application first. Both platforms use the device flow, where the client id identifies the app
 * but grants nothing without the user's approval in the browser. Gitee has no device flow and its
 * code exchange needs an app secret, so each user registers their own Gitee OAuth app instead.
 * A stored app credential or an environment variable still takes precedence.
 */
const BUILT_IN_CLIENT_IDS: Readonly<Record<PlatformId, string | undefined>> = Object.freeze({
  // OAuth app "Nexon" with device flow enabled.
  github: "Ov23liV7wTmHucvF8l7H",
  gitee: undefined,
  // The official CNB CLI client, which CNB documents as the device-flow client for local tools.
  cnb: "cnb_cli",
});

function resolveClientId(platform: PlatformId, opts?: PlatformOAuthOptions): string | undefined {
  const explicit = opts?.clientId?.trim();
  if (explicit) return explicit;
  switch (platform) {
    case "github":
      return readEnv("NEXON_GITHUB_CLIENT_ID") ?? BUILT_IN_CLIENT_IDS.github;
    case "gitee":
      return readEnv("NEXON_GITEE_CLIENT_ID");
    case "cnb":
      return readEnv("NEXON_CNB_CLIENT_ID") ?? BUILT_IN_CLIENT_IDS.cnb;
  }
}

function resolveClientSecret(platform: PlatformId, opts?: PlatformOAuthOptions): string | undefined {
  const explicit = opts?.clientSecret?.trim();
  if (explicit) return explicit;
  switch (platform) {
    case "github":
      return undefined;
    case "gitee":
      return readEnv("NEXON_GITEE_CLIENT_SECRET");
    case "cnb":
      return readEnv("NEXON_CNB_CLIENT_SECRET");
  }
}

function clientIdEnvName(platform: PlatformId): string {
  switch (platform) {
    case "github":
      return "NEXON_GITHUB_CLIENT_ID";
    case "gitee":
      return "NEXON_GITEE_CLIENT_ID";
    case "cnb":
      return "NEXON_CNB_CLIENT_ID";
  }
}

function validateRedirectPort(port: number | undefined): number {
  if (port === undefined) return DEFAULT_REDIRECT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new CodeReviewError({
      platform: "gitee",
      code: "validation",
      message: "OAuth redirect port must be an integer between 1 and 65535",
    });
  }
  return port;
}

export function platformOAuth(platform: PlatformId, opts?: PlatformOAuthOptions): PlatformOAuthResult {
  if (!isPlatformId(platform)) {
    throw new CodeReviewError({
      platform: "github",
      code: "validation",
      message: "Unsupported code review platform",
    });
  }
  const endpoints = OAUTH_ENDPOINTS[platform];
  const clientId = resolveClientId(platform, opts);
  if (!clientId) {
    return {
      configured: false,
      platform,
      reason: `Missing OAuth client id for ${platformName(platform)} (set ${clientIdEnvName(platform)})`,
    };
  }
  const clientSecret = resolveClientSecret(platform, opts);
  // Gitee's authorization-code exchange always needs the user's own app secret; the client id
  // alone cannot complete a sign-in, so a Gitee app without its secret is not configured.
  if (platform === "gitee" && !clientSecret) {
    return {
      configured: false,
      platform,
      reason: "Missing OAuth client secret for Gitee (register an OAuth app in your Gitee account and paste its client id and secret, or set NEXON_GITEE_CLIENT_ID and NEXON_GITEE_CLIENT_SECRET)",
    };
  }
  const config: PlatformOAuthConfig = {
    configured: true,
    platform,
    flow: endpoints.flow,
    clientId,
    hasClientSecret: Boolean(clientSecret),
    apiBase: endpoints.apiBase,
    tokenUrl: endpoints.tokenUrl,
    userUrl: endpoints.userUrl,
    scopes: endpoints.scopes,
  };
  if (endpoints.authorizeUrl !== undefined) config.authorizeUrl = endpoints.authorizeUrl;
  if (endpoints.deviceAuthorizationUrl !== undefined) {
    config.deviceAuthorizationUrl = endpoints.deviceAuthorizationUrl;
  }
  if (endpoints.revokeUrl !== undefined) config.revokeUrl = endpoints.revokeUrl;
  if (platform === "gitee") {
    const redirectPort = validateRedirectPort(opts?.redirectPort);
    config.redirectPort = redirectPort;
    config.redirectUri = `http://127.0.0.1:${redirectPort}/callback`;
  }
  if (clientSecret) {
    // Non-enumerable so spreading or JSON-serializing the descriptor for the page drops it.
    Object.defineProperty(config, "clientSecret", {
      value: clientSecret,
      enumerable: false,
      writable: false,
      configurable: true,
    });
  }
  return config;
}

/** Public descriptor for pages and logs; strips the client secret by construction. */
export function describeOAuthConfig(result: PlatformOAuthResult): PublicOAuthDescriptor {
  if (!result.configured) {
    return { configured: false, platform: result.platform, reason: result.reason };
  }
  return {
    configured: true,
    platform: result.platform,
    flow: result.flow,
    clientId: result.clientId,
    hasClientSecret: result.hasClientSecret,
    scopes: result.scopes,
    redirectUri: result.redirectUri,
    endpoints: {
      apiBase: result.apiBase,
      authorizeUrl: result.authorizeUrl,
      deviceAuthorizationUrl: result.deviceAuthorizationUrl,
      tokenUrl: result.tokenUrl,
      userUrl: result.userUrl,
      revokeUrl: result.revokeUrl,
    },
  };
}

export function describeCredential(token?: OAuthToken | null): OAuthCredentialStatus {
  const status: OAuthCredentialStatus = { configured: Boolean(token?.accessToken) };
  if (token?.account !== undefined) status.account = token.account;
  if (token?.expiresAt !== undefined) status.expiresAt = token.expiresAt;
  return status;
}

function requireConfig(platform: PlatformId, opts?: PlatformOAuthOptions): PlatformOAuthConfig {
  const result = platformOAuth(platform, opts);
  if (!result.configured) {
    throw new CodeReviewError({
      platform,
      code: "configuration",
      message: result.reason,
    });
  }
  return result;
}

function sanitize(text: string, secrets: Array<string | undefined>): string {
  let out = text;
  for (const secret of secrets) {
    // Short values would mangle ordinary words; a real token or secret is longer than 5 chars.
    if (!secret || secret.length < 6) continue;
    out = out.split(secret).join("[redacted]");
  }
  out = out.replace(/(access_token|refresh_token|client_secret|device_code|token)=([^&\s"']+)/gi, "$1=[redacted]");
  const trimmed = out.trim();
  return trimmed.length > 300 ? `${trimmed.slice(0, 300)}...` : trimmed;
}

function redactedMessage(platform: PlatformId, status: number, text: string, secrets: Array<string | undefined>): string {
  let detail = "";
  const parsed = tryParseObject(text);
  if (parsed) {
    const parts: string[] = [];
    for (const key of ["error", "error_description", "message", "msg"]) {
      const value = parsed[key];
      if (typeof value === "string" && value.trim() !== "") parts.push(value.trim());
    }
    detail = parts.join(": ");
  } else {
    detail = text.trim();
  }
  const safe = sanitize(detail, secrets);
  return `${platformName(platform)} OAuth request failed (HTTP ${status})${safe ? `: ${safe}` : ""}`;
}

function statusErrorCode(status: number): "unauthorized" | "forbidden" | "rate_limited" | "validation" | "http" {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 429) return "rate_limited";
  if (status === 400 || status === 422) return "validation";
  return "http";
}

function tryParseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Not JSON; caller falls back to a status-only message.
  }
  return undefined;
}

async function postForm(
  platform: PlatformId,
  url: string,
  form: Record<string, string | undefined>,
  fetchImpl: FetchLike | undefined,
  secrets: Array<string | undefined>,
): Promise<{ status: number; ok: boolean; text: string }> {
  assertOfficialUrl(platform, url, "OAuth endpoint");
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(form)) {
    if (value !== undefined) body.set(key, value);
  }
  const fetchFn = fetchImpl ?? globalThis.fetch;
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
      // Never follow a redirect: it would replay client_secret/refresh_token in the body elsewhere.
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    throw new CodeReviewError({
      platform,
      code: "network",
      message: `${platformName(platform)} OAuth request could not be completed: ${sanitize(cause, secrets)}`,
      cause: error,
    });
  }
  let text = "";
  try {
    text = await response.text();
  } catch (error) {
    throw new CodeReviewError({
      platform,
      code: "network",
      message: `${platformName(platform)} OAuth response could not be read`,
      cause: error,
    });
  }
  return { status: response.status, ok: response.ok, text };
}

function parseTokenResponse(
  platform: PlatformId,
  data: Record<string, unknown>,
  secrets: Array<string | undefined>,
  previousRefreshToken?: string,
): OAuthToken {
  const accessToken = data.access_token;
  if (typeof accessToken !== "string" || accessToken === "") {
    throw new CodeReviewError({
      platform,
      code: "invalid_response",
      message: `${platformName(platform)} OAuth token response did not include an access token`,
    });
  }
  const token: OAuthToken = { accessToken };
  const refreshToken = data.refresh_token;
  if (typeof refreshToken === "string" && refreshToken !== "") token.refreshToken = refreshToken;
  else if (previousRefreshToken) token.refreshToken = previousRefreshToken;
  const expiresIn = typeof data.expires_in === "number" ? data.expires_in : Number(data.expires_in);
  if (Number.isFinite(expiresIn) && expiresIn > 0) token.expiresAt = Date.now() + expiresIn * 1000;
  if (typeof data.scope === "string") token.scope = data.scope;
  return token;
}

function oauthErrorResult(error: string, description: string | undefined, opts?: PollDeviceOptions): DevicePollResult {
  if (error === "authorization_pending") return { status: "pending" };
  if (error === "slow_down") {
    const base = opts?.intervalMs && opts.intervalMs > 0 ? opts.intervalMs : 5000;
    return { status: "pending", intervalMs: base + 5000 };
  }
  if (error === "expired_token") {
    return { status: "error", error: "Device code expired. Start the login flow again." };
  }
  if (error === "access_denied") {
    return { status: "error", error: "Authorization was denied." };
  }
  const detail = description ? `${error}: ${description}` : error;
  return { status: "error", error: `Authorization failed: ${detail}` };
}

export async function startDeviceFlow(
  platform: PlatformId,
  fetchImpl?: FetchLike,
  opts?: PlatformOAuthOptions,
): Promise<DeviceFlowStart> {
  if (platform === "gitee") {
    throw new CodeReviewError({
      platform,
      code: "unsupported",
      message: "Gitee uses the authorization-code flow; device authorization is not supported",
    });
  }
  const config = requireConfig(platform, opts);
  const endpoints = OAUTH_ENDPOINTS[platform];
  const url = endpoints.deviceAuthorizationUrl;
  if (!url) {
    throw new CodeReviewError({
      platform,
      code: "unsupported",
      message: `${platformName(platform)} does not expose a device authorization endpoint`,
    });
  }
  const form: Record<string, string | undefined> = { client_id: config.clientId };
  // GitHub documents the scope on device requests. CNB's official CLI sends only client_id and
  // relies on scopes configured on the OAuth application.
  if (platform === "github") form.scope = endpoints.scopes;
  const secrets = [config.clientSecret];
  const result = await postForm(platform, url, form, fetchImpl, secrets);
  if (!result.ok) {
    throw new CodeReviewError({
      platform,
      code: statusErrorCode(result.status),
      status: result.status,
      message: redactedMessage(platform, result.status, result.text, secrets),
    });
  }
  const data = tryParseObject(result.text);
  if (!data) {
    throw new CodeReviewError({
      platform,
      code: "invalid_response",
      message: `${platformName(platform)} device authorization response was not valid JSON`,
    });
  }
  const deviceCode = data.device_code;
  const userCode = data.user_code;
  const verificationUrl =
    typeof data.verification_uri_complete === "string" && data.verification_uri_complete !== ""
      ? data.verification_uri_complete
      : data.verification_uri;
  if (typeof deviceCode !== "string" || deviceCode === "" || typeof userCode !== "string" || userCode === "") {
    throw new CodeReviewError({
      platform,
      code: "invalid_response",
      message: `${platformName(platform)} device authorization response was missing device_code or user_code`,
    });
  }
  if (typeof verificationUrl !== "string" || verificationUrl === "") {
    throw new CodeReviewError({
      platform,
      code: "invalid_response",
      message: `${platformName(platform)} device authorization response was missing a verification URL`,
    });
  }
  assertOfficialUrl(platform, verificationUrl, "verification URL");
  const rawExpires = typeof data.expires_in === "number" ? data.expires_in : Number(data.expires_in);
  const expiresIn = Number.isFinite(rawExpires) && rawExpires > 0 ? rawExpires : 900;
  const rawInterval = typeof data.interval === "number" ? data.interval : Number(data.interval);
  const intervalSeconds = Number.isFinite(rawInterval) && rawInterval > 0 ? rawInterval : 5;
  return {
    userCode,
    verificationUrl,
    deviceCode,
    intervalMs: Math.max(1000, intervalSeconds * 1000),
    expiresAt: Date.now() + expiresIn * 1000,
  };
}

export async function pollDeviceToken(
  platform: PlatformId,
  deviceCode: string,
  fetchImpl?: FetchLike,
  opts?: PollDeviceOptions,
): Promise<DevicePollResult> {
  if (platform === "gitee") {
    throw new CodeReviewError({
      platform,
      code: "unsupported",
      message: "Gitee uses the authorization-code flow; device authorization is not supported",
    });
  }
  if (typeof deviceCode !== "string" || deviceCode === "") {
    throw new CodeReviewError({
      platform,
      code: "validation",
      message: "A device code is required to poll for a token",
    });
  }
  const config = requireConfig(platform, opts);
  const endpoints = OAUTH_ENDPOINTS[platform];
  const secrets = [deviceCode, config.clientSecret];
  const result = await postForm(
    platform,
    endpoints.tokenUrl,
    {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: deviceCode,
      client_id: config.clientId,
    },
    fetchImpl,
    secrets,
  );
  const data = tryParseObject(result.text);
  if (data && typeof data.error === "string") {
    const description = typeof data.error_description === "string" ? sanitize(data.error_description, secrets) : undefined;
    return oauthErrorResult(data.error, description, opts);
  }
  if (!result.ok) {
    throw new CodeReviewError({
      platform,
      code: statusErrorCode(result.status),
      status: result.status,
      message: redactedMessage(platform, result.status, result.text, secrets),
    });
  }
  if (!data) {
    throw new CodeReviewError({
      platform,
      code: "invalid_response",
      message: `${platformName(platform)} token response was not valid JSON`,
    });
  }
  return { status: "success", token: parseTokenResponse(platform, data, secrets) };
}

function requireGiteeConfig(opts?: PlatformOAuthOptions): PlatformOAuthConfig {
  const config = requireConfig("gitee", opts);
  if (config.platform !== "gitee") {
    throw new CodeReviewError({ platform: "gitee", code: "validation", message: "Expected Gitee OAuth configuration" });
  }
  return config;
}

export function buildAuthorizeUrl(platform: PlatformId, state: string, opts?: PlatformOAuthOptions): string {
  if (platform !== "gitee") {
    throw new CodeReviewError({
      platform,
      code: "unsupported",
      message: `${platformName(platform)} does not use an authorization URL; use the device flow`,
    });
  }
  if (typeof state !== "string" || state.trim() === "" || state.length > 512) {
    throw new CodeReviewError({
      platform,
      code: "validation",
      message: "OAuth state must be a non-empty string of at most 512 characters",
    });
  }
  const config = requireGiteeConfig(opts);
  if (!config.authorizeUrl || !config.redirectUri) {
    throw new CodeReviewError({
      platform,
      code: "configuration",
      message: "Gitee OAuth authorize endpoint is not configured",
    });
  }
  assertLoopbackRedirectUri(config.redirectUri);
  const url = assertOfficialUrl(platform, config.authorizeUrl, "authorize URL");
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", config.scopes);
  url.searchParams.set("state", state);
  return url.toString();
}

export function verifyAuthorizeCallback(
  platform: PlatformId,
  params: URLSearchParams | Record<string, string | undefined>,
  expectedState: string,
): string {
  if (platform !== "gitee") {
    throw new CodeReviewError({
      platform,
      code: "unsupported",
      message: `${platformName(platform)} does not use an authorization-code callback`,
    });
  }
  const read = (key: string): string | undefined => {
    if (params instanceof URLSearchParams) return params.get(key) ?? undefined;
    return params[key];
  };
  if (typeof expectedState !== "string" || expectedState === "") {
    throw new CodeReviewError({
      platform,
      code: "validation",
      message: "Expected OAuth state is required to validate the callback",
    });
  }
  const error = read("error");
  if (error) {
    const description = read("error_description");
    throw new CodeReviewError({
      platform,
      code: "unauthorized",
      message: sanitize(`Authorization was not granted: ${error}${description ? `: ${description}` : ""}`, []),
    });
  }
  const state = read("state");
  if (state !== expectedState) {
    throw new CodeReviewError({
      platform,
      code: "validation",
      message: "OAuth callback state does not match the pending authorization",
    });
  }
  const code = read("code");
  if (typeof code !== "string" || code === "") {
    throw new CodeReviewError({
      platform,
      code: "validation",
      message: "OAuth callback did not include an authorization code",
    });
  }
  return code;
}

export async function exchangeCode(
  platform: PlatformId,
  code: string,
  redirectUri: string,
  fetchImpl?: FetchLike,
  opts?: PlatformOAuthOptions,
): Promise<OAuthToken> {
  if (platform !== "gitee") {
    throw new CodeReviewError({
      platform,
      code: "unsupported",
      message: `${platformName(platform)} does not use authorization-code exchange`,
    });
  }
  if (typeof code !== "string" || code === "") {
    throw new CodeReviewError({ platform, code: "validation", message: "An authorization code is required" });
  }
  assertLoopbackRedirectUri(redirectUri);
  const config = requireGiteeConfig(opts);
  if (!config.clientSecret) {
    throw new CodeReviewError({
      platform,
      code: "configuration",
      message: "Gitee OAuth client secret is not configured (set NEXON_GITEE_CLIENT_SECRET)",
    });
  }
  const secrets = [code, config.clientSecret];
  const result = await postForm(
    platform,
    config.tokenUrl,
    {
      grant_type: "authorization_code",
      code,
      client_id: config.clientId,
      redirect_uri: redirectUri,
      client_secret: config.clientSecret,
    },
    fetchImpl,
    secrets,
  );
  const data = tryParseObject(result.text);
  if (!result.ok) {
    const codeValue = typeof data?.error === "string" ? data.error : undefined;
    throw new CodeReviewError({
      platform,
      code: codeValue === "invalid_grant" || codeValue === "access_denied" ? "unauthorized" : statusErrorCode(result.status),
      status: result.status,
      message: redactedMessage(platform, result.status, result.text, secrets),
    });
  }
  if (!data) {
    throw new CodeReviewError({
      platform,
      code: "invalid_response",
      message: "Gitee token response was not valid JSON",
    });
  }
  if (typeof data.error === "string") {
    throw new CodeReviewError({
      platform,
      code: "unauthorized",
      message: redactedMessage(platform, result.status, result.text, secrets),
    });
  }
  return parseTokenResponse(platform, data, secrets);
}

export async function refreshToken(
  platform: PlatformId,
  refreshTokenValue: string,
  fetchImpl?: FetchLike,
  opts?: PlatformOAuthOptions,
): Promise<OAuthToken> {
  // Gitee and CNB both issue refresh tokens (CNB access tokens last 8 hours, refresh tokens 180
  // days). GitHub device tokens do not expire and have no refresh grant.
  if (platform !== "gitee" && platform !== "cnb") {
    throw new CodeReviewError({
      platform,
      code: "unsupported",
      message: `${platformName(platform)} does not use refresh tokens in this contract`,
    });
  }
  if (typeof refreshTokenValue !== "string" || refreshTokenValue === "") {
    throw new CodeReviewError({ platform, code: "validation", message: "A refresh token is required" });
  }
  const config = platform === "gitee" ? requireGiteeConfig(opts) : requireConfig("cnb", opts);
  const secrets = [refreshTokenValue, config.clientSecret];
  // Gitee's OAuth doc shows only grant_type and refresh_token for the refresh request.
  // CNB's token endpoint identifies the public client by client_id (plus client_secret when the
  // app has one) alongside grant_type and refresh_token.
  const form: Record<string, string | undefined> = {
    grant_type: "refresh_token",
    refresh_token: refreshTokenValue,
  };
  if (platform === "cnb") {
    form.client_id = config.clientId;
    if (config.clientSecret) form.client_secret = config.clientSecret;
  }
  const result = await postForm(platform, config.tokenUrl, form, fetchImpl, secrets);
  const data = tryParseObject(result.text);
  if (!result.ok || (data && typeof data.error === "string")) {
    // A 200 carrying `invalid_grant`/`access_denied` means the refresh token is dead: the caller
    // must sign in again, so this maps to unauthorized rather than a generic HTTP failure.
    const oauthError = data && typeof data.error === "string" ? data.error : "";
    const revoked = oauthError === "invalid_grant" || oauthError === "access_denied";
    throw new CodeReviewError({
      platform,
      code: revoked || result.status === 400 || result.status === 401 ? "unauthorized" : statusErrorCode(result.status),
      status: result.status,
      message: redactedMessage(platform, result.status, result.text, secrets),
    });
  }
  if (!data) {
    throw new CodeReviewError({
      platform,
      code: "invalid_response",
      message: `${platformName(platform)} token refresh response was not valid JSON`,
    });
  }
  return parseTokenResponse(platform, data, secrets, refreshTokenValue);
}

export async function revokeToken(
  platform: PlatformId,
  token: string,
  fetchImpl?: FetchLike,
  opts?: PlatformOAuthOptions,
): Promise<RevokeResult> {
  if (platform !== "cnb") {
    return { revoked: false, supported: false };
  }
  if (typeof token !== "string" || token === "") {
    throw new CodeReviewError({ platform, code: "validation", message: "A token is required to revoke access" });
  }
  const endpoints = OAUTH_ENDPOINTS.cnb;
  const result = platformOAuth(platform, opts);
  const form: Record<string, string | undefined> = {
    token,
    token_type_hint: "access_token",
  };
  if (result.configured) {
    form.client_id = result.clientId;
    if (result.clientSecret) form.client_secret = result.clientSecret;
  }
  const secrets = [token, result.configured ? result.clientSecret : undefined];
  const response = await postForm(platform, endpoints.revokeUrl ?? "", form, fetchImpl, secrets);
  if (!response.ok) {
    throw new CodeReviewError({
      platform,
      code: statusErrorCode(response.status),
      status: response.status,
      message: redactedMessage(platform, response.status, response.text, secrets),
    });
  }
  return { revoked: true, supported: true };
}
