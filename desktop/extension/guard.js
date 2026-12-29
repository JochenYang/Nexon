// Navigation guard and per-tab helpers shared by the Nexon extension service worker.
// A classic script (loaded with importScripts) so background.js can use it directly; in tests the
// same file is loaded with require() or vm.
//
// What this guard checks, and what it does not: every decision is made from the target URL's own
// scheme and host as written (or as the URL parser normalises an IP literal). A host name that
// resolves to a private, loopback or metadata address is NOT visible here, because a service worker
// has no DNS resolution step before a navigation starts. That residual risk (DNS rebinding, or a
// public-looking name such as a wildcard-DNS helper answering 127.0.0.1) is reduced by the layers
// in front of it: the service and the desktop bridge resolve the name of a model-requested `open`
// before the browser navigates (`blockedNavigation` / `hostReachesPrivate`), and the built-in
// browser's navigation events hold the same host rules. Closing it fully needs a request layer that
// sees the resolved address (a local proxy or browser request interception with DNS pinning), which
// is deliberately out of scope for this change.
var NexonGuard = (function () {
  const METADATA_HOSTS = new Set([
    "metadata",
    "metadata.google.internal",
    "metadata.goog",
    "metadata.azure.com",
    "metadata.tencentyun.com",
    "instance-data",
    "instance-data.ec2.internal",
  ]);

  function hostOf(value) {
    try {
      const url = new URL(value);
      return url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    } catch {
      return null;
    }
  }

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

  function ipv4Local(octets) {
    const [a, b, c] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && c === 0) return true;
    if (a === 192 && b === 0 && c === 2) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 198 && b === 51 && c === 100) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    return a >= 224;
  }

  function ipv4Metadata(octets) {
    const [a, b, c, d] = octets;
    return (a === 169 && b === 254) || (a === 100 && b === 100 && c === 100 && d === 200);
  }

  function nat64Embedded(bytes) {
    if (bytes[0] !== 0x00 || bytes[1] !== 0x64 || bytes[2] !== 0xff || bytes[3] !== 0x9b) return undefined;
    if (bytes.slice(4, 12).every((byte) => byte === 0)) return bytes.slice(12);
    return bytes[4] === 0x00 && bytes[5] === 0x01 ? null : undefined;
  }

  function ipv6Local(bytes) {
    const embedded = bytes.slice(12);
    const leading = bytes.slice(0, 12);
    if (leading.every((byte) => byte === 0)) {
      if (embedded[0] === 0 && embedded[1] === 0 && embedded[2] === 0 && embedded[3] <= 1) return true;
      return ipv4Local(embedded);
    }
    if (bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff) return ipv4Local(embedded);
    if (bytes.slice(0, 8).every((byte) => byte === 0) && bytes[8] === 0xff && bytes[9] === 0xff
      && bytes[10] === 0 && bytes[11] === 0) return ipv4Local(embedded);
    if (bytes[0] === 0x20 && bytes[1] === 0x02) return ipv4Local(bytes.slice(2, 6));
    if ((bytes[0] & 0xfe) === 0xfc) return true;
    if ((bytes[0] & 0xfe) === 0xfe && (bytes[1] & 0xc0) === 0x80) return true;
    if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) return true;
    if (bytes[0] === 0xff) return true;
    if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return true;
    const translatedByNat = nat64Embedded(bytes);
    if (translatedByNat !== undefined) return translatedByNat === null || ipv4Local(translatedByNat);
    return false;
  }

  function metadataHost(host) {
    if (METADATA_HOSTS.has(host) || host.startsWith("metadata.")) return true;
    const literal = host.split("%")[0];
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(literal)) {
      const octets = literal.split(".").map(Number);
      if (octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return ipv4Metadata(octets);
      return false;
    }
    if (literal.includes(":")) {
      const bytes = ipv6Bytes(literal);
      if (bytes === null) return true;
      if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true;
      if (bytes.slice(0, 12).every((byte) => byte === 0)) return ipv4Metadata(bytes.slice(12));
      if (bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff) return ipv4Metadata(bytes.slice(12));
      if (bytes.slice(0, 8).every((byte) => byte === 0) && bytes[8] === 0xff && bytes[9] === 0xff
        && bytes[10] === 0 && bytes[11] === 0) return ipv4Metadata(bytes.slice(12));
      if (bytes[0] === 0x20 && bytes[1] === 0x02) return ipv4Metadata(bytes.slice(2, 6));
      const translatedByNat = nat64Embedded(bytes);
      if (translatedByNat !== undefined) return translatedByNat === null || ipv4Metadata(translatedByNat);
      return bytes[0] === 0xfd && bytes[1] === 0x00 && bytes[2] === 0x0e && bytes[3] === 0xc2;
    }
    return false;
  }

  function privateHost(host) {
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
    const literal = host.split("%")[0];
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(literal)) {
      const octets = literal.split(".").map(Number);
      if (octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return ipv4Local(octets);
      return false;
    }
    if (literal.includes(":")) {
      const bytes = ipv6Bytes(literal);
      return bytes === null ? true : ipv6Local(bytes);
    }
    return false;
  }

  function normalizeHost(value) {
    let raw = String(value || "").trim().toLowerCase();
    if (!raw) return "";
    if (raw.includes("://")) {
      try { raw = new URL(raw).hostname; } catch { return ""; }
    }
    raw = raw.replace(/^\[/, "").replace(/\]$/, "").replace(/\.$/, "");
    if (/^[^:]+:\d+$/.test(raw)) raw = raw.slice(0, raw.lastIndexOf(":"));
    return raw;
  }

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

  /**
   * Whether the extension may navigate to (or act on) this address.
   * `options.allowlist`, when present as an array, restricts targets further to the listed hosts
   * (same syntax as the service's NEXON_NETWORK_ALLOWLIST); an empty array allows nothing.
   */
  function checkNavigationUrl(raw, options) {
    if (typeof raw !== "string" || raw.trim() === "") {
      return { allowed: false, code: "invalid_url", reason: "the address is empty or not a string" };
    }
    let url;
    try { url = new URL(raw); } catch {
      return { allowed: false, code: "invalid_url", reason: "the address is not a valid URL" };
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { allowed: false, code: "scheme_not_allowed", reason: `only http and https addresses may be opened, not ${url.protocol}` };
    }
    const host = hostOf(url.toString());
    if (!host) {
      return { allowed: false, code: "invalid_url", reason: "the address has no host name" };
    }
    if (metadataHost(host)) {
      return { allowed: false, code: "metadata_address", reason: "cloud-metadata addresses and names are not allowed" };
    }
    if (privateHost(host)) {
      return { allowed: false, code: "private_address", reason: "loopback, private, link-local and local addresses are not allowed" };
    }
    const rules = options && Array.isArray(options.allowlist) ? options.allowlist : null;
    if (rules && !hostAllowed(host, rules)) {
      return { allowed: false, code: "not_in_allowlist", reason: `${host} is not on the network allowlist` };
    }
    return { allowed: true, code: "allowed", reason: "" };
  }

  /** Serialises commands per tab id so two connections cannot interleave on one tab. */
  function createTabSerializer() {
    const tails = new Map();
    return {
      run(key, task) {
        const previous = tails.get(key) || Promise.resolve();
        const result = previous.catch(() => {}).then(task);
        const tail = result.catch(() => {});
        tails.set(key, tail);
        tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
        return result;
      },
      pending(key) {
        return tails.has(key);
      },
    };
  }

  /**
   * Whether the tab and document observed after a capture are still the ones observed before it.
   * Both sides must report a document id and a URL: a backend that could not read the document
   * identity (for example webNavigation.getFrame failed) cannot prove the image is the same page,
   * so the capture is discarded rather than accepted. A document id is compared, and the URL is
   * compared as well so an SPA route change during the capture discards the image.
   */
  function screenshotTargetMatches(expected, actual) {
    if (!expected || !actual) return false;
    if (expected.tabId !== actual.tabId) return false;
    if (!expected.documentId || !actual.documentId) return false;
    if (!expected.url || !actual.url || expected.url !== actual.url) return false;
    return expected.documentId === actual.documentId;
  }

  return { checkNavigationUrl, createTabSerializer, screenshotTargetMatches, hostAllowed, hostOf };
})();

if (typeof globalThis !== "undefined") globalThis.NexonGuard = NexonGuard;
if (typeof module !== "undefined" && module.exports) module.exports = NexonGuard;
