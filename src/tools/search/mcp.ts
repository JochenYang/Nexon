/**
 * The JSON-RPC-over-HTTP transport both hosted MCP search endpoints (Exa, Parallel) use.
 *
 * A call is one `tools/call` POST: no `initialize` handshake, no session reuse, no SSE streaming.
 * The endpoint may answer with a plain JSON body or with an SSE `data:` frame, so both are
 * normalized here and each engine owns its own result parsing. A user key travels as a request
 * header, never in the URL.
 *
 * Exa reports auth and quota failures IN BAND: HTTP 200, `result.isError === true`, and the status
 * inside the text (`web_search_exa error (401): …`). The status is lifted out into an `HttpError`
 * so the chain can classify it as a quota failure instead of an ordinary broken engine.
 */

import { MAX_BODY_CHARS, HttpError, readCapped } from "./http.js";

interface JsonRpcEnvelope {
  result?: {
    content?: readonly { type?: unknown; text?: unknown }[];
    isError?: unknown;
  };
  error?: { message?: unknown };
}

let rpcId = 0;

/**
 * Pull the JSON-RPC envelope out of a response body. Handles the SSE frame (`data: {...}`) and the
 * plain-JSON body; anything else is an error, because a non-envelope body means the transport
 * contract changed.
 */
export function parseJsonRpc(text: string): JsonRpcEnvelope {
  const trimmed = text.trim();
  if (trimmed === "") throw new Error("response is empty");
  if (trimmed.startsWith("{")) {
    let body: JsonRpcEnvelope;
    try {
      body = JSON.parse(trimmed) as JsonRpcEnvelope;
    } catch {
      throw new Error("response is not valid JSON");
    }
    // A notification is not the answer to this call, and a plain body has no later frame to wait
    // for: say what it is instead of failing later on a missing content field.
    if (body.result === undefined && body.error === undefined) {
      throw new Error("response is a JSON-RPC notification, not the result of the tool call");
    }
    return body;
  }
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (payload === "" || payload === "[DONE]") continue;
    let frame: JsonRpcEnvelope;
    try {
      frame = JSON.parse(payload) as JsonRpcEnvelope;
    } catch {
      // A malformed frame is skipped rather than fatal: the stream may carry keep-alives first.
      continue;
    }
    // A notification frame (no result, no error) is not the answer to this call; the result may
    // follow it in the same stream.
    if (frame.result !== undefined || frame.error !== undefined) return frame;
  }
  throw new Error("response carries no parsable JSON-RPC frame");
}

export interface McpCallInput {
  endpoint: string;
  tool: string;
  args: Readonly<Record<string, unknown>>;
  headers?: Readonly<Record<string, string>>;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
}

/** Call one tool on a hosted MCP endpoint and return its text content blocks joined. */
export async function callMcpTool(input: McpCallInput): Promise<string> {
  const response = await input.fetchImpl(input.endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "user-agent": "Nexon-Websearch/1.0",
      ...input.headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++rpcId,
      method: "tools/call",
      params: { name: input.tool, arguments: input.args },
    }),
    redirect: "manual",
    signal: input.signal,
  });
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`MCP endpoint answered HTTP ${response.status} redirect`);
  }
  if (!response.ok) throw new HttpError(response.status);
  const raw = await readCapped(response, MAX_BODY_CHARS);
  if (raw.length > MAX_BODY_CHARS) throw new Error("MCP response exceeded 1 MiB");
  const envelope = parseJsonRpc(raw);
  if (envelope.error !== undefined) {
    const message = typeof envelope.error.message === "string" ? envelope.error.message : "unknown error";
    throw new Error(`MCP returned an error: ${message}`);
  }
  const blocks = envelope.result?.content;
  if (!Array.isArray(blocks)) throw new Error("MCP response has no content field");
  const text = blocks
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n");
  if (envelope.result?.isError === true) {
    const detail = text.split("\n")[0]?.slice(0, 200) ?? "";
    const status = /error \((\d{3})\)/.exec(text)?.[1];
    throw status === undefined
      ? new Error(`MCP tool call failed: ${detail}`)
      : new HttpError(Number(status), detail);
  }
  if (text.trim() === "") throw new Error("MCP returned empty content");
  return text;
}
