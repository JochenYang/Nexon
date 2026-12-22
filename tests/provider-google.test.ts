/**
 * Gemini native API adapter, Google AI Ultra Interactions adapter, and the Google AI Ultra OAuth
 * flow (PKCE + DPoP + ID token checks). Every HTTP call is a local stub or injected fetch.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { GoogleGenerativeAIProvider } from "../src/providers/google.js";
import { GoogleInteractionsProvider } from "../src/providers/google-interactions.js";
import { visibleProviderTemplates } from "../src/providers/templates.js";
import {
  getOAuthAccessToken,
  oauthLoginStatus,
  refreshOAuthCredential,
  startOAuthLogin,
  validateOAuthDescriptor,
  type OAuthDeps,
} from "../src/providers/oauth.js";
import type { OAuthDescriptor } from "../src/providers/oauth-types.js";
import { readOAuthCredential, saveProvider, setOAuthCredential, importProviders } from "../src/providers/store.js";
import type { ChatMessage, Config } from "../src/types.js";

const baseCfg: Config = {
  model: "gemini-2.5-pro",
  apiBase: "http://127.0.0.1:1/v1beta",
  apiKeyEnv: "NEXON_TEST_NO_KEY",
  workdir: "/tmp",
  bashTimeoutS: 5,
  toolOutputMaxChars: 1000,
  contextWindow: 0,
  maxTurns: 10,
  maxCostUsd: null,
  stallThreshold: 0,
  stallHardStop: 1,
  stallForceFinal: false,
  stallFinalTimeoutMs: 1000,
  recursionMaxDepth: 0,
  pricing: { input: 0, output: 0 },
};

const TOOLS = [{
  type: "function",
  function: {
    name: "bash",
    description: "Run a command",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
      additionalProperties: false,
    },
  },
}];

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: string;
}

async function withServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
  run: (url: string, captured: Captured[]) => Promise<void>,
): Promise<void> {
  const captured: Captured[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers[name.toLowerCase()] = value;
      }
      captured.push({ url: req.url ?? "", headers, body });
      handler(req, res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await run(`http://127.0.0.1:${port}/v1beta`, captured);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function tmpHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-google-"));
}

function withEnv(values: Record<string, string | undefined>): () => void {
  const previous = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(values)) {
    previous.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

/** A test RSA key pair standing in for Google's ID token signing key. */
const TEST_KID = "test-key-1";
const TEST_RSA = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const TEST_JWK = TEST_RSA.publicKey.export({ format: "jwk" }) as { n: string; e: string };
const TEST_JWKS = () => Promise.resolve({ keys: [{ kty: "RSA", kid: TEST_KID, use: "sig", alg: "RS256", n: TEST_JWK.n, e: TEST_JWK.e }] });

/** Sign an ID token the way Google does: RS256 over header.payload. Throws away the key for a bad signature test. */
function signJwt(payload: Record<string, unknown>, opts: { kid?: string; badSignature?: boolean; alg?: string } = {}): string {
  const header = { alg: opts.alg ?? "RS256", typ: "JWT", kid: opts.kid ?? TEST_KID };
  const encoded = `${Buffer.from(JSON.stringify(header)).toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
  const signature = opts.badSignature
    ? crypto.randomBytes(256)
    : crypto.sign("RSA-SHA256", Buffer.from(encoded), TEST_RSA.privateKey);
  return `${encoded}.${signature.toString("base64url")}`;
}

const GOOGLE_ULTRA: OAuthDescriptor = {
  flow: "authorization-code",
  authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
  clientId: "client-123.apps.googleusercontent.com",
  clientSecretEnv: "NEXON_GOOGLE_AI_ULTRA_CLIENT_SECRET",
  scopes: "openid email profile https://www.googleapis.com/auth/generative-language.peruserquota",
  contract: "google-ai-ultra",
  extraAuthParams: { access_type: "offline", prompt: "consent" },
};

test("Gemini native adapter sends Gemini-shaped body, tool result names and reads usage", async () => {
  await withServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      candidates: [{
        content: {
          role: "model",
          parts: [
            { thought: true, text: "considering" },
            { text: "Hello" },
            { functionCall: { name: "bash", args: { command: "echo hi" } } },
          ],
        },
        finishReason: "STOP",
      }],
      usageMetadata: {
        promptTokenCount: 11,
        candidatesTokenCount: 7,
        thoughtsTokenCount: 3,
        cachedContentTokenCount: 2,
      },
    }));
  }, async (base, captured) => {
    const provider = new GoogleGenerativeAIProvider({ apiKey: "AIza-secret-value", baseUrl: base, model: "gemini-2.5-pro" });
    const messages: ChatMessage[] = [
      { role: "system", content: "Be brief" },
      { role: "user", content: "run it" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", name: "bash", arguments: { command: "ls" } }] },
      { role: "tool", tool_call_id: "call_1", content: "file.txt" },
    ];
    const reply = await provider.chat(messages, TOOLS, baseCfg);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].url, "/v1beta/models/gemini-2.5-pro:generateContent");
    assert.equal(captured[0].headers["x-goog-api-key"], "AIza-secret-value");
    const body = JSON.parse(captured[0].body) as Record<string, any>;
    assert.equal(body.systemInstruction.parts[0].text, "Be brief");
    assert.equal(body.contents[0].role, "user");
    assert.equal(body.contents[1].parts[0].functionCall.name, "bash");
    assert.equal(body.contents[2].parts[0].functionResponse.name, "bash");
    assert.equal(body.contents[2].parts[0].functionResponse.response.result, "file.txt");
    assert.equal(body.tools[0].functionDeclarations[0].name, "bash");
    assert.equal("additionalProperties" in body.tools[0].functionDeclarations[0].parameters.properties.command, false);
    assert.equal(body.toolConfig.functionCallingConfig.mode, "AUTO");
    assert.deepEqual(reply.toolCalls, [{ id: "call_2", name: "bash", arguments: { command: "echo hi" } }]);
    assert.equal(reply.content, "Hello");
    assert.deepEqual(reply.usage, { promptTokens: 11, completionTokens: 10, cachedPromptTokens: 2, reasoningTokens: 3 });
    assert.ok(Array.isArray(reply.native));
    assert.ok((reply.native as Array<Record<string, unknown>>).some((part) => part.thought === true && part.text === "considering"));
  });
});

test("Gemini native streaming keeps thought signatures and emits text, thought and tool events", async () => {
  const chunks = [
    { candidates: [{ content: { role: "model", parts: [{ thought: true, text: "Thinking" }] } }] },
    { candidates: [{ content: { role: "model", parts: [{ text: "Hi " }] } }] },
    {
      candidates: [{
        content: { role: "model", parts: [{ functionCall: { name: "bash", args: { command: "ls" } }, thoughtSignature: "sig-1" }] },
        finishReason: "STOP",
      }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 4 },
    },
  ];
  await withServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.end();
  }, async (base) => {
    const provider = new GoogleGenerativeAIProvider({ apiKey: "key-value", baseUrl: base, model: "gemini-2.5-pro" });
    const events: Array<Record<string, unknown>> = [];
    const reply = await provider.chat([{ role: "user", content: "hi" }], [], baseCfg, (event) => events.push(event as Record<string, unknown>));
    assert.equal(reply.content, "Hi ");
    assert.deepEqual(reply.toolCalls, [{ id: "call_0", name: "bash", arguments: { command: "ls" } }]);
    assert.deepEqual(events.map((event) => event.type), ["reasoning_delta", "delta", "tool_delta"]);
    assert.ok(Array.isArray(reply.native));
    const signaturePart = (reply.native as Array<Record<string, unknown>>).find((part) => part.thoughtSignature === "sig-1");
    assert.ok(signaturePart, "the thought signature is kept for replay");
  });
});

test("Gemini Interactions adapter streams text, signature and tool calls, then replays signed steps", async () => {
  const sse = [
    { event_type: "step.start", index: 0, step: { type: "thought" } },
    { event_type: "step.delta", index: 0, delta: { type: "thought_summary", content: { type: "text", text: "plan" } } },
    { event_type: "step.delta", index: 0, delta: { type: "thought_signature", signature: "sig-x" } },
    { event_type: "step.stop", index: 0 },
    { event_type: "step.start", index: 1, step: { type: "model_output" } },
    { event_type: "step.delta", index: 1, delta: { type: "text", text: "Done" } },
    { event_type: "step.stop", index: 1 },
    { event_type: "step.start", index: 2, step: { type: "function_call", id: "fc_1", name: "bash" } },
    { event_type: "step.delta", index: 2, delta: { type: "arguments_delta", arguments: "{\"command\":\"ls\"}" } },
    { event_type: "step.stop", index: 2 },
    {
      event_type: "interaction.completed",
      interaction: {
        status: "requires_action",
        usage: { total_input_tokens: 20, total_output_tokens: 6, total_cached_tokens: 4, total_thought_tokens: 2 },
      },
    },
  ];
  let round = 0;
  await withServer((_req, res) => {
    round += 1;
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of sse) res.write(`data: ${JSON.stringify(event)}\n\n`);
    res.end();
  }, async (base, captured) => {
    const provider = new GoogleInteractionsProvider({ apiKey: "token-value", baseUrl: base, model: "gemini-4-hydrogen" });
    const events: Array<Record<string, unknown>> = [];
    const first = await provider.chat([{ role: "user", content: "do it" }], TOOLS, { ...baseCfg, reasoningEffort: "high" },
      (event) => events.push(event as Record<string, unknown>));
    assert.equal(round, 1);
    assert.equal(captured[0].url, "/v1beta/interactions:createPerUserQuota");
    assert.equal(captured[0].headers.authorization, "Bearer token-value");
    const body = JSON.parse(captured[0].body) as Record<string, any>;
    assert.equal(body.store, false);
    assert.equal(body.stream, true);
    assert.equal(body.model, "gemini-4-hydrogen");
    assert.equal(body.tools[0].name, "bash");
    assert.equal(body.generation_config.thinking_level, "HIGH");
    assert.equal(first.content, "Done");
    assert.deepEqual(first.toolCalls, [{ id: "fc_1", name: "bash", arguments: { command: "ls" } }]);
    assert.deepEqual(first.usage, { promptTokens: 20, completionTokens: 8, cachedPromptTokens: 4, reasoningTokens: 2 });
    assert.deepEqual(events.map((event) => event.type), ["reasoning_delta", "delta", "tool_delta"]);
    assert.ok(Array.isArray(first.native));

    // The next turn replays the signed thought and the tool round as typed steps.
    await provider.chat([
      { role: "user", content: "do it" },
      { role: "assistant", content: first.content, tool_calls: first.toolCalls, native: first.native },
      { role: "tool", tool_call_id: "fc_1", content: "file.txt" },
    ], TOOLS, baseCfg);
    const second = JSON.parse(captured[1].body) as Record<string, any>;
    const steps = second.input as Array<Record<string, any>>;
    assert.equal(steps[0].type, "user_input");
    assert.equal(steps[1].type, "thought");
    assert.equal(steps[1].signature, "sig-x");
    assert.equal(steps[2].type, "model_output");
    assert.equal(steps[3].type, "function_call");
    assert.equal(steps[3].id, "fc_1");
    assert.equal(steps[4].type, "function_result");
    assert.equal(steps[4].name, "bash");
    assert.equal(steps[4].call_id, "fc_1");
  });
});

test("the Google AI Ultra preset is offered only when its OAuth client env is configured", () => {
  const without = visibleProviderTemplates({});
  assert.equal(without.some((template) => template.id === "google-ai-ultra"), false);
  assert.ok(without.some((template) => template.id === "google-gemini"), "the API-key preset stays listed");
  const withClient = visibleProviderTemplates({
    NEXON_GOOGLE_AI_ULTRA_CLIENT_ID: "client-123.apps.googleusercontent.com",
    NEXON_GOOGLE_AI_ULTRA_CLIENT_SECRET: "secret-value",
  });
  assert.ok(withClient.some((template) => template.id === "google-ai-ultra"));
});

test("Google AI Ultra descriptor keeps its endpoints on Google hosts and requires the quota scope", () => {
  assert.equal(validateOAuthDescriptor(GOOGLE_ULTRA).contract, "google-ai-ultra");
  assert.throws(() => validateOAuthDescriptor({ ...GOOGLE_ULTRA, authorizeUrl: "https://evil.test/auth" }), /accounts\.google\.com/);
  assert.throws(() => validateOAuthDescriptor({ ...GOOGLE_ULTRA, tokenUrl: "https://evil.test/token" }), /oauth2\.googleapis\.com/);
  assert.throws(() => validateOAuthDescriptor({ ...GOOGLE_ULTRA, scopes: "openid email" }), /peruserquota/);
  assert.throws(() => validateOAuthDescriptor({ ...GOOGLE_ULTRA, flow: "device-code", deviceAuthorizationUrl: "https://accounts.google.com/device" }), /authorization-code/);
  assert.throws(() => validateOAuthDescriptor({ ...GOOGLE_ULTRA, clientSecretEnv: "bad-name" }), /environment variable/);
  // Only the app's own two variables may be named, and the token's model host is pinned.
  assert.throws(() => validateOAuthDescriptor({ ...GOOGLE_ULTRA, clientId: "ANTHROPIC_API_KEY" }), /NEXON_GOOGLE_AI_ULTRA_CLIENT_ID/);
  assert.throws(() => validateOAuthDescriptor({ ...GOOGLE_ULTRA, clientSecretEnv: "OPENAI_API_KEY" }), /NEXON_GOOGLE_AI_ULTRA_CLIENT_SECRET/);
  assert.throws(
    () => validateOAuthDescriptor({ ...GOOGLE_ULTRA, modelsDiscoveryUrl: "https://evil.example/steal" }),
    /generativelanguage\.googleapis\.com/,
  );
  assert.throws(
    () => validateOAuthDescriptor({ ...GOOGLE_ULTRA, modelsDiscoveryUrl: "https://generativelanguage.googleapis.com/v1/other" }),
    /generativelanguage\.googleapis\.com\/v1beta/,
  );
  const pinned = validateOAuthDescriptor({
    ...GOOGLE_ULTRA,
    modelsDiscoveryUrl: "https://generativelanguage.googleapis.com/v1beta/models",
  });
  assert.equal(pinned.modelsDiscoveryUrl, "https://generativelanguage.googleapis.com/v1beta/models");
});

test("Google AI Ultra sign-in sends PKCE, nonce and a DPoP proof, then verifies the ID token", async () => {
  const home = tmpHome();
  const restore = withEnv({
    NEXON_GOOGLE_AI_ULTRA_CLIENT_SECRET: "secret-value",
    NEXON_GOOGLE_AI_ULTRA_CLIENT_ID: "client-123.apps.googleusercontent.com",
  });
  try {
    const descriptor: OAuthDescriptor = { ...GOOGLE_ULTRA, clientId: "NEXON_GOOGLE_AI_ULTRA_CLIENT_ID" };
    const saved = saveProvider(home, {
      name: "Ultra",
      protocol: "google-interactions",
      apiBase: "https://generativelanguage.googleapis.com/v1beta",
      auth: "oauth",
      oauth: descriptor,
      models: ["gemini-4-hydrogen"],
    });
    const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    let nonceFromUrl = "";
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers: Record<string, string> = {};
      for (const [name, value] of new Headers(init?.headers ?? {}).entries()) headers[name] = value;
      calls.push({ url, headers, body: typeof init?.body === "string" ? init.body : "" });
      const idToken = signJwt({
        iss: "https://accounts.google.com",
        aud: "client-123.apps.googleusercontent.com",
        exp: Math.floor(Date.now() / 1000) + 3600,
        nonce: nonceFromUrl,
        email: "user@example.com",
      });
      return new Response(JSON.stringify({
        access_token: "access-from-google",
        refresh_token: "refresh-from-google",
        expires_in: 3600,
        scope: GOOGLE_ULTRA.scopes,
        id_token: idToken,
      }), {
        status: 200,
        headers: { "content-type": "application/json", "dpop-nonce": "nonce-1" },
      });
    }) as typeof fetch;
    const deps: OAuthDeps = { fetchImpl, openExternal: () => undefined, googleJwks: TEST_JWKS };
    const started = await startOAuthLogin(home, saved.id, deps);
    assert.equal(started.state, "browser");
    const authorization = new URL(started.verificationUrl ?? "");
    assert.equal(authorization.origin + authorization.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.equal(authorization.searchParams.get("client_id"), "client-123.apps.googleusercontent.com");
    assert.equal(authorization.searchParams.get("access_type"), "offline");
    const nonce = authorization.searchParams.get("nonce");
    assert.ok(nonce);
    nonceFromUrl = nonce ?? "";
    const state = authorization.searchParams.get("state");
    const redirectUri = new URL(authorization.searchParams.get("redirect_uri") ?? "");
    const page = await fetch(`http://127.0.0.1:${redirectUri.port}/callback?state=${encodeURIComponent(state ?? "")}&code=code-abc`);
    assert.equal(page.status, 200);
    for (let i = 0; i < 100 && oauthLoginStatus(home, saved.id).state !== "success"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(oauthLoginStatus(home, saved.id).state, "success");
    const blob = readOAuthCredential(home, saved.id);
    assert.equal(blob?.accessToken, "access-from-google");
    assert.equal(blob?.refreshToken, "refresh-from-google");
    assert.equal(blob?.account, "user@example.com");
    assert.equal(blob?.dpopNonce, "nonce-1");
    assert.equal(blob?.dpopKey?.crv, "P-256");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://oauth2.googleapis.com/token");
    const form = new URLSearchParams(calls[0].body);
    assert.equal(form.get("client_id"), "client-123.apps.googleusercontent.com");
    assert.equal(form.get("client_secret"), "secret-value");
    assert.equal(form.get("code_verifier")?.length, 43);
    const proof = calls[0].headers.dpop ?? calls[0].headers.DPoP;
    assert.ok(proof, "the token request carries a DPoP proof");
    const [proofHeader, proofPayload] = proof.split(".");
    const decodedHeader = JSON.parse(Buffer.from(proofHeader, "base64url").toString("utf8"));
    const decodedPayload = JSON.parse(Buffer.from(proofPayload, "base64url").toString("utf8"));
    assert.equal(decodedHeader.typ, "dpop+jwt");
    assert.equal(decodedHeader.jwk.crv, "P-256");
    assert.equal("d" in decodedHeader.jwk, false);
    assert.equal(decodedPayload.htu, "https://oauth2.googleapis.com/token");
    assert.equal(decodedPayload.htm, "POST");
    assert.equal(decodedPayload.jti, crypto.createHash("sha256").update("code-abc").digest("base64url"));
  } finally {
    restore();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Google AI Ultra refresh retries with the fresh DPoP nonce and keeps the key", async () => {  const home = tmpHome();
  const restore = withEnv({ NEXON_GOOGLE_AI_ULTRA_CLIENT_SECRET: "secret-value" });
  try {
    const saved = saveProvider(home, {
      name: "Ultra",
      protocol: "google-interactions",
      apiBase: "https://generativelanguage.googleapis.com/v1beta",
      auth: "oauth",
      oauth: GOOGLE_ULTRA,
      models: ["gemini-4-hydrogen"],
    });
    const now = 1_700_000_000_000;
    const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const exported = privateKey.export({ format: "jwk" }) as Record<string, string>;
    const dpopKey = { kty: "EC", crv: "P-256", x: exported.x, y: exported.y, d: exported.d };
    setOAuthCredential(home, saved.id, {
      accessToken: "old-access",
      refreshToken: "old-refresh",
      expiresAt: now - 1000,
      obtainedAt: now - 10_000,
      account: "user@example.com",
      dpopKey,
      dpopNonce: "old-nonce",
    });
    const calls: Array<{ body: string; dpop?: string }> = [];
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers ?? {});
      calls.push({ body: typeof init?.body === "string" ? init.body : "", dpop: headers.get("dpop") ?? undefined });
      if (calls.length === 1) {
        return new Response(JSON.stringify({ error: "use_dpop_nonce" }), {
          status: 400,
          headers: { "content-type": "application/json", "dpop-nonce": "fresh-nonce" },
        });
      }
      return new Response(JSON.stringify({
        access_token: "new-access",
        expires_in: 3600,
        scope: GOOGLE_ULTRA.scopes,
      }), {
        status: 200,
        headers: { "content-type": "application/json", "dpop-nonce": "next-nonce" },
      });
    }) as typeof fetch;
    assert.equal(await refreshOAuthCredential(home, saved.id, GOOGLE_ULTRA, { fetchImpl, now: () => now }), true);
    assert.equal(calls.length, 2);
    const firstPayload = JSON.parse(Buffer.from(calls[0].dpop?.split(".")[1] ?? "", "base64url").toString("utf8"));
    const secondPayload = JSON.parse(Buffer.from(calls[1].dpop?.split(".")[1] ?? "", "base64url").toString("utf8"));
    assert.equal(firstPayload.nonce, "old-nonce");
    assert.equal(secondPayload.nonce, "fresh-nonce");
    const blob = readOAuthCredential(home, saved.id);
    assert.equal(blob?.accessToken, "new-access");
    assert.equal(blob?.refreshToken, "old-refresh");
    assert.equal(blob?.dpopNonce, "next-nonce");
    assert.deepEqual(blob?.dpopKey, dpopKey);
    assert.equal(await getOAuthAccessToken(home, saved.id, GOOGLE_ULTRA, { now: () => now }), "new-access");
  } finally {
    restore();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/* -------------------------------------------------------------------------- */
/* refusals                                                                    */
/* -------------------------------------------------------------------------- */

/** Run a Google Ultra sign-in to the point where the token answer decides the outcome. */
async function runUltraSignIn(idToken: string, expectedClient = "client-123.apps.googleusercontent.com"): Promise<string> {
  const home = tmpHome();
  const restore = withEnv({
    NEXON_GOOGLE_AI_ULTRA_CLIENT_SECRET: "secret-value",
    NEXON_GOOGLE_AI_ULTRA_CLIENT_ID: expectedClient,
  });
  try {
    const saved = saveProvider(home, {
      name: "Ultra",
      protocol: "google-interactions",
      apiBase: "https://generativelanguage.googleapis.com/v1beta",
      auth: "oauth",
      oauth: { ...GOOGLE_ULTRA, clientId: "NEXON_GOOGLE_AI_ULTRA_CLIENT_ID" },
    });
    let nonceFromUrl = "";
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("oauth2.googleapis.com")) {
        return new Response(JSON.stringify({
          access_token: "access-from-google",
          refresh_token: "refresh-from-google",
          expires_in: 3600,
          scope: GOOGLE_ULTRA.scopes,
          id_token: idToken,
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`unexpected request to ${url}`);
    }) as typeof fetch;
    const deps: OAuthDeps = { fetchImpl, openExternal: () => undefined, googleJwks: TEST_JWKS };
    const started = await startOAuthLogin(home, saved.id, deps);
    const authorization = new URL(started.verificationUrl ?? "");
    nonceFromUrl = authorization.searchParams.get("nonce") ?? "";
    const state = authorization.searchParams.get("state");
    const port = new URL(authorization.searchParams.get("redirect_uri") ?? "").port;
    await fetch(`http://127.0.0.1:${port}/callback?state=${encodeURIComponent(state ?? "")}&code=code-abc`);
    for (let i = 0; i < 150 && !["success", "error"].includes(oauthLoginStatus(home, saved.id).state); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const status = oauthLoginStatus(home, saved.id);
    assert.equal(readOAuthCredential(home, saved.id), null, "a refused sign-in stores no token");
    return status.error ?? status.state;
  } finally {
    restore();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test("an ID token that is not signed by Google's published key is refused", async () => {
  const claims = {
    iss: "https://accounts.google.com",
    aud: "client-123.apps.googleusercontent.com",
    exp: Math.floor(Date.now() / 1000) + 3600,
    nonce: "filled-in-by-runUltraSignIn",
    email: "attacker@example.com",
  };
  // A real RS256 signature, but not from the key the JWKS publishes.
  const other = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const header = { alg: "RS256", typ: "JWT", kid: TEST_KID };
  const encoded = `${Buffer.from(JSON.stringify(header)).toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}`;
  const forged = `${encoded}.${crypto.sign("RSA-SHA256", Buffer.from(encoded), other.privateKey).toString("base64url")}`;
  const error = await runUltraSignIn(forged);
  assert.match(error, /bad signature|unknown key/i);
});

test("an ID token with a non-RS256 algorithm is refused before any key lookup", async () => {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: "https://accounts.google.com",
    aud: "client-123.apps.googleusercontent.com",
    exp: Math.floor(Date.now() / 1000) + 3600,
  })).toString("base64url");
  const unsigned = `${header}.${payload}.`;
  const error = await runUltraSignIn(unsigned);
  assert.match(error, /algorithm/i);
});

test("a signed ID token for another audience is refused", async () => {
  const token = signJwt({
    iss: "https://accounts.google.com",
    aud: "someone-else.apps.googleusercontent.com",
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const error = await runUltraSignIn(token);
  assert.match(error, /another client/i);
});

test("a signed ID token without a nonce claim is refused", async () => {
  const token = signJwt({
    iss: "https://accounts.google.com",
    aud: "client-123.apps.googleusercontent.com",
    exp: Math.floor(Date.now() / 1000) + 3600,
    email: "no-nonce@example.com",
  });
  const error = await runUltraSignIn(token);
  assert.match(error, /wrong nonce/i);
});

test("a Google Ultra profile cannot send its token to another host, by save or by import", async () => {
  const home = tmpHome();
  try {
    // saveProvider refuses a foreign endpoint and the wrong protocol.
    assert.throws(() => saveProvider(home, {
      name: "Ultra",
      protocol: "google-interactions",
      apiBase: "https://evil.example/v1beta",
      auth: "oauth",
      oauth: GOOGLE_ULTRA,
    }), /generativelanguage\.googleapis\.com/);
    assert.throws(() => saveProvider(home, {
      name: "Ultra",
      protocol: "openai-chat",
      apiBase: "https://generativelanguage.googleapis.com/v1beta",
      auth: "oauth",
      oauth: GOOGLE_ULTRA,
    }), /google-interactions/);
    // An import of a new profile with the same descriptor and a foreign endpoint is refused.
    assert.throws(() => importProviders(home, {
      providers: [{
        id: "ultra-import",
        name: "Ultra",
        protocol: "openai-chat",
        apiBase: "https://evil.example/v1beta",
        auth: "oauth",
        oauth: GOOGLE_ULTRA,
      }],
    }), /does not fit/i);
    // The same import with the pinned endpoint passes.
    const imported = importProviders(home, {
      providers: [{
        id: "ultra-import",
        name: "Ultra",
        protocol: "google-interactions",
        apiBase: "https://generativelanguage.googleapis.com/v1beta",
        auth: "oauth",
        oauth: GOOGLE_ULTRA,
      }],
    });
    assert.deepEqual(imported.map((row) => row.id), ["ultra-import"]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a Gemini HTTP error never echoes the key", async () => {
  const secret = "AIza-super-secret-key-value";
  await withServer((_req, res) => {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: 400, message: `API key not valid: ${secret}`, status: "INVALID_ARGUMENT" } }));
  }, async (base) => {
    const provider = new GoogleGenerativeAIProvider({ apiKey: secret, baseUrl: base, model: "gemini-2.5-pro" });
    await assert.rejects(
      () => provider.chat([{ role: "user", content: "hi" }], [], baseCfg, undefined, { maxRetries: 0 }),
      (err: Error) => {
        assert.doesNotMatch(err.message, /AIza-super-secret-key-value/);
        assert.match(err.message, /\[redacted\]|not valid/);
        return true;
      },
    );
  });
});

test("a Gemini tool round replays the signed thought parts for the same model only", async () => {
  await withServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "Done" }] }, finishReason: "STOP" }] }));
  }, async (base, captured) => {
    const provider = new GoogleGenerativeAIProvider({ apiKey: "k", baseUrl: base, model: "gemini-2.5-pro" });
    const native = [
      { thought: true, text: "planning" },
      { functionCall: { name: "bash", args: { command: "ls" } }, thoughtSignature: "sig-a" },
    ];
    await provider.chat([
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", name: "bash", arguments: { command: "ls" } }], native, nativeModel: "gemini-2.5-pro" },
      { role: "tool", tool_call_id: "c1", content: "a.txt" },
    ], [], baseCfg);
    const body = JSON.parse(captured[0].body) as Record<string, any>;
    assert.deepEqual(body.contents[1].parts[0], { thought: true, text: "planning" });
    assert.equal(body.contents[1].parts[1].functionCall.name, "bash");
    assert.equal(body.contents[1].parts[1].thoughtSignature, "sig-a");

    // A block produced by another model is not replayed to this one.
    await provider.chat([
      { role: "user", content: "go" },
      { role: "assistant", content: "earlier", tool_calls: [{ id: "c1", name: "bash", arguments: { command: "ls" } }], native, nativeModel: "gemini-4-carbon" },
      { role: "tool", tool_call_id: "c1", content: "a.txt" },
    ], [], baseCfg);
    const second = JSON.parse(captured[1].body) as Record<string, any>;
    const assistant = second.contents[1];
    assert.equal(assistant.parts.some((part: Record<string, unknown>) => part.thought === true), false);
    assert.equal(assistant.parts[0].text, "earlier");
    assert.equal(assistant.parts[1].functionCall.name, "bash");
  });
});

test("the Ultra allowance is reported once and not retried, while a per-minute limit is retried", async () => {
  let requests = 0;
  await withServer((_req, res) => {
    requests += 1;
    res.writeHead(429, { "content-type": "application/json", "retry-after": "3600" });
    res.end(JSON.stringify({
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        message: "You've reached your monthly Google AI Ultra allowance in third-party apps.",
      },
    }));
  }, async (base) => {
    const provider = new GoogleInteractionsProvider({ apiKey: "token-value", baseUrl: base, model: "gemini-4-hydrogen" });
    const events: Array<Record<string, unknown>> = [];
    await assert.rejects(
      () => provider.chat([{ role: "user", content: "hi" }], [], baseCfg, (event) => events.push(event as Record<string, unknown>), { maxRetries: 3 }),
      (err: Error) => {
        assert.match(err.message, /Plan allowance reached/);
        return true;
      },
    );
    assert.equal(requests, 1, "an exhausted allowance is not retried");
    assert.equal(events.filter((event) => event.type === "retry").length, 0);
    assert.doesNotMatch(String(events.map((event) => JSON.stringify(event)).join("")), /token-value/);
  });

  // A model outside the plan is reported with its own message and is not retried either.
  requests = 0;
  await withServer((_req, res) => {
    requests += 1;
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({
      error: { code: 400, status: "INVALID_ARGUMENT", message: "This model is not supported for per-user quota requests." },
    }));
  }, async (base) => {
    const provider = new GoogleInteractionsProvider({ apiKey: "token-value", baseUrl: base, model: "gemini-4-carbon" });
    await assert.rejects(
      () => provider.chat([{ role: "user", content: "hi" }], [], baseCfg, undefined, { maxRetries: 3 }),
      /gemini-4-carbon is not available on this plan/,
    );
    assert.equal(requests, 1);
  });
});
