import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { DEFAULT_RETENTION_POLICY, planGc, resolveRetentionPolicy, runGc } from "../src/gc.js";
import {
  SessionStore, loadSettings, saveSettings, settingsFileProblem, settingsPath,
} from "../src/session.js";
import {
  MigrationRegistry, STORAGE_VERSION_FIELD, StorageFormatError, StorageRegistry,
  createStorageRegistry, readVersionedJson, writeVersionedJson,
  type StorageSchema,
} from "../src/storage-format.js";

const DAY_MS = 86_400_000;

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

interface Doc {
  count: number;
  step1?: boolean;
  step2?: boolean;
}

const DOC_SCHEMA: StorageSchema<Doc> = {
  name: "doc",
  currentVersion: 2,
  container: "inline",
  legacyVersion: 0,
  migrations: [
    { from: 0, to: 1, description: "step one", migrate: (data) => ({ ...(data as Record<string, unknown>), step1: true }) },
    { from: 1, to: 2, description: "step two", migrate: (data) => ({ ...(data as Record<string, unknown>), step2: true }) },
  ],
  validate: (data): data is Doc => (
    typeof data === "object" && data !== null && !Array.isArray(data)
    && typeof (data as { count?: unknown }).count === "number"
  ),
  invalidMessage: "doc does not hold an object with a numeric count",
};

test("migration registry: chains steps in order and rejects duplicate, missing and downgrade paths", () => {
  const registry = new MigrationRegistry(DOC_SCHEMA.migrations);
  const result = registry.migrate({ count: 7 }, 0, 2);
  assert.deepEqual(result.data, { count: 7, step1: true, step2: true });
  assert.deepEqual(result.applied.map((step) => `${step.from}->${step.to}`), ["0->1", "1->2"]);
  assert.deepEqual(registry.list().map((step) => step.from), [0, 1]);

  assert.throws(() => new MigrationRegistry([{ from: 0, to: 1, migrate: (d) => d }, { from: 0, to: 2, migrate: (d) => d }]), StorageFormatError);
  assert.throws(() => registry.migrate({ count: 1 }, 1, 0), /downgrade/);
  assert.throws(() => new MigrationRegistry([{ from: 0, to: 1, migrate: (d) => d }]).migrate({}, 0, 2), /No storage migration/);
  assert.throws(
    () => new MigrationRegistry([{ from: 1, to: 4, migrate: (d) => d }]).migrate({ count: 1 }, 1, 3),
    /overshoots/,
  );
});

test("versioned read: legacy inline file migrates once with a backup, stamps schemaVersion and is idempotent", () => {
  const root = tmp("nexon-storage-migrate-");
  try {
    const file = path.join(root, "doc.json");
    const legacyText = `${JSON.stringify({ count: 3 }, null, 1)}\n`;
    fs.writeFileSync(file, legacyText, "utf8");

    const first = readVersionedJson(file, DOC_SCHEMA);
    assert.equal(first.status, "ok");
    assert.equal(first.fromVersion, 0);
    assert.equal(first.migrated, true);
    assert.equal(first.persisted, true);
    assert.equal(first.readOnly, false);
    assert.deepEqual(first.data, { count: 3, step1: true, step2: true });
    assert.ok(first.backupPath && first.backupPath.endsWith(".v0.bak"));
    assert.equal(fs.readFileSync(first.backupPath, "utf8"), legacyText, "backup preserves the original bytes");
    const migrated = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    assert.equal(migrated[STORAGE_VERSION_FIELD], 2);
    assert.equal(migrated.count, 3);
    assert.equal(migrated.step1, true);
    assert.equal(migrated.step2, true);
    assert.equal(fs.existsSync(file) && fs.existsSync(first.backupPath), true);

    const second = readVersionedJson(file, DOC_SCHEMA);
    assert.equal(second.status, "ok");
    assert.equal(second.fromVersion, 2);
    assert.equal(second.migrated, false);
    assert.equal(second.backupPath, null);
    assert.deepEqual(second.data, { count: 3, step1: true, step2: true });
  } finally {
    cleanup(root);
  }
});

test("versioned read: envelope schema wraps legacy arrays and writes the versioned envelope", () => {
  const root = tmp("nexon-storage-envelope-");
  try {
    const file = path.join(root, "list.json");
    const schema: StorageSchema<number[]> = {
      name: "list",
      currentVersion: 1,
      container: "envelope",
      legacyVersion: 0,
      migrations: [{
        from: 0,
        to: 1,
        migrate: (data) => (Array.isArray(data) ? data.map((value) => Number(value) * 2) : []),
      }],
      validate: (data): data is number[] => Array.isArray(data),
      invalidMessage: "list must be an array",
    };
    fs.writeFileSync(file, "[1,2,3]\n", "utf8");
    const read = readVersionedJson(file, schema);
    assert.equal(read.status, "ok");
    assert.equal(read.migrated, true);
    assert.deepEqual(read.data, [2, 4, 6]);
    assert.ok(read.backupPath?.endsWith(".v0.bak"));
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { schemaVersion: 1, value: [2, 4, 6] });

    const again = readVersionedJson(file, schema);
    assert.equal(again.status, "ok");
    assert.equal(again.migrated, false);
    assert.deepEqual(again.data, [2, 4, 6]);

    writeVersionedJson(file, schema, [9]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { schemaVersion: 1, value: [9] });
  } finally {
    cleanup(root);
  }
});

test("versioned read: a concurrent update during migration is kept and reported as a conflict", () => {
  const root = tmp("nexon-storage-conflict-");
  try {
    const file = path.join(root, "doc.json");
    fs.writeFileSync(file, `${JSON.stringify({ count: 1 }, null, 1)}\n`, "utf8");
    const newer = `${JSON.stringify({ schemaVersion: 2, count: 9, step1: true, step2: true }, null, 1)}\n`;
    const racing: StorageSchema<Doc> = {
      ...DOC_SCHEMA,
      migrations: [
        {
          from: 0,
          to: 1,
          description: "race",
          migrate: (data) => {
            fs.writeFileSync(file, newer, "utf8");
            return { ...(data as Record<string, unknown>), step1: true };
          },
        },
        DOC_SCHEMA.migrations[1],
      ],
    };
    const read = readVersionedJson(file, racing);
    assert.equal(read.status, "ok");
    assert.equal(read.migrated, true);
    assert.equal(read.persisted, false);
    assert.equal(read.code, "persist-conflict");
    assert.match(read.error ?? "", /could not be written back/);
    assert.equal(fs.readFileSync(file, "utf8"), newer, "the concurrent writer's bytes are never overwritten");
    assert.deepEqual(readVersionedJson(file, DOC_SCHEMA).data, { count: 9, step1: true, step2: true });
  } finally {
    cleanup(root);
  }
});

test("corrupt storage: original bytes stay untouched, backup path is surfaced and reads are marked read-only", () => {
  const root = tmp("nexon-storage-corrupt-");
  try {
    const file = path.join(root, "doc.json");
    fs.writeFileSync(file, "{ broken", "utf8");
    const corrupt = readVersionedJson(file, DOC_SCHEMA);
    assert.equal(corrupt.status, "corrupt");
    assert.equal(corrupt.data, null);
    assert.equal(corrupt.readOnly, true);
    assert.match(corrupt.error ?? "", /not valid JSON/);
    assert.ok(corrupt.backupPath?.endsWith(".corrupt.bak"));
    assert.ok((corrupt.error ?? "").includes(corrupt.backupPath ?? "\u0000"), "error names the backup path");
    assert.equal(fs.readFileSync(file, "utf8"), "{ broken");
    assert.equal(fs.readFileSync(corrupt.backupPath!, "utf8"), "{ broken");
    const repeated = readVersionedJson(file, DOC_SCHEMA);
    assert.equal(repeated.backupPath, corrupt.backupPath, "same corrupt bytes reuse one backup");

    const shapeFile = path.join(root, "shape.json");
    fs.writeFileSync(shapeFile, "[]\n", "utf8");
    const shape = readVersionedJson(shapeFile, DOC_SCHEMA);
    assert.equal(shape.status, "corrupt");
    assert.equal(shape.readOnly, true);
    assert.match(shape.error ?? "", /doc does not hold an object with a numeric count/);
    assert.equal(fs.readFileSync(shapeFile, "utf8"), "[]\n");
  } finally {
    cleanup(root);
  }
});

test("newer storage version is unsupported and never downgraded or overwritten", () => {
  const root = tmp("nexon-storage-newer-");
  try {
    const file = path.join(root, "doc.json");
    const text = `${JSON.stringify({ count: 1, schemaVersion: 99 }, null, 1)}\n`;
    fs.writeFileSync(file, text, "utf8");
    const result = readVersionedJson(file, DOC_SCHEMA);
    assert.equal(result.status, "unsupported");
    assert.equal(result.readOnly, true);
    assert.equal(result.fromVersion, 99);
    assert.match(result.error ?? "", /newer than the supported version 2/);
    assert.equal(fs.readFileSync(file, "utf8"), text);
  } finally {
    cleanup(root);
  }
});

test("missing file and storage registry: named schemas read/write and reject duplicates/unknown names", () => {
  const root = tmp("nexon-storage-registry-");
  try {
    const missing = readVersionedJson(path.join(root, "absent.json"), DOC_SCHEMA);
    assert.equal(missing.status, "missing");
    assert.equal(missing.readOnly, false);

    const registry = createStorageRegistry([DOC_SCHEMA]);
    assert.equal(registry.has("doc"), true);
    assert.deepEqual(registry.names(), ["doc"]);
    const file = path.join(root, "named.json");
    registry.write("doc", file, { count: 5, step1: true, step2: true });
    const read = registry.read<Doc>("doc", file);
    assert.equal(read.status, "ok");
    assert.deepEqual(read.data, { count: 5, step1: true, step2: true });
    assert.throws(() => registry.register(DOC_SCHEMA), StorageFormatError);
    assert.throws(() => registry.get("unknown"), StorageFormatError);
    assert.throws(() => new StorageRegistry().read("unknown", file), /Unknown storage schema/);
  } finally {
    cleanup(root);
  }
});

test("session store: legacy info.json migrates with backup; corrupt record is read-only with backup diagnostics", () => {
  const root = tmp("nexon-session-storage-");
  try {
    const home = path.join(root, "home");
    const store = new SessionStore(home);
    const legacyId = "legacy-session";
    const legacyDir = path.join(home, "sessions", legacyId);
    fs.mkdirSync(path.join(legacyDir, "log", "outputs"), { recursive: true });
    const legacyRecord = {
      id: legacyId, title: "old", cwd: root, project: null, created: 1, updated: 2,
      asked: 0, turns: 0, pinned: false, archived: false,
    };
    const legacyText = `${JSON.stringify(legacyRecord, null, 1)}\n`;
    fs.writeFileSync(path.join(legacyDir, "info.json"), legacyText, "utf8");

    const loaded = store.get(legacyId);
    assert.equal(loaded?.id, legacyId);
    assert.equal(loaded?.title, "old");
    const migratedRaw = JSON.parse(fs.readFileSync(path.join(legacyDir, "info.json"), "utf8")) as Record<string, unknown>;
    assert.equal(migratedRaw.schemaVersion, 1);
    assert.equal(migratedRaw.title, "old");
    const backup = path.join(legacyDir, "info.json.v0.bak");
    assert.equal(fs.readFileSync(backup, "utf8"), legacyText);
    assert.deepEqual(store.storageDiagnostics(), []);

    const corruptId = "corrupt-session";
    const corruptDir = path.join(home, "sessions", corruptId);
    fs.mkdirSync(path.join(corruptDir, "log", "outputs"), { recursive: true });
    const corruptText = "{ not json";
    fs.writeFileSync(path.join(corruptDir, "info.json"), corruptText, "utf8");
    assert.equal(store.get(corruptId), null);
    assert.equal(fs.readFileSync(path.join(corruptDir, "info.json"), "utf8"), corruptText);
    const corruptBackup = path.join(corruptDir, "info.json.corrupt.bak");
    assert.equal(fs.readFileSync(corruptBackup, "utf8"), corruptText);
    const issues = store.storageDiagnostics();
    assert.equal(issues.length, 1);
    assert.equal(issues[0].id, corruptId);
    assert.equal(issues[0].readOnly, true);
    assert.equal(issues[0].status, "corrupt");
    assert.equal(issues[0].backupPath, corruptBackup);
    assert.match(issues[0].error, /not valid JSON/);
    assert.equal(store.patch(corruptId, { title: "must not overwrite" }), null);
    assert.equal(fs.readFileSync(path.join(corruptDir, "info.json"), "utf8"), corruptText);
    assert.equal(store.remove(corruptId), false);
    assert.equal(fs.existsSync(corruptDir), true);

    // A fresh session carries the version metadata from the first write.
    const created = store.create(root);
    const createdRaw = JSON.parse(fs.readFileSync(path.join(store.dir(created.id), "info.json"), "utf8")) as Record<string, unknown>;
    assert.equal(createdRaw.schemaVersion, 1);
  } finally {
    cleanup(root);
  }
});

test("settings storage: legacy migrates with backup; corrupt settings are read-only and save refuses to overwrite", () => {
  const root = tmp("nexon-settings-storage-");
  try {
    const home = path.join(root, "home");
    fs.mkdirSync(home, { recursive: true });
    const file = settingsPath(home);
    const legacyText = `${JSON.stringify({ show_thinking: false, unknown_key: 1 })}\n`;
    fs.writeFileSync(file, legacyText, "utf8");

    assert.deepEqual(loadSettings(home), { show_thinking: false });
    const migratedRaw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    assert.equal(migratedRaw.schemaVersion, 1);
    assert.equal(fs.readFileSync(path.join(home, "settings.json.v0.bak"), "utf8"), legacyText);

    const saved = saveSettings({ default_mode: "plan", show_thinking: true }, home);
    assert.equal(saved.default_mode, "plan");
    assert.equal(saved.show_thinking, true);
    const savedRaw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    assert.equal(savedRaw.schemaVersion, 1);
    assert.equal(savedRaw.default_mode, "plan");
    assert.equal(loadSettings(home).default_mode, "plan");

    const corrupt = path.join(root, "corrupt-home");
    fs.mkdirSync(corrupt, { recursive: true });
    const corruptFile = settingsPath(corrupt);
    fs.writeFileSync(corruptFile, "{ not json", "utf8");
    assert.deepEqual(loadSettings(corrupt), {});
    const problem = settingsFileProblem(corrupt);
    assert.match(problem ?? "", /not valid JSON/);
    assert.ok((problem ?? "").includes(path.join(corrupt, "settings.json.corrupt.bak")));
    assert.equal(fs.readFileSync(corruptFile, "utf8"), "{ not json");
    assert.throws(() => saveSettings({ show_thinking: true }, corrupt), /refusing to overwrite settings\.json/);
    assert.equal(fs.readFileSync(corruptFile, "utf8"), "{ not json");
  } finally {
    cleanup(root);
  }
});

function writeSessionInfo(home: string, id: string, updated: number, extra: Record<string, unknown> = {}, payloadBytes = 0): string {
  const dir = path.join(home, "sessions", id);
  fs.mkdirSync(path.join(dir, "log", "outputs"), { recursive: true });
  fs.writeFileSync(path.join(dir, "info.json"), JSON.stringify({
    id, title: id, cwd: dir, updated, pinned: false, archived: false, ...extra,
  }), "utf8");
  if (payloadBytes > 0) fs.writeFileSync(path.join(dir, "payload.bin"), Buffer.alloc(payloadBytes, 1));
  return dir;
}

test("gc retention policy: defaults stay compatible and count/age/size limits are per category with dry-run reports", () => {
  const root = tmp("nexon-gc-retention-");
  try {
    const home = path.join(root, "home");
    const now = Date.now();
    // Sessions: oldest pinned, then three removable sessions newest first.
    const pinned = writeSessionInfo(home, "pinned", now - 90 * DAY_MS, { pinned: true });
    const oldest = writeSessionInfo(home, "old", now - 40 * DAY_MS);
    const middle = writeSessionInfo(home, "middle", now - 20 * DAY_MS);
    const newest = writeSessionInfo(home, "newest", now - 2 * DAY_MS);

    // Default policy keeps the historical 30-day cutoff and keeps pinned folders.
    const legacyPlan = planGc({ home });
    assert.deepEqual(legacyPlan.remove.map((row) => row.path), [oldest]);
    assert.equal(legacyPlan.policy?.sessions.maxAgeDays, DEFAULT_RETENTION_POLICY.sessions.maxAgeDays);
    assert.equal(legacyPlan.categories?.sessions.remove, 1);
    assert.equal(legacyPlan.keep, 3);
    assert.equal(fs.existsSync(oldest), true, "plans never delete");

    // Age disabled, count 2: the two newest removable sessions stay; pinned is always kept.
    const countPlan = planGc({
      home,
      retention: {
        sessions: { maxAgeDays: null, maxCount: 2, maxBytes: null },
        trash: { maxAgeDays: null, maxCount: null, maxBytes: null },
      },
    });
    assert.deepEqual(countPlan.remove.map((row) => row.path), [oldest]);
    assert.ok(countPlan.remove.every((row) => /retention count of 2/.test(row.reason)));
    assert.equal(countPlan.categories?.sessions.keep, 3, "pinned + 2 newest removable kept");
    assert.equal(fs.existsSync(oldest), true);
    assert.ok(fs.existsSync(pinned) && fs.existsSync(middle) && fs.existsSync(newest));

    // Count 1: both oldest and middle leave.
    const countOne = planGc({
      home,
      includeTrash: false,
      retention: { sessions: { maxAgeDays: null, maxCount: 1, maxBytes: null } },
    });
    assert.deepEqual(countOne.remove.map((row) => row.path).sort(), [oldest, middle].sort());
    assert.ok(fs.existsSync(oldest), "dry run still deletes nothing");

    // Size limit removes oldest-first once the budget does not fit.
    const sized = path.join(root, "sized");
    const s1 = writeSessionInfo(sized, "s1", now - 3 * 60_000, {}, 100);
    const s2 = writeSessionInfo(sized, "s2", now - 2 * 60_000, {}, 200);
    const s3 = writeSessionInfo(sized, "s3", now - 60_000, {}, 300);
    const dirBytes = (dir: string): number => {
      let total = 0;
      const stack = [dir];
      while (stack.length) {
        const current = stack.pop()!;
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
          const full = path.join(current, entry.name);
          total += fs.statSync(full).size;
          if (entry.isDirectory()) stack.push(full);
        }
      }
      return total;
    };
    const sizes = [dirBytes(s1), dirBytes(s2), dirBytes(s3)];
    const budget = sizes[2] + Math.floor(sizes[1] / 2);
    const sizePlan = planGc({
      home: sized,
      includeTrash: false,
      retention: { sessions: { maxAgeDays: null, maxCount: null, maxBytes: budget } },
    });
    assert.deepEqual(sizePlan.remove.map((row) => row.path).sort(), [s1, s2].sort());
    assert.ok(sizePlan.remove.every((row) => /retention size of/.test(row.reason)));
    assert.equal(sizePlan.categories?.sessions.keep, 1);

    // Trash uses its own rule when configured per category.
    const trashOld = path.join(home, "trash", "old-entry");
    const trashNew = path.join(home, "trash", "new-entry");
    for (const dir of [trashOld, trashNew]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "info.json"), "{}", "utf8");
    }
    const anHourAgo = new Date(now - 3_600_000);
    fs.utimesSync(trashOld, anHourAgo, anHourAgo);
    const trashPlan = planGc({
      home,
      retention: {
        sessions: { maxAgeDays: null },
        trash: { maxAgeDays: 0.01, maxCount: null, maxBytes: null },
      },
    });
    assert.ok(trashPlan.remove.some((row) => row.path === trashOld && row.category === "trash"));
    assert.ok(!trashPlan.remove.some((row) => row.path === trashNew));
    assert.equal(trashPlan.categories?.trash.remove, 1);

    // Applying a count plan deletes only planned folders and reports categories.
    const applyHome = path.join(root, "apply");
    const aOld = writeSessionInfo(applyHome, "a-old", now - 3 * 60_000);
    const aNew = writeSessionInfo(applyHome, "a-new", now - 60_000);
    const applied = runGc({
      home: applyHome,
      dryRun: false,
      retention: { sessions: { maxAgeDays: null, maxCount: 1, maxBytes: null } },
    });
    assert.equal(applied.dryRun, false);
    assert.deepEqual(applied.remove.map((row) => row.path), [aOld]);
    assert.equal(fs.existsSync(aOld), false);
    assert.equal(fs.existsSync(aNew), true);
    assert.equal(applied.categories?.sessions.remove, 1);
    assert.equal(applied.categories?.sessions.keep, 1);
  } finally {
    cleanup(root);
  }
});

test("gc retention policy validation rejects impossible limits instead of guessing", () => {
  assert.deepEqual(resolveRetentionPolicy(undefined, undefined), DEFAULT_RETENTION_POLICY);
  assert.equal(resolveRetentionPolicy(10).sessions.maxAgeDays, 10);
  assert.equal(resolveRetentionPolicy(10).trash.maxAgeDays, 10);
  const custom = resolveRetentionPolicy(undefined, { sessions: { maxCount: 4 }, trash: { maxAgeDays: null } });
  assert.deepEqual(custom.sessions, { maxAgeDays: 30, maxCount: 4, maxBytes: null });
  assert.deepEqual(custom.trash, { maxAgeDays: null, maxCount: null, maxBytes: null });
  assert.equal(DEFAULT_RETENTION_POLICY.sessions.maxCount, null, "resolving never mutates defaults");

  assert.throws(() => resolveRetentionPolicy(undefined, { sessions: { maxCount: -1 } }), /non-negative/);
  assert.throws(() => resolveRetentionPolicy(undefined, { sessions: { maxBytes: 1.5 } }), /integer/);
  assert.throws(() => resolveRetentionPolicy(undefined, { trash: { maxAgeDays: Number.NaN } }), /non-negative/);
  assert.throws(() => resolveRetentionPolicy(undefined, { trash: { maxCount: Number.POSITIVE_INFINITY } }), /non-negative/);
});
