import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  PluginError,
  TreeDigestError,
  digestEntries,
  digestTree,
  installPlugin,
  isRelativeInside,
  isTreeDigest,
  normalizeTreePath,
  previewPlugin,
  validateManifest,
  type TreeDigestEntry,
} from "../src/plugins.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const schemaPath = path.join(repoRoot, "schemas", "plugin.schema.json");
const validatorScript = path.join(repoRoot, "scripts", "validate-plugin.mjs");
const vectorsDir = path.join(repoRoot, "test-vectors", "plugins");
const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // A leftover temp folder must not fail the run.
    }
  }
});

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-plugin-schema-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function writeText(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

function writeJson(file: string, value: unknown): void {
  writeText(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** Creates a file symlink, or a directory junction when a file link is not permitted. */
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

function runValidator(args: string[]): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [validatorScript, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(result.error, undefined, `validator spawn failed: ${String(result.error)}`);
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

interface VectorEntry {
  path: string;
  content: string;
}

interface DigestVector {
  name: string;
  kind: "entries" | "directory" | "reject" | "special";
  entries?: VectorEntry[];
  dir?: string;
  digest?: string;
  reason?: string;
  special?: string;
}

interface VectorFile {
  algorithm: string;
  vectors: DigestVector[];
}

const vectorFile = JSON.parse(
  fs.readFileSync(path.join(vectorsDir, "vectors.json"), "utf8"),
) as VectorFile;

/* -------------------------------------------------------------------------- */
/* JSON Schema agreement with the runtime and the CLI                          */
/* -------------------------------------------------------------------------- */

type JsonSchema = Record<string, unknown>;

function resolveSchemaRef(root: JsonSchema, schema: JsonSchema): JsonSchema {
  const ref = schema.$ref;
  if (typeof ref !== "string") return schema;
  assert.ok(ref.startsWith("#/"), `unsupported $ref ${ref}`);
  let target: unknown = root;
  for (const part of ref.slice(2).split("/")) {
    target = (target as Record<string, unknown>)[part];
  }
  assert.ok(typeof target === "object" && target !== null, `unresolved $ref ${ref}`);
  return target as JsonSchema;
}

/** A small JSON Schema subset checker: only the keywords used by schemas/plugin.schema.json. */
function schemaErrors(root: JsonSchema, value: unknown, schema: JsonSchema = root, at = "$"): string[] {
  const current = resolveSchemaRef(root, schema);
  const errors: string[] = [];
  const type = current.type;
  const matchesType = (input: unknown, name: string): boolean => {
    switch (name) {
      case "object":
        return typeof input === "object" && input !== null && !Array.isArray(input);
      case "array":
        return Array.isArray(input);
      case "string":
        return typeof input === "string";
      case "boolean":
        return typeof input === "boolean";
      case "integer":
        return typeof input === "number" && Number.isInteger(input);
      case "number":
        return typeof input === "number" && Number.isFinite(input);
      case "null":
        return input === null;
      default:
        throw new Error(`unsupported schema type ${name}`);
    }
  };
  if (typeof type === "string" && !matchesType(value, type)) {
    errors.push(`${at}: expected ${type}`);
    return errors;
  }
  if (Array.isArray(type) && !(type as string[]).some((name) => matchesType(value, name))) {
    errors.push(`${at}: expected one of ${(type as string[]).join(", ")}`);
    return errors;
  }
  if (Array.isArray(current.allOf)) {
    for (const branch of current.allOf as JsonSchema[]) {
      errors.push(...schemaErrors(root, value, branch, at));
    }
  }
  // A small `if`/`then` subset: when the condition matches, the consequence must hold too.
  if (current.if !== undefined) {
    const condition = current.if as JsonSchema;
    if (schemaErrors(root, value, condition, at).length === 0 && current.then !== undefined) {
      errors.push(...schemaErrors(root, value, current.then as JsonSchema, at));
    }
  }
  if (Array.isArray(value) && current.contains !== undefined) {
    const wanted = current.contains as JsonSchema;
    if (!value.some((item) => schemaErrors(root, item, wanted, at).length === 0)) {
      errors.push(`${at}: must contain a matching item`);
    }
  }
  if (current.not !== undefined) {
    const branch = current.not as JsonSchema;
    if (typeof value === "string" && typeof branch.pattern === "string") {
      if (new RegExp(branch.pattern).test(value)) errors.push(`${at}: must not match forbidden pattern`);
    }
  }
  if (Array.isArray(current.enum) && !current.enum.includes(value)) {
    errors.push(`${at}: must be one of ${current.enum.map(String).join(", ")}`);
  }
  if (current.const !== undefined && value !== current.const) {
    errors.push(`${at}: must equal ${JSON.stringify(current.const)}`);
  }
  if (typeof value === "number") {
    if (typeof current.minimum === "number" && value < current.minimum) {
      errors.push(`${at}: less than minimum ${current.minimum}`);
    }
    if (typeof current.maximum === "number" && value > current.maximum) {
      errors.push(`${at}: greater than maximum ${current.maximum}`);
    }
  }
  if (typeof value === "string") {
    const length = [...value].length;
    if (typeof current.minLength === "number" && length < current.minLength) {
      errors.push(`${at}: shorter than minLength ${current.minLength}`);
    }
    if (typeof current.maxLength === "number" && length > current.maxLength) {
      errors.push(`${at}: longer than maxLength ${current.maxLength}`);
    }
    if (typeof current.pattern === "string" && !new RegExp(current.pattern).test(value)) {
      errors.push(`${at}: does not match pattern`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof current.maxItems === "number" && value.length > current.maxItems) {
      errors.push(`${at}: more than maxItems ${current.maxItems}`);
    }
    if (current.items !== undefined) {
      const items = current.items as JsonSchema;
      value.forEach((item, index) => {
        errors.push(...schemaErrors(root, item, items, `${at}[${index}]`));
      });
    }
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const object = value as Record<string, unknown>;
    if (Array.isArray(current.required)) {
      for (const key of current.required as string[]) {
        if (!(key in object)) errors.push(`${at}.${key}: required`);
      }
    }
    if (typeof current.maxProperties === "number" && Object.keys(object).length > current.maxProperties) {
      errors.push(`${at}: more than maxProperties ${current.maxProperties}`);
    }
    if (current.propertyNames !== undefined) {
      for (const key of Object.keys(object)) {
        errors.push(...schemaErrors(root, key, current.propertyNames as JsonSchema, `${at}.${key}`));
      }
    }
    const properties = (current.properties ?? {}) as Record<string, JsonSchema>;
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (key in object) {
        errors.push(...schemaErrors(root, object[key], propertySchema, `${at}.${key}`));
      }
    }
    for (const key of Object.keys(object)) {
      if (key in properties) continue;
      const additional = current.additionalProperties;
      if (additional === false) {
        errors.push(`${at}.${key}: additional property not allowed`);
      } else if (typeof additional === "object" && additional !== null) {
        errors.push(
          ...schemaErrors(root, object[key], additional as JsonSchema, `${at}.${key}`),
        );
      }
    }
  }
  return errors;
}

interface InvalidCase {
  label: string;
  manifest: unknown;
  field: string;
  cli?: boolean;
}

const invalidCases: InvalidCase[] = [
  { label: "root array", manifest: [], field: "" },
  { label: "root null", manifest: null, field: "" },
  { label: "missing name", manifest: { version: "1.0.0" }, field: "name" },
  { label: "bad name", manifest: { name: "bad name", version: "1.0.0" }, field: "name", cli: true },
  { label: "leading hyphen name", manifest: { name: "-leading", version: "1.0.0" }, field: "name" },
  { label: "long name", manifest: { name: "a".repeat(65), version: "1.0.0" }, field: "name" },
  { label: "missing version", manifest: { name: "ok" }, field: "version" },
  { label: "empty version", manifest: { name: "ok", version: "" }, field: "version" },
  { label: "long version", manifest: { name: "ok", version: "x".repeat(65) }, field: "version", cli: true },
  { label: "description type", manifest: { name: "ok", version: "1", description: 5 }, field: "description" },
  { label: "description long", manifest: { name: "ok", version: "1", description: "x".repeat(501) }, field: "description" },
  { label: "interface not object", manifest: { name: "ok", version: "1", interface: "nope" }, field: "interface" },
  { label: "interface displayName empty", manifest: { name: "ok", version: "1", interface: { displayName: "  " } }, field: "interface.displayName" },
  { label: "interface displayName long", manifest: { name: "ok", version: "1", interface: { displayName: "x".repeat(241) } }, field: "interface.displayName" },
  { label: "interface brandColor", manifest: { name: "ok", version: "1", interface: { brandColor: "blue" } }, field: "interface.brandColor", cli: true },
  { label: "interface defaultPrompt blank", manifest: { name: "ok", version: "1", interface: { defaultPrompt: "   " } }, field: "interface.defaultPrompt" },
  { label: "interface capabilities type", manifest: { name: "ok", version: "1", interface: { capabilities: "x" } }, field: "interface.capabilities" },
  { label: "interface capabilities count", manifest: { name: "ok", version: "1", interface: { capabilities: new Array(25).fill("x") } }, field: "interface.capabilities" },
  { label: "interface capability empty", manifest: { name: "ok", version: "1", interface: { capabilities: ["ok", ""] } }, field: "interface.capabilities[1]" },
  { label: "interface capability long", manifest: { name: "ok", version: "1", interface: { capabilities: ["x".repeat(121)] } }, field: "interface.capabilities[0]" },
  { label: "mcpServers array", manifest: { name: "ok", version: "1", mcpServers: [] }, field: "mcpServers" },
  { label: "mcpServers entry type", manifest: { name: "ok", version: "1", mcpServers: { srv: "nope" } }, field: "mcpServers.srv", cli: true },
  { label: "capabilities type", manifest: { name: "ok", version: "1", capabilities: "skills" }, field: "capabilities", cli: true },
  { label: "capabilities count", manifest: { name: "ok", version: "1", capabilities: new Array(17).fill("skills") }, field: "capabilities" },
  { label: "capability empty", manifest: { name: "ok", version: "1", capabilities: [""] }, field: "capabilities[0]" },
  { label: "capability long", manifest: { name: "ok", version: "1", capabilities: ["x".repeat(65)] }, field: "capabilities[0]" },
  { label: "skills type", manifest: { name: "ok", version: "1", skills: "skills" }, field: "skills" },
  { label: "skills item type", manifest: { name: "ok", version: "1", skills: [1] }, field: "skills[0]" },
  { label: "skills item empty", manifest: { name: "ok", version: "1", skills: [""] }, field: "skills[0]" },
  { label: "skills item long", manifest: { name: "ok", version: "1", skills: ["x".repeat(201)] }, field: "skills[0]" },
  { label: "skills count", manifest: { name: "ok", version: "1", skills: new Array(33).fill("a") }, field: "skills", cli: true },
  { label: "skills escape", manifest: { name: "ok", version: "1", skills: ["../outside"] }, field: "skills[0]", cli: true },
  { label: "skills deep escape", manifest: { name: "ok", version: "1", skills: ["a/../../b"] }, field: "skills[0]" },
  { label: "skills absolute", manifest: { name: "ok", version: "1", skills: ["/abs"] }, field: "skills[0]", cli: true },
  { label: "commands backslash absolute", manifest: { name: "ok", version: "1", commands: ["\\abs"] }, field: "commands[0]" },
  { label: "hooks drive path", manifest: { name: "ok", version: "1", hooks: ["C:\\guard.json"] }, field: "hooks[0]", cli: true },
  { label: "hooks NUL", manifest: { name: "ok", version: "1", hooks: ["a\u0000b.json"] }, field: "hooks[0]" },
  { label: "agents item type", manifest: { name: "ok", version: "1", agents: ["agents", 2] }, field: "agents[1]" },
  { label: "runtime not object", manifest: { name: "ok", version: "1", capabilities: ["runtime"], runtime: "x" }, field: "runtime" },
  { label: "runtime missing entry", manifest: { name: "ok", version: "1", capabilities: ["runtime"], runtime: { permissions: [] } }, field: "runtime.entry" },
  { label: "runtime entry escape", manifest: { name: "ok", version: "1", capabilities: ["runtime"], runtime: { entry: "../x.mjs" } }, field: "runtime.entry" },
  { label: "runtime entry absolute", manifest: { name: "ok", version: "1", capabilities: ["runtime"], runtime: { entry: "/abs/x.mjs" } }, field: "runtime.entry" },
  { label: "runtime bad engine", manifest: { name: "ok", version: "1", capabilities: ["runtime"], runtime: { entry: "index.mjs", engine: "python" } }, field: "runtime.engine" },
  { label: "runtime unknown permission", manifest: { name: "ok", version: "1", capabilities: ["runtime"], runtime: { entry: "index.mjs", permissions: ["root:all"] } }, field: "runtime.permissions[0]" },
  { label: "runtime permission type", manifest: { name: "ok", version: "1", capabilities: ["runtime"], runtime: { entry: "index.mjs", permissions: [1] } }, field: "runtime.permissions[0]" },
  { label: "runtime config nested value", manifest: { name: "ok", version: "1", capabilities: ["runtime"], runtime: { entry: "index.mjs", config: { nested: { a: 1 } } } }, field: "runtime.config.nested" },
  { label: "runtime config secret key", manifest: { name: "ok", version: "1", capabilities: ["runtime"], runtime: { entry: "index.mjs", config: { apiKey: "x" } } }, field: "runtime.config.apiKey" },
  { label: "runtime config token key", manifest: { name: "ok", version: "1", capabilities: ["runtime"], runtime: { entry: "index.mjs", config: { auth_token: "x" } } }, field: "runtime.config.auth_token" },
  { label: "runtime config long string", manifest: { name: "ok", version: "1", capabilities: ["runtime"], runtime: { entry: "index.mjs", config: { note: "x".repeat(1001) } } }, field: "runtime.config.note" },
  { label: "runtime timeout low", manifest: { name: "ok", version: "1", capabilities: ["runtime"], runtime: { entry: "index.mjs", timeoutMs: 10 } }, field: "runtime.timeoutMs" },
  { label: "runtime timeout high", manifest: { name: "ok", version: "1", capabilities: ["runtime"], runtime: { entry: "index.mjs", timeoutMs: 999999 } }, field: "runtime.timeoutMs" },
  { label: "runtime without capability", manifest: { name: "ok", version: "1", capabilities: ["skills"], runtime: { entry: "index.mjs" } }, field: "capabilities" },
];

const validCases: unknown[] = [
  { name: "hello", version: "0.1.0" },
  { name: "a", version: "x", description: "" },
  {
    name: "hello",
    version: "0.1.0",
    description: "A minimal plugin: one MCP server, one skill, one command, one hook.",
    mcpServers: {
      hello: {
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-everything"],
        env: { LOG_LEVEL: "info" },
      },
    },
    skills: ["skills"],
    commands: ["commands"],
    agents: ["agents"],
    hooks: ["hooks/hooks.json"],
  },
  {
    name: "deploy-helper",
    version: "1.0.0",
    interface: {
      displayName: "Deploy helper",
      shortDescription: "Ship the app",
      description: "Longer words about deployment.",
      category: "developer-tools",
      capabilities: ["deploy", "inspect", "deploy"],
      defaultPrompt: "Review the last deployment and report anything off.",
      composerIcon: "https://example.test/icon.png",
      logo: "https://example.test/logo.png",
      brandColor: "#3366ff",
      developerName: "Example Co",
      unknownFutureField: "ignored",
    },
    futureTopLevel: { nested: true },
  },
  {
    name: "single-skill",
    version: "0.0.0",
    capabilities: ["skills"],
    skills: ["."],
  },
  {
    name: "paths",
    version: "1",
    capabilities: ["skills", "network", "skills"],
    skills: ["skills", "a\\b", "a//b"],
  },
  {
    name: "rt-demo",
    version: "1.0.0",
    capabilities: ["runtime"],
    runtime: {
      entry: "dist/index.mjs",
      engine: "node",
      permissions: ["tools:register", "events:read", "config:read"],
      config: { greetingPrefix: "hello", retries: 2, verbose: false },
      timeoutMs: 5000,
    },
  },
];

test("plugin schema: valid and invalid manifests agree with validateManifest and the validator CLI", () => {
  const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8")) as JsonSchema;
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");

  for (const manifest of validCases) {
    assert.doesNotThrow(() => validateManifest(manifest), `runtime rejected valid manifest ${JSON.stringify(manifest)}`);
    assert.deepEqual(schemaErrors(schema, manifest), [], `schema rejected valid manifest ${JSON.stringify(manifest)}`);
  }

  for (const item of invalidCases) {
    const errors = schemaErrors(schema, item.manifest);
    assert.ok(errors.length > 0, `schema accepted invalid manifest (${item.label})`);
    const schemaAt = item.field === "" ? "$" : `$.${item.field}`;
    assert.ok(
      errors.some((error) => error.startsWith(`${schemaAt}:`)),
      `schema error path should name ${schemaAt} for ${item.label}: ${errors.join("; ")}`,
    );
    assert.throws(
      () => validateManifest(item.manifest),
      (err: unknown) => {
        assert.ok(err instanceof PluginError, `${item.label}: expected PluginError`);
        if (item.field === "") {
          assert.match(err.message, /JSON object/);
        } else {
          assert.ok(
            err.message.includes(JSON.stringify(item.field)),
            `${item.label}: expected ${JSON.stringify(item.field)} in ${err.message}`,
          );
        }
        return true;
      },
      `runtime accepted invalid manifest (${item.label})`,
    );
  }

  // Unknown fields stay compatible: both runtime and schema accept them, and the CLI warns.
  const unknownDir = tmpDir("unknown");
  writeJson(path.join(unknownDir, "plugin.json"), {
    name: "future",
    version: "1.0.0",
    futureField: true,
    interface: { displayName: "Future", unknownInterfaceField: 1 },
  });
  const runtime = validateManifest({
    name: "future",
    version: "1.0.0",
    futureField: true,
    interface: { displayName: "Future", unknownInterfaceField: 1 },
  });
  assert.deepEqual(runtime, { name: "future", version: "1.0.0", interface: { displayName: "Future" } });
  const unknownRun = runValidator([unknownDir, "--json"]);
  assert.equal(unknownRun.status, 0, unknownRun.stderr);
  const unknownResult = JSON.parse(unknownRun.stdout) as {
    ok: boolean;
    diagnostics: Array<{ severity: string; path: string; message: string }>;
  };
  assert.equal(unknownResult.ok, true);
  assert.ok(unknownResult.diagnostics.some((d) => d.severity === "warning" && d.path === "futureField"));
  assert.ok(
    unknownResult.diagnostics.some(
      (d) => d.severity === "warning" && d.path === "interface.unknownInterfaceField",
    ),
  );

  // Validator CLI agrees on the invalid cases selected for spawn cost.
  for (const item of invalidCases.filter((entry) => entry.cli === true)) {
    const dir = tmpDir("invalid");
    writeJson(path.join(dir, "plugin.json"), item.manifest);
    const run = runValidator([path.join(dir, "plugin.json"), "--json"]);
    assert.equal(run.status, 1, `${item.label}: expected exit 1, got ${run.status}: ${run.stderr}`);
    const result = JSON.parse(run.stdout) as {
      ok: boolean;
      diagnostics: Array<{ severity: string; path: string; message: string }>;
    };
    assert.equal(result.ok, false);
    assert.ok(
      result.diagnostics.some((d) => d.severity === "error" && d.path === item.field),
      `${item.label}: expected error path ${JSON.stringify(item.field)} in ${JSON.stringify(result.diagnostics)}`,
    );
    assert.ok(
      result.diagnostics
        .filter((d) => d.severity === "error")
        .every((d) => d.message.trim().length > 0),
      `${item.label}: every error needs an actionable message`,
    );
  }

  for (const manifest of validCases.slice(0, 5)) {
    const dir = tmpDir("valid-cli");
    writeJson(path.join(dir, "plugin.json"), manifest);
    const run = runValidator([dir, "--json"]);
    assert.equal(run.status, 0, `valid manifest rejected by CLI: ${run.stderr}`);
    const result = JSON.parse(run.stdout) as { ok: boolean; diagnostics: unknown[] };
    assert.equal(result.ok, true);
    assert.equal(
      (result.diagnostics as Array<{ severity: string }>).filter((d) => d.severity === "error").length,
      0,
    );
  }
});

test("plugin schema: path, name and colour patterns match runtime rules", () => {
  const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8")) as JsonSchema;
  const defs = schema.$defs as Record<string, JsonSchema>;
  const pathPattern = new RegExp(String(defs.relativePath.pattern));
  const samples = [
    "skills",
    ".",
    "a/b",
    "a\\b",
    "a//b",
    "a/./b",
    "a..b",
    "a/..b",
    "a/..",
    "..",
    "../x",
    "a/../b",
    "/abs",
    "\\abs",
    "C:x",
    "C:\\x",
    "C:/x",
    "a\u0000b",
    "",
  ];
  for (const sample of samples) {
    assert.equal(
      pathPattern.test(sample),
      isRelativeInside(sample),
      `path pattern disagrees with isRelativeInside for ${JSON.stringify(sample)}`,
    );
  }

  const namePattern = new RegExp(String((schema.properties as Record<string, JsonSchema>).name.pattern));
  for (const sample of ["a", "hello-world_1.2", "-leading", "bad name", "", "a".repeat(64), "a".repeat(65), ".hidden"]) {
    let runtimeAccepted = true;
    try {
      validateManifest({ name: sample, version: "1" });
    } catch {
      runtimeAccepted = false;
    }
    assert.equal(namePattern.test(sample), runtimeAccepted, `name pattern disagrees with runtime for ${JSON.stringify(sample)}`);
  }
  for (const sample of ["a", "hello-world_1.2", "A9", "a".repeat(64)]) {
    assert.equal(namePattern.test(sample), true, sample);
  }
  for (const sample of ["-leading", "bad name", "", "a".repeat(65), ".hidden"]) {
    assert.equal(namePattern.test(sample), false, sample);
  }

  const brandColor = String(
    (((schema.properties as Record<string, JsonSchema>).interface as JsonSchema).properties as Record<string, JsonSchema>)
      .brandColor.pattern,
  );
  const colorPattern = new RegExp(brandColor);
  for (const sample of ["#fff", "#3366ff", "#12345678"]) assert.equal(colorPattern.test(sample), true, sample);
  for (const sample of ["blue", "#12", "3366ff", "#123456789"]) assert.equal(colorPattern.test(sample), false, sample);
});

/* -------------------------------------------------------------------------- */
/* sha256-tree-v1 vectors and rejection cases                                  */
/* -------------------------------------------------------------------------- */

test("plugin digest: golden vectors match the TypeScript implementation and the validator CLI", () => {
  assert.equal(vectorFile.algorithm, "sha256-tree-v1");
  const entriesOf = (vector: DigestVector): TreeDigestEntry[] =>
    (vector.entries ?? []).map((entry) => ({ path: entry.path, content: entry.content }));

  for (const vector of vectorFile.vectors) {
    if (vector.kind === "entries") {
      const digest = digestEntries(entriesOf(vector));
      assert.equal(digest, vector.digest, `entries vector ${vector.name}`);
      assert.equal(isTreeDigest(digest), true, `digest format for ${vector.name}`);
      // Input order must not matter.
      assert.equal(digestEntries([...entriesOf(vector)].reverse()), digest, `order independence ${vector.name}`);
    } else if (vector.kind === "directory") {
      assert.ok(vector.dir !== undefined && vector.digest !== undefined);
      const dir = path.join(vectorsDir, vector.dir);
      const digest = digestTree(dir);
      assert.equal(digest, vector.digest, `directory vector ${vector.name}`);
      const run = runValidator([dir, "--digest", vector.digest, "--json"]);
      assert.equal(run.status, 0, `${vector.name}: CLI rejected expected digest: ${run.stderr}`);
      const result = JSON.parse(run.stdout) as { ok: boolean; digest: string };
      assert.equal(result.ok, true);
      assert.equal(result.digest, vector.digest);
    } else if (vector.kind === "reject") {
      assert.ok(vector.reason !== undefined);
      assert.throws(
        () => digestEntries(entriesOf(vector)),
        (err: unknown) => {
          assert.ok(err instanceof TreeDigestError, `expected TreeDigestError for ${vector.name}`);
          assert.match(err.message, new RegExp(vector.reason as string, "i"));
          return true;
        },
        `vector ${vector.name} should be rejected`,
      );
    } else if (vector.kind === "special") {
      // Exercised against a real file-system link below; the vector names the expected refusal.
      assert.equal(vector.special, "symlink");
      assert.ok(vector.reason !== undefined);
    }
  }

  const emptyDigest = vectorFile.vectors.find((vector) => vector.name === "empty-tree")?.digest;
  assert.ok(emptyDigest !== undefined);
  const emptyDir = tmpDir("empty");
  assert.equal(digestTree(emptyDir), emptyDigest, "an empty directory hashes no entries");
  fs.mkdirSync(path.join(emptyDir, "nested", "empty"), { recursive: true });
  assert.equal(digestTree(emptyDir), emptyDigest, "empty folders carry no file entries");
});

test("plugin digest: nested fixture is deterministic regardless of file creation order", () => {
  const nestedVector = vectorFile.vectors.find((vector) => vector.name === "nested-directory");
  assert.ok(nestedVector?.digest !== undefined && nestedVector.dir !== undefined);
  const source = path.join(vectorsDir, nestedVector.dir);
  const copy = tmpDir("nested-copy");
  const files = ["empty.txt", "nested-unicode/café.txt", "plugin.json", "a/b/deep.txt"];
  for (const rel of files) {
    writeText(path.join(copy, ...rel.split("/")), fs.readFileSync(path.join(source, ...rel.split("/")), "utf8"));
  }
  assert.equal(digestTree(copy), nestedVector.digest);
});

test("plugin digest: path normalization and unsafe paths are refused", () => {
  assert.equal(normalizeTreePath("a\\b.txt"), "a/b.txt");
  assert.equal(normalizeTreePath("cafe\u0301.txt"), "café.txt");
  assert.equal(normalizeTreePath("nested/file.txt"), "nested/file.txt");
  for (const bad of ["", "/abs", "\\abs", "C:\\x", "C:/x", "..", "../x", "a/../b", "a/./b", "a//b", "a\u0000b"]) {
    assert.throws(() => normalizeTreePath(bad), TreeDigestError, `should refuse ${JSON.stringify(bad)}`);
  }
  assert.throws(
    () => digestEntries([{ path: "a.txt", content: "1" }, { path: "a.txt", content: "1" }]),
    /collide/,
  );
  assert.throws(
    () => digestEntries([{ path: "a\\b.txt", content: "1" }, { path: "a/b.txt", content: "1" }]),
    /collide/,
  );
  assert.equal(isTreeDigest(`sha256-tree-v1:${"0".repeat(64)}`), true);
  assert.equal(isTreeDigest(`sha256-tree-v1:${"0".repeat(63)}`), false);
  assert.equal(isTreeDigest(`sha256-tree-v1:${"A".repeat(64)}`), false);
  assert.equal(isTreeDigest("938f82d49792fb0eade86b8e59aaf33d1081abeac1177b517b2992b35acc5061"), false);
});

test("plugin digest: symbolic links, junctions and non-directory roots are refused", (t) => {
  const root = tmpDir("links");
  const target = path.join(root, "target");
  fs.mkdirSync(target, { recursive: true });
  writeText(path.join(target, "secret.txt"), "secret\n");
  writeText(path.join(root, "plugin.json"), JSON.stringify({ name: "linked", version: "1.0.0" }));
  const link = path.join(root, "link");
  if (!makeLink(target, link, "directory")) {
    t.skip("this account cannot create directory links");
    return;
  }
  try {
    assert.throws(
      () => digestTree(root),
      (err: unknown) => {
        assert.ok(err instanceof TreeDigestError);
        assert.match(err.message, /symbolic link|junction/i);
        return true;
      },
    );
    const run = runValidator([root, "--json"]);
    assert.equal(run.status, 1, "validator must refuse a tree with a link");
    const result = JSON.parse(run.stdout) as {
      ok: boolean;
      diagnostics: Array<{ severity: string; source: string; message: string }>;
    };
    assert.equal(result.ok, false);
    assert.ok(
      result.diagnostics.some(
        (d) => d.severity === "error" && d.source === "tree" && /symbolic link|junction/i.test(d.message),
      ),
    );
  } finally {
    fs.rmSync(link, { recursive: true, force: true });
  }

  const linkRoot = path.join(tmpDir("link-root"), "as-plugin");
  const plainDir = tmpDir("plain-root");
  if (makeLink(plainDir, linkRoot, "directory")) {
    try {
      assert.throws(() => digestTree(linkRoot), /symbolic link|junction/i);
    } finally {
      fs.rmSync(linkRoot, { recursive: true, force: true });
    }
  }
});

/* -------------------------------------------------------------------------- */
/* validator CLI contract                                                      */
/* -------------------------------------------------------------------------- */

test("validate-plugin CLI: exit codes, JSON output, digest checks and actionable diagnostics", () => {
  const basicDir = path.join(vectorsDir, "basic");
  const basicVector = vectorFile.vectors.find((vector) => vector.name === "basic-directory");
  assert.ok(basicVector?.digest !== undefined);

  const ok = runValidator([basicDir, "--json"]);
  assert.equal(ok.status, 0, ok.stderr);
  const okBody = JSON.parse(ok.stdout) as {
    ok: boolean;
    kind: string;
    digest: string;
    manifest: { name: string };
    diagnostics: Array<{ severity: string }>;
  };
  assert.equal(okBody.ok, true);
  assert.equal(okBody.kind, "directory");
  assert.equal(okBody.digest, basicVector.digest);
  assert.equal(okBody.manifest.name, "vector-basic");
  assert.equal(okBody.diagnostics.filter((d) => d.severity === "error").length, 0);

  const text = runValidator([basicDir]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /ok:/);
  assert.match(text.stdout, new RegExp(basicVector.digest.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  const matching = runValidator([basicDir, "--digest", basicVector.digest, "--json"]);
  assert.equal(matching.status, 0, matching.stderr);

  const wrongDigest = `sha256-tree-v1:${"0".repeat(64)}`;
  const mismatch = runValidator([basicDir, "--digest", wrongDigest, "--json"]);
  assert.equal(mismatch.status, 1);
  const mismatchBody = JSON.parse(mismatch.stdout) as {
    ok: boolean;
    diagnostics: Array<{ severity: string; source: string; message: string }>;
  };
  assert.equal(mismatchBody.ok, false);
  const digestError = mismatchBody.diagnostics.find((d) => d.severity === "error" && d.source === "digest");
  assert.ok(digestError, "digest mismatch needs a digest diagnostic");
  assert.ok(digestError.message.includes(wrongDigest) && digestError.message.includes(basicVector.digest));

  const missingManifest = tmpDir("missing-manifest");
  const missingRun = runValidator([missingManifest, "--json"]);
  assert.equal(missingRun.status, 1);
  const missingBody = JSON.parse(missingRun.stdout) as {
    diagnostics: Array<{ severity: string; path: string; message: string }>;
  };
  assert.ok(
    missingBody.diagnostics.some(
      (d) => d.severity === "error" && d.path === "" && /missing/i.test(d.message),
    ),
  );

  // A declared folder that does not exist is a warning, not an error: runtime ignores it too.
  const warnDir = tmpDir("warn-target");
  writeJson(path.join(warnDir, "plugin.json"), {
    name: "warn-target",
    version: "1.0.0",
    skills: ["skills"],
  });
  const warnRun = runValidator([warnDir, "--json"]);
  assert.equal(warnRun.status, 0, warnRun.stderr);
  const warnBody = JSON.parse(warnRun.stdout) as {
    diagnostics: Array<{ severity: string; path: string; message: string }>;
  };
  assert.ok(
    warnBody.diagnostics.some(
      (d) => d.severity === "warning" && d.path === "skills[0]" && /does not exist/i.test(d.message),
    ),
  );

  // Usage and input errors are exit 2.
  assert.equal(runValidator([]).status, 2);
  const missingArgsJson = runValidator(["--json"]);
  assert.equal(missingArgsJson.status, 2);
  const missingArgsBody = JSON.parse(missingArgsJson.stdout) as { ok: boolean; error: string };
  assert.equal(missingArgsBody.ok, false);
  assert.match(missingArgsBody.error, /missing/i);
  assert.equal(runValidator([basicDir, "--unknown-option"]).status, 2);
  assert.equal(runValidator([basicDir, "--digest", "not-a-digest"]).status, 2);
  assert.equal(runValidator([path.join(vectorsDir, "does-not-exist")]).status, 2);
  assert.equal(runValidator([path.join(basicDir, "plugin.json"), "--digest", basicVector.digest]).status, 2);

  // A manifest file can be validated on its own.
  const manifestOnly = runValidator([path.join(basicDir, "plugin.json"), "--json"]);
  assert.equal(manifestOnly.status, 0, manifestOnly.stderr);
  const manifestBody = JSON.parse(manifestOnly.stdout) as { ok: boolean; kind: string; digest?: string };
  assert.equal(manifestBody.ok, true);
  assert.equal(manifestBody.kind, "manifest");
  assert.equal(manifestBody.digest, undefined);

  const badManifestFile = path.join(tmpDir("bad-manifest-file"), "plugin.json");
  writeText(badManifestFile, "{not json");
  const badRun = runValidator([badManifestFile, "--json"]);
  assert.equal(badRun.status, 1);
  const badBody = JSON.parse(badRun.stdout) as {
    diagnostics: Array<{ severity: string; message: string }>;
  };
  assert.ok(badBody.diagnostics.some((d) => d.severity === "error" && /invalid JSON/i.test(d.message)));
});

/* -------------------------------------------------------------------------- */
/* plugin integration                                                          */
/* -------------------------------------------------------------------------- */

test("plugin preview exposes the versioned contentDigest without changing the legacy digest", async () => {
  const root = tmpDir("preview");
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  const source = path.join(root, "source");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  writeJson(path.join(source, "plugin.json"), {
    name: "digest-demo",
    version: "1.0.0",
    skills: ["skills"],
  });
  writeText(path.join(source, "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: Demo.\n---\nBody.\n");

  const preview = await previewPlugin(source, { home, cwd });
  assert.match(preview.digest, /^[0-9a-f]{64}$/);
  assert.equal(preview.contentDigest, digestTree(source));
  assert.equal(
    preview.contentDigest,
    digestEntries(
      preview.files.map((rel) => ({
        path: rel,
        content: fs.readFileSync(path.join(source, ...rel.split("/"))),
      })),
    ),
  );
  assert.equal(isTreeDigest(preview.contentDigest), true);
  assert.notEqual(preview.contentDigest, preview.digest);

  // Existing preview/install digest contract stays intact.
  const installed = await installPlugin(source, { home, cwd, expectDigest: preview.digest });
  assert.deepEqual(installed, { name: "digest-demo" });
  assert.ok(fs.existsSync(path.join(home, "plugins", "digest-demo", "plugin.json")));
});
