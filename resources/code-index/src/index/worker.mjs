// Extraction worker: owns one engine instance per thread (CONTRACTS.md §9). The
// main thread never parses; it hands over { type: 'extract', path, abs, lang,
// knownHash? } and gets back one of:
//   { type: 'result', path, extracted }   — fresh ExtractedFile
//   { type: 'unchanged', path, hash }     — content hashes to knownHash (mtime-only change)
//   { type: 'error', path, message, code?, hash? }
// `hash` on an error means the file was read but extraction failed, so the caller
// can record it as a parse failure instead of retrying on every sync.

import fs from 'node:fs';
import path from 'node:path';
import { parentPort } from 'node:worker_threads';
import { initEngine, extractFile, specForPath, hashSource } from '../extract/engine.mjs';
import { isInside, isCredentialPath } from '../paths.mjs';

// Read only a real regular file inside the real project root (a junction on a parent directory
// would otherwise carry the path outside it) and never a credential-shaped file.
function readSource(root, rel, abs) {
  const realRoot = fs.realpathSync.native(root);
  const real = fs.realpathSync.native(abs);
  if (!isInside(realRoot, real)) throw Object.assign(new Error(`refusing to read outside the project: ${rel}`), { code: 'EPERM' });
  const realRel = path.relative(realRoot, real).split(path.sep).join('/');
  if (isCredentialPath(realRel)) throw Object.assign(new Error(`refusing to read a credential file: ${rel}`), { code: 'EPERM' });
  if (!fs.statSync(real).isFile()) throw Object.assign(new Error(`not a regular file: ${rel}`), { code: 'EINVAL' });
  return fs.readFileSync(real, 'utf8');
}

await initEngine();
parentPort.postMessage({ type: 'ready' });

parentPort.on('message', async (msg) => {
  if (!msg || msg.type !== 'extract') return;
  const rel = msg.path;
  let text;
  try {
    if (typeof msg.root !== 'string' || msg.root.length === 0) throw new Error(`refusing to read ${rel} without its project root`);
    text = readSource(msg.root, rel, msg.abs);
  } catch (err) {
    parentPort.postMessage({ type: 'error', path: rel, message: `cannot read ${rel}: ${err.message}`, code: err.code ?? null });
    return;
  }
  let hash;
  try {
    hash = hashSource(text);
    if (msg.knownHash && msg.knownHash === hash) {
      parentPort.postMessage({ type: 'unchanged', path: rel, hash });
      return;
    }
    const spec = specForPath(rel);
    if (!spec) throw new Error(`no language pack matches "${rel}"`);
    const extracted = await extractFile({ path: rel, source: text, spec });
    parentPort.postMessage({ type: 'result', path: rel, extracted });
  } catch (err) {
    parentPort.postMessage({ type: 'error', path: rel, message: err?.message ?? String(err), code: null, hash });
  }
});
