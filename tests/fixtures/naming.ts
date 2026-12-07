import type { ChatMessage } from "../../src/types.js";

/** The first line of the controller's naming prompt: a direct call that is not part of a turn. */
export const NAMING_PROMPT = "Give this conversation a short name.";

/** True for the controller's own naming call, so a scripted provider does not spend a turn's reply. */
export function isNamingCall(messages: ChatMessage[]): boolean {
  return messages.length === 1
    && typeof messages[0].content === "string"
    && messages[0].content.startsWith(NAMING_PROMPT);
}
