/** Session affinity mode on a provider profile: auto follows the upstream's convention, on/off force or disable. */
export type SessionAffinityMode = "auto" | "on" | "off";

export function isSessionAffinityMode(value: unknown): value is SessionAffinityMode {
  return value === "auto" || value === "on" || value === "off";
}

/** OpenCode's per-conversation routing header is for OpenCode's Go gateways and `opencode`/`opencode-go` profiles. */
export function isOpenCodeAffinityTarget(apiBase: string, providerId?: string | null): boolean {
  const id = (providerId ?? "").toLowerCase();
  if (id === "opencode" || id.startsWith("opencode-")) return true;
  try {
    const url = new URL(apiBase);
    if (url.hostname.toLowerCase() !== "opencode.ai" && !url.hostname.toLowerCase().endsWith(".opencode.ai")) return false;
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
  if (isOpenCodeAffinityTarget(input.apiBase, input.providerId)) return { "x-opencode-session": sessionId };
  return mode === "on" ? { "x-session-id": sessionId } : {};
}
