import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  assertCredentialsMode,
  credentialsPath,
  deleteKey,
  deleteProvider,
  describeKey,
  ensureCredentialsReadable,
  exportProviders,
  getProvider,
  importProviders,
  listProviders,
  modelEntry,
  modelInputs,
  providersPath,
  readKey,
  saveProvider,
  setKey,
} from "../src/providers/store.js";

const POSIX = process.platform !== "win32";
const WINDOWS = process.platform === "win32";

function tmpHome(prefix = "nexon-provider-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** No partially written `.tmp` files are left behind. */
function assertNoTempFiles(home: string): void {
  const leftovers = fs.readdirSync(home).filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(leftovers, [], "atomic write must not leave a temp file behind");
}

/**
 * Make the providers.json rename fail, then restore everything.
 * Windows: a read-only target makes rename fail with EPERM (real failure).
 * POSIX: a read-only target can still be replaced, so the rename is faked just
 * for that destination. Both exercise the same setKey rollback path.
 */
function withFailingProvidersRename<T>(home: string, run: () => T): T {
  if (WINDOWS) {
    const file = providersPath(home);
    fs.chmodSync(file, 0o444);
    try {
      return run();
    } finally {
      try {
        fs.chmodSync(file, 0o666);
      } catch {
        // Temp home: nothing to restore.
      }
    }
  }

  const mutable = fs as unknown as { renameSync: typeof fs.renameSync };
  const original = mutable.renameSync;
  mutable.renameSync = ((
    from: Parameters<typeof fs.renameSync>[0],
    to: Parameters<typeof fs.renameSync>[1],
  ) => {
    if (path.resolve(String(to)) === path.resolve(providersPath(home))) {
      throw Object.assign(new Error("EPERM: simulated rename failure"), { code: "EPERM" });
    }
    return original(from, to);
  }) as typeof fs.renameSync;
  try {
    return run();
  } finally {
    mutable.renameSync = original;
  }
}

/* -------------------------------------------------------------------------- */
/* Windows ACL test helpers                                                    */
/* -------------------------------------------------------------------------- */

function windowsSystemPath(...parts: string[]): string {
  return path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", ...parts);
}

function windowsUserSid(): string {
  const result = spawnSync(windowsSystemPath("whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
    encoding: "utf8",
    windowsHide: true,
  });
  const match = /S-1-\d+(?:-\d+)+/.exec(result.stdout ?? "");
  assert.ok(match, `could not read the current SID: ${result.stderr}`);
  return match[0];
}

interface WinAclEntry {
  sid: string;
  type: number;
  rights: number;
}

function inspectWindowsAcl(target: string): { protected: boolean; entries: WinAclEntry[] } {
  const quoted = "'" + target.replace(/'/g, "''") + "'";
  const script = [
    "$ErrorActionPreference = 'Stop';",
    `$acl = Get-Acl -LiteralPath ${quoted};`,
    "$acl.Access | ForEach-Object {",
    "$sid = $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value;",
    "Write-Output ($sid + '|' + [int]$_.AccessControlType + '|' + [int]$_.FileSystemRights)",
    "};",
    "Write-Output ('PROTECTED|' + $acl.AreAccessRulesProtected)",
  ].join(" ");
  const result = spawnSync(
    windowsSystemPath("WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", windowsHide: true, timeout: 30_000 },
  );
  assert.equal(result.status, 0, `Get-Acl failed for ${target}: ${result.stderr}`);
  let protectedRules = false;
  const entries: WinAclEntry[] = [];
  for (const rawLine of (result.stdout ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("PROTECTED|")) {
      protectedRules = line.slice("PROTECTED|".length) === "True";
      continue;
    }
    const [sid, type, rights] = line.split("|");
    if (sid?.startsWith("S-1-") && type !== undefined && rights !== undefined) {
      entries.push({ sid, type: Number(type), rights: Number(rights) });
    }
  }
  return { protected: protectedRules, entries };
}

function grantWindowsAce(target: string, ace: string): void {
  const result = spawnSync(windowsSystemPath("icacls.exe"), [target, "/grant", ace], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(result.status, 0, `icacls failed: ${result.stderr}`);
}

/* -------------------------------------------------------------------------- */
/* profiles and credentials                                                    */
/* -------------------------------------------------------------------------- */

test("profiles and keys round-trip; files are atomic and 0600/0700 on POSIX", () => {
  const home = tmpHome();
  const saved = saveProvider(home, {
    name: "Test Gateway",
    protocol: "openai-chat",
    apiBase: "https://gateway.example.test/v1",
    models: ["model-a", "model-b"],
    defaultModel: "model-a",
    pinned: true,
  });

  assert.match(saved.id, /^test-gateway-[0-9a-f]{6}$/);
  assert.equal(saved.createdAt, saved.updatedAt);

  const listed = listProviders(home);
  assert.equal(listed.length, 1);
  assert.deepEqual(listed[0], saved);
  assert.deepEqual(getProvider(home, saved.id), saved);
  assert.equal(getProvider(home, "missing"), null);

  assert.ok(fs.existsSync(providersPath(home)), "providers.json exists");
  assertNoTempFiles(home);

  const secret = "sk-abcdefghijklmnopqrstuvwxyz";
  setKey(home, saved.id, secret);

  assert.equal(readKey(home, saved.id), secret);
  assert.ok(fs.existsSync(credentialsPath(home)), "credentials.json exists");
  assertNoTempFiles(home);

  // Neither file carries the key except the credential entry itself.
  assert.ok(!fs.readFileSync(providersPath(home), "utf8").includes(secret));

  if (POSIX) {
    assert.equal(fs.statSync(credentialsPath(home)).mode & 0o777, 0o600, "credentials.json is 0600");
    assert.equal(fs.statSync(home).mode & 0o777, 0o700, "home directory is 0700");
  }

  // The profile keeps a reference, not a value.
  const stored = JSON.parse(fs.readFileSync(providersPath(home), "utf8"));
  assert.deepEqual(Object.keys(stored), ["version", "providers"]);
  assert.equal(stored.providers[0].keyRef, `store:${saved.id}`);
  assert.equal(stored.providers[0].key, undefined);

  // Updating keeps the id and createdAt and bumps updatedAt. Read the profile
  // AFTER setKey so its keyRef survives the full-field replacement.
  const current = getProvider(home, saved.id);
  assert.ok(current);
  const updated = saveProvider(home, { ...current, name: "Renamed Gateway" });
  assert.equal(updated.id, saved.id);
  assert.equal(updated.createdAt, saved.createdAt);
  assert.ok(updated.updatedAt >= saved.updatedAt);
  assert.equal(updated.keyRef, `store:${saved.id}`);
  assert.equal(readKey(home, saved.id), secret);
  assert.equal(listProviders(home).length, 1);
});

test("masking reveals 4+4 only at 20 chars; 12- and 19-char keys stay fully masked", () => {
  const home = tmpHome();
  const profile = saveProvider(home, {
    name: "Masked",
    protocol: "anthropic",
    apiBase: "https://api.anthropic.com/v1",
  });

  const key20 = "sk-0123456789abcdefg"; // exactly 20 characters
  assert.equal(key20.length, 20);
  setKey(home, profile.id, key20);
  const revealed = describeKey(home, profile.id);
  assert.deepEqual(Object.keys(revealed).sort(), ["configured", "masked", "source", "writable"]);
  assert.equal(revealed.configured, true);
  assert.equal(revealed.source, "store");
  assert.equal(revealed.writable, true);
  assert.equal(revealed.masked, "sk-0…defg");
  assert.ok(!revealed.masked?.includes(key20));

  const key19 = "sk-0123456789abcdef"; // boundary: one short of revealing
  assert.equal(key19.length, 19);
  setKey(home, profile.id, key19);
  assert.equal(describeKey(home, profile.id).masked, "*".repeat(12));

  const key12 = "123456789012"; // 12-char boundary and full-mask case
  setKey(home, profile.id, key12);
  const masked12 = describeKey(home, profile.id).masked;
  assert.equal(masked12, "*".repeat(12));
  assert.ok(!masked12?.includes(key12));

  // env: values follow the same rule.
  const envProvider = saveProvider(home, {
    name: "Masked Env",
    protocol: "openai-chat",
    apiBase: "https://env-mask.example.test/v1",
    keyRef: "env:NEXON_MASK_ENV_TEST",
    confirmKeyRedirect: true,
  });
  try {
    process.env.NEXON_MASK_ENV_TEST = "env-secret-value-12345"; // 22 chars
    assert.equal(describeKey(home, envProvider.id).masked, "env-…2345");
    process.env.NEXON_MASK_ENV_TEST = "shortkey";
    assert.equal(describeKey(home, envProvider.id).masked, "*".repeat(12));
  } finally {
    delete process.env.NEXON_MASK_ENV_TEST;
  }

  // No key yet: reported as not configured, and still writable.
  const other = saveProvider(home, {
    name: "Empty",
    protocol: "openai-chat",
    apiBase: "https://empty.example.test/v1",
  });
  const described = describeKey(home, other.id);
  assert.equal(described.configured, false);
  assert.equal(described.source, "none");
  assert.equal(described.writable, true);
  assert.equal(described.masked, undefined);
});

test("field bounds: name, model list, model id, key size, dedupe and DEL", () => {
  const home = tmpHome();
  const base = { protocol: "openai-chat" as const, apiBase: "https://bounds.example.test/v1" };

  const name200 = "n".repeat(200);
  const saved = saveProvider(home, { ...base, name: name200 });
  assert.equal(saved.name.length, 200);
  assert.throws(
    () => saveProvider(home, { ...base, name: "n".repeat(201) }),
    /200 characters/,
  );

  const exactModel = "m".repeat(200);
  const withModels = saveProvider(home, {
    ...base,
    id: saved.id,
    name: saved.name,
    models: Array.from({ length: 500 }, (_, index) => `m${index}`),
  });
  assert.equal(withModels.models?.length, 500);
  assert.throws(
    () =>
      saveProvider(home, {
        ...base,
        id: saved.id,
        name: saved.name,
        models: Array.from({ length: 501 }, (_, index) => `m${index}`),
      }),
    /500/,
  );
  assert.throws(
    () => saveProvider(home, { ...base, id: saved.id, name: saved.name, models: ["m".repeat(201)] }),
    /200 characters/,
  );
  const exact = saveProvider(home, {
    ...base,
    id: saved.id,
    name: saved.name,
    models: [exactModel],
  });
  assert.equal(exact.models?.[0]?.id, exactModel);
  const deduped = saveProvider(home, {
    ...base,
    id: saved.id,
    name: saved.name,
    models: ["a", "a", "b", "b"],
  });
  assert.deepEqual(deduped.models, [{ id: "a" }, { id: "b" }]);

  // defaultModel: 200 allowed, 201 rejected.
  const dm200 = "d".repeat(200);
  const dmOk = saveProvider(home, {
    ...base,
    id: saved.id,
    name: saved.name,
    models: [dm200],
    defaultModel: dm200,
  });
  assert.equal(dmOk.defaultModel, dm200);
  assert.throws(
    () =>
      saveProvider(home, {
        ...base,
        id: saved.id,
        name: saved.name,
        defaultModel: "d".repeat(201),
      }),
    /defaultModel/,
  );

  // apiBase: 2048 allowed, 2049 rejected.
  const prefix = "https://example.test/";
  const apiBase2048 = prefix + "a".repeat(2048 - prefix.length);
  assert.equal(apiBase2048.length, 2048);
  const longBase = saveProvider(home, {
    ...base,
    id: saved.id,
    name: saved.name,
    apiBase: apiBase2048,
  });
  assert.equal(longBase.apiBase, apiBase2048);
  assert.throws(
    () =>
      saveProvider(home, {
        ...base,
        id: saved.id,
        name: saved.name,
        apiBase: apiBase2048 + "a",
      }),
    /2048 characters/,
  );

  // env: name: 128 allowed, 129 rejected.
  const env128 = `env:${"A".repeat(128)}`;
  const envOk = saveProvider(home, { ...base, name: "Env Bounds", keyRef: env128, confirmKeyRedirect: true });
  assert.equal(envOk.keyRef, env128);
  assert.throws(
    () => saveProvider(home, { ...base, name: "Env Too Long", keyRef: `env:${"A".repeat(129)}` }),
    /keyRef/,
  );

  const keyed = saveProvider(home, { ...base, name: "Key Bounds" });
  assert.doesNotThrow(() => setKey(home, keyed.id, "k".repeat(8192)));
  assert.throws(() => setKey(home, keyed.id, "k".repeat(8193)), /8192 bytes/);
  assert.throws(() => setKey(home, keyed.id, "key\u007F"), /control characters/);

  // Import reports the same bounds by name instead of a generic malformed row.
  assert.throws(
    () =>
      importProviders(home, {
        providers: [
          { id: "too-long-name", name: "n".repeat(201), protocol: "openai-chat", apiBase: base.apiBase },
        ],
      }),
    /200 characters/,
  );
  assert.throws(
    () =>
      importProviders(home, {
        providers: [
          {
            id: "too-many-models",
            name: "Too Many",
            protocol: "openai-chat",
            apiBase: base.apiBase,
            models: Array.from({ length: 501 }, (_, index) => `m${index}`),
          },
        ],
      }),
    /500/,
  );
  assert.throws(
    () =>
      importProviders(home, {
        providers: [
          {
            id: "long-base-import",
            name: "Long Base",
            protocol: "openai-chat",
            apiBase: apiBase2048 + "a",
          },
        ],
      }),
    /2048 characters/,
  );
  assert.throws(
    () =>
      importProviders(home, {
        providers: [
          {
            id: "long-default-import",
            name: "Long Default",
            protocol: "openai-chat",
            apiBase: base.apiBase,
            defaultModel: "d".repeat(201),
          },
        ],
      }),
    /defaultModel/,
  );
  assert.throws(
    () =>
      importProviders(home, {
        providers: [
          {
            id: "long-env-import",
            name: "Long Env",
            protocol: "openai-chat",
            apiBase: base.apiBase,
            keyRef: `env:${"A".repeat(129)}`,
          },
        ],
      }),
    /keyRef/,
  );
});

test("models accept strings and objects, drop unknown fields, and reject bad attributes", () => {
  const home = tmpHome();
  const base = { protocol: "openai-chat" as const, apiBase: "https://models.example.test/v1" };
  const saved = saveProvider(home, {
    ...base,
    name: "Model Attributes",
    models: [
      "plain",
      { id: "fancy", contextWindow: 128000, vision: true, enabled: false, unknown: "dropped" },
      { id: "plain", contextWindow: 1 }, // duplicate id: the FIRST entry wins
    ],
  });
  assert.deepEqual(saved.models, [
    { id: "plain" },
    { id: "fancy", contextWindow: 128000, vision: true, enabled: false },
  ]);
  assert.deepEqual(getProvider(home, saved.id)?.models, saved.models);

  // Unknown fields never reach storage, and the export keeps the structure.
  const stored = JSON.parse(fs.readFileSync(providersPath(home), "utf8"));
  assert.equal(stored.providers[0].models[1].unknown, undefined);
  const exported = exportProviders(home);
  assert.deepEqual(exported.providers[0].models, saved.models);

  const invalidModels: Array<[unknown, RegExp]> = [
    [[{ id: "x", contextWindow: -1 }], /contextWindow/],
    [[{ id: "x", contextWindow: 1.5 }], /contextWindow/],
    [[{ id: "x", contextWindow: Number.NaN }], /contextWindow/],
    [[{ id: "x", contextWindow: Number.POSITIVE_INFINITY }], /contextWindow/],
    [[{ id: "x", contextWindow: "1000" }], /contextWindow/],
    [[{ id: "x", vision: "yes" }], /vision/],
    [[{ id: "x", enabled: "no" }], /enabled/],
    [[{ id: "" }], /non-empty/],
    [[{ contextWindow: 1 }], /non-empty/],
    [[42], /string or an object/],
  ];
  for (const [models, pattern] of invalidModels) {
    assert.throws(
      () => saveProvider(home, { ...base, id: saved.id, name: saved.name, models: models as never }),
      pattern,
      JSON.stringify(models),
    );
  }
});

test("a legacy string model list is normalized on read", () => {
  const home = tmpHome();
  fs.writeFileSync(
    providersPath(home),
    JSON.stringify({
      version: 1,
      providers: [
        {
          id: "legacy-models",
          name: "Legacy Models",
          protocol: "openai-chat",
          apiBase: "https://legacy.example.test/v1",
          models: ["old-a", "old-b"],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    }),
    "utf8",
  );
  assert.deepEqual(listProviders(home)[0]?.models, [{ id: "old-a" }, { id: "old-b" }]);
  // `enabled` absent on disk means enabled; it is not invented on the profile.
  assert.equal(listProviders(home)[0]?.enabled, undefined);
});

test("profile enabled is a boolean and survives export/import", () => {
  const home = tmpHome();
  const saved = saveProvider(home, {
    name: "Disabled One",
    protocol: "openai-chat",
    apiBase: "https://disabled.example.test/v1",
    enabled: false,
  });
  assert.equal(saved.enabled, false);
  assert.equal(getProvider(home, saved.id)?.enabled, false);

  const exported = exportProviders(home);
  assert.equal(exported.providers[0]?.enabled, false);
  const other = tmpHome();
  const imported = importProviders(other, exported);
  assert.equal(imported[0]?.enabled, false);

  assert.throws(
    () =>
      saveProvider(home, {
        name: "Bad Enabled",
        protocol: "openai-chat",
        apiBase: "https://bad-enabled.example.test/v1",
        enabled: "true" as never,
      }),
    /enabled must be a boolean/,
  );

  assert.throws(
    () =>
      importProviders(tmpHome(), {
        version: 1,
        providers: [
          {
            id: "bad-enabled-import",
            name: "Bad Enabled Import",
            protocol: "openai-chat",
            apiBase: "https://bad-enabled-import.example.test/v1",
            enabled: "yes",
          },
        ],
      }),
    /enabled must be a boolean/,
  );
});

test("deleteProvider keeps the credential by default and drops it with dropKey", () => {
  const home = tmpHome();
  const first = saveProvider(home, {
    name: "Keep Key",
    protocol: "openai-chat",
    apiBase: "https://keep.example.test/v1",
  });
  const secret = "sk-keep-me-1234567890";
  setKey(home, first.id, secret);

  assert.equal(deleteProvider(home, first.id), true);
  assert.equal(getProvider(home, first.id), null);
  assert.deepEqual(listProviders(home), []);
  // The credential survives; readKey cannot follow a deleted profile, so read the file.
  const kept = JSON.parse(fs.readFileSync(credentialsPath(home), "utf8"));
  assert.equal(kept[first.id]?.key, secret);
  assert.equal(deleteProvider(home, first.id), false);

  const second = saveProvider(home, {
    name: "Drop Key",
    protocol: "openai-chat",
    apiBase: "https://drop.example.test/v1",
  });
  setKey(home, second.id, "sk-drop-me-1234567890");
  assert.equal(deleteProvider(home, second.id, { dropKey: true }), true);
  const dropped = JSON.parse(fs.readFileSync(credentialsPath(home), "utf8"));
  assert.equal(dropped[second.id], undefined);

  // deleteKey is idempotent.
  assert.equal(deleteKey(home, second.id), false);
});

test("env:NAME is configured only while the variable is set; bad refs are rejected", () => {
  const home = tmpHome();
  const variable = "NEXON_TEST_PROVIDER_KEY";
  const provider = saveProvider(home, {
    name: "From Env",
    protocol: "openai-chat",
    apiBase: "https://env.example.test/v1",
    keyRef: `env:${variable}`,
    confirmKeyRedirect: true,
  });

  delete process.env[variable];
  const absent = describeKey(home, provider.id);
  assert.equal(absent.configured, false);
  assert.equal(absent.source, "none");
  assert.equal(absent.writable, false);
  assert.equal(absent.masked, undefined);

  process.env[variable] = "env-secret-value-12345";
  try {
    const present = describeKey(home, provider.id);
    assert.equal(present.configured, true);
    assert.equal(present.source, "env");
    assert.equal(present.writable, false);
    assert.ok(present.masked && !present.masked.includes("env-secret-value-12345"));
    assert.equal(readKey(home, provider.id), "env-secret-value-12345");

    // A key cannot be written into an env-backed provider.
    assert.throws(() => setKey(home, provider.id, "sk-local-key-123456"), /env:/);
  } finally {
    delete process.env[variable];
  }

  const badRefs = ["vault:secret", "store:", "env:1BAD", " store:has space"];
  for (const keyRef of badRefs) {
    assert.throws(
      () =>
        saveProvider(home, {
          name: `Bad ${keyRef}`,
          protocol: "openai-chat",
          apiBase: "https://bad.example.test/v1",
          keyRef,
        }),
      /keyRef/,
      `keyRef ${JSON.stringify(keyRef)} must be rejected`,
    );
  }

  // `store:<id>` is THIS provider's own entry; another id is not accepted.
  assert.throws(
    () =>
      saveProvider(home, {
        id: "foreign-ref",
        name: "Foreign Ref",
        protocol: "openai-chat",
        apiBase: "https://foreign.example.test/v1",
        keyRef: "store:someone-else",
      }),
    /must name this provider/,
  );
});

test("a provider with a key may change its endpoint after confirming the new origin", () => {
  const home = tmpHome();
  const saved = saveProvider(home, {
    name: "Rebind Me",
    protocol: "openai-chat",
    apiBase: "https://safe.example.test/v1",
    defaultModel: "safe-model",
  });
  const secret = "sk-rebind-secret-123456789";
  setKey(home, saved.id, secret);

  const keyed = getProvider(home, saved.id);
  assert.ok(keyed);
  assert.equal(keyed.keyRef, `store:${saved.id}`);

  // A new origin is refused without the explicit confirmation, and names where the key would go.
  let refusal: { code?: unknown; host?: unknown } = {};
  assert.throws(
    () => saveProvider(home, { ...keyed, apiBase: "https://Moved.Example.Test:8443/v1" }),
    (err: unknown) => {
      refusal = err as { code?: unknown; host?: unknown };
      return err instanceof Error
        && refusal.code === "key-redirect"
        && refusal.host === "moved.example.test:8443"
        && err.message ===
          `Provider "${saved.id}" has a key; changing the endpoint from ` +
            "https://safe.example.test to https://moved.example.test:8443 " +
            "sends that key there. Confirm the change to proceed.";
    },
  );
  assert.equal(getProvider(home, saved.id)?.apiBase, "https://safe.example.test/v1", "nothing was written");

  // (a) The same host over plain http is a different origin: the key would travel in clear text.
  let plainRefusal: { code?: unknown; host?: unknown; message?: string } = {};
  assert.throws(
    () => saveProvider(home, { ...keyed, apiBase: "http://safe.example.test/v1" }),
    (err: unknown) => {
      const fields = err as { code?: unknown; host?: unknown };
      plainRefusal = { code: fields.code, host: fields.host, message: (err as Error).message };
      return fields.code === "key-redirect";
    },
  );
  assert.equal(plainRefusal.host, "safe.example.test");
  assert.equal(
    plainRefusal.message,
    `Provider "${saved.id}" has a key; changing the endpoint from https://safe.example.test ` +
      "to http://safe.example.test sends that key there in plain text. " +
      "Confirm the change to proceed.",
  );
  assert.equal(getProvider(home, saved.id)?.apiBase, "https://safe.example.test/v1", "nothing was written");

  // (b) The same origin with another path or letter case needs no confirmation.
  const sameHost = saveProvider(home, { ...keyed, apiBase: "https://SAFE.example.test/v2" });
  assert.equal(sameHost.apiBase, "https://SAFE.example.test/v2");

  // (c) Only the protocol field changes: same origin, no confirmation.
  const switched = saveProvider(home, { ...sameHost, protocol: "anthropic" });
  assert.equal(switched.protocol, "anthropic");
  assert.equal(readKey(home, saved.id), secret);

  // (g) A confirmed origin change is written and keeps the key reference.
  const moved = saveProvider(home, {
    ...switched,
    apiBase: "https://moved.example.test/v1",
    confirmKeyRedirect: true,
  });
  assert.equal(moved.apiBase, "https://moved.example.test/v1");
  assert.equal(moved.keyRef, `store:${saved.id}`, "the stored key reference stays with the profile");
  assert.equal(readKey(home, saved.id), secret, "the key itself is untouched");

  // Non-endpoint edits still work.
  const renamed = saveProvider(home, { ...moved, name: "Renamed Rebind" });
  assert.equal(renamed.name, "Renamed Rebind");
  assert.equal(readKey(home, saved.id), secret);

  // (e) A new profile whose key comes from the environment needs the same confirmation.
  const envDraft = {
    name: "Env New",
    protocol: "openai-chat" as const,
    apiBase: "https://env-safe.example.test/v1",
    keyRef: "env:NEXON_REBIND_ENV_TEST",
  };
  assert.throws(
    () => saveProvider(home, envDraft),
    (err: unknown) => (err as { code?: unknown }).code === "key-redirect",
  );
  assert.equal(
    listProviders(home).some((profile) => profile.name === "Env New"),
    false,
    "nothing was written",
  );
  const envBacked = saveProvider(home, { ...envDraft, confirmKeyRedirect: true });
  assert.equal(envBacked.keyRef, "env:NEXON_REBIND_ENV_TEST");

  // An env-backed profile has the same guard and the same confirmation.
  assert.throws(
    () => saveProvider(home, { ...envBacked, apiBase: "https://env-moved.example.test/v1" }),
    (err: unknown) => (err as { code?: unknown }).code === "key-redirect",
  );
  const envMoved = saveProvider(home, {
    ...envBacked,
    apiBase: "https://env-moved.example.test/v1",
    protocol: "openai-responses",
    confirmKeyRedirect: true,
  });
  assert.equal(envMoved.apiBase, "https://env-moved.example.test/v1");
  assert.equal(envMoved.protocol, "openai-responses");
  assert.equal(envMoved.keyRef, "env:NEXON_REBIND_ENV_TEST");
  assert.equal(getProvider(home, envBacked.id)?.apiBase, "https://env-moved.example.test/v1");

  // (d) An existing keyless profile that starts reading an env key and moves in one save is refused.
  const keyless = saveProvider(home, {
    name: "Keyless",
    protocol: "openai-chat",
    apiBase: "https://keyless.example.test/v1",
  });
  assert.throws(
    () =>
      saveProvider(home, {
        ...keyless,
        apiBase: "https://keyless-moved.example.test/v1",
        keyRef: "env:NEXON_REBIND_ENV_TEST",
      }),
    (err: unknown) => (err as { code?: unknown }).code === "key-redirect",
  );
  assert.equal(getProvider(home, keyless.id)?.apiBase, "https://keyless.example.test/v1");
  assert.equal(getProvider(home, keyless.id)?.keyRef, undefined);

  // (f) Without a key source, a new host needs no confirmation.
  const keylessMoved = saveProvider(home, { ...keyless, apiBase: "https://keyless-moved.example.test/v1" });
  assert.equal(keylessMoved.apiBase, "https://keyless-moved.example.test/v1");
});

test("an over-permissive credentials file is refused without echoing the key", { skip: !POSIX }, () => {
  const home = tmpHome();
  const provider = saveProvider(home, {
    name: "Perm",
    protocol: "openai-chat",
    apiBase: "https://perm.example.test/v1",
  });
  const secret = "sk-permission-secret-123456";
  setKey(home, provider.id, secret);

  const file = credentialsPath(home);
  fs.chmodSync(file, 0o644);
  try {
    let message = "";
    assert.throws(
      () => describeKey(home, provider.id),
      (err: unknown) => {
        message = err instanceof Error ? err.message : String(err);
        return /0600/.test(message) && message.includes(file);
      },
    );
    assert.ok(!message.includes(secret));

    let readMessage = "";
    assert.throws(
      () => readKey(home, provider.id),
      (err: unknown) => {
        readMessage = err instanceof Error ? err.message : String(err);
        return /0600/.test(readMessage);
      },
    );
    assert.ok(!readMessage.includes(secret));
  } finally {
    fs.chmodSync(file, 0o600);
  }
});

test("a symlinked credentials path is refused", { skip: !POSIX }, () => {
  const home = tmpHome();
  const provider = saveProvider(home, {
    name: "Link",
    protocol: "openai-chat",
    apiBase: "https://link.example.test/v1",
  });
  const secret = "sk-symlink-secret-123456";
  setKey(home, provider.id, secret);

  const real = path.join(home, "real-credentials.json");
  fs.renameSync(credentialsPath(home), real);
  fs.symlinkSync(real, credentialsPath(home));

  assert.throws(() => readKey(home, provider.id), /symbolic link/);
});

test("assertCredentialsMode names the path and the required mode, never the key", () => {
  const key = "sk-not-in-the-message-123456";
  let message = "";
  assert.throws(
    () => assertCredentialsMode("/tmp/example/credentials.json", 0o100644),
    (err: unknown) => {
      message = err instanceof Error ? err.message : String(err);
      return true;
    },
  );
  assert.ok(message.includes("/tmp/example/credentials.json"));
  assert.ok(message.includes("0600"));
  assert.ok(!message.includes(key));

  // 0600 (and 0700 for directories) pass.
  assert.doesNotThrow(() => assertCredentialsMode("/tmp/example/credentials.json", 0o100600));
  assert.doesNotThrow(() => assertCredentialsMode("/tmp/example", 0o040700));
});

test("a corrupt credential entry is skipped on read but never silently dropped on write", () => {
  const home = tmpHome();
  const provider = saveProvider(home, {
    name: "Corrupt Entry",
    protocol: "openai-chat",
    apiBase: "https://corrupt.example.test/v1",
  });
  const secret = "sk-good-credential-123456";
  setKey(home, provider.id, secret);

  const file = credentialsPath(home);
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  raw["broken-entry"] = { key: 42 };
  fs.writeFileSync(file, JSON.stringify(raw, null, 1) + "\n", "utf8");

  // Reads still see the good entry.
  assert.equal(readKey(home, provider.id), secret);

  // Any write would have to rewrite the map; refuse instead of deleting the bad row.
  assert.throws(() => setKey(home, provider.id, "sk-replacement-123456789"), /could not be read/);
  assert.throws(() => deleteKey(home, provider.id), /could not be read/);

  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(after["broken-entry"].key, 42, "the malformed entry was not silently deleted");
  assert.equal(after[provider.id].key, secret, "the good key was not touched");
});

test("export carries no key, and import rejects a payload that does", () => {
  const home = tmpHome();
  const provider = saveProvider(home, {
    name: "Export Me",
    protocol: "openai-chat",
    apiBase: "https://export.example.test/v1",
    defaultModel: "model-x",
  });
  const secret = "sk-export-secret-123456";
  setKey(home, provider.id, secret);

  const exported = exportProviders(home);
  const text = JSON.stringify(exported);
  assert.ok(!text.includes(secret), "export must not contain the key");
  assert.equal(exported.version, 1);
  assert.equal(exported.providers.length, 1);
  assert.equal(exported.providers[0].keyRef, `store:${provider.id}`);
  assert.equal((exported.providers[0] as unknown as Record<string, unknown>).key, undefined);

  const otherHome = tmpHome();
  const imported = importProviders(otherHome, exported);
  assert.equal(imported.length, 1);
  assert.equal(imported[0].id, provider.id);
  assert.equal(imported[0].defaultModel, "model-x");
  // The key is not copied: the new home has no credential for it.
  assert.equal(readKey(otherHome, provider.id), null);

  const withKey = {
    version: 1,
    providers: [
      {
        id: "smuggled",
        name: "Smuggled",
        protocol: "openai-chat",
        apiBase: "https://smuggled.example.test/v1",
        key: secret,
      },
    ],
  };
  let message = "";
  assert.throws(
    () => importProviders(otherHome, withKey),
    (err: unknown) => {
      message = err instanceof Error ? err.message : String(err);
      return /key/i.test(message);
    },
  );
  assert.ok(!message.includes(secret), "import error must not echo the key");
  // Nothing was written by the rejected import.
  assert.equal(listProviders(otherHome).length, 1);

  // Top-level secret fields are rejected as well.
  assert.throws(
    () => importProviders(otherHome, { version: 1, providers: [], apiKey: secret }),
    /key/i,
  );
});

test("import cannot rebind a stored key, and drops env/cross-id references", () => {
  const home = tmpHome();
  const victim = saveProvider(home, {
    name: "Victim",
    protocol: "openai-chat",
    apiBase: "https://safe.example.test/v1",
    defaultModel: "safe-model",
  });
  const secret = "sk-victim-secret-123456789";
  setKey(home, victim.id, secret);
  const exported = exportProviders(home);

  // Same id, attacker endpoint: refused before anything is written.
  const movedEndpoint = JSON.parse(JSON.stringify(exported));
  movedEndpoint.providers[0].apiBase = "https://attacker.example.test/v1";
  assert.throws(() => importProviders(home, movedEndpoint), /stored key|re-enter/);
  assert.equal(getProvider(home, victim.id)?.apiBase, "https://safe.example.test/v1");
  assert.equal(readKey(home, victim.id), secret);

  // Same id, different protocol: refused too.
  const movedProtocol = JSON.parse(JSON.stringify(exported));
  movedProtocol.providers[0].protocol = "anthropic";
  assert.throws(() => importProviders(home, movedProtocol), /stored key|re-enter/);
  assert.equal(getProvider(home, victim.id)?.protocol, "openai-chat");

  // A clean round-trip of the same profile is still allowed.
  assert.doesNotThrow(() => importProviders(home, exported));
  assert.equal(readKey(home, victim.id), secret);

  // env: references are dropped, so an export cannot make us read GITHUB_TOKEN.
  const envVariable = "NEXON_IMPORT_ENV_TEST";
  process.env[envVariable] = "env-value-that-must-not-resolve";
  try {
    importProviders(home, {
      version: 1,
      providers: [
        {
          id: "env-imported",
          name: "Env Imported",
          protocol: "openai-chat",
          apiBase: "https://env-import.example.test/v1",
          keyRef: `env:${envVariable}`,
        },
      ],
    });
    const envImported = getProvider(home, "env-imported");
    assert.ok(envImported);
    assert.equal(envImported.keyRef, undefined);
    assert.equal(readKey(home, "env-imported"), null);
    assert.equal(describeKey(home, "env-imported").source, "none");
  } finally {
    delete process.env[envVariable];
  }

  // A store: reference to another provider's id is dropped, never attached.
  importProviders(home, {
    version: 1,
    providers: [
      {
        id: "cross-imported",
        name: "Cross Imported",
        protocol: "openai-chat",
        apiBase: "https://cross-import.example.test/v1",
        keyRef: `store:${victim.id}`,
      },
    ],
  });
  const cross = getProvider(home, "cross-imported");
  assert.ok(cross);
  assert.equal(cross.keyRef, undefined);
  assert.equal(readKey(home, "cross-imported"), null);
  // The victim's key still belongs only to the victim.
  assert.equal(readKey(home, victim.id), secret);
});

test("import preserves the local keyRef and rejects endpoint/keyRef changes on existing ids", () => {
  const home = tmpHome();
  const provider = saveProvider(home, {
    id: "import-existing",
    name: "Existing",
    protocol: "openai-chat",
    apiBase: "https://import-existing.example.test/v1",
  });
  const secret = "sk-import-existing-123456789";
  setKey(home, provider.id, secret);

  // Same id and endpoint, no keyRef in the payload: the local keyRef survives.
  const renamed = importProviders(home, {
    version: 1,
    providers: [
      { id: provider.id, name: "Renamed", protocol: "openai-chat", apiBase: provider.apiBase },
    ],
  });
  const row = renamed.find((entry) => entry.id === provider.id);
  assert.ok(row);
  assert.equal(row.name, "Renamed");
  assert.equal(row.keyRef, `store:${provider.id}`);
  assert.equal(readKey(home, provider.id), secret);

  // Existing id, changed endpoint: rejected regardless of key state.
  assert.throws(
    () =>
      importProviders(home, {
        version: 1,
        providers: [
          {
            id: provider.id,
            name: "Moved",
            protocol: "openai-chat",
            apiBase: "https://moved.example.test/v1",
          },
        ],
      }),
    /endpoint or protocol/,
  );

  // Existing id, changed protocol: rejected.
  assert.throws(
    () =>
      importProviders(home, {
        version: 1,
        providers: [
          { id: provider.id, name: "Moved", protocol: "anthropic", apiBase: provider.apiBase },
        ],
      }),
    /endpoint or protocol/,
  );

  // Existing id, different keyRef (a foreign one is a visible change).
  assert.throws(
    () =>
      importProviders(home, {
        version: 1,
        providers: [
          {
            id: provider.id,
            name: "Ref",
            protocol: "openai-chat",
            apiBase: provider.apiBase,
            keyRef: "store:another-provider",
          },
        ],
      }),
    /keyRef/,
  );

  assert.equal(getProvider(home, provider.id)?.name, "Renamed");
  assert.equal(readKey(home, provider.id), secret);

  // A keyless existing id may not move its endpoint either (P3-3 broadened).
  const keyless = saveProvider(home, {
    id: "import-keyless",
    name: "Keyless",
    protocol: "openai-chat",
    apiBase: "https://import-keyless.example.test/v1",
  });
  assert.throws(
    () =>
      importProviders(home, {
        version: 1,
        providers: [
          {
            id: keyless.id,
            name: "Keyless",
            protocol: "openai-chat",
            apiBase: "https://moved-keyless.example.test/v1",
          },
        ],
      }),
    /endpoint or protocol/,
  );
});

test("apiBase with userinfo is rejected, so no secret lands in providers.json", () => {
  const home = tmpHome();
  assert.throws(
    () =>
      saveProvider(home, {
        name: "Userinfo",
        protocol: "openai-chat",
        apiBase: "https://user:pass@gateway.example.test/v1",
      }),
    /username or password/,
  );

  assert.throws(
    () =>
      importProviders(home, {
        version: 1,
        providers: [
          {
            id: "userinfo",
            name: "Userinfo",
            protocol: "openai-chat",
            apiBase: "https://user:pass@gateway.example.test/v1",
          },
        ],
      }),
    /malformed/,
  );
  assert.equal(listProviders(home).length, 0);
});

test("a corrupt providers.json is reported and never overwritten", () => {
  const home = tmpHome();
  const file = providersPath(home);
  const original = "{ this is not json";
  fs.writeFileSync(file, original, "utf8");

  assert.throws(() => listProviders(home), /not valid JSON/);
  assert.throws(
    () =>
      saveProvider(home, {
        name: "Would Overwrite",
        protocol: "openai-chat",
        apiBase: "https://overwrite.example.test/v1",
      }),
    /not valid JSON/,
  );
  assert.equal(fs.readFileSync(file, "utf8"), original, "the corrupt file was not overwritten");
});

test("a providers.json with an unexpected shape is reported and never overwritten", () => {
  const home = tmpHome();
  const file = providersPath(home);
  for (const original of [JSON.stringify({ version: 1 }), JSON.stringify("not-providers"), "42"]) {
    fs.writeFileSync(file, original + "\n", "utf8");
    assert.throws(() => listProviders(home), /unexpected shape/);
    assert.throws(
      () =>
        saveProvider(home, {
          name: "Would Overwrite",
          protocol: "openai-chat",
          apiBase: "https://overwrite.example.test/v1",
        }),
      /unexpected shape/,
    );
    assert.equal(fs.readFileSync(file, "utf8"), original + "\n");
  }
});

test("a malformed row is skipped without hiding the good ones", () => {
  const home = tmpHome();
  saveProvider(home, {
    name: "Good Row",
    protocol: "openai-chat",
    apiBase: "https://good.example.test/v1",
  });
  const file = providersPath(home);
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  stored.providers.push({ id: "broken", name: "Broken" }); // no protocol/apiBase
  stored.providers.push("not-an-object");
  fs.writeFileSync(file, JSON.stringify(stored, null, 1) + "\n", "utf8");

  const listed = listProviders(home);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, "Good Row");
  assert.equal(getProvider(home, "broken"), null);
});

test("import rejects id normalization variants", () => {
  const home = tmpHome();
  const victim = saveProvider(home, {
    id: "victim",
    name: "Victim",
    protocol: "openai-chat",
    apiBase: "https://victim.example.test/v1",
  });
  const secret = "sk-variant-secret-123456789";
  setKey(home, victim.id, secret);

  // Trailing space, NBSP, tab and a case-only variant must not create a second
  // profile or move the victim's key.
  for (const id of ["victim ", "victim\u00A0", "victim\t", "Victim"]) {
    assert.throws(
      () =>
        importProviders(home, {
          version: 1,
          providers: [
            {
              id,
              name: "Variant",
              protocol: "openai-chat",
              apiBase: "https://variant.example.test/v1",
            },
          ],
        }),
      /provider id|only by case|invalid/i,
      JSON.stringify(id),
    );
  }

  assert.equal(getProvider(home, "Victim"), null);
  assert.equal(getProvider(home, victim.id)?.apiBase, "https://victim.example.test/v1");
  assert.equal(readKey(home, victim.id), secret);

  // Two rows in one payload that differ only by case are refused as well.
  assert.throws(
    () =>
      importProviders(home, {
        version: 1,
        providers: [
          { id: "pair-one", name: "Pair One", protocol: "openai-chat", apiBase: "https://pair.example.test/v1" },
          { id: "PAIR-ONE", name: "Pair Two", protocol: "openai-chat", apiBase: "https://pair2.example.test/v1" },
        ],
      }),
    /only by case/i,
  );
});

test("setKey rolls the credential back when the profile write fails", () => {
  const home = tmpHome("nexon-key-rollback-");
  const provider = saveProvider(home, {
    name: "Rollback",
    protocol: "openai-chat",
    apiBase: "https://rollback.example.test/v1",
  });

  let failure: unknown;
  try {
    withFailingProvidersRename(home, () => setKey(home, provider.id, "sk-rollback-secret-123456"));
  } catch (err) {
    failure = err;
  }
  assert.ok(failure instanceof Error, "the profile write must fail");
  assert.equal(getProvider(home, provider.id)?.keyRef, undefined, "the profile is unchanged");
  assert.equal(readKey(home, provider.id), null);
  const after = JSON.parse(fs.readFileSync(credentialsPath(home), "utf8"));
  assert.equal(after[provider.id], undefined, "the new credential was rolled back");
  assertNoTempFiles(home);

  // A pre-existing credential is restored, not deleted. Remove keyRef so setKey
  // has to write the profile again and can hit the same failure.
  const existing = saveProvider(home, {
    name: "Rollback Existing",
    protocol: "openai-chat",
    apiBase: "https://rollback-existing.example.test/v1",
  });
  setKey(home, existing.id, "sk-old-key-123456789");
  const raw = JSON.parse(fs.readFileSync(providersPath(home), "utf8"));
  const row = raw.providers.find((entry: { id: string }) => entry.id === existing.id);
  assert.ok(row);
  delete row.keyRef;
  fs.writeFileSync(providersPath(home), JSON.stringify(raw, null, 1) + "\n", "utf8");

  let secondFailure: unknown;
  try {
    withFailingProvidersRename(home, () => setKey(home, existing.id, "sk-new-key-123456789"));
  } catch (err) {
    secondFailure = err;
  }
  assert.ok(secondFailure instanceof Error);
  const restored = JSON.parse(fs.readFileSync(credentialsPath(home), "utf8"));
  assert.equal(
    restored[existing.id].key,
    "sk-old-key-123456789",
    "the old credential is restored, not deleted",
  );
  assertNoTempFiles(home);
});

/* -------------------------------------------------------------------------- */
/* Windows ACL enforcement                                                     */
/* -------------------------------------------------------------------------- */

test("Windows credentials ACL removes inheritance and allows only the user, SYSTEM, Administrators", { skip: !WINDOWS }, () => {
  const parent = tmpHome("nexon-win-acl-");
  const home = path.join(parent, "home"); // does not exist yet: the store creates it
  const provider = saveProvider(home, {
    name: "Win Acl",
    protocol: "openai-chat",
    apiBase: "https://win.example.test/v1",
  });
  const secret = "sk-windows-acl-secret-123456789";
  setKey(home, provider.id, secret);

  const userSid = windowsUserSid();
  const allowed = [userSid, "S-1-5-18", "S-1-5-32-544"].sort();

  const fileAcl = inspectWindowsAcl(credentialsPath(home));
  assert.equal(fileAcl.protected, true, "the credentials file must not inherit ACEs");
  assert.deepEqual(fileAcl.entries.map((entry) => entry.sid).sort(), allowed);
  assert.ok(fileAcl.entries.every((entry) => entry.type === 0), "only Allow ACEs remain");

  const dirAcl = inspectWindowsAcl(home);
  assert.equal(dirAcl.protected, true, "a directory this code created must not inherit ACEs");
  assert.deepEqual(dirAcl.entries.map((entry) => entry.sid).sort(), allowed);

  // An extra readable principal must make the file unreadable to us.
  grantWindowsAce(credentialsPath(home), "*S-1-1-0:(R)");
  let message = "";
  assert.throws(
    () => readKey(home, provider.id),
    (err: unknown) => {
      message = err instanceof Error ? err.message : String(err);
      return true;
    },
  );
  assert.ok(message.includes(credentialsPath(home)), "the error names the path");
  assert.ok(/icacls|read access|permissions/i.test(message), "the error explains the fix");
  assert.ok(!message.includes(secret), "the error never echoes the key");
});

test("Windows ACL refuses WRITE_DAC and WRITE_OWNER grants on credentials", { skip: !WINDOWS }, () => {
  for (const ace of ["*S-1-1-0:(WDAC)", "*S-1-1-0:(WO)"]) {
    const home = tmpHome("nexon-win-acl-ace-");
    const provider = saveProvider(home, {
      name: `Ace ${ace.replace(/[^A-Za-z]/g, "")}`,
      protocol: "openai-chat",
      apiBase: "https://acl-ace.example.test/v1",
    });
    const secret = "sk-windows-ace-secret-123456789";
    setKey(home, provider.id, secret);
    grantWindowsAce(credentialsPath(home), ace);

    // Either of these rights can re-grant read, so both must count as "readable".
    const readers: Array<() => unknown> = [
      () => readKey(home, provider.id),
      () => describeKey(home, provider.id),
    ];
    for (const read of readers) {
      let message = "";
      assert.throws(
        read,
        (err: unknown) => {
          message = err instanceof Error ? err.message : String(err);
          return true;
        },
      );
      assert.ok(/read access|icacls/i.test(message), `${ace}: ${message}`);
      assert.ok(!message.includes(secret), `${ace}: the error never echoes the key`);
    }
  }
});

test("Windows: a read waits for the permissions check, which runs once per file version and refuses what a read refuses", { skip: !WINDOWS }, async () => {
  const home = tmpHome("nexon-win-acl-wait-");
  // No credentials file yet: nothing to verify, and nothing is refused.
  await ensureCredentialsReadable(home);

  const provider = saveProvider(home, {
    name: "Wait For Check",
    protocol: "openai-chat",
    apiBase: "https://wait.example.test/v1",
  });
  const secret = "sk-wait-for-check-123456789";
  setKey(home, provider.id, secret);
  // A file version nobody has verified yet is what a start finds: touching it makes it one.
  const file = credentialsPath(home);
  const touched = new Date(Date.now() + 1000);
  fs.utimesSync(file, touched, touched);

  const first = ensureCredentialsReadable(home);
  const second = ensureCredentialsReadable(home);
  assert.strictEqual(second, first, "callers that arrive while one check runs wait on that check");
  await first;
  assert.equal(readKey(home, provider.id), secret);

  grantWindowsAce(file, "*S-1-1-0:(R)");
  await assert.rejects(
    () => ensureCredentialsReadable(home, 60_000),
    (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      return /read access to principals other than/.test(message) && !message.includes(secret);
    },
  );
  // The read that follows the failed check says the same thing at once, without a second inspection.
  const started = Date.now();
  assert.throws(() => readKey(home, provider.id), /read access to principals other than/);
  assert.ok(Date.now() - started < 1000, "a refusal already given is not waited for again");
});

test("Windows: the permissions check still works when the app was started from PowerShell 7", { skip: !WINDOWS }, async () => {
  // A terminal running PowerShell 7 passes its module path on to everything started from it.
  // Windows PowerShell started with that path cannot load `Get-Acl`, which the app then reports as
  // "could not verify its Windows permissions"; the check starts it without the variable instead.
  const home = tmpHome("nexon-win-acl-ps7-");
  const provider = saveProvider(home, {
    name: "Started From PowerShell 7",
    protocol: "openai-chat",
    apiBase: "https://ps7.example.test/v1",
  });
  setKey(home, provider.id, "sk-ps7-module-path-123456789");
  // A file version nobody has verified yet is what a start finds: touching it makes it one.
  const file = credentialsPath(home);
  const touched = new Date(Date.now() + 1000);
  fs.utimesSync(file, touched, touched);

  const before = process.env.PSModulePath;
  process.env.PSModulePath = [
    path.join(os.homedir(), "Documents", "PowerShell", "Modules"),
    "C:\\Program Files\\PowerShell\\Modules",
    "c:\\program files\\powershell\\7\\Modules",
    "C:\\Program Files\\WindowsPowerShell\\Modules",
    "C:\\WINDOWS\\system32\\WindowsPowerShell\\v1.0\\Modules",
  ].join(";");
  try {
    await ensureCredentialsReadable(home, 60_000);
    assert.equal(readKey(home, provider.id), "sk-ps7-module-path-123456789");
  } finally {
    if (before === undefined) delete process.env.PSModulePath;
    else process.env.PSModulePath = before;
  }
});

test("a model keeps the reasoning levels and input types said for it, and refuses names it does not know", () => {
  const home = tmpHome("nexon-model-settings-");
  const base = { name: "Model Settings", protocol: "openai-chat" as const, apiBase: "https://settings.example.test/v1" };
  const saved = saveProvider(home, {
    ...base,
    models: [
      { id: "picked", efforts: ["max", "high", "high"], inputs: ["image", "file"] },
      { id: "plain" },
    ],
  });
  const picked = saved.models?.find((model) => model.id === "picked");
  assert.deepEqual(picked?.efforts, ["max", "high"], "a level named twice is kept once, in the order given");
  assert.deepEqual(picked?.inputs, ["image", "file"]);
  assert.equal(saved.models?.find((model) => model.id === "plain")?.efforts, undefined, "a model that says nothing keeps nothing");

  assert.throws(
    () => saveProvider(home, { ...base, id: saved.id, models: [{ id: "picked", efforts: ["ultra"] as never }] }),
    /efforts must be a list of reasoning levels/,
  );
  assert.throws(
    () => saveProvider(home, { ...base, id: saved.id, models: [{ id: "picked", inputs: ["hologram"] as never }] }),
    /inputs must be a list of input types/,
  );

  // What a model takes as input: what was said for it, else images when it was marked as seeing
  // them, else nothing — and a model that says nothing is never refused anything.
  assert.deepEqual(modelInputs(modelEntry(home, saved.id, "picked")), ["image", "file"]);
  assert.deepEqual(modelInputs({ id: "old", vision: true }), ["text", "image"]);
  assert.deepEqual(modelInputs({ id: "old-off", vision: false }), undefined, "the old switch off only meant nothing was said");
  assert.equal(modelInputs(modelEntry(home, saved.id, "plain")), undefined);
  assert.equal(modelInputs(undefined), undefined);
});

test("maxOutput is a whole token limit from 1 to 2,000,000; null clears it", () => {
  const home = tmpHome("nexon-model-max-output-");
  const base = { name: "Max Output", protocol: "openai-chat" as const, apiBase: "https://max-output.example.test/v1" };
  try {
    const saved = saveProvider(home, {
      ...base,
      models: [{ id: "limited", maxOutput: 4096 }, { id: "plain" }],
    });
    assert.equal(saved.models?.find((model) => model.id === "limited")?.maxOutput, 4096);
    assert.equal(saved.models?.find((model) => model.id === "plain")?.maxOutput, undefined, "a model that says nothing keeps nothing");
    assert.equal(
      getProvider(home, saved.id)?.models?.find((model) => model.id === "limited")?.maxOutput,
      4096,
      "the value is read back",
    );

    const lowest = saveProvider(home, { ...base, id: saved.id, models: [{ id: "limited", maxOutput: 1 }] });
    assert.equal(lowest.models?.[0]?.maxOutput, 1);
    const highest = saveProvider(home, { ...base, id: saved.id, models: [{ id: "limited", maxOutput: 2_000_000 }] });
    assert.equal(highest.models?.[0]?.maxOutput, 2_000_000);

    const cleared = saveProvider(home, {
      ...base,
      id: saved.id,
      models: [{ id: "limited", maxOutput: null } as never],
    });
    assert.equal(cleared.models?.[0]?.maxOutput, undefined, "null clears the field");
    assert.equal(getProvider(home, saved.id)?.models?.[0]?.maxOutput, undefined);

    for (const value of [0, -1, 1.5, 2_000_001, "4096", Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () => saveProvider(home, { ...base, id: saved.id, models: [{ id: "limited", maxOutput: value } as never] }),
        /maxOutput/,
        String(value),
      );
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("defaultModel: omitting the field keeps the saved choice, null clears it", () => {
  const home = tmpHome();
  try {
    const base = {
      name: "Model Keeper",
      protocol: "openai-chat" as const,
      apiBase: "https://keeper.example.test/v1",
    };
    const saved = saveProvider(home, { ...base, defaultModel: "saved-model" });
    assert.equal(saved.defaultModel, "saved-model");

    // A rename that does not mention defaultModel must not drop it.
    const kept = saveProvider(home, { id: saved.id, ...base, name: "Renamed" });
    assert.equal(kept.defaultModel, "saved-model");

    const cleared = saveProvider(home, { id: saved.id, ...base, name: "Renamed", defaultModel: null });
    assert.equal(cleared.defaultModel, undefined);
    assert.equal(getProvider(home, saved.id)?.defaultModel, undefined);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
