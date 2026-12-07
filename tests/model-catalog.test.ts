import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { lookupModel } from "../src/providers/model-catalog.js";

const DAY = 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 20 * 1024 * 1024;

/** Shaped like the real models.dev payload: providers, models keyed by id, and `limit`. */
const CATALOG = {
  alpha: {
    models: {
      "shared-model": { limit: { context: 1000, output: 100 } },
      "tie-model": { limit: { context: 5000, output: 500 } },
      "need-larger": { limit: { context: 100 } },
      "alpha-only": { limit: { context: 2000 } },
      "vendor/model": { limit: { context: 8000, output: 800 } },
      "effort-model": {
        limit: { context: 1000 },
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["none", "low", "High", "max", "low"] }],
      },
      "no-reasoning": {
        limit: { context: 1000 },
        reasoning: false,
        reasoning_options: [{ type: "effort", values: ["low"] }],
      },
      "toggle-only": {
        limit: { context: 1000 },
        reasoning: true,
        reasoning_options: [{ type: "toggle" }],
      },
      "budget-only": {
        limit: { context: 1000 },
        reasoning_options: [{ type: "budget_tokens" }],
      },
      "effort-nothing": {
        limit: { context: 1000 },
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["none", "bogus"] }],
      },
      "all-none": {
        limit: { context: 1000 },
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["none", "NONE"] }],
      },
      "empty-efforts": {
        limit: { context: 1000 },
        reasoning: true,
        reasoning_options: [{ type: "effort", values: [] }],
      },
      "nonstring-efforts": {
        limit: { context: 1000 },
        reasoning: true,
        reasoning_options: [{ type: "effort", values: [1, { effort: "low" }, true] }],
      },
      "none-and-number": {
        limit: { context: 1000 },
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["none", 1] }],
      },
      "huge-output": { limit: { context: 1000, output: 3_000_000 } },
    },
  },
  beta: {
    models: {
      "shared-model": { limit: { context: 3000, output: 300 } },
      "tie-model": { limit: { context: 5000, output: 50 } },
      "need-larger": { limit: { context: 2000 } },
      "no-limit": {},
      "zero-output": { limit: { context: 1234, output: 0 } },
      "float-model": { limit: { context: 1.5, output: 2.5 } },
    },
  },
  gamma: {
    models: {
      "pref/model": { limit: { context: 100, output: 10 } },
      model: { limit: { context: 9000, output: 900 } },
    },
  },
};

function makeHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-catalog-"));
}

/** Failure paths are expected to log; tests keep that off the runner's stderr. */
const silentLog = () => {};

function cacheFile(home: string): string {
  const dir = path.join(home, "cache");
  const name = fs.readdirSync(dir).find((entry) => entry.endsWith(".json"));
  assert.ok(name, "the cache file exists");
  return path.join(dir, name);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** A fetch that counts calls and answers a catalog that the test can replace. */
function catalogFetch(): { fetch: typeof fetch; calls: () => number; setBody: (body: unknown) => void } {
  let calls = 0;
  let body: unknown = CATALOG;
  const fetcher = (async () => {
    calls += 1;
    return jsonResponse(body);
  }) as typeof fetch;
  return { fetch: fetcher, calls: () => calls, setBody: (next) => { body = next; } };
}

function oversizedResponse(): Response {
  const chunk = new Uint8Array(MAX_BODY_BYTES + 1);
  let read = false;
  return {
    ok: true,
    status: 200,
    body: {
      getReader: () => ({
        read: async () => {
          if (read) return { done: true, value: undefined };
          read = true;
          return { done: false, value: chunk };
        },
        cancel: async () => undefined,
      }),
    },
  } as unknown as Response;
}

test("lookupModel: exact, case-insensitive, vendor prefix, trailing tag, and unknown ids", async () => {
  const home = makeHome();
  const source = catalogFetch();
  const deps = { fetch: source.fetch, now: () => 1_000_000 };

  assert.deepEqual(
    await lookupModel(home, "shared-model", deps),
    { found: true, contextWindow: 3000, maxOutput: 300 },
    "two entries that disagree: the larger value wins the tie",
  );
  assert.deepEqual(
    await lookupModel(home, "SHARED-MODEL", deps),
    { found: true, contextWindow: 3000, maxOutput: 300 },
    "matching ignores case",
  );
  assert.deepEqual(
    await lookupModel(home, "vendor/model", deps),
    { found: true, contextWindow: 8000, maxOutput: 800 },
    "an exact match wins over the stripped form",
  );
  assert.deepEqual(
    await lookupModel(home, "some-vendor/alpha-only", deps),
    { found: true, contextWindow: 2000 },
    "a vendor prefix is stripped; a missing output limit is not invented",
  );
  assert.deepEqual(
    await lookupModel(home, "alpha-only:free", deps),
    { found: true, contextWindow: 2000 },
    "a trailing :tag is stripped",
  );
  assert.deepEqual(
    await lookupModel(home, "some-vendor/alpha-only:latest", deps),
    { found: true, contextWindow: 2000 },
    "vendor prefix and tag can be removed together",
  );
  assert.deepEqual(
    await lookupModel(home, "pref/model", deps),
    { found: true, contextWindow: 100, maxOutput: 10 },
    "an exact id is not replaced by a stripped id that also matches",
  );
  assert.deepEqual(await lookupModel(home, "not-in-the-catalog", deps), { found: false });
  assert.deepEqual(await lookupModel(home, "", deps), { found: false }, "an empty id asks nothing");
  assert.equal(source.calls(), 1, "all lookups share the one cached download");
});

test("lookupModel: duplicate ids answer the larger value when the entries tie", async () => {
  const home = makeHome();
  const source = catalogFetch();
  const deps = { fetch: source.fetch, now: () => 1_000_000 };

  assert.deepEqual(
    await lookupModel(home, "need-larger", deps),
    { found: true, contextWindow: 2000 },
    "the larger context window wins over the provider listed first",
  );
  assert.deepEqual(
    await lookupModel(home, "tie-model", deps),
    { found: true, contextWindow: 5000, maxOutput: 500 },
    "one entry each: the larger output limit wins the tie, whichever provider listed it",
  );
});

test("lookupModel: each field is the one most entries state, not the largest one", async () => {
  const catalog = {
    maker: { models: { "wide-model": { limit: { context: 1_000_000, output: 131_072 } } } },
    relayA: { models: { "wide-model": { limit: { context: 1_000_000, output: 131_072 } } } },
    relayB: { models: { "wide-model": { limit: { context: 1_000_000, output: 131_072 } } } },
    // One entry that copied the context window into the output limit, and a wider window with it.
    outlier: { models: { "wide-model": { limit: { context: 1_048_576, output: 1_048_576 } } } },
    // One entry that says nothing about the output limit; its window still counts.
    quiet: { models: { "wide-model": { limit: { context: 1_000_000 } } } },
  };
  const home = makeHome();
  const deps = { fetch: (async () => jsonResponse(catalog)) as typeof fetch, now: () => 1_000_000, log: silentLog };

  assert.deepEqual(
    await lookupModel(home, "wide-model", deps),
    { found: true, contextWindow: 1_000_000, maxOutput: 131_072 },
    "the outlier's window and its copied output limit are both outvoted",
  );
});

test("lookupModel: input kinds come from the catalog's modalities", async () => {
  const catalog = {
    alpha: {
      models: {
        "sees-images": { limit: { context: 1000 }, modalities: { input: ["text", "image", "pdf"], output: ["text"] } },
        "odd-kinds": { limit: { context: 1000 }, modalities: { input: ["text", "hologram", 7], output: ["text"] } },
        "says-nothing": { limit: { context: 1000 } },
        "says-empty": { limit: { context: 1000 }, modalities: { input: [], output: ["text"] } },
        "not-a-list": { limit: { context: 1000 }, modalities: { input: "text" } },
        "disagrees": { limit: { context: 1000 }, modalities: { input: ["text", "image"] } },
        "audio-video": { limit: { context: 1000 }, modalities: { input: ["video", "audio", "TEXT"] } },
      },
    },
    beta: {
      models: {
        "disagrees": { limit: { context: 1000 }, modalities: { input: ["text"] } },
      },
    },
    gamma: {
      models: {
        "disagrees": { limit: { context: 1000 }, modalities: { input: ["text"] } },
      },
    },
  };
  const home = makeHome();
  const deps = { fetch: (async () => jsonResponse(catalog)) as typeof fetch, now: () => 1_000_000, log: silentLog };

  assert.deepEqual(
    await lookupModel(home, "sees-images", deps),
    { found: true, contextWindow: 1000, inputs: ["text", "image", "file"] },
    "a document is what the page calls a file, and the kinds keep the page's order",
  );
  assert.deepEqual(
    await lookupModel(home, "odd-kinds", deps),
    { found: true, contextWindow: 1000, inputs: ["text"] },
    "a kind the page cannot show is dropped, and so is an entry that is not a word",
  );
  assert.deepEqual(await lookupModel(home, "says-nothing", deps), { found: true, contextWindow: 1000 });
  assert.deepEqual(await lookupModel(home, "says-empty", deps), { found: true, contextWindow: 1000 });
  assert.deepEqual(await lookupModel(home, "not-a-list", deps), { found: true, contextWindow: 1000 });
  assert.deepEqual(
    await lookupModel(home, "disagrees", deps),
    { found: true, contextWindow: 1000, inputs: ["text"] },
    "the kinds most entries state win",
  );
  assert.deepEqual(
    await lookupModel(home, "audio-video", deps),
    { found: true, contextWindow: 1000, inputs: ["text", "audio", "video"] },
    "the catalog's word is matched whatever its case, and the order is the page's",
  );

  // The kinds survive the cache file, not only the index built from the download.
  const coldHome = makeHome();
  fs.mkdirSync(path.join(coldHome, "cache"), { recursive: true });
  fs.writeFileSync(path.join(coldHome, "cache", "models-dev.json"), fs.readFileSync(cacheFile(home)));
  const offline = (async () => { throw new Error("offline"); }) as typeof fetch;
  assert.deepEqual(
    await lookupModel(coldHome, "sees-images", { fetch: offline, now: () => 1_000_000, log: silentLog }),
    { found: true, contextWindow: 1000, inputs: ["text", "image", "file"] },
    "a cold start reads the kinds back from the cache",
  );
});

test("lookupModel: a copy an older build wrote is downloaded again", async () => {
  const old = (home: string) => {
    fs.mkdirSync(path.join(home, "cache"), { recursive: true });
    fs.writeFileSync(
      path.join(home, "cache", "models-dev.json"),
      JSON.stringify({
        fetchedAt: 1_000_000,
        models: { "old-model": [{ provider: "alpha", contextWindow: 4096, maxOutput: 512 }] },
      }),
    );
  };

  // A copy that names no version is older than this build, however young it is.
  const home = makeHome();
  old(home);
  const source = catalogFetch();
  const answer = await lookupModel(home, "shared-model", { fetch: source.fetch, now: () => 1_000_000, log: silentLog });
  assert.equal(source.calls(), 1, "the copy is downloaded again");
  assert.deepEqual(answer, { found: true, contextWindow: 3000, maxOutput: 300 }, "the fresh copy answers");

  // When that download fails, the old copy still answers what it knows.
  const offlineHome = makeHome();
  old(offlineHome);
  const offline = (async () => { throw new Error("offline"); }) as typeof fetch;
  assert.deepEqual(
    await lookupModel(offlineHome, "old-model", { fetch: offline, now: () => 1_000_000, log: silentLog }),
    { found: true, contextWindow: 4096, maxOutput: 512 },
    "the previous copy answers after the download fails",
  );
});

test("lookupModel: levels come from effort options and reasoning:false means none", async () => {
  const home = makeHome();
  const source = catalogFetch();
  const deps = { fetch: source.fetch, now: () => 1_000_000 };

  assert.deepEqual(
    await lookupModel(home, "effort-model", deps),
    { found: true, contextWindow: 1000, efforts: ["low", "high", "max"] },
    "none is dropped, names are lower-cased, duplicates are kept once",
  );
  assert.deepEqual(
    await lookupModel(home, "no-reasoning", deps),
    { found: true, contextWindow: 1000, efforts: [] },
    "reasoning:false wins over any listed levels",
  );
  assert.deepEqual(
    await lookupModel(home, "toggle-only", deps),
    { found: true, contextWindow: 1000 },
    "a thinking switch cannot be expressed as levels, so it stays absent",
  );
  assert.deepEqual(
    await lookupModel(home, "budget-only", deps),
    { found: true, contextWindow: 1000 },
    "a token budget cannot be expressed as levels, so it stays absent",
  );
  assert.deepEqual(
    await lookupModel(home, "effort-nothing", deps),
    { found: true, contextWindow: 1000 },
    "values that are neither none nor a level say nothing",
  );
  assert.deepEqual(
    await lookupModel(home, "all-none", deps),
    { found: true, contextWindow: 1000, efforts: [] },
    "an effort list whose every entry is none is a real empty answer",
  );
  assert.deepEqual(
    await lookupModel(home, "empty-efforts", deps),
    { found: true, contextWindow: 1000 },
    "an effort list with no values at all says nothing",
  );
  assert.deepEqual(
    await lookupModel(home, "nonstring-efforts", deps),
    { found: true, contextWindow: 1000 },
    "an effort list with no string values says nothing",
  );
  assert.deepEqual(
    await lookupModel(home, "none-and-number", deps),
    { found: true, contextWindow: 1000 },
    "a list is an empty answer only when every entry is none",
  );
});

test("lookupModel: a cache written before levels were indexed still loads", async () => {
  const home = makeHome();
  fs.mkdirSync(path.join(home, "cache"), { recursive: true });
  fs.writeFileSync(
    path.join(home, "cache", "models-dev.json"),
    JSON.stringify({
      fetchedAt: 1_000_000,
      models: { "old-model": [{ provider: "alpha", contextWindow: 4096, maxOutput: 512 }] },
    }),
  );
  const offline = (async () => { throw new Error("offline"); }) as typeof fetch;
  assert.deepEqual(
    await lookupModel(home, "old-model", { fetch: offline, now: () => 1_000_000, log: silentLog }),
    { found: true, contextWindow: 4096, maxOutput: 512 },
    "an entry with no efforts keeps answering without one",
  );

  // A new cache keeps the levels across a cold start.
  const warm = makeHome();
  const source = catalogFetch();
  const deps = { fetch: source.fetch, now: () => 1_000_000, log: silentLog };
  await lookupModel(warm, "effort-model", deps);
  const coldHome = makeHome();
  fs.mkdirSync(path.join(coldHome, "cache"), { recursive: true });
  fs.writeFileSync(path.join(coldHome, "cache", "models-dev.json"), fs.readFileSync(cacheFile(warm)));
  assert.deepEqual(
    await lookupModel(coldHome, "effort-model", { fetch: offline, now: () => 1_000_000, log: silentLog }),
    { found: true, contextWindow: 1000, efforts: ["low", "high", "max"] },
    "the parsed levels survive the cache",
  );
});

test("lookupModel: only positive integers are answered", async () => {
  const home = makeHome();
  const source = catalogFetch();
  const deps = { fetch: source.fetch, now: () => 1_000_000 };

  assert.deepEqual(
    await lookupModel(home, "no-limit", deps),
    { found: true },
    "a listed model without a limit is found, with no invented numbers",
  );
  assert.deepEqual(
    await lookupModel(home, "zero-output", deps),
    { found: true, contextWindow: 1234 },
    "a zero output limit is omitted",
  );
  assert.deepEqual(
    await lookupModel(home, "float-model", deps),
    { found: true },
    "fractional limits are omitted",
  );
});

test("lookupModel: an output limit the profile store would refuse is not answered", async () => {
  const home = makeHome();
  const source = catalogFetch();
  assert.deepEqual(
    await lookupModel(home, "huge-output", { fetch: source.fetch, now: () => 1_000_000 }),
    { found: true, contextWindow: 1000 },
    "a fresh download drops an out-of-range output limit",
  );

  const cached = makeHome();
  fs.mkdirSync(path.join(cached, "cache"), { recursive: true });
  fs.writeFileSync(
    path.join(cached, "cache", "models-dev.json"),
    JSON.stringify({
      fetchedAt: 1_000_000,
      models: { "cached-huge": [{ provider: "alpha", contextWindow: 4096, maxOutput: 3_000_000 }] },
    }),
  );
  const offline = (async () => { throw new Error("offline"); }) as typeof fetch;
  assert.deepEqual(
    await lookupModel(cached, "cached-huge", { fetch: offline, now: () => 1_000_000, log: silentLog }),
    { found: true, contextWindow: 4096 },
    "a cache file's out-of-range output limit is dropped on read",
  );
});

test("lookupModel: the first download is cached and reused for 24 hours", async () => {
  const home = makeHome();
  let clock = 1_000_000;
  const source = catalogFetch();
  const deps = { fetch: source.fetch, now: () => clock };

  await lookupModel(home, "shared-model", deps);
  assert.equal(source.calls(), 1);
  const cacheDir = path.join(home, "cache");
  const files = fs.readdirSync(cacheDir).filter((name) => name.endsWith(".json"));
  assert.equal(files.length, 1, "one cache file under <home>/cache");
  const stored = JSON.parse(fs.readFileSync(path.join(cacheDir, files[0]), "utf8")) as { fetchedAt: number };
  assert.equal(stored.fetchedAt, clock, "the cache records when it was fetched");

  clock += DAY - 1000;
  assert.deepEqual(
    await lookupModel(home, "alpha-only", deps),
    { found: true, contextWindow: 2000 },
    "the cached catalog answers a different id",
  );
  assert.equal(source.calls(), 1, "within 24 hours there is no second download");
});

test("lookupModel: a copy older than 24 hours is downloaded again", async () => {
  const home = makeHome();
  let clock = 1_000_000;
  const source = catalogFetch();
  const deps = { fetch: source.fetch, now: () => clock };

  assert.deepEqual(
    await lookupModel(home, "shared-model", deps),
    { found: true, contextWindow: 3000, maxOutput: 300 },
  );

  source.setBody({
    alpha: { models: { "shared-model": { limit: { context: 7000, output: 700 } } } },
  });
  clock += DAY;
  assert.deepEqual(
    await lookupModel(home, "shared-model", deps),
    { found: true, contextWindow: 7000, maxOutput: 700 },
    "the refreshed catalog is what the lookup answers",
  );
  assert.equal(source.calls(), 2, "exactly 24 hours old is refreshed");
});

test("lookupModel: a failed refresh keeps the old cache", async () => {
  const home = makeHome();
  let clock = 1_000_000;
  let fail = false;
  let calls = 0;
  const fetcher = (async () => {
    calls += 1;
    if (fail) throw new Error("offline");
    return jsonResponse(CATALOG);
  }) as typeof fetch;
  const deps = { fetch: fetcher, now: () => clock, log: silentLog };

  await lookupModel(home, "shared-model", deps);
  fail = true;
  clock += DAY + 1;
  assert.deepEqual(
    await lookupModel(home, "shared-model", deps),
    { found: true, contextWindow: 3000, maxOutput: 300 },
    "the previous copy answers after the download fails",
  );
  assert.equal(calls, 2, "the refresh was attempted");
});

test("lookupModel: with no cache, every download failure answers found: false", async () => {
  const cases: Array<{ name: string; fetch: typeof fetch }> = [
    { name: "offline", fetch: (async () => { throw new Error("offline"); }) as typeof fetch },
    { name: "HTTP 500", fetch: (async () => jsonResponse({}, 500)) as typeof fetch },
    { name: "invalid JSON", fetch: (async () => new Response("not json")) as typeof fetch },
    { name: "oversized body", fetch: (async () => oversizedResponse()) as typeof fetch },
  ];

  for (const item of cases) {
    const home = makeHome();
    const answer = await lookupModel(home, "shared-model", { fetch: item.fetch, now: () => 1_000_000, log: silentLog });
    assert.deepEqual(answer, { found: false }, item.name);
  }
});

test("lookupModel: a malformed catalog is a failed download, not a crash", async () => {
  const home = makeHome();
  const fetcher = (async () => jsonResponse([{ id: "shared-model" }])) as typeof fetch;
  assert.deepEqual(
    await lookupModel(home, "shared-model", { fetch: fetcher, now: () => 1_000_000, log: silentLog }),
    { found: false },
  );

  const empty = (async () => jsonResponse({})) as typeof fetch;
  assert.deepEqual(
    await lookupModel(makeHome(), "shared-model", { fetch: empty, now: () => 1_000_000, log: silentLog }),
    { found: false },
    "an empty catalog is not written as a usable cache",
  );
});

test("lookupModel: a redirect is a failed download", async () => {
  const home = makeHome();
  let seen: RequestInit | undefined;
  const redirecting = (async (_input: string | URL | Request, init?: RequestInit) => {
    seen = init;
    return new Response("", { status: 302 });
  }) as typeof fetch;
  assert.deepEqual(
    await lookupModel(home, "shared-model", { fetch: redirecting, now: () => 1_000_000, log: silentLog }),
    { found: false },
  );
  assert.equal(seen?.redirect, "error", "the request refuses redirects instead of following them");

  // A redirect after the copy expired leaves the old copy in use.
  const cachedHome = makeHome();
  let clock = 2_000_000;
  const source = catalogFetch();
  await lookupModel(cachedHome, "shared-model", { fetch: source.fetch, now: () => clock, log: silentLog });
  const redirected = (async () => new Response("", { status: 303 })) as typeof fetch;
  clock += DAY;
  assert.deepEqual(
    await lookupModel(cachedHome, "shared-model", { fetch: redirected, now: () => clock, log: silentLog }),
    { found: true, contextWindow: 3000, maxOutput: 300 },
    "a 3xx never replaces the previous catalog",
  );
});

test("lookupModel: prototype-like model ids are ordinary ids", async () => {
  const catalog = {
    alpha: {
      models: {
        constructor: { limit: { context: 111, output: 11 } },
        toString: { limit: { context: 222, output: 22 } },
        ["__proto__"]: { limit: { context: 333, output: 33 } },
        hasOwnProperty: { limit: { context: 444, output: 44 } },
        ordinary: { limit: { context: 555, output: 55 } },
      },
    },
  };
  const home = makeHome();
  const source = (async () => jsonResponse(catalog)) as typeof fetch;
  const deps = { fetch: source, now: () => 1_000_000, log: silentLog };
  const expected: Array<[string, { found: boolean; contextWindow?: number; maxOutput?: number }]> = [
    ["constructor", { found: true, contextWindow: 111, maxOutput: 11 }],
    ["toString", { found: true, contextWindow: 222, maxOutput: 22 }],
    ["__proto__", { found: true, contextWindow: 333, maxOutput: 33 }],
    ["hasOwnProperty", { found: true, contextWindow: 444, maxOutput: 44 }],
    ["ordinary", { found: true, contextWindow: 555, maxOutput: 55 }],
  ];
  for (const [id, answer] of expected) {
    assert.deepEqual(await lookupModel(home, id, deps), answer, `${id} is a normal key`);
  }

  // The same ids must survive the cache file's parse, not only the first index build.
  const stored = fs.readFileSync(cacheFile(home));
  const coldHome = makeHome();
  fs.mkdirSync(path.join(coldHome, "cache"), { recursive: true });
  fs.writeFileSync(path.join(coldHome, "cache", "models-dev.json"), stored);
  const offline = (async () => { throw new Error("offline"); }) as typeof fetch;
  for (const [id, answer] of expected) {
    assert.deepEqual(
      await lookupModel(coldHome, id, { fetch: offline, now: () => 1_000_000, log: silentLog }),
      answer,
      `${id} survives a cold start`,
    );
  }
});

test("lookupModel: a failed download is not retried for 60 seconds", async () => {
  const home = makeHome();
  let clock = 1_000_000;
  let calls = 0;
  const failing = (async () => {
    calls += 1;
    throw new Error("offline");
  }) as typeof fetch;
  const deps = { fetch: failing, now: () => clock, log: silentLog };

  assert.deepEqual(await lookupModel(home, "shared-model", deps), { found: false });
  assert.equal(calls, 1);
  clock += 59_999;
  assert.deepEqual(await lookupModel(home, "shared-model", deps), { found: false });
  assert.equal(calls, 1, "no request is made during the cooldown");
  clock += 1;
  assert.deepEqual(await lookupModel(home, "shared-model", deps), { found: false });
  assert.equal(calls, 2, "exactly 60 seconds later it tries again");

  // With a previous copy, the cooldown answers from that copy without a request.
  const cachedHome = makeHome();
  let cachedClock = 2_000_000;
  let cachedCalls = 0;
  let fail = false;
  const source = (async () => {
    cachedCalls += 1;
    if (fail) throw new Error("offline");
    return jsonResponse(CATALOG);
  }) as typeof fetch;
  const cachedDeps = { fetch: source, now: () => cachedClock, log: silentLog };
  await lookupModel(cachedHome, "shared-model", cachedDeps);
  fail = true;
  cachedClock += DAY + 1;
  assert.deepEqual(
    await lookupModel(cachedHome, "shared-model", cachedDeps),
    { found: true, contextWindow: 3000, maxOutput: 300 },
  );
  assert.equal(cachedCalls, 2);
  cachedClock += 30_000;
  assert.deepEqual(
    await lookupModel(cachedHome, "alpha-only", cachedDeps),
    { found: true, contextWindow: 2000 },
    "a different id still answers from the old copy",
  );
  assert.equal(cachedCalls, 2, "the cooldown makes no request while the old copy answers");
});

test("lookupModel: an over-long model id is refused before any IO", async () => {
  const home = makeHome();
  let calls = 0;
  const source = (async () => {
    calls += 1;
    return jsonResponse(CATALOG);
  }) as typeof fetch;
  const tooLong = "x".repeat(201);

  assert.deepEqual(
    await lookupModel(home, `  ${tooLong}  `, { fetch: source, now: () => 1_000_000, log: silentLog }),
    { found: false },
    "the trimmed id is what the limit applies to",
  );
  assert.equal(calls, 0, "no download");
  assert.equal(fs.existsSync(path.join(home, "cache")), false, "and no cache read or write");

  const id200 = "y".repeat(200);
  const catalog = { alpha: { models: { [id200]: { limit: { context: 5, output: 6 } } } } };
  const exactly = (async () => jsonResponse(catalog)) as typeof fetch;
  assert.deepEqual(
    await lookupModel(home, id200, { fetch: exactly, now: () => 1_000_000, log: silentLog }),
    { found: true, contextWindow: 5, maxOutput: 6 },
    "200 characters is still a normal id",
  );
});

test("lookupModel: a parsed copy stays in memory", async () => {
  const home = makeHome();
  let calls = 0;
  const source = (async () => {
    calls += 1;
    return jsonResponse(CATALOG);
  }) as typeof fetch;
  const deps = { fetch: source, now: () => 1_000_000, log: silentLog };

  assert.deepEqual(
    await lookupModel(home, "shared-model", deps),
    { found: true, contextWindow: 3000, maxOutput: 300 },
  );
  const file = cacheFile(home);
  const stored = fs.readFileSync(file);
  fs.rmSync(file);
  assert.deepEqual(
    await lookupModel(home, "alpha-only", deps),
    { found: true, contextWindow: 2000 },
    "the parsed copy answers even after the file is gone",
  );
  assert.equal(calls, 1, "the file is not read back for every query");

  // A process that has never parsed this path still starts from the cache file.
  const coldHome = makeHome();
  fs.mkdirSync(path.join(coldHome, "cache"), { recursive: true });
  fs.writeFileSync(path.join(coldHome, "cache", "models-dev.json"), stored);
  let offlineCalls = 0;
  const offline = (async () => {
    offlineCalls += 1;
    throw new Error("offline");
  }) as typeof fetch;
  assert.deepEqual(
    await lookupModel(coldHome, "tie-model", { fetch: offline, now: () => 1_000_000, log: silentLog }),
    { found: true, contextWindow: 5000, maxOutput: 500 },
  );
  assert.equal(offlineCalls, 0, "a cold start reads the file instead of downloading");
});

test("lookupModel: invalid JSON is logged by size, never with the response body", async () => {
  const lines: string[] = [];
  const html = (async () => new Response("<html>INTERNAL-MARKER</html>", { status: 200 })) as typeof fetch;
  assert.deepEqual(
    await lookupModel(makeHome(), "shared-model", {
      fetch: html,
      now: () => 1_000_000,
      log: (line) => { lines.push(line); },
    }),
    { found: false },
  );
  assert.equal(lines.length, 1);
  assert.match(lines[0], /invalid JSON/);
  assert.match(lines[0], /\d+ bytes/);
  assert.ok(!lines[0].includes("INTERNAL-MARKER"), "the response body must not be logged");
  assert.ok(!lines[0].includes("<html"), "not even an excerpt of it");
});

test("lookupModel: a failed download logs one line and never throws", async () => {
  const lines: string[] = [];
  const failing = (async () => {
    throw new Error("offline\nsecond line");
  }) as typeof fetch;
  const answer = await lookupModel(makeHome(), "shared-model", {
    fetch: failing,
    now: () => 1_000_000,
    log: (line) => { lines.push(line); },
  });
  assert.deepEqual(answer, { found: false });
  assert.equal(lines.length, 1, "one line per failed download");
  assert.match(lines[0], /^nexon: model catalog: /);
  assert.match(lines[0], /offline second line/, "the reason is on that line");
  assert.doesNotMatch(lines[0], /\n/, "the reason cannot break the log line");

  const throwingLogger = (async () => { throw new Error("offline"); }) as typeof fetch;
  assert.deepEqual(
    await lookupModel(makeHome(), "shared-model", {
      fetch: throwingLogger,
      now: () => 1_000_000,
      log: () => { throw new Error("logger failed"); },
    }),
    { found: false },
    "a logger that throws does not escape the lookup",
  );
});
