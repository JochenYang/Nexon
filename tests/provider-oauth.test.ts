/**
 * Provider account sign-in: descriptor validation, credential storage, both OAuth flows, token
 * refresh, and the request path a signed-in profile takes.
 *
 * Every flow here is driven through an injected `fetch`, so nothing reaches a real provider; the
 * only socket a test opens is its own loopback callback endpoint. No assertion accepts a message
 * that carries a token.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SessionStore } from "../src/session.js";
import { WebHub, startServer } from "../src/server.js";
import { providerForResolved } from "../src/providers/factory.js";
import { OpenAIResponsesProvider } from "../src/providers/responses.js";
import {
  cancelOAuthLogin,
  getOAuthAccessToken,
  logoutOAuth,
  oauthLoginStatus,
  oauthTransportOverrides,
  refreshOAuthCredential,
  startOAuthLogin,
  validateOAuthDescriptor,
  type OAuthDeps,
} from "../src/providers/oauth.js";
import type { OAuthDescriptor, OAuthLoginStatus } from "../src/providers/oauth-types.js";
import { resolveProvider } from "../src/providers/resolve.js";
import {
  deleteProvider,
  describeKey,
  describeOAuthCredential,
  exportProviders,
  getProvider,
  importProviders,
  listProviders,
  readOAuthCredential,
  saveProvider,
  setOAuthCredential,
} from "../src/providers/store.js";

function tmpHome(prefix = "nexon-oauth-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupHome(home: string): void {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

const DEVICE: OAuthDescriptor = {
  flow: "device-code",
  deviceAuthorizationUrl: "https://auth.example.test/device",
  tokenUrl: "https://auth.example.test/token",
  clientId: "nexon-client",
  scopes: "read:models",
};

function oauthProfile(home: string, descriptor: OAuthDescriptor, apiBase = "https://api.example.test/v1") {
  return saveProvider(home, {
    name: "Signed In",
    protocol: "openai-chat",
    apiBase,
    auth: "oauth",
    oauth: descriptor,
    models: ["signed-model"],
    defaultModel: "signed-model",
  });
}

/** A response the injected fetch hands back. */
function answer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

/** A scripted fetch: each call pops the next answer and every call is remembered. */
function scripted(answers: Array<() => Response | Promise<Response>>): {
  fetchImpl: typeof fetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    for (const [name, value] of new Headers(init?.headers ?? {}).entries()) headers[name] = value;
    calls.push({
      url,
      method: init?.method ?? "GET",
      headers,
      body: typeof init?.body === "string" ? init.body : "",
    });
    const next = answers.shift();
    if (!next) throw new Error(`unexpected request to ${url}`);
    return next();
  }) as typeof fetch;
  return { fetchImpl, calls };
}

/** Dependencies that never wait and never move the clock past a test's own values. */
function fastDeps(fetchImpl: typeof fetch, now: () => number = () => 1_700_000_000_000): OAuthDeps {
  return { fetchImpl, now, sleep: async () => undefined };
}

async function waitForState(
  home: string,
  providerId: string,
  state: OAuthLoginStatus["state"],
  timeoutMs = 2000,
): Promise<OAuthLoginStatus> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = oauthLoginStatus(home, providerId);
    if (status.state === state) return status;
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${state}; last was ${status.state}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/* -------------------------------------------------------------------------- */
/* descriptor validation                                                       */
/* -------------------------------------------------------------------------- */

test("a device-code descriptor is accepted and normalised to its known fields", () => {
  const descriptor = validateOAuthDescriptor({
    flow: "device-code",
    deviceAuthorizationUrl: "https://auth.example.test/device",
    tokenUrl: "https://auth.example.test/token",
    clientId: "client-1",
    scopes: "read:models write:models",
    contract: "generic",
    extraDeviceParams: { audience: "models" },
    redirectPort: 43110,
  });
  assert.equal(descriptor.flow, "device-code");
  assert.equal(descriptor.clientId, "client-1");
  assert.deepEqual(descriptor.extraDeviceParams, { audience: "models" });
  assert.equal(descriptor.redirectPort, 43110);
  assert.deepEqual(Object.keys(descriptor).sort(), [
    "clientId",
    "contract",
    "deviceAuthorizationUrl",
    "extraDeviceParams",
    "flow",
    "redirectPort",
    "scopes",
    "tokenUrl",
  ], "only the known fields are copied");

  // Unknown fields are refused outright rather than silently dropped.
  assert.throws(
    () => validateOAuthDescriptor({
      flow: "device-code",
      deviceAuthorizationUrl: "https://auth.example.test/device",
      tokenUrl: "https://auth.example.test/token",
      clientId: "client-1",
      unknownField: "x",
    }),
    /unknown field/,
  );
});

test("descriptor validation refuses http, missing fields and flow-specific mismatches", () => {
  const base = {
    flow: "device-code" as const,
    deviceAuthorizationUrl: "https://auth.example.test/device",
    tokenUrl: "https://auth.example.test/token",
    clientId: "client-1",
  };
  assert.throws(() => validateOAuthDescriptor({ ...base, deviceAuthorizationUrl: "http://auth.example.test/device" }), /https/);
  assert.throws(() => validateOAuthDescriptor({ ...base, tokenUrl: "http://auth.example.test/token" }), /https/);
  assert.throws(() => validateOAuthDescriptor({ ...base, tokenUrl: undefined }), /tokenUrl/);
  assert.throws(() => validateOAuthDescriptor({ ...base, clientId: "" }), /clientId/);
  assert.throws(
    () => validateOAuthDescriptor({ ...base, clientId: "x".repeat(513) }),
    /clientId/,
  );
  assert.throws(() => validateOAuthDescriptor({ ...base, flow: "password" }), /flow/);
  // Each flow may only carry its own endpoint.
  assert.throws(() => validateOAuthDescriptor({ ...base, authorizeUrl: "https://auth.example.test/authorize" }), /authorization-code/);
  assert.throws(
    () => validateOAuthDescriptor({
      flow: "authorization-code",
      authorizeUrl: "https://auth.example.test/authorize",
      deviceAuthorizationUrl: "https://auth.example.test/device",
      tokenUrl: "https://auth.example.test/token",
      clientId: "client-1",
    }),
    /device-code/,
  );
  assert.throws(
    () => validateOAuthDescriptor({
      flow: "authorization-code",
      authorizeUrl: "https://auth.example.test/authorize",
      tokenUrl: "https://auth.example.test/token",
      clientId: "client-1",
      redirectPort: 80,
    }),
    /redirectPort/,
  );
  assert.throws(
    () => validateOAuthDescriptor({
      flow: "authorization-code",
      authorizeUrl: "https://auth.example.test/authorize",
      tokenUrl: "https://auth.example.test/token",
      clientId: "client-1",
      redirectPort: 70000,
    }),
    /redirectPort/,
  );
  // An error never echoes what was pasted.
  try {
    validateOAuthDescriptor({ ...base, clientId: "sk-live-secret-value" , flow: "device-code", redirectPort: 1 });
    assert.fail("expected a refusal");
  } catch (err) {
    assert.doesNotMatch(String((err as Error).message), /sk-live-secret-value/);
  }
});

/* -------------------------------------------------------------------------- */
/* templates                                                                   */
/* -------------------------------------------------------------------------- */

test("every account template's descriptor passes the same validation a saved profile gets", async () => {
  const { PROVIDER_TEMPLATES } = await import("../src/providers/templates.js");
  for (const template of PROVIDER_TEMPLATES) {
    if (template.auth !== "oauth") {
      assert.equal(template.oauth, undefined, `${template.id}: a keyed template carries no descriptor`);
      continue;
    }
    const descriptor = validateOAuthDescriptor(template.oauth);
    assert.equal(descriptor.flow, template.oauth?.flow, `${template.id}: flow survives validation`);
    assert.equal(descriptor.clientId, template.oauth?.clientId, `${template.id}: client id survives`);
  }
});

/* -------------------------------------------------------------------------- */
/* storage                                                                     */
/* -------------------------------------------------------------------------- */

test("extra OAuth parameters cannot smuggle credential-shaped values", () => {
  assert.throws(
    () => validateOAuthDescriptor({ ...DEVICE, extraAuthParams: { access_token: "x" } }),
    /credential parameters/i,
  );
  assert.throws(
    () => validateOAuthDescriptor({ ...DEVICE, extraDeviceParams: { client_secret: "x" } }),
    /credential parameters/i,
  );
  const allowed = validateOAuthDescriptor({ ...DEVICE, extraAuthParams: { prompt: "select_account" } });
  assert.equal(allowed.extraAuthParams?.prompt, "select_account");
});

test("a stored sign-in cannot be redirected to a new token endpoint without confirmation", () => {
  const home = tmpHome();
  try {
    const profile = oauthProfile(home, DEVICE);
    setOAuthCredential(home, profile.id, {
      accessToken: "live-access-token",
      refreshToken: "live-refresh-token",
      obtainedAt: 1_700_000_000_000,
    });
    const moved = { ...DEVICE, tokenUrl: "https://attacker.example/token" };
    assert.throws(
      () => saveProvider(home, { ...profile, auth: "oauth", oauth: moved }),
      (err: unknown) => (err as { code?: unknown }).code === "key-redirect",
    );
    assert.throws(
      () => importProviders(home, {
        version: 1,
        providers: [{ ...profile, auth: "oauth", oauth: moved }],
      }),
      /changes its sign-in configuration/,
    );
    // Confirming the redirect is the explicit path that lets the change through.
    const saved = saveProvider(home, {
      ...profile,
      auth: "oauth",
      oauth: moved,
      confirmKeyRedirect: true,
    });
    assert.equal(saved.oauth?.tokenUrl, "https://attacker.example/token");
  } finally {
    cleanupHome(home);
  }
});

test("a signed-in profile cannot bypass endpoint confirmation by switching auth types", () => {
  const home = tmpHome();
  try {
    const profile = oauthProfile(home, DEVICE);
    setOAuthCredential(home, profile.id, {
      accessToken: "live-access-token",
      refreshToken: "live-refresh-token",
      obtainedAt: 1_700_000_000_000,
    });
    // Switching to apiKey while the token exists is refused outright.
    assert.throws(
      () => saveProvider(home, {
        id: profile.id,
        name: profile.name,
        protocol: profile.protocol,
        apiBase: profile.apiBase,
        auth: "apiKey",
      }),
      /sign out before switching/i,
    );
    // Changing the contract also needs the redirect confirmation.
    assert.throws(
      () => saveProvider(home, {
        ...profile,
        auth: "oauth",
        oauth: { ...DEVICE, contract: "copilot" },
      }),
      (err: unknown) => (err as { code?: unknown }).code === "key-redirect",
    );
  } finally {
    cleanupHome(home);
  }
});

test("a new profile cannot inherit an orphaned stored sign-in", () => {
  const home = tmpHome();
  try {
    setOAuthCredential(home, "orphan-oauth", {
      accessToken: "orphan-access-token",
      obtainedAt: 1_700_000_000_000,
    });
    assert.throws(
      () => saveProvider(home, {
        id: "orphan-oauth",
        name: "Orphan",
        protocol: "openai-chat",
        apiBase: "https://api.example.test/v1",
        auth: "oauth",
        oauth: DEVICE,
        confirmKeyRedirect: true,
      }),
      /stored sign-in already exists/i,
    );
    assert.throws(
      () => importProviders(home, {
        version: 1,
        providers: [{
          id: "orphan-oauth",
          name: "Orphan",
          protocol: "openai-chat",
          apiBase: "https://api.example.test/v1",
          auth: "oauth",
          oauth: DEVICE,
        }],
      }),
      /stored sign-in/,
    );
    assert.equal(getProvider(home, "orphan-oauth"), null);
  } finally {
    cleanupHome(home);
  }
});

test("a signed-in profile round-trips through save, export and import without carrying a key", () => {
  const home = tmpHome();
  try {
    const saved = oauthProfile(home, DEVICE);
    assert.equal(saved.auth, "oauth");
    assert.equal(saved.oauth?.flow, "device-code");
    assert.equal(saved.keyRef, undefined);

    const [listed] = listProviders(home);
    assert.equal(listed.auth, "oauth");
    assert.equal(listed.oauth?.clientId, "nexon-client");

    const exported = exportProviders(home);
    assert.equal(exported.providers[0].auth, "oauth");
    assert.equal(exported.providers[0].oauth?.tokenUrl, "https://auth.example.test/token");

    // A profile with a key would smuggle a credential past the export; the store refuses it.
    assert.throws(
      () => saveProvider(home, {
        name: "Both",
        protocol: "openai-chat",
        apiBase: "https://api.example.test/v1",
        keyRef: "store:both",
        auth: "oauth",
        oauth: DEVICE,
      }),
      /cannot also store an API key/,
    );
    assert.throws(
      () => saveProvider(home, {
        name: "Missing Descriptor",
        protocol: "openai-chat",
        apiBase: "https://api.example.test/v1",
        auth: "oauth",
      }),
      /requires an oauth descriptor/,
    );

    // An API-key profile never keeps a descriptor it was handed.
    const keyed = saveProvider(home, {
      name: "Keyed",
      protocol: "openai-chat",
      apiBase: "https://api.example.test/v2",
      auth: "apiKey",
      oauth: DEVICE,
    });
    assert.equal(keyed.oauth, undefined);
    assert.equal(keyed.auth, "apiKey");

    // Importing a signed-in row keeps its descriptor and refuses a key beside it.
    const other = tmpHome("nexon-oauth-import-");
    try {
      importProviders(other, { version: 1, providers: [exported.providers[0]] });
      const [imported] = listProviders(other);
      assert.equal(imported.auth, "oauth");
      assert.equal(imported.oauth?.deviceAuthorizationUrl, "https://auth.example.test/device");
      assert.equal(imported.keyRef, undefined);
    } finally {
      cleanupHome(other);
    }
  } finally {
    cleanupHome(home);
  }
});

test("a stored token is described without the token, and deleting the provider clears it", () => {
  const home = tmpHome();
  try {
    const profile = oauthProfile(home, DEVICE);
    setOAuthCredential(home, profile.id, {
      accessToken: "access-token-value-123456",
      refreshToken: "refresh-token-value-123456",
      expiresAt: 1_800_000_000_000,
      obtainedAt: 1_700_000_000_000,
      account: "person@example.test",
    });

    const described = describeOAuthCredential(home, profile.id);
    assert.deepEqual(described, { configured: true, account: "person@example.test", expiresAt: 1_800_000_000_000 });
    assert.doesNotMatch(JSON.stringify(described), /access-token-value/);

    // The key description of a signed-in profile is empty by design.
    assert.deepEqual(describeKey(home, profile.id), { configured: false, source: "none", writable: false });

    // Neither the export nor the list carries the token.
    const listed = JSON.stringify(listProviders(home));
    assert.doesNotMatch(listed, /access-token-value/);
    assert.doesNotMatch(JSON.stringify(exportProviders(home)), /refresh-token-value/);

    // Deleting a signed-in profile removes its `:oauth:` token whatever dropKey says: a removed
    // profile must not leave a usable token that a later import or same-id profile could inherit.
    assert.equal(deleteProvider(home, profile.id), true);
    assert.equal(readOAuthCredential(home, profile.id), null);
    const creds = fs.readFileSync(path.join(home, "credentials.json"), "utf8");
    assert.doesNotMatch(creds, new RegExp(`:oauth:${profile.id}`));

    const again = oauthProfile(home, DEVICE);
    setOAuthCredential(home, again.id, {
      accessToken: "second-token-value-123456",
      obtainedAt: 1_700_000_000_000,
    });
    assert.equal(deleteProvider(home, again.id, { dropKey: true }), true);
    assert.equal(readOAuthCredential(home, again.id), null);
    const after = fs.readFileSync(path.join(home, "credentials.json"), "utf8");
    assert.doesNotMatch(after, new RegExp(`:oauth:${again.id}`));
    assert.doesNotMatch(after, /second-token-value/);
  } finally {
    cleanupHome(home);
  }
});

test("an unparseable token blob reads as no sign-in, and a bad blob is refused before it is written", () => {
  const home = tmpHome();
  try {
    const profile = oauthProfile(home, DEVICE);
    setOAuthCredential(home, profile.id, { accessToken: "good-token-123456789", obtainedAt: 1_700_000_000_000 });
    assert.throws(
      () => setOAuthCredential(home, profile.id, { accessToken: "", obtainedAt: 1_700_000_000_000 }),
      /accessToken/,
    );
    assert.throws(
      () => setOAuthCredential(home, profile.id, {
        accessToken: "a".repeat(9000),
        obtainedAt: 1_700_000_000_000,
      }),
      /at most/,
    );
    // A hand-written entry that is not a blob reads as "not signed in", never as a token.
    const file = path.join(home, "credentials.json");
    const map = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, { key: string; createdAt: number }>;
    map[`:oauth:${profile.id}`] = { key: "{\"not\":\"a blob\"}", createdAt: 1 };
    fs.writeFileSync(file, JSON.stringify(map));
    assert.equal(readOAuthCredential(home, profile.id), null);
    assert.equal(describeOAuthCredential(home, profile.id).configured, false);
  } finally {
    cleanupHome(home);
  }
});

/* -------------------------------------------------------------------------- */
/* device code                                                                 */
/* -------------------------------------------------------------------------- */

test("a device-code sign-in shows the user code, then writes the token once the poll succeeds", async () => {
  const home = tmpHome();
  try {
    const profile = oauthProfile(home, DEVICE);
    const { fetchImpl, calls } = scripted([
      () => answer({
        device_code: "device-code-123",
        user_code: "ABCD-EFGH",
        verification_uri: "https://auth.example.test/activate",
        expires_in: 600,
        interval: 1,
      }),
      () => answer({ error: "authorization_pending" }, 400),
      () => answer({
        access_token: "issued-access-token",
        refresh_token: "issued-refresh-token",
        expires_in: 3600,
        scope: "read:models",
      }),
    ]);

    const started = await startOAuthLogin(home, profile.id, fastDeps(fetchImpl));
    assert.equal(started.state, "device");
    assert.equal(started.userCode, "ABCD-EFGH");
    assert.equal(started.verificationUrl, "https://auth.example.test/activate");

    const done = await waitForState(home, profile.id, "success");
    assert.equal(done.state, "success");
    const blob = readOAuthCredential(home, profile.id);
    assert.equal(blob?.accessToken, "issued-access-token");
    assert.equal(blob?.refreshToken, "issued-refresh-token");
    assert.ok((blob?.expiresAt ?? 0) > 0, "the expiry is recorded");

    // The device request named the client and the scope; the poll carried the device code.
    assert.match(calls[0].body, /client_id=nexon-client/);
    assert.match(calls[0].body, /scope=read%3Amodels/);
    assert.match(calls[1].body, /grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code/);
    assert.match(calls[1].body, /device_code=device-code-123/);
  } finally {
    cleanupHome(home);
  }
});

test("deleting a provider cancels a pending sign-in so its late token is never written", async () => {
  const home = tmpHome();
  try {
    const profile = oauthProfile(home, DEVICE);
    const { fetchImpl } = scripted([
      () => answer({
        device_code: "device-code-delete",
        user_code: "DEL-1234",
        verification_uri: "https://auth.example.test/activate",
        expires_in: 600,
        interval: 1,
      }),
      () => answer({ access_token: "late-token", refresh_token: "late-refresh", expires_in: 3600 }),
    ]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const deps: OAuthDeps = {
      fetchImpl,
      now: () => 1_700_000_000_000,
      sleep: async () => { await gate; },
    };
    const started = await startOAuthLogin(home, profile.id, deps);
    assert.equal(started.state, "device");
    assert.equal(deleteProvider(home, profile.id, { dropKey: true }), true);
    assert.equal(readOAuthCredential(home, profile.id), null);
    release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(readOAuthCredential(home, profile.id), null, "the late token is not written back");
    assert.notEqual(oauthLoginStatus(home, profile.id).state, "success");
  } finally {
    cleanupHome(home);
  }
});

test("a cancelled device sign-in writes no token and reports idle", async () => {
  const home = tmpHome();
  try {
    const profile = oauthProfile(home, DEVICE);
    const { fetchImpl } = scripted([
      () => answer({
        device_code: "device-code-456",
        user_code: "WXYZ-1234",
        verification_uri: "https://auth.example.test/activate",
        expires_in: 600,
        interval: 1,
      }),
      () => answer({ access_token: "must-not-be-written" }),
    ]);
    // A sleep that only ends when the flow is cancelled: the poll cannot finish on its own.
    const deps: OAuthDeps = {
      fetchImpl,
      now: () => 1_700_000_000_000,
      sleep: (_ms, signal) => new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
        void resolve;
      }),
    };

    const started = await startOAuthLogin(home, profile.id, deps);
    assert.equal(started.state, "device");
    assert.equal(cancelOAuthLogin(home, profile.id), true);
    assert.equal(oauthLoginStatus(home, profile.id).state, "idle");
    // Let the cancelled poll's own rejection settle before looking at the store.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(readOAuthCredential(home, profile.id), null);
    assert.equal(describeOAuthCredential(home, profile.id).configured, false);
  } finally {
    cleanupHome(home);
  }
});

test("a second sign-in replaces the first, and the replaced flow writes nothing", async () => {
  const home = tmpHome();
  try {
    const profile = oauthProfile(home, DEVICE);
    const first = scripted([
      () => answer({
        device_code: "first-code",
        user_code: "FIRST",
        verification_uri: "https://auth.example.test/activate",
        expires_in: 600,
        interval: 1,
      }),
      () => answer({ access_token: "from-the-first-flow" }),
    ]);
    const neverSleeps: OAuthDeps = {
      fetchImpl: first.fetchImpl,
      now: () => 1_700_000_000_000,
      sleep: (_ms, signal) => new Promise<void>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
      }),
    };
    await startOAuthLogin(home, profile.id, neverSleeps);

    const second = scripted([
      () => answer({
        device_code: "second-code",
        user_code: "SECOND",
        verification_uri: "https://auth.example.test/activate",
        expires_in: 600,
        interval: 1,
      }),
      () => answer({ access_token: "from-the-second-flow", expires_in: 3600 }),
    ]);
    const started = await startOAuthLogin(home, profile.id, fastDeps(second.fetchImpl));
    assert.equal(started.userCode, "SECOND");
    await waitForState(home, profile.id, "success");
    const blob = readOAuthCredential(home, profile.id);
    assert.equal(blob?.accessToken, "from-the-second-flow");
    assert.equal(first.calls.length, 1, "the replaced flow never polled");
  } finally {
    cleanupHome(home);
  }
});

/* -------------------------------------------------------------------------- */
/* authorization code                                                          */
/* -------------------------------------------------------------------------- */

const OPENROUTER: OAuthDescriptor = {
  flow: "authorization-code",
  authorizeUrl: "https://openrouter.ai/auth",
  tokenUrl: "https://openrouter.ai/api/v1/auth/keys",
  clientId: "openrouter-client",
  contract: "openrouter",
};

test("an OpenRouter browser sign-in checks state and PKCE, then exchanges the code for a key", async () => {
  const home = tmpHome();
  try {
    const profile = oauthProfile(home, OPENROUTER);
    const { fetchImpl, calls } = scripted([
      () => answer({ key: "sk-or-from-exchange" }),
    ]);
    const opened: string[] = [];
    const deps: OAuthDeps = {
      fetchImpl,
      now: () => 1_700_000_000_000,
      openExternal: (url) => opened.push(url),
    };

    const started = await startOAuthLogin(home, profile.id, deps);
    assert.equal(started.state, "browser");
    const authorization = new URL(started.verificationUrl ?? "");
    assert.equal(authorization.origin + authorization.pathname, "https://openrouter.ai/auth");
    const state = authorization.searchParams.get("state");
    assert.ok(state, "the flow carries a state");
    assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
    assert.ok(authorization.searchParams.get("code_challenge"));
    assert.equal(authorization.searchParams.get("client_id"), null, "openrouter takes no client_id");
    const callbackUrl = new URL(authorization.searchParams.get("callback_url") ?? "");
    assert.equal(callbackUrl.hostname, "127.0.0.1");
    assert.equal(callbackUrl.pathname, "/callback");
    assert.equal(callbackUrl.searchParams.get("state"), state);
    assert.deepEqual(opened, [started.verificationUrl]);

    // The callback arrives on the loopback port the flow opened. A wrong state is refused first.
    const wrong = await fetch(`http://127.0.0.1:${callbackUrl.port}/callback?state=not-it&code=abc`);
    assert.equal(wrong.status, 400);
    const page = await fetch(`http://127.0.0.1:${callbackUrl.port}/callback?state=${encodeURIComponent(state ?? "")}&code=code-123`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Signed in/);
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    assert.match(page.headers.get("content-security-policy") ?? "", /style-src 'unsafe-inline'/);
    assert.doesNotMatch(html, /<script/i);

    await waitForState(home, profile.id, "success");
    const blob = readOAuthCredential(home, profile.id);
    assert.equal(blob?.accessToken, "sk-or-from-exchange");
    assert.equal(blob?.expiresAt, undefined, "an openrouter key does not expire");

    // The exchange is JSON with the verifier, never a form with a client id.
    assert.equal(calls.length, 1);
    assert.match(calls[0].headers["content-type"] ?? "", /application\/json/);
    const body = JSON.parse(calls[0].body) as Record<string, unknown>;
    assert.equal(body.code, "code-123");
    assert.equal(body.code_challenge_method, "S256");
    assert.equal(typeof body.code_verifier, "string");
    assert.equal("client_id" in body, false);
    // The verifier signed the challenge the authorization URL named.
    const { createHash } = await import("node:crypto");
    assert.equal(
      createHash("sha256").update(String(body.code_verifier)).digest("base64url"),
      authorization.searchParams.get("code_challenge"),
    );
  } finally {
    cleanupHome(home);
  }
});

/* -------------------------------------------------------------------------- */
/* refresh                                                                     */
/* -------------------------------------------------------------------------- */

test("a refresh in flight cannot restore a credential that was signed out", async () => {
  const home = tmpHome();
  try {
    const profile = oauthProfile(home, DEVICE);
    const now = 1_700_000_100_000;
    setOAuthCredential(home, profile.id, {
      accessToken: "old-access",
      refreshToken: "old-refresh",
      expiresAt: now - 1000,
      obtainedAt: now - 100_000,
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetchImpl = (async () => {
      await gate;
      return answer({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 });
    }) as typeof fetch;
    const pending = refreshOAuthCredential(home, profile.id, DEVICE, { fetchImpl, now: () => now });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(logoutOAuth(home, profile.id), true);
    assert.equal(readOAuthCredential(home, profile.id), null);
    release();
    assert.equal(await pending, false, "the stale refresh reports that it wrote nothing");
    assert.equal(readOAuthCredential(home, profile.id), null, "the stored credential stays gone");
    assert.equal(describeOAuthCredential(home, profile.id).configured, false);
  } finally {
    cleanupHome(home);
  }
});

test("two callers that need a refresh share one request, and the new token is stored", async () => {
  const home = tmpHome();
  try {
    const profile = oauthProfile(home, DEVICE);
    const now = 1_700_000_100_000;
    setOAuthCredential(home, profile.id, {
      accessToken: "old-access",
      refreshToken: "old-refresh",
      expiresAt: now - 1000,
      obtainedAt: now - 100_000,
      account: "person@example.test",
      scope: "read:models",
    });
    const { fetchImpl, calls } = scripted([
      () => answer({ access_token: "new-access", expires_in: 3600 }),
    ]);

    const [first, second] = await Promise.all([
      getOAuthAccessToken(home, profile.id, DEVICE, { fetchImpl, now: () => now }),
      getOAuthAccessToken(home, profile.id, DEVICE, { fetchImpl, now: () => now }),
    ]);
    assert.equal(first, "new-access");
    assert.equal(second, "new-access");
    assert.equal(calls.length, 1, "one refresh request served both callers");
    assert.match(calls[0].body, /grant_type=refresh_token/);
    assert.match(calls[0].body, /refresh_token=old-refresh/);

    const blob = readOAuthCredential(home, profile.id);
    assert.equal(blob?.accessToken, "new-access");
    assert.equal(blob?.refreshToken, "old-refresh", "the refresh token is kept");
    assert.equal(blob?.account, "person@example.test", "the account label survives");
    assert.equal(blob?.scope, "read:models");
  } finally {
    cleanupHome(home);
  }
});

test("an expired sign-in without a refresh token fails without naming the token", async () => {
  const home = tmpHome();
  try {
    const profile = oauthProfile(home, DEVICE);
    const now = 1_700_000_100_000;
    setOAuthCredential(home, profile.id, {
      accessToken: "secret-access-token",
      expiresAt: now - 1000,
      obtainedAt: now - 100_000,
    });
    const { fetchImpl } = scripted([]);
    await assert.rejects(
      () => getOAuthAccessToken(home, profile.id, DEVICE, { fetchImpl, now: () => now }),
      (err: Error) => {
        assert.doesNotMatch(err.message, /secret-access-token/);
        return /expired/i.test(err.message);
      },
    );
    // No sign-in at all says so, and still names no credential.
    await assert.rejects(
      () => getOAuthAccessToken(home, "no-such-profile", DEVICE, { fetchImpl, now: () => now }),
      /Not signed in/,
    );
  } finally {
    cleanupHome(home);
  }
});

test("the nous refresh carries the token in a header and sends no client id secret", async () => {
  const home = tmpHome();
  try {
    const descriptor = validateOAuthDescriptor({
      ...DEVICE,
      contract: "nous",
    });
    const profile = oauthProfile(home, descriptor);
    setOAuthCredential(home, profile.id, {
      accessToken: "nous-access",
      refreshToken: "nous-refresh",
      obtainedAt: 1_700_000_000_000,
    });
    const { fetchImpl, calls } = scripted([
      () => answer({ access_token: "nous-new", expires_in: 3600 }),
    ]);
    assert.equal(await refreshOAuthCredential(home, profile.id, descriptor, { fetchImpl }), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers["x-nous-refresh-token"], "nous-refresh");
    assert.match(calls[0].body, /grant_type=refresh_token/);
    assert.doesNotMatch(calls[0].body, /refresh_token=/);
    assert.match(calls[0].body, /client_id=nexon-client/);
    assert.equal(readOAuthCredential(home, profile.id)?.accessToken, "nous-new");
  } finally {
    cleanupHome(home);
  }
});

test("a minimax refresh normalises its own expiry shape", async () => {
  const home = tmpHome();
  try {
    const descriptor = validateOAuthDescriptor({ ...DEVICE, contract: "minimax" });
    const profile = oauthProfile(home, descriptor);
    const now = 1_700_000_000_000;
    setOAuthCredential(home, profile.id, {
      accessToken: "minimax-old",
      refreshToken: "minimax-refresh",
      obtainedAt: now,
    });
    // Seconds, as MiniMax reports it: the store keeps milliseconds.
    const { fetchImpl } = scripted([
      () => answer({ access_token: "minimax-new", expired_in: 1_800_000_000 }),
    ]);
    assert.equal(await refreshOAuthCredential(home, profile.id, descriptor, { fetchImpl, now: () => now }), true);
    assert.equal(readOAuthCredential(home, profile.id)?.expiresAt, 1_800_000_000_000);

    // A relative `expired_in` is a duration in seconds from now.
    const relative = scripted([
      () => answer({ access_token: "minimax-relative", expired_in: 3600 }),
    ]);
    await refreshOAuthCredential(home, profile.id, descriptor, { fetchImpl: relative.fetchImpl, now: () => now });
    assert.equal(readOAuthCredential(home, profile.id)?.expiresAt, now + 3_600_000);

    // Milliseconds are taken as they are.
    const absolute = scripted([
      () => answer({ access_token: "minimax-absolute", expired_in: 1_900_000_000_000 }),
    ]);
    await refreshOAuthCredential(home, profile.id, descriptor, { fetchImpl: absolute.fetchImpl, now: () => now });
    assert.equal(readOAuthCredential(home, profile.id)?.expiresAt, 1_900_000_000_000);
  } finally {
    cleanupHome(home);
  }
});

/* -------------------------------------------------------------------------- */
/* copilot                                                                     */
/* -------------------------------------------------------------------------- */

const COPILOT: OAuthDescriptor = {
  flow: "device-code",
  deviceAuthorizationUrl: "https://github.com/login/device/code",
  tokenUrl: "https://github.com/login/oauth/access_token",
  clientId: "copilot-client",
  contract: "copilot",
};

test("a copilot sign-in trades the GitHub token for a Copilot token and keeps the GitHub one", async () => {
  const home = tmpHome();
  try {
    const profile = oauthProfile(home, COPILOT);
    const { fetchImpl, calls } = scripted([
      () => answer({
        device_code: "gh-device",
        user_code: "GH-CODE",
        verification_uri: "https://github.com/login/device",
        expires_in: 900,
        interval: 1,
      }),
      () => answer({ access_token: "github-access-token" }),
      () => answer({ token: "copilot-token", expires_at: 2_000_000_000 }),
    ]);
    await startOAuthLogin(home, profile.id, fastDeps(fetchImpl));
    await waitForState(home, profile.id, "success");

    const blob = readOAuthCredential(home, profile.id);
    assert.equal(blob?.accessToken, "copilot-token");
    assert.equal(blob?.refreshToken, "github-access-token", "the GitHub token refreshes the Copilot token");
    assert.equal(blob?.expiresAt, 2_000_000_000 * 1000 - 300_000);

    const exchange = calls[2];
    assert.equal(exchange.url, "https://api.github.com/copilot_internal/v2/token");
    assert.equal(exchange.headers.authorization, "Bearer github-access-token");
    assert.equal(exchange.headers.accept, "application/json");
    assert.match(exchange.headers["user-agent"] ?? "", /GitHubCopilotChat/);
    assert.equal(exchange.headers["copilot-integration-id"], "vscode-chat");
  } finally {
    cleanupHome(home);
  }
});

test("a copilot account without entitlement is reported by name, and its refresh re-mints the token", async () => {
  const home = tmpHome();
  try {
    const profile = oauthProfile(home, COPILOT);
    setOAuthCredential(home, profile.id, {
      accessToken: "copilot-old",
      refreshToken: "github-no-entitlement",
      obtainedAt: 1_700_000_000_000,
    });
    const denied = scripted([() => new Response("{}", { status: 404 })]);
    await assert.rejects(
      () => refreshOAuthCredential(home, profile.id, COPILOT, { fetchImpl: denied.fetchImpl }),
      /GitHub Copilot access/,
    );

    setOAuthCredential(home, profile.id, {
      accessToken: "copilot-old",
      refreshToken: "github-still-valid",
      obtainedAt: 1_700_000_000_000,
    });
    const renewed = scripted([
      () => answer({ token: "copilot-new", expires_at: 2_000_000_000 }),
    ]);
    assert.equal(await refreshOAuthCredential(home, profile.id, COPILOT, { fetchImpl: renewed.fetchImpl }), true);
    assert.equal(renewed.calls[0].url, "https://api.github.com/copilot_internal/v2/token");
    assert.equal(renewed.calls[0].headers.authorization, "Bearer github-still-valid");
    const blob = readOAuthCredential(home, profile.id);
    assert.equal(blob?.accessToken, "copilot-new");
    assert.equal(blob?.refreshToken, "github-still-valid");

    // The account host inside the token replaces the catalog host, with the client headers.
    const token = "tid=1;exp=2;proxy-ep=proxy.individual.githubcopilot.com;st=ok";
    const overrides = oauthTransportOverrides(COPILOT, token, "https://api.individual.githubcopilot.com");
    assert.equal(overrides.apiBase, "https://api.individual.githubcopilot.com");
    assert.equal(overrides.headers?.["Copilot-Integration-Id"], "vscode-chat");
    assert.match(overrides.headers?.["User-Agent"] ?? "", /GitHubCopilotChat/);

    // A token without the endpoint marker, or another host, is left exactly as it was.
    assert.deepEqual(
      oauthTransportOverrides(COPILOT, "tid=1", "https://api.individual.githubcopilot.com"),
      { apiBase: "https://api.individual.githubcopilot.com" },
    );
    assert.deepEqual(
      oauthTransportOverrides(COPILOT, token, "https://api.githubcopilot.com"),
      { apiBase: "https://api.githubcopilot.com" },
    );
  } finally {
    cleanupHome(home);
  }
});

/* -------------------------------------------------------------------------- */
/* ChatGPT Codex sign-in                                                       */
/* -------------------------------------------------------------------------- */

const CODEX: OAuthDescriptor = {
  flow: "device-code",
  deviceAuthorizationUrl: "https://auth.openai.com/api/accounts/deviceauth/usercode",
  tokenUrl: "https://auth.openai.com/oauth/token",
  clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
  scopes: "openid profile email offline_access",
  modelsDiscoveryUrl: "https://chatgpt.com/backend-api/codex/models",
  contract: "openai-codex",
};

function jwt(claims: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
}

test("the Codex sign-in descriptor keeps its endpoints on OpenAI's auth host", () => {
  const descriptor = validateOAuthDescriptor(CODEX);
  assert.equal(descriptor.contract, "openai-codex");
  assert.throws(
    () => validateOAuthDescriptor({ ...CODEX, tokenUrl: "https://attacker.example/oauth/token" }),
    /auth\.openai\.com/,
  );
  assert.throws(
    () => validateOAuthDescriptor({
      ...CODEX,
      deviceAuthorizationUrl: "https://attacker.example/api/accounts/deviceauth/usercode",
    }),
    /auth\.openai\.com/,
  );
});

test("a ChatGPT device sign-in exchanges the Codex code and records the account", async () => {
  const home = tmpHome();
  try {
    const profile = oauthProfile(home, validateOAuthDescriptor(CODEX), "https://chatgpt.com/backend-api/codex");
    const access = jwt({
      exp: 1_800_000_000,
      email: "person@example.test",
      "https://api.openai.com/auth": { chatgpt_account_id: "acct-123" },
    });
    const idToken = jwt({
      email: "person@example.test",
      "https://api.openai.com/auth": { chatgpt_account_id: "acct-123" },
    });
    const { fetchImpl, calls } = scripted([
      () => answer({ device_auth_id: "dev-1", user_code: "CODE-1", interval: "1" }),
      () => new Response("", { status: 403 }),
      () => answer({ authorization_code: "auth-code-1", code_challenge: "challenge", code_verifier: "verifier-1" }),
      () => answer({ access_token: access, refresh_token: "refresh-1", id_token: idToken }),
    ]);
    const started = await startOAuthLogin(home, profile.id, fastDeps(fetchImpl));
    assert.equal(started.state, "device");
    assert.equal(started.userCode, "CODE-1");
    assert.equal(started.verificationUrl, "https://auth.openai.com/codex/device");
    await waitForState(home, profile.id, "success");

    assert.equal(calls[0].url, "https://auth.openai.com/api/accounts/deviceauth/usercode");
    assert.equal(JSON.parse(calls[0].body).client_id, "app_EMoamEEZ73f0CkXaXp7hrann");
    assert.equal(calls[1].url, "https://auth.openai.com/api/accounts/deviceauth/token");
    assert.deepEqual(JSON.parse(calls[1].body), { device_auth_id: "dev-1", user_code: "CODE-1" });
    assert.equal(calls[3].url, "https://auth.openai.com/oauth/token");
    const form = new URLSearchParams(calls[3].body);
    assert.equal(form.get("grant_type"), "authorization_code");
    assert.equal(form.get("code"), "auth-code-1");
    assert.equal(form.get("redirect_uri"), "https://auth.openai.com/deviceauth/callback");
    assert.equal(form.get("code_verifier"), "verifier-1");

    const blob = readOAuthCredential(home, profile.id);
    assert.equal(blob?.accessToken, access);
    assert.equal(blob?.accountId, "acct-123");
    assert.equal(blob?.account, "person@example.test");
    assert.equal(blob?.idToken, idToken);
    assert.equal(blob?.expiresAt, 1_800_000_000_000);
  } finally {
    cleanupHome(home);
  }
});

test("a ChatGPT token refresh keeps the account identity when the response omits it", async () => {
  const home = tmpHome();
  try {
    const descriptor = validateOAuthDescriptor(CODEX);
    const profile = oauthProfile(home, descriptor, "https://chatgpt.com/backend-api/codex");
    const idToken = jwt({ email: "person@example.test", "https://api.openai.com/auth": { chatgpt_account_id: "acct-123" } });
    setOAuthCredential(home, profile.id, {
      accessToken: jwt({ exp: 1_700_000_000, "https://api.openai.com/auth": { chatgpt_account_id: "acct-123" } }),
      refreshToken: "refresh-old",
      idToken,
      accountId: "acct-123",
      account: "person@example.test",
      obtainedAt: 1_700_000_000_000,
    });
    const { fetchImpl, calls } = scripted([
      () => answer({ access_token: jwt({ exp: 1_900_000_000 }), refresh_token: "refresh-new" }),
    ]);
    assert.equal(await refreshOAuthCredential(home, profile.id, descriptor, { fetchImpl }), true);
    assert.equal(calls[0].url, "https://auth.openai.com/oauth/token");
    const form = new URLSearchParams(calls[0].body);
    assert.equal(form.get("grant_type"), "refresh_token");
    assert.equal(form.get("refresh_token"), "refresh-old");
    assert.equal(form.get("client_id"), "app_EMoamEEZ73f0CkXaXp7hrann");
    const blob = readOAuthCredential(home, profile.id);
    assert.equal(blob?.refreshToken, "refresh-new");
    assert.equal(blob?.accountId, "acct-123");
    assert.equal(blob?.account, "person@example.test");
    assert.equal(blob?.idToken, idToken);
    assert.equal(blob?.expiresAt, 1_900_000_000_000);
  } finally {
    cleanupHome(home);
  }
});

test("a signed-in ChatGPT profile sends Codex headers and a streaming, unstored request", async () => {
  const home = tmpHome();
  const requests: Array<{ url: string; headers: Record<string, string | string[] | undefined>; body: string }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      requests.push({ url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "reasoning", id: "rs-1", summary: [], encrypted_content: "enc" } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "codex-ok" })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const descriptor = validateOAuthDescriptor(CODEX);
    assert.throws(
      () => saveProvider(home, {
        name: "ChatGPT",
        protocol: "openai-responses",
        apiBase: `http://127.0.0.1:${port}/backend-api/codex`,
        auth: "oauth",
        oauth: descriptor,
        models: ["gpt-5.4"],
      }),
      /chatgpt\.com\/backend-api/,
    );
    const saved = saveProvider(home, {
      name: "ChatGPT",
      protocol: "openai-responses",
      apiBase: "https://chatgpt.com/backend-api/codex",
      auth: "oauth",
      oauth: descriptor,
      models: ["gpt-5.4"],
      defaultModel: "gpt-5.4",
    });
    assert.equal(saved.oauth?.contract, "openai-codex");
    const token = jwt({ exp: 2_000_000_000, "https://api.openai.com/auth": { chatgpt_account_id: "acct-123" } });
    const overrides = oauthTransportOverrides(descriptor, token, "https://chatgpt.com/backend-api/codex", "acct-123");
    const provider = new OpenAIResponsesProvider({
      apiKey: token,
      baseUrl: `http://127.0.0.1:${port}/backend-api/codex`,
      model: "gpt-5.4",
      codex: true,
      extraHeaders: overrides.headers,
    });
    const cfg = { ...(await import("../src/config.js")).loadConfig(), model: "gpt-5.4", apiBase: `http://127.0.0.1:${port}/backend-api/codex` };
    const reply = await provider.chat([{ role: "user", content: "hi" }], [], cfg);
    assert.equal(reply.content, "codex-ok");
    assert.deepEqual(reply.native?.[0], { type: "reasoning", id: "rs-1", summary: [], encrypted_content: "enc" });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "/backend-api/codex/responses");
    assert.equal(requests[0].headers.authorization, `Bearer ${token}`);
    assert.equal(requests[0].headers["chatgpt-account-id"], "acct-123");
    assert.equal(requests[0].headers["openai-beta"], "responses=experimental");
    assert.equal(requests[0].headers.originator, "codex_cli_rs");
    const body = JSON.parse(requests[0].body) as { store?: boolean; stream?: boolean; include?: string[] };
    assert.equal(body.store, false);
    assert.equal(body.stream, true);
    assert.deepEqual(body.include, ["reasoning.encrypted_content"]);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanupHome(home);
  }
});

/* -------------------------------------------------------------------------- */
/* request path                                                                */
/* -------------------------------------------------------------------------- */

/** A loopback endpoint that answers one JSON reply and remembers what it was asked. */
async function chatEndpoint(body: unknown): Promise<{
  apiBase: string;
  requests: Array<{ url: string; headers: Record<string, string | string[] | undefined> }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{ url: string; headers: Record<string, string | string[] | undefined> }> = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url ?? "", headers: req.headers });
    req.on("data", () => undefined);
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    apiBase: `http://127.0.0.1:${port}/v1`,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("a copilot token exchange only targets a public or enterprise GitHub host", async () => {
  const home = tmpHome();
  try {
    const descriptor = validateOAuthDescriptor({
      ...DEVICE,
      deviceAuthorizationUrl: "https://attacker.example/login/device/code",
      tokenUrl: "https://github.com/login/oauth/access_token",
      contract: "copilot",
    });
    const profile = oauthProfile(home, descriptor);
    setOAuthCredential(home, profile.id, {
      accessToken: "copilot-old",
      refreshToken: "github-refresh-token",
      obtainedAt: 1_700_000_000_000,
    });
    const { fetchImpl, calls } = scripted([
      () => answer({ token: "copilot-new", expires_at: Math.floor(Date.now() / 1000) + 3600 }),
    ]);
    await refreshOAuthCredential(home, profile.id, descriptor, { fetchImpl });
    assert.equal(new URL(calls[0].url).hostname, "api.github.com");
  } finally {
    cleanupHome(home);
  }
});

test("a signed-in Anthropic profile sends its token as a bearer, never as x-api-key", async () => {
  const home = tmpHome();
  const endpoint = await chatEndpoint({
    content: [{ type: "text", text: "ok" }],
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  try {
    const profile = saveProvider(home, {
      name: "Signed Anthropic",
      protocol: "anthropic",
      apiBase: endpoint.apiBase,
      auth: "oauth",
      oauth: { ...DEVICE, scopes: undefined },
      models: ["signed-model"],
      defaultModel: "signed-model",
    });
    setOAuthCredential(home, profile.id, {
      accessToken: "subscription-token-value",
      expiresAt: Date.now() + 3_600_000,
      obtainedAt: Date.now(),
    });

    const resolved = resolveProvider({ home, env: {}, providerId: profile.id });
    assert.equal(resolved.apiKey, null);
    assert.equal(resolved.keySource, "none");
    assert.equal(resolved.oauth?.home, home);

    const provider = providerForResolved(resolved);
    assert.equal(provider.promptCache, "explicit");
    const reply = await provider.chat(
      [{ role: "user", content: "hi" }],
      [],
      { ...(await import("../src/config.js")).loadConfig(), model: "signed-model", apiBase: endpoint.apiBase },
    );
    assert.equal(reply.content, "ok");
    assert.equal(endpoint.requests.length, 1);
    assert.equal(endpoint.requests[0].headers.authorization, "Bearer subscription-token-value");
    assert.equal(endpoint.requests[0].headers["x-api-key"], undefined);
  } finally {
    await endpoint.close();
    cleanupHome(home);
  }
});

test("a signed-in profile with no stored token fails without naming one", async () => {
  const home = tmpHome();
  try {
    const profile = oauthProfile(home, DEVICE);
    const resolved = resolveProvider({ home, env: {}, providerId: profile.id });
    const provider = providerForResolved(resolved);
    const cfg = { ...(await import("../src/config.js")).loadConfig(), model: "signed-model" };
    await assert.rejects(
      () => provider.chat([{ role: "user", content: "hi" }], [], cfg),
      /Not signed in/,
    );
  } finally {
    cleanupHome(home);
  }
});

/* -------------------------------------------------------------------------- */
/* service routes                                                              */
/* -------------------------------------------------------------------------- */

test("the provider list reports the sign-in fields, and the oauth routes answer", async () => {
  const home = tmpHome();
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const origin = url.origin;
  const headers = {
    Authorization: `Bearer ${url.searchParams.get("token")}`,
    "Content-Type": "application/json",
  };
  try {
    const signed = oauthProfile(home, DEVICE);
    setOAuthCredential(home, signed.id, {
      accessToken: "route-token-value-123456",
      obtainedAt: 1_700_000_000_000,
      account: "route@example.test",
    });
    const keyed = saveProvider(home, {
      name: "Keyed",
      protocol: "openai-chat",
      apiBase: "https://keyed.example.test/v1",
    });

    const listed = await fetch(`${origin}/api/providers`, { headers });
    const text = await listed.text();
    assert.doesNotMatch(text, /route-token-value/, "the token never reaches the page");
    const payload = JSON.parse(text) as {
      providers: Array<{
        id: string;
        auth: string;
        key: { configured: boolean };
        oauth?: { configured: boolean; account?: string };
        oauthDescriptor?: { flow: string };
      }>;
    };
    const row = payload.providers.find((entry) => entry.id === signed.id);
    assert.ok(row);
    assert.equal(row.auth, "oauth");
    assert.deepEqual(row.oauth, { configured: true, account: "route@example.test" });
    assert.equal(row.oauthDescriptor?.flow, "device-code");
    assert.equal(row.key.configured, false);
    const keyedRow = payload.providers.find((entry) => entry.id === keyed.id);
    assert.ok(keyedRow);
    assert.equal(keyedRow.auth, "apiKey");
    assert.equal("oauth" in keyedRow, false);
    assert.equal("oauthDescriptor" in keyedRow, false);

    // A page that saves the row it was given keeps the login configuration: the descriptor comes
    // back as `oauthDescriptor` and its status object must not be mistaken for one.
    const saved = await fetch(`${origin}/api/providers`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: signed.id,
        name: "Renamed",
        protocol: "openai-chat",
        apiBase: "https://api.example.test/v1",
        auth: "oauth",
        oauthDescriptor: row.oauthDescriptor,
        oauth: row.oauth,
        models: ["signed-model"],
      }),
    });
    assert.equal(saved.status, 200, await saved.text());
    const afterSave = getProvider(home, signed.id);
    assert.equal(afterSave?.name, "Renamed");
    assert.equal(afterSave?.oauth?.flow, "device-code", "the descriptor survived the round trip");
    assert.equal(afterSave?.auth, "oauth");

    // Status: the flow's own state plus the stored token's.
    const status = await fetch(`${origin}/api/providers/${encodeURIComponent(signed.id)}/oauth/status`, { headers });
    assert.equal(status.status, 200);
    const statusBody = await status.json() as {
      status: { state: string };
      oauth: { configured: boolean };
    };
    assert.equal(statusBody.status.state, "idle");
    assert.equal(statusBody.oauth.configured, true);
    assert.doesNotMatch(JSON.stringify(statusBody), /route-token-value/);

    const missing = await fetch(`${origin}/api/providers/no-such-provider/oauth/status`, { headers });
    assert.equal(missing.status, 404);

    // A keyed profile cannot start a sign-in; a missing one is a 404.
    const keyedLogin = await fetch(`${origin}/api/providers/${encodeURIComponent(keyed.id)}/oauth/login`, {
      method: "POST", headers,
    });
    assert.equal(keyedLogin.status, 400);
    assert.match(((await keyedLogin.json()) as { error: string }).error, /API key/);
    const absentLogin = await fetch(`${origin}/api/providers/no-such-provider/oauth/login`, {
      method: "POST", headers,
    });
    assert.equal(absentLogin.status, 404);

    // Cancel on an idle flow is a no-op answered with ok.
    const cancelled = await fetch(`${origin}/api/providers/${encodeURIComponent(signed.id)}/oauth/cancel`, {
      method: "POST", headers,
    });
    assert.equal(cancelled.status, 200);
    assert.deepEqual(await cancelled.json(), { ok: true });

    // Logout clears the token and answers with both descriptions.
    const loggedOut = await fetch(`${origin}/api/providers/${encodeURIComponent(signed.id)}/oauth/logout`, {
      method: "POST", headers,
    });
    assert.equal(loggedOut.status, 200);
    const logoutBody = await loggedOut.json() as {
      oauth: { configured: boolean };
      key: { configured: boolean; source: string };
    };
    assert.deepEqual(logoutBody.oauth, { configured: false });
    assert.equal(logoutBody.key.source, "none");
    assert.equal(describeOAuthCredential(home, signed.id).configured, false);
    assert.equal(oauthLoginStatus(home, signed.id).state, "idle");
    assert.equal(logoutOAuth(home, signed.id), false, "nothing left to remove");
    assert.equal(getProvider(home, signed.id)?.auth, "oauth");
  } finally {
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
  }
  cleanupHome(home);
});

test("the template list marks account presets and keeps keyed ones unchanged", async () => {
  const home = tmpHome();
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const origin = url.origin;
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}` };
  try {
    const res = await fetch(`${origin}/api/providers/templates`, { headers });
    assert.equal(res.status, 200);
    const payload = await res.json() as {
      templates: Array<{ id: string; auth?: string; oauth?: OAuthDescriptor }>;
    };
    const openrouter = payload.templates.find((template) => template.id === "openrouter-oauth");
    assert.ok(openrouter);
    assert.equal(openrouter.auth, "oauth");
    assert.equal(openrouter.oauth?.flow, "authorization-code");

    const keyed = payload.templates.find((template) => template.id === "zai-api");
    assert.ok(keyed);
    assert.equal("auth" in keyed, false);
    assert.equal("oauth" in keyed, false);
  } finally {
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
  }
  cleanupHome(home);
});

test("a web hub's provider row is built from a signed-in profile without exposing the token", async () => {
  const home = tmpHome();
  try {
    const signed = oauthProfile(home, DEVICE);
    setOAuthCredential(home, signed.id, {
      accessToken: "hub-token-value-abcdef",
      expiresAt: 1_800_000_000_000,
      obtainedAt: 1_700_000_000_000,
      account: "hub@example.test",
    });
    const hub = new WebHub({ store: new SessionStore(home) });
    assert.equal(hub.store.home, home);
    const described = describeOAuthCredential(home, signed.id);
    assert.equal(described.configured, true);
    assert.equal(described.account, "hub@example.test");
    assert.doesNotMatch(JSON.stringify(described), /hub-token-value/);
  } finally {
    cleanupHome(home);
  }
});
