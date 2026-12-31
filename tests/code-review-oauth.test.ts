import { test } from "node:test";
import assert from "node:assert/strict";

import {
  assertLoopbackRedirectUri,
  assertOfficialUrl,
  buildAuthorizeUrl,
  describeCredential,
  describeOAuthConfig,
  exchangeCode,
  platformOAuth,
  pollDeviceToken,
  refreshToken,
  revokeToken,
  startDeviceFlow,
  verifyAuthorizeCallback,
} from "../src/code-review/oauth.js";
import type { FetchLike } from "../src/code-review/types.js";

const ENV_KEYS = [
  "NEXON_GITHUB_CLIENT_ID",
  "NEXON_GITEE_CLIENT_ID",
  "NEXON_GITEE_CLIENT_SECRET",
  "NEXON_CNB_CLIENT_ID",
  "NEXON_CNB_CLIENT_SECRET",
] as const;

async function withoutEnv(fn: () => Promise<void> | void): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

interface RecordedRequest {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

function recordingFetch(handler: (request: RecordedRequest, index: number) => Response): {
  fetchImpl: FetchLike;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const request: RecordedRequest = {
      url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
    };
    requests.push(request);
    return handler(request, requests.length - 1);
  };
  return { fetchImpl, requests };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

test("GitHub and CNB ship public device-flow client ids; Gitee needs the user's own app id and secret", async () => {
  await withoutEnv(() => {
    const github = platformOAuth("github");
    assert.equal(github.configured, true);
    assert.equal(github.configured && github.clientId, "Ov23liV7wTmHucvF8l7H");
    const cnb = platformOAuth("cnb");
    assert.equal(cnb.configured, true);
    assert.equal(cnb.configured && cnb.clientId, "cnb_cli");
    const gitee = platformOAuth("gitee");
    assert.equal(gitee.configured, false);
    assert.match(gitee.reason, /NEXON_GITEE_CLIENT_ID/);
    const withIdOnly = platformOAuth("gitee", { clientId: "my-gitee-id" });
    assert.equal(withIdOnly.configured, false);
    assert.match(withIdOnly.reason, /client secret/i);
    const withBoth = platformOAuth("gitee", { clientId: "my-gitee-id", clientSecret: "my-gitee-secret" });
    assert.equal(withBoth.configured, true);
    assert.equal(withBoth.configured && withBoth.clientId, "my-gitee-id");
  });
});

test("env client id is resolved and explicit options win", async () => {
  const saved = process.env.NEXON_GITHUB_CLIENT_ID;
  process.env.NEXON_GITHUB_CLIENT_ID = "env-client";
  try {
    const fromEnv = platformOAuth("github");
    assert.equal(fromEnv.configured, true);
    assert.equal(fromEnv.configured && fromEnv.clientId, "env-client");
    const explicit = platformOAuth("github", { clientId: "explicit-client" });
    assert.equal(explicit.configured, true);
    assert.equal(explicit.configured && explicit.clientId, "explicit-client");
  } finally {
    if (saved === undefined) delete process.env.NEXON_GITHUB_CLIENT_ID;
    else process.env.NEXON_GITHUB_CLIENT_ID = saved;
  }
});

test("descriptor hides client secret and credential status never includes tokens", () => {
  const descriptor = platformOAuth("gitee", {
    clientId: "client-id",
    clientSecret: "super-secret-value",
    redirectPort: 43123,
  });
  assert.equal(descriptor.configured, true);
  if (!descriptor.configured) return;
  assert.equal(descriptor.clientSecret, "super-secret-value");
  assert.equal(descriptor.hasClientSecret, true);
  assert.equal(descriptor.redirectUri, "http://127.0.0.1:43123/callback");
  assert.equal(JSON.stringify(descriptor).includes("super-secret-value"), false);
  assert.equal(Object.keys(descriptor).includes("clientSecret"), false);

  const publicView = describeOAuthConfig(descriptor);
  assert.equal(JSON.stringify(publicView).includes("super-secret-value"), false);
  assert.equal(publicView.hasClientSecret, true);

  const status = describeCredential({
    accessToken: "access-token-value",
    refreshToken: "refresh-token-value",
    account: "alice",
    expiresAt: 123456,
  });
  assert.deepEqual(status, { configured: true, account: "alice", expiresAt: 123456 });
  assert.equal("accessToken" in status, false);
  assert.equal(JSON.stringify(status).includes("access-token-value"), false);
  assert.deepEqual(describeCredential(null), { configured: false });
});

test("GitHub device flow starts and polls pending, slow_down, expired, denied and success", async () => {
  const opts = { clientId: "github-client" };
  const startFake = recordingFetch(() =>
    jsonResponse({
      device_code: "device-123",
      user_code: "ABCD-1234",
      verification_uri: "https://github.com/login/device",
      expires_in: 900,
      interval: 5,
    }),
  );
  const started = await startDeviceFlow("github", startFake.fetchImpl, opts);
  assert.equal(started.userCode, "ABCD-1234");
  assert.equal(started.deviceCode, "device-123");
  assert.equal(started.verificationUrl, "https://github.com/login/device");
  assert.equal(started.intervalMs, 5000);
  assert.ok(started.expiresAt > Date.now());
  assert.equal(startFake.requests.length, 1);
  assert.equal(startFake.requests[0].url, "https://github.com/login/device/code");
  assert.equal(startFake.requests[0].method, "POST");
  assert.match(startFake.requests[0].headers.get("content-type") ?? "", /application\/x-www-form-urlencoded/);
  const startBody = new URLSearchParams(startFake.requests[0].body);
  assert.equal(startBody.get("client_id"), "github-client");
  assert.equal(startBody.get("scope"), "repo read:user");

  const responses = [
    jsonResponse({ error: "authorization_pending" }),
    jsonResponse({ error: "slow_down" }),
    jsonResponse({ error: "expired_token" }),
    jsonResponse({ error: "access_denied" }),
    jsonResponse({ access_token: "gho_secret", token_type: "bearer", scope: "repo", expires_in: 3600 }),
  ];
  const pollFake = recordingFetch((_request, index) => responses[index]);
  const pending = await pollDeviceToken("github", "device-123", pollFake.fetchImpl, opts);
  assert.equal(pending.status, "pending");
  const slow = await pollDeviceToken("github", "device-123", pollFake.fetchImpl, opts);
  assert.equal(slow.status, "pending");
  assert.equal(slow.intervalMs, 10000);
  const expired = await pollDeviceToken("github", "device-123", pollFake.fetchImpl, opts);
  assert.equal(expired.status, "error");
  assert.match(expired.error ?? "", /expired/i);
  const denied = await pollDeviceToken("github", "device-123", pollFake.fetchImpl, opts);
  assert.equal(denied.status, "error");
  assert.match(denied.error ?? "", /denied/i);
  const success = await pollDeviceToken("github", "device-123", pollFake.fetchImpl, opts);
  assert.equal(success.status, "success");
  assert.equal(success.token?.accessToken, "gho_secret");
  assert.equal(success.token?.scope, "repo");
  assert.ok((success.token?.expiresAt ?? 0) > Date.now());

  assert.equal(pollFake.requests.length, 5);
  assert.equal(pollFake.requests[0].url, "https://github.com/login/oauth/access_token");
  const pollBody = new URLSearchParams(pollFake.requests[0].body);
  assert.equal(pollBody.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code");
  assert.equal(pollBody.get("device_code"), "device-123");
  assert.equal(pollBody.get("client_id"), "github-client");
});

test("CNB device flow uses the documented device and token endpoints", async () => {
  const opts = { clientId: "cnb-client" };
  const fake = recordingFetch((request) => {
    if (request.url === "https://cnb.cool/oauth2/device/auth") {
      return jsonResponse({
        device_code: "cnb-device",
        user_code: "CNB-CODE",
        verification_uri: "https://cnb.cool/oauth/device",
        verification_uri_complete: "https://cnb.cool/oauth/device?user_code=CNB-CODE",
        expires_in: 600,
        interval: 5,
      });
    }
    return jsonResponse({ error: "expired_token" }, 400);
  });
  const started = await startDeviceFlow("cnb", fake.fetchImpl, opts);
  assert.equal(started.verificationUrl, "https://cnb.cool/oauth/device?user_code=CNB-CODE");
  assert.equal(fake.requests[0].url, "https://cnb.cool/oauth2/device/auth");
  const startBody = new URLSearchParams(fake.requests[0].body);
  assert.equal(startBody.get("client_id"), "cnb-client");
  assert.equal(startBody.has("scope"), false);

  const polled = await pollDeviceToken("cnb", "cnb-device", fake.fetchImpl, opts);
  assert.equal(polled.status, "error");
  assert.equal(fake.requests[1].url, "https://cnb.cool/oauth2/token");
});

test("Gitee authorization URL, callback validation, code exchange and refresh", async () => {
  const opts = { clientId: "gitee-client", clientSecret: "gitee-secret", redirectPort: 43123 };
  const authorize = new URL(buildAuthorizeUrl("gitee", "state-xyz", opts));
  assert.equal(authorize.origin, "https://gitee.com");
  assert.equal(authorize.pathname, "/oauth/authorize");
  assert.equal(authorize.searchParams.get("response_type"), "code");
  assert.equal(authorize.searchParams.get("client_id"), "gitee-client");
  assert.equal(authorize.searchParams.get("redirect_uri"), "http://127.0.0.1:43123/callback");
  assert.equal(authorize.searchParams.get("state"), "state-xyz");
  const scope = authorize.searchParams.get("scope") ?? "";
  assert.match(scope, /user_info/);
  assert.match(scope, /pull_requests/);
  assert.match(scope, /notes/);
  assert.match(scope, /issues/);

  assert.equal(verifyAuthorizeCallback("gitee", { code: "code-1", state: "state-xyz" }, "state-xyz"), "code-1");
  assert.throws(() => verifyAuthorizeCallback("gitee", { code: "code-1", state: "other" }, "state-xyz"), /state/);
  assert.throws(() => verifyAuthorizeCallback("gitee", { state: "state-xyz" }, "state-xyz"), /code/);
  assert.throws(
    () => verifyAuthorizeCallback("gitee", { error: "access_denied", state: "state-xyz" }, "state-xyz"),
    /not granted/i,
  );

  const exchangeFake = recordingFetch(() =>
    jsonResponse({ access_token: "gitee-access", refresh_token: "gitee-refresh", expires_in: 3600, scope: "user_info" }),
  );
  const token = await exchangeCode(
    "gitee",
    "code-1",
    "http://127.0.0.1:43123/callback",
    exchangeFake.fetchImpl,
    opts,
  );
  assert.equal(token.accessToken, "gitee-access");
  assert.equal(token.refreshToken, "gitee-refresh");
  assert.equal(token.scope, "user_info");
  assert.ok((token.expiresAt ?? 0) > Date.now());
  assert.equal(exchangeFake.requests[0].url, "https://gitee.com/oauth/token");
  assert.equal(exchangeFake.requests[0].method, "POST");
  const exchangeBody = new URLSearchParams(exchangeFake.requests[0].body);
  assert.equal(exchangeBody.get("grant_type"), "authorization_code");
  assert.equal(exchangeBody.get("code"), "code-1");
  assert.equal(exchangeBody.get("client_id"), "gitee-client");
  assert.equal(exchangeBody.get("client_secret"), "gitee-secret");
  assert.equal(exchangeBody.get("redirect_uri"), "http://127.0.0.1:43123/callback");

  const refreshFake = recordingFetch(() => jsonResponse({ access_token: "gitee-new", expires_in: 120 }));
  const refreshed = await refreshToken("gitee", "gitee-refresh", refreshFake.fetchImpl, opts);
  assert.equal(refreshed.accessToken, "gitee-new");
  assert.equal(refreshed.refreshToken, "gitee-refresh");
  const refreshBody = new URLSearchParams(refreshFake.requests[0].body);
  assert.equal(refreshBody.get("grant_type"), "refresh_token");
  assert.equal(refreshBody.get("refresh_token"), "gitee-refresh");
});

test("non-official hosts and non-loopback redirects are rejected", async () => {
  assert.throws(() => assertOfficialUrl("github", "https://evil.example/login"), /official/i);
  assert.throws(() => assertOfficialUrl("github", "http://api.github.com/user"), /https/i);
  assert.throws(() => assertOfficialUrl("gitee", "https://api.gitee.com/user"), /official/i);
  assert.throws(() => assertOfficialUrl("cnb", "https://api.cnb.cool.evil.example/user"), /official/i);
  assert.throws(() => assertLoopbackRedirectUri("https://127.0.0.1:43123/callback"), /http:\/\/127\.0\.0\.1/);
  assert.throws(() => assertLoopbackRedirectUri("http://localhost:43123/callback"), /127\.0\.0\.1/);
  assert.throws(() => assertLoopbackRedirectUri("http://127.0.0.1:43123/other"), /callback/);

  await assert.rejects(
    () =>
      exchangeCode(
        "gitee",
        "code",
        "https://evil.example/callback",
        recordingFetch(() => jsonResponse({})).fetchImpl,
        { clientId: "cid", clientSecret: "sec" },
      ),
    /127\.0\.0\.1/,
  );

  const evilVerification = recordingFetch(() =>
    jsonResponse({
      device_code: "d",
      user_code: "u",
      verification_uri: "https://evil.example/device",
      expires_in: 600,
      interval: 5,
    }),
  );
  await assert.rejects(
    () => startDeviceFlow("github", evilVerification.fetchImpl, { clientId: "cid" }),
    /official/i,
  );
});

test("OAuth errors never contain device codes, authorization codes or client secrets", async () => {
  const secret = "gitee-secret-value";
  const exchangeFake = recordingFetch(() =>
    jsonResponse({ error: "invalid_grant", error_description: `code code-value secret ${secret}` }, 400),
  );
  await assert.rejects(
    () =>
      exchangeCode("gitee", "code-value", "http://127.0.0.1:43123/callback", exchangeFake.fetchImpl, {
        clientId: "cid",
        clientSecret: secret,
      }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes(secret), false);
      assert.equal(error.message.includes("code-value"), false);
      assert.match(error.message, /\[redacted\]/);
      return true;
    },
  );

  const pollFake = recordingFetch(() =>
    jsonResponse({ error: "invalid_grant", error_description: "device device-secret-value rejected" }, 400),
  );
  const result = await pollDeviceToken("github", "device-secret-value", pollFake.fetchImpl, {
    clientId: "cid",
  });
  assert.equal(result.status, "error");
  assert.equal((result.error ?? "").includes("device-secret-value"), false);
  assert.match(result.error ?? "", /\[redacted\]/);
});

test("revokeToken calls CNB revoke and is a no-op for GitHub and Gitee", async () => {
  const github = await revokeToken("github", "gh-token");
  assert.deepEqual(github, { revoked: false, supported: false });
  const gitee = await revokeToken("gitee", "gitee-token");
  assert.deepEqual(gitee, { revoked: false, supported: false });

  const fake = recordingFetch(() => new Response("", { status: 200 }));
  const cnb = await revokeToken("cnb", "cnb-token", fake.fetchImpl, { clientId: "cnb-client", clientSecret: "cnb-secret" });
  assert.deepEqual(cnb, { revoked: true, supported: true });
  assert.equal(fake.requests[0].url, "https://cnb.cool/oauth2/revoke");
  assert.equal(fake.requests[0].method, "POST");
  const body = new URLSearchParams(fake.requests[0].body);
  assert.equal(body.get("token"), "cnb-token");
  assert.equal(body.get("token_type_hint"), "access_token");
  assert.equal(body.get("client_id"), "cnb-client");
  assert.equal(body.get("client_secret"), "cnb-secret");
});

test("CNB refresh exchanges the refresh token with client_id and keeps the rotated pair", async () => {
  const fake = recordingFetch(() =>
    jsonResponse({ access_token: "cnb-access-new", refresh_token: "cnb-refresh-new", expires_in: 28800, token_type: "bearer" }),
  );
  const refreshed = await refreshToken("cnb", "cnb-refresh-old", fake.fetchImpl, { clientId: "cnb_cli" });
  assert.equal(refreshed.accessToken, "cnb-access-new");
  assert.equal(refreshed.refreshToken, "cnb-refresh-new");
  assert.ok((refreshed.expiresAt ?? 0) > Date.now() + 28_000_000);
  assert.equal(fake.requests[0].url, "https://cnb.cool/oauth2/token");
  assert.equal(fake.requests[0].method, "POST");
  const body = new URLSearchParams(fake.requests[0].body);
  assert.equal(body.get("grant_type"), "refresh_token");
  assert.equal(body.get("refresh_token"), "cnb-refresh-old");
  assert.equal(body.get("client_id"), "cnb_cli");

  const dead = recordingFetch(() => jsonResponse({ error: "invalid_grant", error_description: "refresh token revoked" }, 400));
  await assert.rejects(
    () => refreshToken("cnb", "cnb-refresh-old", dead.fetchImpl, { clientId: "cnb_cli" }),
    (error: unknown) => error instanceof Error && /refreshed|refresh/i.test(error.message) && /cnb/i.test(error.message),
  );
  // GitHub has no refresh grant.
  await assert.rejects(() => refreshToken("github", "gh-refresh"), /refresh/i);
});
