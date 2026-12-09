/**
 * HTTP helpers shared by the search sources.
 *
 * The response body is capped before it is parsed, an error is reduced to a short key-free
 * sentence, and a non-2xx answer carries its status so the chain can tell a quota failure from a
 * broken engine.
 */

import { sanitizeText } from "../../trace.js";

/** Hard cap on one response body: a search engine has no reason to send more. */
export const MAX_BODY_CHARS = 1024 * 1024;
/** How much of an error reaches the model. */
export const MAX_ERROR_CHARS = 200;

/** An HTTP-level failure, carrying the status the chain reads to classify a quota failure. */
export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, detail?: string) {
    super(detail === undefined ? `HTTP ${status}` : `HTTP ${status}: ${detail}`);
    this.name = "HttpError";
    this.status = status;
  }
}

/**
 * A short, log-safe reason for one failed attempt. Every known key is removed first, so a
 * transport error that echoed a header cannot put it in front of the model. The longest keys go
 * first: a key that is a prefix of another would otherwise be cut out of the longer one and leave
 * the rest of it standing.
 */
export function describeError(error: unknown, keys: readonly (string | null)[] = []): string {
  const raw = error instanceof Error ? error.message : String(error);
  let text = raw;
  const known = keys.filter((key): key is string => typeof key === "string" && key !== "");
  for (const key of [...new Set(known)].sort((a, b) => b.length - a.length)) {
    text = text.split(key).join("[redacted]");
  }
  return sanitizeText(text, MAX_ERROR_CHARS) || "search failed";
}

/** Read at most `max` characters, so a huge body is never pulled into memory before it is judged. */
export async function readCapped(response: Response, max = MAX_BODY_CHARS): Promise<string> {
  const body = response.body;
  if (!body) return (await response.text()).slice(0, max + 1);
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.length > max) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock?.();
  }
  return text;
}

/** Whether an error is the caller's cancellation rather than a source failure. */
export function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || /abort/i.test(error.message);
}
