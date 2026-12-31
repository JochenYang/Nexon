import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { BROWSER_TOOL, MAX_PAGE_CHARS, runBrowser } from "../src/tools/browser.js";
import { BrowserWriteLedger } from "../src/browser-write-ledger.js";
import { BUILTIN_TOOL_DEFINITIONS, isBuiltinTool, runBuiltinTool } from "../src/tools/index.js";
import {
  ApprovalLedger, approvalKey, approvalScope, browserOpenHeld, decideBuiltinTool,
} from "../src/policy.js";
import { isLoopbackBridge, startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import { Agent } from "../src/agent.js";
import type { Provider } from "../src/provider.js";
import type { Config, ModelReply } from "../src/types.js";
const bridge = { url: "http://127.0.0.1:5555", token: "secret-token" };

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(answer: () => Response | Promise<Response>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return answer();
  }) as typeof fetch;
  return { fetch: impl, calls };
}

/** The wire payload without the shared deadline, which must always be present. */
function sentBody(call: Call): Record<string, unknown> {
  const body = JSON.parse(String(call.init.body)) as Record<string, unknown>;
  assert.equal(typeof body.deadline_ms, "number", "the shared deadline travels with the payload");
  assert.ok((body.deadline_ms as number) > Date.now() - 1000);
  delete body.deadline_ms;
  return body;
}

test("browser: the tool definition names the action enum and requires only action", () => {
  const fn = (BROWSER_TOOL as { function: { name: string; description: string; parameters: Record<string, unknown> } }).function;
  assert.equal(fn.name, "browser");
  assert.match(fn.description, /desktop/i);
  const params = fn.parameters as {
    properties: Record<string, { enum?: string[] }>;
    required: string[];
    additionalProperties: boolean;
  };
  assert.deepEqual(params.properties.action.enum, ["open", "read", "screenshot", "click", "type", "scroll", "swipe", "press", "wait", "back", "forward", "reload", "stop"]);
  assert.deepEqual(params.required, ["action"]);
  assert.equal(params.additionalProperties, false);
});

test("browser: the definition steers the model to omit target so the configured auto default wins", () => {
  const fn = (BROWSER_TOOL as { function: { description: string; parameters: { properties: { target: { description: string } } } } }).function;
  assert.match(fn.description, /Omit `target` so that setting decides/);
  assert.match(fn.description, /connected Chrome or Edge extension first/);
  assert.match(fn.description, /falls back to the built-in browser only when no extension is connected/);
  assert.equal(/By default it uses the built-in browser/.test(fn.description), false, "the old builtin-first wording is gone");
  assert.match(fn.parameters.properties.target.description, /Omit it to use the browser configured in Settings/);
});

test("browser: omitting target sends the configured default (auto uses the extension first)", async () => {
  const { fetch, calls } = fakeFetch(() => Response.json({ ok: true, url: "https://example.com/", title: "Home" }));
  const opened = await runBrowser({ action: "open", url: "https://example.com/" }, { bridge, fetch, target: "auto" });
  assert.equal(opened.ok, true, opened.text);
  assert.deepEqual(sentBody(calls[0]), { action: "open", url: "https://example.com/", target: "auto" }, "auto travels to the desktop; it chooses the extension before the built-in browser");

  // An explicit call target still overrides the configured default.
  const explicit = fakeFetch(() => Response.json({ ok: true, url: "https://example.com/", title: "Home" }));
  await runBrowser({ action: "open", url: "https://example.com/", target: "builtin" }, { bridge, fetch: explicit.fetch, target: "auto" });
  assert.deepEqual(sentBody(explicit.calls[0]), { action: "open", url: "https://example.com/" }, "explicit builtin keeps the legacy wire shape");
});

test("browser: the registry offers it and routes calls to the browser runner", async () => {
  assert.equal(isBuiltinTool("browser"), true);
  assert.ok(BUILTIN_TOOL_DEFINITIONS.includes(BROWSER_TOOL), "always defined");
  const result = await runBuiltinTool("browser", { action: "read" }, undefined, { browser: { bridge: null } });
  assert.equal(result.ok, false);
  assert.match(result.text, /only available in the desktop app/i);
});

test("browser: without a bridge the answer says so and no request is sent", async () => {
  const { fetch, calls } = fakeFetch(() => Response.json({ ok: true }));
  const result = await runBrowser({ action: "read" }, { bridge: null, fetch });
  assert.equal(result.ok, false);
  assert.match(result.text, /only available in the desktop app/i);
  assert.equal(calls.length, 0);
});

test("browser: malformed arguments are refused before anything is forwarded", async () => {
  const { fetch, calls } = fakeFetch(() => Response.json({ ok: true }));
  const cases: unknown[] = [
    {},
    { action: "nope" },
    { action: "open" },
    { action: "open", url: "ftp://example.com/" },
    { action: "open", url: "not a url" },
    { action: "click" },
    { action: "click", text: "   " },
    { action: "type" },
    { action: "type", text: "" },
    { action: "type", text: 42 },
    { action: "read", label: 7 },
  ];
  for (const args of cases) {
    const result = await runBrowser(args, { bridge, fetch });
    assert.equal(result.ok, false, JSON.stringify(args));
    assert.match(result.text, /^\[browser\]/, JSON.stringify(args));
  }
  assert.equal(calls.length, 0, "nothing reached the bridge");
});

test("browser: a read forwards the call with bearer auth and renders url, title and text", async () => {
  const page = `${"line\n".repeat(3000)}TAIL`;
  const { fetch, calls } = fakeFetch(() => Response.json({
    ok: true,
    url: "https://example.com/start",
    title: "Example page",
    text: page,
  }));
  const result = await runBrowser({ action: "read" }, { bridge, fetch });
  assert.equal(result.ok, true, result.text);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:5555/api/browser");
  const headers = new Headers(calls[0].init.headers);
  assert.equal(headers.get("authorization"), `Bearer ${bridge.token}`);
  assert.match(headers.get("content-type") ?? "", /application\/json/);
  assert.deepEqual(sentBody(calls[0]), { action: "read" },
    "a read carries only the action: the desktop must not run page scripts on its behalf");
  assert.match(result.text, /^\[browser\] https:\/\/example\.com\/start\nExample page\n\n/);
  assert.match(result.text, /truncated/i);
  assert.ok(!result.text.includes("TAIL"), "text beyond the cap is cut");
  assert.match(result.text, /untrusted data/i);
});

test("browser: open and mutating actions forward their own parameters", async () => {
  const open = fakeFetch(() => Response.json({ ok: true, url: "https://example.com/", title: "Home" }));
  const opened = await runBrowser({ action: "open", url: "https://example.com/" }, { bridge, fetch: open.fetch });
  assert.equal(opened.ok, true, opened.text);
  assert.deepEqual(sentBody(open.calls[0]), { action: "open", url: "https://example.com/" });
  assert.match(opened.text, /https:\/\/example\.com\//);
  assert.match(opened.text, /Home/);

  const typed = fakeFetch(() => Response.json({ ok: true, url: "https://example.com/form" }));
  const result = await runBrowser(
    { action: "type", text: "hunter2", label: "Password" },
    { bridge, fetch: typed.fetch },
  );
  assert.equal(result.ok, true, result.text);
  assert.deepEqual(sentBody(typed.calls[0]), {
    action: "type", text: "hunter2", label: "Password",
  });
  assert.match(result.text, /typed 7 characters into "Password"/);
  assert.ok(!result.text.includes("hunter2"), "what was typed is not repeated in the result");
  assert.match(result.text, /untrusted data/i);
});

test("browser: open refuses loopback, private, link-local and metadata targets before forwarding", async () => {
  const { fetch, calls } = fakeFetch(() => Response.json({ ok: true }));
  for (const url of [
    "http://127.0.0.1:1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.1/",
    "http://[::1]/",
    "http://192.168.1.1/",
    "http://0.0.0.0/",
    "http://metadata.google.internal/latest",
    "http://printer.local/",
    "http://localhost:8080/",
  ]) {
    const result = await runBrowser({ action: "open", url }, { bridge, fetch });
    assert.equal(result.ok, false, url);
    assert.match(result.text, /loopback|private|link-local|metadata/i, `${url}: ${result.text}`);
  }
  assert.equal(calls.length, 0, "no refused navigation reached the desktop");
});

test("browser: open refuses a name that does not answer and one that answers with this machine", async () => {
  // Both go by the resolver the test hands in, so the case does not depend on the network.
  const quiet = fakeFetch(() => Response.json({ ok: true }));
  const noAnswer = await runBrowser(
    { action: "open", url: "http://public-looking.example.org/" },
    { bridge, fetch: quiet.fetch, lookup: async () => { throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }); } },
  );
  assert.equal(noAnswer.ok, false);
  assert.match(noAnswer.text, /does not resolve/, noAnswer.text);
  assert.equal(quiet.calls.length, 0, "a name that did not answer reached the desktop");

  // One public answer and one loopback answer: the name reaches this machine all the same.
  const mixed = fakeFetch(() => Response.json({ ok: true }));
  const intoMachine = await runBrowser(
    { action: "open", url: "http://127-0-0-1.nip.io:11434/api/tags" },
    { bridge, fetch: mixed.fetch, lookup: async () => [{ address: "93.184.216.34" }, { address: "127.0.0.1" }] },
  );
  assert.equal(intoMachine.ok, false);
  assert.match(intoMachine.text, /loopback|private|link-local|metadata/i, intoMachine.text);
  assert.equal(mixed.calls.length, 0, "a name that answers with this machine reached the desktop");

  // A name that answers with public addresses only is forwarded.
  const publicOnly = fakeFetch(() => Response.json({ ok: true, url: "https://example.org/", title: "Example" }));
  const allowed = await runBrowser(
    { action: "open", url: "https://example.org/" },
    { bridge, fetch: publicOnly.fetch, lookup: async () => [{ address: "2606:2800:220:1:248:1893:25c8:1946" }] },
  );
  assert.equal(allowed.ok, true, allowed.text);
  assert.equal(publicOnly.calls.length, 1);
});

test("browser: result URLs lose userinfo, credential params and fragments; titles are bounded", async () => {
  const longTitle = `T${"i".repeat(600)}`;
  const secretUrl = "https://user:pw@example.com/path?token=TOK123&sig=SIG456&q=kept#section-2";
  const { fetch } = fakeFetch(() => Response.json({
    ok: true, url: secretUrl, title: longTitle, text: "page",
  }));
  const result = await runBrowser({ action: "read" }, { bridge, fetch });
  assert.equal(result.ok, true, result.text);
  for (const secret of ["user", "pw", "TOK123", "SIG456", "section-2"]) {
    assert.ok(!result.text.includes(secret), `${secret} must not be shown`);
  }
  assert.match(result.text, /q=kept/, "harmless query params stay");
  const titleLine = result.text.split("\n")[1];
  assert.equal(titleLine.length, 300, "the title is cut at 300 characters");
  assert.equal(titleLine.endsWith("..."), false, "the title is a straight cut");
});

test("browser: click and type never echo page-supplied labels", async () => {
  const { fetch } = fakeFetch(() => Response.json({
    ok: true,
    url: "https://example.com/form",
    text: "PAGE-SUPPLIED-LABEL",
    title: "PAGE-TITLE",
  }));
  const clicked = await runBrowser({ action: "click", text: "Send" }, { bridge, fetch });
  assert.equal(clicked.ok, true, clicked.text);
  assert.match(clicked.text, /clicked "Send"/);
  assert.ok(!clicked.text.includes("PAGE-SUPPLIED-LABEL"), "the page's own label is not shown");
  assert.match(clicked.text, /untrusted data/i);

  const typed = await runBrowser({ action: "type", text: "hunter2", label: "Password" }, { bridge, fetch });
  assert.equal(typed.ok, true, typed.text);
  assert.match(typed.text, /typed 7 characters into "Password"/);
  assert.ok(!typed.text.includes("hunter2"), "the typed text is not repeated");
  assert.ok(!typed.text.includes("PAGE-SUPPLIED-LABEL"), "the page's own label is not shown");
  assert.match(typed.text, /untrusted data/i);
});

test("browser: a network failure, a caller abort and a non-JSON answer all become text", async () => {
  const network = (async () => {
    throw new Error("connect ECONNREFUSED 127.0.0.1:5555");
  }) as typeof fetch;
  const failed = await runBrowser({ action: "read" }, { bridge, fetch: network });
  assert.equal(failed.ok, false);
  assert.match(failed.text, /could not reach/i);
  assert.match(failed.text, /ECONNREFUSED/);

  const hanging = ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
  })) as typeof fetch;
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 5);
  const cancelled = await runBrowser({ action: "read" }, { bridge, fetch: hanging, signal: controller.signal });
  assert.equal(cancelled.ok, false);
  assert.match(cancelled.text, /cancel/i);

  const garbage = (async () => new Response("not json at all", { status: 502 })) as typeof fetch;
  const broken = await runBrowser({ action: "read" }, { bridge, fetch: garbage });
  assert.equal(broken.ok, false);
  assert.match(broken.text, /not JSON/i);
  assert.match(broken.text, /502/);

  const timedOut = (async () => {
    throw new DOMException("The operation timed out.", "TimeoutError");
  }) as typeof fetch;
  const timeout = await runBrowser({ action: "read" }, { bridge, fetch: timedOut });
  assert.equal(timeout.ok, false);
  assert.match(timeout.text, /40 seconds/i);
});

test("browser: ok:false carries the desktop's note as the reason", async () => {
  const { fetch } = fakeFetch(() => Response.json({ ok: false, note: "there is no button with that label" }));
  const result = await runBrowser({ action: "click", text: "Send" }, { bridge, fetch });
  assert.equal(result.ok, false);
  assert.match(result.text, /^\[browser\] there is no button with that label/);
  assert.match(result.text, /untrusted external content/i, "a failure note is marked as untrusted external content");
});

test("isLoopbackBridge accepts loopback origins and refuses everything else", () => {
  assert.equal(isLoopbackBridge({ url: "http://127.0.0.1:1", token: "t" }), true);
  assert.equal(isLoopbackBridge({ url: "http://localhost:65535", token: "t" }), true);
  assert.equal(isLoopbackBridge({ url: "http://LOCALHOST:8080/", token: "t" }), true);
  assert.equal(isLoopbackBridge("http://127.0.0.1:4444"), true);
  assert.equal(isLoopbackBridge("http://localhost:8080"), true);

  const refused = [
    "https://127.0.0.1:8443",
    "http://example.com:8080",
    "http://127.0.0.1:8080/path",
    "http://127.0.0.1:8080/?q=1",
    "http://127.0.0.1:8080/#frag",
    "http://127.0.0.1",
    "http://127.0.0.1:0",
    "http://127.0.0.1:99999",
    "http://user@127.0.0.1:8080",
    { url: "https://127.0.0.1:8443", token: "t" },
    { url: "http://example.com:8080", token: "t" },
    { url: "http://127.0.0.1:8080/path", token: "t" },
    { url: "http://127.0.0.1:8080/?q=1", token: "t" },
    { url: "http://127.0.0.1:8080/#frag", token: "t" },
    { url: "http://127.0.0.1", token: "t" },
    { url: "http://127.0.0.1:0", token: "t" },
    { url: "http://127.0.0.1:99999", token: "t" },
    { url: "http://user@127.0.0.1:8080", token: "t" },
    { url: "http://127.0.0.1:8080", token: "" },
    { url: "http://127.0.0.1:8080", token: "x".repeat(201) },
    { url: "http://127.0.0.1:8080", token: 5 },
    { url: 5, token: "t" },
    null,
  ];
  for (const value of refused) {
    assert.equal(isLoopbackBridge(value), false, JSON.stringify(value));
  }
});

test("browser bridge routes: registration answers ok, connected flips, bad bodies are 400", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-browser-"));
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const origin = new URL(running.url).origin;
  const token = new URL(running.url).searchParams.get("token")!;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const register = (body: unknown) => fetch(`${origin}/api/browser/bridge`, {
    method: "POST", headers, body: JSON.stringify(body),
  });
  const connected = async () => {
    const answer = await fetch(`${origin}/api/browser/bridge`, { headers });
    assert.equal(answer.status, 200);
    return (await answer.json()) as { connected: boolean };
  };

  try {
    assert.deepEqual(await connected(), { connected: false });
    for (const body of [
      { url: "https://127.0.0.1:4444", token: "t" },
      { url: "http://example.com:4444", token: "t" },
      { url: "http://127.0.0.1:4444/path", token: "t" },
      { url: "http://127.0.0.1:4444", token: "" },
      { url: "http://127.0.0.1:4444", token: "x".repeat(201) },
      {},
    ]) {
      const answer = await register(body);
      assert.equal(answer.status, 400, JSON.stringify(body));
      assert.match((await answer.json() as { error: string }).error, /127\.0\.0\.1|token/i);
    }
    assert.deepEqual(await connected(), { connected: false }, "a refused body changes nothing");

    const accepted = await register({ url: "http://127.0.0.1:4444/", token: "abc" });
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { ok: true });
    assert.deepEqual(running.hub.browserBridge, { url: "http://127.0.0.1:4444", token: "abc" });
    assert.deepEqual(await connected(), { connected: true });
  } finally {
    running.hub.close();
    running.http.close();
  }
});

test("browser policy: open asks as a network read, read is allowed, clicks are never remembered", () => {
  assert.deepEqual(decideBuiltinTool("browser", { action: "read" }, "plan"), { action: "allow" });
  assert.deepEqual(decideBuiltinTool("browser", { action: "read" }, "confirm"), { action: "allow" });

  for (const action of ["open", "back", "forward", "reload"]) {
    assert.deepEqual(decideBuiltinTool("browser", { action }, "plan"), { action: "ask", reason: "network" }, action);
    assert.deepEqual(decideBuiltinTool("browser", { action }, "confirm"), { action: "ask", reason: "network" }, action);
    assert.deepEqual(decideBuiltinTool("browser", { action }, "full"), { action: "allow" }, action);
  }

  // An address that no mode opens is refused where the card would be asked for, not after the
  // person said yes: the verdict carries the refusal and the way in.
  for (const mode of ["plan", "confirm", "autonomous", "full"] as const) {
    for (const url of [
      "http://localhost:3000/", "http://dev.localhost:5173/", "http://printer.local/",
      "http://127.0.0.1:8080/", "http://[::1]:8080/", "http://10.0.0.5/", "http://192.168.1.5/",
      "http://169.254.169.254/latest/meta-data/", "http://metadata.google.internal/computeMetadata/v1/",
      // The same in other spellings, and the two ranges the browser's rule held first.
      "http://127.0.0.1../", "http://evil.com@127.0.0.1/", "http://[64:ff9b::7f00:1]/", "http://[fec0::1]/",
    ]) {
      const verdict = decideBuiltinTool("browser", { action: "open", url }, mode);
      assert.equal(verdict.action, "deny", `${mode} ${url}`);
      assert.match(String(verdict.message), /does not go to loopback/);
      assert.match(String(verdict.message), /address bar/);
    }
    // An address the browser never opens is refused the same way, with that reason and not
    // "this machine".
    for (const url of ["file:///C:/Windows/win.ini", "javascript:alert(1)", "data:text/html,x", "ftp://example.com/"]) {
      assert.deepEqual(decideBuiltinTool("browser", { action: "open", url }, mode), { action: "deny", message: '"open" needs a url that starts with http:// or https://' }, `${mode} ${url}`);
    }
    // A public address is still the mode's question: whether a name resolves into the machine is
    // the tool's lookup, which the verdict cannot wait for.
    assert.deepEqual(
      decideBuiltinTool("browser", { action: "open", url: "https://example.com/" }, mode),
      mode === "plan" || mode === "confirm" ? { action: "ask", reason: "network" } : { action: "allow" },
    );
  }

  // A grant recorded for the same click is not consulted: the key has no page URL, so one site's
  // approval must not cover a same-named click on another.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-browser-policy-"));
  try {
    const ledger = new ApprovalLedger();
    const args = { action: "click", text: "Send" };
    const tool = { name: "browser", args };
    ledger.approve(approvalKey("", tool), approvalScope("", tool, cwd), cwd);
    for (const action of ["click", "type", "stop"]) {
      assert.deepEqual(decideBuiltinTool("browser", { action }, "plan"), { action: "deny", reason: "plan" }, action);
      assert.deepEqual(decideBuiltinTool("browser", { action }, "confirm"), { action: "ask", reason: "confirm" }, action);
      assert.deepEqual(decideBuiltinTool("browser", { action }, "confirm", cwd, ledger), { action: "ask", reason: "confirm" }, action);
      assert.deepEqual(decideBuiltinTool("browser", { action }, "full"), { action: "allow" }, action);
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("browser policy: what is refused without a lookup covers every spelling of this machine, and leaves a name to the lookup", async () => {
  for (const url of [
    "http://localhost/", "http://LOCALHOST:3000/", "http://a.localhost/", "http://mdns.local/", "http://localhost./", "http://localhost../",
    "http://127.0.0.1/", "http://127.1/", "http://0x7f.1/", "http://127.0.0.1../", "http://evil.com@127.0.0.1/",
    "http://127.8.8.8:11434/", "http://10.0.0.1/", "http://172.16.0.1/", "http://192.168.0.1/",
    "http://0.1.2.3/", "http://100.64.0.1/", "http://198.18.0.1/", "http://169.254.169.254/", "http://100.100.100.200/",
    "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://[::ffff:0:127.0.0.1]/", "http://[2002:7f00:1::]/",
    "http://[fe80::1]/", "http://[fec0::1]/", "http://[fd12::1]/", "http://[64:ff9b::7f00:1]/", "http://[64:ff9b:1:7f00:0:100::]/",
    "http://[64:ff9b:1:808:8:800::]/",
    "http://metadata.google.internal/", "http://metadata.goog/", "http://metadata.example.org/",
  ]) {
    assert.equal(browserOpenHeld(url), "address", url);
  }
  // A name is not judged here: whether it resolves into the machine is the tool's lookup. Nor is
  // a public address behind a NAT64 prefix, which is that public address.
  for (const url of ["https://example.com/path", "http://8.8.8.8/", "http://172.32.0.1/", "http://100.63.0.1/", "http://[2606:4700::1111]/", "http://localhost.example.com/", "http://127.0.0.1@example.com/", "http://[64:ff9b::808:808]/"]) {
    assert.equal(browserOpenHeld(url), null, url);
  }
  for (const url of ["file:///C:/Windows/win.ini", "javascript:alert(1)", "data:text/html,x", "ftp://example.com/"]) {
    assert.equal(browserOpenHeld(url), "scheme", url);
  }
  for (const value of [undefined, null, 42, "", "not an address"]) {
    assert.equal(browserOpenHeld(value), null, String(value));
  }
  // A scoped literal is not an address the URL parser reads, so it is not classified by either
  // layer: the tool answers that the url is not one, before anything is forwarded.
  const quiet = fakeFetch(() => Response.json({ ok: true }));
  const scoped = await runBrowser({ action: "open", url: "http://[fe80::1%25eth0]/" }, { bridge, fetch: quiet.fetch });
  assert.equal(scoped.ok, false);
  assert.match(scoped.text, /needs a url/);
  assert.equal(quiet.calls.length, 0);
});

test("browser: a service with no browser says so before it resolves any name", async () => {
  // The answer does not depend on what the address would have resolved to, so nothing is looked up
  // and nothing is asked of the network.
  let lookups = 0;
  const asked: string[] = [];
  const answer = await runBrowser(
    { action: "open", url: "http://public-looking.example.org/" },
    {
      bridge: null,
      fetch: (async (input: RequestInfo | URL) => { asked.push(String(input)); return Response.json({ ok: true }); }) as typeof fetch,
      lookup: async () => { lookups += 1; throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }); },
    },
  );
  assert.equal(answer.ok, false);
  assert.match(answer.text, /only available in the desktop app/);
  assert.equal(lookups, 0);
  assert.equal(asked.length, 0);
});

test("browser: an empty field name is no name, and what the desktop adds to a result is cleaned like a failure", async () => {
  // The desktop's answer for `type` carries where the text went, and no page address.
  const typed = fakeFetch(() => Response.json({ ok: true, note: "into the field in focus" }));
  const result = await runBrowser({ action: "type", text: "Ada", label: "   " }, { bridge, fetch: typed.fetch });
  assert.equal(result.ok, true, result.text);
  assert.equal("label" in sentBody(typed.calls[0]), false, "an empty name is not forwarded");
  // One sentence: the desktop adds where the text went, and does not say "typed" a second time.
  assert.equal(result.text.includes("typed 3 characters into the field in focus"), true, result.text);

  // The desktop's note on a success is text the model reads, so it is bounded and loses what a
  // url must never show, the same as the note on a failure.
  const noisy = fakeFetch(() => Response.json({
    ok: true, url: "https://example.com/",
    note: `went on ${"x".repeat(900)} https://user:secret@example.org/?api_key=TOPSECRET`,
  }));
  const moved = await runBrowser({ action: "back" }, { bridge, fetch: noisy.fetch });
  assert.equal(moved.ok, true, moved.text);
  assert.ok(!moved.text.includes("TOPSECRET"), "a credential-shaped parameter is not repeated");
  assert.ok(!moved.text.includes("user:secret"), "user information is not repeated");
  assert.ok(moved.text.length < 600, `the note is bounded (${moved.text.length} characters)`);
});

test("agent: browser open and read take no checkpoint; click takes one", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-browser-agent-"));
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  const usage = { promptTokens: 1, completionTokens: 1 };
  let calls = 0;
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      calls += 1;
      if (calls === 1) {
        return {
          content: null,
          toolCalls: [{ id: "b1", name: "browser", arguments: { action: "open", url: "https://example.com/" } }],
          usage,
        };
      }
      if (calls === 2) {
        return { content: null, toolCalls: [{ id: "b2", name: "browser", arguments: { action: "read" } }], usage };
      }
      if (calls === 3) {
        return { content: null, toolCalls: [{ id: "b3", name: "browser", arguments: { action: "click", text: "Go" } }], usage };
      }
      return { content: "done", toolCalls: [], usage };
    },
  };
  const fetchStub = (async () => Response.json({ ok: true, url: "https://example.com/", title: "Example", text: "page" })) as typeof fetch;
  let beforeCall = 0;
  let beforeWrite = 0;
  try {
    const agent = new Agent({
      sessionDir: path.join(root, "session"),
      task: "browse",
      provider,
      home: root,
      configOverride: { workdir: work, apiBase: "http://127.0.0.1:1/v1", maxTurns: 6, stallThreshold: 0 } as Partial<Config>,
      browser: { bridge: { url: "http://127.0.0.1:9999", token: "t" }, fetch: fetchStub },
    });
    agent.setGate(async () => "allow");
    agent.setBeforeCall(() => { beforeCall += 1; });
    agent.setBeforeWrite(() => { beforeWrite += 1; });
    const result = await agent.run();
    assert.equal(result.reply, "done");
    assert.equal(beforeCall, 1, "only the click starts a checkpoint");
    assert.equal(beforeWrite, 1, "only the click waits for one");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("browser: scroll, press, and read offset validate arguments and forward cleanly", async () => {
  const { fetch: scrollFetch, calls: scrollCalls } = fakeFetch(() => Response.json({
    ok: true, url: "https://example.com/", note: "(scroll 600/2400px)",
  }));
  const scrolled = await runBrowser({ action: "scroll", direction: "down" }, { bridge, fetch: scrollFetch });
  assert.equal(scrolled.ok, true, scrolled.text);
  assert.deepEqual(sentBody(scrollCalls[0]), { action: "scroll", direction: "down" });
  assert.match(scrolled.text, /\[browser\] scrolled down/);

  const badDir = await runBrowser({ action: "scroll", direction: "sideways" }, { bridge, fetch: scrollFetch });
  assert.equal(badDir.ok, false);

  const { fetch: swipeFetch, calls: swipeCalls } = fakeFetch(() => Response.json({
    ok: true, url: "https://example.com/read", note: "(swiped left)",
  }));
  const swiped = await runBrowser({ action: "swipe" }, { bridge, fetch: swipeFetch });
  assert.equal(swiped.ok, true, swiped.text);
  assert.deepEqual(sentBody(swipeCalls[0]), { action: "swipe", direction: "left" });
  assert.match(swiped.text, /\[browser\] swiped left/);
  const swipedRight = await runBrowser({ action: "swipe", direction: "right" }, { bridge, fetch: swipeFetch });
  assert.equal(swipedRight.ok, true, swipedRight.text);
  assert.deepEqual(sentBody(swipeCalls[1]), { action: "swipe", direction: "right" });
  const badSwipe = await runBrowser({ action: "swipe", direction: "top" }, { bridge, fetch: swipeFetch });
  assert.equal(badSwipe.ok, false);
  const swipeWithKey = await runBrowser({ action: "swipe", key: "Enter" }, { bridge, fetch: swipeFetch });
  assert.equal(swipeWithKey.ok, false);
  const scrollSwipeDir = await runBrowser({ action: "scroll", direction: "left" }, { bridge, fetch: swipeFetch });
  assert.equal(scrollSwipeDir.ok, false);

  const { fetch: pressFetch, calls: pressCalls } = fakeFetch(() => Response.json({
    ok: true, url: "https://example.com/search",
  }));
  const pressed = await runBrowser({ action: "press", key: "enter" }, { bridge, fetch: pressFetch });
  assert.equal(pressed.ok, true, pressed.text);
  assert.deepEqual(sentBody(pressCalls[0]), { action: "press", key: "Enter" });
  assert.match(pressed.text, /\[browser\] pressed Enter/);

  const pressedAll = await runBrowser({ action: "press", key: "ctrl+a" }, { bridge, fetch: pressFetch });
  assert.equal(pressedAll.ok, true, pressedAll.text);
  assert.deepEqual(sentBody(pressCalls[1]), { action: "press", key: "Ctrl+A" });

  const badKey = await runBrowser({ action: "press", key: "Ctrl+Alt+Delete" }, { bridge, fetch: pressFetch });
  assert.equal(badKey.ok, false);

  const pageDown = await runBrowser({ action: "press", key: "PageDown" }, { bridge, fetch: pressFetch });
  assert.equal(pageDown.ok, true, pageDown.text);
  assert.match(pageDown.text, /page change not confirmed/);

  // A backend that says the gesture may have taken effect is recorded as an uncertain write,
  // so a blind retry is blocked while the opposite direction still goes through.
  const ledger = new BrowserWriteLedger({ now: () => 1000 });
  const uncertainFetch = fakeFetch(() => Response.json({
    ok: false,
    uncertain: true,
    note: "the page changed while the touch gesture was in progress; check the page before retrying",
  }));
  const uncertainSwipe = await runBrowser({ action: "swipe", direction: "left" }, { bridge, fetch: uncertainFetch.fetch, writeLedger: ledger });
  assert.equal(uncertainSwipe.ok, false);
  assert.equal(ledger.entries()[0]?.outcome, "uncertain");
  const retried = await runBrowser({ action: "swipe", direction: "left" }, { bridge, fetch: swipeFetch, writeLedger: ledger });
  assert.equal(retried.ok, false);
  assert.match(retried.text, /may already have happened/);
  assert.equal(swipeCalls.length, 2, "the blocked retry did not reach the backend");
  const opposite = await runBrowser({ action: "swipe", direction: "right" }, { bridge, fetch: swipeFetch, writeLedger: ledger });
  assert.equal(opposite.ok, true, opposite.text);

  const { fetch: readFetch, calls: readCalls } = fakeFetch(() => Response.json({
    ok: true, url: "https://example.com/long", title: "Long", text: "NEXT_SLICE", total: 25_000,
  }));
  const slice = await runBrowser({ action: "read", offset: 12_000 }, { bridge, fetch: readFetch });
  assert.equal(slice.ok, true, slice.text);
  assert.deepEqual(sentBody(readCalls[0]), { action: "read", offset: 12_000 });
  assert.match(slice.text, /12000-12010 of 25000/);

  assert.deepEqual(decideBuiltinTool("browser", { action: "scroll", direction: "down" }, "plan"), { action: "allow" });
  assert.deepEqual(decideBuiltinTool("browser", { action: "swipe", direction: "left" }, "plan"), { action: "deny", reason: "plan" });
  assert.deepEqual(decideBuiltinTool("browser", { action: "swipe", direction: "left" }, "confirm"), { action: "ask", reason: "confirm" });
  assert.deepEqual(decideBuiltinTool("browser", { action: "press", key: "Enter" }, "plan"), { action: "deny", reason: "plan" });
  assert.deepEqual(decideBuiltinTool("browser", { action: "press", key: "Enter" }, "confirm"), { action: "ask", reason: "confirm" });
});

test("browser backends support explicit touch swipe and report unconfirmed page changes", () => {
  const main = fs.readFileSync(path.join(process.cwd(), "desktop/app-main.js"), "utf8");
  const touch = fs.readFileSync(path.join(process.cwd(), "desktop/browser-touch.js"), "utf8");
  assert.match(main, /browserTouch\.swipe/, "built-in browser handles the swipe action through the touch helper");
  assert.match(touch, /Input\.dispatchTouchEvent/, "built-in browser sends real touch events through CDP");
  assert.match(touch, /touchCancel/, "a gesture that started and failed is cancelled instead of replayed");
  assert.match(touch, /attachedByUs/, "only a debugger the helper attached is detached");
  assert.doesNotMatch(main, /no keyboard scroll; swiped/, "PageDown/PageUp no longer auto-swipe on their own");
  const extension = fs.readFileSync(path.join(process.cwd(), "desktop/extension/background.js"), "utf8");
  const extensionTouch = fs.readFileSync(path.join(process.cwd(), "desktop/extension/touch.js"), "utf8");
  assert.match(extension, /importScripts\("touch\.js"\)/, "extension loads its page helpers from the shared script");
  assert.match(extensionTouch, /const swipePage = \(direction\)/, "extension implements the touch swipe");
  assert.match(extension, /action === "swipe"/, "extension handles the swipe action");
  assert.doesNotMatch(extension, /no keyboard scroll; swiped/, "extension press no longer auto-swipes on its own");
});

test("browser: screenshot, wait, and read controls validate cleanly", async () => {
  const { fetch: shotFetch } = fakeFetch(() => Response.json({
    ok: true,
    url: "https://example.com/",
    title: "Home",
    image: "data:image/jpeg;base64,/9j/4AAQ",
  }));
  const shot = await runBrowser({ action: "screenshot" }, { bridge, fetch: shotFetch });
  assert.equal(shot.ok, true, shot.text);
  assert.match(shot.text, /\[browser\] captured screenshot/);
  assert.equal(shot.parts?.length, 2);
  assert.equal(shot.parts?.[0]?.type, "text", "the text part carries the result text the model must read");
  assert.equal(shot.parts?.[1]?.type, "image_url");

  const { fetch: badShotFetch } = fakeFetch(() => Response.json({ ok: true, image: "javascript:alert(1)" }));
  const badShot = await runBrowser({ action: "screenshot" }, { bridge, fetch: badShotFetch });
  assert.equal(badShot.ok, false);

  const { fetch: waitFetch, calls: waitCalls } = fakeFetch(() => Response.json({ ok: true, url: "https://example.com/done" }));
  const waited = await runBrowser({ action: "wait", text: "Welcome", timeout_ms: 3000 }, { bridge, fetch: waitFetch });
  assert.equal(waited.ok, true, waited.text);
  assert.deepEqual(sentBody(waitCalls[0]), { action: "wait", text: "Welcome", timeout_ms: 3000 });
  assert.match(waited.text, /\[browser\] waited for "Welcome"/);

  const badWait = await runBrowser({ action: "wait", timeout_ms: 50 }, { bridge, fetch: waitFetch });
  assert.equal(badWait.ok, false);

  const { fetch: ctrlFetch } = fakeFetch(() => Response.json({
    ok: true,
    url: "https://example.com/login",
    title: "Login",
    text: "Sign in to continue",
    controls: { inputs: ["Email", "Password"], clickables: ["Sign in", "Forgot password"] },
  }));
  const withControls = await runBrowser({ action: "read" }, { bridge, fetch: ctrlFetch });
  assert.equal(withControls.ok, true, withControls.text);
  assert.match(withControls.text, /\[Controls\]/);
  assert.match(withControls.text, /Inputs: "Email", "Password"/);
  assert.match(withControls.text, /Clickable: "Sign in", "Forgot password"/);

  assert.deepEqual(decideBuiltinTool("browser", { action: "screenshot" }, "plan"), { action: "allow" });
  assert.deepEqual(decideBuiltinTool("browser", { action: "wait", text: "ok" }, "plan"), { action: "allow" });
});
