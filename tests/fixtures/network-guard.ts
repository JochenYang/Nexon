/**
 * Offline network guard for tests.
 *
 * Installed by tests/fixtures/test-isolation.ts (or directly from a test): `fetch` and
 * `net.Socket.prototype.connect` / `tls.connect` refuse non-loopback targets and throw an error
 * with code `ERR_NEXON_TEST_NETWORK_BLOCKED`. Loopback hosts (127.0.0.0/8, ::1, localhost) and
 * Unix/IPC paths are always allowed. A test that needs a specific host can list it in
 * `NEXON_TEST_NETWORK_ALLOWLIST` (comma-separated `host` or `host:port`), and a whole run can be
 * released with `NEXON_TEST_ALLOW_NETWORK=1` (used by real-model integration tests).
 */
import net from "node:net";
import tls from "node:tls";

export const NETWORK_BLOCKED_CODE = "ERR_NEXON_TEST_NETWORK_BLOCKED";
export const NETWORK_ALLOWLIST_ENV = "NEXON_TEST_NETWORK_ALLOWLIST";
export const NETWORK_ALLOW_ENV = "NEXON_TEST_ALLOW_NETWORK";

export interface BlockedRequest {
  kind: "fetch" | "net" | "tls";
  target: string;
  host: string;
  port?: string;
}

const blockedRequests: BlockedRequest[] = [];

export function getBlockedRequests(): readonly BlockedRequest[] {
  return blockedRequests;
}

export function clearBlockedRequests(): void {
  blockedRequests.length = 0;
}

function normalizeHost(host: string): string {
  let value = host.trim().toLowerCase();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  if (value.endsWith(".")) value = value.slice(0, -1);
  const zone = value.indexOf("%");
  if (zone >= 0) value = value.slice(0, zone);
  return value;
}

function isIPv4Loopback(value: string): boolean {
  return net.isIPv4(value) && value.split(".")[0] === "127";
}

export function isLoopbackHost(host: string): boolean {
  const value = normalizeHost(host);
  if (!value) return true; // No host means the socket layer's default, localhost.
  if (value === "localhost" || value.endsWith(".localhost")) return true;
  if (value === "::1" || value === "0:0:0:0:0:0:0:1") return true;
  if (value.startsWith("::ffff:")) return isIPv4Loopback(value.slice("::ffff:".length));
  return isIPv4Loopback(value);
}

export function parseAllowlist(raw: string | undefined): string[] {
  return String(raw ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

function splitAllowlistEntry(entry: string): { host: string; port?: string } {
  const value = entry.trim().toLowerCase();
  if (value.startsWith("[")) {
    const close = value.indexOf("]");
    if (close > 0) {
      const host = value.slice(1, close);
      const rest = value.slice(close + 1);
      return rest.startsWith(":") ? { host, port: rest.slice(1) } : { host };
    }
  }
  const firstColon = value.indexOf(":");
  const lastColon = value.lastIndexOf(":");
  if (firstColon > 0 && firstColon === lastColon) {
    return { host: value.slice(0, firstColon), port: value.slice(firstColon + 1) };
  }
  return { host: value };
}

export function isHostAllowed(
  host: string,
  port: string | number | undefined,
  allowlist: readonly string[],
): boolean {
  if (isLoopbackHost(host)) return true;
  const normalizedHost = normalizeHost(host);
  const portText = port === undefined || port === "" ? "" : String(port);
  for (const entry of allowlist) {
    const parsed = splitAllowlistEntry(entry);
    const entryHost = normalizeHost(parsed.host);
    if (!entryHost) continue;
    if (entryHost !== normalizedHost) continue;
    if (!parsed.port) return true;
    if (portText && parsed.port === portText) return true;
  }
  return false;
}

export function isAllowedTarget(
  host: string,
  port: string | number | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env[NETWORK_ALLOW_ENV] === "1") return true;
  return isHostAllowed(host, port, parseAllowlist(env[NETWORK_ALLOWLIST_ENV]));
}

function blockedError(kind: BlockedRequest["kind"], target: string, host: string, port?: string): Error {
  const shown = port ? `${host}:${port}` : host;
  const error = new Error(
    `Network access to ${shown} is blocked in tests (${kind} ${target}). `
      + `Add the host to ${NETWORK_ALLOWLIST_ENV} or set ${NETWORK_ALLOW_ENV}=1 to allow it.`,
  ) as Error & { code: string };
  error.code = NETWORK_BLOCKED_CODE;
  blockedRequests.push({ kind, target, host, port });
  return error;
}

function fetchTarget(input: unknown): { host: string; port: string; target: string } | null {
  let raw: string;
  if (typeof input === "string") {
    raw = input;
  } else if (input instanceof URL) {
    raw = input.href;
  } else if (typeof Request !== "undefined" && input instanceof Request) {
    raw = input.url;
  } else if (input && typeof input === "object" && "url" in input && typeof (input as { url: unknown }).url === "string") {
    raw = (input as { url: string }).url;
  } else {
    raw = String(input);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) return null;
  const port = url.port || (url.protocol === "https:" || url.protocol === "wss:" ? "443" : "80");
  return { host: url.hostname, port, target: raw };
}

function networkTarget(args: unknown[]): { host: string; port?: string } | null {
  const first = args[0];
  // net.connect() normalizes its arguments and hands the resulting array to socket.connect().
  if (Array.isArray(first)) return networkTarget(first);
  if (first && typeof first === "object") {
    const options = first as { path?: unknown; host?: unknown; port?: unknown };
    // A path names an IPC/Unix socket or named pipe, not a network destination.
    if (typeof options.path === "string" && options.path.length > 0) return null;
    const host = typeof options.host === "string" && options.host.length > 0 ? options.host : "localhost";
    const port = typeof options.port === "number" || typeof options.port === "string" ? String(options.port) : undefined;
    return { host, port };
  }
  if (typeof first === "number") {
    const second = args[1];
    const host = typeof second === "string" && second.length > 0 ? second : "localhost";
    return { host, port: String(first) };
  }
  // A string first argument is a pipe/Unix socket path in net.connect; leave it alone.
  return null;
}

let installed = false;
let uninstallExisting: (() => void) | null = null;

export function isNetworkGuardInstalled(): boolean {
  return installed;
}

export function installNetworkGuard(): () => void {
  if (installed && uninstallExisting) return uninstallExisting;

  const originalFetch = globalThis.fetch;
  const originalNetConnect = net.Socket.prototype.connect;
  const originalTlsConnect = tls.connect;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const target = fetchTarget(input);
    if (target && !isAllowedTarget(target.host, target.port)) {
      throw blockedError("fetch", target.target, target.host, target.port);
    }
    return originalFetch.call(globalThis, input, init);
  }) as typeof fetch;

  net.Socket.prototype.connect = function patchedNetConnect(this: net.Socket, ...args: unknown[]): net.Socket {
    const target = networkTarget(args);
    if (target && !isAllowedTarget(target.host, target.port)) {
      throw blockedError("net", `${target.host}:${target.port ?? ""}`, target.host, target.port);
    }
    return (originalNetConnect as (...values: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;

  tls.connect = function patchedTlsConnect(...args: unknown[]): tls.TLSSocket {
    const target = networkTarget(args);
    if (target && !isAllowedTarget(target.host, target.port)) {
      throw blockedError("tls", `${target.host}:${target.port ?? ""}`, target.host, target.port);
    }
    return (originalTlsConnect as (...values: unknown[]) => tls.TLSSocket).apply(tls, args);
  } as typeof tls.connect;

  installed = true;
  const uninstall = (): void => {
    if (!installed) return;
    globalThis.fetch = originalFetch;
    net.Socket.prototype.connect = originalNetConnect;
    tls.connect = originalTlsConnect;
    installed = false;
    uninstallExisting = null;
  };
  uninstallExisting = uninstall;
  return uninstall;
}
