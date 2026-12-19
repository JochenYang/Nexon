/**
 * `fetch`: read-only GET, or POST with a JSON body, with the safety properties the plan requires.
 *
 *  - Only http(s); only GET or POST (a JSON body is allowed with POST only).
 *  - Every hop is classified before a socket opens: loopback, private, CGNAT,
 *    link-local (including the cloud-metadata addresses) and metadata host
 *    names are refused. The checked address is pinned into the connection with
 *    a custom `lookup`, so a second DNS answer (rebinding) cannot move the
 *    request elsewhere.
 *  - Redirects are followed by hand, at most {@link MAX_REDIRECTS} times, and
 *    each hop is classified again. A redirected POST follows the HTTP rule:
 *    301/302/303 becomes a plain GET with no body; 307/308 repeats the POST.
 *  - The response body is capped at {@link MAX_RESPONSE_BYTES}; the text handed
 *    back is capped at `maxChars`. DNS, connect and read all sit inside the
 *    same timeout window.
 *  - HTML is reduced to text without a browser or a third-party library.
 *  - URL credentials (userinfo, credential-looking query params) are stripped
 *    from every URL this module prints. Failures return readable text; they
 *    never throw.
 *  - `downloadGuarded` lends the same transport to a file download (a plugin
 *    package): https only, pinned on every hop, and never handed back in part.
 */

import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";

import { isForbiddenTarget, resolveProbeTarget } from "../providers/probe.js";
import { blockedNetworkUrl } from "../policy.js";
import { sanitizeText, sanitizeUrl } from "../trace.js";

export const DEFAULT_MAX_CHARS = 20_000;
/** Hard cap on bytes read from one response, whatever `maxChars` asks for. */
export const MAX_RESPONSE_BYTES = 1024 * 1024;
/** Hard cap on a POST JSON request body. */
export const MAX_POST_BODY_BYTES = 64 * 1024;
export const MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_CHARS_CAP = MAX_RESPONSE_BYTES;
export type FetchMethod = "GET" | "POST";

export const FETCH_TOOL = {
  type: "function",
  function: {
    name: "fetch",
    description:
      "Fetch a web page or API over http(s) and return the response as plain text. GET reads a page; POST sends a UTF-8 JSON body (up to 64 KiB) with Content-Type application/json, for APIs that need it. "
      + "Use it to read documentation, issues, articles or query JSON APIs instead of shelling out to curl or writing a script. "
      + "Redirects are followed up to 3 times. The response is capped at 1 MiB and the returned text at maxChars characters. "
      + "Loopback, private, link-local and cloud-metadata addresses are refused. "
      + "It reaches the network, so plan and confirm mode ask for approval before it runs.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "The absolute http(s) URL to read." },
        method: {
          type: "string",
          enum: ["GET", "POST"],
          description: "HTTP method: GET (default) or POST.",
        },
        body: {
          type: "string",
          description: "UTF-8 JSON request body, only with method POST (maximum 64 KiB).",
        },
        maxChars: {
          type: "integer",
          description: `Maximum characters of extracted text to return (default ${DEFAULT_MAX_CHARS}).`,
        },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
};

export interface FetchOptions {
  /** Test-only: allow loopback/private targets, like the provider probe's escape hatch. */
  allowPrivate?: boolean;
  /** Test-only: resolve the host with this function instead of DNS. */
  resolver?: (host: string) => Promise<Array<{ address: string; family: number }>>;
  /** Test-only: dial this address after the resolved target was approved. */
  connectTo?: string;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  signal?: AbortSignal;
}

export interface FetchOutcome {
  ok: boolean;
  text: string;
  status?: number;
  finalUrl?: string;
  truncated?: boolean;
  /** Sources this fetch read, when it succeeded: the page's title (or host) and final URL. */
  sources?: Array<{ title: string; url: string }>;
}

interface Resolved {
  address: string;
  family: number;
}

interface HopResult {
  status: number;
  statusText: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  truncated: boolean;
}

/** The hop's body and metadata, or a readable failure. */
type Hop = { ok: true; value: HopResult } | { ok: false; error: string };

/* -------------------------------------------------------------------------- */
/* arguments                                                                   */
/* -------------------------------------------------------------------------- */

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** `maxChars`: a positive integer, else the default; never above the byte cap. */
export function maxCharsOf(raw: unknown): number {
  const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_MAX_CHARS;
  return Math.min(Math.max(1, Math.floor(value)), MAX_CHARS_CAP);
}

/** `method`: GET when absent, otherwise GET or POST (case-insensitive); null when unsupported. */
export function methodOf(raw: unknown): FetchMethod | null {
  if (raw === undefined || raw === null || raw === "") return "GET";
  if (typeof raw !== "string") return null;
  const value = raw.trim().toUpperCase();
  return value === "GET" || value === "POST" ? value : null;
}

export type FetchBodyCheck =
  | { ok: true; body: string }
  | { ok: false; error: string };

/** Validate `body` against the method before any socket opens. */
export function fetchBodyOf(rawBody: unknown, method: FetchMethod): FetchBodyCheck {
  if (rawBody === undefined || rawBody === null) return { ok: true, body: "" };
  if (typeof rawBody !== "string") return { ok: false, error: "body must be a JSON string" };
  if (method !== "POST") {
    return rawBody.length > 0
      ? { ok: false, error: "body is only allowed with method POST" }
      : { ok: true, body: "" };
  }
  if (rawBody.length === 0) return { ok: true, body: "" };
  if (Buffer.byteLength(rawBody, "utf8") > MAX_POST_BODY_BYTES) {
    return { ok: false, error: `the POST body is over ${MAX_POST_BODY_BYTES} bytes` };
  }
  try {
    JSON.parse(rawBody);
  } catch {
    return { ok: false, error: "the POST body is not valid JSON" };
  }
  return { ok: true, body: rawBody };
}

/* -------------------------------------------------------------------------- */
/* URLs and credentials                                                        */
/* -------------------------------------------------------------------------- */

/** An absolute http(s) URL, or null. */
export function parseFetchUrl(raw: unknown): URL | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const url = new URL(raw.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** A URL safe to print: userinfo and credential-looking query params removed. */
function safeUrl(url: URL): string {
  return sanitizeUrl(url.toString());
}

/** Credential fragments of one raw URL, for redacting text a library produced. */
function urlSecrets(raw: string): string[] {
  const out: string[] = [];
  try {
    const url = new URL(raw);
    if (url.username) out.push(url.username);
    if (url.password) out.push(url.password);
    for (const [key, value] of url.searchParams) {
      if (/token|key|auth|password|secret|sig/i.test(key) && value) out.push(value);
    }
  } catch {
    // Not a URL: nothing to extract; the textual scrub below still applies.
  }
  // Very short values would mangle ordinary words without protecting anything.
  return [...new Set(out.filter((value) => value.length >= 3))];
}

/** Remove credentials from an error text that may contain a raw URL. */
function scrub(text: string, secrets: readonly string[]): string {
  let out = sanitizeText(text, 500);
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join("[redacted]");
  }
  return out
    .replace(/([?&])([^=&\s]*(?:token|key|auth|password|secret|sig)[^=&\s]*)=[^&\s]+/gi, "$1$2=[redacted]")
    .replace(/(\/\/)[^/@\s]+@/g, "$1[redacted]@");
}

function messageOf(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return sanitizeText(raw, 500) || "request failed";
}

/* -------------------------------------------------------------------------- */
/* resolution                                                                  */
/* -------------------------------------------------------------------------- */

function hostOf(url: URL): string {
  return url.hostname.replace(/^\[/, "").replace(/\]$/, "");
}

function defaultResolver(host: string): Promise<Resolved[]> {
  return dns.promises.lookup(host, { all: true }).then((rows) =>
    rows.map((row) => ({ address: row.address, family: row.family })));
}

/** DNS inside the timeout window: a slow resolver must not hang the turn. */
async function resolveWithin(host: string, opts: FetchOptions): Promise<Resolved[]> {
  const budget = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const resolve = opts.resolver ?? defaultResolver;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      resolve(host),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`DNS lookup timed out after ${budget}ms`)), budget);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Classify one hop and return the address to pin. The public-vs-private check
 * is `resolveProbeTarget`'s: metadata host names are refused before DNS, every
 * resolved address must be public, and the returned row is the one dialled.
 */
async function resolveTarget(url: URL, opts: FetchOptions): Promise<Resolved> {
  const host = hostOf(url);
  if (isForbiddenTarget(host)) {
    throw new Error("the target is a link-local or cloud-metadata address");
  }
  let rows: Resolved[];
  if (net.isIP(host) !== 0) {
    rows = [{ address: host, family: net.isIP(host) }];
  } else {
    rows = await resolveWithin(host, opts);
  }
  try {
    return await resolveProbeTarget(url, {
      allowPrivate: opts.allowPrivate,
      forbidLinkLocal: true,
      resolver: async () => rows,
    });
  } catch (err) {
    throw new Error(messageOf(err).replace(/The provider URL/g, "The URL"));
  }
}

/** A `lookup` that can only answer with the address already checked. */
function pinnedLookup(resolved: Resolved): net.LookupFunction {
  return (_hostname, options, callback) => {
    if (options?.all) callback(null, [{ address: resolved.address, family: resolved.family }]);
    else callback(null, resolved.address, resolved.family);
  };
}

/* -------------------------------------------------------------------------- */
/* transport                                                                   */
/* -------------------------------------------------------------------------- */

/** One request to one already-classified hop. Never follows a redirect. */
function requestOnce(
  url: URL,
  resolved: Resolved,
  opts: FetchOptions,
  requestSpec: { method?: FetchMethod; body?: string } = {},
): Promise<Hop> {
  const method = requestSpec.method ?? "GET";
  const body = method === "POST" ? requestSpec.body ?? "" : "";
  const bodyBytes = body ? Buffer.byteLength(body, "utf8") : 0;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? MAX_RESPONSE_BYTES;
  const signal = opts.signal;

  return new Promise<Hop>((resolve) => {
    // Test-only: connect to a known local stub after the target was approved.
    const dial = opts.connectTo && net.isIP(opts.connectTo) !== 0
      ? { address: opts.connectTo, family: net.isIP(opts.connectTo) }
      : resolved;
    const secure = url.protocol === "https:";
    const agent = secure
      ? new https.Agent({ keepAlive: false, lookup: pinnedLookup(dial) })
      : new http.Agent({ keepAlive: false, lookup: pinnedLookup(dial) });
    const controller = new AbortController();
    let request: http.ClientRequest | undefined;
    let settled = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;

    const done = (result: Hop): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      agent.destroy();
      resolve(result);
    };
    const fail = (error: string): void => done({ ok: false, error });
    const onAbort = (): void => {
      controller.abort();
      request?.destroy();
      fail("the turn was interrupted");
    };

    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      request?.destroy();
      fail(`timed out after ${timeoutMs}ms`);
    }, timeoutMs);

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const headers: Record<string, string> = {
        "User-Agent": "Nexon-Fetch/1.0",
        Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8,*/*;q=0.5",
      };
      if (method === "POST") {
        headers["Content-Length"] = String(bodyBytes);
        headers["Content-Type"] = "application/json; charset=utf-8";
      }
      request = (secure ? https : http).request(url, {
        method,
        headers,
        agent,
        signal: controller.signal,
      });
    } catch (err) {
      fail(messageOf(err));
      return;
    }

    request.on("error", (err) => {
      fail(timedOut ? `timed out after ${timeoutMs}ms` : messageOf(err));
    });
    request.on("response", (response) => {
      const status = response.statusCode ?? 0;
      const statusText = response.statusMessage ?? "";
      const headers = response.headers;
      if (status >= 300 && status < 400) {
        response.on("error", () => { /* the socket is being dropped on purpose */ });
        response.resume();
        response.destroy();
        done({ ok: true, value: { status, statusText, headers, body: Buffer.alloc(0), truncated: false } });
        return;
      }

      const chunks: Buffer[] = [];
      let total = 0;
      let truncated = false;
      response.on("data", (chunk: Buffer) => {
        if (settled) return;
        if (total + chunk.length > maxBytes) {
          const keep = maxBytes - total;
          if (keep > 0) chunks.push(chunk.subarray(0, keep));
          truncated = true;
          response.destroy();
          done({ ok: true, value: { status, statusText, headers, body: Buffer.concat(chunks), truncated } });
          return;
        }
        total += chunk.length;
        chunks.push(chunk);
      });
      response.on("end", () => {
        done({ ok: true, value: { status, statusText, headers, body: Buffer.concat(chunks), truncated } });
      });
      response.on("error", (err) => fail(messageOf(err)));
    });
    request.end(bodyBytes > 0 ? Buffer.from(body, "utf8") : undefined);
  });
}

export interface DownloadOptions extends FetchOptions {
  /** A response with more bytes than this is a failure; a file is never handed back in part. */
  maxBytes: number;
  /** Test-only: follow plain http, so a loopback stub can stand in for the package host. */
  allowHttp?: boolean;
}

/**
 * Download one file with the rule the `fetch` tool keeps: only https, and every hop, redirects
 * included, is classified before a socket opens with its checked address pinned, so an address
 * can lead the request neither to this machine nor to the network around it. Where the tool
 * returns a readable outcome, this throws: the caller names the file in its own message, and no
 * message here carries an address or its credentials.
 *
 * The network allowlist is not consulted. It bounds what the model's tools may reach; a package
 * is fetched because the person chose to install it, not on the model's behalf.
 */
export async function downloadGuarded(rawUrl: string, opts: DownloadOptions): Promise<Buffer> {
  const maxBytes = Math.max(1, opts.maxBytes);
  const maxRedirects = Math.max(0, opts.maxRedirects ?? MAX_REDIRECTS);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let current = parseFetchUrl(rawUrl);
  if (!current) throw new Error("the address is not an absolute http(s) URL");

  for (let hop = 0; ; hop += 1) {
    if (current.protocol !== "https:" && !(opts.allowHttp && current.protocol === "http:")) {
      throw new Error(hop === 0 ? "the address is not https" : "refusing a redirect to a scheme other than https");
    }
    // DNS, connect and read share one window per hop, as for the tool.
    const hopStart = Date.now();
    const remaining = (): number => Math.max(1, timeoutMs - (Date.now() - hopStart));
    const resolved = await resolveTarget(current, { ...opts, timeoutMs: remaining() });
    const result = await requestOnce(current, resolved, { ...opts, maxBytes, timeoutMs: remaining() });
    if (!result.ok) throw new Error(result.error);
    const response = result.value;
    if (response.truncated) throw new Error(`the response is larger than ${maxBytes} bytes`);

    if (response.status >= 300 && response.status < 400) {
      const location = firstHeader(response.headers.location);
      if (!location) throw new Error(`HTTP ${response.status} has no Location header; not following`);
      if (hop === maxRedirects) throw new Error(`too many redirects (limit ${maxRedirects})`);
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw new Error(`HTTP ${response.status} has an unusable Location header; not following`);
      }
      current = next;
      continue;
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`the request failed with HTTP ${response.status}`);
    }
    return response.body;
  }
}

/* -------------------------------------------------------------------------- */
/* HTML to text                                                                */
/* -------------------------------------------------------------------------- */

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => codePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => codePoint(parseInt(dec, 10)))
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/gi, "&");
}

function codePoint(value: number): string {
  if (!Number.isFinite(value) || value < 0 || value > 0x10ffff) return "";
  try {
    return String.fromCodePoint(value);
  } catch {
    return "";
  }
}

/**
 * Drop every `<!-- ... -->` block without a lazy regex. An unclosed comment
 * hides the rest of the document; that is what a browser shows too.
 */
function stripComments(html: string): string {
  let out = "";
  let index = 0;
  for (;;) {
    const open = html.indexOf("<!--", index);
    if (open < 0) return out + html.slice(index);
    out += html.slice(index, open);
    const close = html.indexOf("-->", open + 4);
    if (close < 0) return out;
    index = close + 3;
  }
}

/**
 * Drop one element's content (`script`, `style`, …) in linear time. A lazy
 * `[\s\S]*?` regex rescans to the end for every unterminated opening tag, which
 * a hostile page can turn into quadratic work; this walk cannot.
 */
function stripElement(html: string, tag: string): string {
  const needle = `<${tag}`;
  const lower = html.toLowerCase();
  let out = "";
  let index = 0;
  for (;;) {
    const open = lower.indexOf(needle, index);
    if (open < 0) return out + html.slice(index);
    const after = lower[open + needle.length] ?? "";
    if (after && !/[\s/>]/.test(after)) {
      // `<scripture>` is text, not a script element: keep it and keep looking.
      out += html.slice(index, open + needle.length);
      index = open + needle.length;
      continue;
    }
    out += html.slice(index, open);
    const openEnd = lower.indexOf(">", open);
    if (openEnd < 0) return out; // malformed: nothing after is shown
    const close = lower.indexOf(`</${tag}`, openEnd + 1);
    if (close < 0) return out; // unclosed: drop the rest, as a browser would
    const closeEnd = lower.indexOf(">", close);
    if (closeEnd < 0) return out;
    index = closeEnd + 1;
  }
}

/** How much of a page is searched for its `<title>`: tags live in the head, and the scan is linear. */
const TITLE_SCAN_LIMIT = 64 * 1024;
const TITLE_TEXT_LIMIT = 2048;

/**
 * The document's `<title>`, decoded and collapsed to one bounded line; empty when there is none.
 * Found by linear index scans in a bounded head window rather than a regular expression, so a
 * hostile page full of unclosed tags cannot make extracting the title take quadratic time.
 */
function htmlTitle(html: string): string {
  const head = html.slice(0, TITLE_SCAN_LIMIT);
  // ASCII-only folding keeps every index aligned with `head`, so a character whose lowercase
  // expands (like U+0130) cannot shift the slice that reads the title.
  const lower = head.replace(/[A-Z]/g, (char) => char.toLowerCase());
  let from = 0;
  for (;;) {
    const open = lower.indexOf("<title", from);
    if (open < 0) return "";
    const after = lower[open + 6] ?? "";
    if (after && !/[\s/>]/.test(after)) {
      from = open + 6; // `<titlefoo>` is not a title element; keep looking
      continue;
    }
    const openEnd = lower.indexOf(">", open);
    if (openEnd < 0) return "";
    const close = lower.indexOf("</title", openEnd + 1);
    if (close < 0) return "";
    const raw = head.slice(openEnd + 1, close).slice(0, TITLE_TEXT_LIMIT);
    return sanitizeText(decodeEntities(raw).replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim(), 200);
  }
}

/**
 * Reduce HTML to readable text: script/style/noscript/template bodies and
 * comments disappear, block elements become line breaks, list items keep a
 * `- ` marker, and entities are decoded. Deliberately regex-based: no parser,
 * no browser, no dependency.
 */
export function htmlToText(html: string): string {
  let body = stripComments(html);
  for (const tag of ["script", "style", "noscript", "template"]) body = stripElement(body, tag);

  const text = body
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|section|article|header|footer|main|nav|aside|tr|blockquote|pre|table|ul|ol|dl|figure|figcaption|h[1-6])\s*>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<h[1-6]\b[^>]*>/gi, "\n\n")
    .replace(/<\/(?:td|th)\s*>/gi, "\t")
    .replace(/<[^>]+>/g, "");

  return decodeEntities(text)
    .split(/\r?\n/)
    .map((line) => line.replace(/[^\S\n]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/* -------------------------------------------------------------------------- */
/* body decoding                                                               */
/* -------------------------------------------------------------------------- */

function firstHeader(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] ?? "" : value ?? "";
}

function charsetOf(contentType: string): string {
  const match = /charset\s*=\s*"?([^";\s]+)/i.exec(contentType);
  return match?.[1] ?? "utf-8";
}

function decodeBody(body: Buffer, contentType: string): string {
  try {
    return new TextDecoder(charsetOf(contentType)).decode(body);
  } catch {
    return new TextDecoder("utf-8").decode(body);
  }
}

function isHtml(contentType: string, text: string): boolean {
  if (/html/i.test(contentType)) return true;
  return !contentType && /^\s*(?:<!doctype\s+html|<html|<head|<body)/i.test(text);
}

function isTextual(contentType: string): boolean {
  const type = contentType.split(";")[0].trim().toLowerCase();
  if (!type) return true;
  return type.startsWith("text/")
    || /(?:json|xml|javascript|ecmascript|x-www-form-urlencoded|yaml|csv|html)/.test(type);
}

/* -------------------------------------------------------------------------- */
/* tool entry point                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Run the `fetch` tool. Every failure is a readable outcome; the function does
 * not throw, and no error text carries the URL's credentials.
 */
export async function runFetch(rawArgs: unknown, opts: FetchOptions = {}): Promise<FetchOutcome> {
  const args = asRecord(rawArgs);
  const rawUrl = typeof args.url === "string" ? args.url : "";
  const maxChars = maxCharsOf(args.maxChars);
  const maxBytes = Math.min(Math.max(1, opts.maxBytes ?? MAX_RESPONSE_BYTES), MAX_RESPONSE_BYTES);
  const maxRedirects = Math.max(0, opts.maxRedirects ?? MAX_REDIRECTS);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const secrets = urlSecrets(rawUrl);

  const url = parseFetchUrl(rawUrl);
  if (!url) {
    return { ok: false, text: '[fetch] a valid absolute http(s) "url" is required; nothing was fetched.' };
  }
  const method = methodOf(args.method);
  if (!method) {
    return { ok: false, text: '[fetch] "method" must be GET or POST; nothing was fetched.' };
  }
  const bodyCheck = fetchBodyOf(args.body, method);
  if (!bodyCheck.ok) {
    return { ok: false, text: `[fetch] ${bodyCheck.error}; nothing was fetched.` };
  }

  try {
    let current = url;
    let currentMethod: FetchMethod = method;
    let currentBody = bodyCheck.body;
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      // Every hop is re-checked, not just the URL the model typed: a redirect is the request the
      // allowlist has to cover, and the answer says which hop it was.
      const blocked = blockedNetworkUrl(current.toString());
      if (blocked.length > 0) {
        const list = blocked.map((host) => `"${host}"`).join(", ");
        return {
          ok: false,
          text: `[fetch] hop ${hop + 1} (${safeUrl(current)}) targets ${list}, which is not on the network allowlist; not followed.`,
        };
      }
      // DNS, connect and read share one window per hop: a slow resolver must
      // not add its latency on top of a full request timeout.
      const hopStart = Date.now();
      const remaining = (): number => Math.max(1, timeoutMs - (Date.now() - hopStart));
      const resolved = await resolveTarget(current, { ...opts, timeoutMs: remaining() });
      const result = await requestOnce(
        current,
        resolved,
        { ...opts, maxBytes, timeoutMs: remaining() },
        { method: currentMethod, body: currentBody },
      );
      if (!result.ok) return { ok: false, text: `[fetch] ${result.error}; nothing was fetched.` };
      const response = result.value;

      if (response.status >= 300 && response.status < 400) {
        const location = firstHeader(response.headers.location);
        if (!location) {
          return {
            ok: false,
            status: response.status,
            text: `[fetch] HTTP ${response.status} from ${safeUrl(current)} has no Location header; not following.`,
          };
        }
        if (hop === maxRedirects) {
          return {
            ok: false,
            status: response.status,
            text: `[fetch] too many redirects (limit ${maxRedirects}); stopped at ${safeUrl(current)}.`,
          };
        }
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          return {
            ok: false,
            status: response.status,
            text: `[fetch] HTTP ${response.status} from ${safeUrl(current)} has an unusable Location header; not following.`,
          };
        }
        if (next.protocol !== "http:" && next.protocol !== "https:") {
          return {
            ok: false,
            status: response.status,
            text: `[fetch] refusing a redirect to ${next.protocol} (only http and https are followed).`,
          };
        }
        // HTTP semantics: 307/308 preserve the method and body; any other redirect of a POST
        // (301/302/303) is retried as a plain GET. A 307/308 is only repeated as POST within the
        // same origin: a cross-origin redirect (another host, port or a scheme downgrade) drops
        // the body rather than sending the JSON somewhere else or over plain http.
        if (currentMethod === "POST" && (
          response.status !== 307 && response.status !== 308
          || next.origin !== current.origin
        )) {
          currentMethod = "GET";
          currentBody = "";
        }
        current = next;
        continue;
      }

      if (response.status < 200 || response.status >= 300) {
        return {
          ok: false,
          status: response.status,
          text: `[fetch] HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""} for ${safeUrl(current)}.`,
        };
      }

      const contentType = firstHeader(response.headers["content-type"]);
      const decoded = decodeBody(response.body, contentType);
      const html = isHtml(contentType, decoded);
      const text = html ? htmlToText(decoded) : decoded;
      const finalUrl = safeUrl(current);
      const pageTitle = html ? htmlTitle(decoded) : "";
      const notes: string[] = [];
      if (response.truncated) {
        notes.push(`[truncated: the response exceeded the 1 MiB (${maxBytes}-byte) limit]`);
      }

      let shown = text.trim();
      let charTruncated = false;
      if (shown.length > maxChars) {
        shown = shown.slice(0, maxChars);
        charTruncated = true;
        notes.push(`[truncated: output limited to ${maxChars} characters]`);
      }

      const headline = `[fetch] ${currentMethod} ${safeUrl(current)} -> HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
      const lines = [headline];
      if (isTextual(contentType)) {
        lines.push("", shown || "(empty response)");
      } else {
        lines.push("", `(not shown: the response is ${contentType || "not text"}, ${response.body.length} bytes)`);
      }
      if (notes.length) lines.push("", ...notes);

      let host = finalUrl;
      try { host = new URL(finalUrl).hostname; } catch { /* keep the URL as the title */ }
      return {
        ok: true,
        status: response.status,
        finalUrl,
        truncated: response.truncated || charTruncated,
        text: lines.join("\n"),
        sources: [{ title: pageTitle || host, url: finalUrl }],
      };
    }
    return { ok: false, text: `[fetch] too many redirects (limit ${maxRedirects}).` };
  } catch (err) {
    return { ok: false, text: `[fetch] ${scrub(messageOf(err), secrets)}; nothing was fetched.` };
  }
}
