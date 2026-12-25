import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CURATED_PLUGINS, allMarketplaceEntries, catalogueArchives, loadCatalogue, localize, resolveCatalogueUrl, type MarketplaceEntry } from "../src/marketplace.js";
import { isPluginName } from "../src/plugins.js";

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

function tmpHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-catalogue-"));
  tempDirs.push(dir);
  return dir;
}

const ZIP_URL = (name: string) => `https://catalogue.example.test/${name}/1.0.0/plugin.zip`;
const SHA = (letter: string) => letter.repeat(64);

function source(name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    source: "url",
    type: "zip",
    url: ZIP_URL(name),
    sha256: SHA("a"),
    path: name,
    ...overrides,
  };
}

function rawEntry(name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    source: source(name),
    description: `${name} English`,
    description_i18n: { en: `${name} English`, "zh-CN": `${name} 中文` },
    displayName: `${name} display`,
    displayName_i18n: { en: `${name} display`, "zh-CN": `${name} 中文名` },
    version: "1.0.0",
    category: "productivity",
    componentTypes: ["skill", "mcp", "command"],
    icon: `https://catalogue.example.test/${name}/icon.png`,
    homepage: `https://catalogue.example.test/${name}`,
    ...overrides,
  };
}

function catalogueResponse(entries: unknown[]): Response {
  return new Response(JSON.stringify({ name: "catalogue", plugins: entries }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("catalogue: the first fetch normalizes entries and drops the ones it cannot install", async () => {
  const home = tmpHome();
  let calls = 0;
  const entries = [
    rawEntry("good"),
    rawEntry("paid", { requiresPaidPlan: true }),
    rawEntry("ui-one", { componentTypes: ["ui"] }),
    rawEntry("bad/name"),
    rawEntry("bad-sha", { source: source("bad-sha", { sha256: "xyz" }) }),
    rawEntry("bad-path", { source: source("bad-path", { path: "../outside" }) }),
    rawEntry("bad-url", { source: source("bad-url", { url: "http://catalogue.example.test/bad/plugin.zip" }) }),
    rawEntry("bad-icon", { icon: "http://catalogue.example.test/icon.png" }),
    // Two entries the host leaves out by name: they are made for another product's agent.
    rawEntry("mimosa"),
    rawEntry("autoresearch"),
    "not an entry",
  ];
  let requested = "";
  const loaded = await loadCatalogue(home, {
    fetch: async (input) => {
      calls += 1;
      requested = String(input);
      return catalogueResponse(entries);
    },
    now: () => 1_000,
  });

  assert.equal(calls, 1);
  assert.match(requested, /^https:\/\//, "the catalogue is only requested over https");
  assert.equal(typeof loaded.fetchedAt, "number");
  assert.equal(loaded.failure, null);
  assert.deepEqual(
    loaded.entries.map((entry) => entry.id),
    ["good", "bad-icon"],
    "paid, interface-only, malformed, non-https and left-out entries are dropped",
  );

  const good = loaded.entries.find((entry) => entry.id === "good");
  assert.ok(good);
  assert.equal(good.segment, "public");
  assert.equal(good.category, "productivity");
  assert.deepEqual(good.surfaces, ["skills", "mcp", "commands"]);
  assert.equal(good.icon, `https://catalogue.example.test/good/icon.png`);
  assert.equal(good.homepage, `https://catalogue.example.test/good`);
  assert.deepEqual(good.source, {
    kind: "zip",
    url: ZIP_URL("good"),
    sha256: SHA("a"),
    path: "good",
    version: "1.0.0",
  });

  const ui = loaded.entries.find((entry) => entry.id === "ui-one");
  assert.equal(ui, undefined, "a plugin with its own interface is not listed at all");

  const badIcon = loaded.entries.find((entry) => entry.id === "bad-icon");
  assert.equal(badIcon?.icon, undefined, "a non-https icon is dropped, not the entry");
  assert.equal(badIcon?.homepage, `https://catalogue.example.test/bad-icon`);
});

test("catalogue: a fresh cache answers without a request, and refresh forces one", async () => {
  const home = tmpHome();
  let calls = 0;
  const fetch = async (): Promise<Response> => {
    calls += 1;
    return catalogueResponse([rawEntry("good")]);
  };
  let clock = 1_000;

  const first = await loadCatalogue(home, { fetch, now: () => clock });
  assert.equal(calls, 1);
  assert.equal(typeof first.fetchedAt, "number");

  const second = await loadCatalogue(home, { fetch, now: () => clock });
  assert.equal(calls, 1, "the fresh cache is used");
  assert.deepEqual(second.entries.map((entry) => entry.id), ["good"]);
  assert.equal(second.fetchedAt, first.fetchedAt);

  clock += 12 * 60 * 60 * 1000 + 1;
  const expired = await loadCatalogue(home, { fetch, now: () => clock });
  assert.equal(calls, 2, "an expired cache is fetched again");
  assert.equal(expired.fetchedAt, clock);

  const refreshed = await loadCatalogue(home, { refresh: true, fetch, now: () => clock });
  assert.equal(calls, 3);
  assert.equal(refreshed.fetchedAt, clock);
});

test("catalogue: a corrupt cache is treated as no cache", async () => {
  const home = tmpHome();
  let calls = 0;
  const fetch = async (): Promise<Response> => {
    calls += 1;
    return catalogueResponse([rawEntry("good")]);
  };
  await loadCatalogue(home, { fetch, now: () => 1_000 });
  assert.equal(calls, 1);

  fs.writeFileSync(path.join(home, "marketplace.json"), "{ not json");
  const loaded = await loadCatalogue(home, { fetch, now: () => 1_000 });
  assert.equal(calls, 2, "a corrupt cache does not answer and does not throw");
  assert.deepEqual(loaded.entries.map((entry) => entry.id), ["good"]);
  assert.equal(loaded.failure, null);
});

test("catalogue: a failed request falls back to the cached entries and reports the failure", async () => {
  const home = tmpHome();
  const first = await loadCatalogue(home, {
    fetch: async () => catalogueResponse([rawEntry("good")]),
    now: () => 5_000,
  });
  assert.equal(typeof first.fetchedAt, "number");

  const fallback = await loadCatalogue(home, {
    refresh: true,
    fetch: async () => {
      throw new Error("offline");
    },
    now: () => 9_000,
  });
  assert.equal(fallback.fetchedAt, first.fetchedAt, "the old timestamp is what the entries came from");
  assert.deepEqual(fallback.entries.map((entry) => entry.id), ["good"]);
  assert.match(String(fallback.failure ?? ""), /offline/);
});

test("catalogue: a failed first request yields no entries and never throws", async () => {
  const home = tmpHome();
  const loaded = await loadCatalogue(home, {
    fetch: async () => {
      throw new Error("offline");
    },
    now: () => 1_000,
  });
  assert.equal(loaded.fetchedAt, null);
  assert.deepEqual(loaded.entries, []);
  assert.match(String(loaded.failure ?? ""), /offline/);
});

test("catalogue: an oversized body, invalid JSON or a missing plugins array is a failure, not a throw", async () => {
  const home = tmpHome();
  const notJson = await loadCatalogue(home, {
    fetch: async () => new Response("not json"),
    now: () => 1_000,
  });
  assert.equal(notJson.fetchedAt, null);
  assert.deepEqual(notJson.entries, []);
  assert.match(String(notJson.failure ?? ""), /JSON/);

  const noPlugins = await loadCatalogue(home, {
    fetch: async () => new Response("{}"),
    now: () => 1_000,
  });
  assert.equal(noPlugins.fetchedAt, null);
  assert.deepEqual(noPlugins.entries, []);
  assert.match(String(noPlugins.failure ?? ""), /plugins/);

  const chunk = new Uint8Array(1024 * 1024);
  let sent = 0;
  const oversized = new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 5) {
          controller.close();
          return;
        }
        sent += 1;
        controller.enqueue(chunk);
      },
    }),
  );
  const over = await loadCatalogue(home, {
    fetch: async () => oversized,
    now: () => 1_000,
  });
  assert.equal(over.fetchedAt, null);
  assert.deepEqual(over.entries, []);
  assert.match(String(over.failure ?? ""), /larger than/);
});

test("catalogue: localize falls back from the locale to the display name and then to the id", () => {
  const entry: MarketplaceEntry = {
    id: "fallback",
    description: "English",
    category: "",
    surfaces: [],
    segment: "public",
    source: { kind: "zip", url: ZIP_URL("fallback"), sha256: SHA("b"), path: "fallback", version: "1.0.0" },
    displayName: "Display",
    displayNameI18n: { "zh-CN": "中文名" },
    descriptionI18n: { "zh-CN": "中文" },
  };
  assert.deepEqual(localize(entry, "zh-CN"), { name: "中文名", description: "中文" });
  assert.deepEqual(localize(entry, "fr"), { name: "Display", description: "English" });
  const noDisplay = { ...entry, displayName: undefined, displayNameI18n: undefined };
  assert.deepEqual(localize(noDisplay, "fr"), { name: "fallback", description: "English" });
  // A key that reaches what the object keeps for itself is not a translation of anything.
  for (const key of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    assert.deepEqual(localize(entry, key), { name: "Display", description: "English" }, key);
  }
});

test("catalogue: a cached catalogue hides the left-out entries too, without a new request", async () => {
  const home = tmpHome();
  // `godot` is named by the same catalogue and is not left out: only the two that are made for
  // another product's agent are.
  const fetched = await loadCatalogue(home, {
    fetch: async () => catalogueResponse([rawEntry("kept"), rawEntry("mimosa"), rawEntry("autoresearch"), rawEntry("godot")]),
    now: () => 1_000,
  });
  assert.deepEqual(fetched.entries.map((entry) => entry.id), ["kept", "godot"]);
  // Left out of the list is not forgotten: a copy a person still holds is told its update by
  // its checksum, which is kept with the packages the list does show.
  const leftOut = [
    { name: "mimosa", url: ZIP_URL("mimosa"), sha256: SHA("a") },
    { name: "autoresearch", url: ZIP_URL("autoresearch"), sha256: SHA("a") },
  ];
  assert.deepEqual(fetched.leftOut, leftOut);
  assert.deepEqual(catalogueArchives(fetched).map((archive) => archive.name), ["kept", "godot", "mimosa", "autoresearch"]);
  let calls = 0;
  const cached = await loadCatalogue(home, { fetch: async () => { calls += 1; throw new Error("offline"); }, now: () => 2_000 });
  assert.equal(calls, 0);
  assert.deepEqual(cached.entries.map((entry) => entry.id), ["kept", "godot"]);
  assert.deepEqual(cached.leftOut, leftOut);
});

test("catalogue: the complete list is the picks, then the catalogue's entries, with no name twice", () => {
  const one: MarketplaceEntry = {
    id: "one", description: "One", category: "", surfaces: [], segment: "public",
    source: { kind: "zip", url: ZIP_URL("one"), sha256: SHA("b"), path: "one", version: "1.0.0" },
  };
  const two: MarketplaceEntry = { ...one, id: "two", source: { kind: "zip", url: ZIP_URL("two"), sha256: SHA("c"), path: "two", version: "1.0.0" } };
  const pick: MarketplaceEntry = {
    id: "pick", description: "Pick", category: "", surfaces: ["skills"], segment: "public",
    source: { kind: "git", repo: "https://example.test/pick.git", path: "plugins/pick" },
  };
  // A run that must stay offline passes null and gets the catalogue alone, as it was before picks.
  assert.deepEqual(allMarketplaceEntries([one, two], null).map((entry) => entry.id), ["one", "two"]);
  assert.deepEqual(allMarketplaceEntries([], null), []);
  // The picks come first, and a catalogue entry of the same name gives way.
  assert.deepEqual(
    allMarketplaceEntries([one, { ...one, id: "pick" }, two], [pick]).map((entry) => entry.id),
    ["pick", "one", "two"],
  );
  // With nothing passed, the host's own picks lead.
  assert.deepEqual(
    allMarketplaceEntries([one]).slice(0, CURATED_PLUGINS.length),
    CURATED_PLUGINS as MarketplaceEntry[],
  );
});

test("catalogue: tear is a curated single-skill pick from its repository folder with all six locales", () => {
  const tear = CURATED_PLUGINS.find((entry) => entry.id === "tear");
  assert.ok(tear, "tear is in the curated picks");
  assert.equal(tear.displayName, "Tear: Deterministic and Property-Based Testing");
  assert.deepEqual(tear.surfaces, ["skills"]);
  assert.equal(tear.category, "developer-tools");
  assert.equal(tear.homepage, "https://github.com/anomalyco/tear");
  assert.deepEqual(tear.source, {
    kind: "git",
    repo: "https://github.com/anomalyco/tear",
    path: "skills/tear",
  });
  for (const locale of ["en", "zh-CN", "ja", "ko", "fr", "es"]) {
    assert.ok(tear.displayNameI18n?.[locale], `name in ${locale}`);
    assert.ok(tear.descriptionI18n?.[locale], `description in ${locale}`);
    assert.match(tear.descriptionI18n?.[locale] ?? "", /MIT/, `MIT attribution in ${locale}`);
  }
  assert.match(tear.descriptionI18n?.["zh-CN"] ?? "", /包管理器/);
  assert.match(tear.descriptionI18n?.en ?? "", /package manager/);
});

test("catalogue: every pick is one this host can list and install as it is", () => {
  const locales = ["en", "zh-CN", "ja", "ko", "fr", "es"];
  const groups = ["developer-tools", "development", "productivity", "security", "utilities"];
  for (const pick of CURATED_PLUGINS) {
    const where = `pick ${pick.id}:`;
    assert.ok(isPluginName(pick.id), `${where} its name is a plugin name`);
    assert.equal(pick.segment, "public", `${where} listed in the public segment`);
    // Installed from a folder of a public repository, never from a package this app hosts.
    assert.equal(pick.source.kind, "git", `${where} its source is a repository folder`);
    if (pick.source.kind !== "git") continue;
    assert.match(pick.source.repo, /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, `${where} the repository is a plain public address`);
    // The folder is the repository's root (written as an empty path) or inside the repository.
    assert.ok(pick.source.path === "" || (!pick.source.path.startsWith("/") && !pick.source.path.startsWith("../") && !pick.source.path.split("/").includes("..")), `${where} its folder is inside the repository`);
    // Only what translates whole: nothing that starts a program or runs on an event.
    assert.ok(pick.surfaces.length > 0, `${where} it offers something`);
    assert.deepEqual(
      pick.surfaces.filter((surface) => !["commands", "agents", "skills"].includes(surface)),
      [],
      `${where} no MCP server, hook or interface`,
    );
    assert.ok(groups.includes(pick.category), `${where} its category is one the page groups by`);
    if (pick.icon !== undefined) assert.match(pick.icon, /^https:\/\//, `${where} its icon is https`);
    if (pick.homepage !== undefined) assert.match(pick.homepage, /^https:\/\//, `${where} its homepage is https`);
    // Every language the page ships reads the name and the description in its own words.
    for (const locale of locales) {
      assert.ok(pick.displayNameI18n?.[locale], `${where} no name in ${locale}`);
      assert.ok(pick.descriptionI18n?.[locale], `${where} no description in ${locale}`);
    }
  }
});

test("catalogue: SWR returns stale cache immediately and refreshes in the background", async () => {
  const home = tmpHome();
  let calls = 0;
  let resolveBg: (() => void) | null = null;
  const first = await loadCatalogue(home, {
    fetch: async () => {
      calls += 1;
      return catalogueResponse([rawEntry("initial")]);
    },
    now: () => 1_000,
  });
  assert.equal(calls, 1);
  assert.deepEqual(first.entries.map((entry) => entry.id), ["initial"]);

  const staleNow = 1_000 + 12 * 60 * 60 * 1000 + 1;
  const swr = await loadCatalogue(home, {
    staleWhileRevalidate: true,
    fetch: async () => {
      calls += 1;
      await new Promise<void>((resolve) => { resolveBg = resolve; });
      return catalogueResponse([rawEntry("updated")]);
    },
    now: () => staleNow,
  });
  assert.deepEqual(swr.entries.map((entry) => entry.id), ["initial"], "stale cache answers immediately");
  assert.equal(swr.failure, null, "background refresh never surfaces a blocking error");
  assert.equal(calls, 2, "background refresh started");
  resolveBg?.();
  await new Promise((resolve) => setTimeout(resolve, 25));

  const next = await loadCatalogue(home, {
    fetch: async () => {
      calls += 1;
      throw new Error("should read fresh cache written by background refresh");
    },
    now: () => staleNow + 100,
  });
  assert.equal(calls, 2);
  assert.deepEqual(next.entries.map((entry) => entry.id), ["updated"]);
});

test("catalogue: NEXON_MARKETPLACE_URL accepts https mirrors only and falls back otherwise", () => {
  const prev = process.env.NEXON_MARKETPLACE_URL;
  try {
    process.env.NEXON_MARKETPLACE_URL = "https://mirror.example.cn/plugins/marketplace.json";
    assert.equal(resolveCatalogueUrl(), "https://mirror.example.cn/plugins/marketplace.json");

    process.env.NEXON_MARKETPLACE_URL = "http://insecure.example.cn/marketplace.json";
    assert.match(resolveCatalogueUrl(), /^https:\/\//);
    assert.notEqual(resolveCatalogueUrl(), "http://insecure.example.cn/marketplace.json");

    delete process.env.NEXON_MARKETPLACE_URL;
    assert.match(resolveCatalogueUrl(), /^https:\/\//);
  } finally {
    if (prev === undefined) delete process.env.NEXON_MARKETPLACE_URL;
    else process.env.NEXON_MARKETPLACE_URL = prev;
  }
});

test("catalogue: third-party ToolHub-coupled entries are filtered out and curated picks omit GitHub avatars", async () => {
  const home = tmpHome();
  const loaded = await loadCatalogue(home, {
    fetch: async () => catalogueResponse([
      rawEntry("github"),
      rawEntry("video-agent-kit"),
      rawEntry("zcode-mcp-app-dev"),
      rawEntry("legal"),
    ]),
    now: () => 1_000,
  });
  assert.deepEqual(loaded.entries.map((entry) => entry.id), ["github"]);
  assert.equal(CURATED_PLUGINS.length, 6, "six curated picks fill the 3x2 hero grid");
  for (const pick of CURATED_PLUGINS) {
    assert.equal(pick.icon, undefined, `${pick.id} uses local vector icons rather than remote GitHub avatars`);
  }
});
