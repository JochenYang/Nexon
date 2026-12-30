import type { ChatMessage } from "./types.js";

/**
 * User-role messages the harness writes into a transcript on its own. They are part of the
 * model's context but not messages the person sent, so they do not count as a conversation's
 * user messages when a fork picks one out, and they are not the message a request is about.
 */
export const HARNESS_USER_PREFIXES = [
  "[nexon] turn ",
  "[nexon] context snapshot (",
  "[nexon] earlier conversation (compacted):",
  "[nexon] the current contents of the files this session read or changed most recently,",
  "[nexon] You have repeated",
  "[harness] You have repeated",
  "[nexon] the goal reached its budget",
  "[nexon] continuation:",
  "[nexon] your previous reply was cut off at the output limit",
  "[nexon] The user rewound workspace files",
  "[nexon] message from another session",
  "[nexon] Reviewer",
  "[nexon] team notice:",
  "[nexon] step finish:",
];

/** The text of a message: its string, or its text parts joined. */
export function messageText(message: ChatMessage): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (part.type === "text" ? part.text : "")).join("");
  }
  return "";
}

/** Whether this user-role text was written by the harness rather than sent by the person. */
export function isHarnessUserText(text: string): boolean {
  return HARNESS_USER_PREFIXES.some((prefix) => text.startsWith(prefix));
}
