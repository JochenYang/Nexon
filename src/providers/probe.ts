/**
 * Provider reachability probe: "can this base URL answer a request with this key?"
 *
 * Security properties, all load-bearing:
 *  - The URL comes from the stored profile; the HTTP route never accepts one.
 *  - Every address the host resolves to must be public. Loopback, private,
 *    link-local (including the cloud-metadata address 169.254.169.254), CGNAT,
 *    multicast and reserved ranges are refused before a socket is opened.
 *  - The checked address is pinned into the connection through a custom
 *    `lookup`, so a second DNS answer (rebinding) cannot redirect the request.
 *  - Redirects are never followed: `node:http` has no redirect handling, and
 *    the status line is all this module looks at.
 *  - The response body is destroyed unread. Probe results carry a status code
 *    and an elapsed time, never upstream content.
 *  - The key only ever travels in a request header. Any error text is sanitized
 *    and the key is redacted, so a result object can be returned verbatim.
 */

import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";

import { sanitizeText } from "../trace.js";
import type { ProviderProtocol } from "./store.js";
import { anthropicBaseUrl } from "./url.js";

export interface ProbeTarget {
  /** The profile's own base URL, e.g. `https://api.openai.com/v1`. */
  apiBase: string;
  protocol: ProviderProtocol;
  /** Null means "no key configured": the request goes out unauthenticated. */
  apiKey: string | null;
  /**
   * Send the key as `Authorization: Bearer` whatever the protocol is. A signed-in profile's token
   * is always a bearer token, including on the Anthropic wire, which otherwise uses `x-api-key`.
   */
  bearer?: boolean;
  /** Extra request headers (a signed-in provider's client identity). */
  headers?: Record<string, string>;
  /** An explicit model-list URL from the profile's sign-in descriptor, when it has one. */
  modelsUrl?: string;
}

export interface ProbeOptions {
  timeoutMs?: number;
  /**
   * Test-only escape hatch: `probeProvider` is exercised against a loopback
   * stub to prove redirects are not followed and the body is not read. The
   * HTTP route never sets this.
   */
  allowPrivate?: boolean;
}

export interface ProbeResult {
  ok: boolean;
  /** HTTP status, or 0 when no response arrived (blocked, DNS, timeout). */
  status: number;
  ms: number;
  error?: string;
}

const DEFAULT_TIMEOUT_MS = 5_000;

/* -------------------------------------------------------------------------- */
/* address classification                                                      */
/* -------------------------------------------------------------------------- */

function ipv4Blocked(octets: number[]): boolean {
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 169 && b === 254) return true; // link-local, incl. cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true;
  // Reserved for documentation / benchmarking: nothing real is served there.
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
  if (a >= 224) return true; // multicast, reserved, broadcast
  return false;
}

/** Parse an IPv6 literal into 16 bytes. Null when it is not a valid literal. */
function ipv6Bytes(input: string): number[] | null {
  let text = input.split("%")[0].toLowerCase();
  if (text.includes(".")) {
    const at = text.lastIndexOf(":");
    if (at < 0) return null;
    const octets = text.slice(at + 1).split(".").map((part) => Number(part));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    text = `${text.slice(0, at + 1)}${high}:${low}`;
  }

  const halves = text.split("::");
  if (halves.length > 2) return null;
  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  } else {
    groups = text === "" ? [] : text.split(":");
  }
  if (groups.length !== 8) return null;

  const bytes: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const value = parseInt(group, 16);
    bytes.push((value >> 8) & 0xff, value & 0xff);
  }
  return bytes;
}

function ipv6Blocked(bytes: number[]): boolean {
  const embedded = bytes.slice(12);
  // :: and ::1, plus deprecated IPv4-compatible ::a.b.c.d.
  if (bytes.slice(0, 12).every((byte) => byte === 0)) {
    if (embedded[0] === 0 && embedded[1] === 0 && embedded[2] === 0) {
      return embedded[3] === 0 || embedded[3] === 1 || ipv4Blocked(embedded);
    }
    return ipv4Blocked(embedded);
  }
  // IPv4-mapped ::ffff:a.b.c.d
  if (bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return ipv4Blocked(embedded);
  }
  // IPv4-translated ::ffff:0:a.b.c.d — a different prefix from the mapped form.
  if (bytes.slice(0, 8).every((byte) => byte === 0) && bytes[8] === 0xff && bytes[9] === 0xff
    && bytes[10] === 0 && bytes[11] === 0) {
    return ipv4Blocked(embedded);
  }
  // 6to4 2002:a.b.c.d:: — the embedded IPv4 is the second through fifth byte.
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return ipv4Blocked(bytes.slice(2, 6));
  if ((bytes[0] & 0xfe) === 0xfc) return true; // fc00::/7 unique local
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) return true; // fec0::/10, the retired site-local range
  if (bytes[0] === 0xff) return true; // multicast
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return true; // 2001:db8::/32 docs
  const translatedByNat = nat64Embedded(bytes);
  if (translatedByNat !== undefined) return translatedByNat === null || ipv4Blocked(translatedByNat);
  return false;
}

/**
 * The IPv4 address a NAT64 prefix carries (RFC 6052): `undefined` in neither NAT64 block, and
 * `null` in the local-use block `64:ff9b:1::/48`, which callers hold whole. Only the well-known
 * prefix `64:ff9b::/96` is read: its length is fixed, so the address is always in the last 32
 * bits. A network may translate through any longer prefix inside the local-use block (RFC 8215),
 * so where the IPv4 address sits cannot be known here, and reading it as if the prefix were /48
 * would take an address that reaches this machine for a public one. The desktop's built-in browser
 * holds the same rule (`desktop/browser-guard.js`), and the table of addresses in tests pins both
 * to one answer.
 *
 * Reading the well-known prefix matters: on a network that reaches IPv4 through NAT64 every name
 * resolves into it, and holding the whole prefix would refuse all of them.
 */
function nat64Embedded(bytes: number[]): number[] | null | undefined {
  if (bytes[0] !== 0x00 || bytes[1] !== 0x64 || bytes[2] !== 0xff || bytes[3] !== 0x9b) return undefined;
  if (bytes.slice(4, 12).every((byte) => byte === 0)) return bytes.slice(12);
  return bytes[4] === 0x00 && bytes[5] === 0x01 ? null : undefined;
}

/**
 * True when an address must not be probed. Anything that is not an IP literal
 * is refused too: callers pass resolved addresses, not host names.
 */
export function isBlockedAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return ipv4Blocked(address.split(".").map(Number));
  if (family === 6) {
    const bytes = ipv6Bytes(address);
    return bytes ? ipv6Blocked(bytes) : true;
  }
  return true;
}

/**
 * Cloud-metadata host names. Fully qualified metadata names (and anything under
 * `metadata.`) are refused before DNS, because a private DNS zone could point
 * them at a metadata endpoint.
 */
const METADATA_HOSTNAMES = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.com",
  "metadata.tencentyun.com",
  "instance-data",
  "instance-data.ec2.internal",
]);

/**
 * True for the IPv4 ranges no provider may ever reach: link-local
 * (169.254.0.0/16, including the metadata IP) and Alibaba Cloud's metadata IP.
 * Shared by the v4 branch and the embedded IPv4 of mapped, translated, compatible and 6to4
 * IPv6 literals, so the two rules cannot drift apart.
 */
function ipv4Forbidden(octets: number[]): boolean {
  const [a, b, c, d] = octets;
  if (a === 169 && b === 254) return true; // 169.254.0.0/16, incl. 169.254.169.254
  if (a === 100 && b === 100 && c === 100 && d === 200) return true; // Alibaba Cloud metadata
  return false;
}

/**
 * True for link-local and cloud-metadata targets, which no provider may ever
 * reach. Loopback and private addresses are NOT included: discovery allows
 * them on purpose (local Ollama / LM Studio / vLLM gateways).
 */
export function isForbiddenTarget(hostOrAddress: string): boolean {
  const value = hostOrAddress
    .trim()
    .toLowerCase()
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    // Every trailing dot, not one: `169.254.169.254..` is not an address until they are gone.
    .replace(/\.+$/, "");
  if (value === "") return true;
  if (METADATA_HOSTNAMES.has(value) || value.startsWith("metadata.")) return true;

  // Drop an IPv6 scope suffix before classification ("fe80::1%eth0").
  const literal = value.split("%")[0];
  const family = net.isIP(literal);
  if (family === 4) return ipv4Forbidden(literal.split(".").map(Number));
  if (family === 6) {
    const bytes = ipv6Bytes(literal);
    if (!bytes) return true;
    const embedded = bytes.slice(12);
    // IPv4-compatible ::a.b.c.d (and :: / ::1, whose embedded v4 is not forbidden).
    if (bytes.slice(0, 12).every((byte) => byte === 0)) return ipv4Forbidden(embedded);
    // IPv4-mapped ::ffff:a.b.c.d — a literal the socket layer treats as IPv4.
    if (bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
      return ipv4Forbidden(embedded);
    }
    // IPv4-translated ::ffff:0:a.b.c.d — a different prefix from the mapped form.
    if (bytes.slice(0, 8).every((byte) => byte === 0) && bytes[8] === 0xff && bytes[9] === 0xff
      && bytes[10] === 0 && bytes[11] === 0) {
      return ipv4Forbidden(embedded);
    }
    // 6to4 2002:a.b.c.d:: — the embedded IPv4 is the second through fifth byte.
    if (bytes[0] === 0x20 && bytes[1] === 0x02) return ipv4Forbidden(bytes.slice(2, 6));
    // A metadata address written behind a NAT64 prefix is that address.
    const translatedByNat = nat64Embedded(bytes);
    if (translatedByNat !== undefined) return translatedByNat === null || ipv4Forbidden(translatedByNat);
    if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true; // fe80::/10
    // fd00:ec2::/32 is the AWS IPv6 instance-metadata range.
    if (bytes[0] === 0xfd && bytes[1] === 0x00 && bytes[2] === 0x0e && bytes[3] === 0xc2) {
      return true;
    }
    return false;
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/* target resolution                                                           */
/* -------------------------------------------------------------------------- */

interface ResolvedAddress {
  address: string;
  family: number;
}

type Resolver = (host: string) => Promise<ResolvedAddress[]>;

const systemResolver: Resolver = async (host) => {
  const rows = await dns.promises.lookup(host, { all: true });
  return rows.map((row) => ({ address: row.address, family: row.family }));
};

function hostOf(url: URL): string {
  return url.hostname.replace(/^\[/, "").replace(/\]$/, "");
}

/**
 * Resolve a probe target and refuse it unless every answer is public.
 * Returns the address that will be pinned into the connection.
 *
 * `forbidLinkLocal` is the discovery mode: private and loopback addresses stay
 * allowed, but link-local and cloud-metadata targets are refused unconditionally.
 */
export async function resolveProbeTarget(
  url: URL,
  opts: { allowPrivate?: boolean; forbidLinkLocal?: boolean; resolver?: Resolver } = {},
): Promise<ResolvedAddress> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("The provider URL must use http or https.");
  }
  const host = hostOf(url);
  if (opts.forbidLinkLocal && isForbiddenTarget(host)) {
    throw new Error(
      "The provider URL points at a link-local or cloud metadata target; this is not allowed.",
    );
  }
  let rows: ResolvedAddress[];
  if (net.isIP(host) !== 0) {
    rows = [{ address: host, family: net.isIP(host) }];
  } else {
    try {
      rows = await (opts.resolver ?? systemResolver)(host);
    } catch {
      throw new Error(`Could not resolve the provider host "${host}".`);
    }
  }
  if (!rows.length) throw new Error(`Could not resolve the provider host "${host}".`);
  if (!opts.allowPrivate || opts.forbidLinkLocal) {
    for (const row of rows) {
      if (opts.forbidLinkLocal && isForbiddenTarget(row.address)) {
        throw new Error(
          "The provider URL resolves to a link-local or cloud metadata address; this is not allowed.",
        );
      }
      if (!opts.allowPrivate && isBlockedAddress(row.address)) {
        throw new Error(
          "The provider URL resolves to a loopback, private or link-local address; probing it is not allowed.",
        );
      }
    }
  }
  return rows[0];
}

/** A `lookup` that can only answer with the address that was already checked. */
function pinnedLookup(resolved: ResolvedAddress): net.LookupFunction {
  return (_hostname, options, callback) => {
    if (options?.all) callback(null, [{ address: resolved.address, family: resolved.family }]);
    else callback(null, resolved.address, resolved.family);
  };
}

/* -------------------------------------------------------------------------- */
/* probe                                                                       */
/* -------------------------------------------------------------------------- */

/** Request headers for one protocol. With no key, no credential header is sent. */
export function authHeaders(
  protocol: ProviderProtocol,
  apiKey: string | null,
  bearer = false,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (apiKey) {
    if (bearer) {
      // A signed-in token is a bearer credential even on the Anthropic wire: x-api-key is for API
      // keys only, and sending both would give the endpoint two credentials to disagree about.
      headers.Authorization = `Bearer ${apiKey}`;
      if (protocol === "anthropic") headers["anthropic-version"] = "2023-06-01";
    } else if (protocol === "anthropic") {
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = "2023-06-01";
    } else if (protocol === "google-generative-ai" || protocol === "google-interactions") {
      headers["x-goog-api-key"] = apiKey;
    } else {
      // Both OpenAI protocols (Chat Completions and Responses) authenticate the
      // same way. `/responses` itself is POST-only, so reachability is checked
      // against the shared GET `/models` endpoint below.
      headers.Authorization = `Bearer ${apiKey}`;
    }
  }
  // Extra headers never replace a credential header: they name the client, not the key.
  for (const [name, value] of Object.entries(extra ?? {})) {
    const lower = name.toLowerCase();
    if (lower === "authorization" || lower === "x-api-key" || lower === "x-goog-api-key" || lower === "accept") continue;
    headers[name] = value;
  }
  return headers;
}

function safeError(err: unknown, apiKey: string | null): string {
  const raw = err instanceof Error ? err.message : String(err);
  // Redact even a short key: "ab" is still a credential when it is the key.
  const withoutKey = apiKey ? raw.split(apiKey).join("[redacted]") : raw;
  const clean = sanitizeText(withoutKey).trim();
  return clean || "The probe failed.";
}

/**
 * The model-list URL for one provider target. An explicit URL (a sign-in descriptor's discovery
 * endpoint) wins; otherwise Anthropic lists models under `/v1`, like Messages, and OpenAI-shaped
 * bases keep their own version. Probe and discovery share this rule.
 */
export function resolveModelsUrl(target: {
  apiBase: string;
  protocol: ProviderProtocol;
  modelsUrl?: string;
}): URL {
  if (target.modelsUrl) return new URL(target.modelsUrl);
  const base = target.apiBase.replace(/\/+$/, "");
  // Anthropic lists models under /v1, like Messages; OpenAI-shaped bases keep their own version.
  const root = target.protocol === "anthropic" ? anthropicBaseUrl(base) : base;
  return new URL(`${root}/models`);
}

/**
 * Probe `{apiBase}/models` with a GET. The status is the answer; nothing else
 * from the response is read. Never throws: every failure is a result object.
 */
export async function probeProvider(
  target: ProbeTarget,
  opts: ProbeOptions = {},
): Promise<ProbeResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const started = Date.now();

  let url: URL;
  let resolved: ResolvedAddress;
  try {
    url = resolveModelsUrl(target);
    resolved = await resolveProbeTarget(url, { allowPrivate: opts.allowPrivate });
  } catch (err) {
    return { ok: false, status: 0, ms: Date.now() - started, error: safeError(err, target.apiKey) };
  }

  return new Promise<ProbeResult>((resolve) => {
    let settled = false;
    const ctl = new AbortController();
    let timer: NodeJS.Timeout | undefined;

    const secure = url.protocol === "https:";
    const lookup = pinnedLookup(resolved);
    const agent = secure
      ? new https.Agent({ keepAlive: false, lookup })
      : new http.Agent({ keepAlive: false, lookup });

    const done = (status: number, error?: string): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      agent.destroy();
      resolve({
        ok: status >= 200 && status < 300,
        status,
        ms: Date.now() - started,
        ...(error ? { error } : {}),
      });
    };

    timer = setTimeout(() => {
      ctl.abort();
      done(0, `Probe timed out after ${timeoutMs}ms.`);
    }, timeoutMs);

    let req: http.ClientRequest;
    try {
      req = (secure ? https : http).request(
        url,
        {
          method: "GET",
          headers: authHeaders(target.protocol, target.apiKey, target.bearer === true, target.headers),
          agent,
          signal: ctl.signal,
        },
        (response) => {
          const status = response.statusCode ?? 0;
          // Never read the body: drop the socket once the status line is known.
          response.destroy();
          done(status);
        },
      );
    } catch (err) {
      done(0, safeError(err, target.apiKey));
      return;
    }

    req.on("error", (err) => {
      const name = (err as { name?: string }).name;
      done(
        0,
        name === "AbortError"
          ? `Probe timed out after ${timeoutMs}ms.`
          : safeError(err, target.apiKey),
      );
    });
    req.end();
  });
}
