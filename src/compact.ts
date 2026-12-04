import type { ChatMessage } from "./types.js";

/**
 * Mechanical context compaction for overflow recovery. FreeHand's compaction
 * calls a model to write a summary; Nexon keeps the harness simple and
 * deterministic: serialize the older messages into one compact user message
 * and retain the most recent `keepRecent` items intact. A `summarizer` hook is
 * available so callers can upgrade to an LLM-written summary later without
 * changing the harness.
 */

const SUM_PREFIX = "[nexon] earlier conversation (compacted):\n";

function textOf(m: ChatMessage): string {
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content.map((p) => (p.type === "text" ? p.text : "[image]")).join("");
  }
  return "";
}

function summarize(items: ChatMessage[]): string {
  const lines: string[] = [];
  for (const m of items) {
    const t = textOf(m).replace(/\s+/g, " ").slice(0, 500);
    if (m.role === "assistant" && m.tool_calls?.length) {
      lines.push(`[assistant called ${m.tool_calls.map((c) => c.name).join(",")}]: ${t}`.trim());
      for (const c of m.tool_calls) {
        const r = items.find((x) => x.role === "tool" && x.tool_call_id === c.id);
        if (r) lines.push(`[tool ${c.name}]: ${textOf(r).replace(/\s+/g, " ").slice(0, 300)}`);
      }
    } else if (m.role === "tool") {
      continue; // already emitted with its call, or orphan
    } else {
      lines.push(`[${m.role}]: ${t}`);
    }
  }
  return lines.join("\n");
}

/** Find the last safe cut index: never split an assistant tool_call group. */
function safeCut(items: ChatMessage[], keepRecent: number): number {
  let cut = Math.max(1, items.length - keepRecent);
  // If item at `cut` is a tool result whose call is before the cut, move cut back
  // to include the assistant call. If item at `cut-1` is an assistant with
  // tool_calls whose results are at/after cut, move cut back to that assistant.
  const prev = items[cut - 1];
  if (prev?.role === "assistant" && prev.tool_calls?.length) {
    // keep the whole call+result group: move cut back to the assistant
    cut = cut - 1;
  }
  if (items[cut]?.role === "tool") {
    const id = items[cut].tool_call_id;
    const owner = items.findIndex((m) => m.role === "assistant" && m.tool_calls?.some((c) => c.id === id));
    if (owner >= 0 && owner < cut) cut = owner;
  }
  return Math.max(1, cut);
}

export interface CompactResult {
  items: ChatMessage[];
  removed: number;
  summaryChars: number;
}

/**
 * Compact `items`: keep item 0 (system) + the last `keepRecent` items, and
 * replace the middle with a single user message. Returns null when there is
 * nothing worth compacting.
 */
export function compactTranscript(
  items: ChatMessage[],
  keepRecent = 12,
  summarizer?: (older: ChatMessage[], previous: string) => Promise<string>,
): Promise<CompactResult | null> {
  if (items.length <= keepRecent + 2) return Promise.resolve(null);
  const cut = safeCut(items, keepRecent);
  const older = items.slice(1, cut);
  const kept = items.slice(cut);
  if (older.length === 0) return Promise.resolve(null);

  const previous = (items[0] && typeof items[0].content === "string" && items[0].content.startsWith(SUM_PREFIX))
    ? items[0].content.slice(SUM_PREFIX.length) : "";
  const build = async (): Promise<string> => {
    const base = summarize(older);
    if (!summarizer) return SUM_PREFIX + (previous ? `${previous}\n\n` : "") + base;
    try {
      const llm = await summarizer(older, previous);
      return SUM_PREFIX + (llm && llm.trim() ? llm.trim() : base);
    } catch {
      return SUM_PREFIX + (previous ? `${previous}\n\n` : "") + base; // fall back to mechanical
    }
  };

  return build().then((summary) => ({
    items: [items[0], { role: "user", content: summary }, ...kept],
    removed: older.length - 1,
    summaryChars: summary.length,
  }));
}
