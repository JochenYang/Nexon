import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  PLUGIN_LIMITS,
  PluginError,
  checkPluginUpdates,
  installPlugin,
  listPlugins,
  pluginContributions,
  pluginsPath,
  previewPlugin,
  readPluginManifest,
  removePlugin,
  setPluginEnabled,
  updatePlugin,
  type PluginOptions,
} from "../src/plugins.js";
import { readCommunityManifest } from "../src/plugin-upstream.js";
import { unpackArchive } from "../src/unpack.js";
import { readHookSpecs } from "../src/hooks.js";
import { listSkills } from "../src/skills.js";
import { listSubagents } from "../src/subagents.js";

/** The community plugin layout, in one place so the test sources use one spelling. */
const COMMUNITY_MANIFEST = ".claude-plugin/plugin.json";
/** The root variable the community layout uses; this host deliberately does not set it. */
const COMMUNITY_ROOT_VARIABLE = "${CLAUDE_PLUGIN_ROOT}";
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

function fixture(name: string): Buffer {
  return fs.readFileSync(path.join(FIXTURES, name));
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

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

interface Sandbox {
  root: string;
  home: string;
  cwd: string;
}

function sandbox(): Sandbox {
  const root = tmpDir("plugin-upstream");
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

function writeNativePlugin(dir: string, manifest: unknown, files: Record<string, string> = {}): void {
  writeJson(path.join(dir, "plugin.json"), manifest);
  for (const [rel, text] of Object.entries(files)) {
    writeText(path.join(dir, ...rel.split("/")), text);
  }
}

function writeCommunityPlugin(dir: string, manifest: unknown, files: Record<string, string> = {}): void {
  writeJson(path.join(dir, ...COMMUNITY_MANIFEST.split("/")), manifest);
  for (const [rel, text] of Object.entries(files)) {
    writeText(path.join(dir, ...rel.split("/")), text);
  }
}

function names(dir: string): string[] {
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

function stateOf(home: string): Record<string, Record<string, unknown>> {
  return JSON.parse(fs.readFileSync(pluginsPath(home), "utf8")) as Record<string, Record<string, unknown>>;
}

function cloneFrom(template: string): PluginOptions["clone"] {
  return async (_url, dir) => {
    fs.cpSync(template, dir, { recursive: true });
  };
}

async function rejectsWith(
  run: Promise<unknown>,
  status: number,
  includes: string,
): Promise<PluginError> {
  let caught: PluginError | null = null;
  try {
    await run;
  } catch (err) {
    assert.ok(err instanceof PluginError, `expected PluginError, got ${String(err)}`);
    caught = err;
  }
  assert.ok(caught !== null, `expected a PluginError(${status})`);
  assert.equal(caught.status, status);
  assert.ok(
    caught.message.includes(includes),
    `expected message to include ${JSON.stringify(includes)}, got: ${caught.message}`,
  );
  return caught;
}

test("upstream: a subdirectory source reads the plugin folder and keeps .git out", async () => {
  const { home } = sandbox();
  const cloneDirs: string[] = [];
  const preview = await previewPlugin("https://example.test/repo.git", {
    home,
    subdirectory: "plugins/x",
    clone: async (_url, dir, options) => {
      cloneDirs.push(dir);
      assert.equal(options.checkout, true);
      assert.equal(options.subdirectory, "plugins/x");
      writeNativePlugin(path.join(dir, "plugins", "x"), { name: "sub", version: "1.0.0", commands: ["commands"] }, {
        "commands/one.md": "# one\n",
        ".git/config": "[core]\n",
      });
      // A sibling folder in the repository is not part of this plugin.
      writeText(path.join(dir, "plugins", "y", "plugin.json"), "{\"name\":\"other\"}");
    },
  });

  assert.equal(preview.manifest.name, "sub");
  assert.deepEqual(preview.files, ["commands/one.md", "plugin.json"]);
  assert.equal(cloneDirs.length, 1);
  assert.equal(fs.existsSync(cloneDirs[0]), false, "the temporary clone is removed after the preview");
});

test("upstream: an escaping or absolute subdirectory is refused before any clone", async () => {
  const { home } = sandbox();
  for (const subdirectory of ["../x", "/absolute/x", "plugins/../../outside", "C:\\absolute\\x"]) {
    let calls = 0;
    const clone = async (): Promise<void> => {
      calls += 1;
    };
    await rejectsWith(
      previewPlugin("https://example.test/repo.git", { home, subdirectory, clone }),
      400,
      "subdirectory",
    );
    await rejectsWith(
      installPlugin("https://example.test/repo.git", { home, subdirectory, clone }),
      400,
      "subdirectory",
    );
    assert.equal(calls, 0, `${subdirectory}: the invalid subdirectory must not be cloned`);
  }
});

test("upstream: a subdirectory with a local folder is refused rather than ignored", async () => {
  const { home, root } = sandbox();
  const source = path.join(root, "source");
  writeNativePlugin(source, { name: "local", version: "1.0.0" });
  // Ignoring the subdirectory would quietly install the folder's own plugin under another name.
  await rejectsWith(previewPlugin(source, { home, subdirectory: "plugins/x" }), 400, "git source only");
  await rejectsWith(installPlugin(source, { home, subdirectory: "plugins/x" }), 400, "git source only");
  assert.equal(fs.existsSync(path.join(home, "plugins", "local")), false);
});

test("upstream: the community layout translates to capabilities and writes a manifest on install", async () => {
  const { root, home } = sandbox();
  const template = path.join(root, "template");
  writeCommunityPlugin(template, {
    name: "community",
    version: "2.1.0",
    description: "A translated plugin",
    author: { name: "someone" },
    license: "MIT",
    strict: true,
  }, {
    "commands/one.md": "# one\n",
    "agents/scout.md": "---\nname: scout\n---\n",
  });

  const clone = cloneFrom(template);
  const preview = await previewPlugin("https://example.test/repo.git", { home, clone });
  assert.deepEqual([...(preview.manifest.capabilities ?? [])].sort(), ["agents", "commands"]);
  // The upstream manifest is translated and not carried into the installed folder; a Nexon README
  // is generated in its place and the consumed paths are left out of the final file list.
  assert.equal(preview.files.includes(COMMUNITY_MANIFEST), false);
  assert.equal(preview.files.includes("README.md"), true);
  assert.deepEqual(preview.files, ["README.md", "agents/scout.md", "commands/one.md", "plugin.json"]);
  assert.equal(preview.digest, (await previewPlugin(template, { home })).digest, "the digest covers the final files only");

  const installed = await installPlugin("https://example.test/repo.git", {
    home,
    clone,
    revision: () => ({ ref: "abc1234", tree: "tree-abc" }),
  });
  assert.deepEqual(installed, { name: "community", upstream: { ref: "abc1234", tree: "tree-abc", path: "" } });

  const target = path.join(home, "plugins", "community");
  const written = JSON.parse(fs.readFileSync(path.join(target, "plugin.json"), "utf8"));
  assert.deepEqual([...written.capabilities].sort(), ["agents", "commands"]);
  assert.equal(written.name, "community");

  const state = stateOf(home);
  assert.equal(state.community.enabled, false);
  assert.deepEqual(state.community.upstream, { ref: "abc1234", tree: "tree-abc", path: "" });
});

test("upstream: the community layout refuses parts this host cannot honour, for preview and install", async () => {
  const cases: Array<{ label: string; keyword: string; setup: (dir: string) => void }> = [
    {
      label: "an lspServers manifest field",
      keyword: "language servers",
      setup: (dir) => writeCommunityPlugin(dir, { name: "rejected", version: "1.0.0", lspServers: {} }),
    },
    {
      label: "a userConfig manifest field",
      keyword: "userConfig",
      setup: (dir) => writeCommunityPlugin(dir, { name: "rejected", version: "1.0.0", userConfig: {} }),
    },
    {
      label: "an outputStyles manifest field",
      keyword: "outputStyles",
      setup: (dir) => writeCommunityPlugin(dir, { name: "rejected", version: "1.0.0", outputStyles: {} }),
    },
    {
      label: "a settings manifest field",
      keyword: "settings",
      setup: (dir) => writeCommunityPlugin(dir, { name: "rejected", version: "1.0.0", settings: {} }),
    },
    {
      label: "a permissions manifest field",
      keyword: "permissions",
      setup: (dir) => writeCommunityPlugin(dir, { name: "rejected", version: "1.0.0", permissions: {} }),
    },
    {
      label: "a file using the root variable",
      keyword: COMMUNITY_ROOT_VARIABLE,
      setup: (dir) => {
        writeCommunityPlugin(dir, { name: "rejected", version: "1.0.0" });
        writeText(path.join(dir, "scripts", "run.sh"), `#!/bin/sh\n${COMMUNITY_ROOT_VARIABLE}/run\n`);
      },
    },
  ];

  for (const { label, keyword, setup } of cases) {
    const { root, home } = sandbox();
    const template = path.join(root, "template");
    setup(template);
    const clone = cloneFrom(template);
    await rejectsWith(
      previewPlugin("https://example.test/repo.git", { home, clone }),
      400,
      keyword,
    );
    await rejectsWith(
      installPlugin("https://example.test/repo.git", { home, clone }),
      400,
      keyword,
    );
    assert.deepEqual(names(path.join(home, "plugins")), [], `${label}: nothing was installed`);
    assert.equal(fs.existsSync(pluginsPath(home)), false, `${label}: no state was written`);
  }
});

test("upstream: the root-variable refusal names the first offending file", async () => {
  const { root, home } = sandbox();
  const template = path.join(root, "template");
  writeCommunityPlugin(template, { name: "rejected", version: "1.0.0" });
  writeText(path.join(template, "a", "one.sh"), `x=${COMMUNITY_ROOT_VARIABLE}/one\n`);
  writeText(path.join(template, "b", "two.sh"), `x=${COMMUNITY_ROOT_VARIABLE}/two\n`);

  const error = await rejectsWith(
    previewPlugin("https://example.test/repo.git", { home, clone: cloneFrom(template) }),
    400,
    "a/one.sh",
  );
  assert.ok(error.message.includes(COMMUNITY_ROOT_VARIABLE), error.message);
});

test("upstream: a missing version becomes 0.0.0 and a long description is cut to 500", async () => {
  const { root, home } = sandbox();
  const template = path.join(root, "template");
  writeCommunityPlugin(template, { name: "minimal", description: "x".repeat(600) });

  const preview = await previewPlugin("https://example.test/repo.git", {
    home,
    clone: cloneFrom(template),
  });
  assert.equal(preview.manifest.version, "0.0.0");
  assert.equal(preview.manifest.description?.length, 500);
});

test("upstream: an update check compares the plugin's own folder, not the repository HEAD", async () => {
  const { home } = sandbox();
  const install = (subdirectory: string, tree: string) =>
    installPlugin("https://example.test/repo.git", {
      home,
      subdirectory,
      clone: async (_url, dir) => {
        writeNativePlugin(
          path.join(dir, ...subdirectory.split("/")),
          { name: subdirectory.split("/").pop(), version: "1.0.0" },
          { "one.txt": "1" },
        );
      },
      revision: () => ({ ref: "same-commit", tree }),
    });

  await install("plugins/a", "tree-a");
  await install("plugins/b", "tree-b");

  // A sibling folder changing does not change a plugin's tree: the injected revision returns the
  // same tree for a, which is what a real `HEAD:plugins/a` would report.
  const current = await checkPluginUpdates({
    home,
    clone: async () => {},
    revision: (_dir, subdirectory) => ({
      ref: "a-newer-commit",
      tree: subdirectory === "plugins/a" ? "tree-a" : "tree-b",
    }),
  });
  assert.deepEqual(
    current.plugins.sort((x, y) => x.name.localeCompare(y.name)),
    [
      { name: "a", state: "current" },
      { name: "b", state: "current" },
    ],
  );
  assert.deepEqual(current.unreachable, []);
  assert.equal(typeof current.checkedAt, "number");

  const changed = await checkPluginUpdates({
    home,
    clone: async () => {},
    revision: (_dir, subdirectory) => ({
      ref: "a-newer-commit",
      tree: subdirectory === "plugins/a" ? "tree-a" : "tree-b-new",
    }),
  });
  assert.deepEqual(
    changed.plugins.sort((x, y) => x.name.localeCompare(y.name)),
    [
      { name: "a", state: "current" },
      { name: "b", state: "available" },
    ],
  );

  const state = stateOf(home);
  assert.equal(state.a.update?.state, "current");
  assert.equal(state.b.update?.state, "available");
  assert.equal(typeof state.a.update?.checkedAt, "number");
});

test("upstream: an unreachable source is reported and leaves the recorded update alone", async () => {
  const { home } = sandbox();
  await installPlugin("https://example.test/repo.git", {
    home,
    subdirectory: "plugins/a",
    clone: async (_url, dir) => {
      writeNativePlugin(path.join(dir, "plugins", "a"), { name: "a", version: "1.0.0" });
    },
    revision: () => ({ ref: "r1", tree: "t1" }),
  });
  // Record a result first, so this test can see that a failed source leaves it untouched.
  await checkPluginUpdates({
    home,
    clone: async () => {},
    revision: () => ({ ref: "r1", tree: "t1" }),
  });
  const before = stateOf(home).a.update;
  assert.equal(before?.state, "current");

  const check = await checkPluginUpdates({
    home,
    clone: async () => {
      throw new Error("offline");
    },
    revision: () => ({ ref: "r2", tree: "t2" }),
  });
  assert.deepEqual(check.unreachable, ["https://example.test/repo.git"]);
  assert.deepEqual(check.plugins, []);
  assert.deepEqual(stateOf(home).a.update, before);
});

test("upstream: a folder gone upstream keeps its own result and does not hide its neighbours", async () => {
  const { home } = sandbox();
  const install = (name: string, tree: string) =>
    installPlugin("https://example.test/repo.git", {
      home,
      subdirectory: `plugins/${name}`,
      clone: async (_url, dir) => {
        writeNativePlugin(path.join(dir, "plugins", name), { name, version: "1.0.0" });
      },
      revision: () => ({ ref: "r1", tree }),
    });
  await install("a", "tree-a");
  await install("b", "tree-b");
  // Both changed upstream, and both are recorded so.
  await checkPluginUpdates({ home, clone: async () => {}, revision: () => ({ ref: "r2", tree: "changed" }) });
  assert.equal(stateOf(home).a.update?.state, "available");
  assert.equal(stateOf(home).b.update?.state, "available");

  // Then upstream removes a's folder: its revision reads as null, while b's folder is back to
  // what was installed. b is still compared; a keeps the result it had.
  const check = await checkPluginUpdates({
    home,
    clone: async () => {},
    revision: (_dir, subdirectory) => (subdirectory === "plugins/a" ? null : { ref: "r3", tree: "tree-b" }),
  });
  assert.deepEqual(check.plugins, [{ name: "b", state: "current" }]);
  assert.deepEqual(check.unreachable, [], "one folder missing is not a repository that cannot be reached");
  const state = stateOf(home);
  assert.equal(state.b.update?.state, "current");
  assert.equal(state.a.update?.state, "available", "a keeps the last result it had");

  // A repository none of whose folders could be read is the one that is reported.
  const none = await checkPluginUpdates({ home, clone: async () => {}, revision: () => null });
  assert.deepEqual(none.plugins, []);
  assert.deepEqual(none.unreachable, ["https://example.test/repo.git"]);
});

test("upstream: switching a plugin on or off keeps its origin and its last comparison", async () => {
  const { home } = sandbox();
  await installPlugin("https://example.test/repo.git", {
    home,
    subdirectory: "plugins/a",
    clone: async (_url, dir) => {
      writeNativePlugin(path.join(dir, "plugins", "a"), { name: "a", version: "1.0.0" });
    },
    revision: () => ({ ref: "r1", tree: "t1" }),
  });
  await checkPluginUpdates({ home, clone: async () => {}, revision: () => ({ ref: "r1", tree: "t1" }) });
  const before = stateOf(home).a;

  // Only the flag is the switch's to change; the rest of the entry is what install and the check wrote.
  setPluginEnabled("a", true, { home });
  assert.deepEqual(stateOf(home).a, { ...before, enabled: true });
  setPluginEnabled("a", false, { home });
  assert.deepEqual(stateOf(home).a, before);

  // Were the origin lost here, the next check would have nothing to compare and would say so by silence.
  const check = await checkPluginUpdates({ home, clone: async () => {}, revision: () => ({ ref: "r2", tree: "t2" }) });
  assert.deepEqual(check.plugins, [{ name: "a", state: "available" }]);
});

test("upstream: update swaps files, keeps the enable flag and refreshes upstream", async () => {
  const { root, home } = sandbox();
  const versionOne = path.join(root, "v1");
  const versionTwo = path.join(root, "v2");
  writeNativePlugin(versionOne, { name: "moving", version: "1.0.0" }, { "one.txt": "1" });
  writeNativePlugin(versionTwo, { name: "moving", version: "2.0.0" }, { "two.txt": "2" });

  await installPlugin("https://example.test/repo.git", {
    home,
    clone: cloneFrom(versionOne),
    revision: () => ({ ref: "r1", tree: "t1" }),
  });
  setPluginEnabled("moving", true, { home });

  await updatePlugin("moving", "https://example.test/repo.git", {
    home,
    clone: cloneFrom(versionTwo),
    revision: () => ({ ref: "r2", tree: "t2" }),
  });

  const target = path.join(home, "plugins", "moving");
  assert.equal(fs.existsSync(path.join(target, "one.txt")), false);
  assert.equal(fs.readFileSync(path.join(target, "two.txt"), "utf8"), "2");
  assert.equal(listPlugins({ home })[0].enabled, true);
  const moved = stateOf(home).moving;
  assert.deepEqual({ ...moved, update: undefined }, {
    enabled: true,
    source: "https://example.test/repo.git",
    upstream: { ref: "r2", tree: "t2", path: "" },
    update: undefined,
  });
  // The new files came straight from upstream, so they are recorded as what upstream holds.
  assert.equal(moved.update?.state, "current");
  assert.deepEqual(
    names(path.join(home, "plugins")).filter((name) => name.startsWith(".staging-")),
    [],
    "no staging folder is left behind",
  );
});

test("upstream: an update with a different name or digest leaves the installed plugin intact", async () => {
  const { root, home } = sandbox();
  const original = path.join(root, "original");
  writeNativePlugin(original, { name: "keep", version: "1.0.0" }, { "keep.txt": "keep" });
  await installPlugin("https://example.test/repo.git", {
    home,
    clone: cloneFrom(original),
    revision: () => ({ ref: "r1", tree: "t1" }),
  });

  const renamed = path.join(root, "renamed");
  writeNativePlugin(renamed, { name: "other", version: "2.0.0" });
  await rejectsWith(
    updatePlugin("keep", "https://example.test/repo.git", { home, clone: cloneFrom(renamed) }),
    400,
    "other",
  );

  const changed = path.join(root, "changed");
  writeNativePlugin(changed, { name: "keep", version: "2.0.0" }, { "keep.txt": "changed" });
  await rejectsWith(
    updatePlugin("keep", "https://example.test/repo.git", {
      home,
      clone: cloneFrom(changed),
      expectDigest: "0000000000000000000000000000000000000000000000000000000000000000",
    }),
    409,
    "changed since it was previewed",
  );

  const target = path.join(home, "plugins", "keep");
  assert.equal(fs.readFileSync(path.join(target, "keep.txt"), "utf8"), "keep");
  assert.deepEqual(stateOf(home).keep.upstream, { ref: "r1", tree: "t1", path: "" });
  assert.deepEqual(names(path.join(home, "plugins")), ["keep"]);
});

test("upstream: missing update targets and unknown plugins keep the plugin missing error", async () => {
  const { home, cwd } = sandbox();
  await rejectsWith(
    updatePlugin("nowhere", "https://example.test/repo.git", { home, cwd }),
    404,
    "no such user plugin",
  );
});

test("upstream: old state files read as before and malformed tracking fields are dropped", () => {
  const { home } = sandbox();
  writeNativePlugin(path.join(home, "plugins", "legacy"), { name: "legacy", version: "1.0.0" });
  writeNativePlugin(path.join(home, "plugins", "broken"), { name: "broken", version: "1.0.0" });
  writeJson(pluginsPath(home), {
    legacy: { enabled: false, source: "https://example.test/legacy.git" },
    broken: {
      enabled: true,
      source: "https://example.test/broken.git",
      upstream: { ref: 5, tree: "", path: "/abs" },
      update: { state: "maybe", checkedAt: "soon" },
    },
  });

  const listed = listPlugins({ home });
  const legacy = listed.find((plugin) => plugin.name === "legacy");
  const broken = listed.find((plugin) => plugin.name === "broken");
  assert.equal(legacy?.upstream, undefined);
  assert.equal(legacy?.update, undefined);
  assert.equal(broken?.upstream, undefined);
  assert.equal(broken?.update, undefined);
  assert.equal(legacy?.enabled, false);
});

test("upstream: a valid recorded upstream survives a listing", () => {
  const { home } = sandbox();
  writeNativePlugin(path.join(home, "plugins", "tracked"), { name: "tracked", version: "1.0.0" });
  writeJson(pluginsPath(home), {
    tracked: {
      enabled: true,
      source: "https://example.test/repo.git",
      upstream: { ref: "r1", tree: "t1", path: "plugins/tracked" },
      update: { state: "available", checkedAt: 1234 },
    },
  });

  const plugin = listPlugins({ home })[0];
  assert.deepEqual(plugin.upstream, { ref: "r1", tree: "t1", path: "plugins/tracked" });
  assert.deepEqual(plugin.update, { state: "available", checkedAt: 1234 });
});

test("upstream: a failed fetch does not repeat the credentials of its address", async () => {
  const { home } = sandbox();
  const user = "someone";
  const password = "s3cr3t-token";
  const query = "TOPSECRET";
  const address = `https://${user}:${password}@127.0.0.1:1/repo.git?token=${query}`;
  const caught = await rejectsWith(
    previewPlugin(address, {
      home,
      // Git's own failure quotes the command line it was given, the address and all.
      clone: async (url) => {
        throw new Error(`Command failed: git clone --depth 1 --filter=blob:none --sparse -- ${url} C:\\tmp\\x\nfatal: unable to access '${url}': connection refused`);
      },
    }),
    400,
    "could not fetch https://127.0.0.1:1/repo.git",
  );
  for (const secret of [user, password, query]) {
    assert.equal(caught.message.includes(secret), false, `the error names ${secret}: ${caught.message}`);
  }
});

test("upstream: a failed fetch strips every spelling of the address, not only the exact href", async () => {
  const { home } = sandbox();
  const address = "https://someone:s3cr3t-token@example.test:1/repo.git?TOPSECRET=UPPERCASEVALUE&token=lowercasevalue#FRAGMENTVALUE";
  const caught = await rejectsWith(
    previewPlugin(address, {
      home,
      // Git prints the address in forms of its own: userinfo dropped, a trailing slash added, the
      // query's case changed, or only the redirect it followed quoted.
      clone: async () => {
        throw new Error([
          `Command failed: git clone --depth 1 --filter=blob:none --sparse -- ${address} C:\\tmp\\x`,
          "fatal: unable to access 'https://example.test:1/repo.git/?TOPSECRET=UPPERCASEVALUE': connection refused",
          "fatal: redirected to https://example.test:1/repo.git?token=lowercasevalue#FRAGMENTVALUE",
        ].join("\n"));
      },
    }),
    400,
    "could not fetch https://example.test:1/repo.git",
  );
  for (const secret of ["someone", "s3cr3t-token", "TOPSECRET", "UPPERCASEVALUE", "lowercasevalue", "FRAGMENTVALUE"]) {
    assert.equal(caught.message.includes(secret), false, `the error names ${secret}: ${caught.message}`);
  }
});

test("upstream: an address git prints that cannot be parsed still loses its query and userinfo", async () => {
  const { home } = sandbox();
  // A port over 65535 cannot be a URL, but git may quote one it was redirected to: the query and
  // the userinfo are still credentials, so they must not reach the error either.
  const caught = await rejectsWith(
    previewPlugin("https://someone:s3cr3t-token@example.test:1/repo.git", {
      home,
      clone: async () => {
        throw new Error("fatal: unable to access 'https://someone:s3cr3t-token@example.test:99999/r?token=ODDPORT#FRAG': connection refused");
      },
    }),
    400,
    "could not fetch",
  );
  for (const secret of ["s3cr3t-token", "ODDPORT", "FRAG"]) {
    assert.equal(caught.message.includes(secret), false, `the error names ${secret}: ${caught.message}`);
  }
});

test("upstream: a stored source is reported without its credentials, or not at all", async () => {
  const { home } = sandbox();
  const tracked = { ref: "r1", tree: "t1", path: "" };
  // Written by hand, the way an older record or an edit may leave them.
  writeJson(pluginsPath(home), {
    withSecret: { enabled: true, source: "https://user:pw@example.test/one.git?token=T0KEN", upstream: tracked },
    notAnAddress: { enabled: true, source: "file:///C:/secret/repo.git", upstream: tracked },
  });
  let clones = 0;
  const check = await checkPluginUpdates({
    home,
    clone: async () => {
      clones += 1;
      throw new Error("offline");
    },
  });
  assert.deepEqual([...check.unreachable].sort(), [
    "(a source that is not an https git address)",
    "https://example.test/one.git",
  ]);
  assert.equal(JSON.stringify(check).includes("pw"), false);
  assert.equal(JSON.stringify(check).includes("T0KEN"), false);
  assert.equal(clones, 1, "only the address that is an https git address is fetched");
});

test("upstream: a subdirectory ending a folder name with a dot or a space is refused before any clone", async () => {
  const { home } = sandbox();
  for (const subdirectory of ["plugins/x.", "plugins/x ", "plugins/x./y", "plugins/.. "]) {
    let calls = 0;
    await rejectsWith(
      previewPlugin("https://example.test/repo.git", {
        home,
        subdirectory,
        clone: async () => {
          calls += 1;
        },
      }),
      400,
      "dot or a space",
    );
    assert.equal(calls, 0, `${JSON.stringify(subdirectory)}: it must not be cloned`);
  }
});

test("upstream: an update interrupted between its two moves does not lose the plugin", async () => {
  const { home, root } = sandbox();
  const pluginsDir = path.join(home, "plugins");
  writeNativePlugin(path.join(pluginsDir, "moving"), { name: "moving", version: "1.0.0" }, { "one.txt": "1" });
  writeJson(pluginsPath(home), { moving: { enabled: true, source: "https://example.test/repo.git" } });
  // What a process that died between the two moves leaves behind: the previous version aside,
  // and nothing in its place.
  fs.renameSync(path.join(pluginsDir, "moving"), path.join(pluginsDir, ".staging-old-moving"));

  const listed = listPlugins({ home });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, "moving");
  assert.equal(listed[0].enabled, true);
  assert.equal(fs.readFileSync(path.join(listed[0].dir, "one.txt"), "utf8"), "1");
  // The listing moved nothing to make that so.
  assert.equal(fs.existsSync(path.join(pluginsDir, "moving")), false);

  // Switching acts on where the files are.
  setPluginEnabled("moving", false, { home });
  assert.equal(stateOf(home).moving.enabled, false);
  setPluginEnabled("moving", true, { home });

  // An update is what puts the real folder back, and it leaves nothing aside.
  const versionTwo = path.join(root, "two");
  writeNativePlugin(versionTwo, { name: "moving", version: "2.0.0" }, { "two.txt": "2" });
  await updatePlugin("moving", "https://example.test/repo.git", {
    home,
    clone: cloneFrom(versionTwo),
    revision: () => null,
  });
  assert.equal(fs.readFileSync(path.join(pluginsDir, "moving", "two.txt"), "utf8"), "2");
  assert.equal(fs.existsSync(path.join(pluginsDir, ".staging-old-moving")), false);
  assert.deepEqual(names(pluginsDir), ["moving"]);

  // And one that was interrupted can also simply be removed.
  fs.renameSync(path.join(pluginsDir, "moving"), path.join(pluginsDir, ".staging-old-moving"));
  removePlugin("moving", { home });
  assert.deepEqual(names(pluginsDir), []);
  assert.equal(stateOf(home).moving, undefined);
});

test("upstream: a zip source is downloaded, checksummed and unpacked before it is read", async () => {
  const { home } = sandbox();
  const bytes = fixture("plugin-community-layout.zip");
  const digest = sha256(bytes);
  const url = "https://catalogue.example.test/demo/1.0.0/plugin.zip";
  const archive = { url, sha256: digest, path: "demo" };
  let downloads = 0;
  let revisions = 0;
  const download = async (): Promise<Buffer> => {
    downloads += 1;
    return bytes;
  };
  const revision = (): null => {
    revisions += 1;
    return null;
  };

  const preview = await previewPlugin(url, { home, archive, download, revision });
  assert.deepEqual([...(preview.manifest.capabilities ?? [])].sort(), ["commands", "mcp", "skills"]);
  assert.deepEqual(Object.keys(preview.manifest.mcpServers ?? {}), ["echo"]);
  assert.equal(downloads, 1);
  assert.equal(revisions, 0, "a package has no revision to read");

  let extractDir = "";
  const installed = await installPlugin(url, {
    home,
    archive,
    download,
    revision,
    extract: async (zipPath, dir) => {
      extractDir = dir;
      await unpackArchive(zipPath, dir, PLUGIN_LIMITS);
    },
  });
  assert.deepEqual(installed, {
    name: "demo",
    upstream: { ref: digest, tree: digest, path: "demo" },
  });
  assert.equal(fs.existsSync(path.join(home, "plugins", "demo", "plugin.json")), true);
  assert.equal(fs.existsSync(path.join(home, "plugins", "demo", "skills", "hello", "SKILL.md")), true);
  const state = stateOf(home).demo;
  assert.equal(state.enabled, false);
  assert.equal(state.source, url);
  assert.deepEqual(state.upstream, { ref: digest, tree: digest, path: "demo" });
  assert.equal(fs.existsSync(extractDir), false, "the unpack folder is removed");
  assert.equal(downloads, 2);
  assert.equal(revisions, 0);
});

test("upstream: a package whose bytes do not match the checksum is refused before unpacking", async () => {
  const { home } = sandbox();
  const bytes = fixture("plugin-community-layout.zip");
  const url = "https://catalogue.example.test/demo/1.0.0/plugin.zip";
  let extracts = 0;
  await rejectsWith(
    previewPlugin(url, {
      home,
      archive: { url, sha256: "0".repeat(64), path: "demo" },
      download: async () => bytes,
      extract: async () => {
        extracts += 1;
      },
    }),
    400,
    "checksum",
  );
  assert.equal(extracts, 0);
});

test("upstream: archive options are validated before anything is downloaded", async () => {
  const { home } = sandbox();
  const bytes = fixture("plugin-community-layout.zip");
  const digest = sha256(bytes);
  const url = "https://catalogue.example.test/demo/1.0.0/plugin.zip";
  let downloads = 0;
  const download = async (): Promise<Buffer> => {
    downloads += 1;
    return bytes;
  };

  await rejectsWith(
    previewPlugin(url, { home, archive: { url, sha256: digest, path: "demo" }, subdirectory: "demo", download }),
    400,
    "both",
  );
  await rejectsWith(
    previewPlugin("https://catalogue.example.test/plugin.zip", {
      home,
      archive: { url: "http://catalogue.example.test/plugin.zip", sha256: digest, path: "demo" },
      download,
    }),
    400,
    "https",
  );
  await rejectsWith(
    previewPlugin(url, { home, archive: { url, sha256: digest, path: "../demo" }, download }),
    400,
    "relative",
  );
  assert.equal(downloads, 0);
});

test("upstream: the second layout translates its hooks and agents", async () => {
  const { home } = sandbox();
  const bytes = fixture("plugin-with-hooks.zip");
  const digest = sha256(bytes);
  const url = "https://catalogue.example.test/hooksdemo/0.1.0/plugin.zip";
  const archive = { url, sha256: digest, path: "hooksdemo" };
  const download = async (): Promise<Buffer> => bytes;

  const preview = await previewPlugin(url, { home, archive, download });
  assert.deepEqual([...(preview.manifest.capabilities ?? [])].sort(), ["agents", "hooks"]);
  assert.deepEqual(preview.manifest.hooks, ["hooks.json"]);

  await installPlugin(url, { home, archive, download });
  const target = path.join(home, "plugins", "hooksdemo");
  assert.equal(fs.existsSync(path.join(target, "hooks.json")), true, "the generated hooks file is at the root");
  // The generated hooks file is only loaded for an enabled plugin, so switch it on first.
  setPluginEnabled("hooksdemo", true, { home });
  const contributes = pluginContributions(listPlugins({ home }));
  assert.equal(contributes.hookFiles.length, 1);
  const specs = readHookSpecs(contributes.hookFiles[0], "user");
  assert.equal(specs.length, 1);
  assert.equal(specs[0].event, "SessionStart");
  assert.equal(specs[0].command, "echo started");
  assert.equal(specs[0].timeoutMs, 5000, "seconds are translated to milliseconds");
  assert.equal(listSubagents(home).some((row) => row.name === "scout"), true);
});

test("upstream: the translation refuses unsupported hook events, matcher hooks, variables and ui by name", async () => {
  const cases: Array<{ label: string; keyword: string; setup: (dir: string) => void }> = [
    {
      label: "an unsupported hook event",
      keyword: "UserPromptSubmit",
      setup: (dir) => {
        writeCommunityPlugin(dir, { name: "rejected", version: "1.0.0" });
        writeJson(path.join(dir, "hooks", "hooks.json"), {
          hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo no" }] }] },
        });
      },
    },
    {
      label: "a hook with a matcher",
      keyword: "matcher",
      setup: (dir) => {
        writeCommunityPlugin(dir, { name: "rejected", version: "1.0.0" });
        writeJson(path.join(dir, "hooks", "hooks.json"), {
          hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo no" }] }] },
        });
      },
    },
    {
      label: "an MCP variable reference",
      keyword: "${TOKEN}",
      setup: (dir) => {
        writeCommunityPlugin(dir, { name: "rejected", version: "1.0.0" });
        writeJson(path.join(dir, ".mcp.json"), {
          mcpServers: { echo: { url: "https://catalogue.example.test/mcp", headers: { Authorization: "Bearer ${TOKEN}" } } },
        });
      },
    },
    {
      label: "a plugin user interface",
      keyword: "user interface",
      setup: (dir) => writeCommunityPlugin(dir, { name: "rejected", version: "1.0.0", ui: {} }),
    },
  ];

  for (const { label, keyword, setup } of cases) {
    const { root, home } = sandbox();
    const source = path.join(root, "source");
    setup(source);
    await rejectsWith(previewPlugin(source, { home }), 400, keyword);
    await rejectsWith(installPlugin(source, { home }), 400, keyword);
    assert.deepEqual(names(path.join(home, "plugins")), [], `${label}: nothing was installed`);
  }
});

test("upstream: a package update compares the catalogue checksum without cloning", async () => {
  const { home } = sandbox();
  const bytes = fixture("plugin-community-layout.zip");
  const digest = sha256(bytes);
  const url = "https://catalogue.example.test/demo/1.0.0/plugin.zip";
  await installPlugin(url, { home, archive: { url, sha256: digest, path: "demo" }, download: async () => bytes });

  let clones = 0;
  const clone = async (): Promise<void> => {
    clones += 1;
  };
  const current = await checkPluginUpdates({ home, clone }, [{ name: "demo", url, sha256: digest }]);
  assert.deepEqual(current.plugins, [{ name: "demo", state: "current" }]);
  assert.equal(clones, 0);

  const available = await checkPluginUpdates({ home, clone }, [{ name: "demo", url, sha256: "1".repeat(64) }]);
  assert.deepEqual(available.plugins, [{ name: "demo", state: "available" }]);
  assert.equal(clones, 0);
  assert.equal(stateOf(home).demo.update?.state, "available");
});

test("upstream: an aside folder without state is not listed, and removal deletes both folders", () => {
  const { home } = sandbox();
  const pluginsDir = path.join(home, "plugins");

  // Only the previous version's folder, with no state entry: a removal that could not delete it
  // must not resurrect the old version as an enabled plugin.
  writeNativePlugin(path.join(pluginsDir, ".staging-old-ghost"), { name: "ghost", version: "1.0.0" }, {
    "one.txt": "1",
  });
  assert.deepEqual(listPlugins({ home }), []);

  // A real folder and an aside leftover, with the state entry a removal has not deleted yet:
  // removing the plugin takes both folders and the entry.
  writeNativePlugin(path.join(pluginsDir, "moving"), { name: "moving", version: "2.0.0" }, { "two.txt": "2" });
  writeNativePlugin(path.join(pluginsDir, ".staging-old-moving"), { name: "moving", version: "1.0.0" }, {
    "one.txt": "1",
  });
  writeJson(pluginsPath(home), { moving: { enabled: true, source: "https://catalogue.example.test/repo.git" } });
  removePlugin("moving", { home });
  assert.deepEqual(names(pluginsDir), [".staging-old-ghost"], "both folders of the removed plugin are gone");
  assert.equal(stateOf(home).moving, undefined);
  assert.deepEqual(listPlugins({ home }), [], "the stale ghost is still not a plugin");
});

/** A real repository holding one plugin, committed with the real git: its HEAD, or null without git. */
function repository(dir: string, manifest: unknown): string | null {
  writeNativePlugin(dir, manifest);
  const git = (args: string[]): void => {
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.test", ...args], {
      cwd: dir,
      stdio: "ignore",
    });
  };
  try {
    git(["init", "--quiet"]);
    git(["add", "."]);
    git(["commit", "--quiet", "-m", "first"]);
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

test("upstream: a git source is cloned by the git outside the folder, never by one inside it", async (t) => {
  if (process.platform !== "win32") {
    // Only Windows looks a bare name up in the working directory's PATH entries first; the rule
    // itself is covered for every platform by the trusted-binary tests.
    t.skip("the lookup order this guards against is Windows'");
    return;
  }
  const { home, cwd } = sandbox();
  // A real program under the name git, in the folder the model can write: if a bare "git" ran,
  // this is the one that would answer.
  fs.copyFileSync(process.execPath, path.join(cwd, "git.exe"));
  const originalPath = process.env.PATH;
  const originalCwd = process.cwd();
  try {
    process.env.PATH = cwd;
    process.chdir(cwd);
    await rejectsWith(
      previewPlugin("https://example.test/owner/repo", { home, cwd }),
      400,
      "git was not found in PATH outside the working directory",
    );
    assert.equal(fs.existsSync(path.join(home, "plugins")), false, "nothing was installed");
  } finally {
    process.chdir(originalCwd);
    process.env.PATH = originalPath;
  }
});

test("upstream: a source's revision is read without the caller's git location overrides", async (t) => {
  const { home, cwd } = sandbox();
  const template = path.join(home, "template");
  const elsewhere = path.join(home, "elsewhere");
  const head = repository(template, { name: "demo", version: "1.0.0" });
  const otherHead = repository(elsewhere, { name: "other", version: "1.0.0" });
  if (head === null || otherHead === null) {
    t.skip("git is not available on this machine");
    return;
  }
  assert.notEqual(head, otherHead);
  const saved = process.env.GIT_DIR;
  try {
    // A process started from a git hook may carry this: a bare git call would then read the other
    // repository, and the install would record a revision that is not its own.
    process.env.GIT_DIR = path.join(elsewhere, ".git");
    const installed = await installPlugin("https://example.test/owner/repo", { home, cwd, clone: cloneFrom(template) });
    assert.equal(installed.name, "demo");
    assert.equal(installed.upstream?.ref, head);
  } finally {
    process.env.GIT_DIR = saved;
  }
});

function makeLink(target: string, link: string, kind: "file" | "directory"): boolean {
  try {
    fs.symlinkSync(target, link, kind === "directory" ? "junction" : "file");
    return true;
  } catch {
    try {
      fs.symlinkSync(target, link, kind === "directory" ? "dir" : "file");
      return true;
    } catch {
      return false;
    }
  }
}

test("single-skill layout: a repository folder holding one SKILL.md becomes a Nexon plugin", async () => {
  const { home, cwd } = sandbox();
  const clone = async (_url: string, dir: string, options: { subdirectory?: string; checkout: boolean }) => {
    assert.equal(options.subdirectory, "skills/tear");
    const folder = path.join(dir, "skills", "tear");
    writeText(path.join(folder, "SKILL.md"), "---\nname: tear\ndescription: Use when testing real apps.\n---\n\n# tear\n");
    writeText(path.join(folder, "README.md"), "# Old upstream readme\n");
    writeText(path.join(folder, "UPSTREAM.md"), "# Upstream notes\n");
    writeText(path.join(folder, "LICENSE"), "MIT License\n");
    writeText(path.join(folder, "references", "guide.md"), "# Guide\n");
    writeText(path.join(folder, ".zcode-plugin", "leftover.txt"), "upstream config\n");
  };
  const preview = await previewPlugin("https://example.test/tear.git", {
    home,
    subdirectory: "skills/tear",
    clone,
  });
  assert.deepEqual(preview.manifest, {
    name: "tear",
    version: "0.0.0",
    description: "Use when testing real apps.",
    capabilities: ["skills"],
    skills: ["."],
  });
  assert.deepEqual(preview.contributes.skills, ["."]);
  assert.deepEqual(preview.files, ["LICENSE", "README.md", "SKILL.md", "plugin.json", "references/guide.md"]);

  await installPlugin("https://example.test/tear.git", {
    home,
    cwd,
    subdirectory: "skills/tear",
    clone,
    revision: () => ({ ref: "r1", tree: "t1" }),
    expectDigest: preview.digest,
  });
  const target = path.join(home, "plugins", "tear");
  assert.equal(fs.existsSync(path.join(target, "SKILL.md")), true);
  assert.equal(fs.existsSync(path.join(target, "LICENSE")), true);
  assert.equal(fs.existsSync(path.join(target, "references", "guide.md")), true);
  assert.equal(fs.existsSync(path.join(target, "UPSTREAM.md")), false);
  assert.equal(fs.existsSync(path.join(target, ".zcode-plugin")), false);
  const readme = fs.readFileSync(path.join(target, "README.md"), "utf8");
  assert.ok(readme.includes("# tear"));
  assert.ok(readme.includes("Version: `0.0.0`"));
  assert.ok(readme.includes("Installed in: `~/.nexon/plugins/tear/`"));
  assert.ok(readme.includes("Skills: `.`"));
  assert.ok(readme.includes("Settings → Extensions"));
  assert.equal(readme.includes("Old upstream readme"), false);

  setPluginEnabled("tear", true, { home, cwd });
  const skills = listSkills({ home, cwd, includeBuiltin: false }).filter((skill) => skill.source === "plugin");
  assert.deepEqual(skills.map((skill) => skill.name), ["tear"]);
  assert.equal(skills[0]?.source, "plugin");
  assert.equal(skills[0]?.error, undefined);
});

test("single-skill layout: a repository root with skills/<name>/SKILL.md maps that skill folder", async () => {
  const { root, home } = sandbox();
  const source = path.join(root, "single-repo");
  writeText(path.join(source, "skills", "tear", "SKILL.md"), "---\nname: tear\ndescription: Repo-root single skill.\n---\nBody.\n");
  writeText(path.join(source, "README.md"), "# Old repo readme\n");
  writeText(path.join(source, "UPSTREAM.md"), "# Old upstream\n");
  writeText(path.join(source, "LICENSE"), "MIT\n");
  writeText(path.join(source, "package.json"), "{}\n");

  const preview = await previewPlugin(source, { home });
  assert.deepEqual(preview.manifest.skills, ["skills/tear"]);
  assert.deepEqual(preview.manifest.capabilities, ["skills"]);
  assert.deepEqual(preview.files, [
    "LICENSE",
    "README.md",
    "package.json",
    "plugin.json",
    "skills/tear/SKILL.md",
  ]);

  await installPlugin(source, { home, expectDigest: preview.digest });
  const target = path.join(home, "plugins", "tear");
  assert.equal(fs.existsSync(path.join(target, "skills", "tear", "SKILL.md")), true);
  assert.equal(fs.existsSync(path.join(target, "UPSTREAM.md")), false);
  const readme = fs.readFileSync(path.join(target, "README.md"), "utf8");
  assert.ok(readme.includes("Skills: `skills/tear`"));
  assert.equal(readme.includes("Old repo readme"), false);

  setPluginEnabled("tear", true, { home });
  assert.deepEqual(
    listSkills({ home, includeBuiltin: false })
      .filter((skill) => skill.source === "plugin")
      .map((skill) => skill.name),
    ["tear"],
  );
});

test("single-skill layout: unsupported surfaces and multiple skills are refused by name", async () => {
  const cases: Array<{ label: string; keyword: string; setup: (dir: string) => void }> = [
    {
      label: "an MCP configuration",
      keyword: ".mcp.json",
      setup: (dir) => {
        writeText(path.join(dir, "SKILL.md"), "---\nname: bad\ndescription: Bad.\n---\n");
        writeJson(path.join(dir, ".mcp.json"), { mcpServers: { echo: { command: "node" } } });
      },
    },
    {
      label: "a hooks folder",
      keyword: "hooks",
      setup: (dir) => {
        writeText(path.join(dir, "SKILL.md"), "---\nname: bad\ndescription: Bad.\n---\n");
        writeJson(path.join(dir, "hooks", "hooks.json"), {
          hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo no" }] }] },
        });
      },
    },
    {
      label: "a commands folder",
      keyword: "commands",
      setup: (dir) => {
        writeText(path.join(dir, "SKILL.md"), "---\nname: bad\ndescription: Bad.\n---\n");
        writeText(path.join(dir, "commands", "run.md"), "# run\n");
      },
    },
    {
      label: "an agents folder",
      keyword: "agents",
      setup: (dir) => {
        writeText(path.join(dir, "SKILL.md"), "---\nname: bad\ndescription: Bad.\n---\n");
        writeText(path.join(dir, "agents", "one.md"), "---\nname: one\ndescription: One.\n---\n");
      },
    },
    {
      label: "more than one skill folder",
      keyword: "more than one",
      setup: (dir) => {
        writeText(path.join(dir, "skills", "one", "SKILL.md"), "---\nname: one\ndescription: One.\n---\n");
        writeText(path.join(dir, "skills", "two", "SKILL.md"), "---\nname: two\ndescription: Two.\n---\n");
      },
    },
  ];
  for (const { label, keyword, setup } of cases) {
    const { root, home } = sandbox();
    const source = path.join(root, "source");
    setup(source);
    await rejectsWith(previewPlugin(source, { home }), 400, keyword);
    await rejectsWith(installPlugin(source, { home }), 400, keyword);
    assert.equal(fs.existsSync(path.join(home, "plugins")), false, `${label}: nothing was installed`);
  }
});

test("translated install: upstream config and docs are stripped, licenses and references are kept", async () => {
  const { root, home } = sandbox();
  const template = path.join(root, "template");
  writeCommunityPlugin(template, {
    name: "cleaned",
    version: "2.0.0",
    description: "A cleaned plugin",
    skills: ["skills"],
    commands: ["commands"],
  }, {
    "skills/one/SKILL.md": "---\nname: one\ndescription: One skill.\n---\nBody.\n",
    "skills/one/README.md": "nested skill readme\n",
    "skills/one/references/guide.md": "# Reference guide\n",
    "skills/one/LICENSE": "nested license\n",
    "commands/run.md": "---\ndescription: Run.\n---\nRun.\n",
    "LICENSE": "root license\n",
    "COPYING": "copying terms\n",
    "README.md": "# Old upstream readme\n",
    "README.zh-CN.md": "# 旧的上游说明\n",
    "UPSTREAM.md": "# Upstream\n",
    "notes/user.txt": "user data\n",
  });
  writeJson(path.join(template, ".mcp.json"), {
    mcpServers: { echo: { command: "node", args: ["server.js"], enabled: false } },
  });
  writeJson(path.join(template, "hooks", "hooks.json"), {
    hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo started" }] }] },
  });
  const clone = cloneFrom(template);
  const preview = await previewPlugin("https://example.test/cleaned.git", { home, clone });
  assert.deepEqual([...(preview.manifest.capabilities ?? [])].sort(), ["commands", "hooks", "mcp", "skills"]);
  assert.deepEqual(preview.contributes.hooks, ["hooks.json"]);
  assert.deepEqual(preview.contributes.mcpServers, ["echo"]);
  assert.deepEqual(preview.contributes.skills, ["skills"]);
  assert.deepEqual(preview.contributes.commands, ["commands"]);
  for (const removed of [".claude-plugin/plugin.json", ".mcp.json", "hooks/hooks.json", "README.zh-CN.md", "UPSTREAM.md"]) {
    assert.equal(preview.files.includes(removed), false, `${removed} is not installed`);
  }
  for (const kept of ["LICENSE", "COPYING", "README.md", "commands/run.md", "hooks.json", "plugin.json", "notes/user.txt", "skills/one/LICENSE", "skills/one/README.md", "skills/one/SKILL.md", "skills/one/references/guide.md"]) {
    assert.equal(preview.files.includes(kept), true, `${kept} is installed`);
  }

  await installPlugin("https://example.test/cleaned.git", {
    home,
    clone,
    revision: () => ({ ref: "r1", tree: "t1" }),
    expectDigest: preview.digest,
  });
  const target = path.join(home, "plugins", "cleaned");
  assert.equal(fs.existsSync(path.join(target, ".claude-plugin")), false);
  assert.equal(fs.existsSync(path.join(target, ".mcp.json")), false);
  assert.equal(fs.existsSync(path.join(target, "hooks", "hooks.json")), false);
  assert.equal(fs.existsSync(path.join(target, "UPSTREAM.md")), false);
  assert.equal(fs.existsSync(path.join(target, "README.zh-CN.md")), false);
  assert.equal(fs.readFileSync(path.join(target, "LICENSE"), "utf8"), "root license\n");
  assert.equal(fs.readFileSync(path.join(target, "COPYING"), "utf8"), "copying terms\n");
  assert.equal(fs.readFileSync(path.join(target, "skills", "one", "LICENSE"), "utf8"), "nested license\n");
  assert.equal(fs.readFileSync(path.join(target, "skills", "one", "README.md"), "utf8"), "nested skill readme\n");
  assert.equal(fs.readFileSync(path.join(target, "skills", "one", "references", "guide.md"), "utf8"), "# Reference guide\n");
  assert.equal(fs.readFileSync(path.join(target, "notes", "user.txt"), "utf8"), "user data\n");
  const readme = fs.readFileSync(path.join(target, "README.md"), "utf8");
  assert.ok(readme.includes("# cleaned"));
  assert.ok(readme.includes("Version: `2.0.0`"));
  assert.ok(readme.includes("Skills: `skills`"));
  assert.ok(readme.includes("Commands: `commands`"));
  assert.ok(readme.includes("MCP servers: `echo`"));
  assert.ok(readme.includes("Hooks: `hooks.json`"));
  assert.equal(readme.includes("Old upstream readme"), false);
});

test("native plugin: only clear upstream residue is removed and the author's README is kept", async () => {
  const { root, home } = sandbox();
  const source = path.join(root, "native");
  writeNativePlugin(source, { name: "native", version: "1.0.0", description: "Author plugin", skills: ["skills"] }, {
    "README.md": "# Author README\n",
    "UPSTREAM.md": "# Upstream notes\n",
    "skills/SKILL.md": "---\nname: s\ndescription: d\n---\nBody.\n",
  });
  writeJson(path.join(source, ".claude-plugin", "plugin.json"), {
    name: "native",
    version: "0.0.0",
    description: "A different layout's manifest",
  });
  writeText(path.join(source, ".zcode-plugin", "notes.txt"), "residue\n");

  const preview = await previewPlugin(source, { home });
  assert.deepEqual(preview.files, ["README.md", "plugin.json", "skills/SKILL.md"]);
  assert.equal(preview.files.includes("UPSTREAM.md"), false);
  await installPlugin(source, { home, expectDigest: preview.digest });
  const target = path.join(home, "plugins", "native");
  assert.equal(fs.readFileSync(path.join(target, "README.md"), "utf8"), "# Author README\n");
  assert.equal(fs.existsSync(path.join(target, ".claude-plugin")), false);
  assert.equal(fs.existsSync(path.join(target, ".zcode-plugin")), false);
  assert.equal(fs.existsSync(path.join(target, "UPSTREAM.md")), false);
  assert.deepEqual(readPluginManifest(target), {
    name: "native",
    version: "1.0.0",
    description: "Author plugin",
    skills: ["skills"],
  });
});

test("translated cleanup does not bypass symlink or size refusals", async (t) => {
  const { root, home } = sandbox();
  const outside = path.join(root, "outside");
  writeText(path.join(outside, "secret.txt"), "secret");
  const linked = path.join(root, "linked");
  writeCommunityPlugin(linked, { name: "linked", version: "1.0.0" });
  if (!makeLink(outside, path.join(linked, ".claude-plugin", "link"), "directory")) {
    t.skip("this account cannot create directory links");
    return;
  }
  await rejectsWith(previewPlugin(linked, { home }), 400, "symlink");
  await rejectsWith(installPlugin(linked, { home }), 400, "symlink");
  assert.equal(fs.existsSync(path.join(home, "plugins")), false);

  const big = path.join(root, "big");
  writeCommunityPlugin(big, { name: "big", version: "1.0.0" });
  writeText(path.join(big, ".claude-plugin", "huge.bin"), "x".repeat(300));
  await rejectsWith(
    previewPlugin(big, { home, limits: { maxFileBytes: 100 } }),
    400,
    "larger than 100",
  );
});

test("legacy install migration cleans upstream remnants and writes the Nexon README and manifest", () => {
  const { home, cwd } = sandbox();
  const legacy = path.join(home, "plugins", "legacy");
  writeJson(path.join(legacy, "plugin.json"), {
    name: "legacy",
    version: "1.0.0",
    description: "Legacy plugin",
    capabilities: ["skills"],
    skills: ["skills"],
  });
  writeText(path.join(legacy, "skills", "one", "SKILL.md"), "---\nname: one\ndescription: One.\n---\nBody.\n");
  writeText(path.join(legacy, "skills", "one", "references", "guide.md"), "# Guide\n");
  writeText(path.join(legacy, "skills", "one", "LICENSE"), "nested license\n");
  writeText(path.join(legacy, "LICENSE"), "root license\n");
  writeText(path.join(legacy, "README.md"), "# Old upstream readme\n");
  writeText(path.join(legacy, "UPSTREAM.md"), "# Upstream\n");
  writeText(path.join(legacy, "notes.txt"), "keep me\n");
  writeJson(path.join(legacy, ".claude-plugin", "plugin.json"), {
    name: "legacy",
    version: "1.0.0",
    description: "Legacy plugin",
    skills: ["skills"],
  });
  writeJson(path.join(legacy, ".zcode-plugin", "plugin.json"), {
    name: "legacy",
    version: "1.0.0",
    description: "Legacy plugin",
    skills: ["skills"],
  });

  const second = path.join(home, "plugins", "second");
  writeJson(path.join(second, "plugin.json"), {
    name: "second",
    version: "0.0.0",
    description: "Second legacy plugin",
    capabilities: ["skills"],
    skills: ["skills"],
  });
  writeText(path.join(second, "skills", "two", "SKILL.md"), "---\nname: two\ndescription: Two.\n---\n");
  writeText(path.join(second, "README.md"), "# Second old readme\n");
  writeJson(path.join(second, ".zcode-plugin", "plugin.json"), {
    name: "second",
    version: "0.0.0",
    description: "Second legacy plugin",
    skills: ["skills"],
  });

  const stateFile = pluginsPath(home);
  writeJson(stateFile, {
    legacy: { enabled: false, source: "https://example.test/legacy.git" },
    second: { enabled: true, source: "https://example.test/second.git" },
  });
  const stateBefore = fs.readFileSync(stateFile, "utf8");

  const listed = listPlugins({ home, cwd });
  const legacyRow = listed.find((plugin) => plugin.name === "legacy");
  const secondRow = listed.find((plugin) => plugin.name === "second");
  assert.equal(legacyRow?.blocked, undefined);
  assert.equal(legacyRow?.enabled, false);
  assert.equal(legacyRow?.version, "1.0.0");
  assert.equal(secondRow?.blocked, undefined);
  assert.equal(secondRow?.enabled, true);
  assert.equal(secondRow?.version, "0.0.0");
  assert.equal(fs.readFileSync(stateFile, "utf8"), stateBefore, "migration does not rewrite plugin state");

  for (const dir of [legacy, second]) {
    assert.equal(fs.existsSync(path.join(dir, ".claude-plugin")), false);
    assert.equal(fs.existsSync(path.join(dir, ".zcode-plugin")), false);
    assert.equal(fs.existsSync(path.join(dir, "UPSTREAM.md")), false);
  }
  const readme = fs.readFileSync(path.join(legacy, "README.md"), "utf8");
  assert.ok(readme.includes("# legacy"));
  assert.ok(readme.includes("Skills: `skills`"));
  assert.equal(readme.includes("Old upstream readme"), false);
  assert.equal(fs.readFileSync(path.join(legacy, "LICENSE"), "utf8"), "root license\n");
  assert.equal(fs.readFileSync(path.join(legacy, "skills", "one", "LICENSE"), "utf8"), "nested license\n");
  assert.equal(fs.readFileSync(path.join(legacy, "skills", "one", "references", "guide.md"), "utf8"), "# Guide\n");
  assert.equal(fs.readFileSync(path.join(legacy, "notes.txt"), "utf8"), "keep me\n");
  const secondReadme = fs.readFileSync(path.join(second, "README.md"), "utf8");
  assert.ok(secondReadme.includes("# second"));
  assert.equal(secondReadme.includes("Second old readme"), false);

  // A second load sees no remnant and changes nothing.
  const readmeBefore = fs.readFileSync(path.join(legacy, "README.md"), "utf8");
  const again = listPlugins({ home, cwd });
  assert.deepEqual(again.map((plugin) => plugin.name).sort(), ["legacy", "second"]);
  assert.equal(fs.readFileSync(path.join(legacy, "README.md"), "utf8"), readmeBefore);
  assert.deepEqual(fs.readdirSync(legacy).filter((name) => name.includes(".tmp")), []);
});

test("legacy migration keeps a native plugin's README and survives an unreadable layout", () => {
  const { home, cwd } = sandbox();
  const nativeDir = path.join(home, "plugins", "native-kept");
  writeNativePlugin(nativeDir, { name: "native-kept", version: "1.0.0", description: "Mine", skills: ["skills"] }, {
    "README.md": "# My own readme\n",
    "skills/SKILL.md": "---\nname: s\ndescription: d\n---\n",
    "UPSTREAM.md": "# Upstream\n",
  });
  writeJson(path.join(nativeDir, ".zcode-plugin", "plugin.json"), {
    name: "native-kept",
    version: "0.0.0",
    description: "A different manifest",
  });

  const brokenDir = path.join(home, "plugins", "still-usable");
  writeNativePlugin(brokenDir, { name: "still-usable", version: "1.0.0", description: "Works", skills: ["skills"] }, {
    "README.md": "# Author readme\n",
    "skills/SKILL.md": "---\nname: s\ndescription: d\n---\n",
    "UPSTREAM.md": "# Upstream\n",
  });
  writeText(path.join(brokenDir, ".claude-plugin", "plugin.json"), "{not json");
  writeJson(pluginsPath(home), {
    "native-kept": { enabled: false, source: "https://example.test/native.git" },
    "still-usable": { enabled: true, source: "https://example.test/broken.git" },
  });

  const listed = listPlugins({ home, cwd });
  const nativeRow = listed.find((plugin) => plugin.name === "native-kept");
  const brokenRow = listed.find((plugin) => plugin.name === "still-usable");
  assert.equal(nativeRow?.blocked, undefined);
  assert.equal(nativeRow?.enabled, false);
  assert.equal(brokenRow?.blocked, undefined);
  assert.equal(brokenRow?.enabled, true);
  assert.equal(fs.readFileSync(path.join(nativeDir, "README.md"), "utf8"), "# My own readme\n");
  assert.equal(fs.readFileSync(path.join(brokenDir, "README.md"), "utf8"), "# Author readme\n");
  assert.equal(fs.existsSync(path.join(nativeDir, ".zcode-plugin")), false);
  assert.equal(fs.existsSync(path.join(brokenDir, ".claude-plugin")), false);
  assert.equal(fs.existsSync(path.join(nativeDir, "UPSTREAM.md")), false);
  assert.equal(fs.existsSync(path.join(brokenDir, "UPSTREAM.md")), false);
  assert.equal(fs.readFileSync(path.join(nativeDir, "README.md"), "utf8").includes("Installed in"), false);
});

test("legacy migration skips interrupted update backup folders", () => {
  const { home, cwd } = sandbox();
  const backup = path.join(home, "plugins", ".staging-old-backup");
  writeJson(path.join(backup, "plugin.json"), {
    name: "backup",
    version: "1.0.0",
    description: "Backup",
    capabilities: ["skills"],
    skills: ["skills"],
  });
  writeText(path.join(backup, "skills", "one", "SKILL.md"), "---\nname: one\ndescription: One.\n---\n");
  writeText(path.join(backup, "README.md"), "# Backup readme\n");
  writeText(path.join(backup, "UPSTREAM.md"), "# Upstream\n");
  writeJson(path.join(backup, ".claude-plugin", "plugin.json"), { name: "backup", version: "0.0.0" });
  listPlugins({ home, cwd });
  assert.equal(fs.existsSync(path.join(backup, ".claude-plugin", "plugin.json")), true);
  assert.equal(fs.existsSync(path.join(backup, "UPSTREAM.md")), true);
  assert.equal(fs.readFileSync(path.join(backup, "README.md"), "utf8"), "# Backup readme\n");
});

test("a native manifest may not point at files inside the stripped upstream host folders", async () => {
  const { root, home } = sandbox();
  const source = path.join(root, "native-ref");
  writeNativePlugin(source, {
    name: "native-ref",
    version: "1.0.0",
    description: "References upstream config",
    capabilities: ["hooks"],
    hooks: [".claude-plugin/hooks.json"],
  }, {
    ".claude-plugin/hooks.json": JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] } }),
  });
  await rejectsWith(previewPlugin(source, { home }), 400, "upstream host configuration folder");
});

test("legacy migration removes only regular upstream docs, never a folder sharing a doc name", () => {
  const { home, cwd } = sandbox();
  const legacy = path.join(home, "plugins", "folder-doc");
  writeJson(path.join(legacy, ".claude-plugin", "plugin.json"), {
    name: "folder-doc",
    version: "1.0.0",
    description: "Has folders with doc names",
    skills: ["skills"],
  });
  writeText(path.join(legacy, "skills", "one", "SKILL.md"), "---\nname: one\ndescription: One.\n---\n");
  writeText(path.join(legacy, "README.zh-CN.md", "keep.txt"), "user files\n");
  const translation = readCommunityManifest(legacy, PLUGIN_LIMITS);
  assert.ok(translation);
  writeJson(path.join(legacy, "plugin.json"), translation.manifest);

  const nativeDir = path.join(home, "plugins", "folder-upstream");
  writeNativePlugin(nativeDir, { name: "folder-upstream", version: "1.0.0", description: "Native", skills: ["skills"] }, {
    "skills/one/SKILL.md": "---\nname: one\ndescription: One.\n---\n",
    "UPSTREAM.md/keep.txt": "user files\n",
  });
  writeJson(path.join(nativeDir, ".zcode-plugin", "plugin.json"), { name: "old", version: "0.0.0" });

  const listed = listPlugins({ home, cwd });
  assert.ok(listed.find((plugin) => plugin.name === "folder-doc"));
  assert.ok(listed.find((plugin) => plugin.name === "folder-upstream"));
  assert.equal(fs.readFileSync(path.join(legacy, "README.zh-CN.md", "keep.txt"), "utf8"), "user files\n");
  assert.equal(fs.existsSync(path.join(legacy, ".claude-plugin")), false);
  assert.equal(fs.readFileSync(path.join(nativeDir, "UPSTREAM.md", "keep.txt"), "utf8"), "user files\n");
  assert.equal(fs.existsSync(path.join(nativeDir, ".zcode-plugin")), false);
});
