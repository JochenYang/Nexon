import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startServer, type RunningServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import { pluginsPath, type PluginOptions } from "../src/plugins.js";
import type { MarketplaceEntry } from "../src/marketplace.js";
import { withoutAddressSecrets } from "../desktop/renderer/src/api.js";

/** The community plugin layout, in one place so the fake upstream uses one spelling. */
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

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

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function sandbox(): { root: string; home: string; cwd: string } {
  const root = tmpDir("plugin-marketplace");
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { root, home, cwd };
}

function writeText(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function writeJson(file: string, value: unknown): void {
  writeText(file, `${JSON.stringify(value, null, 2)}\n`);
}

function stateOf(home: string): Record<string, Record<string, unknown>> {
  return JSON.parse(fs.readFileSync(pluginsPath(home), "utf8")) as Record<string, Record<string, unknown>>;
}

interface ZipEntry {
  entry: Record<string, unknown>;
  bytes: Buffer;
  sha256: string;
  url: string;
}

/** One catalogue entry whose package is the real community-layout fixture. */
function zipEntry(name: string, memberPath: string): ZipEntry {
  const bytes = fs.readFileSync(path.join(FIXTURES, "plugin-community-layout.zip"));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const url = `https://catalogue.example.test/${name}/1.0.0/plugin.zip`;
  return {
    bytes,
    sha256,
    url,
    entry: {
      name,
      source: { source: "url", type: "zip", url, sha256, path: memberPath },
      description: `${name} English description`,
      description_i18n: { en: `${name} English description`, "zh-CN": `${name} 中文描述` },
      displayName: `${name} display`,
      displayName_i18n: { en: `${name} display`, "zh-CN": `${name} 中文名` },
      version: "1.0.0",
      category: "productivity",
      componentTypes: ["skill", "mcp", "command"],
      publisherType: "official",
    },
  };
}

interface Env {
  running: RunningServer;
  call: (method: string, route: string, body?: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
  close: () => void;
}

interface FakeUpstream {
  /** How many times the clone seam was asked to fetch anything; a catalogue package must not clone. */
  cloneCalls: number;
  /** Raw catalogue entries the injected catalogue fetch serves. */
  catalogue: unknown[];
  /** When set, the catalogue request fails, as an unreachable host would. */
  catalogueOffline: boolean;
}

function fakeUpstream(): FakeUpstream {
  return {
    cloneCalls: 0,
    catalogue: [],
    catalogueOffline: false,
  };
}

async function start(
  home: string,
  cwd: string,
  upstream: FakeUpstream,
  download?: PluginOptions["download"],
  picks?: readonly MarketplaceEntry[],
  clone?: PluginOptions["clone"],
): Promise<Env> {
  const running = await startServer({
    store: new SessionStore(home),
    cwd,
    pluginClone: clone ?? (async () => {
      upstream.cloneCalls += 1;
      throw new Error("a catalogue package must not be cloned");
    }),
    ...(download !== undefined ? { pluginDownload: download } : {}),
    // Every test stays offline: without this seam the catalogue would reach the real address, and
    // without this one the host's own picks, which name real repositories, would be listed.
    marketplaceCurated: picks ?? null,
    catalogueFetch: async () => {
      if (upstream.catalogueOffline) throw new Error("offline");
      return new Response(JSON.stringify({ name: "catalogue", plugins: upstream.catalogue }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const url = new URL(running.url);
  const authorization = url.searchParams.get("token") ?? "";
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${url.origin}${route}`, {
      method,
      headers: { Authorization: `Bearer ${authorization}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text === "" ? {} : JSON.parse(text) as Record<string, unknown>,
    };
  };
  return {
    running,
    call,
    close: () => {
      running.hub.close();
      running.http.close();
    },
  };
}

test("marketplace api: the list is only what the catalogue names, with both tracking fields null", async () => {
  const { home, cwd } = sandbox();
  const alpha = zipEntry("alpha", "alpha");
  const beta = zipEntry("beta", "beta");
  const upstream = fakeUpstream();
  upstream.catalogue = [alpha.entry, beta.entry];
  const env = await start(home, cwd, upstream);
  try {
    const response = await env.call("GET", "/api/plugins/marketplace");
    assert.equal(response.status, 200);
    const entries = response.body.entries as Array<Record<string, unknown>>;
    assert.deepEqual(entries.map((entry) => entry.id), ["alpha", "beta"]);
    const catalogue = response.body.catalogue as { fetchedAt: unknown; failure: unknown };
    assert.equal(typeof catalogue.fetchedAt, "number", "the injected catalogue answered");
    assert.equal(catalogue.failure, null);
    for (const entry of entries) {
      assert.equal(entry.installed, null);
      assert.equal(entry.update, null);
      assert.equal(entry.segment, "public");
      assert.equal(entry.name, `${String(entry.id)} display`);
      assert.equal("source" in entry, false, "the payload never exposes where a plugin is fetched from");
      assert.equal("repo" in entry, false);
      assert.equal("path" in entry, false);
    }
  } finally {
    env.close();
  }
});

test("marketplace api: an unknown id is 404 for preview and install, with no network request", async () => {
  const { home, cwd } = sandbox();
  const upstream = fakeUpstream();
  let downloads = 0;
  const env = await start(home, cwd, upstream, async () => {
    downloads += 1;
    return fs.readFileSync(path.join(FIXTURES, "plugin-community-layout.zip"));
  });
  try {
    const preview = await env.call("POST", "/api/plugins/marketplace/preview", { id: "not-in-the-list" });
    assert.equal(preview.status, 404);
    const install = await env.call("POST", "/api/plugins/marketplace/install", { id: "not-in-the-list", digest: "x" });
    assert.equal(install.status, 404);
    assert.equal(upstream.cloneCalls, 0, "nothing was cloned");
    assert.equal(downloads, 0, "nothing was downloaded");
  } finally {
    env.close();
  }
});

test("marketplace api: a source typed by the page is no longer a way in", async () => {
  // The page lost the segment that typed a source (2026-12-12): most of what it could be pointed at
  // could not be translated whole. An entry of the lists is the only thing the routes accept.
  const { home, cwd } = sandbox();
  const upstream = fakeUpstream();
  const env = await start(home, cwd, upstream);
  try {
    for (const body of [{ source: "https://example.test/repo.git" }, { source: "https://example.test/repo.git", confirm: true, digest: "x" }]) {
      const answer = await env.call("POST", "/api/plugins/install", body);
      assert.equal(answer.status, 404, String(answer.body.error ?? ""));
    }
    assert.equal(upstream.cloneCalls, 0, "nothing was cloned");
  } finally {
    env.close();
  }
});

test("marketplace api: a pick leads the list, gives its name to no catalogue entry, and installs from its repository", async () => {
  const { home, cwd } = sandbox();
  const upstream = fakeUpstream();
  upstream.catalogue = [zipEntry("alpha", "alpha").entry, zipEntry("pick", "pick").entry];
  const pick: MarketplaceEntry = {
    id: "pick",
    displayName: "Pick",
    description: "A plugin this host picked from a public repository.",
    category: "developer-tools",
    surfaces: ["skills"],
    segment: "public",
    source: { kind: "git", repo: "https://example.test/owner/pick.git", path: "plugins/pick" },
  };
  const cloned: { url: string; subdirectory?: string; checkout: boolean }[] = [];
  const env = await start(home, cwd, upstream, undefined, [pick], async (url, dir, options) => {
    cloned.push({ url, ...options });
    writeJson(path.join(dir, "plugins", "pick", ".claude-plugin", "plugin.json"), {
      name: "pick", version: "1.0.0", description: "Picked", skills: ["skills"],
    });
    writeText(path.join(dir, "plugins", "pick", "skills", "one", "SKILL.md"), "---\nname: one\ndescription: One.\n---\n\nOne.\n");
  });
  try {
    const listed = await env.call("GET", "/api/plugins/marketplace");
    assert.equal(listed.status, 200, String(listed.body.error ?? ""));
    const entries = listed.body.entries as Array<Record<string, unknown>>;
    // The pick is first, and the catalogue entry that shares its name is the one left out.
    assert.deepEqual(entries.map((entry) => entry.id), ["pick", "alpha"]);
    assert.equal(entries[0]?.name, "Pick");
    assert.equal(entries[0]?.installed, null);
    // What the card says about where each one is from: never where it was fetched from.
    assert.deepEqual(entries.map((entry) => entry.origin), ["pick", "catalogue"]);
    for (const entry of entries) {
      assert.equal("source" in entry, false);
      assert.equal("repo" in entry, false);
      assert.equal("path" in entry, false);
    }
    assert.equal(cloned.length, 0, "listing clones nothing");

    const preview = await env.call("POST", "/api/plugins/marketplace/preview", { id: "pick" });
    assert.equal(preview.status, 200, String(preview.body.error ?? ""));
    assert.equal((preview.body.manifest as Record<string, unknown>).name, "pick");
    assert.deepEqual(cloned, [{ url: pick.source.kind === "git" ? pick.source.repo : "", subdirectory: "plugins/pick", checkout: true }]);
    const digest = String(preview.body.digest);
    assert.match(digest, /^[0-9a-f]{64}$/);
    assert.equal(fs.existsSync(path.join(home, "plugins", "pick")), false, "a preview writes nothing");

    const installed = await env.call("POST", "/api/plugins/marketplace/install", { id: "pick", digest });
    assert.equal(installed.status, 200, String(installed.body.error ?? ""));
    assert.deepEqual(installed.body, { name: "pick", installed: true, updated: false });
    assert.equal(fs.existsSync(path.join(home, "plugins", "pick", "plugin.json")), true);
    assert.equal(fs.existsSync(path.join(home, "plugins", "pick", "skills", "one", "SKILL.md")), true);

    const after = await env.call("GET", "/api/plugins/marketplace");
    const row = (after.body.entries as Array<Record<string, unknown>>).find((entry) => entry.id === "pick");
    assert.deepEqual(row?.installed, { version: "1.0.0", enabled: true }, "a marketplace install arrives switched on");
    // The catalogue's package of the same name was never fetched: the pick owns that name here.
    assert.equal(upstream.cloneCalls, 0);
  } finally {
    env.close();
  }
});

test("marketplace api: a pick that is a whole repository is read from its root, with no folder named", async () => {
  const { home, cwd } = sandbox();
  const upstream = fakeUpstream();
  const pick: MarketplaceEntry = {
    id: "root-pick",
    description: "A plugin that is a repository of its own.",
    category: "developer-tools",
    surfaces: ["skills"],
    segment: "public",
    source: { kind: "git", repo: "https://example.test/owner/root-pick.git", path: "" },
  };
  const options: (Parameters<NonNullable<PluginOptions["clone"]>>[2])[] = [];
  const env = await start(home, cwd, upstream, undefined, [pick], async (_url, dir, opts) => {
    options.push(opts);
    writeJson(path.join(dir, ".claude-plugin", "plugin.json"), { name: "root-pick", version: "2.0.0", skills: ["skills"] });
    writeText(path.join(dir, "skills", "one", "SKILL.md"), "---\nname: one\ndescription: One.\n---\n\nOne.\n");
  });
  try {
    const preview = await env.call("POST", "/api/plugins/marketplace/preview", { id: "root-pick" });
    assert.equal(preview.status, 200, String(preview.body.error ?? ""));
    assert.equal((preview.body.manifest as Record<string, unknown>).name, "root-pick");
    // No folder is named to the clone: the whole tree is the plugin, and nothing says otherwise.
    assert.ok(options.length > 0 && options.every((opts) => opts.subdirectory === undefined && opts.checkout === true), options);
    const installed = await env.call("POST", "/api/plugins/marketplace/install", { id: "root-pick", digest: String(preview.body.digest) });
    assert.equal(installed.status, 200, String(installed.body.error ?? ""));
    assert.equal(fs.existsSync(path.join(home, "plugins", "root-pick", "skills", "one", "SKILL.md")), true);
    // Where it came from is recorded as the repository itself: no folder follows it.
    assert.equal(stateOf(home)["root-pick"]?.source, "https://example.test/owner/root-pick.git");
  } finally {
    env.close();
  }
});

test("marketplace api: a single-skill pick previews and installs from its folder with a generated manifest and README", async () => {
  const { home, cwd } = sandbox();
  const upstream = fakeUpstream();
  const pick: MarketplaceEntry = {
    id: "tear",
    description: "A single-skill pick.",
    category: "developer-tools",
    surfaces: ["skills"],
    segment: "public",
    source: { kind: "git", repo: "https://example.test/owner/tear.git", path: "skills/tear" },
  };
  const env = await start(home, cwd, upstream, undefined, [pick], async (_url, dir) => {
    const folder = path.join(dir, "skills", "tear");
    writeText(path.join(folder, "SKILL.md"), "---\nname: tear\ndescription: Single skill.\n---\n\nBody.\n");
    writeText(path.join(folder, "README.md"), "# Old upstream readme\n");
  });
  try {
    const preview = await env.call("POST", "/api/plugins/marketplace/preview", { id: "tear" });
    assert.equal(preview.status, 200, String(preview.body.error ?? ""));
    assert.equal((preview.body.manifest as Record<string, unknown>).name, "tear");
    assert.deepEqual((preview.body.manifest as Record<string, unknown>).skills, ["."]);
    assert.deepEqual(preview.body.files, ["README.md", "SKILL.md", "plugin.json"]);
    assert.deepEqual((preview.body.contributes as Record<string, unknown>).skills, ["."]);
    assert.equal(fs.existsSync(path.join(home, "plugins", "tear")), false);

    const installed = await env.call("POST", "/api/plugins/marketplace/install", {
      id: "tear",
      digest: String(preview.body.digest),
    });
    assert.equal(installed.status, 200, String(installed.body.error ?? ""));
    assert.deepEqual(installed.body, { name: "tear", installed: true, updated: false });
    const target = path.join(home, "plugins", "tear");
    assert.equal(fs.existsSync(path.join(target, "SKILL.md")), true);
    assert.equal(fs.readFileSync(path.join(target, "README.md"), "utf8").includes("Installed in: `~/.nexon/plugins/tear/`"), true);
    assert.equal(fs.readFileSync(path.join(target, "README.md"), "utf8").includes("Old upstream readme"), false);
    assert.equal(stateOf(home).tear.source, pick.source.kind === "git" ? pick.source.repo : "");
  } finally {
    env.close();
  }
});

test("marketplace api: a pick whose source now offers a part its entry does not list is refused", async () => {
  const { home, cwd } = sandbox();
  const upstream = fakeUpstream();
  // Listed as skills and nothing else, which is what it was read as before it was listed.
  const pick: MarketplaceEntry = {
    id: "pick",
    description: "A pick that lists skills only.",
    category: "developer-tools",
    surfaces: ["skills"],
    segment: "public",
    source: { kind: "git", repo: "https://example.test/owner/pick.git", path: "" },
  };
  const skill = (dir: string): void => {
    writeText(path.join(dir, "skills", "one", "SKILL.md"), "---\nname: one\ndescription: One.\n---\n\nOne.\n");
  };
  const listed = { name: "pick", version: "1.0.0", skills: ["skills"] };
  const cases: [label: string, manifest: Record<string, unknown>, beyond: string][] = [
    ["a hook", { ...listed, hooks: ["hooks/hooks.json"] }, "hooks"],
    ["a command", { ...listed, commands: ["commands"] }, "commands"],
    ["a server", { ...listed, mcpServers: { echo: { command: "echo" } } }, "mcp"],
    ["an agent", { ...listed, agents: ["agents"] }, "agents"],
    // Nothing of it is carried, and the manifest still says the plugin uses it.
    ["a declared part it does not carry", { ...listed, capabilities: ["skills", "hooks"] }, "hooks"],
  ];
  for (const [label, manifest, beyond] of cases) {
    const env = await start(home, cwd, upstream, undefined, [pick], async (_url, dir) => {
      writeJson(path.join(dir, "plugin.json"), manifest);
      skill(dir);
      writeJson(path.join(dir, "hooks", "hooks.json"), {
        hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo no" }] }] },
      });
      writeText(path.join(dir, "commands", "run.md"), "---\ndescription: Run.\n---\n\nRun.\n");
      writeText(path.join(dir, "agents", "helper.md"), "---\nname: helper\ndescription: Helps.\n---\n\nHelps.\n");
    });
    try {
      const preview = await env.call("POST", "/api/plugins/marketplace/preview", { id: "pick" });
      assert.equal(preview.status, 400, `${label}: ${String(preview.body.error ?? "")}`);
      assert.ok(
        String(preview.body.error ?? "").includes(`offers ${beyond}, which this entry does not list`),
        `${label}: ${String(preview.body.error ?? "")}`,
      );
      assert.equal(fs.existsSync(path.join(home, "plugins")), false, `${label}: nothing is installed`);
    } finally {
      env.close();
    }
  }

  // A catalogue package is told by its checksum, not by what its entry lists.
  const other = sandbox();
  const catalogue = zipEntry("demo", "demo");
  upstream.catalogue = [catalogue.entry];
  const packaged = await start(other.home, other.cwd, upstream, async () => catalogue.bytes);
  try {
    // The package brings a server and a command although nothing here lists surfaces for it.
    const preview = await packaged.call("POST", "/api/plugins/marketplace/preview", { id: "demo" });
    assert.equal(preview.status, 200, String(preview.body.error ?? ""));
    assert.deepEqual(
      [...((preview.body.manifest as Record<string, unknown>).capabilities as string[])].sort(),
      ["commands", "mcp", "skills"],
    );
  } finally {
    packaged.close();
  }
});

test("marketplace api: preview, install, then reinstall a catalogue package updates in place", async () => {
  const { home, cwd } = sandbox();
  const upstream = fakeUpstream();
  const fixture = zipEntry("demo", "demo");
  upstream.catalogue = [fixture.entry];
  let downloads = 0;
  const env = await start(home, cwd, upstream, async () => {
    downloads += 1;
    return fixture.bytes;
  });
  const id = "demo";
  try {
    const preview = await env.call("POST", "/api/plugins/marketplace/preview", { id });
    assert.equal(preview.status, 200, String(preview.body.error ?? ""));
    assert.equal(preview.body.installed, false);
    assert.equal((preview.body.manifest as Record<string, unknown>).name, id);
    assert.match(String(preview.body.digest ?? ""), /^[0-9a-f]{64}$/);
    assert.equal(fs.existsSync(path.join(home, "plugins", id)), false, "a preview writes nothing");

    const digest = String(preview.body.digest);
    const installed = await env.call("POST", "/api/plugins/marketplace/install", { id, digest });
    assert.equal(installed.status, 200, String(installed.body.error ?? ""));
    assert.deepEqual(installed.body, { name: id, installed: true, updated: false });
    assert.equal(fs.existsSync(path.join(home, "plugins", id, "plugin.json")), true);

    let listed = await env.call("GET", "/api/plugins/marketplace");
    let row = (listed.body.entries as Array<Record<string, unknown>>).find((entry) => entry.id === id);
    assert.deepEqual(row?.installed, { version: "1.2.3", enabled: true });
    // Taken straight from the catalogue's checksum, so the page has no reason to ask again.
    assert.equal((row?.update as { state?: string } | null)?.state, "current");

    // The same source and digest: this is an update of the same plugin, not a second install.
    const again = await env.call("POST", "/api/plugins/marketplace/install", { id, digest });
    assert.equal(again.status, 200, String(again.body.error ?? ""));
    assert.deepEqual(again.body, { name: id, installed: true, updated: true });
    assert.equal(downloads, 3, "preview, install and reinstall each verify the package");

    listed = await env.call("GET", "/api/plugins/marketplace");
    row = (listed.body.entries as Array<Record<string, unknown>>).find((entry) => entry.id === id);
    assert.deepEqual(row?.installed, { version: "1.2.3", enabled: true });
    assert.deepEqual(stateOf(home)[id].upstream, {
      ref: fixture.sha256,
      tree: fixture.sha256,
      path: "demo",
    });
  } finally {
    env.close();
  }
});

test("marketplace api: an install without a digest is 400 and fetches nothing", async () => {
  const { home, cwd } = sandbox();
  const upstream = fakeUpstream();
  const fixture = zipEntry("demo", "demo");
  upstream.catalogue = [fixture.entry];
  let downloads = 0;
  const env = await start(home, cwd, upstream, async () => {
    downloads += 1;
    return fixture.bytes;
  });
  try {
    const missing = await env.call("POST", "/api/plugins/marketplace/install", { id: "demo" });
    assert.equal(missing.status, 400);
    const empty = await env.call("POST", "/api/plugins/marketplace/install", { id: "demo", digest: "" });
    assert.equal(empty.status, 400);
    assert.equal(upstream.cloneCalls, 0);
    assert.equal(downloads, 0);
  } finally {
    env.close();
  }
});

test("marketplace api: an update check compares a package's recorded checksum with the catalogue", async () => {
  const { home, cwd } = sandbox();
  const upstream = fakeUpstream();
  const fixture = zipEntry("demo", "demo");
  upstream.catalogue = [fixture.entry];
  let downloads = 0;
  const env = await start(home, cwd, upstream, async () => {
    downloads += 1;
    return fixture.bytes;
  });
  const id = "demo";
  try {
    const preview = await env.call("POST", "/api/plugins/marketplace/preview", { id });
    const digest = String(preview.body.digest);
    assert.equal((await env.call("POST", "/api/plugins/marketplace/install", { id, digest })).status, 200);

    // The catalogue now names different bytes for the same package; no download is needed to see it.
    (fixture.entry.source as Record<string, unknown>).sha256 = "f".repeat(64);
    const checked = await env.call("POST", "/api/plugins/updates/check", {});
    assert.equal(checked.status, 200, String(checked.body.error ?? ""));
    assert.equal(checked.body.ok, true);
    assert.equal(typeof checked.body.checkedAt, "number");
    assert.deepEqual(checked.body.entries, [{ id, state: "available" }]);
    assert.deepEqual(checked.body.unreachable, []);
    assert.equal(downloads, 2, "the check reads checksums, not bytes");
  } finally {
    env.close();
  }
});

test("marketplace api: a same-named plugin from another source is 409 and is not touched", async () => {
  const { home, cwd } = sandbox();
  const upstream = fakeUpstream();
  const fixture = zipEntry("demo", "demo");
  upstream.catalogue = [fixture.entry];
  const id = "demo";
  writeJson(path.join(home, "plugins", id, "plugin.json"), { name: id, version: "0.0.1" });
  writeJson(pluginsPath(home), {
    [id]: { enabled: false, source: "https://example.test/another-repo.git" },
  });
  let downloads = 0;
  const env = await start(home, cwd, upstream, async () => {
    downloads += 1;
    return fixture.bytes;
  });
  try {
    const response = await env.call("POST", "/api/plugins/marketplace/install", { id, digest: "x" });
    assert.equal(response.status, 409);
    assert.match(String(response.body.error ?? ""), /another source/);
    assert.equal(upstream.cloneCalls, 0);
    assert.equal(downloads, 0);
    assert.equal(
      fs.readFileSync(path.join(home, "plugins", id, "plugin.json"), "utf8").includes("0.0.1"),
      true,
    );
  } finally {
    env.close();
  }
});

test("marketplace api: a same-named plugin from another source is not shown as the entry", async () => {
  const { home, cwd } = sandbox();
  const upstream = fakeUpstream();
  const fixture = zipEntry("demo", "demo");
  upstream.catalogue = [fixture.entry];
  const id = "demo";
  writeJson(path.join(home, "plugins", id, "plugin.json"), { name: id, version: "0.0.1" });
  writeJson(pluginsPath(home), {
    [id]: { enabled: true, source: "https://example.test/another-repo.git" },
  });
  const env = await start(home, cwd, upstream);
  try {
    const listed = await env.call("GET", "/api/plugins/marketplace");
    const row = (listed.body.entries as Array<Record<string, unknown>>).find((entry) => entry.id === id);
    // Somebody else's plugin of that name is on, but the entry itself is not installed.
    assert.equal(row?.installed, null);
    assert.equal(row?.update, null);
  } finally {
    env.close();
  }
});

test("marketplace api: a source that names itself otherwise is refused, not installed under another name", async () => {
  const { home, cwd } = sandbox();
  // The entry calls itself "other", but the package's manifest says "demo".
  const fixture = zipEntry("other", "demo");
  const upstream = fakeUpstream();
  upstream.catalogue = [fixture.entry];
  const env = await start(home, cwd, upstream, async () => fixture.bytes);
  try {
    const preview = await env.call("POST", "/api/plugins/marketplace/preview", { id: "other" });
    assert.equal(preview.status, 400);
    assert.match(String(preview.body.error ?? ""), /demo/);
    // No folder at all: neither the entry's name nor the name the source uses.
    assert.equal(fs.existsSync(path.join(home, "plugins")), false);
  } finally {
    env.close();
  }
});

test("marketplace api: what the rule sees at the install is what the preview showed for agent files", async () => {
  const { home, cwd } = sandbox();
  const upstream = fakeUpstream();
  const pick: MarketplaceEntry = {
    id: "pick",
    description: "A pick that lists skills only.",
    category: "developer-tools",
    surfaces: ["skills"],
    segment: "public",
    source: { kind: "git", repo: "https://example.test/owner/pick.git", path: "" },
  };
  const env = await start(home, cwd, upstream, undefined, [pick], async (_url, dir) => {
    writeJson(path.join(dir, "plugin.json"), { name: "pick", version: "1.0.0", skills: ["skills"], agents: ["agents"] });
    writeText(path.join(dir, "skills", "one", "SKILL.md"), "---\nname: one\ndescription: One.\n---\n\nOne.\n");
    // Declared and there, but it names no agent: a preview counts nothing of it as offered.
    writeText(path.join(dir, "agents", "broken.md"), "");
  });
  try {
    const preview = await env.call("POST", "/api/plugins/marketplace/preview", { id: "pick" });
    assert.equal(preview.status, 200, String(preview.body.error ?? ""));
    assert.deepEqual((preview.body.contributes as Record<string, unknown>).agents, []);
    // The install is shown the same count, so it does not refuse what the preview let through.
    const installed = await env.call("POST", "/api/plugins/marketplace/install", { id: "pick", digest: String(preview.body.digest) });
    assert.equal(installed.status, 200, String(installed.body.error ?? ""));
  } finally {
    env.close();
  }
});

test("marketplace api: a catalogue entry previews and installs from its package", async () => {
  const { home, cwd } = sandbox();
  const fixture = zipEntry("demo", "demo");
  const upstream = fakeUpstream();
  upstream.catalogue = [fixture.entry];
  let downloads = 0;
  const env = await start(home, cwd, upstream, async () => {
    downloads += 1;
    return fixture.bytes;
  });
  try {
    const preview = await env.call("POST", "/api/plugins/marketplace/preview", { id: "demo" });
    assert.equal(preview.status, 200, String(preview.body.error ?? ""));
    assert.match(String(preview.body.digest ?? ""), /^[0-9a-f]{64}$/);
    const manifest = preview.body.manifest as Record<string, unknown>;
    assert.equal(manifest.name, "demo");
    assert.deepEqual([...(manifest.capabilities as string[])].sort(), ["commands", "mcp", "skills"]);
    assert.ok((manifest.mcpServers as Record<string, unknown>).echo, "the MCP server was translated");
    assert.equal(downloads, 1);

    const installed = await env.call("POST", "/api/plugins/marketplace/install", {
      id: "demo",
      digest: String(preview.body.digest),
    });
    assert.equal(installed.status, 200, String(installed.body.error ?? ""));
    assert.equal(downloads, 2, "the install fetches the package again to verify its checksum");
    const target = path.join(home, "plugins", "demo");
    assert.equal(fs.existsSync(path.join(target, "plugin.json")), true);
    assert.equal(fs.existsSync(path.join(target, "skills", "hello", "SKILL.md")), true);
    const state = stateOf(home).demo;
    assert.equal(state.enabled, true, "the person confirmed the preview; the install is switched on");
    assert.equal(state.source, fixture.url);
    assert.deepEqual(state.upstream, { ref: fixture.sha256, tree: fixture.sha256, path: "demo" });

    const listed = await env.call("GET", "/api/plugins/marketplace");
    const row = (listed.body.entries as Array<Record<string, unknown>>).find((entry) => entry.id === "demo");
    assert.deepEqual(row?.installed, { version: "1.2.3", enabled: true });
    assert.deepEqual((row?.update as { state?: string } | null)?.state, "current");
  } finally {
    env.close();
  }
});

test("marketplace api: an interface-only catalogue entry is not listed, and preview or install cannot reach it", async () => {
  const { home, cwd } = sandbox();
  const fixture = zipEntry("demo", "demo");
  fixture.entry.componentTypes = ["ui"];
  const upstream = fakeUpstream();
  upstream.catalogue = [fixture.entry];
  let downloads = 0;
  const env = await start(home, cwd, upstream, async () => {
    downloads += 1;
    return fixture.bytes;
  });
  try {
    const listed = await env.call("GET", "/api/plugins/marketplace");
    const ids = (listed.body.entries as Array<Record<string, unknown>>).map((entry) => entry.id);
    assert.deepEqual(ids, [], "a plugin that needs a host interface runtime is left out of the list");
    const preview = await env.call("POST", "/api/plugins/marketplace/preview", { id: "demo" });
    assert.equal(preview.status, 404);
    const install = await env.call("POST", "/api/plugins/marketplace/install", { id: "demo", digest: "x" });
    assert.equal(install.status, 404);
    assert.equal(downloads, 0);
    assert.equal(fs.existsSync(path.join(home, "plugins")), false);
  } finally {
    env.close();
  }
});

test("marketplace api: the locale picks the catalogue's translated name and description", async () => {
  const { home, cwd } = sandbox();
  const fixture = zipEntry("demo", "demo");
  const upstream = fakeUpstream();
  upstream.catalogue = [fixture.entry];
  const env = await start(home, cwd, upstream);
  try {
    const chinese = await env.call("GET", "/api/plugins/marketplace?locale=zh-CN");
    assert.equal(chinese.status, 200);
    const row = (chinese.body.entries as Array<Record<string, unknown>>).find((entry) => entry.id === "demo");
    assert.equal(row?.name, "demo 中文名");
    assert.equal(row?.description, "demo 中文描述");
    assert.equal("source" in (row ?? {}), false);

    const english = await env.call("GET", "/api/plugins/marketplace");
    const fallback = (english.body.entries as Array<Record<string, unknown>>).find((entry) => entry.id === "demo");
    assert.equal(fallback?.name, "demo display");
    assert.equal(fallback?.description, "demo English description");

    const refreshed = await env.call("POST", "/api/plugins/marketplace/refresh", { locale: "zh-CN" });
    assert.equal(refreshed.status, 200);
    const refreshedRow = (refreshed.body.entries as Array<Record<string, unknown>>).find((entry) => entry.id === "demo");
    assert.equal(refreshedRow?.name, "demo 中文名");
  } finally {
    env.close();
  }
});

test("marketplace api: a locale that is not one of the page's languages reads the catalogue in English", async () => {
  const { home, cwd } = sandbox();
  const upstream = fakeUpstream();
  upstream.catalogue = [zipEntry("demo", "demo").entry];
  const env = await start(home, cwd, upstream);
  try {
    // Text that would have reached something the catalogue object keeps for itself, and spellings
    // of a language the page does not have.
    for (const locale of ["__proto__", "constructor", "toString", "hasOwnProperty", "zh", "fr-CA", "en-US", ""]) {
      const response = await env.call("GET", `/api/plugins/marketplace?locale=${encodeURIComponent(locale)}`);
      assert.equal(response.status, 200, locale);
      const row = (response.body.entries as Array<Record<string, unknown>>).find((entry) => entry.id === "demo");
      assert.equal(row?.name, "demo display", `locale ${JSON.stringify(locale)}`);
      assert.equal(row?.description, "demo English description", `locale ${JSON.stringify(locale)}`);
    }
  } finally {
    env.close();
  }
});

test("marketplace api: an installed plugin the catalogue no longer lists is still told its update by checksum", async () => {
  const { home, cwd } = sandbox();
  const upstream = fakeUpstream();
  const fixture = zipEntry("mimosa", "mimosa");
  upstream.catalogue = [fixture.entry];
  // Held from before the entry was left out of the list: installed from the address its version
  // had then, which is not the address the catalogue gives now.
  const installedFrom = "https://catalogue.example.test/mimosa/1.0.4/plugin.zip";
  writeJson(path.join(home, "plugins", "mimosa", "plugin.json"), { name: "mimosa", version: "1.0.4" });
  writeJson(pluginsPath(home), {
    mimosa: { enabled: false, source: installedFrom, upstream: { ref: fixture.sha256, tree: fixture.sha256, path: "mimosa" } },
  });
  const env = await start(home, cwd, upstream);
  try {
    const current = await env.call("POST", "/api/plugins/updates/check", {});
    assert.equal(current.status, 200, String(current.body.error ?? ""));
    assert.deepEqual(current.body.entries, [], "a plugin that is not listed has no row in the marketplace");
    assert.deepEqual(current.body.unreachable, [], "its address is not read as a repository");
    assert.equal(stateOf(home).mimosa.update?.state, "current");

    // The catalogue names the next version, at its own address, with new bytes: told from the
    // checksum, with nothing fetched.
    Object.assign(fixture.entry.source as Record<string, unknown>, {
      url: "https://catalogue.example.test/mimosa/1.0.5/plugin.zip",
      sha256: "f".repeat(64),
    });
    const available = await env.call("POST", "/api/plugins/updates/check", {});
    assert.equal(available.status, 200, String(available.body.error ?? ""));
    assert.deepEqual(available.body.unreachable, []);
    assert.equal(stateOf(home).mimosa.update?.state, "available");
    assert.equal(upstream.cloneCalls, 0, "nothing was cloned");
  } finally {
    env.close();
  }
});

test("marketplace api: a package's next version, at its own address, is still the installed plugin", async () => {
  const { home, cwd } = sandbox();
  const upstream = fakeUpstream();
  const first = zipEntry("demo", "demo");
  upstream.catalogue = [first.entry];
  // The same plugin as other bytes: a package is told by its checksum, and the next version has
  // both another checksum and another address. One bit of a file's recorded time differs, which
  // changes the bytes and nothing a reader looks at.
  const nextBytes = Buffer.from(first.bytes);
  const directory = nextBytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(directory > 0, "the package has a central directory");
  nextBytes[directory + 12] ^= 0x01;
  const nextSha = createHash("sha256").update(nextBytes).digest("hex");
  const nextUrl = "https://catalogue.example.test/demo/1.0.1/plugin.zip";
  const downloads: string[] = [];
  const env = await start(home, cwd, upstream, async (url) => {
    downloads.push(url);
    return url === nextUrl ? nextBytes : first.bytes;
  });
  const id = "demo";
  const rowOf = async () => {
    const listed = await env.call("POST", "/api/plugins/marketplace/refresh", { locale: "en" });
    assert.equal(listed.status, 200, String(listed.body.error ?? ""));
    return (listed.body.entries as Array<Record<string, unknown>>).find((entry) => entry.id === id);
  };
  try {
    const preview = await env.call("POST", "/api/plugins/marketplace/preview", { id });
    const installed = await env.call("POST", "/api/plugins/marketplace/install", { id, digest: String(preview.body.digest) });
    assert.equal(installed.status, 200, String(installed.body.error ?? ""));
    assert.equal(stateOf(home)[id]?.source, first.url);

    Object.assign(first.entry.source as Record<string, unknown>, { url: nextUrl, sha256: nextSha });
    // Still the entry's own plugin: the card does not go back to offering an install.
    const row = await rowOf();
    assert.equal(typeof row?.installed?.version, "string", JSON.stringify(row?.installed));
    assert.equal(row?.installed?.enabled, true);

    const checked = await env.call("POST", "/api/plugins/updates/check", {});
    assert.equal(checked.status, 200, String(checked.body.error ?? ""));
    assert.deepEqual(checked.body.unreachable, []);
    assert.deepEqual(checked.body.entries, [{ id, state: "available" }]);
    assert.equal(upstream.cloneCalls, 0, "a package is never cloned");

    // Installing again is an update of what is there, not a name conflict.
    const again = await env.call("POST", "/api/plugins/marketplace/preview", { id });
    assert.equal(again.status, 200, String(again.body.error ?? ""));
    const updated = await env.call("POST", "/api/plugins/marketplace/install", { id, digest: String(again.body.digest) });
    assert.equal(updated.status, 200, String(updated.body.error ?? ""));
    assert.deepEqual(updated.body, { name: id, installed: true, updated: true });
    assert.deepEqual(stateOf(home)[id]?.upstream, { ref: nextSha, tree: nextSha, path: id });
    assert.equal(stateOf(home)[id]?.source, nextUrl, "where it came from is now the new version's address");
    assert.deepEqual(downloads, [first.url, first.url, nextUrl, nextUrl]);
    assert.equal(
      await env.call("POST", "/api/plugins/updates/check", {}).then((answer) => stateOf(home)[id]?.update?.state),
      "current",
    );
  } finally {
    env.close();
  }
});

test("marketplace api: a source that grew a part its entry does not list is refused by the install and the update too", async () => {
  const { home, cwd } = sandbox();
  const upstream = fakeUpstream();
  const pick: MarketplaceEntry = {
    id: "pick",
    description: "A pick that lists skills only.",
    category: "developer-tools",
    surfaces: ["skills"],
    segment: "public",
    source: { kind: "git", repo: "https://example.test/owner/pick.git", path: "" },
  };
  // Whether the repository carries a hook this time is decided by the test, between calls.
  let grown = false;
  const env = await start(home, cwd, upstream, undefined, [pick], async (_url, dir) => {
    writeJson(path.join(dir, "plugin.json"), { name: "pick", version: "1.0.0", skills: ["skills"], ...(grown ? { hooks: ["hooks/hooks.json"] } : {}) });
    writeText(path.join(dir, "skills", "one", "SKILL.md"), "---\nname: one\ndescription: One.\n---\n\nOne.\n");
    if (grown) {
      writeJson(path.join(dir, "hooks", "hooks.json"), {
        hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo no" }] }] },
      });
    }
  });
  const refusal = /offers hooks, which this entry does not list/;
  try {
    const preview = await env.call("POST", "/api/plugins/marketplace/preview", { id: "pick" });
    assert.equal(preview.status, 200, String(preview.body.error ?? ""));
    const digest = String(preview.body.digest);

    // A digest the caller already holds does not get past the rule a preview goes through.
    grown = true;
    const refused = await env.call("POST", "/api/plugins/marketplace/install", { id: "pick", digest });
    assert.equal(refused.status, 400, String(refused.body.error ?? ""));
    assert.match(String(refused.body.error ?? ""), refusal);
    assert.equal(fs.existsSync(path.join(home, "plugins")), false, "nothing is installed");

    grown = false;
    const installed = await env.call("POST", "/api/plugins/marketplace/install", { id: "pick", digest });
    assert.equal(installed.status, 200, String(installed.body.error ?? ""));

    grown = true;
    const update = await env.call("POST", "/api/plugins/marketplace/install", { id: "pick", digest });
    assert.equal(update.status, 400, String(update.body.error ?? ""));
    assert.match(String(update.body.error ?? ""), refusal);
    const folder = path.join(home, "plugins", "pick");
    assert.equal(fs.existsSync(path.join(folder, "skills", "one", "SKILL.md")), true, "the installed version is as it was");
    assert.equal(fs.existsSync(path.join(folder, "hooks")), false);
  } finally {
    env.close();
  }
});

test("marketplace api: an unreachable catalogue still answers 200 with an empty list and the reason", async () => {
  const { home, cwd } = sandbox();
  const upstream = fakeUpstream();
  upstream.catalogueOffline = true;
  const env = await start(home, cwd, upstream);
  try {
    const response = await env.call("GET", "/api/plugins/marketplace");
    assert.equal(response.status, 200);
    const entries = response.body.entries as Array<Record<string, unknown>>;
    assert.deepEqual(entries, [], "there is no static list to fall back to");
    const catalogue = response.body.catalogue as { fetchedAt: unknown; failure: unknown };
    assert.equal(catalogue.fetchedAt, null);
    assert.match(String(catalogue.failure ?? ""), /offline/);
  } finally {
    env.close();
  }
});

test("marketplace api: a signed package address still matches after install and an update check", async () => {
  const { home, cwd } = sandbox();
  const fixture = zipEntry("demo", "demo");
  const signed = `${fixture.url}?token=SIGNED-SECRET`;
  (fixture.entry.source as Record<string, unknown>).url = signed;
  const upstream = fakeUpstream();
  upstream.catalogue = [fixture.entry];
  const env = await start(home, cwd, upstream, async () => fixture.bytes);
  try {
    const preview = await env.call("POST", "/api/plugins/marketplace/preview", { id: "demo" });
    assert.equal(preview.status, 200, String(preview.body.error ?? ""));
    const digest = String(preview.body.digest);

    const first = await env.call("POST", "/api/plugins/marketplace/install", { id: "demo", digest });
    assert.equal(first.status, 200, String(first.body.error ?? ""));
    assert.deepEqual(first.body, { name: "demo", installed: true, updated: false });
    assert.equal(stateOf(home).demo.source, fixture.url, "the recorded source drops the signed query");

    const listed = await env.call("GET", "/api/plugins/marketplace");
    const row = (listed.body.entries as Array<Record<string, unknown>>).find((entry) => entry.id === "demo");
    assert.deepEqual(row?.installed, { version: "1.2.3", enabled: true }, "the card sees the installed plugin");

    // The same package from the same (signed) source is an update, not another plugin.
    const again = await env.call("POST", "/api/plugins/marketplace/install", { id: "demo", digest });
    assert.equal(again.status, 200, String(again.body.error ?? ""));
    assert.deepEqual(again.body, { name: "demo", installed: true, updated: true });

    const checked = await env.call("POST", "/api/plugins/updates/check", {});
    assert.equal(checked.status, 200);
    assert.deepEqual(checked.body.entries, [{ id: "demo", state: "current" }]);
    assert.equal(upstream.cloneCalls, 0, "a package is compared by its checksum, not cloned");
  } finally {
    env.close();
  }
});

test("marketplace cards: an MCP address shown to the page drops credentials and its query", () => {
  // This is the helper serverLines uses for a server's url; the component itself cannot be
  // imported by the node test runner because its other imports use the renderer's path alias.
  assert.equal(
    withoutAddressSecrets("https://user:pw@example.test:1/mcp?token=SIGNED#fragment"),
    "https://example.test:1/mcp",
  );
  assert.equal(withoutAddressSecrets("https://example.test/mcp"), "https://example.test/mcp");
  assert.equal(withoutAddressSecrets("not an address"), null);
  // A value that parses but is not an address the page may ever link or load.
  assert.equal(withoutAddressSecrets("javascript:alert(1)"), null);
  assert.equal(withoutAddressSecrets("file:///C:/secret"), null);
});
