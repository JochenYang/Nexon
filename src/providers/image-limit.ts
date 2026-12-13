/**
 * A request may carry only so many pictures. A long conversation keeps every picture it ever
 * showed — history is the record — while a provider counts them per request and refuses one that
 * asks for more. The count is therefore taken on the copy that goes out, and the oldest pictures
 * are replaced there with a line saying one was left out; nothing in the conversation changes.
 *
 * The cap is the provider's own published limit, so it lives beside the wire that has one.
 */

import type { ChatMessage, ContentPart } from "../types.js";

export interface ImageLimitResult {
  messages: ChatMessage[];
  /** How many pictures were replaced in this copy. */
  omitted: number;
}

/** The placeholder keeps the shape of the conversation: the model sees that a picture was here. */
function placeholder(omitted: number): ContentPart {
  return { type: "text", text: `[nexon] ${omitted} earlier picture${omitted === 1 ? " was" : "s were"} left out of this request to stay within the model's per-request limit; the conversation still has ${omitted === 1 ? "it" : "them"}.` };
}

/** Every image part of one message, newest last, with the message and part it sits in. */
function imageParts(messages: readonly ChatMessage[]): Array<{ message: number; part: number; text?: boolean }> {
  const found: Array<{ message: number; part: number; text?: boolean }> = [];
  messages.forEach((message, messageIndex) => {
    if (!Array.isArray(message.content)) return;
    message.content.forEach((part, partIndex) => {
      if (part.type === "image_url") found.push({ message: messageIndex, part: partIndex });
    });
  });
  return found;
}

/**
 * `messages` with only the newest `max` pictures kept. The newest are the ones a turn is working
 * on; a picture from twenty turns ago is context, not the thing being looked at.
 */
export function limitRequestImages(messages: ChatMessage[], max: number): ImageLimitResult {
  if (!Number.isFinite(max) || max <= 0) return { messages, omitted: 0 };
  const images = imageParts(messages);
  if (images.length <= max) return { messages, omitted: 0 };
  const omitted = images.length - max;
  const replace = new Map<number, Set<number>>();
  for (const spot of images.slice(0, omitted)) {
    const parts = replace.get(spot.message) ?? new Set<number>();
    parts.add(spot.part);
    replace.set(spot.message, parts);
  }
  const copy = messages.map((message, index) => {
    const parts = replace.get(index);
    if (!parts || !Array.isArray(message.content)) return message;
    return {
      ...message,
      content: message.content.map((part, partIndex) => (parts.has(partIndex) ? placeholder(1) : part)),
    };
  });
  return { messages: copy, omitted };
}
