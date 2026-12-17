import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";

/**
 * Local-service hardening from docs/plans/runtime-host-hardening.md: a service the desktop starts
 * leaves when its parent pipe closes, and requests must be addressed to this machine and come from
 * this page when a cookie is what signed them in.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function request(
  url: URL,
  method: string,
  headers: Record<string, string>,
  body?: string,
  pathname = "/",
  setHost = true,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: Number(url.port),
      path: pathname,
      method,
      headers,
      setHost,
    }, (res) => {
      let text = "";
      res.on("data", (chunk: Buffer) => { text += chunk.toString(); });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test("host and origin: loopback Host is required, and cookie-signed writes need this site's Origin", async () => {
  const home = tmp("nexon-origin-home-");
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const token = url.searchParams.get("token") ?? "";
  const host = url.host;
  const body = JSON.stringify({ key: "web_theme", value: "light" });
  try {
    // Bearer-authenticated scripts (CLI, desktop main process, tests) still work without Origin.
    const bearer = await request(url, "POST", {
      Authorization: `Bearer ${token}`, "Content-Type": "application/json", Host: host,
    }, body, "/api/settings");
    assert.equal(bearer.status, 200, bearer.text);

    // A Host that is not this machine's loopback name is refused even with a valid token.
    const badHost = await request(url, "GET", { Authorization: `Bearer ${token}`, Host: "evil.example" });
    assert.equal(badHost.status, 403);
    assert.equal(badHost.text.includes(token), false, "a refusal never echoes the token");
    const localhost = await request(url, "GET", { Authorization: `Bearer ${token}`, Host: `localhost:${url.port}` });
    assert.equal(localhost.status, 200, "localhost with the port is accepted");
    for (const bad of ["evil.example:80", "127.0.0.1:99999", "127.0.0.1:0", "127.0.0.1:abc", "[::1]:80"]) {
      const rejected = await request(url, "GET", { Authorization: `Bearer ${token}`, Host: bad });
      assert.equal(rejected.status, 403, `Host ${JSON.stringify(bad)} must be refused`);
    }
    const noHost = await request(url, "GET", { Authorization: `Bearer ${token}` }, undefined, "/", false);
    assert.ok(noHost.status === 400 || noHost.status === 403, `a request with no Host header must be refused (got ${noHost.status})`);

    // A cookie-signed write from the page carries the same-site Origin and works.
    const cookie = `nexon=${token}`;
    const sameOrigin = await request(url, "POST", {
      Cookie: cookie, Origin: url.origin, "Content-Type": "application/json", Host: host,
    }, body, "/api/settings");
    assert.equal(sameOrigin.status, 200, sameOrigin.text);

    // Without Origin a cookie-signed write is refused: that is what a cross-site form post looks like.
    const noOrigin = await request(url, "POST", { Cookie: cookie, "Content-Type": "application/json", Host: host }, body, "/api/settings");
    assert.equal(noOrigin.status, 403);
    assert.equal(noOrigin.text.includes(token), false);

    // Another site's Origin is refused whatever credential came with it.
    const crossCookie = await request(url, "POST", {
      Cookie: cookie, Origin: "http://evil.example", "Content-Type": "application/json", Host: host,
    }, body, "/api/settings");
    assert.equal(crossCookie.status, 403);
    const crossBearer = await request(url, "POST", {
      Authorization: `Bearer ${token}`, Origin: "http://evil.example", "Content-Type": "application/json", Host: host,
    }, body, "/api/settings");
    assert.equal(crossBearer.status, 403);
    // A different port on loopback is another origin too.
    const wrongPort = await request(url, "POST", {
      Cookie: cookie, Origin: `http://127.0.0.1:${Number(url.port) + 1}`, "Content-Type": "application/json", Host: host,
    }, body, "/api/settings");
    assert.equal(wrongPort.status, 403);
    // A null or malformed Origin is not this site either.
    for (const origin of ["null", "not a url", "https://127.0.0.1:" + url.port]) {
      const rejected = await request(url, "POST", {
        Cookie: cookie, Origin: origin, "Content-Type": "application/json", Host: host,
      }, body, "/api/settings");
      assert.equal(rejected.status, 403, `Origin ${JSON.stringify(origin)} must be refused`);
    }
    // Every state-changing method is covered, not only POST.
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      const rejected = await request(url, method, {
        Cookie: cookie, "Content-Type": "application/json", Host: host,
      }, body, "/api/settings");
      assert.equal(rejected.status, 403, `${method} without Origin must be refused for a cookie session`);
      const cross = await request(url, method, {
        Authorization: `Bearer ${token}`, Origin: "http://evil.example", "Content-Type": "application/json", Host: host,
      }, body, "/api/settings");
      assert.equal(cross.status, 403, `${method} from another site must be refused`);
    }
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("exit-with-parent: the daemon exits and clears web.json when its stdin pipe closes", { timeout: 120_000 }, async () => {
  const home = tmp("nexon-exit-parent-home-");
  try {
    const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "web", "--background", "--exit-with-parent"], {
      cwd: repoRoot,
      env: { ...process.env, NEXON_HOME: home },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    const deadline = Date.now() + 60_000;
    let parsed: { url?: string; started?: boolean; pid?: number } | null = null;
    while (Date.now() < deadline) {
      const line = stdout.split("\n").map((row) => row.trim()).find((row) => row.startsWith("{"));
      if (line) {
        parsed = JSON.parse(line) as { url?: string; started?: boolean; pid?: number };
        break;
      }
      if (child.exitCode !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(parsed, `no address announced: ${stdout} ${stderr}`);
    assert.equal(parsed.started, true, "the serving process reports itself as the started service");
    assert.ok(Number(parsed.pid) > 0);
    const recordFile = path.join(home, "web.json");
    assert.equal(fs.existsSync(recordFile), true, "web.json is written while the service runs");
    assert.equal(JSON.parse(fs.readFileSync(recordFile, "utf8")).pid, parsed.pid);

    const serviceUrl = new URL(String(parsed.url));
    const ping = await fetch(`${serviceUrl.origin}/api/ping`, {
      headers: { Authorization: `Bearer ${serviceUrl.searchParams.get("token")}` },
    });
    assert.equal(ping.status, 200, "the service answers while the parent pipe is open");

    // Closing the parent end is the desktop being killed: the daemon must leave on its own.
    child.stdin.end();
    const exited = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      const timer = setTimeout(() => resolve({ code: null, signal: null }), 15_000);
      child.on("exit", (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
    });
    assert.notEqual(exited.code, null, `the service did not exit after stdin closed: ${stderr}`);
    assert.equal(fs.existsSync(recordFile), false, "web.json is removed when the service leaves");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
