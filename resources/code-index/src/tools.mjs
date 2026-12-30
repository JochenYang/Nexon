// Tool-level logic for the three code-index tools: argument validation, freshness
// preparation, result rendering and the source body of `symbol`. The host's
// worker owns one context ({ root, config, indexer, db }) and calls `runTool`;
// nothing here talks to a network, the host settings or the index store.
import fs from 'node:fs';
import path from 'node:path';
import * as graphQueries from './graph/queries.mjs';
import { scanPropertyReads } from './graph/propertyReads.mjs';
import * as graphMap from './graph/map.mjs';
import * as graphStorage from './index/storage.mjs';
import { DEFAULT_CONFIG, BUDGET_TOKENS_MAX, BUDGET_TOKENS_MIN } from './config.mjs';
import { displayPath, isInside, isCredentialPath } from './paths.mjs';
import { dirtyPaths } from './store/repo.mjs';
import * as render from './render/text.mjs';

export const OPERATIONS = Object.freeze(['search', 'symbol', 'callers', 'callees', 'impact', 'outline', 'cycles', 'affected']);
export const DEPTH_RANGE = Object.freeze({ min: 1, max: 6, default: 2 });
export const AFFECTED_DEPTH_DEFAULT = 3;
export const LIMIT_RANGE = Object.freeze({ min: 1, max: 200, default: 20 });
export const FILES_MAX = 50;
export const BUDGET_RANGE = Object.freeze({ min: BUDGET_TOKENS_MIN, max: BUDGET_TOKENS_MAX });
const MAX_BODY_READ_BYTES = 8 * 1024 * 1024;

const invalid = (tool, field, expectation, value) =>
  new TypeError(`${tool}: "${field}" ${expectation} (got ${JSON.stringify(value)})`);

function checkString(tool, field, value) {
  if (typeof value !== 'string' || value.trim() === '') throw invalid(tool, field, 'must be a non-empty string', value);
  return value.trim();
}

function checkInteger(tool, field, value, range) {
  if (!Number.isInteger(value) || value < range.min || value > range.max) {
    throw invalid(tool, field, `must be an integer between ${range.min} and ${range.max}`, value);
  }
  return value;
}

const REQUIRED_BY_OPERATION = Object.freeze({ search: 'query', symbol: 'name', callers: 'name', callees: 'name', impact: 'name', outline: 'file', affected: 'files' });
const FIELDS_BY_TOOL = Object.freeze({
  code_index_status: Object.freeze(['refresh']),
  code_index_lookup: Object.freeze(['operation', 'query', 'name', 'files', 'file', 'depth', 'limit', 'budget', 'body']),
  code_index_map: Object.freeze(['path', 'budget']),
});

/** Validate a tool's arguments against what it declares. Unknown keys are ignored. */
export function validate(tool, args) {
  if (args === undefined || args === null) return {};
  if (typeof args !== 'object' || Array.isArray(args)) throw invalid(tool, 'arguments', 'must be an object', args);
  const out = {};
  for (const [field, value] of Object.entries(args)) {
    if (value === undefined || !FIELDS_BY_TOOL[tool].includes(field)) continue;
    switch (field) {
      case 'operation':
        if (!OPERATIONS.includes(value)) throw invalid(tool, field, `must be one of ${OPERATIONS.join(', ')}`, value);
        out.operation = value;
        break;
      case 'query':
      case 'name':
      case 'file':
      case 'path':
        out[field] = checkString(tool, field, value);
        break;
      case 'files': {
        const text = checkString(tool, field, value);
        const parts = text.split(',').map((part) => part.trim()).filter(Boolean);
        if (parts.length === 0) throw invalid(tool, field, 'must name at least one path', value);
        if (parts.length > FILES_MAX) throw invalid(tool, field, `must name at most ${FILES_MAX} paths`, value);
        out.files = parts;
        break;
      }
      case 'depth':
        out.depth = checkInteger(tool, field, value, DEPTH_RANGE);
        break;
      case 'limit':
        out.limit = checkInteger(tool, field, value, LIMIT_RANGE);
        break;
      case 'budget':
        out.budget = checkInteger(tool, field, value, BUDGET_RANGE);
        break;
      case 'body':
      case 'refresh':
        if (typeof value !== 'boolean') throw invalid(tool, field, 'must be a boolean', value);
        out[field] = value;
        break;
      default:
        break;
    }
  }
  if (tool === 'code_index_lookup') {
    if (out.operation === undefined) throw invalid(tool, 'operation', 'is required', undefined);
    const needed = REQUIRED_BY_OPERATION[out.operation];
    if (needed && !out[needed]) throw new TypeError(`${tool}: operation=${out.operation} requires "${needed}"`);
  }
  return out;
}

const text = (s) => s;
const message = (err) => String(err?.message ?? err).replace(/\s+/g, ' ').trim();
const count = (value) => (Number.isFinite(value) ? Math.trunc(value) : 0);
const head = (rows, n) => (Array.isArray(rows) ? rows.slice(0, n) : []);
const quote = (s) => (/\s/.test(s) ? JSON.stringify(s) : s);

// Every tool syncs first and then reads the status for the header. A sync failure does not abort
// the call — the query still runs on whatever is indexed — but is reported in the freshness.
async function prepare(context, { refresh = false } = {}) {
  const indexer = context.indexer;
  let syncError = null;
  const off = context.config?.autoIndex === false;
  if ((!off || refresh) && typeof indexer?.ensureFresh === 'function') {
    try {
      graphStorage.touchUsage(context.root);
      await indexer.ensureFresh(refresh ? { maxWaitMs: 3000, force: true } : undefined);
    } catch (err) {
      syncError = err;
    }
  }
  let status = null;
  if (typeof indexer?.status === 'function') {
    try {
      status = await indexer.status();
    } catch (err) {
      syncError ??= err;
    }
  }
  return { status, syncError, off };
}

function freshnessText(status, syncError, { off = false, refreshed = false } = {}) {
  const parts = [render.freshnessLabel(status)];
  if (off && !refreshed) parts.push('not synced: auto-indexing is off, refresh=true syncs');
  if (syncError) parts.push(`sync failed: ${message(syncError)}`);
  return parts.join(' · ');
}

function budgetOf(context, value, kind) {
  const fromConfig = context.config?.defaultBudgetTokens?.[kind];
  const chosen = value ?? (Number.isInteger(fromConfig) ? fromConfig : DEFAULT_CONFIG.defaultBudgetTokens[kind]);
  return Math.min(BUDGET_RANGE.max, Math.max(BUDGET_RANGE.min, chosen));
}

function staleOf(context, status, paths) {
  if (!(count(status?.dirty) > 0)) return null;
  const named = [...new Set(paths.filter((p) => typeof p === 'string' && p.length > 0))];
  if (named.length === 0) return null;
  const dirty = dirtyPaths(context.db, named);
  const hit = named.filter((p) => dirty.has(p));
  if (hit.length === 0) return null;
  return { paths: hit.slice(0, 3), more: Math.max(0, hit.length - 3) };
}

function notice(operation, args, summary, hint, freshness = '', rows = []) {
  return text(render.renderNotice({ operation, args, summary, hint, freshness, rows }));
}

function normalizePath(root, value) {
  if (value === undefined) return undefined;
  let p = path.isAbsolute(value) ? displayPath(root, value) : value;
  if (process.platform === 'win32') p = p.split('\\').join('/');
  return p.replace(/^\.\//, '').replace(/^\/+/, '');
}

function affectedOf(p, root) {
  return [...new Set((p.files ?? []).map((value) => normalizePath(root, value)))];
}

function lookupArgs(operation, p, file, affectedFiles) {
  if (operation === 'search') return quote(p.query);
  if (operation === 'outline') return quote(file);
  if (operation === 'affected') return affectedFiles.join(', ');
  return quote([p.name, file].filter(Boolean).join(' '));
}

async function statusTool(p, context) {
  const refresh = p.refresh === true;
  const { status, syncError, off } = await prepare(context, { refresh });
  const meta = { refresh, syncError, offBy: off ? 'config' : null };
  return text(render.renderStatus(status, meta));
}

async function lookupTool(p, context) {
  const { status, syncError, off } = await prepare(context);
  const freshness = freshnessText(status, syncError, { off });
  const budget = budgetOf(context, p.budget, 'lookup');
  const { operation } = p;
  const file = normalizePath(context.root, p.file);
  const affectedFiles = operation === 'affected' ? affectedOf(p, context.root) : null;
  const args = lookupArgs(operation, p, file, affectedFiles);
  if (status?.state === 'empty') {
    return notice(operation, args, 'not indexed', 'project is not indexed yet; use Read/Grep for now. code_index_status explains why.');
  }
  const { db } = context;
  const limit = p.limit ?? LIMIT_RANGE.default;
  const meta = { budget, freshness };
  try {
    switch (operation) {
      case 'search': {
        const ask = { query: p.query, kind: null, limit: limit + 1 };
        const info = {};
        const prepared = graphQueries.prepareSearch(db, ask);
        const scan = prepared.partial
          ? await scanPropertyReads({ root: context.root, db, query: p.query, maxFileBytes: context.config.maxFileBytes })
          : null;
        const rows = graphQueries.search(db, ask, info, {
          ...(scan ? { propertyReads: () => scan } : {}),
          prepared,
        });
        const shown = head(rows, limit);
        return text(render.renderSearch(shown, {
          ...meta, query: p.query, more: rows.length > limit, ...info, stale: staleOf(context, status, shown.map((row) => row.path)),
        }));
      }
      case 'symbol': {
        const result = graphQueries.symbol(db, { name: p.name, path: file, qual: undefined });
        const body = p.body && result?.symbol ? readBody(context.root, result.symbol) : null;
        const mentioned = result
          ? [result.symbol?.path, ...(result.callers ?? []).map((row) => row.path), ...(result.callees ?? []).map((row) => row.path)]
          : [];
        return text(render.renderSymbol(result, { ...meta, name: p.name, file, body, stale: staleOf(context, status, mentioned) }));
      }
      case 'callers':
      case 'callees': {
        const rows = graphQueries[operation](db, { name: p.name, path: file, limit: limit + 1 });
        const shown = head(rows, limit);
        const out = { ...meta, name: p.name, file, more: rows.length > limit, stale: staleOf(context, status, shown.map((row) => row.path)) };
        return text(operation === 'callers' ? render.renderCallers(shown, out) : render.renderCallees(shown, out));
      }
      case 'impact': {
        const depth = p.depth ?? DEPTH_RANGE.default;
        const result = graphQueries.impact(db, { name: p.name, path: file, depth });
        const nodes = Array.isArray(result?.nodes) ? result.nodes : [];
        const shown = head(nodes, limit);
        return text(
          render.renderImpact(
            { ...result, nodes: shown },
            { ...meta, name: p.name, file, depth, more: nodes.length > limit, stale: staleOf(context, status, shown.map((node) => node.path)) },
          ),
        );
      }
      case 'outline': {
        const rows = graphQueries.outline(db, { path: file });
        return text(render.renderOutline(rows, { ...meta, file, stale: staleOf(context, status, [file]) }));
      }
      case 'cycles':
        return text(render.renderCycles(graphQueries.importCycles(db, { limit }), meta));
      case 'affected': {
        const depth = p.depth ?? AFFECTED_DEPTH_DEFAULT;
        const result = graphQueries.affectedTests(db, { files: affectedFiles, depth, limit: limit + 1 });
        const shown = head(result.tests, limit);
        return text(
          render.renderAffected(
            { ...result, tests: shown },
            { ...meta, files: affectedFiles, depth, more: result.tests.length > limit },
          ),
        );
      }
      default:
        throw invalid('code_index_lookup', 'operation', `must be one of ${OPERATIONS.join(', ')}`, p.operation);
    }
  } catch (err) {
    return notice(operation, args, 'query failed', `the index could not be queried (${message(err)}); code_index_status reports the index state.`, freshness);
  }
}

async function mapTool(p, context) {
  const { status, syncError, off } = await prepare(context);
  const freshness = freshnessText(status, syncError, { off });
  const budget = budgetOf(context, p.budget, 'map');
  const target = normalizePath(context.root, p.path);
  if (status?.state === 'empty') {
    return notice('map', quote(target ?? ''), 'not indexed', 'project is not indexed yet; use Glob/Read for now. code_index_status explains why.');
  }
  try {
    const result = graphMap.repoMap(context.db, { path: target, budgetTokens: budget });
    return text(render.renderMap(result, { path: target, budget, freshness }));
  } catch (err) {
    return notice('map', quote(target ?? ''), 'query failed', `the index could not be queried (${message(err)}); code_index_status reports the index state.`, freshness);
  }
}

function readBody(root, symbol) {
  const rel = String(symbol.path ?? '');
  const start = symbol.startLine ?? symbol.start_line;
  const end = symbol.endLine ?? symbol.end_line;
  const lineCount = Number.isInteger(start) && Number.isInteger(end) ? end - start + 1 : 0;
  if (!Number.isInteger(start) || lineCount < 1) return { error: 'symbol has no line range in the index' };
  if (lineCount > render.INLINE_BODY_MAX_LINES) return { lineCount };
  const abs = path.resolve(root, rel);
  if (!isInside(root, abs)) return { error: `path is outside the workspace: ${rel}` };
  if (isCredentialPath(rel)) return { error: `file is not readable: ${rel}` };
  try {
    // Follow links before reading: a tracked source path replaced by a link must not reach a
    // credential file or anything outside the project.
    const real = fs.realpathSync.native(abs);
    if (!isInside(fs.realpathSync.native(root), real)) return { error: `file is outside the workspace: ${rel}` };
    const realRel = path.relative(fs.realpathSync.native(root), real).split(path.sep).join('/');
    if (isCredentialPath(realRel)) return { error: `file is not readable: ${rel}` };
    if (fs.statSync(real).size > MAX_BODY_READ_BYTES) return { lineCount };
    const lines = fs.readFileSync(real, 'utf8').split(/\r?\n/).slice(start - 1, end);
    return { lines };
  } catch (err) {
    return { error: `cannot read ${rel} (${err?.code ?? message(err)}); the index may be stale` };
  }
}

/**
 * Run one tool against a context `{ root, config, indexer, db }`.
 * @returns {Promise<{ ok: boolean, text: string }>}
 */
export async function runTool(name, args, context) {
  if (name !== 'code_index_status' && name !== 'code_index_lookup' && name !== 'code_index_map') {
    return { ok: false, text: `[${name}] unknown code-index tool.` };
  }
  let params;
  try {
    params = validate(name, args);
  } catch (err) {
    return { ok: false, text: `[${name}] ${message(err)}` };
  }
  try {
    if (name === 'code_index_status') return { ok: true, text: await statusTool(params, context) };
    if (name === 'code_index_lookup') return { ok: true, text: await lookupTool(params, context) };
    return { ok: true, text: await mapTool(params, context) };
  } catch (err) {
    return { ok: false, text: `[${name}] ${message(err)}` };
  }
}
