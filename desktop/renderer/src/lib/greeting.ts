/**
 * The greeting shown on the blank page. It depends on the local hour when the page opened:
 * early/morning/noon/afternoon/evening/night, each a single sentence.
 */

export type GreetingSlot = "early" | "morning" | "noon" | "afternoon" | "evening" | "night";

export function greetingSlot(date: Date): GreetingSlot {
  const hour = date.getHours();
  if (hour >= 5 && hour < 9) return "early";
  if (hour >= 9 && hour < 12) return "morning";
  if (hour >= 12 && hour < 14) return "noon";
  if (hour >= 14 && hour < 18) return "afternoon";
  if (hour >= 18 && hour < 23) return "evening";
  return "night";
}

export function greetingKeys(date: Date): { key: string } {
  return { key: `greeting_${greetingSlot(date)}` };
}
