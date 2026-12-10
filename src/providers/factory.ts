/**
 * Build the transport that a resolved provider profile names.
 *
 * The profile decides the protocol; the resolved key is passed explicitly so a
 * stored credential is used (and a profile without a key never borrows an
 * environment variable or another provider's key). An unknown protocol fails
 * closed: falling back to Chat Completions would send the request to a shape
 * the profile did not ask for.
 */

import {
  FallbackProvider,
  OpenAIChatProvider,
  OpenAIJsonProvider,
  type Provider,
} from "../provider.js";
import { AnthropicProvider } from "./anthropic.js";
import type { ResolvedProvider } from "./resolve.js";
import { OpenAIResponsesProvider } from "./responses.js";

export function providerForResolved(resolved: ResolvedProvider): Provider {
  const key = resolved.apiKey;
  switch (resolved.protocol) {
    case "openai-chat":
      // Chat first, then the non-streaming JSON shape when a relay dislikes SSE. The output limit
      // is optional here, so only a figure this profile's own entry states is sent: the catalog's
      // is about the model in general, and an endpoint that caps the field lower refuses it.
      return new FallbackProvider(
        new OpenAIChatProvider({ apiKey: key, baseUrl: resolved.apiBase, model: resolved.model, maxOutput: resolved.declaredMaxOutput }),
        new OpenAIJsonProvider({ apiKey: key, baseUrl: resolved.apiBase, model: resolved.model, maxOutput: resolved.declaredMaxOutput }),
      );
    case "anthropic":
      // The wire requires `max_tokens`, so the planned figure is used: the entry's own, else the
      // catalog's, else the provider's default.
      return new AnthropicProvider({
        apiKey: key,
        baseUrl: resolved.apiBase,
        model: resolved.model,
        maxOutput: resolved.maxOutput,
        nativeSearch: resolved.nativeSearch === true,
      });
    case "openai-responses":
      return new OpenAIResponsesProvider({
        apiKey: key,
        baseUrl: resolved.apiBase,
        model: resolved.model,
        maxOutput: resolved.declaredMaxOutput,
        nativeSearch: resolved.nativeSearch === true,
      });
    default: {
      // The union is closed, so this is only reachable with data that bypassed
      // validation (a hand-built object or a corrupt store read).
      const protocol: never = resolved.protocol;
      throw new Error(`Unsupported provider protocol: ${String(protocol)}`);
    }
  }
}
