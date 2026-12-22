/**
 * Provider account sign-in: the device-code and authorization-code (PKCE) flows, the token
 * refresh policy, and the request overrides a signed-in provider needs.
 *
 * The descriptor on a profile is public configuration (endpoints, client id, scopes). Tokens are
 * written through the credential store and never leave it except as a request header, so every
 * error this module produces is redacted: a message may name a status or a known OAuth error code,
 * never a token, an authorization code or a PKCE verifier.
 *
 * Login state is process-local: a pending flow that the app restarts is simply gone, and the page
 * reads "idle" until the person signs in again. Two logins for the same provider cannot run at
 * once; starting one cancels the other, and a cancelled flow never writes a credential.
 */

import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { sanitizeText } from "../trace.js";
import type {
  OAuthContract,
  OAuthDescriptor,
  OAuthFlow,
  OAuthLoginStatus,
  OAuthTokenBlob,
} from "./oauth-types.js";
import {
  deleteOAuthCredential,
  getProvider,
  readOAuthCredential,
  setOAuthCredential,
} from "./store.js";

export interface OAuthDeps {
  /** Defaults to the global `fetch`; tests inject a scripted implementation. */
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Defaults to an abortable timer. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Called with the authorization URL when a browser flow starts. */
  openExternal?: (url: string) => void;
  /**
   * The JWKS document Google publishes for ID token verification. Defaults to fetching and
   * caching `https://www.googleapis.com/oauth2/v3/certs`; tests inject their own key set.
   */
  googleJwks?: () => Promise<unknown>;
}

/* -------------------------------------------------------------------------- */
/* bounds                                                                      */
/* -------------------------------------------------------------------------- */

const MAX_CLIENT_ID_CHARS = 512;
const MAX_SCOPE_CHARS = 2048;
const MAX_PARAM_KEYS = 20;
const MAX_PARAM_NAME_CHARS = 64;
const MAX_PARAM_VALUE_CHARS = 2048;
/** C0 controls and DEL are never valid in a URL, a client id or a parameter value. */
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
const PARAM_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;
/** Extra OAuth parameters are public: token/secret-shaped names are refused before saving. */
const CREDENTIAL_PARAM_NAME = /(?:token|secret|password|authorization|credential|signature|api[_-]?key)/i;
const OAUTH_CONTRACTS: readonly OAuthContract[] = [
  "generic",
  "openrouter",
  "minimax",
  "nous",
  "copilot",
  "openai-codex",
  "google-ai-ultra",
];
const KNOWN_FIELDS = new Set([
  "flow",
  "authorizeUrl",
  "deviceAuthorizationUrl",
  "tokenUrl",
  "clientId",
  "scopes",
  "modelsDiscoveryUrl",
  "contract",
  "extraAuthParams",
  "extraDeviceParams",
  "redirectPort",
  "clientSecretEnv",
]);

/** Whole-flow ceiling: a pending sign-in older than this is over whatever the provider says. */
const FLOW_TIMEOUT_MS = 5 * 60 * 1000;
/** One HTTP request of a flow. */
const REQUEST_TIMEOUT_MS = 30_000;
/** A token this close to its expiry is refreshed before it is used. */
const REFRESH_MARGIN_MS = 2 * 60 * 1000;
const MIN_POLL_SECONDS = 1;
const MAX_POLL_SECONDS = 60;
/** Copilot tokens are minted with a short life; the store keeps a margin so a call never loses. */
const COPILOT_TOKEN_MARGIN_MS = 5 * 60 * 1000;
const COPILOT_DOMAIN = "github.com";
const COPILOT_USER_AGENT = "GitHubCopilotChat/0.35.0";
const COPILOT_EDITOR_VERSION = "vscode/1.107.0";
const COPILOT_PLUGIN_VERSION = "copilot-chat/0.35.0";
const COPILOT_INTEGRATION_ID = "vscode-chat";
const COPILOT_INDIVIDUAL_HOST = "api.individual.githubcopilot.com";
const COPILOT_PROXY_EP =
  /(?:^|;)proxy-ep=(proxy\.(?:individual|business|enterprise)\.githubcopilot\.com)(?:;|$)/;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Whether a value is written as an environment variable name rather than a literal. */
function isEnvName(value: string): boolean {
  return /^[A-Z][A-Z0-9_]*$/.test(value);
}

/**
 * The only environment variables a Google AI Ultra profile may name. One of the app's own two
 * variables carries the client id and the other its secret; nothing else, so a profile cannot
 * borrow another provider's key out of the environment and send it to Google.
 */
const GOOGLE_CLIENT_ENV = /^NEXON_GOOGLE_AI_ULTRA_CLIENT_ID$/;
const GOOGLE_SECRET_ENV = /^NEXON_GOOGLE_AI_ULTRA_CLIENT_SECRET$/;
const GOOGLE_CLIENT_ENV_DOC = "NEXON_GOOGLE_AI_ULTRA_CLIENT_ID";
const GOOGLE_SECRET_ENV_DOC = "NEXON_GOOGLE_AI_ULTRA_CLIENT_SECRET";

/* -------------------------------------------------------------------------- */
/* descriptor validation                                                       */
/* -------------------------------------------------------------------------- */

/** An https URL without userinfo; throws naming the field only, never the value. */
function httpsUrl(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} must be an https URL.`);
  }
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error(`${label} must be an https URL.`);
  }
  if (url.protocol !== "https:") throw new Error(`${label} must use https.`);
  if (url.username !== "" || url.password !== "") {
    throw new Error(`${label} must not contain a username or password.`);
  }
  return url.toString();
}

function boundedText(value: unknown, max: number, label: string): string {
  if (typeof value !== "string") throw new Error(`${label} must be a string.`);
  if (CONTROL_CHARS.test(value)) throw new Error(`${label} contains control characters.`);
  const trimmed = value.trim();
  if (trimmed === "") throw new Error(`${label} must not be empty.`);
  if (trimmed.length > max) throw new Error(`${label} must be at most ${max} characters.`);
  return trimmed;
}

function optionalText(value: unknown, max: number, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`${label} must be a string.`);
  if (CONTROL_CHARS.test(value)) throw new Error(`${label} contains control characters.`);
  if (value.length > max) throw new Error(`${label} must be at most ${max} characters.`);
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function paramMap(value: unknown, label: string): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  const row = asRecord(value);
  if (!row) throw new Error(`${label} must be an object of strings.`);
  const keys = Object.keys(row);
  if (keys.length > MAX_PARAM_KEYS) {
    throw new Error(`${label} must have at most ${MAX_PARAM_KEYS} entries.`);
  }
  const out: Record<string, string> = {};
  for (const key of keys) {
    if (!PARAM_NAME.test(key) || key.length > MAX_PARAM_NAME_CHARS) {
      throw new Error(`${label} has an invalid parameter name.`);
    }
    // Descriptors are public configuration saved in providers.json and carried in exports: no
    // parameter here may smuggle a credential-shaped value beside the OAuth handshake fields.
    if (CREDENTIAL_PARAM_NAME.test(key)) {
      throw new Error(`${label} must not carry credential parameters.`);
    }
    const raw = row[key];
    if (typeof raw !== "string") throw new Error(`${label} values must be strings.`);
    if (CONTROL_CHARS.test(raw) || raw.length > MAX_PARAM_VALUE_CHARS) {
      throw new Error(`${label} has an invalid value.`);
    }
    out[key] = raw;
  }
  return out;
}

/**
 * Validate one descriptor as it arrives from a page, an import or a stored row.
 *
 * Every failure names its own field and nothing else: an error must not echo what the person
 * pasted, because a misdirected paste is exactly how a secret reaches a log. Only the fields this
 * union defines are copied, so an unknown name is a refusal rather than a silent drop.
 */
export function validateOAuthDescriptor(raw: unknown): OAuthDescriptor {
  const row = asRecord(raw);
  if (!row) throw new Error("The oauth descriptor must be an object.");
  for (const key of Object.keys(row)) {
    if (!KNOWN_FIELDS.has(key)) throw new Error("The oauth descriptor has an unknown field.");
  }
  const flow = row.flow;
  if (flow !== "device-code" && flow !== "authorization-code") {
    throw new Error('oauth.flow must be "device-code" or "authorization-code".');
  }
  const tokenUrl = httpsUrl(row.tokenUrl, "oauth.tokenUrl");
  const clientId = boundedText(row.clientId, MAX_CLIENT_ID_CHARS, "oauth.clientId");
  const out: OAuthDescriptor = { flow: flow as OAuthFlow, tokenUrl, clientId };

  if (flow === "device-code") {
    out.deviceAuthorizationUrl = httpsUrl(
      row.deviceAuthorizationUrl,
      "oauth.deviceAuthorizationUrl",
    );
    // The other flow's endpoint on this one is a configuration mistake worth naming: silently
    // ignoring it would leave a login that can never start.
    if (row.authorizeUrl !== undefined && row.authorizeUrl !== null) {
      throw new Error("oauth.authorizeUrl belongs to the authorization-code flow.");
    }
  } else {
    out.authorizeUrl = httpsUrl(row.authorizeUrl, "oauth.authorizeUrl");
    if (row.deviceAuthorizationUrl !== undefined && row.deviceAuthorizationUrl !== null) {
      throw new Error("oauth.deviceAuthorizationUrl belongs to the device-code flow.");
    }
  }
  const scopes = optionalText(row.scopes, MAX_SCOPE_CHARS, "oauth.scopes");
  if (scopes !== undefined) out.scopes = scopes;
  if (row.modelsDiscoveryUrl !== undefined && row.modelsDiscoveryUrl !== null) {
    out.modelsDiscoveryUrl = httpsUrl(row.modelsDiscoveryUrl, "oauth.modelsDiscoveryUrl");
  }
  if (row.contract !== undefined && row.contract !== null) {
    if (!OAUTH_CONTRACTS.includes(row.contract as OAuthContract)) {
      throw new Error(`oauth.contract must be one of: ${OAUTH_CONTRACTS.join(", ")}.`);
    }
    out.contract = row.contract as OAuthContract;
  }
  if (out.contract === "openai-codex") {
    // The Codex sign-in endpoints are fixed to OpenAI's auth host; a descriptor may not point
    // them elsewhere. Model discovery may use the API host, which is the account's own backend.
    const authOrigin = new URL("https://auth.openai.com").origin;
    const apiOrigin = new URL("https://chatgpt.com").origin;
    if (out.deviceAuthorizationUrl !== undefined && new URL(out.deviceAuthorizationUrl).origin !== authOrigin) {
      throw new Error("oauth.deviceAuthorizationUrl must use https://auth.openai.com for openai-codex.");
    }
    if (new URL(out.tokenUrl).origin !== authOrigin) {
      throw new Error("oauth.tokenUrl must use https://auth.openai.com for openai-codex.");
    }
    if (out.modelsDiscoveryUrl !== undefined) {
      const origin = new URL(out.modelsDiscoveryUrl).origin;
      if (origin !== authOrigin && origin !== apiOrigin) {
        throw new Error("oauth.modelsDiscoveryUrl must use https://auth.openai.com or https://chatgpt.com for openai-codex.");
      }
    }
  }
  const extraAuth = paramMap(row.extraAuthParams, "oauth.extraAuthParams");
  if (extraAuth !== undefined) out.extraAuthParams = extraAuth;
  const extraDevice = paramMap(row.extraDeviceParams, "oauth.extraDeviceParams");
  if (extraDevice !== undefined) out.extraDeviceParams = extraDevice;
  if (row.clientSecretEnv !== undefined && row.clientSecretEnv !== null) {
    if (typeof row.clientSecretEnv !== "string" || !/^[A-Z][A-Z0-9_]{0,127}$/.test(row.clientSecretEnv)) {
      throw new Error("oauth.clientSecretEnv must name an environment variable in upper case.");
    }
    out.clientSecretEnv = row.clientSecretEnv;
  }
  if (row.redirectPort !== undefined && row.redirectPort !== null) {
    const port = row.redirectPort;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error("oauth.redirectPort must be an integer from 1024 to 65535.");
    }
    out.redirectPort = port;
  }
  if (out.contract === "google-ai-ultra") {
    // Google approves each app's desktop OAuth client for the AI Ultra plan separately. The
    // endpoints are fixed to Google's own hosts and the scope must include the plan's quota scope.
    if (out.flow !== "authorization-code") {
      throw new Error('oauth.flow must be "authorization-code" for google-ai-ultra.');
    }
    if (new URL(out.authorizeUrl ?? "").origin !== "https://accounts.google.com") {
      throw new Error("oauth.authorizeUrl must use https://accounts.google.com for google-ai-ultra.");
    }
    if (new URL(out.tokenUrl).origin !== "https://oauth2.googleapis.com") {
      throw new Error("oauth.tokenUrl must use https://oauth2.googleapis.com for google-ai-ultra.");
    }
    if (!(out.scopes ?? "").split(/\s+/).includes("https://www.googleapis.com/auth/generative-language.peruserquota")) {
      throw new Error("oauth.scopes must include https://www.googleapis.com/auth/generative-language.peruserquota for google-ai-ultra.");
    }
    // The access token is scoped to Google's Gemini API: model discovery must not name another
    // host, or listing models would send the token there.
    if (out.modelsDiscoveryUrl !== undefined) {
      const url = new URL(out.modelsDiscoveryUrl);
      if (url.origin !== "https://generativelanguage.googleapis.com" || !url.pathname.startsWith("/v1beta")) {
        throw new Error("oauth.modelsDiscoveryUrl must use https://generativelanguage.googleapis.com/v1beta for google-ai-ultra.");
      }
    }
    // A client id or secret name is only ever read from this app's own variables: a profile must
    // not be able to pull an unrelated secret (another provider's key) into a Google request.
    if (isEnvName(out.clientId) && !GOOGLE_CLIENT_ENV.test(out.clientId)) {
      throw new Error(`oauth.clientId may only name ${GOOGLE_CLIENT_ENV_DOC} for google-ai-ultra.`);
    }
    if (out.clientSecretEnv !== undefined && !GOOGLE_SECRET_ENV.test(out.clientSecretEnv)) {
      throw new Error(`oauth.clientSecretEnv may only name ${GOOGLE_SECRET_ENV_DOC} for google-ai-ultra.`);
    }
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* shared helpers                                                              */
/* -------------------------------------------------------------------------- */

function abortError(): Error {
  return Object.assign(new Error("The sign-in was cancelled."), { name: "AbortError" });
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function wait(deps: OAuthDeps, ms: number, signal?: AbortSignal): Promise<void> {
  return (deps.sleep ?? defaultSleep)(ms, signal);
}

function clock(deps: OAuthDeps): number {
  return (deps.now ?? Date.now)();
}

/** One request of a flow: bounded by the caller's signal and by the per-request ceiling. */
async function request(
  deps: OAuthDeps,
  url: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const composed = signal ? AbortSignal.any([signal, timeout]) : timeout;
  return fetchImpl(url, { ...init, signal: composed });
}

function postForm(
  deps: OAuthDeps,
  url: string,
  form: URLSearchParams,
  signal: AbortSignal | undefined,
  headers: Record<string, string> = {},
): Promise<Response> {
  return request(
    deps,
    url,
    {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
        ...headers,
      },
      body: form.toString(),
    },
    signal,
  );
}

async function jsonBody(res: Response): Promise<Record<string, unknown> | undefined> {
  try {
    return asRecord(await res.json());
  } catch {
    return undefined;
  }
}

/** Redact anything that looks like a credential, then cap the length. */
function safeError(err: unknown, secrets: Array<string | undefined> = []): string {
  let text = err instanceof Error ? err.message : String(err);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret !== "") text = text.split(secret).join("[redacted]");
  }
  const clean = sanitizeText(text, 200).trim();
  return clean || "The sign-in failed.";
}

/** A provider error code, but only when it looks like one: the body is never echoed. */
function errorCode(payload: Record<string, unknown> | undefined): string | undefined {
  const value = payload?.error;
  return typeof value === "string" && /^[a-z_]{1,64}$/.test(value) ? value : undefined;
}

interface LoginError extends Error {
  code?: string;
}

function coded(code: string, message: string): LoginError {
  return Object.assign(new Error(message), { code });
}

function randomToken(): string {
  return crypto.randomBytes(24).toString("base64url");
}

function createPkce(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

interface DpopKey {
  kty: string;
  crv: string;
  x: string;
  y: string;
  d: string;
}

/**
 * The Google OAuth client a Google AI Ultra sign-in uses. The client id may name the app's own
 * environment variable so a template can stay public; the secret always comes from the app's own
 * variable (the installed-app secret is non-confidential in OAuth, but keeping it out of the
 * profile follows the same rule as every other credential). Validation already refused any other
 * variable name, so this only reads the two it allows.
 */
function googleUltraClient(descriptor: OAuthDescriptor): { clientId: string; clientSecret?: string } {
  let clientId = descriptor.clientId;
  if (isEnvName(clientId)) {
    if (!GOOGLE_CLIENT_ENV.test(clientId)) {
      throw new Error(`Google AI Ultra sign-in may only read ${GOOGLE_CLIENT_ENV_DOC}.`);
    }
    const fromEnv = (process.env[clientId] ?? "").trim();
    if (!fromEnv) {
      throw new Error(
        "Google AI Ultra sign-in needs a Google-approved OAuth client. Set " +
          `${GOOGLE_CLIENT_ENV_DOC} and ${GOOGLE_SECRET_ENV_DOC}.`,
      );
    }
    clientId = fromEnv;
    // A value that is not shaped like a Google client id is a misconfiguration, not a client.
    if (!/^[0-9A-Za-z-]+\.apps\.googleusercontent\.com$/.test(clientId)) {
      throw new Error(`${GOOGLE_CLIENT_ENV_DOC} must hold a Google OAuth desktop client id.`);
    }
  }
  const secretName = descriptor.clientSecretEnv ?? GOOGLE_SECRET_ENV_DOC;
  if (!GOOGLE_SECRET_ENV.test(secretName)) {
    throw new Error(`Google AI Ultra sign-in may only read ${GOOGLE_SECRET_ENV_DOC}.`);
  }
  const secret = (process.env[secretName] ?? "").trim();
  if (!secret) {
    throw new Error(`Google AI Ultra sign-in needs the OAuth client secret in ${secretName}.`);
  }
  return { clientId, clientSecret: secret };
}

function createDpopKey(): DpopKey {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" }) as Record<string, unknown>;
  const fields = [jwk.kty, jwk.crv, jwk.x, jwk.y, jwk.d];
  if (!fields.every((field) => typeof field === "string" && field.length > 0)) {
    throw new Error("Could not create the DPoP key for the Google sign-in.");
  }
  return { kty: "EC", crv: "P-256", x: String(jwk.x), y: String(jwk.y), d: String(jwk.d) };
}

function dpopProof(key: DpopKey, tokenUrl: string, claims: { jti: string; nonce?: string; iat?: number }): string {
  const header = { typ: "dpop+jwt", alg: "ES256", jwk: { kty: key.kty, crv: key.crv, x: key.x, y: key.y } };
  const payload = {
    jti: claims.jti,
    htm: "POST",
    htu: tokenUrl,
    iat: claims.iat ?? Math.floor(Date.now() / 1000),
    ...(claims.nonce !== undefined ? { nonce: claims.nonce } : {}),
  };
  const encoded = `${Buffer.from(JSON.stringify(header)).toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
  const privateKey = crypto.createPrivateKey({ key: key as unknown as crypto.JsonWebKey, format: "jwk" });
  // WebCrypto and Google want the raw 64-byte R||S signature, not DER.
  const signature = crypto.sign("sha256", Buffer.from(encoded), { key: privateKey, dsaEncoding: "ieee-p1363" });
  return `${encoded}.${signature.toString("base64url")}`;
}

function googleUltraIdClaims(idToken: string | undefined): Record<string, unknown> | undefined {
  return jwtClaims(idToken);
}

/** One token-endpoint answer, with the DPoP nonce Google may hand back alongside it. */
interface GoogleTokenAnswer {
  res: Response;
  payload: Record<string, unknown> | undefined;
  nonce?: string;
}

/**
 * POST to Google's token endpoint with a DPoP proof, retrying the two rejections that are fixed by
 * retrying once each: a stale or missing nonce (`use_dpop_nonce`, answered with a fresh one in the
 * header) and a clock ahead of Google's (`invalid_dpop_proof`, retried with the server's own time).
 * The code exchange and the refresh share this, so both handle a nonce challenge the same way.
 */
async function postGoogleToken(
  deps: OAuthDeps,
  descriptor: OAuthDescriptor,
  dpopKey: DpopKey,
  form: URLSearchParams,
  claims: { jti?: string; nonce?: string; iat?: number },
  signal: AbortSignal | undefined,
): Promise<GoogleTokenAnswer> {
  let nonce = claims.nonce;
  let iat = claims.iat;
  let last: GoogleTokenAnswer | null = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const proof = dpopProof(dpopKey, descriptor.tokenUrl, {
      jti: claims.jti ?? randomToken(),
      ...(nonce !== undefined ? { nonce } : {}),
      ...(iat !== undefined ? { iat } : {}),
    });
    const res = await postForm(deps, descriptor.tokenUrl, form, signal, { DPoP: proof });
    const payload = await jsonBody(res);
    const fresh = res.headers.get("dpop-nonce") ?? undefined;
    last = { res, payload, ...(fresh !== undefined ? { nonce: fresh } : {}) };
    if (res.ok) return last;
    const code = errorCode(payload);
    if (code === "use_dpop_nonce" && fresh !== undefined) {
      nonce = fresh;
      continue;
    }
    if (code === "invalid_dpop_proof") {
      const serverTime = Date.parse(res.headers.get("date") ?? "");
      if (Number.isFinite(serverTime)) {
        iat = Math.floor(serverTime / 1000);
        continue;
      }
    }
    return last;
  }
  return last as GoogleTokenAnswer;
}

/** Google's published ID token keys. Cached for an hour; an unknown `kid` forces one refresh. */
const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const JWKS_TTL_MS = 60 * 60 * 1000;
let googleJwksCache: { keys: Map<string, crypto.KeyObject>; fetchedAt: number } | null = null;

async function loadGoogleJwks(deps: OAuthDeps, force = false): Promise<Map<string, crypto.KeyObject>> {
  // An injected key set is used as given: a test's own keys must not be answered from a cache
  // filled by an earlier run.
  if (!deps.googleJwks && !force && googleJwksCache && clock(deps) - googleJwksCache.fetchedAt < JWKS_TTL_MS) {
    return googleJwksCache.keys;
  }
  const document = deps.googleJwks
    ? await deps.googleJwks()
    : await (async () => {
        const res = await request(deps, GOOGLE_JWKS_URL, { method: "GET", headers: { accept: "application/json" } }, undefined);
        if (!res.ok) throw new Error(`Google's ID token keys could not be read (HTTP ${res.status}).`);
        return (await res.json()) as unknown;
      })();
  const rows = asRecord(document)?.keys;
  const keys = new Map<string, crypto.KeyObject>();
  if (Array.isArray(rows)) {
    for (const row of rows) {
      const rec = asRecord(row);
      const kid = typeof rec?.kid === "string" ? rec.kid : "";
      if (!kid || rec?.kty !== "RSA") continue;
      try {
        keys.set(kid, crypto.createPublicKey({
          key: { kty: "RSA", n: String(rec.n ?? ""), e: String(rec.e ?? "") } as crypto.JsonWebKey,
          format: "jwk",
        }));
      } catch {
        // An unusable key is skipped; the lookup by kid still fails closed.
      }
    }
  }
  if (keys.size === 0) throw new Error("Google's ID token keys could not be read.");
  if (!deps.googleJwks) googleJwksCache = { keys, fetchedAt: clock(deps) };
  return keys;
}

/**
 * Verify a Google ID token: RS256 only, signature against Google's published keys, then the
 * issuer, audience, nonce and expiry. The claims are read only after the signature matched.
 */
async function verifyGoogleIdToken(
  idToken: string | undefined,
  expected: { nonce: string; clientId: string },
  deps: OAuthDeps,
): Promise<Record<string, unknown>> {
  if (typeof idToken !== "string") throw new Error("Google sign-in returned no ID token.");
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("Google sign-in returned a malformed ID token.");
  let header: Record<string, unknown>;
  try {
    header = asRecord(JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"))) ?? {};
  } catch {
    throw new Error("Google sign-in returned a malformed ID token.");
  }
  if (header.alg !== "RS256") throw new Error("Google sign-in returned an ID token with an unexpected algorithm.");
  const kid = typeof header.kid === "string" ? header.kid : "";
  if (!kid) throw new Error("Google sign-in returned an ID token without a key id.");
  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`);
  const signature = Buffer.from(parts[2], "base64url");
  let keys = await loadGoogleJwks(deps);
  if (!keys.has(kid)) keys = await loadGoogleJwks(deps, true);
  const key = keys.get(kid);
  if (!key) throw new Error("Google sign-in returned an ID token signed by an unknown key.");
  if (!crypto.verify("RSA-SHA256", signingInput, key, signature)) {
    throw new Error("Google sign-in returned an ID token with a bad signature.");
  }
  const claims = googleUltraIdClaims(idToken);
  if (!claims) throw new Error("Google sign-in returned no usable ID token.");
  const issuer = claims.iss;
  const audience = claims.aud;
  const expiry = finite(claims.exp);
  const nonce = claims.nonce;
  if (issuer !== "https://accounts.google.com" && issuer !== "accounts.google.com") {
    throw new Error("Google sign-in returned an ID token from the wrong issuer.");
  }
  const audiences = Array.isArray(audience) ? audience.filter((value) => typeof value === "string") : [audience];
  if (!audiences.includes(expected.clientId)) {
    throw new Error("Google sign-in returned an ID token for another client.");
  }
  if (nonce !== expected.nonce) {
    throw new Error("Google sign-in returned an ID token with the wrong nonce.");
  }
  if (expiry === undefined || expiry * 1000 <= clock(deps) - 60_000) {
    throw new Error("Google sign-in returned an expired ID token.");
  }
  return claims;
}

/**
 * When a token expires, read from either field a provider may use. `expired_in` is milliseconds or
 * seconds depending on the provider (MiniMax sends both shapes), so the magnitude decides.
 */
function normalizedExpiry(
  expiredIn: unknown,
  expiresIn: unknown,
  now: number,
): number | undefined {
  const absolute = finite(expiredIn);
  if (absolute !== undefined) {
    if (absolute > 1e12) return absolute;
    if (absolute > 1e9) return absolute * 1000;
    return now + absolute * 1000;
  }
  const seconds = finite(expiresIn);
  return seconds === undefined ? undefined : now + seconds * 1000;
}

function clampInterval(raw: unknown): number {
  const numeric = typeof raw === "string" ? Number(raw) : raw;
  const value = finite(numeric) ?? 5;
  return Math.min(MAX_POLL_SECONDS, Math.max(MIN_POLL_SECONDS, Math.round(value)));
}

function jwtClaims(token: string | undefined): Record<string, unknown> | undefined {
  if (typeof token !== "string") return undefined;
  const part = token.split(".")[1];
  if (!part) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    return asRecord(parsed);
  } catch {
    return undefined;
  }
}

/** The ChatGPT account id a Codex token names: nested auth claim first, then top level. */
function openAiAccountIdFromToken(token: string | undefined): string | undefined {
  const claims = jwtClaims(token);
  if (!claims) return undefined;
  const nested = asRecord(claims["https://api.openai.com/auth"]);
  const value = str(nested?.chatgpt_account_id) ?? str(claims.chatgpt_account_id);
  return value !== undefined && !CONTROL_CHARS.test(value) ? value : undefined;
}

function openAiEmailFromToken(token: string | undefined): string | undefined {
  const value = str(jwtClaims(token)?.email);
  return value !== undefined && !CONTROL_CHARS.test(value) ? value : undefined;
}

function jwtExpiresAt(token: string | undefined): number | undefined {
  const exp = jwtClaims(token)?.exp;
  return typeof exp === "number" && Number.isFinite(exp) && exp > 0 ? exp * 1000 : undefined;
}

/** A token response as the store accepts it; `openrouter` names the access token `key`. */
function tokenBlobOf(
  payload: Record<string, unknown> | undefined,
  contract: OAuthContract | undefined,
  now: number,
): OAuthTokenBlob | undefined {
  const access =
    str(payload?.access_token) ?? (contract === "openrouter" ? str(payload?.key) : undefined);
  if (!access) return undefined;
  const refresh = str(payload?.refresh_token);
  const scope = str(payload?.scope);
  const idToken = str(payload?.id_token);
  const codex = contract === "openai-codex";
  const expiresAt = normalizedExpiry(payload?.expired_in, payload?.expires_in, now)
    ?? (codex ? jwtExpiresAt(access) : undefined);
  const blob: OAuthTokenBlob = { accessToken: access, obtainedAt: now };
  if (refresh !== undefined) blob.refreshToken = refresh;
  if (expiresAt !== undefined) blob.expiresAt = expiresAt;
  if (scope !== undefined) blob.scope = scope;
  if (idToken !== undefined) blob.idToken = idToken;
  if (codex) {
    const accountId = str(payload?.account_id)
      ?? openAiAccountIdFromToken(idToken)
      ?? openAiAccountIdFromToken(access);
    if (accountId !== undefined) blob.accountId = accountId;
    const account = str(payload?.account)
      ?? openAiEmailFromToken(idToken)
      ?? openAiEmailFromToken(access);
    if (account !== undefined) blob.account = account;
  } else {
    const account = str(payload?.account);
    if (account !== undefined) blob.account = account;
  }
  return blob;
}

/* -------------------------------------------------------------------------- */
/* copilot                                                                     */
/* -------------------------------------------------------------------------- */

function copilotHeaders(githubToken: string): Record<string, string> {
  return {
    accept: "application/json",
    authorization: `Bearer ${githubToken}`,
    "user-agent": COPILOT_USER_AGENT,
    "editor-version": COPILOT_EDITOR_VERSION,
    "editor-plugin-version": COPILOT_PLUGIN_VERSION,
    "copilot-integration-id": COPILOT_INTEGRATION_ID,
  };
}

const GHE_COPILOT_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com$/;

/**
 * The GitHub host the device flow signed in against; the Copilot endpoint lives beside it. Only
 * the public host and GitHub Enterprise Cloud tenant hosts are accepted: the descriptor is page
 * input, and the GitHub token must never be sent to a host it named without that restriction.
 */
function copilotHost(descriptor: OAuthDescriptor): string {
  try {
    const host = new URL(descriptor.deviceAuthorizationUrl ?? "").hostname;
    if (host === COPILOT_DOMAIN || GHE_COPILOT_HOST.test(host)) return host;
    return COPILOT_DOMAIN;
  } catch {
    return COPILOT_DOMAIN;
  }
}

/**
 * Exchange a GitHub access token for a Copilot token. The GitHub token is kept as the refresh
 * token: the Copilot token has a short life and is re-minted from that same GitHub sign-in.
 */
async function exchangeCopilotToken(
  descriptor: OAuthDescriptor,
  githubToken: string,
  deps: OAuthDeps,
  signal: AbortSignal | undefined,
): Promise<{ accessToken: string; expiresAt?: number }> {
  const url = `https://api.${copilotHost(descriptor)}/copilot_internal/v2/token`;
  const res = await request(
    deps,
    url,
    { method: "POST", headers: copilotHeaders(githubToken) },
    signal,
  );
  if (res.status === 404 || res.status === 403) {
    const text = await res.text().catch(() => "");
    // A 403 that names rate limiting or SSO is a temporary condition, not a missing entitlement.
    const temporary = res.status === 403 && /rate.?limit|sso|secondary/i.test(text);
    if (!temporary) {
      throw coded(
        "copilot_not_entitled",
        "This GitHub account does not have GitHub Copilot access.",
      );
    }
  }
  if (!res.ok) {
    throw coded("copilot_token_exchange_failed", "GitHub did not issue a Copilot token.");
  }
  const payload = await jsonBody(res);
  const token = str(payload?.token);
  if (!token) {
    throw coded("copilot_token_exchange_failed", "GitHub returned no Copilot token.");
  }
  const seconds = finite(payload?.expires_at);
  return {
    accessToken: token,
    ...(seconds !== undefined ? { expiresAt: seconds * 1000 - COPILOT_TOKEN_MARGIN_MS } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* login sessions                                                              */
/* -------------------------------------------------------------------------- */

interface Session {
  status: OAuthLoginStatus;
  abort: AbortController;
  /** Closes whatever the flow opened (the loopback callback server). */
  close: () => void;
  /** False once the flow finished or was replaced: a late result must not write a credential. */
  active: boolean;
}

interface LoginContext {
  home: string;
  providerId: string;
  descriptor: OAuthDescriptor;
  deps: OAuthDeps;
  signal: AbortSignal;
  session: Session;
  /** The credential generation this flow started under. */
  generation: number;
}

const sessions = new Map<string, Session>();
/**
 * Bumped whenever a sign-in is cancelled, cleared or replaced. An in-flight refresh or login may
 * write a credential only while its generation is still current, so a late answer can never
 * revive a signed-out account, recreate a deleted one, or overwrite a newer sign-in.
 */
const generations = new Map<string, number>();

function sessionKey(home: string, providerId: string): string {
  return `${home}\0${providerId}`;
}

function generationOf(home: string, providerId: string): number {
  return generations.get(sessionKey(home, providerId)) ?? 0;
}

function bumpGeneration(home: string, providerId: string): number {
  const key = sessionKey(home, providerId);
  const next = (generations.get(key) ?? 0) + 1;
  generations.set(key, next);
  return next;
}

/** A late result may be written only while the profile still exists as an OAuth profile and
 *  nothing (logout, delete, new sign-in) happened since the flow started. */
function signInStillWanted(home: string, providerId: string, generation: number): boolean {
  return generationOf(home, providerId) === generation
    && getProvider(home, providerId)?.auth === "oauth";
}

function dropSession(home: string, providerId: string, session: Session): void {
  const key = sessionKey(home, providerId);
  if (sessions.get(key) === session) sessions.delete(key);
}

function publish(session: Session, status: OAuthLoginStatus): void {
  if (!session.active) return;
  session.status = status;
}

function finish(session: Session, status: OAuthLoginStatus): void {
  if (!session.active) return;
  session.status = status;
  session.active = false;
  session.close();
}

function stopSession(session: Session): void {
  if (!session.active) return;
  session.active = false;
  session.abort.abort();
  session.close();
  session.status = { state: "idle" };
}

function cancelSession(home: string, providerId: string): boolean {
  const key = sessionKey(home, providerId);
  const session = sessions.get(key);
  if (!session) return false;
  stopSession(session);
  sessions.delete(key);
  return true;
}

/** What the page shows: the running flow's latest state, or idle when nothing ran. */
export function oauthLoginStatus(home: string, providerId: string): OAuthLoginStatus {
  const session = sessions.get(sessionKey(home, providerId));
  return session ? { ...session.status } : { state: "idle" };
}

/**
 * Cancel a pending sign-in. The flow is interrupted and its status becomes idle; a canceled flow
 * never writes a token, so the page can offer "sign in" again immediately.
 */
export function cancelOAuthLogin(home: string, providerId: string): boolean {
  bumpGeneration(home, providerId);
  return cancelSession(home, providerId);
}

/** Forget the stored token. The sign-in state becomes idle, like after a cancel. */
export function logoutOAuth(home: string, providerId: string): boolean {
  bumpGeneration(home, providerId);
  cancelSession(home, providerId);
  try {
    return deleteOAuthCredential(home, providerId);
  } catch {
    // A credential file that cannot be rewritten is an error the page must see: silently
    // reporting success would leave a usable token behind while the page says signed out.
    if (readOAuthCredential(home, providerId) !== null) {
      throw new Error("Could not remove the stored sign-in from the credentials file.");
    }
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* device code                                                                 */
/* -------------------------------------------------------------------------- */

/** Whether a provider's device authorization needs the PKCE material on that request. */
function deviceNeedsPkce(descriptor: OAuthDescriptor): boolean {
  return descriptor.contract === "minimax";
}

async function deviceAuthorization(
  ctx: LoginContext,
  pkce: { verifier: string; challenge: string },
  state: string,
): Promise<Record<string, unknown>> {
  const { descriptor, deps, signal } = ctx;
  if (descriptor.contract === "openai-codex") {
    const res = await request(
      deps,
      descriptor.deviceAuthorizationUrl ?? "",
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ client_id: descriptor.clientId }),
      },
      signal,
    );
    const payload = await jsonBody(res);
    if (!res.ok) {
      const code = errorCode(payload);
      throw new Error(
        code === undefined
          ? `The provider refused the device sign-in (HTTP ${res.status}).`
          : `The provider refused the device sign-in (${code}).`,
      );
    }
    return payload ?? {};
  }
  const form = new URLSearchParams();
  form.set("client_id", descriptor.clientId);
  if (descriptor.scopes !== undefined) form.set("scope", descriptor.scopes);
  for (const [key, value] of Object.entries(descriptor.extraDeviceParams ?? {})) {
    form.set(key, value);
  }
  if (deviceNeedsPkce(descriptor)) {
    form.set("response_type", "code");
    form.set("code_challenge", pkce.challenge);
    form.set("code_challenge_method", "S256");
    form.set("state", state);
  }
  const res = await postForm(
    deps,
    descriptor.deviceAuthorizationUrl ?? "",
    form,
    signal,
    { accept: "application/json" },
  );
  const payload = await jsonBody(res);
  if (!res.ok) {
    const code = errorCode(payload);
    throw new Error(
      code === undefined
        ? `The provider refused the device sign-in (HTTP ${res.status}).`
        : `The provider refused the device sign-in (${code}).`,
    );
  }
  return payload ?? {};
}

async function beginDeviceCode(ctx: LoginContext): Promise<OAuthLoginStatus> {
  const { descriptor, deps } = ctx;
  const contract = descriptor.contract ?? "generic";
  const pkce = createPkce();
  const state = randomToken();
  const payload = await deviceAuthorization(ctx, pkce, state);
  const deviceCode =
    contract === "openai-codex"
      ? str(payload.device_auth_id)
      : str(payload.device_code)
        ?? (contract === "minimax" ? str(payload.user_code) : undefined);
  if (deviceCode === undefined) throw new Error("The provider returned no device code.");
  const userCode = str(payload.user_code)
    ?? (contract === "openai-codex" ? str(payload.usercode) : undefined)
    ?? "";
  const verificationRaw =
    contract === "openai-codex"
      ? `${new URL(descriptor.deviceAuthorizationUrl ?? "").origin}/codex/device`
      : str(payload.verification_uri_complete)
        ?? str(payload.verification_uri)
        ?? str(payload.verification_url);
  if (verificationRaw === undefined) {
    throw new Error("The provider returned no verification URL.");
  }
  const verificationUrl = httpsUrl(verificationRaw, "The verification URL");
  const now = clock(deps);
  const expiresAt =
    normalizedExpiry(payload.expired_in, payload.expires_in, now)
    ?? now + (contract === "openai-codex" ? 15 * 60 * 1000 : FLOW_TIMEOUT_MS);
  const interval = clampInterval(payload.interval);

  publish(ctx.session, { state: "device", userCode, verificationUrl, expiresAt });

  void (async () => {
    try {
      const blob = await pollDeviceCode(ctx, {
        deviceCode,
        userCode,
        pkce,
        state,
        interval,
        expiresAt,
      });
      if (blob === undefined) return;
      if (ctx.signal.aborted || !ctx.session.active) return;
      if (!signInStillWanted(ctx.home, ctx.providerId, ctx.generation)) {
        stopSession(ctx.session);
        dropSession(ctx.home, ctx.providerId, ctx.session);
        return;
      }
      setOAuthCredential(ctx.home, ctx.providerId, blob);
      finish(ctx.session, { state: "success" });
    } catch (err) {
      if (ctx.signal.aborted) return;
      if (!signInStillWanted(ctx.home, ctx.providerId, ctx.generation)) {
        stopSession(ctx.session);
        dropSession(ctx.home, ctx.providerId, ctx.session);
        return;
      }
      const secrets = [pkce.verifier, state];
      finish(ctx.session, { state: "error", error: safeError(err, secrets) });
    }
  })();

  return { ...ctx.session.status };
}

interface PollInput {
  deviceCode: string;
  userCode?: string;
  pkce: { verifier: string; challenge: string };
  state: string;
  interval: number;
  expiresAt: number;
}

async function pollOpenAiDeviceCode(
  ctx: LoginContext,
  input: PollInput,
): Promise<OAuthTokenBlob | undefined> {
  const { descriptor, deps, signal } = ctx;
  const origin = new URL(descriptor.deviceAuthorizationUrl ?? "").origin;
  const pollUrl = `${origin}/api/accounts/deviceauth/token`;
  const deadline = Math.min(input.expiresAt, clock(deps) + 15 * 60 * 1000);
  let interval = input.interval;
  for (;;) {
    if (signal.aborted) return undefined;
    if (clock(deps) >= deadline) throw new Error("The sign-in code expired.");
    await wait(deps, interval * 1000, signal);
    if (signal.aborted) return undefined;

    const res = await request(
      deps,
      pollUrl,
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          device_auth_id: input.deviceCode,
          user_code: input.userCode ?? "",
        }),
      },
      signal,
    );
    const payload = await jsonBody(res);
    if (signal.aborted) return undefined;
    // The Codex device endpoint answers 403/404 while the person has not finished in the browser.
    if (res.status === 403 || res.status === 404) {
      interval = clampInterval(interval);
      continue;
    }
    if (!res.ok) throw new Error(`The provider refused the sign-in (HTTP ${res.status}).`);
    const code = str(payload?.authorization_code);
    const verifier = str(payload?.code_verifier);
    if (code === undefined || verifier === undefined) {
      throw new Error("The provider returned no authorization code.");
    }
    return await exchangeCode(ctx, code, `${origin}/deviceauth/callback`, verifier);
  }
}

async function pollDeviceCode(
  ctx: LoginContext,
  input: PollInput,
): Promise<OAuthTokenBlob | undefined> {
  const { descriptor, deps, signal } = ctx;
  const contract = descriptor.contract ?? "generic";
  if (contract === "openai-codex") return pollOpenAiDeviceCode(ctx, input);
  const deadline = Math.min(input.expiresAt, clock(deps) + FLOW_TIMEOUT_MS);
  let interval = input.interval;
  for (;;) {
    if (signal.aborted) return undefined;
    if (clock(deps) >= deadline) throw new Error("The sign-in code expired.");
    await wait(deps, interval * 1000, signal);
    if (signal.aborted) return undefined;

    const form = new URLSearchParams();
    if (contract === "minimax") {
      form.set("grant_type", "urn:ietf:params:oauth:grant-type:user_code");
      form.set("user_code", input.deviceCode);
      form.set("code_verifier", input.pkce.verifier);
      form.set("client_id", descriptor.clientId);
    } else {
      form.set("grant_type", "urn:ietf:params:oauth:grant-type:device_code");
      form.set("device_code", input.deviceCode);
      form.set("client_id", descriptor.clientId);
    }

    const res = await postForm(deps, descriptor.tokenUrl, form, signal, {
      accept: "application/json",
    });
    const payload = await jsonBody(res);
    if (signal.aborted) return undefined;

    if (contract === "minimax" && str(payload?.status) === "pending") {
      interval = clampInterval(interval);
      continue;
    }
    if (res.ok) {
      const now = clock(deps);
      const blob = tokenBlobOf(payload, contract, now);
      if (blob === undefined) throw new Error("The provider returned no access token.");
      if (contract === "copilot") return await copilotBlob(ctx, blob);
      return blob;
    }
    const code = errorCode(payload);
    if (code === "authorization_pending") continue;
    if (code === "slow_down") {
      interval = clampInterval(interval + 5);
      continue;
    }
    if (code === "access_denied") throw new Error("The sign-in was declined.");
    if (code === "expired_token") throw new Error("The sign-in code expired.");
    throw new Error(
      code === undefined
        ? `The provider refused the sign-in (HTTP ${res.status}).`
        : `The provider refused the sign-in (${code}).`,
    );
  }
}

/** A GitHub device sign-in becomes a Copilot token; the GitHub token is what refreshes it. */
async function copilotBlob(
  ctx: LoginContext,
  github: OAuthTokenBlob,
): Promise<OAuthTokenBlob> {
  const copilot = await exchangeCopilotToken(
    ctx.descriptor,
    github.accessToken,
    ctx.deps,
    ctx.signal,
  );
  const blob: OAuthTokenBlob = {
    accessToken: copilot.accessToken,
    refreshToken: github.accessToken,
    obtainedAt: clock(ctx.deps),
  };
  if (copilot.expiresAt !== undefined) blob.expiresAt = copilot.expiresAt;
  if (github.scope !== undefined) blob.scope = github.scope;
  return blob;
}

/* -------------------------------------------------------------------------- */
/* authorization code                                                          */
/* -------------------------------------------------------------------------- */

function callbackPage(ok: boolean): string {
  const title = ok ? "Signed in" : "Sign-in failed";
  const detail = ok
    ? "You can close this window and return to Nexon."
    : "Return to Nexon and start the sign-in again.";
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${title}</title>`,
    "<style>body{font-family:system-ui,sans-serif;margin:4rem auto;max-width:32rem;padding:0 1.5rem;",
    "color:#1f2328}h1{font-size:1.25rem}p{color:#57606a}</style>",
    `</head><body><h1>${title}</h1><p>${detail}</p></body></html>`,
  ].join("");
}

function replyPage(res: http.ServerResponse, ok: boolean, status = 200): void {
  const body = callbackPage(ok);
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

/** The authorization URL for one descriptor, with the flow's own parameter names. */
function authorizeUrlOf(
  descriptor: OAuthDescriptor,
  redirectUri: string,
  pkce: { verifier: string; challenge: string },
  state: string,
  nonce?: string,
): string {
  const url = new URL(descriptor.authorizeUrl ?? "");
  // Provider-specific extras first, so the parameters this flow relies on cannot be overwritten.
  for (const [key, value] of Object.entries(descriptor.extraAuthParams ?? {})) {
    url.searchParams.set(key, value);
  }
  if (descriptor.contract === "openrouter") {
    // OpenRouter passes its own callback through and names the app's callback in `callback_url`;
    // the state has to ride along there because OpenRouter forwards only what it was given.
    url.searchParams.set("callback_url", `${redirectUri}?state=${encodeURIComponent(state)}`);
    url.searchParams.set("code_challenge", pkce.challenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("state", state);
    return url.toString();
  }
  const clientId = descriptor.contract === "google-ai-ultra"
    ? googleUltraClient(descriptor).clientId
    : descriptor.clientId;
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  if (descriptor.scopes !== undefined) url.searchParams.set("scope", descriptor.scopes);
  url.searchParams.set("code_challenge", pkce.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  if (descriptor.contract === "google-ai-ultra" && nonce !== undefined) url.searchParams.set("nonce", nonce);
  return url.toString();
}

function listenOn(server: http.Server, port: number): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (err: Error): void => reject(err);
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", onError);
      const address = server.address() as AddressInfo | null;
      resolve(address?.port ?? 0);
    });
  });
}

/**
 * Wait for the loopback callback. The state is checked before the code is accepted, so a request
 * that was not started by this flow is refused even though it arrives on the right port. The page
 * is static HTML: nothing from the query is ever written into it.
 */
function waitForCallback(
  server: http.Server,
  state: string,
  signal: AbortSignal,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => done(new Error("The sign-in timed out.")), FLOW_TIMEOUT_MS);
    const onAbort = (): void => done(abortError());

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

    const onRequest = (req: http.IncomingMessage, res: http.ServerResponse): void => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/callback") {
        replyPage(res, false, 404);
        return;
      }
      if (url.searchParams.get("state") !== state) {
        // Refused without ending the flow: a stray or forged request must not be able to stop the
        // sign-in the person is still completing in their browser.
        replyPage(res, false, 400);
        return;
      }
      if (url.searchParams.get("error") !== null) {
        replyPage(res, false, 400);
        done(new Error("The provider refused the sign-in."));
        return;
      }
      const code = url.searchParams.get("code");
      if (code === null || code === "") {
        replyPage(res, false, 400);
        done(new Error("The provider returned no authorization code."));
        return;
      }
      replyPage(res, true);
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

async function exchangeCode(
  ctx: LoginContext,
  code: string,
  redirectUri: string,
  verifier: string,
  googleSession?: { nonce: string; dpopKey: DpopKey },
): Promise<OAuthTokenBlob> {
  const { descriptor, deps, signal } = ctx;
  const now = clock(deps);
  if (descriptor.contract === "google-ai-ultra") {
    if (!googleSession) throw new Error("The Google sign-in session is missing its nonce.");
    const client = googleUltraClient(descriptor);
    const form = new URLSearchParams();
    form.set("grant_type", "authorization_code");
    form.set("client_id", client.clientId);
    if (client.clientSecret) form.set("client_secret", client.clientSecret);
    form.set("code", code);
    form.set("code_verifier", verifier);
    form.set("redirect_uri", redirectUri);
    // The exchange proof uses the code's hash as jti; a random jti is refused and burns the code.
    const jti = crypto.createHash("sha256").update(code).digest("base64url");
    const answer = await postGoogleToken(deps, descriptor, googleSession.dpopKey, form, { jti }, signal);
    const payload = answer.payload;
    if (!answer.res.ok) {
      const errCode = errorCode(payload);
      throw new Error(
        errCode === undefined
          ? `Google refused the sign-in (HTTP ${answer.res.status}).`
          : `Google refused the sign-in (${errCode}).`,
      );
    }
    const accessToken = str(payload?.access_token);
    const refreshToken = str(payload?.refresh_token);
    if (!accessToken || !refreshToken) throw new Error("Google returned no refresh token.");
    const scope = str(payload?.scope) ?? "";
    if (!scope.split(/\s+/).includes("https://www.googleapis.com/auth/generative-language.peruserquota")) {
      throw new Error("Google did not grant access to the Google AI Ultra plan. Try signing in again.");
    }
    const idToken = str(payload?.id_token);
    const claims = await verifyGoogleIdToken(idToken, { nonce: googleSession.nonce, clientId: client.clientId }, deps);
    const blob: OAuthTokenBlob = {
      accessToken,
      refreshToken,
      obtainedAt: now,
      dpopKey: googleSession.dpopKey,
    };
    if (answer.nonce !== undefined) blob.dpopNonce = sanitizeText(answer.nonce, 512);
    const expiresAt = normalizedExpiry(undefined, payload?.expires_in, now);
    if (expiresAt !== undefined) blob.expiresAt = expiresAt;
    if (scope) blob.scope = scope;
    if (idToken !== undefined) blob.idToken = idToken;
    const email = str(claims.email);
    if (email !== undefined && !CONTROL_CHARS.test(email)) blob.account = email;
    return blob;
  }
  if (descriptor.contract === "openrouter") {
    const res = await request(
      deps,
      descriptor.tokenUrl,
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          code,
          code_verifier: verifier,
          code_challenge_method: "S256",
        }),
      },
      signal,
    );
    const payload = await jsonBody(res);
    if (!res.ok) throw new Error(`The provider refused the token exchange (HTTP ${res.status}).`);
    const blob = tokenBlobOf(payload, "openrouter", now);
    if (blob === undefined) throw new Error("The provider returned no access token.");
    return blob;
  }
  const form = new URLSearchParams();
  form.set("grant_type", "authorization_code");
  form.set("client_id", descriptor.clientId);
  form.set("code", code);
  form.set("redirect_uri", redirectUri);
  form.set("code_verifier", verifier);
  const res = await postForm(deps, descriptor.tokenUrl, form, signal);
  const payload = await jsonBody(res);
  if (!res.ok) {
    const errCode = errorCode(payload);
    throw new Error(
      errCode === undefined
        ? `The provider refused the token exchange (HTTP ${res.status}).`
        : `The provider refused the token exchange (${errCode}).`,
    );
  }
  const blob = tokenBlobOf(payload, descriptor.contract, now);
  if (blob === undefined) throw new Error("The provider returned no access token.");
  return blob;
}

async function beginAuthorizationCode(ctx: LoginContext): Promise<OAuthLoginStatus> {
  const { descriptor, deps } = ctx;
  const pkce = createPkce();
  const state = randomToken();
  const nonce = descriptor.contract === "google-ai-ultra" ? randomToken() : undefined;
  const googleSession = descriptor.contract === "google-ai-ultra" && nonce !== undefined
    ? { nonce, dpopKey: createDpopKey() }
    : undefined;
  const server = http.createServer();
  ctx.session.close = () => {
    server.closeAllConnections?.();
    server.close();
  };
  const port = await listenOn(server, descriptor.redirectPort ?? 0);
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const authorizationUrl = authorizeUrlOf(descriptor, redirectUri, pkce, state, nonce);
  const expiresAt = clock(deps) + FLOW_TIMEOUT_MS;
  publish(ctx.session, { state: "browser", verificationUrl: authorizationUrl, expiresAt });
  deps.openExternal?.(authorizationUrl);

  void (async () => {
    try {
      const code = await waitForCallback(server, state, ctx.signal);
      if (ctx.signal.aborted || !ctx.session.active) return;
      const blob = await exchangeCode(ctx, code, redirectUri, pkce.verifier, googleSession);
      if (ctx.signal.aborted || !ctx.session.active) return;
      if (!signInStillWanted(ctx.home, ctx.providerId, ctx.generation)) {
        stopSession(ctx.session);
        dropSession(ctx.home, ctx.providerId, ctx.session);
        return;
      }
      setOAuthCredential(ctx.home, ctx.providerId, blob);
      finish(ctx.session, { state: "success" });
    } catch (err) {
      if (ctx.signal.aborted) return;
      if (!signInStillWanted(ctx.home, ctx.providerId, ctx.generation)) {
        stopSession(ctx.session);
        dropSession(ctx.home, ctx.providerId, ctx.session);
        return;
      }
      finish(ctx.session, {
        state: "error",
        error: safeError(err, [pkce.verifier, state]),
      });
    } finally {
      ctx.session.close();
    }
  })();

  return { ...ctx.session.status };
}

/* -------------------------------------------------------------------------- */
/* start                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Start signing in. A device flow returns as soon as the provider answered with a code (the page
 * can show it while the poll runs); a browser flow returns with the URL to open. The flow finishes
 * in the background and its result is read back through {@link oauthLoginStatus}.
 */
export async function startOAuthLogin(
  home: string,
  providerId: string,
  deps: OAuthDeps = {},
): Promise<OAuthLoginStatus> {
  const profile = getProvider(home, providerId);
  if (!profile) throw new Error(`Unknown provider: ${providerId}`);
  if (profile.auth !== "oauth" || !profile.oauth) {
    throw new Error("This provider does not sign in with an account.");
  }
  // A second start replaces the first: the old poll must not write a token after this one began.
  cancelSession(home, providerId);
  // Any refresh still in flight belongs to the previous sign-in and must not overwrite this one.
  const generation = bumpGeneration(home, providerId);
  const abort = new AbortController();
  const session: Session = {
    status: { state: "starting" },
    abort,
    close: () => undefined,
    active: true,
  };
  sessions.set(sessionKey(home, providerId), session);
  const ctx: LoginContext = {
    home,
    providerId,
    descriptor: profile.oauth,
    deps,
    signal: abort.signal,
    session,
    generation,
  };
  try {
    return profile.oauth.flow === "device-code"
      ? await beginDeviceCode(ctx)
      : await beginAuthorizationCode(ctx);
  } catch (err) {
    finish(session, { state: "error", error: safeError(err) });
    throw new Error(safeError(err));
  }
}

/* -------------------------------------------------------------------------- */
/* tokens                                                                      */
/* -------------------------------------------------------------------------- */

/** One refresh per provider at a time: two calls that both see an old token share one request. */
const refreshing = new Map<string, Promise<boolean>>();

/** The refreshed token replaces the stored one only if nothing changed while it was in flight. */
function credentialUnchanged(
  home: string,
  providerId: string,
  generation: number,
  before: OAuthTokenBlob,
): boolean {
  if (!signInStillWanted(home, providerId, generation)) return false;
  const current = readOAuthCredential(home, providerId);
  return current !== null
    && current.accessToken === before.accessToken
    && current.refreshToken === before.refreshToken
    && current.obtainedAt === before.obtainedAt;
}

async function refreshOnce(
  home: string,
  providerId: string,
  descriptor: OAuthDescriptor,
  deps: OAuthDeps,
  signal?: AbortSignal,
): Promise<boolean> {
  const blob = readOAuthCredential(home, providerId);
  if (!blob || blob.refreshToken === undefined) return false;
  const now = clock(deps);
  const contract = descriptor.contract ?? "generic";
  const generation = generationOf(home, providerId);

  if (contract === "copilot") {
    const copilot = await exchangeCopilotToken(descriptor, blob.refreshToken, deps, signal);
    const next: OAuthTokenBlob = {
      accessToken: copilot.accessToken,
      refreshToken: blob.refreshToken,
      obtainedAt: now,
    };
    if (copilot.expiresAt !== undefined) next.expiresAt = copilot.expiresAt;
    if (blob.scope !== undefined) next.scope = blob.scope;
    if (blob.account !== undefined) next.account = blob.account;
    if (blob.accountId !== undefined) next.accountId = blob.accountId;
    if (blob.idToken !== undefined) next.idToken = blob.idToken;
    if (!credentialUnchanged(home, providerId, generation, blob)) return false;
    setOAuthCredential(home, providerId, next);
    return true;
  }

  if (contract === "google-ai-ultra") {
    if (!blob.refreshToken) return false;
    if (!blob.dpopKey) throw new Error("The Google sign-in is missing its DPoP key; sign in again.");
    const client = googleUltraClient(descriptor);
    const form = new URLSearchParams();
    form.set("grant_type", "refresh_token");
    form.set("refresh_token", blob.refreshToken);
    form.set("client_id", client.clientId);
    if (client.clientSecret) form.set("client_secret", client.clientSecret);
    const answer = await postGoogleToken(deps, descriptor, blob.dpopKey, form,
      { ...(blob.dpopNonce !== undefined ? { nonce: blob.dpopNonce } : {}) }, signal);
    if (!answer.res.ok) {
      const code = errorCode(answer.payload);
      throw new Error(
        code === undefined
          ? `Google refused the token refresh (HTTP ${answer.res.status}).`
          : `Google refused the token refresh (${code}).`,
      );
    }
    const payload = answer.payload;
    const access = str(payload?.access_token);
    if (!access) throw new Error("Google returned no access token.");
    const next: OAuthTokenBlob = {
      accessToken: access,
      refreshToken: str(payload?.refresh_token) ?? blob.refreshToken,
      obtainedAt: now,
      dpopKey: blob.dpopKey,
    };
    const expiresAt = normalizedExpiry(undefined, payload?.expires_in, now);
    if (expiresAt !== undefined) next.expiresAt = expiresAt;
    const scope = str(payload?.scope) ?? blob.scope;
    if (scope !== undefined) next.scope = scope;
    const account = str(payload?.account) ?? blob.account;
    if (account !== undefined) next.account = account;
    const idToken = str(payload?.id_token) ?? blob.idToken;
    if (idToken !== undefined) next.idToken = idToken;
    const nextNonce = answer.nonce ?? blob.dpopNonce;
    if (nextNonce !== undefined) next.dpopNonce = sanitizeText(nextNonce, 512);
    if (!credentialUnchanged(home, providerId, generation, blob)) return false;
    setOAuthCredential(home, providerId, next);
    return true;
  }

  const form = new URLSearchParams();
  form.set("grant_type", "refresh_token");
  if (descriptor.contract !== "nous") form.set("refresh_token", blob.refreshToken);
  form.set("client_id", descriptor.clientId);
  const headers: Record<string, string> =
    descriptor.contract === "nous" ? { "x-nous-refresh-token": blob.refreshToken } : {};
  const res = await postForm(deps, descriptor.tokenUrl, form, signal, headers);
  const payload = await jsonBody(res);
  if (!res.ok) {
    const code = errorCode(payload);
    throw new Error(
      code === undefined
        ? `The provider refused the token refresh (HTTP ${res.status}).`
        : `The provider refused the token refresh (${code}).`,
    );
  }
  const renewed = tokenBlobOf(payload, contract, now);
  if (renewed === undefined) throw new Error("The provider returned no access token.");
  const next: OAuthTokenBlob = {
    accessToken: renewed.accessToken,
    // Anything the refresh did not restate is kept: a provider may rotate only the access token.
    refreshToken: renewed.refreshToken ?? blob.refreshToken,
    obtainedAt: now,
  };
  if (renewed.expiresAt !== undefined) next.expiresAt = renewed.expiresAt;
  const scope = renewed.scope ?? blob.scope;
  if (scope !== undefined) next.scope = scope;
  const account = renewed.account ?? blob.account;
  if (account !== undefined) next.account = account;
  const accountId = renewed.accountId ?? blob.accountId;
  if (accountId !== undefined) next.accountId = accountId;
  const idToken = renewed.idToken ?? blob.idToken;
  if (idToken !== undefined) next.idToken = idToken;
  if (!credentialUnchanged(home, providerId, generation, blob)) return false;
  setOAuthCredential(home, providerId, next);
  return true;
}

/**
 * Refresh a stored sign-in. Returns whether a new token was obtained; a second caller that asked
 * while the first was refreshing waits for that one request instead of starting another.
 */
export async function refreshOAuthCredential(
  home: string,
  providerId: string,
  descriptor: OAuthDescriptor,
  deps: OAuthDeps = {},
): Promise<boolean> {
  const key = sessionKey(home, providerId);
  const running = refreshing.get(key);
  if (running) return running;
  const work = refreshOnce(home, providerId, descriptor, deps).finally(() => {
    refreshing.delete(key);
  });
  refreshing.set(key, work);
  return work;
}

/**
 * The access token a request must send, refreshed first when it is about to expire. A missing
 * sign-in throws a plain "not signed in" error; every failure here names no token.
 */
export async function getOAuthAccessToken(
  home: string,
  providerId: string,
  descriptor: OAuthDescriptor,
  deps: OAuthDeps = {},
): Promise<string> {
  const blob = readOAuthCredential(home, providerId);
  if (!blob) throw new Error("Not signed in to this provider; sign in from Settings.");
  const now = clock(deps);
  const expired = blob.expiresAt !== undefined && now >= blob.expiresAt;
  const expiring = blob.expiresAt !== undefined && now >= blob.expiresAt - REFRESH_MARGIN_MS;
  if (!expiring) return blob.accessToken;
  if (blob.refreshToken !== undefined) {
    try {
      const renewed = await refreshOAuthCredential(home, providerId, descriptor, deps);
      const current = renewed ? readOAuthCredential(home, providerId) : null;
      if (current) return current.accessToken;
    } catch {
      // Falls through: an unexpired token is still usable, an expired one is reported below.
    }
  }
  // Between the margin and the expiry the old token still works: a failed refresh must not break
  // a conversation that could still run.
  if (!expired) return blob.accessToken;
  throw new Error("The sign-in for this provider expired; sign in again from Settings.");
}

/* -------------------------------------------------------------------------- */
/* transport overrides                                                         */
/* -------------------------------------------------------------------------- */

const COPILOT_REASONING_HEADERS: Record<string, string> = {
  "User-Agent": COPILOT_USER_AGENT,
  "Editor-Version": COPILOT_EDITOR_VERSION,
  "Editor-Plugin-Version": COPILOT_PLUGIN_VERSION,
  "Copilot-Integration-Id": COPILOT_INTEGRATION_ID,
};

/** The account selector stored for a sign-in, without exposing tokens. */
export function oauthAccountId(home: string, providerId: string): string | undefined {
  const blob = readOAuthCredential(home, providerId);
  if (!blob) return undefined;
  return blob.accountId ?? openAiAccountIdFromToken(blob.idToken ?? blob.accessToken);
}

/**
 * Where a signed-in provider's requests actually go. Copilot names the account's own host inside
 * its token (`proxy-ep=proxy.individual.githubcopilot.com`), and a request to the catalog host is
 * answered there; the reasoning headers name the client the endpoint expects. The ChatGPT Codex
 * backend needs the client identity headers and the account id the token belongs to.
 */
export function oauthTransportOverrides(
  descriptor: OAuthDescriptor,
  token: string,
  apiBase: string,
  accountId?: string,
): { apiBase: string; headers?: Record<string, string> } {
  if (descriptor.contract === "openai-codex") {
    const resolvedAccount = accountId ?? openAiAccountIdFromToken(token);
    const headers: Record<string, string> = {
      "OpenAI-Beta": "responses=experimental",
      originator: "codex_cli_rs",
      session_id: "",
      "user-agent": "codex_cli_rs/0.0.0 (Nexon)",
    };
    if (resolvedAccount !== undefined) headers["chatgpt-account-id"] = resolvedAccount;
    return { apiBase, headers };
  }
  if (descriptor.contract !== "copilot") return { apiBase };
  let host: string;
  try {
    host = new URL(apiBase).hostname;
  } catch {
    return { apiBase };
  }
  if (host !== COPILOT_INDIVIDUAL_HOST) return { apiBase };
  const match = COPILOT_PROXY_EP.exec(token);
  if (!match) return { apiBase };
  const suffix = match[1].slice("proxy.".length);
  const replaced = apiBase.replace(
    /^(https?:\/\/)api\.individual\.githubcopilot\.com\b/i,
    `$1api.${suffix}`,
  );
  return { apiBase: replaced, headers: { ...COPILOT_REASONING_HEADERS } };
}
