/** Session affinity mode on a provider profile: auto follows the upstream's convention, on/off force or disable. */
export type SessionAffinityMode = "auto" | "on" | "off";

export function isSessionAffinityMode(value: unknown): value is SessionAffinityMode {
  return value === "auto" || value === "on" || value === "off";
}

/**
 * OpenCode's per-conversation routing header is for OpenCode's own HTTPS Go gateway paths only.
 * The target URL decides this: a profile id alone must never send the dedicated header to a
 * third-party relay.
 */
export function isOpenCodeAffinityTarget(apiBase: string): boolean {
  try {
    const url = new URL(apiBase);
    if (url.protocol !== "https:") return false;
    if (url.hostname.toLowerCase() !== "opencode.ai") return false;
    const path = url.pathname.replace(/\/+$/, "").toLowerCase();
    return path === "/zen/go/v1" || path.startsWith("/inference/go/");
  } catch {
    return false;
  }
}

/** Resolve the session-affinity request headers for one call. `sessionId` is the caller's stable cache key. */
export function resolveSessionAffinityHeaders(input: {
  apiBase: string;
  providerId?: string | null;
  mode?: SessionAffinityMode;
  sessionId?: string;
}): Record<string, string> {
  const mode = input.mode ?? "auto";
  const sessionId = input.sessionId?.trim();
  if (mode === "off" || !sessionId) return {};
  if (isOpenCodeAffinityTarget(input.apiBase)) return { "x-opencode-session": sessionId };
  return mode === "on" ? { "x-session-id": sessionId } : {};
}
