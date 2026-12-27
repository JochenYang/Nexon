import { createHash } from "node:crypto";
import { headTokens, tailTokens, textTokens } from "./agent-context-utils.js";
import { isHarnessUserText, messageText } from "./harness-prefixes.js";
import type { ChatMessage, ToolCall } from "./types.js";

export const REVIEW_FOCUSES = ["general", "architecture", "correctness", "security", "debugging", "verification"] as const;
export interface ReviewRequest {
  focus?: typeof REVIEW_FOCUSES[number];
  question?: string;
  targets?: string[];
}

/** Targets are labels for matching recorded evidence. They never cause a file read. */
export function reviewRequest(value: unknown): ReviewRequest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const args = value as Record<string, unknown>;
  if (Object.keys(args).some(key => !["focus", "question", "targets"].includes(key))) return null;
  const { focus, question, targets } = args;
  const label = (v: unknown, limit: number): v is string => typeof v === "string" && !!v.trim() && v.length <= limit;
  if (focus !== undefined && !REVIEW_FOCUSES.some(f => f === focus)) return null;
  if (question !== undefined && !label(question, 1500)) return null;
  if (targets !== undefined && (!Array.isArray(targets) || targets.length > 12 || targets.some(t => !label(t, 256)))) return null;
  return { focus: focus as ReviewRequest["focus"], question: question?.trim(), targets: targets?.map(t => t.trim()) };
}

export function reviewMilestone(calls: readonly ToolCall[]): boolean {
  const verify = /^\s*(?:(?:npm|pnpm|yarn|bun|cargo|go|dotnet|make)\s+(?:run\s+)?(?:test|check|lint|build)|(?:npx\s+)?(?:tsc|vitest|jest|tsx\s+--test)|node\s+--test|(?:python3?\s+-m\s+)?pytest)\b/i;
  return calls.some(call => call.name === "write" || call.name === "edit"
    || (call.name === "bash" && verify.test(String(call.arguments?.command ?? ""))));
}

/** Reuse only a successful answer for the exact same evidence and purpose within this turn. */
export function reviewEvidence(messages: readonly ChatMessage[]): ChatMessage[] {
  const reviewIds = new Set<string>();
  return messages.filter(message => {
    if (message.status) return false;
    if (message.role === "tool" && reviewIds.has(message.tool_call_id ?? "")) return false;
    if (message.role !== "assistant" || !message.tool_calls?.length) return true;
    for (const call of message.tool_calls) if (call.name === "review") reviewIds.add(call.id);
    return !!messageText(message).trim() || message.tool_calls.some(call => call.name !== "review");
  });
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** A cleared prefix is invalidated by any edit, changed goal, reviewer or new user instruction. */
export class ReviewCheckpoint {
  private count = 0;
  private key = "";

  covered(messages: readonly ChatMessage[], scope: unknown): number {
    if (!this.count || messages.length < this.count || messages.slice(this.count).some(isRequest)) return 0;
    return digest([scope, messages.slice(0, this.count)]) === this.key ? this.count : 0;
  }

  remember(messages: readonly ChatMessage[], scope: unknown): void {
    this.count = messages.length;
    this.key = digest([scope, messages]);
  }
}

function isRequest(message: ChatMessage): boolean {
  return message.role === "user" && !message.status && !message.contextSnapshot && !isHarnessUserText(messageText(message));
}

/** Preserve the order of evidence, even though selection is in priority order. */
export function selectEvidence(messages: readonly ChatMessage[], blocks: string[], budget: number, targets: string[] = [], covered = 0) {
  const costs = blocks.map(block => textTokens(block) + 1);
  const originalTokens = costs.reduce((a, b) => a + b, 0);
  const selected = new Map<number, string>();
  // Keep short histories intact. For larger cleared prefixes keep the verification trail
  // and spend the remaining space on new evidence instead of resending bulky logs.
  const allFit = originalTokens <= budget && (!covered || originalTokens <= 4096);
  let left = budget - 64;
  function take(index: number, cap: number): void {
    if (index < 0 || selected.has(index)) return;
    const block = blocks[index];
    const allowance = Math.min(left, cap);
    if (costs[index] <= allowance) {
      selected.set(index, block);
      left -= costs[index];
    } else if (allowance >= 100) {
      const opening = block.slice(0, block.indexOf(">") + 1);
      const closing = block.slice(block.lastIndexOf("</"));
      const marker = "\n...[truncated to fit review window]...\n";
      const room = allowance - textTokens(opening + closing + marker) - 4;
      if (room < 20) return;
      const body = block.slice(opening.length, -closing.length);
      const clipped = opening + headTokens(body, Math.floor(room / 2)) + marker + tailTokens(body, Math.floor(room / 2)) + closing;
      selected.set(index, clipped);
      left -= textTokens(clipped) + 1;
    }
  }
  const last = messages.length - 1;
  let latest = last;
  while (latest >= 0 && !isRequest(messages[latest])) latest--;
  if (allFit) blocks.forEach((block, i) => selected.set(i, block));
  else {
    take(latest, Math.max(100, Math.floor(left * 0.45)));
    take(last, Math.floor(left * 0.55));
    take(messages.findIndex(isRequest), Math.floor(left * 0.25));
    take(messages.findIndex(m => m.role === "system"), Math.floor(left * 0.25));
    // Keep prior corrections, explicit targets, failed checks and recent changes ahead of bulk logs.
    const priority = messages.map((message, i) => {
      if (isRequest(message)) return 5;
      if (/\b(?:failed|error|failure|exit code [1-9])\b|失败|报错/i.test(blocks[i])) return 4;
      if (reviewMilestone(message.tool_calls ?? []) || message.contextSnapshot || blocks[i].includes("<advice>")) return 3;
      if (message.role === "tool" && reviewMilestone(messages[i - 1]?.tool_calls ?? [])) return 3;
      if (i < covered) return 0;
      if (targets.some(target => blocks[i].includes(target))) return 2;
      return 1;
    });
    for (let rank = 5; rank >= 1 && left > 0; rank--) {
      for (let i = last; i >= 0 && left > 0; i--) {
        if (priority[i] === rank) take(i, rank > 1 ? 1200 : 600);
      }
    }
  }
  const keptIndices = new Set([...selected.keys()].sort((a, b) => a - b));
  const kept = [...keptIndices].map(i => selected.get(i)!);
  const omitted = blocks.length - kept.length;
  if (omitted) kept.splice(Math.max(0, kept.length - 1), 0,
    `[${omitted} message(s) omitted. Omission is not evidence of missing work.]`);
  // Compare actual blocks. A clipped message still has an index, but is not fully reviewed.
  const complete = blocks.every((block, index) => index < covered || selected.get(index) === block);
  const incomplete = selected.get(latest) !== blocks[latest] || selected.get(last) !== blocks[last];
  return { blocks: kept, keptIndices, originalTokens, complete, incomplete };
}
