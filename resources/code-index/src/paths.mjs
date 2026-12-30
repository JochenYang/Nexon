// Path conventions shared by the indexer and the query layers.
// Paths for fs calls stay native; display paths use '/'.
//
// The host owns the data directory and the set of authorised project roots: it
// calls `setDataDir()` once before any index is opened, and it passes the exact
// folder a session may index — `resolveProjectRoot` never walks up to a parent
// repository, so a session opened on a subfolder indexes that subfolder only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url)); // src/
export const ENGINE_ROOT = path.resolve(HERE, '..');
export const GRAMMARS_DIR = path.join(ENGINE_ROOT, 'grammars');
export const LANGUAGES_DIR = path.join(ENGINE_ROOT, 'languages');

let dataDirValue = null;

/** Set the directory every index lives under (`<data>/indexes/<key>/`). */
export function setDataDir(dir) {
  if (typeof dir !== 'string' || dir.trim().length === 0) {
    throw new TypeError('setDataDir: "dir" must be a non-empty string');
  }
  dataDirValue = path.resolve(dir);
}

export function dataDir() {
  if (dataDirValue === null) throw new Error('code-index: setDataDir() must be called before reading the index store');
  return dataDirValue;
}

// Canonical form for hashing and display: forward slashes, no trailing slash.
export function normalizeRoot(root) {
  let p = path.resolve(root);
  try {
    p = fs.realpathSync.native(p);
  } catch {
    // keep the resolved path when the directory does not exist (yet)
  }
  let s = p.split(path.sep).join('/');
  if (s.length > 3 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

// Stable per-project key for the index directory. Case-folded on Windows.
export function projectKey(root) {
  const normalized = normalizeRoot(root);
  const folded = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  return crypto.createHash('sha256').update(folded).digest('hex').slice(0, 16);
}

export function isUnsafeRoot(dir) {
  const norm = normalizeRoot(dir);
  const home = normalizeRoot(os.homedir());
  const parsed = path.parse(path.resolve(dir));
  return norm === home || norm === parsed.root.replace(/\\/g, '/') || norm === parsed.root.replace(/\\/g, '').toLowerCase();
}

/**
 * The indexed root for a start folder: always the folder itself, never a parent
 * repository. `unsafe` marks a home or drive root, which is never indexed.
 */
export function resolveProjectRoot(start = process.cwd()) {
  const root = path.resolve(start);
  return { root, reason: 'authorised', unsafe: isUnsafeRoot(root), hostWorkspace: false };
}

export function indexDir(root) {
  return path.join(dataDir(), 'indexes', projectKey(root));
}

export function dbPath(root) {
  return path.join(indexDir(root), 'graph.db');
}

export function statusPath(root) {
  return path.join(indexDir(root), 'status.json');
}

export function dirtyLogPath(root) {
  return path.join(indexDir(root), 'dirty.log');
}

export function dirtyOffsetPath(root) {
  return path.join(indexDir(root), 'dirty.offset');
}

export function lockPath(root) {
  return path.join(indexDir(root), 'lock');
}

// Relative display path with forward slashes; absolute paths outside root are returned as-is.
export function displayPath(root, absolute) {
  const rel = path.relative(root, absolute);
  return rel.startsWith('..') || path.isAbsolute(rel) ? absolute.split(path.sep).join('/') : rel.split(path.sep).join('/');
}

// Credential-shaped files are never indexed: the index stores signatures and source bodies that
// a lookup may return, so a secret's text must not enter it in the first place. Same shapes the
// host's read tools refuse.
const CREDENTIAL_FILE = /(?:^|\/)(?:credentials\.json|\.git-credentials|\.netrc|\.pgpass|\.npmrc|\.pypirc|\.envrc|id_(?:rsa|dsa|ecdsa|ed25519)|\.env(?:\.[^/]*)?|[^/]*\.(?:pem|key|p12|pfx|keystore|jks))$|\.aws\/credentials$/i;
// The wider store shapes the host's listing filter refuses too (secrets files, cloud configs,
// browser stores, Terraform state backups).
const CREDENTIAL_EXTRA = new RegExp([
  '(?:^|\\/)(?:',
  'secrets?\\.(?:json|ya?ml|txt|env)',
  '|my\\.cnf',
  '|kubeconfig',
  '|service-account\\.json',
  '|application_default_credentials\\.json',
  '|credentials\\.tfrc\\.json',
  '|credentials?\\.xml',
  '|\\.vault-token',
  '|\\.htpasswd',
  '|\\.yarnrc\\.yml',
  '|cookies\\.sqlite',
  '|logins\\.json',
  '|key4\\.db',
  '|id_[^\\/]*_sk',
  '|Login Data',
  '|Cookies',
  '|Local State',
  '|[^\\/]*\\.tfstate\\.backup',
  '|[^\\/]*\\.(?:ovpn|ppk|tfvars|tfstate|kdbx|har|publishsettings)',
  ')$',
  '|\\.kube\\/config$',
  '|\\.docker\\/config\\.json$',
].join(''), 'i');
const CREDENTIAL_DIR = /(?:^|\/)(?:\.ssh|\.aws)(?:\/|$)/;
export function isCredentialPath(rel) {
  const p = String(rel ?? '').split('\\').join('/');
  return CREDENTIAL_FILE.test(p) || CREDENTIAL_EXTRA.test(p) || CREDENTIAL_DIR.test(p);
}

// Whether `absolute` (already resolved) is `root` itself or below it: the check every read of a
// path that came from the index makes. `root` is resolved first, so that its spelling (forward
// slashes on Windows, a trailing separator) does not decide; case-folded where the file system is.
export function isInside(root, absolute) {
  const resolved = path.resolve(root);
  const base = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const target = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
  return target === base || target.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
}
