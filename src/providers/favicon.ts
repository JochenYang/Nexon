/**
 * Favicon lookup for providers that ship no bundled mark.
 *
 * The page asks the local service instead of loading a remote image directly: the page's CSP
 * forbids arbitrary image hosts, and routing the lookup through the service keeps every address
 * check in one place. Every candidate URL is resolved and pinned like a provider probe — loopback
 * and private gateways stay allowed (a custom provider may be local), while link-local and cloud
 * metadata targets are refused — redirects are never followed, and only a bounded image body is
 * read. A failure is simply `null`; the page falls back to the provider's first letter.
 */

import http from "node:http";
import https from "node:https";
import net from "node:net";
import { resolveProbeTarget } from "./probe.js";

export interface FaviconResult {
  bytes: Buffer;
  contentType: string;
}

const TIMEOUT_MS = 4_000;
const MAX_BYTES = 256 * 1024;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_FAILURE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 256;

const ALLOWED_TYPES = new Set([
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/svg+xml",
]);

interface CacheEntry {
  result: FaviconResult | null;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

function cacheGet(key: string): CacheEntry | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  return entry;
}

function cacheSet(key: string, result: FaviconResult | null): void {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, {
    result,
    expiresAt: Date.now() + (result ? CACHE_TTL_MS : CACHE_FAILURE_TTL_MS),
  });
}

/** Candidate icon URLs for one base address, most likely first. */
export function faviconCandidates(apiBase: string): URL[] {
  let base: URL;
  try {
    base = new URL(apiBase);
  } catch {
    return [];
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") return [];
  if (base.username || base.password) return [];
  const origins = new Set<string>([base.origin]);
  // API hosts commonly live on `api.example.com` while the site's icon lives on `example.com`.
  const host = base.hostname;
  if (!net.isIP(host) && (host.startsWith("api.") || host.startsWith("www."))) {
    const bare = host.slice(4);
    if (bare.includes(".")) origins.add(`${base.protocol}//${bare}`);
  }
  const candidates: URL[] = [];
  for (const origin of origins) {
    for (const path of ["/favicon.ico", "/favicon.png"]) {
      try {
        candidates.push(new URL(path, origin));
      } catch {
        // skip malformed candidate
      }
    }
  }
  return candidates;
}

function sniffImageType(bytes: Buffer): string | undefined {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (bytes.length >= 4 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0) {
    return "image/x-icon";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString("ascii") === "GIF8") {
    return "image/gif";
  }
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF"
    && bytes.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  const head = bytes.subarray(0, 256).toString("utf8").trimStart().toLowerCase();
  if (head.startsWith("<svg") || head.startsWith("<?xml") && head.includes("<svg")) {
    return "image/svg+xml";
  }
  return undefined;
}

function fetchOne(url: URL, timeoutMs: number): Promise<FaviconResult | null> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let agent: http.Agent | https.Agent | undefined;
    const done = (value: FaviconResult | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      agent?.destroy();
      resolve(value);
    };

    const ctl = new AbortController();
    // The budget covers DNS resolution as well as the request: a slow resolver must not hold the
    // route open past the timeout.
    timer = setTimeout(() => {
      ctl.abort();
      done(null);
    }, timeoutMs);

    void resolveProbeTarget(url, { allowPrivate: true, forbidLinkLocal: true }).then((resolved) => {
      if (settled) return;
      const secure = url.protocol === "https:";
      const lookup: net.LookupFunction = (_hostname, options, callback) => {
        if (options?.all) callback(null, [{ address: resolved.address, family: resolved.family }]);
        else callback(null, resolved.address, resolved.family);
      };
      agent = secure
        ? new https.Agent({ keepAlive: false, lookup })
        : new http.Agent({ keepAlive: false, lookup });
      let req: http.ClientRequest;
      try {
        req = (secure ? https : http).request(
          url,
          {
            method: "GET",
            headers: { Accept: "image/*,*/*;q=0.8", "User-Agent": "Nexon" },
            agent,
            signal: ctl.signal,
          },
          (response) => {
            const status = response.statusCode ?? 0;
            if (status < 200 || status >= 300) {
              response.destroy();
              done(null);
              return;
            }
            const header = String(response.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
            const chunks: Buffer[] = [];
            let total = 0;
            response.on("data", (chunk: Buffer) => {
              total += chunk.length;
              if (total > MAX_BYTES) {
                response.destroy();
                done(null);
                return;
              }
              chunks.push(chunk);
            });
            response.on("end", () => {
              const bytes = Buffer.concat(chunks);
              if (bytes.length === 0) return done(null);
              const sniffed = sniffImageType(bytes);
              let contentType: string | undefined;
              if (ALLOWED_TYPES.has(header)) contentType = header;
              else if ((header === "application/octet-stream" || header === "") && sniffed) contentType = sniffed;
              if (!contentType) return done(null);
              // A declared HTML/text body never becomes an image even if its type was wrong.
              if (contentType === "image/svg+xml" && !sniffed) return done(null);
              done({ bytes, contentType });
            });
            response.on("error", () => done(null));
          },
        );
      } catch {
        done(null);
        return;
      }
      req.on("error", () => done(null));
      req.end();
    }).catch(() => done(null));
  });
}

/**
 * Look up a favicon for `apiBase`. Returns `null` when no candidate answers with an image; the
 * caller renders its fallback. Results are cached in memory per base address.
 */
export async function fetchFavicon(apiBase: string, opts: { timeoutMs?: number } = {}): Promise<FaviconResult | null> {
  const key = apiBase.trim();
  if (!key) return null;
  const cached = cacheGet(key);
  if (cached) return cached.result;
  const candidates = faviconCandidates(key);
  if (candidates.length === 0) return null;
  const budget = Math.max(500, Math.min(opts.timeoutMs ?? TIMEOUT_MS, 10_000));
  const deadline = Date.now() + budget;
  let found: FaviconResult | null = null;
  for (const candidate of candidates) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    found = await fetchOne(candidate, Math.min(remaining, 2_500));
    if (found) break;
  }
  cacheSet(key, found);
  return found;
}

/** Test-only: drop cached lookups. */
export function clearFaviconCache(): void {
  cache.clear();
}
