import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { withFileLock } from "./file-lock.js";

/**
 * Versioned JSON storage helper for Nexon's state files.
 *
 * Files written through this module carry a `schemaVersion` field. Older unversioned files are
 * treated as `legacyVersion` (0 unless a schema says otherwise) and migrated through a registered
 * chain before use. Before any migration rewrites a file, its original bytes are copied to a
 * sibling `.v<from>.bak` file and synced; the migrated value is then written with the same
 * atomic temp-file + fsync + rename sequence the rest of the store uses. A file at a newer version
 * than this build knows is never downgraded or overwritten.
 *
 * Corrupt JSON (or a value rejected by the schema) is never deleted or replaced: the original stays
 * where it is, a copy is preserved as `<file>.corrupt.bak` (reused when the bytes match), and the
 * read result is marked `readOnly: true` with the backup path in `error`. Callers must escape the
 * read-only state (report the backup path and refuse writes) rather than silently starting empty.
 *
 * Containers:
 *  - `inline` (default): the data is a JSON object; `schemaVersion` is a field on that object, so
 *    existing readers that ignore unknown fields keep reading the file.
 *  - `envelope`: for arrays and other non-object roots; written as `{ schemaVersion, value }`.
 *    Legacy raw values (including a bare array) are read as `legacyVersion` and wrapped on save.
 *
 * Integrated here: `<sessionDir>/info.json` and `<home>/settings.json` (`src/session.ts`).
 * Remaining JSON callers can adopt the same helper without changing their public API:
 *  - `src/team.ts` (`teams.json`): inline object schema; keep its own `version` field as data.
 *  - `src/scheduler.ts` (`schedules.json`): legacy root is an array, so register an `envelope`
 *    schema (v0 raw array -> v1 `{ schemaVersion, value }`) and validate the array after.
 *  - `src/memory.ts` entries are Markdown with frontmatter, not JSON; a schema version belongs
 *    in the entry frontmatter/parser rather than this module.
 */

export const STORAGE_VERSION_FIELD = "schemaVersion";
export const STORAGE_ENVELOPE_VALUE_FIELD = "value";

export class StorageFormatError extends Error {
  readonly code: string;

  constructor(message: string, code = "storage-format") {
    super(message);
    this.name = "StorageFormatError";
    this.code = code;
  }
}

export interface StorageMigration {
  from: number;
  to: number;
  description?: string;
  migrate: (data: unknown) => unknown;
}

/** Ordered migration chain for one versioned shape. `from` must be unique. */
export class MigrationRegistry {
  private readonly steps = new Map<number, StorageMigration>();

  constructor(steps: readonly StorageMigration[] = []) {
    for (const step of steps) this.add(step);
  }

  add(step: StorageMigration): this {
    if (!Number.isInteger(step.from) || step.from < 0 || !Number.isInteger(step.to) || step.to <= step.from) {
      throw new StorageFormatError(
        `A migration must move from a non-negative version to a higher integer (got ${step.from} -> ${step.to}).`,
        "invalid-migration",
      );
    }
    if (this.steps.has(step.from)) {
      throw new StorageFormatError(`A migration from version ${step.from} is already registered.`, "duplicate-migration");
    }
    this.steps.set(step.from, step);
    return this;
  }

  list(): StorageMigration[] {
    return [...this.steps.values()].sort((a, b) => a.from - b.from);
  }

  migrate(data: unknown, from: number, to: number): { data: unknown; applied: StorageMigration[] } {
    if (!Number.isInteger(from) || from < 0 || !Number.isInteger(to) || to < 0) {
      throw new StorageFormatError(`Invalid storage version range ${from} -> ${to}.`, "invalid-version");
    }
    if (from > to) {
      throw new StorageFormatError(`Refusing to downgrade storage from version ${from} to ${to}.`, "downgrade");
    }
    let current = from;
    let value = data;
    const applied: StorageMigration[] = [];
    const seen = new Set<number>();
    while (current < to) {
      if (seen.has(current)) {
        throw new StorageFormatError(`Migration chain loops at version ${current}.`, "migration-cycle");
      }
      seen.add(current);
      const step = this.steps.get(current);
      if (!step) {
        throw new StorageFormatError(`No storage migration is registered from version ${current} (target ${to}).`, "missing-migration");
      }
      if (step.to > to) {
        throw new StorageFormatError(
          `Storage migration ${step.from} -> ${step.to} overshoots the current version ${to}.`,
          "overshoot-migration",
        );
      }
      value = step.migrate(value);
      applied.push(step);
      current = step.to;
    }
    return { data: value, applied };
  }
}

export interface StorageSchema<T> {
  /** Human name used in errors (for example "settings"). */
  name: string;
  currentVersion: number;
  /** `inline` (default) stores metadata beside object fields; `envelope` wraps the root value. */
  container?: "inline" | "envelope";
  /** Version assumed when a file has no metadata yet. Defaults to 0. */
  legacyVersion?: number;
  migrations?: readonly StorageMigration[] | MigrationRegistry;
  /** Shape check applied after parsing and after migrations. */
  validate?: (data: unknown) => data is T;
  /** Error text when `validate` rejects a value. */
  invalidMessage?: string;
}

export type StorageReadStatus = "missing" | "ok" | "corrupt" | "unsupported" | "unreadable";

export interface StorageReadResult<T> {
  status: StorageReadStatus;
  data: T | null;
  fromVersion: number | null;
  migrated: boolean;
  /** False when the migrated value could not be rewritten to disk. */
  persisted: boolean;
  /** True for a corrupt, unreadable or newer-version file: callers must not overwrite it. */
  readOnly: boolean;
  /** Path of the preserved copy (`corrupt`/migration) or null when none was made. */
  backupPath: string | null;
  error?: string;
  code?: string;
}

export interface StorageReadOptions {
  /** Skip running migrations and just report the stored version/data (default false). */
  migrate?: boolean;
  /** Persist migrated data back to disk (default true). */
  persist?: boolean;
  /** Copy corrupt bytes to `<file>.corrupt.bak` (default true). */
  backupCorrupt?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function baseName(file: string): string {
  return path.basename(file);
}

function syncDirectory(dir: string): void {
  if (process.platform === "win32") return;
  let fd: number;
  try {
    fd = fs.openSync(dir, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function fsyncExisting(file: string): void {
  let fd: number;
  fd = fs.openSync(file, "r+");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function atomicWriteJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const text = JSON.stringify(value, null, 1) + "\n";
  try {
    const fd = fs.openSync(tmp, "wx");
    try {
      fs.writeFileSync(fd, text, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    syncDirectory(path.dirname(file));
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // The temp file was never created or already renamed.
    }
    throw err;
  }
}

/**
 * Preserve `file`'s current bytes beside it. The predictable `<file>.<suffix>.bak` is reused when
 * it already holds the same bytes; otherwise a timestamped sibling is written so an earlier backup
 * is never overwritten. Returns the backup path, or null when the source is missing.
 */
export function backupStorageFile(file: string, suffix: string): string | null {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const stable = `${file}.${suffix}.bak`;
  if (fs.existsSync(stable)) {
    try {
      if (fs.readFileSync(stable).equals(bytes)) return stable;
    } catch {
      // Fall through to a unique name below.
    }
  }
  let target = stable;
  if (fs.existsSync(target)) {
    target = `${file}.${suffix}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}.bak`;
  }
  try {
    const fd = fs.openSync(target, "wx");
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    syncDirectory(path.dirname(target));
    return target;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      // Another writer made the same stable backup; reuse it if it matches, else use a unique path.
      try {
        if (fs.readFileSync(target).equals(bytes)) return target;
      } catch {
        // Continue to unique fallback.
      }
      const unique = `${file}.${suffix}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}.bak`;
      const fd = fs.openSync(unique, "wx");
      try {
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      syncDirectory(path.dirname(unique));
      return unique;
    }
    throw err;
  }
}

function registryFor(schema: StorageSchema<unknown>): MigrationRegistry {
  return schema.migrations instanceof MigrationRegistry
    ? schema.migrations
    : new MigrationRegistry(schema.migrations ?? []);
}

function pack<T>(schema: StorageSchema<T>, data: T, version: number): Record<string, unknown> {
  if (schema.container === "envelope") {
    return { [STORAGE_VERSION_FIELD]: version, [STORAGE_ENVELOPE_VALUE_FIELD]: data };
  }
  if (!isRecord(data)) {
    throw new StorageFormatError(
      `Storage schema "${schema.name}" uses inline metadata and requires an object value.`,
      "invalid-container",
    );
  }
  const record: Record<string, unknown> = { ...data };
  record[STORAGE_VERSION_FIELD] = version;
  return record;
}

function unpack<T>(
  schema: StorageSchema<T>,
  parsed: unknown,
): { version: number; data: unknown } | { error: string; code: string } {
  const legacy = schema.legacyVersion ?? 0;
  if (schema.container === "envelope") {
    if (isRecord(parsed)) {
      if (!(STORAGE_VERSION_FIELD in parsed)) {
        // A legacy object that was not an envelope yet: only treat it as legacy when it does not
        // look like a malformed envelope (it has the `value` field without a version).
        return { version: legacy, data: parsed };
      }
      const version = parsed[STORAGE_VERSION_FIELD];
      if (typeof version !== "number" || !Number.isInteger(version) || version < 0) {
        return { error: `invalid ${STORAGE_VERSION_FIELD} value`, code: "invalid-version" };
      }
      if (!(STORAGE_ENVELOPE_VALUE_FIELD in parsed)) {
        return { error: `envelope is missing the "${STORAGE_ENVELOPE_VALUE_FIELD}" field`, code: "invalid-envelope" };
      }
      return { version, data: parsed[STORAGE_ENVELOPE_VALUE_FIELD] };
    }
    // A legacy bare array/value is the version-0 shape of an envelope schema.
    return { version: legacy, data: parsed };
  }
  if (!isRecord(parsed)) {
    return {
      error: schema.invalidMessage ?? `${schema.name} does not hold an object`,
      code: "invalid-shape",
    };
  }
  if (STORAGE_VERSION_FIELD in parsed) {
    const version = parsed[STORAGE_VERSION_FIELD];
    if (typeof version !== "number" || !Number.isInteger(version) || version < 0) {
      return { error: `invalid ${STORAGE_VERSION_FIELD} value`, code: "invalid-version" };
    }
    const data: Record<string, unknown> = { ...parsed };
    delete data[STORAGE_VERSION_FIELD];
    return { version, data };
  }
  return { version: legacy, data: { ...parsed } };
}

function preserveCorrupt(file: string, backupCorrupt: boolean): string | null {
  if (!backupCorrupt) return null;
  try {
    return backupStorageFile(file, "corrupt");
  } catch {
    return null;
  }
}

function corruptResult<T>(
  file: string,
  backupCorrupt: boolean,
  message: string,
  code: string,
  fromVersion: number | null = null,
): StorageReadResult<T> {
  const backupPath = preserveCorrupt(file, backupCorrupt);
  const suffix = backupPath ? ` (backup: ${backupPath})` : " (backup unavailable)";
  return {
    status: "corrupt",
    data: null,
    fromVersion,
    migrated: false,
    persisted: false,
    readOnly: true,
    backupPath,
    error: `${baseName(file)} ${message}${suffix}`,
    code,
  };
}

/**
 * Read, validate and (when needed) migrate a versioned JSON file. Never throws for missing,
 * unreadable, malformed or newer-version files; those are reported in the result instead.
 */
export function readVersionedJson<T>(
  file: string,
  schema: StorageSchema<T>,
  options: StorageReadOptions = {},
): StorageReadResult<T> {
  const backupCorrupt = options.backupCorrupt !== false;
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return {
        status: "missing",
        data: null,
        fromVersion: null,
        migrated: false,
        persisted: false,
        readOnly: false,
        backupPath: null,
      };
    }
    const detail = code ?? (err instanceof Error ? err.message : String(err));
    return {
      status: "unreadable",
      data: null,
      fromVersion: null,
      migrated: false,
      persisted: false,
      readOnly: true,
      backupPath: null,
      error: `${baseName(file)} could not be read (${detail})`,
      code: code ?? "error",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return corruptResult(file, backupCorrupt, "is not valid JSON", "invalid-json");
  }
  const unpacked = unpack(schema, parsed);
  if ("error" in unpacked) {
    return corruptResult(file, backupCorrupt, unpacked.error, unpacked.code);
  }
  const version = unpacked.version;
  if (version > schema.currentVersion) {
    return {
      status: "unsupported",
      data: null,
      fromVersion: version,
      migrated: false,
      persisted: false,
      readOnly: true,
      backupPath: null,
      error: `${baseName(file)} uses ${STORAGE_VERSION_FIELD} ${version}, newer than the supported version ${schema.currentVersion}; refusing to read or overwrite it.`,
      code: "unsupported-version",
    };
  }
  let data: unknown = unpacked.data;
  let migrated = false;
  let backupPath: string | null = null;
  const migrate = options.migrate !== false;
  const persist = options.persist !== false;
  if (version < schema.currentVersion) {
    if (!migrate) {
      const validateNow = schema.validate ?? (() => true);
      if (!validateNow(data)) {
        return corruptResult(file, backupCorrupt, schema.invalidMessage ?? "has an invalid structure", "invalid-shape", version);
      }
      return {
        status: "ok",
        data: data as T,
        fromVersion: version,
        migrated: false,
        persisted: false,
        readOnly: false,
        backupPath: null,
      };
    }
    try {
      backupPath = backupStorageFile(file, `v${version}`);
    } catch (err) {
      return {
        status: "unreadable",
        data: null,
        fromVersion: version,
        migrated: false,
        persisted: false,
        readOnly: true,
        backupPath: null,
        error: `${baseName(file)} could not be backed up before migration (${err instanceof Error ? err.message : String(err)}); refusing to migrate.`,
        code: "backup-failed",
      };
    }
    try {
      const migratedValue = registryFor(schema as StorageSchema<unknown>).migrate(data, version, schema.currentVersion);
      data = migratedValue.data;
    } catch (err) {
      return {
        status: "unsupported",
        data: null,
        fromVersion: version,
        migrated: false,
        persisted: false,
        readOnly: true,
        backupPath,
        error: `${baseName(file)} could not be migrated from version ${version}: ${err instanceof Error ? err.message : String(err)}`,
        code: err instanceof StorageFormatError ? err.code : "migration-failed",
      };
    }
    const validateAfter = schema.validate ?? (() => true);
    if (!validateAfter(data)) {
      return corruptResult(
        file,
        backupCorrupt,
        schema.invalidMessage ?? "has an invalid structure after migration",
        "invalid-shape",
        version,
      );
    }
    migrated = true;
    if (persist) {
      // Persisting a migration is a write like any other: take the same lock writers use and make
      // sure the file still holds the bytes we migrated. A concurrent writer may have saved a
      // newer value meanwhile; never overwrite it with the stale migration result.
      let outcome: { ok: true } | { ok: false; code: string; error: string };
      try {
        outcome = withFileLock(file, () => {
          let current: string | null = null;
          try {
            current = fs.readFileSync(file, "utf8");
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
              return { ok: false as const, code: "persist-failed", error: err instanceof Error ? err.message : String(err) };
            }
          }
          if (current !== null && current !== text) {
            return { ok: false as const, code: "persist-conflict", error: "another process updated the file while it was being migrated" };
          }
          atomicWriteJson(file, pack(schema, data as T, schema.currentVersion));
          return { ok: true as const };
        });
      } catch (err) {
        outcome = { ok: false, code: "persist-failed", error: err instanceof Error ? err.message : String(err) };
      }
      if (!outcome.ok) {
        const conflict = outcome.code === "persist-conflict";
        return {
          status: "ok",
          data: data as T,
          fromVersion: version,
          migrated: true,
          persisted: false,
          readOnly: conflict ? false : true,
          backupPath,
          error: `${baseName(file)} was migrated in memory but could not be written back (${outcome.error}).`,
          code: outcome.code,
        };
      }
    }
  } else {
    const validateNow = schema.validate ?? (() => true);
    if (!validateNow(data)) {
      return corruptResult(
        file,
        backupCorrupt,
        schema.invalidMessage ?? "has an invalid structure",
        "invalid-shape",
        version,
      );
    }
  }
  return {
    status: "ok",
    data: data as T,
    fromVersion: version,
    migrated,
    persisted: migrated ? persist : false,
    readOnly: false,
    backupPath,
  };
}

/**
 * Write `data` with `schema.currentVersion` atomically. Callers that observed a read-only
 * recovery must refuse to call this for that file until the person repairs or removes it.
 */
export function writeVersionedJson<T>(file: string, schema: StorageSchema<T>, data: T): void {
  const packed = pack(schema, data, schema.currentVersion);
  atomicWriteJson(file, packed);
}

/** Named schema registry so callers can share version/migration definitions by stable name. */
export class StorageRegistry {
  private readonly schemas = new Map<string, StorageSchema<unknown>>();

  constructor(schemas: readonly StorageSchema<unknown>[] = []) {
    for (const schema of schemas) this.register(schema);
  }

  register<T>(schema: StorageSchema<T>): StorageSchema<T> {
    if (this.schemas.has(schema.name)) {
      throw new StorageFormatError(`Storage schema "${schema.name}" is already registered.`, "duplicate-schema");
    }
    this.schemas.set(schema.name, schema as StorageSchema<unknown>);
    return schema;
  }

  has(name: string): boolean {
    return this.schemas.has(name);
  }

  get<T>(name: string): StorageSchema<T> {
    const schema = this.schemas.get(name);
    if (!schema) throw new StorageFormatError(`Unknown storage schema "${name}".`, "unknown-schema");
    return schema as StorageSchema<T>;
  }

  names(): string[] {
    return [...this.schemas.keys()];
  }

  read<T>(name: string, file: string, options?: StorageReadOptions): StorageReadResult<T> {
    return readVersionedJson(file, this.get<T>(name), options);
  }

  write<T>(name: string, file: string, data: T): void {
    writeVersionedJson(file, this.get<T>(name), data);
  }
}

/** A fresh registry seeded with the built-in schemas, so tests do not share mutable state. */
export function createStorageRegistry(schemas: readonly StorageSchema<unknown>[] = []): StorageRegistry {
  return new StorageRegistry(schemas);
}

/** Re-export the low-level fsync helper for tests that verify migration backup durability. */
export function fsyncStorageFile(file: string): void {
  fsyncExisting(file);
}
