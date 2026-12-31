/**
 * Provider factory: binds a platform to a token and fixed official API origin.
 */
import { CodeReviewError } from "../errors.js";
import { isPlatformId } from "../oauth.js";
import type { PlatformId } from "../types.js";
import { createCnbProvider } from "./cnb.js";
import { createGiteeProvider } from "./gitee.js";
import { createGitHubProvider } from "./github.js";
import type { CodeReviewProvider, ProviderOptions } from "./types.js";

export function createProvider(platform: PlatformId, options: ProviderOptions): CodeReviewProvider {
  if (!isPlatformId(platform)) {
    throw new CodeReviewError({
      platform: "github",
      code: "validation",
      message: "Unsupported code review platform",
    });
  }
  if (options.connection && options.connection.platform !== platform) {
    throw new CodeReviewError({
      platform,
      code: "validation",
      message: "Connection platform does not match the requested provider",
    });
  }
  const connectionId = options.connectionId ?? options.connection?.credentialRef ?? "";
  const baseOrigin = options.connection?.baseOrigin;
  const shared = {
    token: options.token,
    connectionId,
    fetchImpl: options.fetchImpl,
    baseOrigin,
  };
  switch (platform) {
    case "github":
      return createGitHubProvider(shared);
    case "gitee":
      return createGiteeProvider(shared);
    case "cnb":
      return createCnbProvider(shared);
  }
}

export type {
  CodeReviewProvider,
  InlineCommentInput,
  ListIssuesOptions,
  ListPullRequestsOptions,
  ProviderConnectionRef,
  ProviderOptions,
  ProviderRepository,
  ProviderRepositoryList,
  ProviderViewer,
  SubmitReviewInput,
  SubmitReviewResult,
} from "./types.js";
export { assertApiOrigin, assertApiUrl } from "./http.js";
