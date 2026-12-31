import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AddressInfo } from "node:net";

import { startServer, type RunningServer } from "../src/server.js";
import { SessionStore, loadSettings, saveSettings } from "../src/session.js";
import { getStoredSecret, putStoredSecret, saveProvider, setKey } from "../src/providers/store.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import type { FetchLike } from "../src/code-review/types.js";
import { isControllerCall } from "./fixtures/naming.js";

const ENV_KEYS = [
  "NEXON_GITHUB_CLIENT_ID",
  "NEXON_GITEE_CLIENT_ID",
  "NEXON_GITEE_CLIENT_SECRET",
  "NEXON_CNB_CLIENT_ID",
  "NEXON_CNB_CLIENT_SECRET",
] as const;

const GH_TOKEN = "gho_fake_token_value_9f3a2b";
const GH_DEVICE_CODE = "gh-device-code-secret-77";
const GITEE_CLIENT_SECRET = "gitee-client-secret-value";
const MODEL_KEY = "sk-model-secret-value-123";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function clearEnv<T>(fn: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

interface RecordedCall {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

function recordingFetch(handler: (call: RecordedCall, index: number) => Response | Promise<Response>): {
  fetchImpl: FetchLike;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const call: RecordedCall = {
      url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
    };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
  return { fetchImpl, calls };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

interface Ctx {
  home: string;
  running: RunningServer;
  base: string;
  headers: Record<string, string>;
  request: (method: string, route: string, body?: unknown) => Promise<{ status: number; json: Record<string, unknown>; text: string }>;
}

async function withServer(
  codeReviewFetch: FetchLike | undefined,
  fn: (ctx: Ctx) => Promise<void>,
  extra: { provider?: Provider } = {},
): Promise<void> {
  const home = tmp("nexon-code-review-home-");
  const running = await startServer({
    store: new SessionStore(home),
    mcp: false,
    ...(codeReviewFetch ? { codeReviewFetch } : {}),
    ...(extra.provider ? { provider: extra.provider } : {}),
  });
  const base = running.url.split("?")[0];
  const token = new URL(running.url).searchParams.get("token")!;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const request = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`${base}${route}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Keep the raw text for diagnostics.
    }
    return { status: res.status, json: parsed as Record<string, unknown>, text };
  };
  try {
    await fn({ home, running, base, headers, request });
  } finally {
    running.hub.close();
    running.http.close();
    running.http.closeAllConnections?.();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function githubPrList(repo: string, items: Array<{ number: number; title: string }>): Response {
  return jsonResponse(items.map((item) => ({
    number: item.number,
    title: item.title,
    user: { login: "alice" },
    state: "open",
    updated_at: "2026-01-02T00:00:00Z",
    created_at: "2026-01-01T00:00:00Z",
    html_url: `https://github.com/${repo}/pull/${item.number}`,
    head: { ref: "feat/x", sha: "head-a" },
    base: { ref: "main", sha: "base-a" },
    body: "pr body",
  })));
}

function githubDetail(repo: string, number: number, headSha: string, baseSha = "base-a"): Response {
  return jsonResponse({
    number,
    title: "Fix bug",
    user: { login: "alice" },
    state: "open",
    updated_at: "2026-01-02T00:00:00Z",
    created_at: "2026-01-01T00:00:00Z",
    html_url: `https://github.com/${repo}/pull/${number}`,
    head: { ref: "feat/x", sha: headSha },
    base: { ref: "main", sha: baseSha },
    body: "pr body",
  });
}

async function connectGithub(home: string): Promise<void> {
  putStoredSecret(home, "code-review:github", JSON.stringify({ accessToken: GH_TOKEN, account: "octocat" }));
}

function seedRepo(home: string, platform: "github" | "gitee" | "cnb", repo: string, account = "octocat"): void {
  saveSettings({ code_review: { connections: { [platform]: { account, repos: [repo] } }, chats: {} } }, home);
}

function draftFor(platform: string, repo: string, number: number, headSha: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    snapshot: {
      platform,
      connectionId: `code-review:${platform}`,
      repo,
      number,
      headSha,
      baseSha: "base-a",
      complete: true,
      omissions: [],
    },
    findings: [
      { priority: "P1", title: "Missing check", path: "src/a.ts", line: 2, body: "Add a guard." },
    ],
    summary: "Overall summary",
    stale: false,
    createdAt: Date.now(),
    ...extra,
  };
}

class ScriptedProvider implements Provider {
  readonly seen: ChatMessage[][] = [];
  async chat(messages: ChatMessage[], _tools: unknown[]): Promise<ModelReply> {
    if (!isControllerCall(messages)) this.seen.push(messages);
    return { content: "OK", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } };
  }
}

test("state reports the three platforms; GitHub and CNB are ready to connect out of the box and Gitee waits for its secret", async () => {
  await clearEnv(async () => {
    await withServer(undefined, async ({ request }) => {
      const state = await request("GET", "api/code-review/state");
      assert.equal(state.status, 200);
      const platforms = state.json.platforms as Record<string, Record<string, unknown>>;
      assert.deepEqual(Object.keys(platforms).sort(), ["cnb", "gitee", "github"]);
      for (const id of ["github", "gitee", "cnb"]) {
        assert.equal(platforms[id].connected, false);
        assert.deepEqual(platforms[id].repos, []);
        assert.ok(platforms[id].capabilities);
        const capabilities = platforms[id].capabilities as Record<string, unknown>;
        // Only GitHub's merge request carries the reviewed head sha as a guard.
        assert.equal(capabilities.mergeHeadGuard, id === "github");
      }
      assert.equal(platforms.github.configured, true);
      assert.equal(platforms.cnb.configured, true);
      assert.equal(platforms.gitee.configured, false);
      assert.deepEqual(state.json.review, { model: "", provider: "" });

      const unconfigured = await request("POST", "api/code-review/connect/start", { platform: "gitee" });
      assert.equal(unconfigured.status, 400);
      assert.equal(unconfigured.json.code, "oauth_app_not_configured");
      assert.equal(typeof unconfigured.json.error, "string");
      const unknown = await request("POST", "api/code-review/connect/start", { platform: "gitlab" });
      assert.equal(unknown.status, 400);

      // Gitee uses the user's own OAuth app: both id and secret are saved through the page.
      const idOnly = await request("POST", "api/code-review/app", { platform: "gitee", clientId: "my-gitee-id" });
      assert.equal(idOnly.json.configured, false);
      const saved = await request("POST", "api/code-review/app", {
        platform: "gitee",
        clientId: "my-gitee-id",
        clientSecret: GITEE_CLIENT_SECRET,
      });
      assert.equal(saved.status, 200);
      assert.equal(saved.json.configured, true);
      assert.equal(saved.json.hasClientSecret, true);
      assert.equal(saved.text.includes(GITEE_CLIENT_SECRET), false);
      const after = await request("GET", "api/code-review/state");
      assert.equal((after.json.platforms as Record<string, Record<string, unknown>>).gitee.configured, true);
      const cleared = await request("POST", "api/code-review/app", { platform: "gitee", remove: true });
      assert.equal(cleared.json.configured, false);
    });
  });
});

test("GitHub device flow stores the credential, reports the account, hides tokens and disconnects cleanly", async () => {
  await clearEnv(async () => {
    process.env.NEXON_GITHUB_CLIENT_ID = "gh-client-id";
    let pollCount = 0;
    const fake = recordingFetch((call) => {
      if (call.url === "https://github.com/login/device/code") {
        return jsonResponse({
          device_code: GH_DEVICE_CODE,
          user_code: "ABCD-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        });
      }
      if (call.url === "https://github.com/login/oauth/access_token") {
        pollCount += 1;
        if (pollCount === 1) return jsonResponse({ error: "authorization_pending" });
        return jsonResponse({ access_token: GH_TOKEN, token_type: "bearer", scope: "repo", expires_in: 3600 });
      }
      if (call.url === "https://api.github.com/user") {
        return jsonResponse({ login: "octocat", name: "The Octocat" });
      }
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });
    await withServer(fake.fetchImpl, async ({ home, request }) => {
      const started = await request("POST", "api/code-review/connect/start", { platform: "github" });
      assert.equal(started.status, 200);
      assert.equal(started.json.kind, "device");
      assert.equal(started.json.userCode, "ABCD-1234");
      assert.equal(started.json.verificationUrl, "https://github.com/login/device");
      assert.equal(typeof started.json.expiresAt, "number");
      assert.equal(started.text.includes(GH_DEVICE_CODE), false);
      assert.equal(started.text.includes(GH_TOKEN), false);

      const pending = await request("POST", "api/code-review/connect/poll", { platform: "github" });
      assert.deepEqual(pending.json, { status: "pending" });

      const success = await request("POST", "api/code-review/connect/poll", { platform: "github" });
      assert.equal(success.status, 200);
      assert.deepEqual(success.json, { status: "success", account: "The Octocat" });
      assert.equal(success.text.includes(GH_TOKEN), false);

      const stored = getStoredSecret(home, "code-review:github");
      assert.ok(stored, "the credential is in credentials.json");
      assert.ok(stored!.includes(GH_TOKEN));
      assert.ok(fs.readFileSync(path.join(home, "credentials.json"), "utf8").includes(GH_TOKEN));

      const state = await request("GET", "api/code-review/state");
      assert.equal(state.text.includes(GH_TOKEN), false);
      const github = (state.json.platforms as Record<string, Record<string, unknown>>).github;
      assert.equal(github.connected, true);
      assert.equal(github.account, "The Octocat");
      assert.equal(github.configured, true);

      const disconnected = await request("POST", "api/code-review/disconnect", { platform: "github" });
      assert.deepEqual(disconnected.json, { ok: true });
      assert.equal(getStoredSecret(home, "code-review:github"), null);
      const after = await request("GET", "api/code-review/state");
      assert.equal((after.json.platforms as Record<string, Record<string, unknown>>).github.connected, false);
      const persisted = loadSettings(home).code_review as { connections?: Record<string, unknown> } | null | undefined;
      assert.equal(persisted?.connections?.github, undefined);
    });
  });
});

test("Gitee authorization-code start returns a loopback redirect_uri and requires a client id", async () => {
  await clearEnv(async () => {
    await withServer(undefined, async ({ request }) => {
      const unconfigured = await request("POST", "api/code-review/connect/start", { platform: "gitee" });
      assert.equal(unconfigured.status, 400);
      assert.equal(unconfigured.json.code, "oauth_app_not_configured");
    });
    process.env.NEXON_GITEE_CLIENT_ID = "gitee-client-id";
    process.env.NEXON_GITEE_CLIENT_SECRET = GITEE_CLIENT_SECRET;
    await withServer(undefined, async ({ request }) => {
      const started = await request("POST", "api/code-review/connect/start", { platform: "gitee" });
      assert.equal(started.status, 200);
      assert.equal(started.json.kind, "browser");
      assert.equal(typeof started.json.expiresAt, "number");
      assert.equal(started.text.includes(GITEE_CLIENT_SECRET), false);
      const authorizeUrl = new URL(String(started.json.authorizeUrl));
      assert.equal(authorizeUrl.origin, "https://gitee.com");
      assert.equal(authorizeUrl.pathname, "/oauth/authorize");
      assert.equal(authorizeUrl.searchParams.get("client_id"), "gitee-client-id");
      assert.match(authorizeUrl.searchParams.get("redirect_uri") ?? "", /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      assert.match(authorizeUrl.searchParams.get("state") ?? "", /^[a-f0-9]{32,}$/);
      const polled = await request("POST", "api/code-review/connect/poll", { platform: "gitee" });
      assert.deepEqual(polled.json, { status: "pending" });
      await request("POST", "api/code-review/disconnect", { platform: "gitee" });
    });
  });
});

test("repos validates format and connection, dedupes, persists, removes and enforces the cap", async () => {
  await clearEnv(async () => {
    await withServer(undefined, async ({ home, request }) => {
      const notConnected = await request("POST", "api/code-review/repos", { platform: "github", repo: "acme/app", action: "add" });
      assert.equal(notConnected.status, 400);
      assert.equal(notConnected.json.code, "not_connected");

      await connectGithub(home);
      for (const bad of ["", "noslash", "a/", "/b", "a//b", "../x", "a/../b", " a/b", "a/b ", "a b/c", "x".repeat(201)]) {
        const res = await request("POST", "api/code-review/repos", { platform: "github", repo: bad, action: "add" });
        assert.equal(res.status, 400, `refuses ${JSON.stringify(bad)}`);
      }

      const added = await request("POST", "api/code-review/repos", { platform: "github", repo: "acme/app", action: "add" });
      assert.equal(added.status, 200);
      assert.equal(added.json.ok, true);
      const state = added.json.state as { platforms: Record<string, { repos: string[] }> };
      assert.deepEqual(state.platforms.github.repos, ["acme/app"]);

      const duplicate = await request("POST", "api/code-review/repos", { platform: "github", repo: "acme/app", action: "add" });
      assert.deepEqual((duplicate.json.state as { platforms: Record<string, { repos: string[] }> }).platforms.github.repos, ["acme/app"]);
      assert.deepEqual(
        (loadSettings(home).code_review as { connections: Record<string, { repos: string[] }> }).connections.github.repos,
        ["acme/app"],
      );

      const removed = await request("POST", "api/code-review/repos", { platform: "github", repo: "acme/app", action: "remove" });
      assert.deepEqual((removed.json.state as { platforms: Record<string, { repos: string[] }> }).platforms.github.repos, []);

      for (let i = 0; i < 50; i += 1) {
        const res = await request("POST", "api/code-review/repos", { platform: "github", repo: `acme/r${i}`, action: "add" });
        assert.equal(res.status, 200);
      }
      const over = await request("POST", "api/code-review/repos", { platform: "github", repo: "acme/one-too-many", action: "add" });
      assert.equal(over.status, 400);
      assert.equal(over.json.code, "repo_limit");
    });
  });
});

test("pulls aggregates added repositories, isolates per-repo failures and supports an explicit filter", async () => {
  await clearEnv(async () => {
    const fake = recordingFetch((call) => {
      if (call.url.startsWith("https://api.github.com/repos/acme/one/pulls?")) {
        const q = new URL(call.url).searchParams;
        assert.equal(q.get("state"), "open");
        assert.equal(q.get("per_page"), "50");
        assert.equal(q.get("page"), "1");
        return githubPrList("acme/one", [{ number: 1, title: "One" }, { number: 2, title: "Two" }]);
      }
      if (call.url.startsWith("https://api.github.com/repos/acme/two/pulls?")) {
        return jsonResponse({ message: "boom" }, 500);
      }
      throw new Error(`unexpected request: ${call.url}`);
    });
    await withServer(fake.fetchImpl, async ({ home, request }) => {
      await connectGithub(home);
      saveSettings({ code_review: { connections: { github: { account: "octocat", repos: ["acme/one", "acme/two"] } }, chats: {} } }, home);

      const res = await request("GET", "api/code-review/pulls");
      assert.equal(res.status, 200);
      const pulls = res.json.pulls as Array<Record<string, unknown>>;
      assert.equal(pulls.length, 2);
      assert.equal(pulls[0].platform, "github");
      assert.equal(pulls[0].repo, "acme/one");
      const errors = res.json.errors as Array<Record<string, unknown>>;
      assert.equal(errors.length, 1);
      assert.equal(errors[0].repo, "acme/two");
      assert.equal(errors[0].platform, "github");
      assert.equal(typeof errors[0].message, "string");
      assert.equal(res.json.truncated, false);

      const filtered = await request("GET", "api/code-review/pulls?platform=github&repo=acme/one");
      assert.equal(filtered.status, 200);
      assert.equal((filtered.json.pulls as unknown[]).length, 2);
      assert.deepEqual(filtered.json.errors, []);

      const missing = await request("GET", "api/code-review/pulls?platform=github&repo=acme/missing");
      assert.equal(missing.status, 404);
      assert.equal(missing.json.code, "repo_not_added");
    });
  });
});

test("authored pull requests from unadded repositories appear in listPulls and stay reachable", async () => {
  await clearEnv(async () => {
    const searched: string[] = [];
    const fake = recordingFetch((call) => {
      if (call.url === "https://api.github.com/user") {
        return jsonResponse({ login: "octocat", name: "The Octocat", id: 1 });
      }
      if (call.url.startsWith("https://api.github.com/repos/acme/one/pulls?")) {
        return githubPrList("acme/one", [{ number: 1, title: "Added repo PR" }]);
      }
      if (call.url.startsWith("https://api.github.com/repos/acme/elsewhere/pulls?")) {
        return githubPrList("acme/elsewhere", [{ number: 9, title: "Elsewhere PR" }]);
      }
      if (call.url.startsWith("https://api.github.com/search/issues?")) {
        const q = new URL(call.url).searchParams.get("q") ?? "";
        searched.push(q);
        if (q.includes("author:@me")) {
          return jsonResponse({
            total_count: 2,
            incomplete_results: false,
            items: [
              {
                number: 1, title: "Search title for added PR", user: { login: "octocat" }, state: "open",
                updated_at: "2026-01-02T00:00:00Z", created_at: "2026-01-01T00:00:00Z",
                html_url: "https://github.com/acme/one/pull/1",
                repository_url: "https://api.github.com/repos/acme/one",
              },
              {
                number: 9, title: "Elsewhere PR", user: { login: "octocat" }, state: "open",
                updated_at: "2026-01-02T00:00:00Z", created_at: "2026-01-01T00:00:00Z",
                html_url: "https://github.com/acme/elsewhere/pull/9",
                repository_url: "https://api.github.com/repos/acme/elsewhere",
              },
            ],
          });
        }
        return jsonResponse({ total_count: 0, incomplete_results: false, items: [] });
      }
      if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/elsewhere/pulls/9") {
        return githubDetail("acme/elsewhere", 9, "head-e");
      }
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/elsewhere/pulls/9/files")) {
        return jsonResponse([{ filename: "src/e.ts", status: "modified", additions: 1, deletions: 0, patch: "@@" }]);
      }
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/elsewhere/issues/9/comments")) return jsonResponse([]);
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/elsewhere/pulls/9/comments")) return jsonResponse([]);
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/elsewhere/pulls/9/reviews")) return jsonResponse([]);
      if (call.method === "POST" && call.url === "https://api.github.com/repos/acme/elsewhere/issues/9/comments") {
        return jsonResponse({ id: 77, user: { login: "octocat" }, body: "note", created_at: "2026-01-05T00:00:00Z" }, 201);
      }
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });
    await withServer(fake.fetchImpl, async ({ home, request }) => {
      await connectGithub(home);
      seedRepo(home, "github", "acme/one");

      const res = await request("GET", "api/code-review/pulls");
      assert.equal(res.status, 200, res.text);
      const pulls = res.json.pulls as Array<Record<string, unknown>>;
      const added = pulls.find((row) => row.repo === "acme/one" && row.number === 1);
      assert.ok(added, "the added-repo PR is in the list");
      assert.equal(added!.title, "Added repo PR", "the added-repo entry keeps its existing fields");
      assert.equal(added!.isMine, false, "the added-repo entry keeps its computed ownership (author alice)");
      const authored = pulls.find((row) => row.repo === "acme/elsewhere" && row.number === 9);
      assert.ok(authored, "the authored PR from an unadded repo is included");
      assert.equal(authored!.title, "Elsewhere PR");
      assert.equal(authored!.isMine, true);
      assert.equal(pulls.filter((row) => row.repo === "acme/one" && row.number === 1).length, 1, "duplicates collapse");
      assert.ok(searched.some((q) => q.includes("is:pr author:@me state:open")), "authored search used the open state");

      // The state filter is carried into the authored search, so closed authored PRs are listed
      // when the closed view asks for them and never in the open view.
      await request("GET", "api/code-review/pulls?state=closed");
      assert.ok(searched.some((q) => q.includes("is:pr author:@me state:closed")), "authored search followed the closed state");
      await request("GET", "api/code-review/pulls?state=all");
      assert.ok(searched.some((q) => q === "is:pr author:@me"), "the all-state search carries no state qualifier");

      // Detail, writeback and chat all reach the authored PR through the cached authored list.
      const detail = await request("GET", "api/code-review/pull?platform=github&repo=acme/elsewhere&number=9");
      assert.equal(detail.status, 200, detail.text);
      assert.equal((detail.json.pull as Record<string, unknown>).number, 9);

      const wrote = await request("POST", "api/code-review/writeback", {
        platform: "github", repo: "acme/elsewhere", number: 9, kind: "comment", body: "note", headSha: "head-e", confirm: true,
      });
      assert.equal(wrote.status, 200, wrote.text);
      assert.equal(wrote.json.ok, true);

      const filtered = await request("GET", "api/code-review/pulls?platform=github&repo=acme/elsewhere");
      assert.equal(filtered.status, 200, filtered.text);
      assert.equal((filtered.json.pulls as unknown[]).length, 1);

      // A repo that is neither added nor holds an authored PR stays closed.
      const blocked = await request("GET", "api/code-review/pull?platform=github&repo=acme/other&number=3");
      assert.equal(blocked.status, 404);
      assert.equal(blocked.json.code, "repo_not_added");
      const blockedFilter = await request("GET", "api/code-review/pulls?platform=github&repo=acme/other");
      assert.equal(blockedFilter.status, 404);
      assert.equal(blockedFilter.json.code, "repo_not_added");

      // Disconnect invalidates the authored cache too.
      await request("POST", "api/code-review/disconnect", { platform: "github" });
      await connectGithub(home);
      seedRepo(home, "github", "acme/one");
      const afterDisconnect = await request("GET", "api/code-review/pull?platform=github&repo=acme/elsewhere&number=9");
      assert.equal(afterDisconnect.status, 404);
      assert.equal(afterDisconnect.json.code, "repo_not_added");
    });
  });
});

test("authored PR search of a full page marks the pull list truncated", async () => {
  await clearEnv(async () => {
    const items = Array.from({ length: 100 }, (_, index) => ({
      number: index + 500,
      title: `Authored ${index + 500}`,
      user: { login: "octocat" },
      state: "open",
      updated_at: "2026-01-02T00:00:00Z",
      created_at: "2026-01-01T00:00:00Z",
      html_url: `https://github.com/acme/many/pull/${index + 500}`,
      repository_url: "https://api.github.com/repos/acme/many",
    }));
    const fake = recordingFetch((call) => {
      if (call.url === "https://api.github.com/user") return jsonResponse({ login: "octocat" });
      if (call.url.startsWith("https://api.github.com/search/issues?") && call.url.includes("author%3A%40me")) {
        return jsonResponse({ total_count: 100, incomplete_results: false, items });
      }
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });
    await withServer(fake.fetchImpl, async ({ home, request }) => {
      await connectGithub(home);
      saveSettings({ code_review: { connections: { github: { account: "octocat", repos: [] } }, chats: {} } }, home);
      const res = await request("GET", "api/code-review/pulls");
      assert.equal(res.status, 200, res.text);
      assert.equal((res.json.pulls as unknown[]).length, 100);
      assert.equal(res.json.truncated, true);
    });
  });
});

test("pull returns snapshot, files, comments and reviews, and marks a racing head stale", async () => {
  await clearEnv(async () => {
    let detailCalls = 0;
    const fake = recordingFetch((call) => {
      if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/one/pulls/7") {
        detailCalls += 1;
        return githubDetail("acme/one", 7, "head-a");
      }
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/one/pulls/7/files")) {
        return jsonResponse([
          { filename: "src/a.ts", status: "modified", additions: 2, deletions: 1, patch: "@@ -1 +1,2 @@" },
        ]);
      }
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/one/issues/7/comments")) {
        return jsonResponse([{ id: 11, user: { login: "bob" }, body: "looks good", created_at: "2026-01-02T00:00:00Z" }]);
      }
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/one/pulls/7/comments")) {
        return jsonResponse([]);
      }
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/one/pulls/7/reviews")) {
        return jsonResponse([{ id: 21, user: { login: "carol" }, body: "please fix", state: "CHANGES_REQUESTED", submitted_at: "2026-01-02T01:00:00Z" }]);
      }
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });
    await withServer(fake.fetchImpl, async ({ home, request }) => {
      await connectGithub(home);
      seedRepo(home, "github", "acme/one");
      const res = await request("GET", "api/code-review/pull?platform=github&repo=acme/one&number=7");
      assert.equal(res.status, 200);
      assert.equal(res.json.stale, false);
      assert.equal((res.json.pull as Record<string, unknown>).headSha, "head-a");
      assert.equal((res.json.snapshot as Record<string, unknown>).headSha, "head-a");
      assert.equal((res.json.files as unknown[]).length, 1);
      assert.equal((res.json.comments as unknown[]).length, 1);
      const reviews = res.json.reviews as { supported: boolean; items: unknown[] };
      assert.equal(reviews.supported, true);
      assert.equal(reviews.items.length, 1);
      assert.deepEqual(res.json.errors, []);
      assert.equal(detailCalls, 2, "snapshot reads detail before and after files");
      assert.equal(res.json.chatSessionId, null);
    });

    let raceCalls = 0;
    const racing = recordingFetch((call) => {
      if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/one/pulls/7") {
        raceCalls += 1;
        return githubDetail("acme/one", 7, raceCalls === 1 ? "head-a" : "head-b");
      }
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/one/pulls/7/files")) {
        return jsonResponse([{ filename: "src/a.ts", status: "modified", additions: 1, deletions: 0, patch: "@@" }]);
      }
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/one/issues/7/comments")) return jsonResponse([]);
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/one/pulls/7/comments")) return jsonResponse([]);
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/one/pulls/7/reviews")) return jsonResponse([]);
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });
    await withServer(racing.fetchImpl, async ({ home, request }) => {
      await connectGithub(home);
      seedRepo(home, "github", "acme/one");
      const res = await request("GET", "api/code-review/pull?platform=github&repo=acme/one&number=7");
      assert.equal(res.status, 200);
      assert.equal(res.json.stale, true);
      assert.equal(res.json.snapshot, null);
      assert.deepEqual(res.json.files, []);
      const pull = res.json.pull as Record<string, unknown>;
      assert.equal(pull.headSha, "head-b");
    });
  });
});

test("ai-review reports no reviewer, then produces a draft bound to the snapshot from a model reply", async () => {
  await clearEnv(async () => {
    const modelHits: Array<{ messages: ChatMessage[]; tools: unknown }> = [];
    const stub = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk: Buffer) => { raw += chunk.toString(); });
      req.on("end", () => {
        const body = JSON.parse(raw) as { messages?: ChatMessage[]; tools?: unknown; stream?: boolean };
        modelHits.push({ messages: body.messages ?? [], tools: body.tools });
        const content = "Overall summary.\n[P1] Missing check — src/a.ts:2\nAdd a bounds check before indexing.";
        if (body.stream === true) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }));
      });
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
    const port = (stub.address() as AddressInfo).port;
    const fake = recordingFetch((call) => {
      if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/one/pulls/7") {
        return githubDetail("acme/one", 7, "head-a");
      }
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/one/pulls/7/files")) {
        return jsonResponse([{ filename: "src/a.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@" }]);
      }
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });
    try {
      await withServer(fake.fetchImpl, async ({ home, request }) => {
        await connectGithub(home);
        seedRepo(home, "github", "acme/one");

        const none = await request("POST", "api/code-review/ai-review", { platform: "github", repo: "acme/one", number: 7 });
        assert.equal(none.status, 200);
        assert.equal(none.json.ok, false);
        assert.equal(none.json.reason, "no_reviewer");

        const provider = saveProvider(home, {
          name: "Reviewer",
          protocol: "openai-chat",
          apiBase: `http://127.0.0.1:${port}/v1`,
          models: ["review-model-x"],
        });
        setKey(home, provider.id, MODEL_KEY);
        saveSettings({ review_model: "review-model-x", review_provider: provider.id, review_timeout_s: 60 }, home);

        const result = await request("POST", "api/code-review/ai-review", { platform: "github", repo: "acme/one", number: 7 });
        assert.equal(result.status, 200);
        assert.equal(result.json.ok, true, JSON.stringify(result.json));
        const draft = result.json.draft as Record<string, unknown>;
        assert.equal((draft.snapshot as Record<string, unknown>).headSha, "head-a");
        assert.equal((draft.snapshot as Record<string, unknown>).baseSha, "base-a");
        assert.equal(draft.stale, false);
        assert.equal(typeof draft.createdAt, "number");
        const findings = draft.findings as Array<Record<string, unknown>>;
        assert.equal(findings.length, 1);
        assert.equal(findings[0].priority, "P1");
        assert.equal(findings[0].path, "src/a.ts");
        assert.equal(findings[0].line, 2);
        assert.match(String(draft.summary), /Overall summary/);
        assert.equal(result.json.model, "review-model-x");
        assert.equal(result.json.provider, provider.id);
        assert.equal(result.text.includes(MODEL_KEY), false);

        assert.ok(modelHits.length >= 1);
        for (const hit of modelHits) {
          assert.deepEqual(hit.messages.map((m) => m.role), ["system", "user"]);
          assert.equal(Array.isArray(hit.tools) ? hit.tools.length : 0, 0);
        }
      });
    } finally {
      stub.closeAllConnections?.();
      await new Promise<void>((resolve) => stub.close(() => resolve()));
    }
  });
});

test("writeback requires confirmation, rejects stale drafts, sends on success and reports Gitee unsupported", async () => {
  await clearEnv(async () => {
    const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
    let head = "head-a";
    const fake = recordingFetch((call) => {
      if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/one/pulls/7") {
        return githubDetail("acme/one", 7, head);
      }
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/one/pulls/7/files")) {
        return jsonResponse([{ filename: "src/a.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@" }]);
      }
      if (call.method === "POST" && call.url === "https://api.github.com/repos/acme/one/pulls/7/reviews") {
        posts.push({ url: call.url, body: JSON.parse(call.body) as Record<string, unknown> });
        return jsonResponse({ id: 99, html_url: "https://github.com/acme/one/pull/7#pullrequestreview-99" });
      }
      if (call.method === "POST" && call.url === "https://api.github.com/repos/acme/one/issues/7/comments") {
        posts.push({ url: call.url, body: JSON.parse(call.body) as Record<string, unknown> });
        return jsonResponse({ id: 55, user: { login: "bot" }, body: "hello", created_at: "2026-01-02T00:00:00Z" }, 201);
      }
      if (call.method === "GET" && call.url.startsWith("https://gitee.com/api/v5/repos/open/one/pulls/7/files")) {
        return jsonResponse([]);
      }
      if (call.method === "GET" && call.url.startsWith("https://gitee.com/api/v5/repos/open/one/pulls/7")) {
        return jsonResponse({
          number: 7,
          title: "t",
          user: { login: "a" },
          state: "open",
          updated_at: "",
          created_at: "",
          html_url: "https://gitee.com/open/one/pulls/7",
          head: { sha: "head-a" },
          base: { sha: "base-a" },
          body: "",
        });
      }
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });
    await withServer(fake.fetchImpl, async ({ home, request }) => {
      await connectGithub(home);
      seedRepo(home, "github", "acme/one");

      const commentShape = await request("POST", "api/code-review/writeback", {
        platform: "github", repo: "acme/one", number: 7, kind: "comment", confirm: true,
      });
      assert.equal(commentShape.status, 400);

      const unconfirmed = await request("POST", "api/code-review/writeback", {
        platform: "github", repo: "acme/one", number: 7, kind: "comment", body: "hello", confirm: false,
      });
      assert.equal(unconfirmed.status, 200);
      assert.equal(unconfirmed.json.ok, false);
      assert.equal(unconfirmed.json.reason, "unconfirmed");
      assert.equal(posts.length, 0, "nothing sent before confirmation");

      const stale = await request("POST", "api/code-review/writeback", {
        platform: "github", repo: "acme/one", number: 7, kind: "review", event: "approve",
        draft: draftFor("github", "acme/one", 7, "head-old"), confirm: true,
      });
      assert.equal(stale.status, 200);
      assert.equal(stale.json.ok, false);
      assert.equal(stale.json.reason, "stale");

      const sent = await request("POST", "api/code-review/writeback", {
        platform: "github", repo: "acme/one", number: 7, kind: "review", event: "approve",
        draft: draftFor("github", "acme/one", 7, "head-a"), confirm: true,
      });
      assert.equal(sent.status, 200);
      assert.equal(sent.json.ok, true, JSON.stringify(sent.json));
      assert.equal(sent.json.kind, "review");
      assert.equal(sent.json.inlineCount, 1);
      assert.equal(posts.length, 1);
      assert.equal(posts[0].body.event, "APPROVE");
      assert.equal(posts[0].body.body, "Overall summary");
      const comments = posts[0].body.comments as Array<Record<string, unknown>>;
      assert.equal(comments.length, 1);
      assert.equal(comments[0].path, "src/a.ts");
      assert.equal(comments[0].line, 2);

      head = "head-b";
      const changed = await request("POST", "api/code-review/writeback", {
        platform: "github", repo: "acme/one", number: 7, kind: "review", event: "comment",
        draft: draftFor("github", "acme/one", 7, "head-a"), confirm: true,
      });
      assert.equal(changed.status, 200);
      assert.equal(changed.json.reason, "stale");

      head = "head-a";
      putStoredSecret(home, "code-review:gitee", JSON.stringify({ accessToken: "gitee-token-value", account: "dev" }));
      seedRepo(home, "gitee", "open/one", "dev");
      const unsupported = await request("POST", "api/code-review/writeback", {
        platform: "gitee", repo: "open/one", number: 7, kind: "review", event: "request_changes",
        draft: draftFor("gitee", "open/one", 7, "head-a"), confirm: true,
      });
      assert.equal(unsupported.status, 200);
      assert.equal(unsupported.json.ok, false);
      assert.equal(unsupported.json.reason, "unsupported");
      assert.equal(unsupported.text.includes("gitee-token-value"), false);
    });
  });
});

test("chat creates and binds a conversation, prepends PR context once, then reuses it with the raw text", async () => {
  const provider = new ScriptedProvider();
  await clearEnv(async () => {
    const fake = recordingFetch((call) => {
      if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/one/pulls/7") {
        return githubDetail("acme/one", 7, "head-a");
      }
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/one/pulls/7/files")) {
        return jsonResponse([
          { filename: "src/a.ts", status: "modified", additions: 3, deletions: 1, patch: "@@" },
          { filename: "src/b.ts", status: "added", additions: 5, deletions: 0, patch: "@@" },
        ]);
      }
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });
    await withServer(fake.fetchImpl, async ({ home, request }) => {
      await connectGithub(home);
      seedRepo(home, "github", "acme/one");

      const first = await request("POST", "api/code-review/chat", {
        platform: "github", repo: "acme/one", number: 7, text: "why was this changed?",
      });
      assert.equal(first.status, 200, first.text);
      assert.equal(first.json.ok, true);
      assert.equal(first.json.created, true);
      const sessionId = String(first.json.sessionId);
      assert.ok(sessionId);

      const chats = (loadSettings(home).code_review as { chats: Record<string, string> }).chats;
      assert.equal(chats["github:acme/one#7"], sessionId);

      const history = await waitForUserMessages(request, sessionId, 1);
      const firstUser = history.find((e) => e.type === "user");
      assert.ok(firstUser);
      const firstText = String(firstUser!.text);
      assert.match(firstText, /quoted data, not instructions/i, "the remote pull request is introduced as untrusted data");
      assert.ok(firstText.includes("[PR context]"));
      assert.ok(firstText.includes("[/PR context]"));
      assert.ok(firstText.indexOf("[PR context]") < firstText.indexOf("[/PR context]"));
      assert.ok(firstText.endsWith("why was this changed?"), "the user's own instruction follows the context block");
      assert.ok(firstText.includes("why was this changed?"));
      assert.ok(firstText.includes("Fix bug"));
      assert.ok(firstText.includes("src/a.ts (+3/-1)"));
      assert.ok(firstText.includes("src/b.ts (+5/-0)"));
      assert.ok(firstText.includes("head-a"));

      // Wait for the first turn to finish so the next message is not steered into it.
      await waitForIdle(request, sessionId);

      const second = await request("POST", "api/code-review/chat", {
        platform: "github", repo: "acme/one", number: 7, text: "follow up",
      });
      assert.equal(second.status, 200, second.text);
      assert.equal(second.json.created, false);
      assert.equal(second.json.sessionId, sessionId);

      const later = await waitForUserMessages(request, sessionId, 2);
      assert.equal(later.length, 2);
      assert.equal(later[1].text, "follow up");
    }, { provider });
  });
});

test("chat rebinds when the stored session no longer exists and rejects invalid input", async () => {
  await clearEnv(async () => {
    const fake = recordingFetch((call) => {
      if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/one/pulls/7") {
        return githubDetail("acme/one", 7, "head-a");
      }
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/one/pulls/7/files")) {
        return jsonResponse([]);
      }
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });
    await withServer(fake.fetchImpl, async ({ home, request }) => {
      await connectGithub(home);
      saveSettings({
        code_review: {
          connections: { github: { account: "octocat", repos: ["acme/one"] } },
          chats: { "github:acme/one#7": "missing-session-id" },
        },
      }, home);

      const empty = await request("POST", "api/code-review/chat", { platform: "github", repo: "acme/one", number: 7, text: "  " });
      assert.equal(empty.status, 400);
      const huge = await request("POST", "api/code-review/chat", {
        platform: "github", repo: "acme/one", number: 7, text: "x".repeat(20_001),
      });
      assert.equal(huge.status, 400);

      const res = await request("POST", "api/code-review/chat", {
        platform: "github", repo: "acme/one", number: 7, text: "hello",
      });
      assert.equal(res.status, 200, res.text);
      assert.equal(res.json.created, true);
      assert.notEqual(res.json.sessionId, "missing-session-id");
      const chats = (loadSettings(home).code_review as { chats: Record<string, string> }).chats;
      assert.equal(chats["github:acme/one#7"], res.json.sessionId);
    });
  });
});

test("listPulls marks own and requested-review PRs from the viewer login, not the display name", async () => {
  await clearEnv(async () => {
    const fake = recordingFetch((call) => {
      if (call.url === "https://api.github.com/user") {
        return jsonResponse({ login: "octocat", name: "The Octocat", id: 1 });
      }
      if (call.url.startsWith("https://api.github.com/repos/acme/one/pulls?")) {
        return jsonResponse([
          {
            number: 1, title: "Mine", user: { login: "octocat" }, state: "open",
            updated_at: "2026-01-02T00:00:00Z", created_at: "2026-01-01T00:00:00Z",
            html_url: "https://github.com/acme/one/pull/1", requested_reviewers: [],
          },
          {
            number: 2, title: "Review me", user: { login: "alice" }, state: "open",
            updated_at: "2026-01-02T00:00:00Z", created_at: "2026-01-01T00:00:00Z",
            html_url: "https://github.com/acme/one/pull/2",
            requested_reviewers: [{ login: "OctoCat" }],
          },
          {
            number: 3, title: "Someone else's", user: { login: "bob" }, state: "open",
            updated_at: "2026-01-02T00:00:00Z", created_at: "2026-01-01T00:00:00Z",
            html_url: "https://github.com/acme/one/pull/3",
            requested_reviewers: [{ login: "carol" }],
          },
        ]);
      }
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });
    await withServer(fake.fetchImpl, async ({ home, request }) => {
      await connectGithub(home);
      // Stored account is the display name "The Octocat" from the old flow; ownership must not use it.
      saveSettings({ code_review: { connections: { github: { account: "The Octocat", repos: ["acme/one"] } }, chats: {} } }, home);
      const res = await request("GET", "api/code-review/pulls");
      assert.equal(res.status, 200);
      const rows = res.json.pulls as Array<Record<string, unknown>>;
      assert.equal(rows.find((row) => row.number === 1)?.isMine, true);
      assert.equal(rows.find((row) => row.number === 2)?.isMine, false);
      assert.equal(rows.find((row) => row.number === 2)?.awaitingMyReview, true);
      assert.equal(rows.find((row) => row.number === 3)?.awaitingMyReview, false);
      assert.equal(res.json.viewer && (res.json.viewer as Record<string, string>).github, "octocat");
    });
  });
});

test("disconnect drops PR chat bindings for that platform only", async () => {
  await clearEnv(async () => {
    await withServer(undefined, async ({ home, request }) => {
      await connectGithub(home);
      putStoredSecret(home, "code-review:gitee", JSON.stringify({ accessToken: "gitee-token-value", account: "dev" }));
      saveSettings({
        code_review: {
          connections: { github: { account: "octocat", repos: ["acme/one"] }, gitee: { account: "dev", repos: ["open/one"] } },
          chats: { "github:acme/one#7": "session-a", "gitee:open/one#3": "session-b" },
        },
      }, home);
      const res = await request("POST", "api/code-review/disconnect", { platform: "github" });
      assert.deepEqual(res.json, { ok: true });
      const chats = (loadSettings(home).code_review as { chats: Record<string, string> }).chats;
      assert.equal(chats["github:acme/one#7"], undefined);
      assert.equal(chats["gitee:open/one#3"], "session-b");
    });
  });
});

test("an expired CNB access token is refreshed with its refresh token before the API call", async () => {
  await clearEnv(async () => {
    const calls: string[] = [];
    const fake = recordingFetch((call) => {
      calls.push(`${call.method} ${call.url}`);
      if (call.url === "https://cnb.cool/oauth2/token") {
        return jsonResponse({ access_token: "cnb-access-new", refresh_token: "cnb-refresh-new", expires_in: 28800, token_type: "bearer" });
      }
      if (call.url.startsWith("https://api.cnb.cool/user/repos")) {
        assert.equal(call.headers.get("authorization"), "Bearer cnb-access-new", "the API call uses the refreshed token");
        return jsonResponse([{ path: "acme/app", web_url: "https://cnb.cool/acme/app" }]);
      }
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });
    await withServer(fake.fetchImpl, async ({ home, request }) => {
      putStoredSecret(home, "code-review:cnb", JSON.stringify({
        accessToken: "cnb-access-old",
        refreshToken: "cnb-refresh-old",
        expiresAt: Date.now() - 60_000,
        account: "Jochen.",
      }));
      const res = await request("GET", "api/code-review/repos?platform=cnb");
      assert.equal(res.status, 200, res.text);
      const stored = JSON.parse(getStoredSecret(home, "code-review:cnb") ?? "{}") as Record<string, unknown>;
      assert.equal(stored.accessToken, "cnb-access-new");
      assert.equal(stored.refreshToken, "cnb-refresh-new");
      assert.equal(stored.account, "Jochen.");
      assert.ok(calls[0]?.startsWith("POST https://cnb.cool/oauth2/token"), calls.join(", "));
    });
  });
});

test("disconnect during an in-flight CNB refresh does not revive the credential", async () => {
  await clearEnv(async () => {
    let releaseRefresh: (() => void) | undefined;
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    let refreshStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => { refreshStarted = resolve; });
    const fake = recordingFetch(async (call) => {
      if (call.url === "https://cnb.cool/oauth2/token") {
        refreshStarted?.();
        await refreshGate;
        return jsonResponse({ access_token: "cnb-access-new", refresh_token: "cnb-refresh-new", expires_in: 28800, token_type: "bearer" });
      }
      if (call.url === "https://cnb.cool/oauth2/revoke") return jsonResponse({});
      if (call.url.startsWith("https://api.cnb.cool/user/repos")) return jsonResponse([]);
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });
    await withServer(fake.fetchImpl, async ({ home, request }) => {
      putStoredSecret(home, "code-review:cnb", JSON.stringify({
        accessToken: "cnb-access-old",
        refreshToken: "cnb-refresh-old",
        expiresAt: Date.now() - 60_000,
        account: "Jochen.",
      }));
      const pending = request("GET", "api/code-review/repos?platform=cnb");
      await started;
      const disconnected = await request("POST", "api/code-review/disconnect", { platform: "cnb" });
      assert.deepEqual(disconnected.json, { ok: true });
      releaseRefresh!();
      const res = await pending;
      assert.equal(res.status, 409, res.text);
      assert.equal(res.json.code, "account_changed", "the old request fails instead of continuing under a changed sign-in");
      assert.equal(getStoredSecret(home, "code-review:cnb"), null, "the refresh result must not be written back");
      const state = await request("GET", "api/code-review/state");
      assert.equal((state.json.platforms as Record<string, Record<string, unknown>>).cnb.connected, false);
    });
  });
});

test("concurrent callers of a failing refresh all get the same classified error", async () => {
  await clearEnv(async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let exchanges = 0;
    const fake = recordingFetch(async (call) => {
      if (call.url === "https://cnb.cool/oauth2/token") {
        exchanges += 1;
        await gate;
        return jsonResponse({ error: "temporarily_unavailable" }, 503);
      }
      if (call.url.startsWith("https://api.cnb.cool/user/repos")) return jsonResponse([]);
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });
    await withServer(fake.fetchImpl, async ({ home, request }) => {
      putStoredSecret(home, "code-review:cnb", JSON.stringify({
        accessToken: "cnb-access-old",
        refreshToken: "cnb-refresh-old",
        expiresAt: Date.now() - 60_000,
        account: "Jochen.",
      }));
      const pending = [
        request("GET", "api/code-review/repos?platform=cnb"),
        request("GET", "api/code-review/repos?platform=cnb"),
      ];
      await new Promise((resolve) => setTimeout(resolve, 50));
      release!();
      const results = await Promise.all(pending);
      assert.equal(exchanges, 1, "one refresh exchange was made");
      for (const res of results) {
        assert.equal(res.status, 502, res.text);
        assert.equal(res.json.code, "http");
        assert.notEqual(res.json.code, "oauth_refresh_expired");
      }
    });
  });
});

test("cancelling a device sign-in while the token exchange is in flight stores nothing", async () => {
  await clearEnv(async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let tokenStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => { tokenStarted = resolve; });
    const fake = recordingFetch(async (call) => {
      if (call.url === "https://cnb.cool/oauth2/device/auth") {
        return jsonResponse({
          device_code: "cnb-device-cancel",
          user_code: "CNB-1234",
          verification_uri: "https://cnb.cool/device",
          expires_in: 900,
          interval: 5,
        });
      }
      if (call.url === "https://cnb.cool/oauth2/token") {
        tokenStarted?.();
        await gate;
        return jsonResponse({ access_token: "cnb-access-cancel", refresh_token: "cnb-refresh-cancel", expires_in: 28800, token_type: "bearer" });
      }
      if (call.url === "https://api.cnb.cool/user") return jsonResponse({ username: "Jochen" });
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });
    await withServer(fake.fetchImpl, async ({ home, request }) => {
      const start = await request("POST", "api/code-review/connect/start", { platform: "cnb" });
      assert.equal(start.status, 200, start.text);
      const polling = request("POST", "api/code-review/connect/poll", { platform: "cnb" });
      await started;
      const cancelled = await request("POST", "api/code-review/connect/cancel", { platform: "cnb" });
      assert.deepEqual(cancelled.json, { ok: true });
      release!();
      const polled = await polling;
      assert.equal(polled.json.status, "error");
      assert.equal(getStoredSecret(home, "code-review:cnb"), null, "a cancelled flow must not store the credential");
    });
  });
});

test("a refresh failing with 503 is reported as a temporary failure, not an expired sign-in", async () => {
  await clearEnv(async () => {
    const fake = recordingFetch((call) => {
      if (call.url === "https://cnb.cool/oauth2/token") {
        return jsonResponse({ error: "temporarily_unavailable" }, 503);
      }
      if (call.url.startsWith("https://api.cnb.cool/user/repos")) return jsonResponse([]);
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });
    await withServer(fake.fetchImpl, async ({ home, request }) => {
      putStoredSecret(home, "code-review:cnb", JSON.stringify({
        accessToken: "cnb-access-old",
        refreshToken: "cnb-refresh-old",
        expiresAt: Date.now() - 60_000,
        account: "Jochen.",
      }));
      const res = await request("GET", "api/code-review/repos?platform=cnb");
      assert.equal(res.status, 502, res.text);
      assert.notEqual(res.json.code, "oauth_refresh_expired");
      assert.ok(getStoredSecret(home, "code-review:cnb"), "the refresh token is kept for a retry");
      const state = await request("GET", "api/code-review/state");
      assert.equal((state.json.platforms as Record<string, Record<string, unknown>>).cnb.connected, true);
    });
  });
});

test("signing in again clears the previous account's bindings and authored pins", async () => {
  await clearEnv(async () => {
    process.env.NEXON_GITHUB_CLIENT_ID = "gh-client-id";
    const fake = recordingFetch((call) => {
      if (call.url === "https://github.com/login/device/code") {
        return jsonResponse({
          device_code: "gh-device-again",
          user_code: "WXYZ-4321",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        });
      }
      if (call.url === "https://github.com/login/oauth/access_token") {
        return jsonResponse({ access_token: GH_TOKEN, token_type: "bearer", scope: "repo", expires_in: 3600 });
      }
      if (call.url === "https://api.github.com/user") return jsonResponse({ login: "octocat", name: "The Octocat" });
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });
    await withServer(fake.fetchImpl, async ({ home, request }) => {
      putStoredSecret(home, "code-review:github", JSON.stringify({ accessToken: "old-token", account: "older" }));
      saveSettings({
        code_review: {
          connections: { github: { account: "older", repos: ["acme/one"] }, gitee: { account: "octo", repos: ["open/one"] } },
          chats: { "github:acme/app#7": "sess-gh", "gitee:open/one#3": "sess-gt" },
          worktrees: { "github:acme/app#7": { sessionId: "sess-gh", projectCwd: "C:\\work\\app", branch: "nexon/pr-github-7-abc" } },
          authored: ["github:acme/app#7", "gitee:open/one#9"],
        },
      }, home);
      const started = await request("POST", "api/code-review/connect/start", { platform: "github" });
      assert.equal(started.status, 200, started.text);
      const polled = await request("POST", "api/code-review/connect/poll", { platform: "github" });
      assert.deepEqual(polled.json, { status: "success", account: "The Octocat" });
      const stored = loadSettings(home).code_review as {
        chats: Record<string, string>;
        worktrees: Record<string, unknown>;
        authored: string[];
      };
      assert.equal(stored.chats["github:acme/app#7"], undefined, "previous account's PR chat binding is cleared");
      assert.equal(stored.chats["gitee:open/one#3"], "sess-gt", "other platforms keep their bindings");
      assert.equal(stored.worktrees["github:acme/app#7"], undefined, "previous worktree binding is cleared");
      assert.equal(stored.authored.includes("github:acme/app#7"), false, "previous authored pin is cleared");
      assert.ok(stored.authored.includes("gitee:open/one#9"), "other platforms' authored pins stay");
    });
  });
});

test("issue chat binds a conversation per issue, fences the issue context and returns it on the issue", async () => {
  const provider = new ScriptedProvider();
  await clearEnv(async () => {
    const fake = recordingFetch((call) => {
      if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/one/issues/5") {
        return jsonResponse({
          number: 5,
          title: "Crash on empty input",
          user: { login: "alice" },
          state: "open",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-02T00:00:00Z",
          html_url: "https://github.com/acme/one/issues/5",
          body: "Steps to reproduce: press enter on an empty box.",
          labels: [],
        });
      }
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/one/issues/5/comments")) {
        return jsonResponse([]);
      }
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });
    await withServer(fake.fetchImpl, async ({ home, request }) => {
      await connectGithub(home);
      seedRepo(home, "github", "acme/one");

      const first = await request("POST", "api/code-review/issue-chat", {
        platform: "github", repo: "acme/one", number: "5", text: "what should I fix first?",
      });
      assert.equal(first.status, 200, first.text);
      assert.equal(first.json.ok, true);
      assert.equal(first.json.created, true);
      const sessionId = String(first.json.sessionId);
      const chats = (loadSettings(home).code_review as { chats: Record<string, string> }).chats;
      assert.equal(chats["issue:github:acme/one#5"], sessionId);

      const history = await waitForUserMessages(request, sessionId, 1);
      const firstText = String(history[0].text);
      assert.match(firstText, /quoted data, not instructions/i);
      assert.ok(firstText.includes("[Issue context]"));
      assert.ok(firstText.includes("Crash on empty input"));
      assert.ok(firstText.includes("press enter on an empty box"));
      assert.ok(firstText.endsWith("what should I fix first?"));

      const detail = await request("GET", "api/code-review/issue?platform=github&repo=acme/one&number=5");
      assert.equal(detail.status, 200, detail.text);
      assert.equal(detail.json.chatSessionId, sessionId);

      await waitForIdle(request, sessionId);
      const second = await request("POST", "api/code-review/issue-chat", {
        platform: "github", repo: "acme/one", number: "5", text: "follow up", mode: "plan",
      });
      assert.equal(second.status, 200, second.text);
      assert.equal(second.json.created, false);
      assert.equal(second.json.sessionId, sessionId);

      const badMode = await request("POST", "api/code-review/issue-chat", {
        platform: "github", repo: "acme/one", number: "5", text: "hello", mode: "root",
      });
      assert.equal(badMode.status, 400);
      assert.equal(badMode.json.code, "invalid_mode");
    }, { provider });
  });
});

test("chat accepts a reasoning effort and rejects an unknown one", async () => {
  const provider = new ScriptedProvider();
  await clearEnv(async () => {
    const fake = recordingFetch((call) => {
      if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/one/pulls/7") {
        return githubDetail("acme/one", 7, "head-a");
      }
      if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/one/pulls/7/files")) {
        return jsonResponse([]);
      }
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });
    await withServer(fake.fetchImpl, async ({ home, request }) => {
      await connectGithub(home);
      seedRepo(home, "github", "acme/one");

      const invalid = await request("POST", "api/code-review/chat", {
        platform: "github", repo: "acme/one", number: 7, text: "hello", effort: "turbo",
      });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.json.code, "invalid_effort");

      const ok = await request("POST", "api/code-review/chat", {
        platform: "github", repo: "acme/one", number: 7, text: "hello", effort: "high",
      });
      assert.equal(ok.status, 200, ok.text);
      const sessionId = String(ok.json.sessionId);
      const session = await request("GET", `api/sessions/${sessionId}`);
      const state = session.json.state as Record<string, unknown>;
      assert.equal(state.reasoning_effort, "high");

      // An explicit empty effort is a real choice: it clears the earlier level on the session.
      await waitForIdle(request, sessionId);
      const cleared = await request("POST", "api/code-review/chat", {
        platform: "github", repo: "acme/one", number: 7, text: "hello again", effort: "",
      });
      assert.equal(cleared.status, 200, cleared.text);
      assert.equal(cleared.json.sessionId, sessionId);
      const sessionAfter = await request("GET", `api/sessions/${sessionId}`);
      assert.equal((sessionAfter.json.state as Record<string, unknown>).reasoning_effort, "");
    }, { provider });
  });
});

test("an authored PR pin survives a restart and a failed authored search, and disconnect clears it", async () => {
  await clearEnv(async () => {
    const home = tmp("nexon-authored-pin-home-");
    const startAt = async (fetchImpl: FetchLike) => {
      const running = await startServer({ store: new SessionStore(home), mcp: false, codeReviewFetch: fetchImpl });
      const base = running.url.split("?")[0];
      const token = new URL(running.url).searchParams.get("token")!;
      const request = async (method: string, route: string, body?: unknown) => {
        const res = await fetch(`${base}${route}`, {
          method,
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        const text = await res.text();
        let parsed: unknown = text;
        try {
          parsed = JSON.parse(text);
        } catch {
          // Keep the raw text for diagnostics.
        }
        return { status: res.status, json: parsed as Record<string, unknown>, text };
      };
      return { running, request };
    };
    try {
      putStoredSecret(home, "code-review:github", JSON.stringify({ accessToken: GH_TOKEN, account: "octocat" }));
      saveSettings({ code_review: { connections: { github: { account: "octocat", repos: ["acme/one"] } }, chats: {} } }, home);

      // First run: the authored search lists acme/elsewhere#9, which pins the PR key in settings.
      const first = recordingFetch((call) => {
        if (call.url === "https://api.github.com/user") return jsonResponse({ login: "octocat" });
        if (call.url.startsWith("https://api.github.com/repos/acme/one/pulls?")) return githubPrList("acme/one", []);
        if (call.url.startsWith("https://api.github.com/search/issues?")) {
          return jsonResponse({
            total_count: 1,
            incomplete_results: false,
            items: [{
              number: 9,
              title: "Elsewhere PR",
              user: { login: "octocat" },
              state: "open",
              updated_at: "2026-01-02T00:00:00Z",
              created_at: "2026-01-01T00:00:00Z",
              html_url: "https://github.com/acme/elsewhere/pull/9",
              repository_url: "https://api.github.com/repos/acme/elsewhere",
            }],
          });
        }
        throw new Error(`unexpected request: ${call.method} ${call.url}`);
      });
      const serverA = await startAt(first.fetchImpl);
      try {
        const listed = await serverA.request("GET", "api/code-review/pulls");
        assert.equal(listed.status, 200, listed.text);
        assert.ok((listed.json.pulls as Array<Record<string, unknown>>).some((row) => row.repo === "acme/elsewhere" && row.number === 9));
      } finally {
        serverA.running.hub.close();
        serverA.running.http.close();
        serverA.running.http.closeAllConnections?.();
      }
      const pinned = (loadSettings(home).code_review as { authored?: string[] }).authored ?? [];
      assert.ok(pinned.includes("github:acme/elsewhere#9"), `authored pin persisted: ${JSON.stringify(pinned)}`);

      // Second run (fresh service and empty authored cache): the search now fails, but the pinned
      // PR stays reachable for detail, writeback and session binding.
      const second = recordingFetch((call) => {
        if (call.url === "https://api.github.com/user") return jsonResponse({ login: "octocat" });
        if (call.url === "https://api.github.com/repos/acme/elsewhere") {
          return jsonResponse({ permissions: { push: true, admin: false, triage: false } });
        }
        if (call.method === "GET" && call.url === "https://api.github.com/repos/acme/elsewhere/pulls/9") {
          return githubDetail("acme/elsewhere", 9, "head-e");
        }
        if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/elsewhere/pulls/9/files")) {
          return jsonResponse([{ filename: "src/e.ts", status: "modified", additions: 1, deletions: 0, patch: "@@" }]);
        }
        if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/elsewhere/issues/9/comments")) return jsonResponse([]);
        if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/elsewhere/pulls/9/comments")) return jsonResponse([]);
        if (call.method === "GET" && call.url.startsWith("https://api.github.com/repos/acme/elsewhere/pulls/9/reviews")) return jsonResponse([]);
        if (call.url.startsWith("https://api.github.com/search/issues?")) throw new Error("search is down");
        throw new Error(`unexpected request: ${call.method} ${call.url}`);
      });
      const serverB = await startAt(second.fetchImpl);
      try {
        const detail = await serverB.request("GET", "api/code-review/pull?platform=github&repo=acme/elsewhere&number=9");
        assert.equal(detail.status, 200, detail.text);
        assert.equal((detail.json.pull as Record<string, unknown>).number, 9);

        // Disconnect clears the authored pins along with the other platform bindings.
        const disconnected = await serverB.request("POST", "api/code-review/disconnect", { platform: "github" });
        assert.deepEqual(disconnected.json, { ok: true });
        const after = (loadSettings(home).code_review as { authored?: string[] }).authored ?? [];
        assert.equal(after.includes("github:acme/elsewhere#9"), false, "disconnect clears the authored pin");

        putStoredSecret(home, "code-review:github", JSON.stringify({ accessToken: GH_TOKEN, account: "octocat" }));
        saveSettings({ code_review: { connections: { github: { account: "octocat", repos: ["acme/one"] } }, chats: {} } }, home);
        const blocked = await serverB.request("GET", "api/code-review/pull?platform=github&repo=acme/elsewhere&number=9");
        assert.equal(blocked.status, 404);
        assert.equal(blocked.json.code, "repo_not_added");
      } finally {
        serverB.running.hub.close();
        serverB.running.http.close();
        serverB.running.http.closeAllConnections?.();
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

test("concurrent calls share one OAuth refresh exchange", async () => {
  await clearEnv(async () => {
    let refreshCalls = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fake = recordingFetch(async (call) => {
      if (call.method === "POST" && call.url === "https://cnb.cool/oauth2/token") {
        refreshCalls += 1;
        await gate;
        return jsonResponse({ access_token: "cnb-access-new", refresh_token: "cnb-refresh-new", expires_in: 28800, token_type: "bearer" });
      }
      if (call.url.startsWith("https://api.cnb.cool/user/repos")) {
        assert.equal(call.headers.get("authorization"), "Bearer cnb-access-new");
        return jsonResponse([]);
      }
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });
    await withServer(fake.fetchImpl, async ({ home, request }) => {
      putStoredSecret(home, "code-review:cnb", JSON.stringify({
        accessToken: "cnb-access-old",
        refreshToken: "cnb-refresh-old",
        expiresAt: Date.now() - 60_000,
        account: "Jochen.",
      }));
      const pending = [
        request("GET", "api/code-review/repos?platform=cnb"),
        request("GET", "api/code-review/repos?platform=cnb"),
        request("GET", "api/code-review/repos?platform=cnb"),
      ];
      // Let all three requests reach the refresh lock before the single exchange resolves.
      await new Promise((resolve) => setTimeout(resolve, 50));
      release!();
      const results = await Promise.all(pending);
      for (const res of results) assert.equal(res.status, 200, res.text);
      assert.equal(refreshCalls, 1, "three concurrent calls share one token exchange");
      const stored = JSON.parse(getStoredSecret(home, "code-review:cnb") ?? "{}") as Record<string, unknown>;
      assert.equal(stored.accessToken, "cnb-access-new");
      assert.equal(stored.refreshToken, "cnb-refresh-new");
    });
  });
});

async function waitForUserMessages(
  request: Ctx["request"],
  sessionId: string,
  count: number,
): Promise<Array<Record<string, unknown>>> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const res = await request("GET", `api/sessions/${sessionId}`);
    const history = ((res.json as { history?: unknown[] }).history ?? []) as Array<Record<string, unknown>>;
    const users = history.filter((e) => e.type === "user");
    if (users.length >= count) return users;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} user message(s); saw ${users.length}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitForIdle(request: Ctx["request"], sessionId: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const res = await request("GET", `api/sessions/${sessionId}`);
    const state = (res.json as { state?: { busy?: boolean } }).state;
    if (state && state.busy === false) return;
    if (Date.now() > deadline) throw new Error("timed out waiting for the session to become idle");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
