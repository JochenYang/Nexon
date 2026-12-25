/**
 * Media policy for everything sent to a model: what may travel inline, which models accept which
 * modality, how much one request may carry, and how oversized or unsupported media degrades.
 *
 * Keeping this in one module means the attachment store, the controller, the agent's tool results
 * and every provider request agree on the reason vocabulary and on the same limits. Degradation is
 * always an enumerated reason (never only prose), so the model can act on it and the event stream
 * and page can show the same fact.
 */

import type { ChatMessage, ContentPart } from "./types.js";
import { loadSettings } from "./session.js";
import { isHarnessUserText, messageText } from "./harness-prefixes.js";

/** Stable, machine-readable reasons media did not travel inline. */
export const MEDIA_DEGRADE_REASONS = [
  "model_does_not_accept_image",
  "media_type_unsupported",
  "image_too_large",
  "images_per_request_exceeded",
  "request_body_too_large",
  "transcript_image_budget_exceeded",
  "history_image_dropped",
] as const;

export type MediaDegradeReason = (typeof MEDIA_DEGRADE_REASONS)[number];

/** Image MIME types every provider wire accepts as an inline image part. */
export const INLINE_IMAGE_MIMES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
const INLINE_IMAGE_SET = new Set<string>(INLINE_IMAGE_MIMES);

export type MediaModality = "image" | "audio" | "video";

export function isInlineImageMime(mime: string): boolean {
  return typeof mime === "string" && INLINE_IMAGE_SET.has(mime.split(";")[0].trim().toLowerCase());
}

/** The modality a MIME type belongs to, or null for ordinary files and text. */
export function modalityOfMime(mime: string): MediaModality | null {
  if (typeof mime !== "string") return null;
  const base = mime.split(";")[0].trim().toLowerCase();
  if (base.startsWith("image/")) return "image";
  if (base.startsWith("audio/")) return "audio";
  if (base.startsWith("video/")) return "video";
  return null;
}

/**
 * Model capability gate. A profile that did not declare its inputs counts as permissive, matching
 * the attachment rule everywhere else: only an explicit input list that omits a modality refuses.
 */
export function modelAcceptsMedia(inputs: readonly string[] | undefined, modality: MediaModality): boolean {
  if (inputs === undefined) return true;
  return inputs.includes(modality);
}

export function modelAcceptsImages(inputs: readonly string[] | undefined): boolean {
  return modelAcceptsMedia(inputs, "image");
}

export interface MediaLimits {
  /** Largest single inline image, in decoded bytes. Larger images degrade to a path reference. */
  maxImageBytes: number;
  /** Most images one request may carry. Over this, the oldest images drop to `imageLowWater`. */
  maxImagesPerRequest: number;
  /** Byte budget for one serialized provider request body. Over this, history media is dropped. */
  maxRequestBodyBytes: number;
}

/**
 * Sensible defaults that match the limits the harness already used: the 20 MB upload ceiling,
 * 12 pictures per wire request, and a 32 MB body ceiling that still fits one large inline image.
 */
export const DEFAULT_MEDIA_LIMITS: MediaLimits = {
  maxImageBytes: 20 * 1024 * 1024,
  maxImagesPerRequest: 12,
  maxRequestBodyBytes: 32 * 1024 * 1024,
};

export const MEDIA_SETTING_KEYS = {
  maxImageBytes: "media_max_image_bytes",
  maxImagesPerRequest: "media_max_images_per_request",
  maxRequestBodyBytes: "media_max_request_body_bytes",
} as const;

export type MediaSettingKey = (typeof MEDIA_SETTING_KEYS)[keyof typeof MEDIA_SETTING_KEYS];

const SETTING_KEYS = new Set<string>(Object.values(MEDIA_SETTING_KEYS));

function limitRange(key: MediaSettingKey): { max: number; label: string; unit: string } {
  switch (key) {
    case MEDIA_SETTING_KEYS.maxImagesPerRequest:
      return { max: 1000, label: "images per request", unit: "images" };
    case MEDIA_SETTING_KEYS.maxRequestBodyBytes:
      return { max: 2_000_000_000, label: "request body limit", unit: "bytes" };
    default:
      return { max: 2_000_000_000, label: "single image limit", unit: "bytes" };
  }
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export function isMediaSettingKey(key: string): key is MediaSettingKey {
  return SETTING_KEYS.has(key);
}

export type MediaSettingValidation =
  | { ok: true; value: number | null }
  | { ok: false; error: string };

/**
 * Validate one settings write. `null` or an empty string clears the override; a number (or numeric
 * string, as a form sends) must be a positive integer within a bounded range.
 */
export function validateMediaSetting(key: string, value: unknown): MediaSettingValidation {
  if (!isMediaSettingKey(key)) {
    return { ok: false, error: `${key} is not a media limit setting.` };
  }
  const range = limitRange(key);
  if (value === null || value === undefined || value === "") return { ok: true, value: null };
  const parsed = parsePositiveInt(value);
  if (parsed === null || parsed > range.max) {
    return {
      ok: false,
      error: `${key} must be a positive integer ${range.unit} between 1 and ${range.max}.`,
    };
  }
  return { ok: true, value: parsed };
}

function settingNumber(settings: Record<string, unknown> | null | undefined, key: MediaSettingKey, fallback: number): number {
  const raw = settings?.[key];
  const parsed = parsePositiveInt(raw);
  if (parsed === null) return fallback;
  const range = limitRange(key);
  return parsed <= range.max ? parsed : fallback;
}

/** Resolve the effective limits from saved settings, ignoring hand-edited invalid values. */
export function resolveMediaLimits(settings?: Record<string, unknown> | null): MediaLimits {
  return {
    maxImageBytes: settingNumber(settings, MEDIA_SETTING_KEYS.maxImageBytes, DEFAULT_MEDIA_LIMITS.maxImageBytes),
    maxImagesPerRequest: settingNumber(settings, MEDIA_SETTING_KEYS.maxImagesPerRequest, DEFAULT_MEDIA_LIMITS.maxImagesPerRequest),
    maxRequestBodyBytes: settingNumber(settings, MEDIA_SETTING_KEYS.maxRequestBodyBytes, DEFAULT_MEDIA_LIMITS.maxRequestBodyBytes),
  };
}

function normalizeLimits(limits: Partial<MediaLimits> | null | undefined): MediaLimits {
  const positive = (value: unknown, fallback: number): number => {
    const parsed = parsePositiveInt(value);
    return parsed === null ? fallback : parsed;
  };
  return {
    maxImageBytes: positive(limits?.maxImageBytes, DEFAULT_MEDIA_LIMITS.maxImageBytes),
    maxImagesPerRequest: positive(limits?.maxImagesPerRequest, DEFAULT_MEDIA_LIMITS.maxImagesPerRequest),
    maxRequestBodyBytes: positive(limits?.maxRequestBodyBytes, DEFAULT_MEDIA_LIMITS.maxRequestBodyBytes),
  };
}

/**
 * Limits for one provider call. An explicit per-call value wins; otherwise the saved settings
 * apply, so a request honors a limit changed while a session is open. Unreadable settings fall
 * back to the defaults.
 */
export function resolveRequestMediaLimits(opts?: { mediaLimits?: Partial<MediaLimits> } | null): MediaLimits {
  if (opts?.mediaLimits) return normalizeLimits(opts.mediaLimits);
  try {
    return resolveMediaLimits(loadSettings() as unknown as Record<string, unknown>);
  } catch {
    return { ...DEFAULT_MEDIA_LIMITS };
  }
}

export interface MediaDegradeDetail {
  name?: string;
  path?: string;
  omitted?: number;
  tool?: string;
}

/**
 * One line with no control characters. A name or path comes from a file the person picked or from
 * a tool call, and this text is read by the model as part of the conversation: a newline or a
 * control character in it would read as a new line of the notice rather than as part of a name.
 */
function plainText(value: unknown, maxChars: number): string {
  const flat = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length <= maxChars ? flat : `${flat.slice(0, Math.max(0, maxChars - 1))}…`;
}

/** A model-visible line that always carries the enum reason token. */
export function mediaDegradedNotice(reason: MediaDegradeReason, detail: MediaDegradeDetail = {}): string {
  const name = typeof detail.name === "string" && detail.name ? plainText(detail.name, 200) : "";
  const label = name ? `"${name}"` : "the media";
  const where = typeof detail.path === "string" && detail.path
    ? ` It was saved at ${plainText(detail.path, 400)} and can be read with bash.`
    : "";
  const omitted = typeof detail.omitted === "number" && detail.omitted > 0
    ? ` ${detail.omitted} item${detail.omitted === 1 ? "" : "s"} omitted.`
    : "";
  return `[nexon] media degraded (reason: ${reason}): ${label} was not sent inline.${where}${omitted}`;
}

/** The text part used when an attachment or tool image can only be referenced by path. */
export function degradedFileReference(
  reason: MediaDegradeReason,
  item: { name: string; path: string },
): ContentPart {
  const base = `Attachment "${plainText(item.name, 200)}" 已保存到 ${plainText(item.path, 400)}，可用 bash 读取。`;
  return { type: "text", text: `${base}\n${mediaDegradedNotice(reason, item)}` };
}

/** Why an attachment must stay a path reference instead of an inline media part, or null. */
export function attachmentDegradeReason(
  item: { kind: string; mime: string; bytes: number },
  opts: { takesImages: boolean; maxImageBytes: number },
): MediaDegradeReason | null {
  if (item.kind === "image") {
    if (!opts.takesImages) return "model_does_not_accept_image";
    if (!isInlineImageMime(item.mime)) return "media_type_unsupported";
    if (item.bytes > opts.maxImageBytes) return "image_too_large";
    return null;
  }
  if (item.kind === "file") {
    const modality = modalityOfMime(item.mime);
    if (modality === "image" || modality === "audio" || modality === "video") return "media_type_unsupported";
  }
  return null;
}

/** MIME and approximate decoded byte size of an image part's data URL, or null for a remote URL. */
export function imageUrlInfo(url: string): { mime: string; bytes: number } | null {
  if (typeof url !== "string" || !/^data:/i.test(url)) return null;
  const comma = url.indexOf(",");
  if (comma < 0) return null;
  const meta = url.slice(5, comma);
  const payload = url.slice(comma + 1);
  const mime = meta.split(";")[0].trim().toLowerCase();
  const base64 = /;base64(?:;|$)/i.test(meta);
  if (!base64) return { mime, bytes: Buffer.byteLength(payload, "utf8") };
  const clean = payload.replace(/\s+/g, "").replace(/=+$/, "");
  return { mime, bytes: Math.floor((clean.length * 3) / 4) };
}

// ---------------------------------------------------------------------------
// Per-request image limiting (low-water hysteresis)
// ---------------------------------------------------------------------------

export interface ImageLimitResult {
  messages: ChatMessage[];
  /** How many pictures were replaced in this copy. */
  omitted: number;
  /** The count the request was reduced to when it was over the cap. */
  lowWater: number;
}

/** The share of the cap a prune leaves behind, and the least it leaves at all. */
const IMAGE_LOW_WATER_RATIO = 0.25;
const IMAGE_LOW_WATER_FLOOR = 2;

/**
 * Where a prune over `maxImagesPerRequest` lands: a quarter of the cap, at least two pictures, and
 * never more than half of it. Dropping a picture rewrites an old message, and a provider's prefix
 * cache ends at the first message that changed, so every prune re-bills everything after the
 * oldest picture it dropped — about the span of the last `cap + 1` pictures, whatever is kept.
 * What a deeper mark changes is how often that happens: at a cap of 12 it is once per ten new
 * pictures instead of once per seven. The floor keeps the latest picture and the one before it
 * for work that compares two states; the ceiling keeps a small cap from pruning on every new
 * picture, which is what leaving half of it behind had prevented.
 */
export function imageLowWater(maxImagesPerRequest: number): number {
  const quarter = Math.max(IMAGE_LOW_WATER_FLOOR, Math.floor(maxImagesPerRequest * IMAGE_LOW_WATER_RATIO));
  return Math.max(1, Math.min(Math.floor(maxImagesPerRequest / 2), quarter));
}

/** The placeholder keeps the shape of the conversation: the model sees that a picture was here. */
export function imagePlaceholderPart(
  reason: MediaDegradeReason = "history_image_dropped",
  omitted = 1,
): ContentPart {
  const one = omitted === 1;
  return {
    type: "text",
    text: `[nexon] ${omitted} earlier picture${one ? " was" : "s were"} left out of this request to stay within the model's limits; the conversation still has ${one ? "it" : "them"}. (media degraded: reason: ${reason})`,
  };
}

function imageParts(messages: readonly ChatMessage[]): Array<{ message: number; part: number }> {
  const found: Array<{ message: number; part: number }> = [];
  messages.forEach((message, messageIndex) => {
    if (!Array.isArray(message.content)) return;
    message.content.forEach((part, partIndex) => {
      if (part.type === "image_url") found.push({ message: messageIndex, part: partIndex });
    });
  });
  return found;
}

/** Number of image parts in a message list, in history order. */
export function countRequestImages(messages: readonly ChatMessage[]): number {
  return imageParts(messages).length;
}

/**
 * Replace the oldest `count` image parts with a fixed text placeholder. History order is kept,
 * the original messages are never mutated, and unchanged messages keep their object identity so
 * the request prefix before the first replaced image stays byte-identical (preserving cache hits
 * for the earlier, already-sent part of the conversation). The placeholder text depends only on
 * its reason, so once a position has been replaced, later requests that omit a larger prefix keep
 * every earlier placeholder byte-for-byte unchanged.
 */
export function replaceOldestImages(
  messages: ChatMessage[],
  count: number,
  reason: MediaDegradeReason = "history_image_dropped",
  options: { protectMessageIndex?: number } = {},
): { messages: ChatMessage[]; omitted: number } {
  if (!Number.isFinite(count) || count <= 0) return { messages, omitted: 0 };
  const spots = imageParts(messages).filter((spot) => spot.message !== options.protectMessageIndex);
  if (spots.length === 0) return { messages, omitted: 0 };
  const omit = Math.min(Math.floor(count), spots.length);
  const replace = new Map<number, Set<number>>();
  for (const spot of spots.slice(0, omit)) {
    const parts = replace.get(spot.message) ?? new Set<number>();
    parts.add(spot.part);
    replace.set(spot.message, parts);
  }
  const copy = messages.map((message, index) => {
    const parts = replace.get(index);
    if (!parts || !Array.isArray(message.content)) return message;
    return {
      ...message,
      content: message.content.map((part, partIndex) => (parts.has(partIndex) ? imagePlaceholderPart(reason, 1) : part)),
    };
  });
  return { messages: copy, omitted: omit };
}

/**
 * `messages` with only the newest pictures kept. Once a request exceeds `max`, the oldest are
 * dropped until the request is back at `imageLowWater(max)`, not merely at `max`: without that
 * hysteresis every new picture would trip the cap again and rewrite the request prefix each turn,
 * thrashing the provider's prompt cache. The newest pictures — what the turn is working on — are
 * kept in history order.
 */
export function limitRequestImages(messages: ChatMessage[], max: number): ImageLimitResult {
  if (!Number.isFinite(max) || max <= 0) return { messages, omitted: 0, lowWater: 0 };
  const count = imageParts(messages).length;
  if (count <= max) return { messages, omitted: 0, lowWater: max };
  const lowWater = imageLowWater(max);
  const omitted = Math.max(0, count - lowWater);
  const replaced = replaceOldestImages(messages, omitted, "history_image_dropped");
  return { messages: replaced.messages, omitted: replaced.omitted, lowWater };
}

// ---------------------------------------------------------------------------
// Request body budget + degrade/resend plan
// ---------------------------------------------------------------------------

export interface BoundedRequestPlan<T> {
  body: T;
  serialized: string;
  /** Messages after count and body limits were applied to the request copy. */
  messages: ChatMessage[];
  /** Total images that existed before any degradation. */
  imageCount: number;
  /** Images omitted because the per-request count cap was exceeded. */
  omittedForCount: number;
  /** Images omitted because the serialized body exceeded the byte budget. */
  omittedForBody: number;
  /** Total images omitted from this plan. */
  omitted: number;
  /** Low-water target chosen for the count cap. */
  lowWater: number;
  /** Images in the person's latest message: no limit drops these. */
  protectedImages: number;
  /** Serialized size of the body that was built. */
  bodyBytes: number;
  /** True when the protected attachments alone do not fit the body budget. */
  overBudget: boolean;
}

function serializedBytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/**
 * The last message the person sent, or -1 when the request has none. Harness notes are user
 * messages too, and a note written after the person's message does not turn that message into
 * history.
 */
export function latestPersonMessageIndex(messages: readonly ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== "user") continue;
    if (isHarnessUserText(messageText(message))) continue;
    return index;
  }
  return -1;
}

/**
 * Build a request body within the image count and serialized-byte limits. Count overflow drops
 * oldest images to the low-water mark; a body still over the byte cap then drops oldest history
 * images one at a time until it fits. The pictures in the person's latest message are never
 * dropped: they are what the request is about, and a request that cannot carry them is refused by
 * `assertBoundedRequest` instead of being sent with them replaced by a note.
 */
export function prepareBoundedRequest<T>(
  messages: ChatMessage[],
  limitsInput: Partial<MediaLimits>,
  build: (messages: ChatMessage[]) => T,
): BoundedRequestPlan<T> {
  const limits = normalizeLimits(limitsInput);
  const protectMessageIndex = latestPersonMessageIndex(messages);
  const total = imageParts(messages).length;
  const droppable = imageParts(messages).filter((spot) => spot.message !== protectMessageIndex).length;
  let omittedForCount = 0;
  let lowWater = limits.maxImagesPerRequest;
  if (total > limits.maxImagesPerRequest) {
    lowWater = imageLowWater(limits.maxImagesPerRequest);
    omittedForCount = Math.min(droppable, total - lowWater);
  }
  const buildAt = (omitted: number): { body: T; serialized: string; messages: ChatMessage[] } => {
    const bounded = omitted > 0
      ? replaceOldestImages(messages, omitted, "history_image_dropped", { protectMessageIndex }).messages
      : messages;
    const body = build(bounded);
    return { body, serialized: JSON.stringify(body), messages: bounded };
  };
  let omitted = omittedForCount;
  let built = buildAt(omitted);
  while (serializedBytes(built.serialized) > limits.maxRequestBodyBytes && omitted < droppable) {
    omitted += 1;
    built = buildAt(omitted);
  }
  const bodyBytes = serializedBytes(built.serialized);
  return {
    body: built.body,
    serialized: built.serialized,
    messages: built.messages,
    imageCount: total,
    omittedForCount,
    omittedForBody: omitted - omittedForCount,
    omitted,
    lowWater,
    protectedImages: total - droppable,
    bodyBytes,
    overBudget: bodyBytes > limits.maxRequestBodyBytes,
  };
}

/**
 * Drop every history image still present in a prepared request (oldest first) and rebuild its
 * body. Used for the one degrade-and-resend after a provider refuses a request as too large: the
 * actual upstream ceiling is unknown, so removing the remaining history media is the reliable way
 * to fit. Returns null when only the person's own attachments are left.
 */
export function degradePreparedRequest<T>(
  prepared: BoundedRequestPlan<T>,
  build: (messages: ChatMessage[]) => T,
): BoundedRequestPlan<T> | null {
  const protectMessageIndex = latestPersonMessageIndex(prepared.messages);
  const remaining = imageParts(prepared.messages).filter((spot) => spot.message !== protectMessageIndex).length;
  if (remaining === 0) return null;
  const replaced = replaceOldestImages(prepared.messages, remaining, "history_image_dropped", { protectMessageIndex });
  const messages = replaced.messages;
  const body = build(messages);
  const serialized = JSON.stringify(body);
  return {
    body,
    serialized,
    messages,
    imageCount: prepared.imageCount,
    omittedForCount: prepared.omittedForCount,
    omittedForBody: prepared.omittedForBody + replaced.omitted,
    omitted: prepared.omitted + replaced.omitted,
    lowWater: prepared.lowWater,
    protectedImages: prepared.protectedImages,
    bodyBytes: serializedBytes(serialized),
    overBudget: false,
  };
}

/**
 * Refuse a request whose own attachments cannot fit. History media has already been dropped at
 * this point, so what remains is what the person just attached and there is nothing left to
 * degrade: the request fails here with the reason, rather than going out with that picture
 * replaced by a note that calls it an earlier one.
 */
export function assertBoundedRequest<T>(plan: BoundedRequestPlan<T>, limits: MediaLimits): void {
  if (!plan.overBudget) return;
  const mb = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  throw new Error(
    `[nexon] the ${plan.protectedImages} picture(s) in this message cannot be sent: the request needs about `
    + `${mb(plan.bodyBytes)} and the request body limit is ${mb(limits.maxRequestBodyBytes)}. `
    + "Remove or shrink an attachment, or raise the request body limit in Settings.",
  );
}

/** Tell the event stream which media the request builder dropped and why. */
export function announceRequestDegradation<T>(
  onEvent: ((event: unknown) => void) | undefined,
  plan: BoundedRequestPlan<T>,
): void {
  if (!onEvent) return;
  if (plan.omittedForCount > 0) {
    onEvent({
      type: "media_degraded",
      source: "request",
      reason: "images_per_request_exceeded",
      omitted: plan.omittedForCount,
      lowWater: plan.lowWater,
    });
  }
  if (plan.omittedForBody > 0) {
    onEvent({
      type: "media_degraded",
      source: "request",
      reason: "request_body_too_large",
      omitted: plan.omittedForBody,
    });
  }
}

export function announceRequestDegradeRetry(
  onEvent: ((event: unknown) => void) | undefined,
  omitted: number,
  retried: boolean,
): void {
  if (!onEvent || omitted <= 0) return;
  onEvent({
    type: "media_degraded",
    source: "request",
    reason: "request_body_too_large",
    omitted,
    ...(retried ? { retried: true } : {}),
  });
}

/**
 * Whether a provider error means the request body itself was too large: HTTP 413, or an upstream
 * error naming `request_too_large` / payload too large. Those trigger the degrade-and-resend path
 * once; ordinary 4xx shape errors and context-window errors do not.
 */
export function isRequestTooLargeError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    const text = String(err ?? "");
    return /request_too_large|payload too large|request entity too large|entity too large/i.test(text);
  }
  const status = (err as { status?: unknown }).status;
  if (status === 413) return true;
  const body = "body" in err ? String((err as { body?: unknown }).body ?? "") : "";
  const message = err instanceof Error ? err.message : String(err);
  const text = `${body} ${message}`;
  return /request_too_large|payload too large|request entity too large|entity too large|request body (?:is )?(?:too large|exceeds)|body (?:is )?too large|\bHTTP\s*413\b|\b413\s+(?:payload|request|entity)/i
    .test(text);
}
