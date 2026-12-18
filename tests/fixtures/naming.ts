import { GLOBAL_MEMORY_EXTRACTION_PROMPT, MEMORY_EXTRACTION_PROMPT } from "../../src/controller.js";
import type { ChatMessage } from "../../src/types.js";

/** The first line of the controller's naming prompt: a direct call that is not part of a turn. */
export const NAMING_PROMPT = "Give this conversation a short name.";

export { GLOBAL_MEMORY_EXTRACTION_PROMPT, MEMORY_EXTRACTION_PROMPT };

/** True for the controller's own naming call, so a scripted provider does not spend a turn's reply. */
export function isNamingCall(messages: ChatMessage[]): boolean {
  return messages.length === 1
    && typeof messages[0].content === "string"
    && messages[0].content.startsWith(NAMING_PROMPT);
}

/** True for the call that decides what to keep in memory after a finished turn. */
export function isMemoryExtractionCall(messages: ChatMessage[]): boolean {
  return messages.length === 1
    && typeof messages[0].content === "string"
    && (messages[0].content.startsWith(MEMORY_EXTRACTION_PROMPT) || messages[0].content.startsWith(GLOBAL_MEMORY_EXTRACTION_PROMPT));
}

/** True for a call the controller makes on its own, beside the turns: naming, and memory. */
export function isControllerCall(messages: ChatMessage[]): boolean {
  return isNamingCall(messages) || isMemoryExtractionCall(messages);
}
