/**
 * Error type shared by OAuth, platform adapters, snapshots and writeback.
 *
 * Messages are stable and safe to show to the caller: they include the platform, HTTP status and
 * a redacted platform message, never tokens, secrets or full request URLs.
 */
import type { PlatformId } from "./types.js";

export type CodeReviewErrorCode =
  | "configuration"
  | "validation"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "rate_limited"
  | "unsupported"
  | "stale"
  | "unconfirmed"
  | "invalid_response"
  | "network"
  | "http";

export interface CodeReviewErrorInit {
  platform: PlatformId;
  code: CodeReviewErrorCode;
  message: string;
  status?: number;
  retryAfterMs?: number;
  cause?: unknown;
}

export class CodeReviewError extends Error {
  readonly platform: PlatformId;
  readonly code: CodeReviewErrorCode;
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(init: CodeReviewErrorInit) {
    super(init.message);
    this.name = "CodeReviewError";
    this.platform = init.platform;
    this.code = init.code;
    if (init.status !== undefined) this.status = init.status;
    if (init.retryAfterMs !== undefined) this.retryAfterMs = init.retryAfterMs;
    if (init.cause !== undefined) this.cause = init.cause;
  }
}

export function isCodeReviewError(value: unknown): value is CodeReviewError {
  return value instanceof CodeReviewError;
}

export function platformName(platform: PlatformId): string {
  switch (platform) {
    case "github":
      return "GitHub";
    case "gitee":
      return "Gitee";
    case "cnb":
      return "CNB";
  }
}
