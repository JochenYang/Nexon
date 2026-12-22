/**
 * Shapes shared by provider profiles, templates, the OAuth flow and the settings page.
 *
 * A profile with `auth: "oauth"` carries the descriptor that was used to sign in: it is public
 * configuration (endpoints, client id, scopes), never a secret. Tokens live in the credential
 * file, never in `providers.json`.
 */

export type OAuthFlow = "device-code" | "authorization-code";

/**
 * Provider-specific token behavior. `generic` covers the standard RFC 8628 device-code and
 * authorization-code exchanges with refresh tokens; the named contracts adapt providers whose
 * exchange or refresh differs.
 */
export type OAuthContract = "generic" | "openrouter" | "minimax" | "nous" | "copilot" | "openai-codex" | "google-ai-ultra";

export interface OAuthDescriptor {
  flow: OAuthFlow;
  /** Authorization-code flow only. Must be an https URL. */
  authorizeUrl?: string;
  /** Device-code flow only. Must be an https URL. */
  deviceAuthorizationUrl?: string;
  /** https URL that exchanges a code or refresh token for an access token. */
  tokenUrl: string;
  clientId: string;
  scopes?: string;
  /** Where the provider lists models for the token (https URL). */
  modelsDiscoveryUrl?: string;
  /** Defaults to `generic`. */
  contract?: OAuthContract;
  /** Extra query parameters appended to the authorization URL. */
  extraAuthParams?: Record<string, string>;
  /** Extra form fields sent with the device authorization request. */
  extraDeviceParams?: Record<string, string>;
  /** Fixed loopback callback port for authorization-code; absent picks a free port. */
  redirectPort?: number;
  /**
   * Name of the environment variable holding the OAuth client secret, for providers whose token
   * endpoint needs one (Google desktop clients). The secret itself is never saved in the profile;
   * a client id that is an upper-case environment variable name is resolved the same way.
   */
  clientSecretEnv?: string;
}

/** The token blob stored under a reserved credential entry. Never leaves the service. */
export interface OAuthTokenBlob {
  accessToken: string;
  /** Used to obtain a new access token; absent when the token does not refresh. */
  refreshToken?: string;
  /** Epoch milliseconds; absent means no known expiry. */
  expiresAt?: number;
  /** Epoch milliseconds when the blob was written. */
  obtainedAt: number;
  scope?: string;
  /** Optional account label for the page (e.g. a GitHub login). */
  account?: string;
  /** Account selector for providers that key requests by workspace (ChatGPT account id). */
  accountId?: string;
  /** OpenID id_token, kept when a provider signs requests with claims from it. */
  idToken?: string;
  /** P-256 key pair a Google AI Ultra refresh token is bound to (DPoP, RFC 9449). */
  dpopKey?: { kty: string; crv: string; x: string; y: string; d: string };
  /** The latest DPoP nonce Google handed back, saving a `use_dpop_nonce` round trip. */
  dpopNonce?: string;
}

/** What the service reports about a login attempt; carries no token. */
export interface OAuthLoginStatus {
  state: "idle" | "starting" | "device" | "browser" | "success" | "error";
  userCode?: string;
  /** Device verification URL, or the authorization URL the page opens. */
  verificationUrl?: string;
  /** Epoch milliseconds when the pending code/flow expires. */
  expiresAt?: number;
  error?: string;
}

/** What the page may know about a stored OAuth credential. */
export interface OAuthCredentialStatus {
  configured: boolean;
  account?: string;
  expiresAt?: number;
}
