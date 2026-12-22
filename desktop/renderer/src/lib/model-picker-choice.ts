/**
 * Which provider the composer's model menu opens on.
 *
 * An open conversation shows its own provider: changing the saved default for new conversations
 * must not move the menu away from the model the conversation is actually using. The saved pick
 * only leads on a blank page (or when the conversation's provider is no longer offered).
 */
export function initialPickerProviderId(input: {
  sessionProviderId?: string | null;
  savedProviderId?: string | null;
  providerIds: readonly string[];
  defaultProviderId: string;
}): string {
  const preferred = input.sessionProviderId || input.savedProviderId || "";
  return input.providerIds.includes(preferred) ? preferred : input.defaultProviderId;
}
