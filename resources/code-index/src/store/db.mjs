// Connection lifecycle for the code-index database. All DDL lives in schema.sql so
// every process (indexer, worker, self-test) creates the same tables; this
// module only owns opening, the PRAGMAs that must run outside a transaction,
// and closing (Windows keeps the file locked until the handle is really closed).

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ENGINE_ROOT } from '../paths.mjs';

const SCHEMA_FILE = path.join(ENGINE_ROOT, 'src', 'store', 'schema.sql');
// Default wait for another connection's write lock. A single statement (a read, a savepoint,
// anything a tool call runs inline) needs only the shortest of waits; a background build raises
// it for its length (see `setBusyTimeout` and the indexer): the bulk load holds the write lock
// through DROP INDEX, the write phase and ANALYZE, and a shorter wait turned a busy moment into a
// failed build (a busy moment returned `database is locked` after 5 s).
const BUSY_TIMEOUT_MS = 5000;

function describe(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * Open (or create) the index database at `file`.
 *
 * Creates the parent directory, applies schema.sql (idempotent DDL, WAL), and
 * enables foreign keys. The busy timeout covers the two-process design (indexer
 * writing while the MCP server reads): a lock collision becomes a short wait
 * instead of an immediate SQLITE_BUSY.
 *
 * @param {string} file  Absolute path, or ':memory:'.
 * @returns {DatabaseSync}
 */
export function openDatabase(file) {
  if (typeof file !== 'string' || file.trim().length === 0) {
    throw new TypeError(`openDatabase: "file" must be a non-empty string (got ${describe(file)})`);
  }
  // Read the schema first so a missing file fails before any handle is opened.
  const schema = fs.readFileSync(SCHEMA_FILE, 'utf8');
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }

  const db = new DatabaseSync(file);
  try {
    // Before the schema: two sessions opening the same index concurrently must wait, not fail.
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);    // After a checkpoint the WAL file shrinks back to this size instead of keeping the high-water
    // mark of the largest transaction (a bulk build leaves ~70 MB otherwise).
    db.exec('PRAGMA journal_size_limit = 8388608');
    db.exec(schema);
    // schema.sql already sets this; repeating it documents the invariant the
    // repository layer relies on (ON DELETE SET NULL / CASCADE).
    db.exec('PRAGMA foreign_keys = ON');
  } catch (err) {
    try {
      db.close();
    } catch {
      // The half-open handle is being discarded; the original error matters.
    }
    throw new Error(`openDatabase: cannot initialise ${file}: ${err.message}`, { cause: err });
  }
  return db;
}

/**
 * How long this connection waits for another connection's write lock before a statement fails
 * with SQLITE_BUSY. The default (5 s) is right for one statement inside a tool call, whose whole
 * budget is 30 s; a background build holds the write lock for seconds at a time and raises it for
 * its length, so the other session's rebuild is waited out instead of reported as "database is
 * locked". Parking at a wait never blocks readers: they need no lock in WAL mode. It does block
 * this process's event loop while it waits (SQLite's busy handler is synchronous), which is why
 * the longer value is only used where a tool call is not waiting for it.
 *
 * @param {DatabaseSync} db
 * @param {number} ms  milliseconds, an integer >= 1
 * @returns {void}
 */
export function setBusyTimeout(db, ms) {
  if (!Number.isInteger(ms) || ms < 1) {
    throw new TypeError(`setBusyTimeout: "ms" must be an integer >= 1 (got ${JSON.stringify(ms)})`);
  }
  db.exec(`PRAGMA busy_timeout = ${ms}`);
}

/**
 * Close the handle. Idempotent: closing twice is a no-op. On Windows the file
 * cannot be deleted while the handle is open, so tests and rebuilds must call
 * this before removing the index directory.
 *
 * @param {DatabaseSync} db
 */
export function close(db) {
  if (!db || typeof db.close !== 'function') {
    throw new TypeError(`close: "db" must be a DatabaseSync (got ${describe(db)})`);
  }
  if (db.isOpen === false) return;
  try {
    db.close();
  } catch (err) {
    // node:sqlite raises ERR_INVALID_STATE ("database is not open") on a second
    // close; that is the idempotent case, not a failure. Older Node versions
    // without `isOpen` take this path too.
    if (err && err.code === 'ERR_INVALID_STATE' && /not open/i.test(err.message)) return;
    throw err;
  }
}
