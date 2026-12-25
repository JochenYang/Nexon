import { after, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ModelReply } from "../src/types.js";

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // A leftover temp folder must not fail the run.
    }
  }
});

function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-preview-assets-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

/** No message is sent in these tests; the provider only has to exist for a controller to be built. */
const quiet: Provider = {
  async chat(): Promise<ModelReply> {
    return { content: "", toolCalls: [], usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 } };
  },
};

interface Env {
  origin: string;
  headers: Record<string, string>;
  /** The directory route for one preview folder and a relative path inside it. */
  assetUrl: (dir: string, rel?: string) => string;
  close: () => void;
}

async function start(home: string, cwd: string): Promise<Env> {
  const running = await startServer({ store: new SessionStore(home), provider: quiet, mcp: false, cwd });
  const url = new URL(running.url);
  const token = url.searchParams.get("token") ?? "";
  // A capability the server would mint for this folder: the tests need a valid signature so a
  // refusal comes from the folder rules, not from a missing capability.
  const signed = (dir: string) => {
    const exp = Date.now() + 60_000;
    const sig = crypto.createHmac("sha256", token).update(`${path.resolve(dir)}\n${exp}`).digest("base64url").slice(0, 32);
    return `${exp}.${sig}`;
  };
  return {
    origin: url.origin,
    headers: { Authorization: `Bearer ${token}` },
    assetUrl(dir, rel = "") {
      const base = `${url.origin}/api/workbench/file-dir/${encodeURIComponent(dir)}/${signed(dir)}`;
      return rel ? `${base}/${rel}` : `${base}/`;
    },
    close() {
      running.hub.close();
      running.http.close();
    },
  };
}

function write(file: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

test("a preview page's local CSS, script and font load with their own type and safety headers", async () => {
  const root = tmp("serve");
  const home = path.join(root, "home");
  const served = path.join(root, "served");
  const site = path.join(served, "site");
  fs.mkdirSync(home, { recursive: true });
  const html = '<!doctype html><link rel="stylesheet" href="assets/site.css"><script src="assets/site.js"></script><p>hi</p>\n';
  const css = "body { color: red; }\n";
  const js = "window.__loaded = true;\n";
  const font = Buffer.from([0x00, 0x01, 0x00, 0x00, 0xff, 0xfe, 0x7f, 0x00]);
  write(path.join(site, "index.html"), html);
  write(path.join(site, "assets", "site.css"), css);
  write(path.join(site, "assets", "site.js"), js);
  write(path.join(site, "assets", "fonts", "x.ttf"), font);
  const env = await start(home, served);
  try {
    // The preview page is served by the service with its folder injected as the base and a CSP
    // that allows only this directory's asset route; the capability in the base is what the
    // sandboxed frame then uses for CSS, scripts, fonts and pictures.
    const previewUrl = `${env.origin}/api/workbench/file-preview?cwd=${encodeURIComponent(served)}&path=${encodeURIComponent(path.join(site, "index.html"))}`;
    const page = await fetch(previewUrl, { headers: env.headers });
    const pageHtml = await page.text();
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(page.headers.get("cache-control"), "no-store");
    assert.equal(page.headers.get("x-content-type-options"), "nosniff");
    const csp = page.headers.get("content-security-policy") ?? "";
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /sandbox allow-scripts/);
    assert.match(csp, /base-uri http:\/\/127\.0\.0\.1:\d+\/api\/workbench\/file-dir\//);
    assert.match(csp, /script-src http:\/\/127\.0\.0\.1:\d+\/api\/workbench\/file-dir\/ 'unsafe-inline'/);
    assert.match(csp, /connect-src 'none'/);
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
    assert.equal(page.headers.get("permissions-policy"), "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=()");
    assert.equal(page.headers.get("cross-origin-resource-policy"), "same-origin");
    const baseMatch = /<base href="([^"]+)">/.exec(pageHtml);
    assert.ok(baseMatch, "the page carries an injected base tag");
    const base = baseMatch[1];
    assert.match(base, new RegExp(`^/api/workbench/file-dir/${encodeURIComponent(site).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\d+\\.[A-Za-z0-9_-]+/$`),
      "the page's folder URL carries a signed capability as one path segment");
    assert.ok(pageHtml.startsWith("<!doctype html><head><base "), "the base sits in the page's head");
    assert.ok(pageHtml.includes('<link rel="stylesheet" href="assets/site.css">'), "the page body is unchanged");
    assert.ok(pageHtml.includes('<script src="assets/site.js"></script>'), "the page script is unchanged");
    assert.ok(pageHtml.includes("document.addEventListener(\"click\",block,true)"), "the preview page blocks link navigation");

    const assetUrl = (rel: string) => `${env.origin}${base}${rel}`;
    const cases: Array<[string, string, Buffer]> = [
      ["assets/site.css", "text/css; charset=utf-8", Buffer.from(css)],
      ["assets/site.js", "text/javascript; charset=utf-8", Buffer.from(js)],
      ["assets/fonts/x.ttf", "font/ttf", font],
    ];
    for (const [rel, type, expected] of cases) {
      const res = await fetch(assetUrl(rel));
      assert.equal(res.status, 200, `${rel} is served`);
      assert.equal(res.headers.get("content-type"), type, `${rel} keeps its own type`);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff", `${rel} is not sniffed`);
      assert.equal(res.headers.get("cache-control"), "no-store", `${rel} is not cached`);
      assert.equal(res.headers.get("referrer-policy"), "no-referrer", `${rel} sends no referrer`);
      assert.equal(res.headers.get("permissions-policy"), "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=()", `${rel} delegates no browser capabilities`);
      assert.equal(res.headers.get("cross-origin-resource-policy"), "cross-origin", `${rel} is loadable by the sandboxed frame; the capability in the URL is the boundary`);
      assert.equal(res.headers.get("content-security-policy"), "sandbox; default-src 'none'", `${rel} cannot run as a page`);
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), expected, `${rel} bytes match the file`);
    }

    // The plain preview read keeps its contract: the page stays text, and only HTML opens in the
    // preview frame.
    const plain = await fetch(
      `${env.origin}/api/workbench/file?cwd=${encodeURIComponent(served)}&path=${encodeURIComponent(path.join(site, "index.html"))}`,
      { headers: env.headers },
    );
    const plainBody = await plain.json() as Record<string, unknown>;
    assert.equal(plain.status, 200);
    assert.equal(plainBody.kind, "text", "the page is still text");
    assert.equal(plainBody.text, html, "the page text is unchanged");
    assert.equal(plainBody.truncated, false);
    const notHtml = await fetch(
      `${env.origin}/api/workbench/file-preview?cwd=${encodeURIComponent(served)}&path=${encodeURIComponent(path.join(site, "assets", "site.css"))}`,
      { headers: env.headers },
    );
    assert.equal(notHtml.status, 415, "only an HTML page opens in the preview frame");
    const noAuth = await fetch(previewUrl);
    assert.equal(noAuth.status, 403, "the preview document needs the sign-in like every other route");
    assert.doesNotMatch(await noAuth.text(), /Styled|site\.css/, "no page bytes travel without the sign-in");
  } finally {
    env.close();
  }
});

test("asset requests cannot leave the preview folder, read an untrusted folder, or skip the token", async () => {
  const root = tmp("bounds");
  const home = path.join(root, "home");
  const served = path.join(root, "served");
  const site = path.join(served, "site");
  const outside = path.join(root, "outside");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  write(path.join(site, "index.html"), "<p>page</p>\n");
  write(path.join(site, "assets", "site.css"), "p { color: blue; }\n");
  write(path.join(site, "notes.txt"), "notes secret\n");
  write(path.join(site, "data.json"), "{\"secret\":\"json secret\"}\n");
  write(path.join(served, "sibling.txt"), "sibling secret\n");
  write(path.join(outside, "outside.txt"), "outside secret\n");
  const env = await start(home, served);
  try {
    const signedPath = (dir: string, rest: string) => {
      const full = env.assetUrl(dir);
      return `${full}${rest}`;
    };
    const siteCapability = env.assetUrl(site).slice(`${env.origin}/api/workbench/file-dir/${encodeURIComponent(site)}/`.length).replace(/\/$/, "");
    const refused: Array<[string, string]> = [
      ["no capability segment", `${env.origin}/api/workbench/file-dir/${encodeURIComponent(site)}/assets/site.css`],
      ["wrong capability signature", `${env.origin}/api/workbench/file-dir/${encodeURIComponent(site)}/9999999999999.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/assets/site.css`],
      ["expired capability", `${env.origin}/api/workbench/file-dir/${encodeURIComponent(site)}/${Date.now() - 1000}.${siteCapability.split(".")[1] ?? ""}/assets/site.css`],
      ["../ traversal pops the folder segment", `${env.origin}/api/workbench/file-dir/${encodeURIComponent(site)}/${siteCapability}/../sibling.txt`],
      ["encoded ../ inside a segment", env.assetUrl(site, "..%2Fsibling.txt")],
      ["backslash ../ inside a segment", env.assetUrl(site, "..%5Csibling.txt")],
      ["encoded absolute outside file", env.assetUrl(site, encodeURIComponent(path.join(outside, "outside.txt")))],
      ["untrusted folder as the base", env.assetUrl(outside, "outside.txt")],
      ["directory instead of file", env.assetUrl(site, "assets")],
      ["missing file", env.assetUrl(site, "assets/missing.css")],
      ["page as an asset", env.assetUrl(site, "index.html")],
      ["plain text file as an asset", env.assetUrl(site, "notes.txt")],
      ["JSON data as an asset", env.assetUrl(site, "data.json")],
      ["Word document as an asset", env.assetUrl(site, "report.docx")],
    ];
    for (const [label, url] of refused) {
      const res = await fetch(url);
      const text = await res.text();
      assert.notEqual(res.status, 200, `${label} is refused`);
      assert.doesNotMatch(text, /sibling secret|outside secret/, `${label} leaks no file contents`);
    }

    // A request without the capability carries no file, whatever the folder.
    const anonymous = await fetch(`${env.origin}/api/workbench/file-dir/${encodeURIComponent(site)}/assets/site.css`);
    assert.equal(anonymous.status, 403, "a bare asset URL is refused");
    assert.doesNotMatch(await anonymous.text(), /color: blue/, "no asset bytes travel without the capability");

    // A link or junction inside the preview folder must not lead outside it.
    const escape = path.join(site, "escape");
    let linked = false;
    try {
      fs.symlinkSync(outside, escape, "junction");
      linked = true;
    } catch {
      // Creating links may need a privilege this machine does not grant; the lexical checks above
      // still ran, and the boundary module has its own unit test.
    }
    if (linked) {
      for (const [label, url] of [
        ["junction file", env.assetUrl(site, "escape/outside.txt")],
        ["junction as the base", env.assetUrl(escape, "outside.txt")],
      ] as Array<[string, string]>) {
        const res = await fetch(url);
        const text = await res.text();
        assert.notEqual(res.status, 200, `${label} is refused`);
        assert.doesNotMatch(text, /outside secret/, `${label} leaks no file contents`);
      }
    }
  } finally {
    env.close();
  }
});
