/**
 * Whether one model of a stored provider answers: the shortest possible request, sent through the
 * same transport a conversation uses.
 *
 * The reachability probe (`probeProvider`) only asks a provider for its model list. This one proves
 * what a conversation relies on — the model id, the key and the protocol together — because a
 * provider can be reachable while one of its models refuses every request.
 *
 * The endpoint comes from the stored profile and nothing here accepts a URL. The reply is kept to
 * its first characters; an error is sanitized and has the key removed before it is returned.
 */

import { loadConfig } from "../config.js";
import { sanitizeText } from "../trace.js";
import type { Config } from "../types.js";
import type { Provider } from "../provider.js";
import { providerForResolved } from "./factory.js";
import { resolveProbeTarget } from "./probe.js";
import { maxOutputOf } from "./resolve.js";
import { describeKey, getProvider, readKey } from "./store.js";

export interface ModelProbe {
  ok: boolean;
  ms: number;
  /** 200 when the model answered; the transport's HTTP status when the request was refused. */
  status?: number;
  /** The start of the model's answer. */
  reply?: string;
  /** Why the model could not be reached; the key never appears in it. */
  error?: string;
}

/** Long enough for a reasoning model to answer one word, short enough to wait at a click. */
const TIMEOUT_MS = 30_000;
const ASK = "Reply with the single word: ok";
/** How much of the answer is shown: enough to see the model spoke, not a transcript. */
const REPLY_CHARS = 80;

/** The tests being made, by provider and model: a second request for the same one waits for the first. */
const inFlight = new Map<string, Promise<ModelProbe>>();
/** How many models are asked at once. A page with a dozen rows could otherwise ask them all together. */
const MAX_AT_ONCE = 4;
let atOnce = 0;
const waiting: Array<() => void> = [];

/** The HTTP status a transport attached to its error; absent for a network-level failure. */
function statusOf(error: unknown): number | undefined {
  const status = error && typeof error === "object" ? (error as { status?: unknown }).status : undefined;
  return typeof status === "number" ? status : undefined;
}

/** Runs `work` once a place is free, in the order the requests came. */
async function oneOfFew<T>(work: () => Promise<T>): Promise<T> {
  if (atOnce >= MAX_AT_ONCE) await new Promise<void>((resolve) => { waiting.push(resolve); });
  atOnce += 1;
  try {
    return await work();
  } finally {
    atOnce -= 1;
    waiting.shift()?.();
  }
}

/**
 * Ask `model` one question on provider `providerId`. A model the profile lists as disabled can be
 * tested: the point is to find out whether to enable it. While one test of a model is running,
 * another request for it is given the same answer rather than spending the person's quota twice,
 * and no more than a few models are asked at the same time.
 */
export function probeModel(home: string, providerId: string, model: string): Promise<ModelProbe> {
  const key = `${home}\n${providerId}\n${model}`;
  const running = inFlight.get(key);
  if (running) return running;
  const probe = oneOfFew(() => askModel(home, providerId, model)).finally(() => { inFlight.delete(key); });
  inFlight.set(key, probe);
  return probe;
}

async function askModel(home: string, providerId: string, model: string): Promise<ModelProbe> {
  const started = Date.now();
  const failed = (error: unknown): ModelProbe => {
    const status = statusOf(error);
    return {
      ok: false,
      ms: Date.now() - started,
      // A network failure has no HTTP status; the field stays absent rather than becoming a guess.
      ...(status !== undefined ? { status } : {}),
      error: sanitizeText(error instanceof Error ? error.message : String(error)),
    };
  };

  const profile = getProvider(home, providerId);
  if (!profile) return failed(new Error("No such provider."));
  // The profile is the same one the reachability probe guards, so this refuses the addresses that
  // must never be reached from here — link-local and cloud metadata — while a local gateway stays
  // allowed, as it is for model discovery.
  try {
    await resolveProbeTarget(new URL(profile.apiBase), { allowPrivate: true, forbidLinkLocal: true });
  } catch (error) {
    return failed(error);
  }
  // The key is read here and not before: a file that cannot be read is one more way a model test
  // can fail, and it is reported as that, not as a broken request.
  const signedIn = profile.auth === "oauth" && profile.oauth !== undefined;
  let transport: Provider;
  try {
    // The entry's own output limit travels with the request, as it does in a conversation: a model
    // the endpoint refuses for that number must fail here too, not only once a session sends it.
    const limit = maxOutputOf(profile, model);
    transport = providerForResolved({
      providerId: profile.id,
      protocol: profile.protocol,
      apiBase: profile.apiBase,
      // A signed-in profile resolves without a key: the factory fetches a token per call.
      apiKey: signedIn ? null : readKey(home, profile.id),
      model,
      keySource: signedIn ? "none" : describeKey(home, profile.id).source,
      ...(signedIn && profile.oauth ? { oauth: { home, descriptor: profile.oauth } } : {}),
      ...(limit !== undefined ? { maxOutput: limit, declaredMaxOutput: limit } : {}),
    });
  } catch (error) {
    return failed(error);
  }
  const cfg: Config = { ...loadConfig(), model, apiBase: profile.apiBase };

  try {
    const answer = await transport.chat(
      [{ role: "user", content: ASK }],
      [],
      cfg,
      undefined,
      { toolChoice: "none", signal: AbortSignal.timeout(TIMEOUT_MS), streamMaxRetries: 0 },
    );
    return { ok: true, ms: Date.now() - started, status: 200, reply: (answer.content ?? "").trim().slice(0, REPLY_CHARS) };
  } catch (error) {
    return failed(error);
  }
}
