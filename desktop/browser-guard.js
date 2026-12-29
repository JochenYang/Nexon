// Where the built-in browser's page may go. Pure functions, so the rule is tested without a window.
//
// The service holds the model's own open to the same idea (src/providers/probe.ts). The desktop
// main process cannot import it — it is TypeScript run from source — so the ranges are written out
// here too, and one table of addresses in tests pins both to the same answers.
const net = require("node:net");

/** An address the built-in browser may load: http and https, nothing else. */
function browserAddress(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text === "") return null;
  let url;
  try { url = new URL(text); } catch { return null; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname === "") return null;
  return url.toString();
}

/** The lower-case host of an address, without the brackets of an IPv6 literal and its trailing dots. */
function hostOf(value) {
  try {
    // Every trailing dot goes, not one: `127.0.0.1..` is not an address to the URL parser until then.
    return new URL(value).hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  } catch {
    return null;
  }
}

/** One host entry as the allowlist stores it (same normalisation as src/policy.ts). */
function normalizeHost(value) {
  let raw = String(value || "").trim().toLowerCase();
  if (!raw) return "";
  if (raw.includes("://")) {
    try {
      raw = new URL(raw).hostname;
    } catch {
      return "";
    }
  }
  raw = raw.replace(/^\[/, "").replace(/\]$/, "").replace(/\.$/, "");
  if (/^[^:]+:\d+$/.test(raw)) raw = raw.slice(0, raw.lastIndexOf(":"));
  return raw;
}

/**
 * The hosts the built-in browser may reach, from `NEXON_NETWORK_ALLOWLIST`: comma or whitespace
 * separated exact hosts and one-label wildcards (`*.example.com`, covering the bare domain too).
 * `null` means the variable is unset, so no host restriction; an empty value is a set list with no
 * entries, refusing every host. Same contract as `networkAllowlist` in src/policy.ts.
 */
function networkAllowlist(env = process.env) {
  const raw = env ? env.NEXON_NETWORK_ALLOWLIST : undefined;
  if (raw === undefined) return null;
  return String(raw).split(/[\s,]+/).map(normalizeHost).filter(Boolean);
}

/** Whether one host is named by the allowlist (same rule as `hostAllowed` in src/policy.ts). */
function hostAllowed(host, rules) {
  const target = normalizeHost(host);
  if (!target) return false;
  return rules.some((rule) => {
    const entry = normalizeHost(rule);
    if (!entry) return false;
    if (!entry.startsWith("*.")) return target === entry;
    const base = entry.slice(2);
    return target === base || target.endsWith(`.${base}`);
  });
}

/** Why an allowlist, when set, refuses this address, or null. */
function allowlistRefusalReason(value, env = process.env) {
  const rules = networkAllowlist(env);
  if (rules === null) return null;
  const host = hostOf(value);
  if (!host) return "the navigation target has no host name that the network allowlist can match";
  if (hostAllowed(host, rules)) return null;
  return `${host} is not on the network allowlist (NEXON_NETWORK_ALLOWLIST), so the built-in browser did not go there`;
}

/**
 * Cloud-metadata host names. A private DNS zone could point them at a metadata endpoint, so
 * anything under `metadata.` is refused before a name is resolved.
 */
const METADATA_HOSTS = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.com",
  "metadata.tencentyun.com",
  "instance-data",
  "instance-data.ec2.internal",
]);

/**
 * An IPv6 literal as its 16 bytes; null when it is not one. The last 32 bits may be written as an
 * IPv4 address (`::ffff:10.0.0.1`), and a scope suffix (`%eth0`) is dropped first.
 */
function ipv6Bytes(input) {
  let text = input.split("%")[0].toLowerCase();
  if (text.includes(".")) {
    const at = text.lastIndexOf(":");
    if (at < 0) return null;
    const octets = text.slice(at + 1).split(".").map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    text = `${text.slice(0, at + 1)}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  let groups;
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array(missing).fill("0"), ...right];
  } else {
    groups = text === "" ? [] : text.split(":");
  }
  if (groups.length !== 8) return null;
  const bytes = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const value = parseInt(group, 16);
    bytes.push((value >> 8) & 0xff, value & 0xff);
  }
  return bytes;
}

/** The IPv4 ranges that are this machine, the network around it, or nothing a page can be served from. */
function ipv4Local(octets) {
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT, and one cloud's metadata address
  if (a === 169 && b === 254) return true; // link-local, incl. cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
  return a >= 224; // multicast, reserved, broadcast
}

/** Whether the IPv4 address in the last 32 bits is one a cloud instance serves its credentials on. */
function ipv4Metadata(octets) {
  const [a, b, c, d] = octets;
  return (a === 169 && b === 254) || (a === 100 && b === 100 && c === 100 && d === 200);
}

/**
 * Whether an IPv6 address, given as its 16 bytes, is this machine or the network around it. The
 * IPv4 address an address carries in its last 32 bits is judged by the IPv4 rule, so `::ffff:127.0.0.1`
 * cannot pass as something other than this machine.
 */
function ipv6Local(bytes) {
  const embedded = bytes.slice(12);
  const leading = bytes.slice(0, 12);
  if (leading.every((byte) => byte === 0)) {
    // `::` and `::1`, and the older IPv4-compatible `::a.b.c.d`.
    if (embedded[0] === 0 && embedded[1] === 0 && embedded[2] === 0 && embedded[3] <= 1) return true;
    return ipv4Local(embedded);
  }
  // IPv4-mapped `::ffff:a.b.c.d`, which the network stack treats as that IPv4 address.
  if (bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff) return ipv4Local(embedded);
  // IPv4-translated `::ffff:0:a.b.c.d` (a different prefix from the mapped form).
  if (bytes.slice(0, 8).every((byte) => byte === 0) && bytes[8] === 0xff && bytes[9] === 0xff
    && bytes[10] === 0 && bytes[11] === 0) return ipv4Local(embedded);
  // 6to4 `2002:a.b.c.d::`: the IPv4 address is the second through fifth byte.
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return ipv4Local(bytes.slice(2, 6));
  if ((bytes[0] & 0xfe) === 0xfc) return true; // fc00::/7 unique local
  if ((bytes[0] & 0xfe) === 0xfe && (bytes[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) return true; // fec0::/10, the retired site-local range
  if (bytes[0] === 0xff) return true; // multicast
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return true; // 2001:db8::/32
  const translatedByNat = nat64Embedded(bytes);
  if (translatedByNat !== undefined) return translatedByNat === null || ipv4Local(translatedByNat);
  return false;
}

/**
 * The IPv4 address a NAT64 prefix carries (RFC 6052), judged as that address by both rules. Only
 * the well-known prefix `64:ff9b::/96` is read: its length is fixed, so the address is always in
 * the last 32 bits. Returns undefined for an address in neither NAT64 block, and null for one in
 * the local-use block `64:ff9b:1::/48`, which is held whole: a network may translate through any
 * longer prefix inside that block (RFC 8215), so where the IPv4 address sits cannot be known here,
 * and reading it as if the prefix were /48 would take an address that reaches this machine for a
 * public one.
 *
 * Reading the well-known prefix matters: on a network that reaches IPv4 through NAT64 every name
 * resolves into it, and holding the whole prefix would refuse all of them.
 */
function nat64Embedded(bytes) {
  if (bytes[0] !== 0x00 || bytes[1] !== 0x64 || bytes[2] !== 0xff || bytes[3] !== 0x9b) return undefined;
  if (bytes.slice(4, 12).every((byte) => byte === 0)) return bytes.slice(12);
  return bytes[4] === 0x00 && bytes[5] === 0x01 ? null : undefined;
}

/** Whether a host is an IP literal rather than a name: there is nothing to resolve for it. */
function isAddressLiteral(host) {
  return net.isIP(host.split("%")[0]) !== 0;
}

/**
 * A cloud instance's credentials. Refused wherever a navigation comes from, including from a page
 * that is already on this machine or the network around it. An address that cannot be read as
 * anything is refused too: this is not a question that may fail open.
 */
function metadataAddress(value) {
  const host = hostOf(value);
  if (host === null || host === "") return true;
  if (METADATA_HOSTS.has(host) || host.startsWith("metadata.")) return true;
  const literal = host.split("%")[0];
  const family = net.isIP(literal);
  if (family === 4) return ipv4Metadata(literal.split(".").map(Number));
  if (family === 6) {
    const bytes = ipv6Bytes(literal);
    if (bytes === null) return true;
    if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true; // fe80::/10
    if (bytes.slice(0, 12).every((byte) => byte === 0)) return ipv4Metadata(bytes.slice(12));
    if (bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff) return ipv4Metadata(bytes.slice(12));
    if (bytes.slice(0, 8).every((byte) => byte === 0) && bytes[8] === 0xff && bytes[9] === 0xff
      && bytes[10] === 0 && bytes[11] === 0) return ipv4Metadata(bytes.slice(12));
    if (bytes[0] === 0x20 && bytes[1] === 0x02) return ipv4Metadata(bytes.slice(2, 6));
    // A metadata address written behind a NAT64 prefix is that address.
    const translatedByNat = nat64Embedded(bytes);
    if (translatedByNat !== undefined) return translatedByNat === null || ipv4Metadata(translatedByNat);
    // fd00:ec2::/32 is the IPv6 range one cloud serves its instance metadata on.
    return bytes[0] === 0xfd && bytes[1] === 0x00 && bytes[2] === 0x0e && bytes[3] === 0xc2;
  }
  return false;
}

/**
 * Whether an address points at this machine or the network around it, as written — a name is
 * resolved by the caller before it is trusted. A model-driven navigation must not reach an admin
 * surface or a cloud instance's credentials; the person's own address bar is not checked against it.
 */
function privateAddress(value) {
  const host = hostOf(value);
  if (host === null || host === "") return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (metadataAddress(value)) return true;
  const literal = host.split("%")[0];
  const family = net.isIP(literal);
  if (family === 4) return ipv4Local(literal.split(".").map(Number));
  if (family === 6) {
    const bytes = ipv6Bytes(literal);
    return bytes === null ? true : ipv6Local(bytes);
  }
  return false;
}

/**
 * Whether the page's own navigation — a link, a script, a redirect, an iframe — to an address is
 * refused. It is unless the address is http(s) and is not this machine, the network around it, or a
 * cloud instance's credentials: the model can click and type on whatever page is open, and a page
 * can redirect by itself, so the page is held to the rule for the model's own open.
 *
 * Where a navigation comes from is deliberately not read. A frame reports the page shown before it
 * until a navigation sent from outside (the model's open, the address bar, back) commits, so on
 * that path "a page already on this machine" cannot be told from a public page that redirects into
 * the machine; reading it let the model's open reach loopback through one redirect (measured
 * 2026-12-12). The cost is that a page the person opened on this machine — a development server —
 * can show but cannot follow its own links. The address bar is not a page navigation and still
 * takes any address. Letting such a page lead further in needs the request layer, where a name is
 * resolved and a request's own origin is known.
 *
 * A frame of the page may load what has no address on any network — `about:`, `data:`, `blob:`,
 * `javascript:` — which is how sites build frames in place. Holding these left every such frame
 * blank (measured 2026-12-12). None of them can reach anything: a `data:` document is its own
 * opaque origin, a `blob:` address can only be resolved by the origin that made it, and a
 * `javascript:` address in a frame runs as that frame's own script, which the page could run
 * anyway. The page itself does not get this and stays on http(s). Where such a frame goes on to
 * is checked again like any navigation.
 *
 * Binding boundary: the check reads the URL's own scheme and host as written (with IP literals
 * normalised by the URL parser); it does not know the address a host name finally resolves to. A
 * public-looking name that answers with 127.0.0.1 or a private range (DNS rebinding, wildcard-DNS
 * helpers) is therefore not stopped here. The layers in front reduce that risk: a model-requested
 * `open` resolves its host before navigation (`hostReachesPrivate`), and the service refuses names
 * that resolve into the machine. Closing the gap fully needs a request layer that sees resolved
 * addresses (a local proxy or request interception with DNS pinning), which the webview does not
 * have here.
 */
const FRAME_ADDRESSES = /^(about:|data:|blob:|javascript:)/i;

/**
 * Why a navigation target is refused, or null when it may go. The message is what the caller is
 * told when the navigation is held, so a refusal is reported rather than silent. `options.allowlist`
 * (an array of hosts) or `options.env` (read for NEXON_NETWORK_ALLOWLIST) applies the same host
 * allowlist as the service's `blockedNetworkUrl`.
 */
function navigationRefusalReason(to, inFrame = false, options = {}) {
  const opts = options || {};
  if (inFrame && FRAME_ADDRESSES.test(typeof to === "string" ? to : "")) return null;
  if (browserAddress(to) === null) {
    return "the navigation target is not an http or https address, so the built-in browser did not go there";
  }
  if (privateAddress(to)) {
    return "the navigation target is this machine, the network around it or a cloud instance's credentials, so the built-in browser did not go there";
  }
  const rules = Array.isArray(opts.allowlist)
    ? opts.allowlist
    : networkAllowlist(opts.env !== undefined ? opts.env : process.env);
  if (rules !== null) {
    const host = hostOf(to);
    if (!host) return "the navigation target has no host name that the network allowlist can match, so the built-in browser did not go there";
    if (!hostAllowed(host, rules)) {
      return `${host} is not on the network allowlist (NEXON_NETWORK_ALLOWLIST), so the built-in browser did not go there`;
    }
  }
  return null;
}

function pageNavigationRefused(to, inFrame = false, options = {}) {
  return navigationRefusalReason(to, inFrame, options) !== null;
}

/** Said when a redirect on the way was held and nothing opened. */
const HELD_ON_THE_WAY = "the page leads on to an address the built-in browser does not go to, so it was not opened";
/** Said when the page stands somewhere the rule refuses; the caller has stopped it. */
const LANDED_WHERE_REFUSED = "the page moved on to this machine or the network around it, where the built-in browser does not go; it was stopped";

/** What `open` answers when its load finished: the page, unless the rule refuses where it stands. */
function openLanded(after, title) {
  if (pageNavigationRefused(after)) return { ok: false, note: LANDED_WHERE_REFUSED };
  return { ok: true, url: after, title: String(title ?? "").slice(0, 300) };
}

/**
 * What `open` answers when its load did not finish. One abort stands for three outcomes: the page
 * replaced the navigation it was opened with and has already moved (what it shows now is the
 * answer); a redirect the rule held, so nothing opened; or a load that failed. A held redirect
 * ends the load with the same error as a failed one and leaves the page shown before (measured
 * 2026-12-12), so without the count of holds the model would read an error code and no reason.
 * `aborted` is read from the error's own code, never from its message, which carries a URL the
 * model chose; `error` is already cleaned for logging.
 */
function openLoadFailed({ error, aborted, held, before, after, title }) {
  if (aborted && after !== "" && after !== "about:blank" && after !== before) return openLanded(after, title);
  if (held) return { ok: false, note: HELD_ON_THE_WAY };
  return { ok: false, note: `the page could not be opened: ${String(error ?? "")}` };
}

/**
 * What a step back or forward through history answers before it is taken: null when the step may
 * go, else the refusal. Going back and forward starts no navigation event of its own, so the page
 * the step would show is looked up and held to the rule: history holds every address the person
 * typed, including this machine's, and reading such a page is what the model must not get from a
 * history step. An entry whose address cannot be read is refused too: this is not a question that
 * may fail open.
 */
function historyStepRefused(target) {
  if (typeof target !== "string" || target === "") {
    return "the page that step would show has no address that can be read, so the built-in browser's history does not go there";
  }
  if (/^about:/i.test(target)) {
    return "that step leads to the blank page the browser starts on, which has no address; the built-in browser's history does not go there";
  }
  if (pageNavigationRefused(target)) {
    return "that page is on this machine or the network around it, where the built-in browser's history does not go";
  }
  return null;
}

/**
 * What the same step answers once it was taken. Where the page stands is read again, because the
 * page the step went to can answer with a redirect of its own. The rule holds such a redirect on
 * the way (measured 2026-12-12) and the page then does not move at all: that is a refusal, not a
 * step that happened to land where it started. `held` is how many times the rule held the page's
 * own navigation while the step was under way.
 */
function historyStepOutcome({ before, after, held }) {
  if (after !== before && pageNavigationRefused(after)) return { ok: false, note: LANDED_WHERE_REFUSED };
  if (after === before && held > 0) {
    return { ok: false, note: "that page leads on to this machine or the network around it, where the built-in browser's history does not go" };
  }
  return { ok: true, url: after };
}

module.exports = {
  browserAddress, isAddressLiteral, metadataAddress, privateAddress, pageNavigationRefused,
  navigationRefusalReason, networkAllowlist, hostAllowed, allowlistRefusalReason,
  openLanded, openLoadFailed, historyStepRefused, historyStepOutcome,
};
