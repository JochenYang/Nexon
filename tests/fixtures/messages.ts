import type { ChatMessage } from "../../src/types.js";

/**
 * Whether a request message is the automatic trailing context block (environment, memory) rather
 * than something the person or the model wrote.
 */
export function isInjectedContext(message: ChatMessage): boolean {
  return message.role === "user"
    && typeof message.content === "string"
    && (message.content.includes("<nexon:environment>") || message.content.includes("<nexon:memory>"));
}

/** The user messages the conversation actually wrote, leaving out the trailing context block. */
export function personMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.filter((message) => message.role === "user" && !isInjectedContext(message));
}

/** The last user message the conversation wrote, with the automatic context block left out. */
export function lastPersonText(messages: readonly ChatMessage[]): string {
  const users = personMessages(messages);
  return String(users[users.length - 1]?.content ?? "");
}
